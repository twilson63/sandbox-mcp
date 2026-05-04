import test from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { createHttpServer } from '../dist/server/httpServer.js';

function createOperations() {
  return {
    async start() {
      return { workspaceId: 'ws-1', state: 'running', previewUrl: null, provider: 'test' };
    },
    async status() {
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' };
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
  const server = createHttpServer({
    operations: createOperations(),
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

  const denied = await client.callTool({ name: 'sandbox_run_command', arguments: { command: 'pwd' } });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /missing required scope exec/i);
});
