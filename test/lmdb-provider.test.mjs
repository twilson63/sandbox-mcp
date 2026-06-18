import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { DaytonaSandboxProvider } from '../dist/sandbox/daytonaProvider.js';

// HS-1 exit gate: STATE_BACKEND=lmdb boots the provider end-to-end through the
// LmdbSandboxStateStore default, and durable state survives a reopen.

function makeSandbox(id) {
  return {
    id,
    fs: { async createFolder() {}, async uploadFile() {}, async downloadFile() { return Buffer.from(''); } },
    process: { async executeCommand() { return { exitCode: 0, result: '/workspace' }; } },
    async getPreviewLink() { return { url: `https://preview/${id}` }; },
  };
}

function makeProvider(env, clientFactory) {
  return new DaytonaSandboxProvider({ env, clientFactory });
}

test('STATE_BACKEND=lmdb: provider start/status/reset round-trip through LMDB', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-lmdb-provider-'));
  const env = { DAYTONA_API_KEY: 'k', STATE_BACKEND: 'lmdb', LMDB_PATH: dir, DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' };

  let n = 0;
  const provider = makeProvider(env, async () => ({
    async create() { n += 1; return makeSandbox(`sbx-${n}`); },
    async get(id) { return makeSandbox(id); },
  }));

  const tom = { tenantId: 'tom', sandboxName: 'default' };
  const bill = { tenantId: 'bill', sandboxName: 'default' };

  const tomStatus = await provider.start(tom);
  const billStatus = await provider.start(bill);
  assert.equal(tomStatus.workspaceId, 'sbx-1');
  assert.equal(billStatus.workspaceId, 'sbx-2');

  // Reset tom only; bill untouched.
  await provider.reset(tom);
  assert.equal((await provider.getStatus(tom)).workspaceId, null);
  assert.equal((await provider.getStatus(bill)).workspaceId, 'sbx-2');
});

test('STATE_BACKEND=lmdb: durable state survives a provider reopen (same LMDB env)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-lmdb-provider-restart-'));
  const env = { DAYTONA_API_KEY: 'k', STATE_BACKEND: 'lmdb', LMDB_PATH: dir, DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' };

  let n = 0;
  const clientFactory = async () => ({
    async create() { n += 1; const id = `sbx-${n}`; return makeSandbox(id); },
    async get(id) { return makeSandbox(id); },
  });

  const first = makeProvider(env, clientFactory);
  await first.start({ tenantId: 'persist', sandboxName: 'default' });

  const reopened = makeProvider(env, clientFactory);
  const status = await reopened.getStatus({ tenantId: 'persist', sandboxName: 'default' });
  assert.equal(status.workspaceId, 'sbx-1');
  assert.equal(status.state, 'running');
});

test('STATE_BACKEND=lmdb: ephemeral (non-persistent) sandboxes never reach the store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-lmdb-provider-ephemeral-'));
  const env = { DAYTONA_API_KEY: 'k', STATE_BACKEND: 'lmdb', LMDB_PATH: dir, DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' };

  const provider = makeProvider(env, async () => ({
    async create() { return makeSandbox('sbx-eph'); },
    async get(id) { return makeSandbox(id); },
  }));

  const ephemeral = { tenantId: 'ephemeral', sandboxName: 'default', capabilities: { persistenceAllowed: false } };
  const started = await provider.start(ephemeral);
  assert.equal(started.workspaceId, 'sbx-eph');

  // A fresh provider (same LMDB) must NOT see the ephemeral sandbox.
  const reopened = makeProvider(env, async () => ({
    async create() { return makeSandbox('sbx-other'); },
    async get(id) { return makeSandbox(id); },
  }));
  assert.equal((await reopened.getStatus(ephemeral)).workspaceId, null);
});