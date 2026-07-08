import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateKeyPairSync } from 'node:crypto';

import { SignJWT, importJWK } from 'jose';

import { FileManagedIdentityStore } from '../dist/management/index.js';
import { createHttpServer } from '../dist/server/httpServer.js';
import { InMemoryTelemetry } from '../dist/server/telemetry.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeP256KeyPair() {
  return generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { format: 'jwk' },
    privateKeyEncoding: { format: 'jwk' },
  });
}

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-signup-'));
  return new FileManagedIdentityStore({ filePath: join(dir, 'managed.json') });
}

/** Wrap a store so every method call is recorded (flag-off isolation proof). */
function spyStore(store) {
  const calls = [];
  const proxy = new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args) => {
        calls.push(String(prop));
        return value.apply(target, args);
      };
    },
  });
  return { proxy, calls };
}

function createOperations() {
  return {
    async status() {
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' };
    },
  };
}

async function startServer({ store = makeStore(), signup = { enabled: true }, storeOverride } = {}) {
  const auditEvents = [];
  const telemetry = new InMemoryTelemetry();
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'tenant-1', key: 'tenant-secret', scopes: ['read', 'write', 'exec'] }],
    managementKey: 'manage-secret',
    managedIdentityStore: storeOverride ?? store,
    onAuditEvent: (event) => auditEvents.push(event),
    telemetry,
    logger: () => {},
    signup,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  assert.ok(port);
  return { server, baseUrl: `http://127.0.0.1:${port}`, auditEvents, store, telemetry };
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

async function signup(baseUrl, body) {
  return fetch(`${baseUrl}/signup`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) });
}

// ─── (a) flag off ⇒ 404 with zero store access ──────────────────────────────

test('signup (a): flag off means 404 and zero store calls on /signup paths', async (t) => {
  const { proxy, calls } = spyStore(makeStore());
  const { server, baseUrl } = await startServer({ storeOverride: proxy, signup: { enabled: false } });
  t.after(() => server.close());

  const keyPair = makeP256KeyPair();
  const post = await signup(baseUrl, { inviteCode: 'inv_x', slug: 'someone', displayName: 'X', publicKey: keyPair.publicKey });
  assert.equal(post.status, 404);
  const get = await fetch(`${baseUrl}/signup`);
  assert.equal(get.status, 404);
  const asset = await fetch(`${baseUrl}/signup/app.js`);
  assert.equal(asset.status, 404);

  assert.deepEqual(calls, [], 'flag-off /signup requests must never touch the identity store');
});

// ─── (b) happy path: 201 and the account is immediately JWT-usable ──────────

test('signup (b)(h): happy path returns creds and a self-signed JWT authorizes /sandbox/status', async (t) => {
  const { server, baseUrl, store, auditEvents, telemetry } = await startServer({});
  t.after(() => server.close());

  const invite = await store.createInvite({ note: 'e2e' });
  const keyPair = makeP256KeyPair();
  const response = await signup(baseUrl, {
    inviteCode: invite.plaintextCode,
    slug: 'new-tenant',
    displayName: 'New Tenant',
    publicKey: keyPair.publicKey,
  });
  assert.equal(response.status, 201);
  const created = await response.json();
  assert.equal(created.account.slug, 'new-tenant');
  assert.equal(created.account.status, 'active', 'account must be active once the invite is consumed');
  assert.equal(created.account.signup.inviteId, invite.record.inviteId);
  assert.equal(created.jwtKeys.length, 1, 'response follows formatAdminClient shape');
  assert.equal(created.signing[0].claims.iss, 'new-tenant');

  // Conservative default capabilities.
  assert.equal(created.account.capabilities.maxSandboxes, 1);
  assert.equal(created.account.capabilities.persistenceAllowed, false);

  // Mint a JWT exactly as the signing recipe says and hit the data plane.
  const recipe = created.signing[0];
  const token = await new SignJWT({ iss: recipe.claims.iss, sub: recipe.claims.sub, scopes: recipe.claims.scopes })
    .setProtectedHeader(recipe.header)
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(await importJWK(keyPair.privateKey, 'ES256'));
  const status = await fetch(`${baseUrl}/sandbox/status`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(status.status, 200, 'freshly signed-up account must authenticate immediately');
  assert.equal(status.headers.get('x-authenticated-client'), 'new-tenant');

  // (h) audit: signup.redeem carries inviteId + accountId, never the code.
  const redeemEvent = auditEvents.find((event) => event.action === 'signup.redeem');
  assert.ok(redeemEvent);
  assert.equal(redeemEvent.actorType, 'public');
  assert.equal(redeemEvent.targetType, 'invite');
  assert.equal(redeemEvent.targetId, invite.record.inviteId);
  assert.equal(redeemEvent.meta.accountId, created.account.accountId);
  assert.ok(!JSON.stringify(auditEvents).includes(invite.plaintextCode));

  const snapshot = telemetry.getSnapshot();
  assert.equal(snapshot.signup.attempts, 1);
  assert.equal(snapshot.signup.succeeded, 1);
});

// ─── (c) private key material is rejected and nothing persists ───────────────

test('signup (c): private JWK and private PEM are rejected; nothing is stored', async (t) => {
  const { server, baseUrl, store } = await startServer({});
  t.after(() => server.close());

  const invite = await store.createInvite({ note: 'private-key-probe' });
  const keyPair = makeP256KeyPair();

  const privateJwk = await signup(baseUrl, {
    inviteCode: invite.plaintextCode,
    slug: 'oops-private',
    displayName: 'Oops',
    publicKey: keyPair.privateKey, // contains `d`
  });
  assert.equal(privateJwk.status, 400);
  const jwkError = (await privateJwk.json()).error;
  assert.match(jwkError, /private key/i);
  assert.match(jwkError, /nothing was stored/i);
  assert.match(jwkError, /fresh keypair/i);

  const privatePem = await signup(baseUrl, {
    inviteCode: invite.plaintextCode,
    slug: 'oops-pem',
    displayName: 'Oops PEM',
    publicKey: '-----BEGIN PRIVATE KEY-----\nMIG...\n-----END PRIVATE KEY-----',
  });
  assert.equal(privatePem.status, 400);
  assert.match((await privatePem.json()).error, /private key/i);

  assert.deepEqual(await store.listAccounts(), [], 'rejected submissions must not create accounts');
  assert.equal((await store.getInvite(invite.record.inviteId)).redemptions, 0, 'rejected submissions must not consume the invite');
});

// ─── F1: malformed invite codes are rejected before any store lookup ────────

test('signup: malformed invite codes are rejected pre-lookup (no scrypt amplification)', async (t) => {
  const store = makeStore();
  // Seed many invites so a broad prefix match would be expensive if it ran.
  for (let i = 0; i < 20; i += 1) await store.createInvite({ note: `seed-${i}` });
  const { proxy, calls } = spyStore(store);
  const { server, baseUrl } = await startServer({ storeOverride: proxy });
  t.after(() => server.close());

  const keyPair = makeP256KeyPair();
  for (const bad of ['inv_', 'inv_short', 'inv_' + 'g'.repeat(32), 'nope', 'inv_' + 'a'.repeat(64)]) {
    calls.length = 0;
    const response = await signup(baseUrl, { inviteCode: bad, slug: 'x-tenant', displayName: 'X', publicKey: keyPair.publicKey });
    assert.equal(response.status, 400, `malformed code ${JSON.stringify(bad)} must be 400`);
    assert.ok(!calls.includes('getInviteByCodePrefix'), `malformed code ${JSON.stringify(bad)} must not reach the invite store`);
  }
});

// ─── (d) slug rules only apply after a valid code (no enumeration oracle) ───

test('signup (d): reserved/duplicate slug errors are only reachable with a valid code', async (t) => {
  const { server, baseUrl, store } = await startServer({});
  t.after(() => server.close());

  const keyPair = makeP256KeyPair();

  // Invalid code + reserved slug → the code error, not the slug error.
  const probe = await signup(baseUrl, {
    inviteCode: 'inv_00000000000000000000000000000000',
    slug: 'admin',
    displayName: 'Probe',
    publicKey: keyPair.publicKey,
  });
  assert.equal(probe.status, 403);
  assert.match((await probe.json()).error, /invalid invite code/i);

  const invite = await store.createInvite({ note: 'slug-tests', maxRedemptions: 5 });
  const reserved = await signup(baseUrl, { inviteCode: invite.plaintextCode, slug: 'admin', displayName: 'A', publicKey: keyPair.publicKey });
  assert.equal(reserved.status, 400);
  assert.match((await reserved.json()).error, /reserved/i);

  const first = await signup(baseUrl, { inviteCode: invite.plaintextCode, slug: 'taken-slug', displayName: 'First', publicKey: keyPair.publicKey });
  assert.equal(first.status, 201);
  const dup = await signup(baseUrl, { inviteCode: invite.plaintextCode, slug: 'taken-slug', displayName: 'Second', publicKey: makeP256KeyPair().publicKey });
  assert.equal(dup.status, 409);
  assert.match((await dup.json()).error, /already taken/i);
});

// ─── (g) concurrent double-redeem of a single-use code ──────────────────────

test('signup (g): concurrent redeems of a single-use code yield exactly one account', async (t) => {
  const { server, baseUrl, store } = await startServer({});
  t.after(() => server.close());

  const invite = await store.createInvite({ note: 'race' });
  const [a, b] = await Promise.all([
    signup(baseUrl, { inviteCode: invite.plaintextCode, slug: 'racer-a', displayName: 'A', publicKey: makeP256KeyPair().publicKey }),
    signup(baseUrl, { inviteCode: invite.plaintextCode, slug: 'racer-b', displayName: 'B', publicKey: makeP256KeyPair().publicKey }),
  ]);

  const statuses = [a.status, b.status].sort();
  assert.equal(statuses[0], 201, 'exactly one signup must win');
  assert.ok([403, 409].includes(statuses[1]), `loser must be rejected, got ${statuses[1]}`);
  assert.equal((await store.listAccounts()).length, 1, 'loser account must not survive');
  assert.equal((await store.getInvite(invite.record.inviteId)).redemptions, 1);
});

// ─── (j) disabled-until-redeemed lifecycle + orphan audit ────────────────────

test('signup (j): failure before redeem leaves only an inert disabled account', async (t) => {
  const store = makeStore();
  // Simulate a crash between createJwtKey and redeemInvite.
  const failing = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'redeemInvite') {
        return async () => {
          throw new Error('simulated crash before redeem');
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { server, baseUrl } = await startServer({ storeOverride: failing });
  t.after(() => server.close());

  const invite = await store.createInvite({ note: 'crash' });
  const keyPair = makeP256KeyPair();
  const response = await signup(baseUrl, { inviteCode: invite.plaintextCode, slug: 'crashed', displayName: 'Crashed', publicKey: keyPair.publicKey });
  assert.equal(response.status, 500);
  assert.ok(!JSON.stringify(await response.json()).includes(invite.plaintextCode));

  const orphan = await store.getAccountBySlug('crashed');
  assert.equal(orphan?.status, 'disabled', 'crash-window account must be disabled (inert)');
  assert.equal((await store.getInvite(invite.record.inviteId)).redemptions, 0, 'invite must not be consumed');

  // The disabled account must fail JWT auth.
  const jwtKeys = await store.listJwtKeys(orphan.accountId);
  const token = await new SignJWT({ iss: 'crashed', sub: orphan.accountId, scopes: ['read'] })
    .setProtectedHeader({ alg: 'ES256', typ: 'JWT', kid: jwtKeys[0].keyId })
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(await importJWK(keyPair.privateKey, 'ES256'));
  const status = await fetch(`${baseUrl}/sandbox/status`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(status.status, 401, 'disabled orphan must not authenticate');
});

test('signup (j): compensating-delete failure emits the signup.orphan audit event', async (t) => {
  const store = makeStore();
  const failing = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'redeemInvite') {
        return async () => ({ redeemed: false, reason: 'exhausted' });
      }
      if (prop === 'deleteAccount') {
        return async () => {
          throw new Error('simulated delete failure');
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { server, baseUrl, auditEvents } = await startServer({ storeOverride: failing });
  t.after(() => server.close());

  const invite = await store.createInvite({ note: 'orphan' });
  const response = await signup(baseUrl, { inviteCode: invite.plaintextCode, slug: 'orphaned', displayName: 'Orphan', publicKey: makeP256KeyPair().publicKey });
  assert.equal(response.status, 409);

  const orphanEvent = auditEvents.find((event) => event.action === 'signup.orphan');
  assert.ok(orphanEvent, 'operators must be able to find undeletable orphans in the audit log');
  assert.equal(orphanEvent.targetType, 'account');
  assert.equal(orphanEvent.actorType, 'public');
});

// ─── (k) method handling + input bounds ──────────────────────────────────────

test('signup (k): non-GET/POST methods get 405 when enabled; oversized displayName rejected', async (t) => {
  const { server, baseUrl, store } = await startServer({});
  t.after(() => server.close());

  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    const response = await fetch(`${baseUrl}/signup`, { method });
    assert.equal(response.status, 405, `${method} /signup must be 405 when signup is enabled`);
    assert.equal(response.headers.get('allow'), 'GET, POST');
  }

  const invite = await store.createInvite({ note: 'bounds' });
  const longName = await signup(baseUrl, {
    inviteCode: invite.plaintextCode,
    slug: 'long-name',
    displayName: 'x'.repeat(257),
    publicKey: makeP256KeyPair().publicKey,
  });
  assert.equal(longName.status, 400);
  assert.match((await longName.json()).error, /256/);

  const garbageKey = await signup(baseUrl, {
    inviteCode: invite.plaintextCode,
    slug: 'garbage-key',
    displayName: 'Garbage',
    publicKey: { kty: 'EC', crv: 'P-256', x: '!!!not-base64url!!!', y: 'AA' },
  });
  assert.equal(garbageKey.status, 400, 'unusable coordinates must fail at signup, not at first JWT auth');
});

// ─── PEM public keys are accepted ────────────────────────────────────────────

test('signup: SPKI PEM public keys are accepted and normalized to a JWK', async (t) => {
  const { server, baseUrl, store } = await startServer({});
  t.after(() => server.close());

  const invite = await store.createInvite({ note: 'pem' });
  const pemPair = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const response = await signup(baseUrl, {
    inviteCode: invite.plaintextCode,
    slug: 'pem-tenant',
    displayName: 'PEM Tenant',
    publicKey: pemPair.publicKey,
  });
  assert.equal(response.status, 201);
  const created = await response.json();
  assert.equal(created.jwtKeys[0].publicKey.kty, 'EC');
  assert.equal(created.jwtKeys[0].publicKey.crv, 'P-256');
});

// ─── invite capability overrides + env defaults precedence ──────────────────

test('signup: capability precedence is builtin < operator default < invite override', async (t) => {
  const store = makeStore();
  const { server, baseUrl } = await startServer({
    store,
    signup: { enabled: true, defaultCapabilities: { maxSandboxes: 2, maxCheckpoints: 5 } },
  });
  t.after(() => server.close());

  const invite = await store.createInvite({ note: 'vip', capabilities: { maxSandboxes: 10 } });
  const response = await signup(baseUrl, { inviteCode: invite.plaintextCode, slug: 'vip-tenant', displayName: 'VIP', publicKey: makeP256KeyPair().publicKey });
  assert.equal(response.status, 201);
  const { account } = await response.json();
  assert.equal(account.capabilities.maxSandboxes, 10, 'invite override wins');
  assert.equal(account.capabilities.maxCheckpoints, 5, 'operator default beats builtin');
  assert.equal(account.capabilities.persistenceAllowed, false, 'builtin survives where nothing overrides');
});

// ─── enabled without a store ⇒ 503 ───────────────────────────────────────────

test('signup: enabled without an identity store returns 503', async (t) => {
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'tenant-1', key: 'tenant-secret', scopes: ['read'] }],
    signup: { enabled: true },
    logger: () => {},
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const response = await signup(baseUrl, { inviteCode: 'inv_x', slug: 'x', displayName: 'X', publicKey: {} });
  assert.equal(response.status, 503);
});
