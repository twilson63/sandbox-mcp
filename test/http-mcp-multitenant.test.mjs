import test from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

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

async function createClientForTenant(port, token) {
  const client = new Client({ name: `mcp-${token}`, version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  await client.connect(transport);
  return { client, transport };
}

test('different HTTP MCP bearer keys are routed to different tenant sandboxes', async (t) => {
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [
      { name: 'tom', key: 'tom-secret', scopes: ['read', 'write', 'exec'] },
      { name: 'bill', key: 'bill-secret', scopes: ['read', 'write', 'exec'] },
    ],
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  assert.ok(port);

  const tom = await createClientForTenant(port, 'tom-secret');
  const bill = await createClientForTenant(port, 'bill-secret');

  t.after(async () => {
    await tom.transport.close();
    await bill.transport.close();
  });

  const tomStatus = await tom.client.callTool({ name: 'sandbox_status', arguments: {} });
  const billStatus = await bill.client.callTool({ name: 'sandbox_status', arguments: {} });

  assert.deepEqual(JSON.parse(tomStatus.content[0].text), {
    workspaceId: 'ws-tom-default',
    state: 'running',
    previewUrl: null,
    provider: 'test',
  });
  assert.deepEqual(JSON.parse(billStatus.content[0].text), {
    workspaceId: 'ws-bill-default',
    state: 'running',
    previewUrl: null,
    provider: 'test',
  });

  const tomList = await tom.client.callTool({ name: 'sandbox_list_files', arguments: { path: '.' } });
  const billList = await bill.client.callTool({ name: 'sandbox_list_files', arguments: { path: '.' } });

  assert.deepEqual(JSON.parse(tomList.content[0].text), {
    path: '.',
    files: ['tom/default/a.txt'],
  });
  assert.deepEqual(JSON.parse(billList.content[0].text), {
    path: '.',
    files: ['bill/default/a.txt'],
  });
});

test('one HTTP MCP tenant can manage multiple named sandboxes', async (t) => {
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'tom', key: 'tom-secret', scopes: ['read', 'write', 'exec'] }],
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  assert.ok(port);

  const tom = await createClientForTenant(port, 'tom-secret');
  t.after(async () => {
    await tom.transport.close();
  });

  const defaultStatus = await tom.client.callTool({ name: 'sandbox_status', arguments: {} });
  const crmStatus = await tom.client.callTool({ name: 'sandbox_status', arguments: { sandbox: 'crm-prototype' } });
  const crmList = await tom.client.callTool({ name: 'sandbox_list_files', arguments: { sandbox: 'crm-prototype', path: '.' } });

  assert.deepEqual(JSON.parse(defaultStatus.content[0].text), {
    workspaceId: 'ws-tom-default',
    state: 'running',
    previewUrl: null,
    provider: 'test',
  });
  assert.deepEqual(JSON.parse(crmStatus.content[0].text), {
    workspaceId: 'ws-tom-crm-prototype',
    state: 'running',
    previewUrl: null,
    provider: 'test',
  });
  assert.deepEqual(JSON.parse(crmList.content[0].text), {
    path: '.',
    files: ['tom/crm-prototype/a.txt'],
  });
});
