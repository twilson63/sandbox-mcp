import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { createMcpHttpHandler } from '../dist/server/httpMcp.js';

const KEY = 'ttl-secret';

test('idle MCP sessions expire after the TTL and the map drains to 0', async (t) => {
  const handler = createMcpHttpHandler({
    operations: {
      async status() {
        return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' };
      },
    },
    apiKeys: [{ name: 'ttl-client', key: KEY, scopes: ['read'] }],
    sessionTtlMs: 200,
  });
  const server = createServer((request, response) => void handler(request, response));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = server.address().port;

  const client = new Client({ name: 'ttl-test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${KEY}` } },
  });
  await client.connect(transport);
  assert.equal(handler.sessionCount(), 1);
  const sessionId = transport.sessionId;
  assert.ok(sessionId);

  // Idle past the TTL: the sweep (interval = min(ttl, 60s) = 200ms) evicts.
  await delay(600);
  assert.equal(handler.sessionCount(), 0);

  // The stale session id is no longer usable.
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
      'mcp-session-id': sessionId,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 }),
  });
  assert.equal(response.status, 404);
});

test('active MCP sessions are kept alive by use', async (t) => {
  const handler = createMcpHttpHandler({
    operations: {
      async status() {
        return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' };
      },
    },
    apiKeys: [{ name: 'ttl-client', key: KEY, scopes: ['read'] }],
    sessionTtlMs: 400,
  });
  const server = createServer((request, response) => void handler(request, response));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = server.address().port;

  const client = new Client({ name: 'ttl-test-2', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${KEY}` } },
  });
  await client.connect(transport);

  // Keep touching the session more often than the TTL.
  for (let i = 0; i < 4; i += 1) {
    await delay(150);
    await client.listTools();
  }
  assert.equal(handler.sessionCount(), 1);
  await client.close();
});
