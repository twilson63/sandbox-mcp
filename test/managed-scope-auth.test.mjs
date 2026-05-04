import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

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

async function startServer() {
  const store = new FileManagedIdentityStore({ filePath: join(mkdtempSync(join(tmpdir(), 'sandbox-mcp-managed-scope-')), 'managed.json') });
  const account = await store.createAccount({ slug: 'scope-team', displayName: 'Scope Team' });
  const readOnly = await store.createKey({ accountId: account.accountId, name: 'read-only', scopes: ['read'] });
  const execOnly = await store.createKey({ accountId: account.accountId, name: 'exec-only', scopes: ['exec'] });

  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [],
    managedIdentityStore: store,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  assert.ok(port);

  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    readOnlyKey: readOnly.plaintextSecret,
    execOnlyKey: execOnly.plaintextSecret,
  };
}

test('managed keys enforce REST scopes', async (t) => {
  const { server, baseUrl, readOnlyKey, execOnlyKey } = await startServer();
  t.after(() => server.close());

  const okRead = await fetch(`${baseUrl}/sandbox/status`, {
    headers: { Authorization: `Bearer ${readOnlyKey}` },
  });
  assert.equal(okRead.status, 200);

  const deniedWrite = await fetch(`${baseUrl}/sandbox/write-file`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${readOnlyKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'app/index.js', content: 'hello' }),
  });
  assert.equal(deniedWrite.status, 403);
  assert.deepEqual(await deniedWrite.json(), {
    error: 'Forbidden: missing required scope write for POST /sandbox/write-file',
  });

  const deniedRead = await fetch(`${baseUrl}/sandbox/status`, {
    headers: { Authorization: `Bearer ${execOnlyKey}` },
  });
  assert.equal(deniedRead.status, 403);
  assert.deepEqual(await deniedRead.json(), {
    error: 'Forbidden: missing required scope read for GET /sandbox/status',
  });

  const okExec = await fetch(`${baseUrl}/sandbox/run-command`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${execOnlyKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: 'pwd' }),
  });
  assert.equal(okExec.status, 200);
});

test('managed keys enforce MCP scopes', async (t) => {
  const { server, port, readOnlyKey, execOnlyKey } = await startServer();
  t.after(() => server.close());

  const readClient = new Client({ name: 'managed-read', version: '1.0.0' }, { capabilities: {} });
  const readTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${readOnlyKey}` } },
  });
  const execClient = new Client({ name: 'managed-exec', version: '1.0.0' }, { capabilities: {} });
  const execTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${execOnlyKey}` } },
  });

  t.after(async () => {
    await readTransport.close();
    await execTransport.close();
  });

  await readClient.connect(readTransport);
  await execClient.connect(execTransport);

  const readOk = await readClient.callTool({ name: 'sandbox_status', arguments: {} });
  assert.equal(JSON.parse(readOk.content[0].text).provider, 'test');

  const readDenied = await readClient.callTool({ name: 'sandbox_run_command', arguments: { command: 'pwd' } });
  assert.equal(readDenied.isError, true);
  assert.match(readDenied.content[0].text, /missing required scope exec/i);

  const execOk = await execClient.callTool({ name: 'sandbox_run_command', arguments: { command: 'pwd' } });
  assert.equal(JSON.parse(execOk.content[0].text).exitCode, 0);

  const execDenied = await execClient.callTool({ name: 'sandbox_status', arguments: {} });
  assert.equal(execDenied.isError, true);
  assert.match(execDenied.content[0].text, /missing required scope read/i);
});
