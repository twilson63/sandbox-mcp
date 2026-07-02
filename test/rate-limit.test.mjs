import test from 'node:test';
import assert from 'node:assert/strict';

import { createHttpServer } from '../dist/server/httpServer.js';
import { createAuthFailureRateLimiter, clientKey } from '../dist/server/rateLimit.js';

const KEY = 'rate-limit-secret';

async function startServer(rateLimiter) {
  const server = createHttpServer({
    operations: { async status() { return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' }; } },
    apiKeys: [{ name: 'test-client', key: KEY, scopes: ['read'] }],
    rateLimiter,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

function get(port, path, token) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

test('limiter: throttles after maxFailures within the window, recovers after it', () => {
  let clock = 0;
  const limiter = createAuthFailureRateLimiter({ maxFailures: 3, windowMs: 1000, now: () => clock });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(limiter.check('1.2.3.4').throttled, false);
    limiter.recordFailure('1.2.3.4');
  }
  const throttled = limiter.check('1.2.3.4');
  assert.equal(throttled.throttled, true);
  assert.ok(throttled.retryAfterSeconds >= 1);
  // Other clients are unaffected.
  assert.equal(limiter.check('5.6.7.8').throttled, false);
  // Window expiry recovers.
  clock = 1001;
  assert.equal(limiter.check('1.2.3.4').throttled, false);
});

test('limiter: map size stays bounded under a 20k-IP synthetic flood', () => {
  const limiter = createAuthFailureRateLimiter({ maxFailures: 1, windowMs: 60_000, maxEntries: 10_000 });
  for (let i = 0; i < 20_000; i += 1) {
    limiter.recordFailure(`10.0.${Math.floor(i / 256)}.${i % 256}`);
  }
  assert.ok(limiter.size() <= 10_000, `size ${limiter.size()} exceeds cap`);
});

test('clientKey: uses the rightmost XFF hop only when trustProxy is on', () => {
  const request = {
    headers: { 'x-forwarded-for': 'spoofed-victim, 203.0.113.9' },
    socket: { remoteAddress: '10.0.0.1' },
  };
  assert.equal(clientKey(request, true), '203.0.113.9');
  assert.equal(clientKey(request, false), '10.0.0.1');
});

test('clientKey: a spoofed leftmost XFF value never selects the bucket', () => {
  const honest = { headers: { 'x-forwarded-for': '198.51.100.7' }, socket: { remoteAddress: '10.0.0.1' } };
  const spoofing = { headers: { 'x-forwarded-for': 'evil-rotation-42, 198.51.100.7' }, socket: { remoteAddress: '10.0.0.1' } };
  assert.equal(clientKey(honest, true), clientKey(spoofing, true));
});

test('REST: 11th bad-key attempt returns 429 with Retry-After; valid key throttled within window; recovery after window', async () => {
  let clock = 1_000_000;
  const limiter = createAuthFailureRateLimiter({ maxFailures: 10, windowMs: 60_000, now: () => clock });
  const { server, port } = await startServer(limiter);
  try {
    for (let i = 0; i < 10; i += 1) {
      const response = await get(port, '/sandbox/status', 'wrong-key');
      assert.equal(response.status, 401);
    }
    const throttled = await get(port, '/sandbox/status', 'wrong-key');
    assert.equal(throttled.status, 429);
    assert.ok(Number(throttled.headers.get('retry-after')) >= 1);

    // Within the window even a valid key is refused (protects scrypt work).
    const validThrottled = await get(port, '/sandbox/status', KEY);
    assert.equal(validThrottled.status, 429);

    // After the window the valid key works again.
    clock += 61_000;
    const recovered = await get(port, '/sandbox/status', KEY);
    assert.equal(recovered.status, 200);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('REST: /health is never rate limited', async () => {
  let clock = 2_000_000;
  const limiter = createAuthFailureRateLimiter({ maxFailures: 1, windowMs: 60_000, now: () => clock });
  const { server, port } = await startServer(limiter);
  try {
    await get(port, '/sandbox/status', 'bad');
    await get(port, '/sandbox/status', 'bad');
    const health = await get(port, '/health');
    assert.equal(health.status, 200);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('MCP: auth failures share the limiter and throttle with 429', async () => {
  let clock = 3_000_000;
  const limiter = createAuthFailureRateLimiter({ maxFailures: 2, windowMs: 60_000, now: () => clock });
  const { server, port } = await startServer(limiter);
  try {
    for (let i = 0; i < 2; i += 1) {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { Authorization: 'Bearer nope', 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(response.status, 401);
    }
    const throttled = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer nope', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(throttled.status, 429);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('management: auth failures throttle with 429', async () => {
  let clock = 4_000_000;
  const limiter = createAuthFailureRateLimiter({ maxFailures: 2, windowMs: 60_000, now: () => clock });
  const server = createHttpServer({
    operations: {},
    apiKeys: [{ name: 'test-client', key: KEY, scopes: ['read'] }],
    managementKey: 'mgmt-secret',
    rateLimiter: limiter,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    for (let i = 0; i < 2; i += 1) {
      const response = await fetch(`http://127.0.0.1:${port}/management/accounts`, { headers: { Authorization: 'Bearer nope' } });
      assert.equal(response.status, 401);
    }
    const throttled = await fetch(`http://127.0.0.1:${port}/management/accounts`, { headers: { Authorization: 'Bearer nope' } });
    assert.equal(throttled.status, 429);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
