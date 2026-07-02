import test from 'node:test';
import assert from 'node:assert/strict';

import { DaytonaSandboxProvider } from '../dist/sandbox/daytonaProvider.js';

const DEFAULT_CONTEXT = { tenantId: 'default', sandboxName: 'default' };
const EPHEMERAL_CONTEXT = { tenantId: 'ephemeral', sandboxName: 'default', capabilities: { persistenceAllowed: false } };

// Sandbox handle that records lifecycle calls. fs/process are stubs sufficient
// for start readiness probes (pwd -> exitCode 0).
function makeSandbox(id) {
  const calls = [];
  return {
    id,
    calls,
    fs: {
      async createFolder() {},
      async uploadFile() {},
      async downloadFile() { return Buffer.from(''); },
    },
    process: {
      async executeCommand(cmd) {
        calls.push(['executeCommand', cmd]);
        return { exitCode: 0, result: '/workspace' };
      },
    },
    async getPreviewLink() { return { url: `https://preview/${id}` }; },
    async delete() { calls.push(['delete', id]); },
    async archive() { calls.push(['archive', id]); },
  };
}

function makeProvider({ createImpl, getImpl } = {}) {
  const sandboxes = new Map();
  let n = 0;
  const client = {
    async create() {
      n += 1;
      const id = `sbx-${n}`;
      const sb = makeSandbox(id);
      sandboxes.set(id, sb);
      if (createImpl) return await createImpl(sb);
      return sb;
    },
    async get(id) {
      if (getImpl) return await getImpl(id, sandboxes.get(id));
      const sb = sandboxes.get(id);
      if (!sb) throw new Error(`Sandbox not found: ${id}`);
      return sb;
    },
  };
  const provider = new DaytonaSandboxProvider({
    env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' },
    clientFactory: async () => client,
  });
  return { provider, client, sandboxes };
}

test('destroy: deletes the Daytona workspace and clears state', async () => {
  const { provider, sandboxes } = makeProvider();
  const started = await provider.start(DEFAULT_CONTEXT);
  const id = started.workspaceId;
  assert.ok(id);
  const sb = sandboxes.get(id);

  const result = await provider.destroy(DEFAULT_CONTEXT);
  assert.equal(result.state, 'not_started');
  assert.equal(result.workspaceId, null);
  assert.deepEqual(sb.calls.find((c) => c[0] === 'delete'), ['delete', id]);
  // Mapping cleared: a reopen sees nothing.
  assert.equal((await provider.getStatus(DEFAULT_CONTEXT)).workspaceId, null);
});

test('destroy: idempotent when no sandbox is mapped (no delete call)', async () => {
  const { provider } = makeProvider();
  const result = await provider.destroy(DEFAULT_CONTEXT);
  assert.equal(result.state, 'not_started');
  assert.equal(result.workspaceId, null);
});

test('archive: archives the Daytona workspace and clears state', async () => {
  const { provider, sandboxes } = makeProvider();
  const started = await provider.start(DEFAULT_CONTEXT);
  const id = started.workspaceId;
  const sb = sandboxes.get(id);

  const result = await provider.archive(DEFAULT_CONTEXT);
  assert.equal(result.state, 'not_started');
  assert.equal(result.workspaceId, null);
  assert.deepEqual(sb.calls.find((c) => c[0] === 'archive'), ['archive', id]);
  // delete was NOT called for archive
  assert.equal(sb.calls.find((c) => c[0] === 'delete'), undefined);
});

test('destroy: already-gone workspace (not found) is treated as success', async () => {
  const { provider, sandboxes } = makeProvider();
  const started = await provider.start(DEFAULT_CONTEXT);
  const id = started.workspaceId;
  // Simulate the workspace being gone on the Daytona side.
  sandboxes.delete(id);

  const result = await provider.destroy(DEFAULT_CONTEXT);
  assert.equal(result.state, 'not_started');
  assert.equal(result.workspaceId, null);
  // Mapping cleared even though get threw "not found".
  assert.equal((await provider.getStatus(DEFAULT_CONTEXT)).workspaceId, null);
});

test('destroy: transient (non-recoverable) failure does NOT clear the mapping', async () => {
  const { provider, sandboxes } = makeProvider({ getImpl: async (_id) => { throw new Error("Daytona connection timeout"); } });
  const started = await provider.start(DEFAULT_CONTEXT);
  const id = started.workspaceId;
  void sandboxes;

  const result = await provider.destroy(DEFAULT_CONTEXT);
  assert.equal(result.state, 'error');
  assert.equal(result.workspaceId, id);
  assert.match(result.error ?? '', /connection timeout/);
  // Mapping preserved so a retry can reach the workspace.
  assert.equal((await provider.getStatus(DEFAULT_CONTEXT)).workspaceId, id);
});

test('destroy: tears down an ephemeral (non-persistent) sandbox too', async () => {
  const { provider, sandboxes } = makeProvider();
  const started = await provider.start(EPHEMERAL_CONTEXT);
  const id = started.workspaceId;
  assert.ok(id);
  const sb = sandboxes.get(id);

  const result = await provider.destroy(EPHEMERAL_CONTEXT);
  assert.equal(result.state, 'not_started');
  assert.deepEqual(sb.calls.find((c) => c[0] === 'delete'), ['delete', id]);
  assert.equal((await provider.getStatus(EPHEMERAL_CONTEXT)).workspaceId, null);
});

test('destroy: reset (local clear) does not call delete, destroy does', async () => {
  const { provider, sandboxes } = makeProvider();
  const started = await provider.start(DEFAULT_CONTEXT);
  const id = started.workspaceId;
  const sb = sandboxes.get(id);

  await provider.reset(DEFAULT_CONTEXT);
  assert.equal(sb.calls.find((c) => c[0] === 'delete'), undefined, 'reset must not delete');

  // start again, then destroy actually deletes.
  await provider.start(DEFAULT_CONTEXT);
  const sb2id = (await provider.getStatus(DEFAULT_CONTEXT)).workspaceId;
  const sb2 = sandboxes.get(sb2id);
  await provider.destroy(DEFAULT_CONTEXT);
  assert.deepEqual(sb2.calls.find((c) => c[0] === 'delete'), ['delete', sb2id]);
});