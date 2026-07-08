import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateKeyPairSync } from 'node:crypto';

import { FileManagedIdentityStore } from '../dist/management/index.js';
import { createHttpServer } from '../dist/server/httpServer.js';
import { createAuthFailureRateLimiter } from '../dist/server/rateLimit.js';
import { InMemoryTelemetry } from '../dist/server/telemetry.js';

// Boundary regressions for the first unauthenticated mutating route:
//  (e) the signup limiter is a dedicated budget — signup failures never eat
//      the data-plane/management auth-failure budget, and vice versa;
//  (f) /signup never shadows the /admin/* and /management/* auth walls or the
//      public admin UI dispatch ordering;
//  (i) limiter keys respect TRUST_PROXY rightmost-XFF semantics.

function createOperations() {
  return {
    async status() {
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' };
    },
  };
}

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-signup-boundary-'));
  return new FileManagedIdentityStore({ filePath: join(dir, 'managed.json') });
}

async function startServer({ signupEnabled = true, signupRateLimiter } = {}) {
  const store = makeStore();
  const telemetry = new InMemoryTelemetry();
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'tenant-1', key: 'tenant-secret', scopes: ['read', 'write', 'exec'] }],
    managementKey: 'manage-secret',
    managedIdentityStore: store,
    telemetry,
    logger: () => {},
    signup: { enabled: signupEnabled, rateLimiter: signupRateLimiter },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, store, telemetry };
}

const badSignup = (baseUrl, headers = {}) =>
  fetch(`${baseUrl}/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({
      inviteCode: 'inv_00000000000000000000000000000000',
      slug: 'nobody',
      displayName: 'Nobody',
      publicKey: generateKeyPairSync('ec', { namedCurve: 'P-256', publicKeyEncoding: { format: 'jwk' }, privateKeyEncoding: { format: 'jwk' } }).publicKey,
    }),
  });

test('signup (e): dedicated limiter throttles signup without touching auth budgets', async (t) => {
  const signupRateLimiter = createAuthFailureRateLimiter({ maxFailures: 3, windowMs: 60_000 });
  const { server, baseUrl } = await startServer({ signupRateLimiter });
  t.after(() => server.close());

  for (let i = 0; i < 3; i += 1) {
    const response = await badSignup(baseUrl);
    assert.equal(response.status, 403, 'pre-throttle failures are invite rejections');
  }
  const throttled = await badSignup(baseUrl);
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get('retry-after')) >= 1, '429 must carry Retry-After');

  // The shared auth-failure budget must be untouched: data-plane and
  // management requests with bad credentials still get 401, not 429.
  const dataPlane = await fetch(`${baseUrl}/sandbox/status`, { headers: { Authorization: 'Bearer wrong-key' } });
  assert.equal(dataPlane.status, 401, 'signup spam must not lock the data plane');
  const management = await fetch(`${baseUrl}/management/accounts`, { headers: { Authorization: 'Bearer wrong-key' } });
  assert.equal(management.status, 401, 'signup spam must not lock the management plane');

  // And the inverse: auth failures elsewhere must not consume the signup
  // budget. A fresh server, spam the data plane below its own throttle, then
  // confirm signup still gets its full dedicated budget.
  const second = await startServer({ signupRateLimiter: createAuthFailureRateLimiter({ maxFailures: 2, windowMs: 60_000 }) });
  t.after(() => second.server.close());
  for (let i = 0; i < 5; i += 1) {
    await fetch(`${second.baseUrl}/sandbox/status`, { headers: { Authorization: 'Bearer wrong-key' } });
  }
  const firstSignup = await badSignup(second.baseUrl);
  assert.equal(firstSignup.status, 403, 'signup budget must be independent of data-plane failures');
});

test('signup (f): /signup does not shadow auth walls or admin UI dispatch (flag on and off)', async (t) => {
  for (const signupEnabled of [true, false]) {
    const { server, baseUrl } = await startServer({ signupEnabled });
    t.after(() => server.close());

    // Management/admin walls intact.
    const management = await fetch(`${baseUrl}/management/accounts`);
    assert.equal(management.status, 401, `flag=${signupEnabled}: /management/* stays walled`);
    const adminClients = await fetch(`${baseUrl}/admin/clients`);
    assert.equal(adminClients.status, 401, `flag=${signupEnabled}: /admin/* stays walled`);
    const metrics = await fetch(`${baseUrl}/metrics`);
    assert.equal(metrics.status, 401, `flag=${signupEnabled}: /metrics stays walled`);

    // Admin UI stays public (dispatches before the wall).
    const adminUi = await fetch(`${baseUrl}/admin/ui`);
    assert.equal(adminUi.status, 200, `flag=${signupEnabled}: admin UI stays reachable`);

    // Signup route behavior tracks the flag.
    const post = await badSignup(baseUrl);
    assert.equal(post.status, signupEnabled ? 403 : 404, `flag=${signupEnabled}: POST /signup`);

    // Health stays public.
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
  }
});

test('signup (i): TRUST_PROXY=true gives distinct rightmost-XFF identities independent budgets', async (t) => {
  process.env.TRUST_PROXY = 'true';
  t.after(() => {
    delete process.env.TRUST_PROXY;
  });

  const signupRateLimiter = createAuthFailureRateLimiter({ maxFailures: 2, windowMs: 60_000 });
  const { server, baseUrl } = await startServer({ signupRateLimiter });
  t.after(() => server.close());

  // Exhaust client A's budget.
  for (let i = 0; i < 2; i += 1) {
    await badSignup(baseUrl, { 'X-Forwarded-For': '203.0.113.1' });
  }
  const aThrottled = await badSignup(baseUrl, { 'X-Forwarded-For': '203.0.113.1' });
  assert.equal(aThrottled.status, 429, 'client A is throttled');

  // Client B (different rightmost hop) still has its own budget.
  const bFresh = await badSignup(baseUrl, { 'X-Forwarded-For': '203.0.113.2' });
  assert.equal(bFresh.status, 403, 'client B must not share client A\'s bucket');

  // Only the RIGHTMOST hop counts: a spoofed leftmost entry with A's
  // exhausted identity must not frame client C.
  const cFramed = await badSignup(baseUrl, { 'X-Forwarded-For': '203.0.113.1, 203.0.113.3' });
  assert.equal(cFramed.status, 403, 'leftmost (client-supplied) hops must be ignored');
});

test('signup (i): with TRUST_PROXY off, XFF is ignored and all clients share the socket identity', async (t) => {
  delete process.env.TRUST_PROXY;
  const signupRateLimiter = createAuthFailureRateLimiter({ maxFailures: 2, windowMs: 60_000 });
  const { server, baseUrl } = await startServer({ signupRateLimiter });
  t.after(() => server.close());

  await badSignup(baseUrl, { 'X-Forwarded-For': '203.0.113.1' });
  await badSignup(baseUrl, { 'X-Forwarded-For': '203.0.113.2' });
  const third = await badSignup(baseUrl, { 'X-Forwarded-For': '203.0.113.3' });
  assert.equal(third.status, 429, 'without TRUST_PROXY the spoofable header must not split buckets');
});
