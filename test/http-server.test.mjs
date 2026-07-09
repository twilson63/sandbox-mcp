import test from 'node:test';
import assert from 'node:assert/strict';

import { createHttpServer } from '../dist/server/httpServer.js';
import { ForbiddenError } from '../dist/server/authorization.js';

function createOperations() {
  return {
    async start(input = {}) {
      return { workspaceId: 'ws-1', state: 'running', previewUrl: null, provider: 'test', ...(input.snapshot ? { snapshot: input.snapshot } : {}) };
    },
    async listSnapshots() {
      return { snapshots: [{ name: 'browser' }, { name: 'node' }], defaultSnapshot: 'browser' };
    },
    async status() {
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' };
    },
    async createCheckpoint(input = {}) {
      return { checkpoint: { id: 'ckpt-1', name: input.name ?? 'checkpoint', description: input.description, sourceSandboxName: input.sandbox ?? 'default', sourceSandboxId: 'ws-1', state: 'ready', createdAt: '2026-06-23T00:00:00.000Z', updatedAt: '2026-06-23T00:00:00.000Z' } };
    },
    async listCheckpoints(input = {}) {
      return { checkpoints: [{ id: 'ckpt-1', name: 'checkpoint', sourceSandboxName: input.sandbox ?? 'default', sourceSandboxId: 'ws-1', state: 'ready', createdAt: '2026-06-23T00:00:00.000Z', updatedAt: '2026-06-23T00:00:00.000Z' }] };
    },
    async resumeCheckpoint(input) {
      if (input.sandbox === 'occupied') throw new ForbiddenError('Forbidden: sandbox occupied already exists');
      return { workspaceId: `ws-${input.sandbox}`, state: 'running', previewUrl: null, provider: 'test' };
    },
    async reset() {
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' };
    },
    async destroy() {
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' };
    },
    async archive() {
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
    async pullFiles(input) {
      return { files: input.paths.map((path) => ({ path, content: Buffer.from(`content:${path}`).toString(input.encoding ?? 'base64'), encoding: input.encoding ?? 'base64', bytes: Buffer.byteLength(`content:${path}`) })) };
    },
    async pushFiles(input) {
      const files = input.files.map((file) => ({ path: file.path, bytes: Buffer.byteLength(file.content, file.encoding === 'base64' ? 'base64' : 'utf8') }));
      return { ok: true, files, bytes: files.reduce((total, file) => total + file.bytes, 0) };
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

async function startServer() {
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'test-client', key: 'secret', scopes: ['read', 'write', 'exec'] }],
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  assert.ok(port);

  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
  };
}

test('health endpoint is public; metrics requires the management bearer', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    configured: true,
    commit: 'unknown',
    auth: { apiKeysConfigured: 1 },
    backend: null,
  });

  // No management key configured on this server: metrics is unavailable.
  const metrics = await fetch(`${baseUrl}/metrics`);
  assert.equal(metrics.status, 503);
});

test('metrics returns the snapshot for the management bearer only', async (t) => {
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'test-client', key: 'secret', scopes: ['read', 'write', 'exec'] }],
    managementKey: 'mgmt-secret',
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const unauthenticated = await fetch(`${baseUrl}/metrics`);
  assert.equal(unauthenticated.status, 401);

  const metrics = await fetch(`${baseUrl}/metrics`, { headers: { Authorization: 'Bearer mgmt-secret' } });
  assert.equal(metrics.status, 200);
  assert.deepEqual(await metrics.json(), {
    rest: { requests: 0, errors: 0, authFailures: 0 },
    // the unauthenticated probe above is itself a counted management failure
    management: { requests: 0, mutations: 0, authFailures: 1 },
    mcp: { sessionsStarted: 0, sessionsClosed: 0, toolCalls: 0, toolErrors: 0, authFailures: 0 },
    signup: { attempts: 0, succeeded: 0, failed: 0 },
  });
});

test('protected endpoint requires bearer auth', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/sandbox/status`);
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('www-authenticate'), 'Bearer');
  assert.deepEqual(await response.json(), { error: 'Missing Authorization header' });
});

test('unconfigured server still passes health but blocks protected routes', async (t) => {
  const server = createHttpServer({ operations: createOperations(), apiKeys: [] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  assert.ok(port);
  const baseUrl = `http://127.0.0.1:${port}`;

  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    ok: true,
    configured: false,
    commit: 'unknown',
    auth: { apiKeysConfigured: 0 },
    backend: null,
  });

  const protectedResponse = await fetch(`${baseUrl}/sandbox/status`);
  assert.equal(protectedResponse.status, 503);
  assert.deepEqual(await protectedResponse.json(), {
    error: 'Server not configured yet. Set SANDBOX_API_KEYS or SANDBOX_API_KEYS_JSON and redeploy.',
  });
});

test('protected endpoint works with valid bearer auth', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/sandbox/status`, {
    headers: { Authorization: 'Bearer secret' },
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-authenticated-client'), 'test-client');
  assert.deepEqual(await response.json(), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'test',
  });
});

test('snapshots endpoint requires read scope and returns allowed snapshots', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/sandbox/snapshots`, {
    headers: { Authorization: 'Bearer secret' },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    snapshots: [{ name: 'browser' }, { name: 'node' }],
    defaultSnapshot: 'browser',
  });
});

test('snapshots endpoint rejects credentials without read scope', async (t) => {
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'writer', key: 'writer-secret', scopes: ['write'] }],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const response = await fetch(`http://127.0.0.1:${port}/sandbox/snapshots`, {
    headers: { Authorization: 'Bearer writer-secret' },
  });

  assert.equal(response.status, 403);
  assert.match((await response.json()).error, /missing required scope read/);
});

test('start endpoint passes allowed snapshot and reports disallowed snapshot errors', async (t) => {
  const calls = [];
  const operations = {
    ...createOperations(),
    async start(input = {}) {
      calls.push(input);
      if (input.snapshot === 'bad') throw new ForbiddenError('Forbidden: snapshot bad is not allowed');
      return { workspaceId: 'ws-1', state: 'running', previewUrl: null, provider: 'test', snapshot: input.snapshot ?? null };
    },
  };
  const server = createHttpServer({
    operations,
    apiKeys: [{ name: 'test-client', key: 'secret', scopes: ['read', 'write', 'exec'] }],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const ok = await fetch(`${baseUrl}/sandbox/start`, {
    method: 'POST',
    headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ sandbox: 'browser-session', snapshot: 'browser' }),
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { workspaceId: 'ws-1', state: 'running', previewUrl: null, provider: 'test', snapshot: 'browser' });
  assert.deepEqual(calls[0], { snapshot: 'browser' });

  const denied = await fetch(`${baseUrl}/sandbox/start`, {
    method: 'POST',
    headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshot: 'bad' }),
  });
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: 'Forbidden: snapshot bad is not allowed' });
});

test('reset endpoint works with valid bearer auth', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/sandbox/reset`, {
    method: 'POST',
    headers: { Authorization: 'Bearer secret' },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'test',
  });
});

test('destroy endpoint works with valid bearer auth', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/sandbox/destroy`, {
    method: 'POST',
    headers: { Authorization: 'Bearer secret' },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'test',
  });
});

test('archive endpoint works with valid bearer auth', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/sandbox/archive`, {
    method: 'POST',
    headers: { Authorization: 'Bearer secret' },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'test',
  });
});

test('destroy/archive require the write scope (read-only key denied)', async (t) => {
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'reader', key: 'reader-secret', scopes: ['read'] }],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  for (const path of ['/sandbox/destroy', '/sandbox/archive', '/sandbox/reset']) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer reader-secret' },
    });
    assert.equal(res.status, 403, `${path} should be 403 for read-only key`);
    assert.match((await res.json()).error, /missing required scope write/);
  }
});

test('write-file validates JSON body and returns bytes', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/sandbox/write-file`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer secret',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ path: 'app/index.js', content: 'hello' }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    path: 'app/index.js',
    bytes: 5,
  });
});

test('bulk file sync endpoints pull and push files', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const pull = await fetch(`${baseUrl}/sandbox/pull-files`, {
    method: 'POST',
    headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: ['app/logo.png'] }),
  });
  assert.equal(pull.status, 200);
  assert.deepEqual(await pull.json(), {
    files: [{ path: 'app/logo.png', content: Buffer.from('content:app/logo.png').toString('base64'), encoding: 'base64', bytes: Buffer.byteLength('content:app/logo.png') }],
  });

  const push = await fetch(`${baseUrl}/sandbox/push-files`, {
    method: 'POST',
    headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ path: 'app/out.txt', content: 'hello' }] }),
  });
  assert.equal(push.status, 200);
  assert.deepEqual(await push.json(), { ok: true, files: [{ path: 'app/out.txt', bytes: 5 }], bytes: 5 });
});

test('server returns 404 for unknown routes', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/missing`, {
    headers: { Authorization: 'Bearer secret' },
  });

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'Not found' });
});

test('server returns 403 when bearer token lacks required scope', async (t) => {
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'read-only', key: 'read-secret', scopes: ['read'] }],
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  assert.ok(port);
  const baseUrl = `http://127.0.0.1:${port}`;

  const writeDenied = await fetch(`${baseUrl}/sandbox/write-file`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer read-secret',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ path: 'app/index.js', content: 'hello' }),
  });

  assert.equal(writeDenied.status, 403);
  assert.deepEqual(await writeDenied.json(), {
    error: 'Forbidden: missing required scope write for POST /sandbox/write-file',
  });

  const execDenied = await fetch(`${baseUrl}/sandbox/run-command`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer read-secret',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ command: 'pwd' }),
  });

  assert.equal(execDenied.status, 403);
  assert.deepEqual(await execDenied.json(), {
    error: 'Forbidden: missing required scope exec for POST /sandbox/run-command',
  });
});

test('server returns 400 for invalid json and invalid request bodies', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const badJson = await fetch(`${baseUrl}/sandbox/write-file`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer secret',
      'Content-Type': 'application/json',
    },
    body: '{not-json',
  });

  assert.equal(badJson.status, 400);
  assert.deepEqual(await badJson.json(), { error: 'Request body must be valid JSON' });

  const badBody = await fetch(`${baseUrl}/sandbox/preview`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer secret',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ port: 0 }),
  });

  assert.equal(badBody.status, 400);
  assert.deepEqual(await badBody.json(), { error: 'Request body field port must be a positive integer' });
});

test('checkpoint REST endpoints enforce scopes and wire create/list/resume', async (t) => {
  const calls = [];
  const operations = {
    ...createOperations(),
    async createCheckpoint(input, context) {
      calls.push(['create', context.tenantId, context.sandboxName, input]);
      return { checkpoint: { id: 'ckpt-1', name: input.name, sourceSandboxName: input.sandbox ?? 'default', sourceSandboxId: 'ws-1', state: 'ready', createdAt: 'now', updatedAt: 'now' } };
    },
    async listCheckpoints(input, context) {
      calls.push(['list', context.tenantId, input]);
      return { checkpoints: [{ id: 'ckpt-1', name: 'first', sourceSandboxName: input.sandbox ?? 'default', sourceSandboxId: 'ws-1', state: 'ready', createdAt: 'now', updatedAt: 'now' }] };
    },
    async resumeCheckpoint(input, context) {
      calls.push(['resume', context.tenantId, context.sandboxName, input]);
      return { workspaceId: 'ws-resumed', state: 'running', previewUrl: null, provider: 'test' };
    },
  };
  const server = createHttpServer({
    operations,
    apiKeys: [
      { name: 'writer', key: 'writer-secret', scopes: ['write'] },
      { name: 'reader', key: 'reader-secret', scopes: ['read'] },
    ],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const created = await fetch(`${baseUrl}/sandbox/checkpoints`, {
    method: 'POST',
    headers: { Authorization: 'Bearer writer-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ sandbox: 'default', name: 'first', description: 'desc', timeoutSeconds: 10 }),
  });
  assert.equal(created.status, 200);
  assert.equal((await created.json()).checkpoint.name, 'first');

  const listed = await fetch(`${baseUrl}/sandbox/checkpoints?sandbox=default`, { headers: { Authorization: 'Bearer reader-secret' } });
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).checkpoints.length, 1);

  const deniedList = await fetch(`${baseUrl}/sandbox/checkpoints`, { headers: { Authorization: 'Bearer writer-secret' } });
  assert.equal(deniedList.status, 403);

  const resumed = await fetch(`${baseUrl}/sandbox/resume`, {
    method: 'POST',
    headers: { Authorization: 'Bearer writer-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ checkpointId: 'ckpt-1', sandbox: 'resumed' }),
  });
  assert.equal(resumed.status, 200);
  assert.equal((await resumed.json()).workspaceId, 'ws-resumed');

  assert.deepEqual(calls, [
    ['create', 'writer', 'default', { sandbox: 'default', name: 'first', description: 'desc', timeoutSeconds: 10 }],
    ['list', 'reader', { sandbox: 'default' }],
    ['resume', 'writer', 'resumed', { checkpointId: 'ckpt-1', sandbox: 'resumed' }],
  ]);
});

test('checkpoint REST resume reports target sandbox collision as forbidden', async (t) => {
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'writer', key: 'writer-secret', scopes: ['write'] }],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const response = await fetch(`http://127.0.0.1:${server.address().port}/sandbox/resume`, {
    method: 'POST',
    headers: { Authorization: 'Bearer writer-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ checkpointId: 'ckpt-1', sandbox: 'occupied' }),
  });
  assert.equal(response.status, 403);
  assert.match((await response.json()).error, /already exists/);
});

test('checkpoint REST endpoints pass authenticated tenant for isolation', async (t) => {
  const checkpoints = new Map();
  const operations = {
    ...createOperations(),
    async createCheckpoint(input, context) {
      const checkpoint = { id: `${context.tenantId}-ckpt`, name: input.name, sourceSandboxName: input.sandbox ?? 'default', sourceSandboxId: 'ws-1', state: 'ready', createdAt: 'now', updatedAt: 'now' };
      checkpoints.set(`${context.tenantId}:${checkpoint.id}`, checkpoint);
      return { checkpoint };
    },
    async listCheckpoints(_input, context) {
      return { checkpoints: [...checkpoints.entries()].filter(([key]) => key.startsWith(`${context.tenantId}:`)).map(([, value]) => value) };
    },
    async resumeCheckpoint(input, context) {
      if (!checkpoints.has(`${context.tenantId}:${input.checkpointId}`)) throw new ForbiddenError('Forbidden: checkpoint not found');
      return { workspaceId: `ws-${input.sandbox}`, state: 'running', previewUrl: null, provider: 'test' };
    },
  };
  const server = createHttpServer({
    operations,
    apiKeys: [
      { name: 'tenant-a', key: 'a-secret', scopes: ['read', 'write'] },
      { name: 'tenant-b', key: 'b-secret', scopes: ['read', 'write'] },
    ],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const created = await fetch(`${baseUrl}/sandbox/checkpoints`, {
    method: 'POST',
    headers: { Authorization: 'Bearer a-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'a-only' }),
  });
  const checkpointId = (await created.json()).checkpoint.id;

  const bList = await fetch(`${baseUrl}/sandbox/checkpoints`, { headers: { Authorization: 'Bearer b-secret' } });
  assert.deepEqual((await bList.json()).checkpoints, []);

  const bResume = await fetch(`${baseUrl}/sandbox/resume`, {
    method: 'POST',
    headers: { Authorization: 'Bearer b-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ checkpointId, sandbox: 'stolen' }),
  });
  assert.equal(bResume.status, 403);
});

// ─── X-Sandbox-Env-* header injection (feat/sandbox-env-headers) ─────────────

function startEnvServer() {
  const captured = { runCommand: [], runApp: [] };
  const logs = [];
  const operations = {
    ...createOperations(),
    async runCommand(input, context) {
      captured.runCommand.push(context);
      return { command: input.command, exitCode: 0, stdout: 'ok', stderr: '' };
    },
    async runApp(context) {
      captured.runApp.push(context);
      return { workspaceId: 'ws-1', state: 'running', previewUrl: 'https://preview', provider: 'test' };
    },
  };
  const server = createHttpServer({
    operations,
    apiKeys: [{ name: 'test-client', key: 'secret', scopes: ['read', 'write', 'exec'] }],
    managementKey: 'mgmt-secret',
    logger: (event) => logs.push(event),
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, captured, logs });
    });
  });
}

const EXEC = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };

test('run-command receives per-request env from X-Sandbox-Env-* headers', async (t) => {
  const { server, baseUrl, captured } = await startEnvServer();
  t.after(() => server.close());

  const res = await fetch(`${baseUrl}/sandbox/run-command`, {
    method: 'POST',
    headers: { ...EXEC, 'X-Sandbox-Env-github_token': 'ghp_abc', 'X-Sandbox-Env-ELEVENLABS_API_KEY': 'el_xyz' },
    body: JSON.stringify({ command: 'echo hi' }),
  });
  assert.equal(res.status, 200);
  assert.equal(captured.runCommand.length, 1);
  assert.deepEqual(captured.runCommand[0].commandEnv, { GITHUB_TOKEN: 'ghp_abc', ELEVENLABS_API_KEY: 'el_xyz' });
});

test('no env headers → commandEnv is undefined (unchanged behavior)', async (t) => {
  const { server, baseUrl, captured } = await startEnvServer();
  t.after(() => server.close());

  const res = await fetch(`${baseUrl}/sandbox/run-command`, {
    method: 'POST', headers: EXEC, body: JSON.stringify({ command: 'echo hi' }),
  });
  assert.equal(res.status, 200);
  assert.equal(captured.runCommand[0].commandEnv, undefined);
});

test('blocklisted env name → 400 citing the name only, no propagation', async (t) => {
  const { server, baseUrl, captured } = await startEnvServer();
  t.after(() => server.close());

  const res = await fetch(`${baseUrl}/sandbox/run-command`, {
    method: 'POST',
    headers: { ...EXEC, 'X-Sandbox-Env-PATH': '/evil' },
    body: JSON.stringify({ command: 'echo hi' }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.match(body.error, /PATH is not allowed/);
  assert.ok(!body.error.includes('/evil'), 'error must not echo the value');
  assert.equal(captured.runCommand.length, 0, 'blocked request must not reach the command');
});

test('oversized env value (>8 KiB) and total (>24 KiB) → clean 400 via real fetch', async (t) => {
  const { server, baseUrl } = await startEnvServer();
  t.after(() => server.close());

  // Over per-value cap (9 KiB), under 32 KiB transport ceiling → reaches parser.
  const bigValue = 'x'.repeat(9 * 1024);
  const r1 = await fetch(`${baseUrl}/sandbox/run-command`, {
    method: 'POST', headers: { ...EXEC, 'X-Sandbox-Env-TOKEN': bigValue }, body: JSON.stringify({ command: 'echo hi' }),
  });
  assert.equal(r1.status, 400);
  assert.match((await r1.json()).error, /value exceeds/);

  // Over total cap: 4 × 7 KiB = 28 KiB, each value under the per-value cap.
  const chunk = 'x'.repeat(7 * 1024);
  const r2 = await fetch(`${baseUrl}/sandbox/run-command`, {
    method: 'POST',
    headers: { ...EXEC, 'X-Sandbox-Env-A': chunk, 'X-Sandbox-Env-B': chunk, 'X-Sandbox-Env-C': chunk, 'X-Sandbox-Env-D': chunk },
    body: JSON.stringify({ command: 'echo hi' }),
  });
  assert.equal(r2.status, 400);
  assert.match((await r2.json()).error, /total limit/);
});

test('SECURITY: a supplied secret value never appears in logs, response, or metrics (run-command + run-app)', async (t) => {
  const { server, baseUrl, logs } = await startEnvServer();
  t.after(() => server.close());

  const SENTINEL = 'SENTINEL-SECRET-3f9a2c71-deadbeef';

  const rc = await fetch(`${baseUrl}/sandbox/run-command`, {
    method: 'POST',
    headers: { ...EXEC, 'X-Sandbox-Env-GITHUB_TOKEN': SENTINEL },
    body: JSON.stringify({ command: 'echo hi' }), // does not echo the secret
  });
  assert.equal(rc.status, 200);
  assert.ok(!JSON.stringify(await rc.json()).includes(SENTINEL), 'response body must not contain the secret');

  const ra = await fetch(`${baseUrl}/sandbox/run-app`, {
    method: 'POST',
    headers: { ...EXEC, 'X-Sandbox-Env-GITHUB_TOKEN': SENTINEL },
    body: JSON.stringify({}),
  });
  assert.equal(ra.status, 200);
  assert.ok(!JSON.stringify(await ra.json()).includes(SENTINEL), 'run-app response must not contain the secret');

  // All captured log events across both requests.
  assert.ok(!JSON.stringify(logs).includes(SENTINEL), 'no log event may contain the secret');

  // Metrics snapshot.
  const metrics = await fetch(`${baseUrl}/metrics`, { headers: { Authorization: 'Bearer mgmt-secret' } });
  assert.ok(!JSON.stringify(await metrics.json()).includes(SENTINEL), 'metrics must not contain the secret');
});
