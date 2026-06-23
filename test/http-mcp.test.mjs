import test from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { createHttpServer } from '../dist/server/httpServer.js';

function createOperations(calls = []) {
  return {
    async start(input = {}) {
      calls.push(['start', input]);
      return { workspaceId: 'ws-1', state: 'running', previewUrl: null, provider: 'test', ...(input.snapshot ? { snapshot: input.snapshot } : {}) };
    },
    async listSnapshots() {
      calls.push(['listSnapshots']);
      return { snapshots: [{ name: 'browser' }, { name: 'node' }], defaultSnapshot: 'browser' };
    },
    async status() {
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' };
    },
    async createCheckpoint(input = {}) {
      calls.push(['createCheckpoint', input]);
      return { checkpoint: { id: 'ckpt-1', name: input.name ?? 'checkpoint', sourceSandboxName: input.sandbox ?? 'default', sourceSandboxId: 'ws-1', state: 'ready', createdAt: 'now', updatedAt: 'now' } };
    },
    async listCheckpoints(input = {}) {
      calls.push(['listCheckpoints', input]);
      return { checkpoints: [{ id: 'ckpt-1', name: 'checkpoint', sourceSandboxName: input.sandbox ?? 'default', sourceSandboxId: 'ws-1', state: 'ready', createdAt: 'now', updatedAt: 'now' }] };
    },
    async resumeCheckpoint(input) {
      calls.push(['resumeCheckpoint', input]);
      return { workspaceId: `ws-${input.sandbox}`, state: 'running', previewUrl: null, provider: 'test' };
    },
    async reset() {
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' };
    },
    async listFiles(input = {}) {
      return { path: input.path ?? '.', files: ['app/index.js'] };
    },
    async readFile(input) {
      return { path: input.path, content: 'hello' };
    },
    async writeFile(input) {
      return { ok: true, path: input.path, bytes: Buffer.byteLength(input.content, 'utf8') };
    },
    async runCommand(input) {
      return { command: input.command, exitCode: 0, stdout: 'ok', stderr: '' };
    },
    async runApp() {
      return { workspaceId: 'ws-1', state: 'running', previewUrl: 'https://preview', provider: 'test' };
    },
    async preview(input = {}) {
      return { workspaceId: 'ws-1', state: 'running', previewUrl: `https://preview/${input.port ?? 4646}`, provider: 'test' };
    },
  };
}

test('HTTP MCP endpoint supports authenticated tool listing and calls', async (t) => {
  const calls = [];
  const server = createHttpServer({
    operations: createOperations(calls),
    apiKeys: [{ name: 'test-client', key: 'secret', scopes: ['read', 'write', 'exec'] }],
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  assert.ok(port);

  const client = new Client({ name: 'http-mcp-test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: {
      headers: {
        Authorization: 'Bearer secret',
      },
    },
  });

  t.after(async () => {
    await transport.close();
  });

  await client.connect(transport);

  const tools = await client.listTools();
  assert.ok(tools.tools.some((tool) => tool.name === 'sandbox_status'));
  assert.ok(tools.tools.some((tool) => tool.name === 'sandbox_reset'));
  assert.ok(tools.tools.some((tool) => tool.name === 'sandbox_list_snapshots'));
  assert.ok(tools.tools.some((tool) => tool.name === 'sandbox_create_checkpoint'));
  assert.ok(tools.tools.some((tool) => tool.name === 'sandbox_list_checkpoints'));
  assert.ok(tools.tools.some((tool) => tool.name === 'sandbox_resume_checkpoint'));

  const snapshots = await client.callTool({ name: 'sandbox_list_snapshots', arguments: {} });
  assert.deepEqual(JSON.parse(snapshots.content[0].text), {
    snapshots: [{ name: 'browser' }, { name: 'node' }],
    defaultSnapshot: 'browser',
  });

  const started = await client.callTool({ name: 'sandbox_start', arguments: { sandbox: 'browser-session', snapshot: 'browser' } });
  assert.deepEqual(JSON.parse(started.content[0].text), {
    workspaceId: 'ws-1',
    state: 'running',
    previewUrl: null,
    provider: 'test',
    snapshot: 'browser',
  });
  assert.deepEqual(calls.slice(0, 2), [['listSnapshots'], ['start', { snapshot: 'browser' }]]);

  const result = await client.callTool({ name: 'sandbox_status', arguments: {} });
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  assert.deepEqual(JSON.parse(result.content[0].text), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'test',
  });
});

test('HTTP MCP endpoint enforces tool scopes', async (t) => {
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'read-only', key: 'read-secret', scopes: ['read'] }],
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  assert.ok(port);

  const client = new Client({ name: 'http-mcp-scope-test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: {
      headers: {
        Authorization: 'Bearer read-secret',
      },
    },
  });

  t.after(async () => {
    await transport.close();
  });

  await client.connect(transport);

  const readResult = await client.callTool({ name: 'sandbox_status', arguments: {} });
  assert.equal(JSON.parse(readResult.content[0].text).provider, 'test');

  const snapshots = await client.callTool({ name: 'sandbox_list_snapshots', arguments: {} });
  assert.equal(JSON.parse(snapshots.content[0].text).defaultSnapshot, 'browser');

  const startDenied = await client.callTool({ name: 'sandbox_start', arguments: { snapshot: 'browser' } });
  assert.equal(startDenied.isError, true);
  assert.match(startDenied.content[0].text, /missing required scope write/i);

  const denied = await client.callTool({ name: 'sandbox_run_command', arguments: { command: 'pwd' } });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /missing required scope exec/i);
});

test('HTTP MCP checkpoint tools create, list, and resume with scope enforcement', async (t) => {
  const calls = [];
  const server = createHttpServer({
    operations: createOperations(calls),
    apiKeys: [
      { name: 'full', key: 'full-secret', scopes: ['read', 'write', 'exec'] },
      { name: 'read-only', key: 'read-secret', scopes: ['read'] },
    ],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const client = new Client({ name: 'http-mcp-checkpoint-test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: 'Bearer full-secret' } },
  });
  t.after(async () => { await transport.close(); });
  await client.connect(transport);

  const created = await client.callTool({ name: 'sandbox_create_checkpoint', arguments: { sandbox: 'default', name: 'first' } });
  assert.equal(JSON.parse(created.content[0].text).checkpoint.id, 'ckpt-1');
  const listed = await client.callTool({ name: 'sandbox_list_checkpoints', arguments: { sandbox: 'default' } });
  assert.equal(JSON.parse(listed.content[0].text).checkpoints.length, 1);
  const resumed = await client.callTool({ name: 'sandbox_resume_checkpoint', arguments: { checkpointId: 'ckpt-1', sandbox: 'resumed' } });
  assert.equal(JSON.parse(resumed.content[0].text).workspaceId, 'ws-resumed');

  const readClient = new Client({ name: 'http-mcp-checkpoint-scope-test', version: '1.0.0' }, { capabilities: {} });
  const readTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: 'Bearer read-secret' } },
  });
  t.after(async () => { await readTransport.close(); });
  await readClient.connect(readTransport);
  const deniedCreate = await readClient.callTool({ name: 'sandbox_create_checkpoint', arguments: { name: 'denied' } });
  assert.equal(deniedCreate.isError, true);
  assert.match(deniedCreate.content[0].text, /missing required scope write/i);
});
