import test from 'node:test';
import assert from 'node:assert/strict';

import { createHttpServer } from '../dist/server/httpServer.js';

const MGMT = 'metrics-mgmt-secret';

async function startServer(options = {}) {
  const server = createHttpServer({
    operations: {},
    apiKeys: [{ name: 'tenant', key: 'tenant-key', scopes: ['read'] }],
    managementKey: MGMT,
    ...options,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

test('GET /metrics without auth returns 401', async () => {
  const { server, port } = await startServer();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/metrics`);
    assert.equal(response.status, 401);
  } finally {
    server.close();
  }
});

test('GET /metrics rejects a data-plane tenant key', async () => {
  const { server, port } = await startServer();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/metrics`, { headers: { Authorization: 'Bearer tenant-key' } });
    assert.equal(response.status, 401);
  } finally {
    server.close();
  }
});

test('GET /metrics returns the telemetry snapshot for the management bearer', async () => {
  const { server, port } = await startServer();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/metrics`, { headers: { Authorization: `Bearer ${MGMT}` } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(body && typeof body === 'object');
  } finally {
    server.close();
  }
});

test('GET /health stays public and omits raw backend error strings', async () => {
  const { server, port } = await startServer({
    healthProbe: async () => {
      throw new Error('connect ECONNREFUSED internal-db.private:5432');
    },
  });
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(response.status, 200);
    const text = await response.text();
    const body = JSON.parse(text);
    assert.equal(body.ok, true);
    assert.equal(body.backend.ok, false);
    assert.ok(!text.includes('ECONNREFUSED'), 'raw probe error leaked');
    assert.ok(!text.includes('internal-db'), 'infra hostname leaked');
  } finally {
    server.close();
  }
});
