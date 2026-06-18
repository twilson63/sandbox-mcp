import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PGlite } from '@electric-sql/pglite';

import { DaytonaSandboxProvider } from '../dist/sandbox/daytonaProvider.js';
import { PgSandboxStateStore } from '../dist/sandbox/pgStateStore.js';
import { PgLockProvider } from '../dist/sandbox/pgLock.js';
import { runMigrations } from '../dist/pg/migrations.js';

// HS-2.5 exit gate: the Daytona provider runs end-to-end over the Postgres
// adapters (state store + lock provider) on an in-process pglite, and durable
// state survives a provider reopen.

function createPglitePool(db) {
  return {
    async query(text, params) {
      return db.query(text, params);
    },
    async connect() {
      return {
        async query(text, params) {
          return db.query(text, params);
        },
        release() {},
      };
    },
    async close() {
      await db.close();
    },
  };
}

async function makeBackend() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-provider-'));
  const db = new PGlite(dir);
  const pool = createPglitePool(db);
  await runMigrations(pool);
  return {
    pool,
    stateStore: new PgSandboxStateStore({ pool, autoMigrate: false }),
    lockProvider: new PgLockProvider({ pool }),
    async close() {
      await db.close();
    },
  };
}

function makeSandbox(id) {
  return {
    id,
    fs: { async createFolder() {}, async uploadFile() {}, async downloadFile() { return Buffer.from(''); } },
    process: { async executeCommand() { return { exitCode: 0, result: '/workspace' }; } },
    async getPreviewLink() { return { url: `https://preview/${id}` }; },
  };
}

test('STATE_BACKEND=postgres: provider start/status/reset round-trip through Postgres', async () => {
  const backend = await makeBackend();
  try {
    let n = 0;
    const provider = new DaytonaSandboxProvider({
      env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' },
      stateStore: backend.stateStore,
      lockProvider: backend.lockProvider,
      clientFactory: async () => ({
        async create() { n += 1; return makeSandbox(`sbx-${n}`); },
        async get(id) { return makeSandbox(id); },
      }),
    });

    const tom = { tenantId: 'tom', sandboxName: 'default' };
    const bill = { tenantId: 'bill', sandboxName: 'default' };

    const tomStatus = await provider.start(tom);
    const billStatus = await provider.start(bill);
    assert.equal(tomStatus.workspaceId, 'sbx-1');
    assert.equal(billStatus.workspaceId, 'sbx-2');

    await provider.reset(tom);
    assert.equal((await provider.getStatus(tom)).workspaceId, null);
    assert.equal((await provider.getStatus(bill)).workspaceId, 'sbx-2');
  } finally {
    await backend.close();
  }
});

test('STATE_BACKEND=postgres: durable state survives a provider reopen (same Postgres)', async () => {
  const backend = await makeBackend();
  try {
    let n = 0;
    const clientFactory = async () => ({
      async create() { n += 1; const id = `sbx-${n}`; return makeSandbox(id); },
      async get(id) { return makeSandbox(id); },
    });

    const first = new DaytonaSandboxProvider({
      env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' },
      stateStore: backend.stateStore,
      lockProvider: backend.lockProvider,
      clientFactory,
    });
    await first.start({ tenantId: 'persist', sandboxName: 'default' });

    const reopened = new DaytonaSandboxProvider({
      env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' },
      stateStore: backend.stateStore,
      lockProvider: backend.lockProvider,
      clientFactory,
    });
    const status = await reopened.getStatus({ tenantId: 'persist', sandboxName: 'default' });
    assert.equal(status.workspaceId, 'sbx-1');
    assert.equal(status.state, 'running');
  } finally {
    await backend.close();
  }
});

test('STATE_BACKEND=postgres: ephemeral (non-persistent) sandboxes never reach the store', async () => {
  const backend = await makeBackend();
  try {
    const provider = new DaytonaSandboxProvider({
      env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' },
      stateStore: backend.stateStore,
      lockProvider: backend.lockProvider,
      clientFactory: async () => ({
        async create() { return makeSandbox('sbx-eph'); },
        async get(id) { return makeSandbox(id); },
      }),
    });

    const ephemeral = { tenantId: 'ephemeral', sandboxName: 'default', capabilities: { persistenceAllowed: false } };
    const started = await provider.start(ephemeral);
    assert.equal(started.workspaceId, 'sbx-eph');

    const reopened = new DaytonaSandboxProvider({
      env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' },
      stateStore: backend.stateStore,
      lockProvider: backend.lockProvider,
      clientFactory: async () => ({
        async create() { return makeSandbox('sbx-other'); },
        async get(id) { return makeSandbox(id); },
      }),
    });
    assert.equal((await reopened.getStatus(ephemeral)).workspaceId, null);
  } finally {
    await backend.close();
  }
});

test('STATE_BACKEND=postgres: quota count is a store query (enforced acrossreopen)', async () => {
  const backend = await makeBackend();
  try {
    const provider = new DaytonaSandboxProvider({
      env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' },
      stateStore: backend.stateStore,
      lockProvider: backend.lockProvider,
      clientFactory: async () => ({
        async create() { return makeSandbox('sbx-q'); },
        async get(id) { return makeSandbox(id); },
      }),
    });

    // maxSandboxes=1; first start ok, second distinct sandbox blocked.
    const ctx1 = { tenantId: 'quota', sandboxName: 'a', capabilities: { maxSandboxes: 1 } };
    const ctx2 = { tenantId: 'quota', sandboxName: 'b', capabilities: { maxSandboxes: 1 } };
    const first = await provider.start(ctx1);
    assert.equal(first.state, 'running');
    await assert.rejects(
      provider.start(ctx2),
      /quota exceeded/,
    );
    // The blocked start must not have created a durable row.
    assert.equal(await backend.stateStore.countTenantSandboxes('quota'), 1);
  } finally {
    await backend.close();
  }
});