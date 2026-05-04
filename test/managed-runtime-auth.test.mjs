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

async function setupManagedServer() {
  const store = new FileManagedIdentityStore({ filePath: join(mkdtempSync(join(tmpdir(), 'sandbox-mcp-managed-runtime-')), 'managed.json') });
  const alpha = await store.createAccount({ slug: 'alpha-team', displayName: 'Alpha Team' });
  const beta = await store.createAccount({ slug: 'beta-team', displayName: 'Beta Team' });
  const alphaKey1 = await store.createKey({ accountId: alpha.accountId, name: 'primary' });
  const alphaKey2 = await store.createKey({ accountId: alpha.accountId, name: 'secondary' });
  const betaKey = await store.createKey({ accountId: beta.accountId, name: 'primary' });
  const disabledKey = await store.createKey({ accountId: beta.accountId, name: 'disabled', status: 'disabled' });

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
    alphaKey1: alphaKey1.plaintextSecret,
    alphaKey2: alphaKey2.plaintextSecret,
    betaKey: betaKey.plaintextSecret,
    disabledKey: disabledKey.plaintextSecret,
    alpha,
    beta,
    store,
  };
}

async function createMcpClient(port, token) {
  const client = new Client({ name: `managed-${token.slice(0, 8)}`, version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return { client, transport };
}

test('managed runtime auth supports REST and maps multiple keys on one account to one tenant namespace', async (t) => {
  const { server, baseUrl, alphaKey1, alphaKey2, betaKey, disabledKey } = await setupManagedServer();
  t.after(() => server.close());

  const [alpha1, alpha2, beta] = await Promise.all([
    fetch(`${baseUrl}/sandbox/status`, { headers: { Authorization: `Bearer ${alphaKey1}` } }),
    fetch(`${baseUrl}/sandbox/status?sandbox=crm`, { headers: { Authorization: `Bearer ${alphaKey2}` } }),
    fetch(`${baseUrl}/sandbox/status`, { headers: { Authorization: `Bearer ${betaKey}` } }),
  ]);

  assert.deepEqual(await alpha1.json(), { workspaceId: 'ws-alpha-team-default', state: 'running', previewUrl: null, provider: 'test' });
  assert.deepEqual(await alpha2.json(), { workspaceId: 'ws-alpha-team-crm', state: 'running', previewUrl: null, provider: 'test' });
  assert.deepEqual(await beta.json(), { workspaceId: 'ws-beta-team-default', state: 'running', previewUrl: null, provider: 'test' });

  const disabled = await fetch(`${baseUrl}/sandbox/status`, { headers: { Authorization: `Bearer ${disabledKey}` } });
  assert.equal(disabled.status, 401);
  assert.deepEqual(await disabled.json(), { error: 'Invalid API key' });
});

test('managed runtime auth supports HTTP MCP and isolates accounts while sharing tenant namespace within an account', async (t) => {
  const { server, port, alphaKey1, alphaKey2, betaKey, store, beta } = await setupManagedServer();
  t.after(() => server.close());

  const alphaA = await createMcpClient(port, alphaKey1);
  const alphaB = await createMcpClient(port, alphaKey2);
  const betaClient = await createMcpClient(port, betaKey);
  t.after(async () => {
    await alphaA.transport.close();
    await alphaB.transport.close();
    await betaClient.transport.close();
  });

  const alphaDefault = await alphaA.client.callTool({ name: 'sandbox_status', arguments: {} });
  const alphaCrm = await alphaB.client.callTool({ name: 'sandbox_status', arguments: { sandbox: 'crm' } });
  const betaDefault = await betaClient.client.callTool({ name: 'sandbox_status', arguments: {} });

  assert.deepEqual(JSON.parse(alphaDefault.content[0].text), { workspaceId: 'ws-alpha-team-default', state: 'running', previewUrl: null, provider: 'test' });
  assert.deepEqual(JSON.parse(alphaCrm.content[0].text), { workspaceId: 'ws-alpha-team-crm', state: 'running', previewUrl: null, provider: 'test' });
  assert.deepEqual(JSON.parse(betaDefault.content[0].text), { workspaceId: 'ws-beta-team-default', state: 'running', previewUrl: null, provider: 'test' });

  await store.updateAccount(beta.accountId, { status: 'disabled' });
  const disabledRest = await fetch(`http://127.0.0.1:${port}/sandbox/status`, { headers: { Authorization: `Bearer ${betaKey}` } });
  assert.equal(disabledRest.status, 401);
  assert.deepEqual(await disabledRest.json(), { error: 'Invalid API key' });
});
