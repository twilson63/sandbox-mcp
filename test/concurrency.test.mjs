import test from 'node:test';
import assert from 'node:assert/strict';

import { InProcessLockProvider } from '../dist/sandbox/inProcessLock.js';
import { DaytonaSandboxProvider } from '../dist/sandbox/daytonaProvider.js';
import { assertLockProviderConformance } from './conformance/lock.mjs';

const DEFAULT_CONTEXT = { tenantId: 'default', sandboxName: 'default' };

assertLockProviderConformance('InProcessLockProvider', () => new InProcessLockProvider());

// --- HS-1.5: provider-level concurrency closes MT-7 ---

test('concurrent start calls for one (tenant, sandbox) create exactly one Daytona sandbox', async () => {
  let createCount = 0;
  const sandbox = {
    id: 'sbx-1',
    fs: { async createFolder() {}, async uploadFile() {}, async downloadFile() { return Buffer.from(''); } },
    process: { async executeCommand() { return { exitCode: 0, result: '/workspace' }; } },
    async getPreviewLink() { return { url: 'https://preview/1' }; },
  };

  const provider = new DaytonaSandboxProvider({
    env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' },
    clientFactory: async () => ({
      async create() {
        createCount += 1;
        await new Promise((r) => setTimeout(r, 5));
        return sandbox;
      },
      async get() {
        return sandbox;
      },
    }),
  });

  const results = await Promise.all([
    provider.start(DEFAULT_CONTEXT),
    provider.start(DEFAULT_CONTEXT),
    provider.start(DEFAULT_CONTEXT),
    provider.start(DEFAULT_CONTEXT),
    provider.start(DEFAULT_CONTEXT),
  ]);

  assert.equal(createCount, 1, 'exactly one Daytona create should occur');
  for (const status of results) {
    assert.equal(status.state, 'running');
    assert.equal(status.workspaceId, 'sbx-1');
  }
});

test('concurrent starts for different sandboxes run concurrently and each creates once', async () => {
  let createCount = 0;
  const makeSandbox = (id) => ({
    id,
    fs: { async createFolder() {}, async uploadFile() {}, async downloadFile() { return Buffer.from(''); } },
    process: { async executeCommand() { return { exitCode: 0, result: '/workspace' }; } },
    async getPreviewLink() { return { url: `https://preview/${id}` }; },
  });

  const provider = new DaytonaSandboxProvider({
    env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' },
    clientFactory: async () => ({
      async create() {
        createCount += 1;
        const id = `sbx-${createCount}`;
        await new Promise((r) => setTimeout(r, 5));
        return makeSandbox(id);
      },
      async get(id) { return makeSandbox(id); },
    }),
  });

  const a = { tenantId: 'default', sandboxName: 'a' };
  const b = { tenantId: 'default', sandboxName: 'b' };

  const [sa, sb] = await Promise.all([provider.start(a), provider.start(b)]);
  assert.equal(createCount, 2);
  assert.notEqual(sa.workspaceId, sb.workspaceId);
});