import test from 'node:test';
import assert from 'node:assert/strict';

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

test('health endpoint is public', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    configured: true,
    auth: { apiKeysConfigured: 1 },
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
    auth: { apiKeysConfigured: 0 },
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

test('server returns 404 for unknown routes', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/missing`, {
    headers: { Authorization: 'Bearer secret' },
  });

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'Not found' });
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
