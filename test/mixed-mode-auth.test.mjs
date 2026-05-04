import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { FileManagedIdentityStore } from '../dist/management/index.js';
import { createHttpServer } from '../dist/server/httpServer.js';

function createOperations() {
  return {
    async start(context) {
      return { workspaceId: `ws-${context.tenantId}-${context.sandboxName}`, state: 'running', previewUrl: null, provider: 'test' };
    },
    async status(context) {
      return { workspaceId: `ws-${context.tenantId}-${context.sandboxName}`, state: 'running', previewUrl: null, provider: 'test' };
    },
    async reset() {
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' };
    },
    async listFiles(input = {}, context) {
      return { path: input.path ?? '.', files: [`${context.tenantId}/${context.sandboxName}/a.txt`] };
    },
    async readFile(input, context) {
      return { path: input.path, content: `${context.tenantId}:${context.sandboxName}:${input.path}` };
    },
    async writeFile(input) {
      return { ok: true, path: input.path, bytes: Buffer.byteLength(input.content, 'utf8') };
    },
    async runCommand(input, context) {
      return { command: input.command, exitCode: 0, stdout: `${context.tenantId}:${context.sandboxName}`, stderr: '' };
    },
    async runApp(context) {
      return { workspaceId: `ws-${context.tenantId}-${context.sandboxName}`, state: 'running', previewUrl: `https://preview/${context.tenantId}/${context.sandboxName}`, provider: 'test' };
    },
    async preview(input = {}, context) {
      return { workspaceId: `ws-${context.tenantId}-${context.sandboxName}`, state: 'running', previewUrl: `https://preview/${context.tenantId}/${context.sandboxName}/${input.port ?? 4646}`, provider: 'test' };
    },
  };
}

test('mixed mode accepts both env-backed and managed tenant keys', async (t) => {
  const store = new FileManagedIdentityStore({ filePath: join(mkdtempSync(join(tmpdir(), 'sandbox-mcp-mixed-')), 'managed.json') });
  const account = await store.createAccount({ slug: 'managed-team', displayName: 'Managed Team' });
  const managedKey = await store.createKey({ accountId: account.accountId, name: 'primary' });

  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'legacy-env', key: 'env-secret', scopes: ['read', 'write', 'exec'] }],
    managedIdentityStore: store,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  assert.ok(port);
  const baseUrl = `http://127.0.0.1:${port}`;

  const envStatus = await fetch(`${baseUrl}/sandbox/status`, {
    headers: { Authorization: 'Bearer env-secret' },
  });
  assert.equal(envStatus.status, 200);
  assert.deepEqual(await envStatus.json(), {
    workspaceId: 'ws-legacy-env-default',
    state: 'running',
    previewUrl: null,
    provider: 'test',
  });

  const managedStatus = await fetch(`${baseUrl}/sandbox/status?sandbox=crm`, {
    headers: { Authorization: `Bearer ${managedKey.plaintextSecret}` },
  });
  assert.equal(managedStatus.status, 200);
  assert.deepEqual(await managedStatus.json(), {
    workspaceId: 'ws-managed-team-crm',
    state: 'running',
    previewUrl: null,
    provider: 'test',
  });
});
