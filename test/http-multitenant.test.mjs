import test from 'node:test';
import assert from 'node:assert/strict';

import { createHttpServer } from '../dist/server/httpServer.js';

function createTenantAwareOperations() {
  const calls = [];

  const operations = {
    async start(input = {}, context) {
      calls.push(['start', context.tenantId, context.sandboxName, input.snapshot]);
      return { workspaceId: `ws-${context.tenantId}-${context.sandboxName}`, state: 'running', previewUrl: null, provider: 'test' };
    },
    async listSnapshots(context) {
      calls.push(['listSnapshots', context.tenantId, context.sandboxName]);
      return { snapshots: [] };
    },
    async status(context) {
      calls.push(['status', context.tenantId, context.sandboxName]);
      return { workspaceId: `ws-${context.tenantId}-${context.sandboxName}`, state: 'running', previewUrl: null, provider: 'test' };
    },
    async reset(context) {
      calls.push(['reset', context.tenantId, context.sandboxName]);
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' };
    },
    async listFiles(input = {}, context) {
      calls.push(['listFiles', context.tenantId, context.sandboxName, input.path ?? '.']);
      return { path: input.path ?? '.', files: [`${context.tenantId}/${context.sandboxName}/a.txt`] };
    },
    async readFile(input, context) {
      calls.push(['readFile', context.tenantId, context.sandboxName, input.path]);
      return { path: input.path, content: `${context.tenantId}:${context.sandboxName}:${input.path}` };
    },
    async writeFile(input, context) {
      calls.push(['writeFile', context.tenantId, context.sandboxName, input.path, input.content]);
      return { ok: true, path: input.path, bytes: Buffer.byteLength(input.content, 'utf8') };
    },
    async runCommand(input, context) {
      calls.push(['runCommand', context.tenantId, context.sandboxName, input.command]);
      return { command: input.command, exitCode: 0, stdout: `${context.tenantId}:${context.sandboxName}`, stderr: '' };
    },
    async runApp(context) {
      calls.push(['runApp', context.tenantId, context.sandboxName]);
      return { workspaceId: `ws-${context.tenantId}-${context.sandboxName}`, state: 'running', previewUrl: `https://preview/${context.tenantId}/${context.sandboxName}`, provider: 'test' };
    },
    async preview(input = {}, context) {
      calls.push(['preview', context.tenantId, context.sandboxName, input.port ?? 4646]);
      return { workspaceId: `ws-${context.tenantId}-${context.sandboxName}`, state: 'running', previewUrl: `https://preview/${context.tenantId}/${context.sandboxName}/${input.port ?? 4646}`, provider: 'test' };
    },
  };

  return { operations, calls };
}

async function startServer() {
  const { operations, calls } = createTenantAwareOperations();
  const server = createHttpServer({
    operations,
    apiKeys: [
      { name: 'tom', key: 'tom-secret', scopes: ['read', 'write', 'exec'] },
      { name: 'bill', key: 'bill-secret', scopes: ['read', 'write', 'exec'] },
    ],
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  assert.ok(port);

  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
  };
}

test('different HTTP bearer keys are routed to different tenant sandboxes', async (t) => {
  const { server, baseUrl, calls } = await startServer();
  t.after(() => server.close());

  const tomStatus = await fetch(`${baseUrl}/sandbox/status`, {
    headers: { Authorization: 'Bearer tom-secret' },
  });
  const billStatus = await fetch(`${baseUrl}/sandbox/status`, {
    headers: { Authorization: 'Bearer bill-secret' },
  });

  assert.deepEqual(await tomStatus.json(), {
    workspaceId: 'ws-tom-default',
    state: 'running',
    previewUrl: null,
    provider: 'test',
  });
  assert.deepEqual(await billStatus.json(), {
    workspaceId: 'ws-bill-default',
    state: 'running',
    previewUrl: null,
    provider: 'test',
  });

  assert.deepEqual(calls, [
    ['status', 'tom', 'default'],
    ['status', 'bill', 'default'],
  ]);
});

test('reset and file operations are isolated per HTTP tenant', async (t) => {
  const { server, baseUrl, calls } = await startServer();
  t.after(() => server.close());

  const tomList = await fetch(`${baseUrl}/sandbox/list-files`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer tom-secret',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ path: '.' }),
  });

  const billReset = await fetch(`${baseUrl}/sandbox/reset`, {
    method: 'POST',
    headers: { Authorization: 'Bearer bill-secret' },
  });

  const tomRead = await fetch(`${baseUrl}/sandbox/read-file`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer tom-secret',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ path: 'app/index.js' }),
  });

  assert.deepEqual(await tomList.json(), {
    path: '.',
    files: ['tom/default/a.txt'],
  });
  assert.deepEqual(await billReset.json(), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'test',
  });
  assert.deepEqual(await tomRead.json(), {
    path: 'app/index.js',
    content: 'tom:default:app/index.js',
  });

  assert.deepEqual(calls, [
    ['listFiles', 'tom', 'default', '.'],
    ['reset', 'bill', 'default'],
    ['readFile', 'tom', 'default', 'app/index.js'],
  ]);
});

test('start and run-command stay tenant-scoped under mixed traffic', async (t) => {
  const { server, baseUrl, calls } = await startServer();
  t.after(() => server.close());

  const [tomStart, billStart, tomCommand, billCommand] = await Promise.all([
    fetch(`${baseUrl}/sandbox/start`, { method: 'POST', headers: { Authorization: 'Bearer tom-secret' } }),
    fetch(`${baseUrl}/sandbox/start`, { method: 'POST', headers: { Authorization: 'Bearer bill-secret' } }),
    fetch(`${baseUrl}/sandbox/run-command`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tom-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'pwd' }),
    }),
    fetch(`${baseUrl}/sandbox/run-command`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bill-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'pwd' }),
    }),
  ]);

  assert.equal((await tomStart.json()).workspaceId, 'ws-tom-default');
  assert.equal((await billStart.json()).workspaceId, 'ws-bill-default');
  assert.equal((await tomCommand.json()).stdout, 'tom:default');
  assert.equal((await billCommand.json()).stdout, 'bill:default');

  assert.ok(calls.some((entry) => entry[0] === 'start' && entry[1] === 'tom' && entry[2] === 'default'));
  assert.ok(calls.some((entry) => entry[0] === 'start' && entry[1] === 'bill' && entry[2] === 'default'));
  assert.ok(calls.some((entry) => entry[0] === 'runCommand' && entry[1] === 'tom' && entry[2] === 'default'));
  assert.ok(calls.some((entry) => entry[0] === 'runCommand' && entry[1] === 'bill' && entry[2] === 'default'));
});

test('one HTTP tenant can manage multiple named sandboxes', async (t) => {
  const { server, baseUrl, calls } = await startServer();
  t.after(() => server.close());

  const [defaultStart, crmStart, crmList] = await Promise.all([
    fetch(`${baseUrl}/sandbox/start`, { method: 'POST', headers: { Authorization: 'Bearer tom-secret' } }),
    fetch(`${baseUrl}/sandbox/start`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tom-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sandbox: 'crm-prototype' }),
    }),
    fetch(`${baseUrl}/sandbox/list-files`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tom-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sandbox: 'crm-prototype', path: '.' }),
    }),
  ]);

  assert.equal((await defaultStart.json()).workspaceId, 'ws-tom-default');
  assert.equal((await crmStart.json()).workspaceId, 'ws-tom-crm-prototype');
  assert.deepEqual(await crmList.json(), {
    path: '.',
    files: ['tom/crm-prototype/a.txt'],
  });

  assert.ok(calls.some((entry) => entry[0] === 'start' && entry[1] === 'tom' && entry[2] === 'default'));
  assert.ok(calls.some((entry) => entry[0] === 'start' && entry[1] === 'tom' && entry[2] === 'crm-prototype'));
  assert.ok(calls.some((entry) => entry[0] === 'listFiles' && entry[1] === 'tom' && entry[2] === 'crm-prototype'));
});
