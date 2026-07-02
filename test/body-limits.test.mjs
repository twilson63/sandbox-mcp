import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';

import { createHttpServer } from '../dist/server/httpServer.js';

const KEY = 'body-limit-secret';

function createOperations() {
  return {
    async writeFile(input) {
      return { ok: true, path: input.path, bytes: Buffer.byteLength(input.content, 'utf8') };
    },
    async readFile(input) {
      return { path: input.path, content: 'hello' };
    },
    async pullFiles(input) {
      return { files: input.paths.map((path) => ({ path, content: '', encoding: 'utf8', bytes: 0 })) };
    },
    async pushFiles(input) {
      return { ok: true, files: input.files.map((file) => ({ path: file.path, bytes: 0 })), bytes: 0 };
    },
    async runCommand(input) {
      return { command: input.command, exitCode: 0, stdout: '', stderr: '' };
    },
  };
}

async function startServer() {
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'test-client', key: KEY, scopes: ['read', 'write', 'exec'] }],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

async function post(port, path, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', ...headers },
    body,
  });
  return { status: response.status, body: await response.json().catch(() => undefined) };
}

test('data-plane body over 10 MiB is rejected with 413', async () => {
  const { server, port } = await startServer();
  try {
    const content = 'x'.repeat(11 * 1024 * 1024);
    const { status } = await post(port, '/sandbox/write-file', JSON.stringify({ path: '/tmp/a', content }));
    assert.equal(status, 413);
  } finally {
    server.close();
  }
});

test('data-plane body under the limit passes validation and succeeds', async () => {
  const { server, port } = await startServer();
  try {
    const content = 'x'.repeat(1024 * 1024);
    const { status } = await post(port, '/sandbox/write-file', JSON.stringify({ path: '/tmp/a', content }));
    assert.equal(status, 200);
  } finally {
    server.close();
  }
});

test('a lying Content-Length does not bypass the streamed byte cap', async () => {
  const { server, port } = await startServer();
  try {
    const status = await new Promise((resolve) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          path: '/sandbox/write-file',
          method: 'POST',
          headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
        },
        (res) => {
          res.resume();
          // Stop uploading as soon as the early 413 arrives; ending or
          // aborting first can RST the socket and discard the response.
          resolve(res.statusCode);
          req.destroy();
        },
      );
      req.on('error', () => {});
      // Stream 12 MiB in chunks with no (honest) Content-Length and no end():
      // the server must reject from streamed byte count alone.
      const chunk = 'y'.repeat(1024 * 1024);
      req.write('{"path":"/tmp/a","content":"');
      for (let i = 0; i < 12; i += 1) req.write(chunk);
    });
    assert.equal(status, 413);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('oversized path is rejected with 400', async () => {
  const { server, port } = await startServer();
  try {
    const { status, body } = await post(port, '/sandbox/read-file', JSON.stringify({ path: 'p'.repeat(5000) }));
    assert.equal(status, 400);
    assert.match(body.error, /path exceeds/);
  } finally {
    server.close();
  }
});

test('oversized command is rejected with 400', async () => {
  const { server, port } = await startServer();
  try {
    const { status } = await post(port, '/sandbox/run-command', JSON.stringify({ command: 'c'.repeat(65 * 1024) }));
    assert.equal(status, 400);
  } finally {
    server.close();
  }
});

test('201-entry paths array is rejected with 400', async () => {
  const { server, port } = await startServer();
  try {
    const paths = Array.from({ length: 201 }, (_, i) => `/tmp/file-${i}`);
    const { status, body } = await post(port, '/sandbox/pull-files', JSON.stringify({ paths }));
    assert.equal(status, 400);
    assert.match(body.error, /entry limit/);
  } finally {
    server.close();
  }
});

test('101-file push is rejected with 400', async () => {
  const { server, port } = await startServer();
  try {
    const files = Array.from({ length: 101 }, (_, i) => ({ path: `/tmp/f-${i}`, content: 'x' }));
    const { status, body } = await post(port, '/sandbox/push-files', JSON.stringify({ files }));
    assert.equal(status, 400);
    assert.match(body.error, /file limit/);
  } finally {
    server.close();
  }
});

test('MCP endpoint returns 400 (not 500) for malformed JSON', async () => {
  const { server, port } = await startServer();
  try {
    const { status } = await post(port, '/mcp', '{invalid json');
    assert.equal(status, 400);
  } finally {
    server.close();
  }
});

test('MCP endpoint returns 413 for oversized bodies', async () => {
  const { server, port } = await startServer();
  try {
    const { status } = await post(port, '/mcp', JSON.stringify({ jsonrpc: '2.0', method: 'x', params: { blob: 'z'.repeat(11 * 1024 * 1024) } }));
    assert.equal(status, 413);
  } finally {
    server.close();
  }
});
