import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { generateKeyPairSync } from 'node:crypto';
import { SignJWT, importJWK } from 'jose';

import { createHttpServer } from '../dist/server/httpServer.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { FileManagedIdentityStore } from '../dist/management/index.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeP256KeyPair() {
  return generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { format: 'jwk', keyUsage: ['verify'] },
    privateKeyEncoding: { format: 'jwk', keyUsage: ['sign'] },
  });
}

async function signJwt(keyPair, payload, options = {}) {
  const { kid, expiresIn = '2h' } = options;
  const jwt = new SignJWT(payload)
    .setProtectedHeader({ alg: 'ES256', typ: 'JWT', ...(kid ? { kid } : {}) })
    .setIssuedAt();
  if (expiresIn !== null) jwt.setExpirationTime(expiresIn);
  return jwt.sign(await importJWK(keyPair.privateKey, 'ES256'));
}

async function startServerWithJwtKeys({ scopes = ['read', 'write', 'exec'] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-jwt-'));
  const store = new FileManagedIdentityStore({ filePath: join(dir, 'managed.json') });

  const account = await store.createAccount({ slug: 'scout-org', displayName: 'Scout Org' });
  const keyPair = makeP256KeyPair();
  const jwtKey = await store.createJwtKey({
    accountId: account.accountId,
    name: 'scout-primary',
    publicKey: keyPair.publicKey,
    scopes,
  });

  return {
    store, account, keyPair, jwtKey,
    token: await signJwt(keyPair, {
      iss: account.slug,
      sub: account.accountId,
      scopes,
    }, { kid: jwtKey.record.keyId }),
  };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function closeServer(server) {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function createMockOperations() {
  return {
    async status(context) { return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test', tenantId: context.tenantId }; },
    async start() { return { workspaceId: 'ws-1', state: 'running', previewUrl: null, provider: 'test' }; },
    async reset() { return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' }; },
    async destroy() { return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' }; },
    async archive() { return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' }; },
    async listFiles() { return { files: ['app/index.js'] }; },
    async readFile() { return { path: 'app/index.js', content: 'hello' }; },
    async writeFile() { return { ok: true, path: 'app/index.js', bytes: 5 }; },
    async pullFiles() { return { files: [] }; },
    async pushFiles() { return { ok: true, files: [], bytes: 0 }; },
    async runCommand() { return { command: 'pwd', exitCode: 0, stdout: 'ok', stderr: '' }; },
    async runApp() { return { workspaceId: 'ws-1', state: 'running', previewUrl: 'https://preview', provider: 'test' }; },
    async preview() { return { workspaceId: 'ws-1', state: 'running', previewUrl: 'https://preview/4646', provider: 'test' }; },
  };
}

function createServer({ store, apiKeys = [], adminToken, managementKey } = {}) {
  return createHttpServer({
    operations: createMockOperations(),
    apiKeys,
    adminToken,
    managementKey,
    managedIdentityStore: store,
  });
}

// ─── Tests ──────────────────────────────────────────────────────────────────

test('JWT auth: REST /sandbox/status with valid JWT binds tenant to stored account slug', async () => {
  const { store, token } = await startServerWithJwtKeys();
  const server = createServer({ store });
  const port = await listen(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/sandbox/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.provider, 'test');
    assert.equal(body.tenantId, 'scout-org');
    assert.equal(res.headers.get('x-authenticated-client'), 'scout-org');
  } finally {
    await closeServer(server);
  }
});

test('JWT auth: REST /sandbox/write-file rejects token without write scope', async () => {
  const { store, account, keyPair, jwtKey } = await startServerWithJwtKeys({ scopes: ['read'] });
  const token = await signJwt(keyPair, {
    iss: account.slug,
    sub: account.accountId,
    scopes: ['read'],
  }, { kid: jwtKey.record.keyId });

  const server = createServer({ store });
  const port = await listen(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/sandbox/write-file`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ path: 'app/x.js', content: 'x' }),
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.ok(body.error.includes('write'), `expected write scope error, got: ${body.error}`);
  } finally {
    await closeServer(server);
  }
});

test('JWT auth: scope escalation beyond registered key scopes returns 401', async () => {
  const { store, account, keyPair, jwtKey } = await startServerWithJwtKeys({ scopes: ['read'] });
  const token = await signJwt(keyPair, {
    iss: account.slug,
    sub: account.accountId,
    scopes: ['read', 'write'],
  }, { kid: jwtKey.record.keyId });

  const server = createServer({ store });
  const port = await listen(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/sandbox/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.match(body.error, /Invalid API key|scopes exceed/);
  } finally {
    await closeServer(server);
  }
});

test('JWT auth: wrong subject and issuer are rejected', async () => {
  const { store, account, keyPair, jwtKey } = await startServerWithJwtKeys();
  const server = createServer({ store });
  const port = await listen(server);
  try {
    const wrongSub = await signJwt(keyPair, {
      iss: account.slug,
      sub: 'other-account',
      scopes: ['read'],
    }, { kid: jwtKey.record.keyId });
    const wrongSubRes = await fetch(`http://127.0.0.1:${port}/sandbox/status`, {
      headers: { Authorization: `Bearer ${wrongSub}` },
    });
    assert.equal(wrongSubRes.status, 401);

    const wrongIss = await signJwt(keyPair, {
      iss: 'spoofed-tenant',
      sub: account.accountId,
      scopes: ['read'],
    }, { kid: jwtKey.record.keyId });
    const wrongIssRes = await fetch(`http://127.0.0.1:${port}/sandbox/status`, {
      headers: { Authorization: `Bearer ${wrongIss}` },
    });
    assert.equal(wrongIssRes.status, 401);
  } finally {
    await closeServer(server);
  }
});

test('JWT auth: expired token returns 401', async () => {
  const { store, account, keyPair, jwtKey } = await startServerWithJwtKeys();
  const expiredToken = await signJwt(keyPair, {
    iss: account.slug,
    sub: account.accountId,
    scopes: ['read'],
    exp: Math.floor(Date.now() / 1000) - 10,
  }, { kid: jwtKey.record.keyId, expiresIn: null });

  const server = createServer({ store });
  const port = await listen(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/sandbox/status`, {
      headers: { Authorization: `Bearer ${expiredToken}` },
    });
    assert.equal(res.status, 401);
  } finally {
    await closeServer(server);
  }
});

test('JWT auth: disabled key returns 401', async () => {
  const { store, account, keyPair, jwtKey } = await startServerWithJwtKeys();
  await store.updateJwtKey(jwtKey.record.keyId, { status: 'disabled' });

  const server = createServer({ store });
  const port = await listen(server);
  try {
    const token = await signJwt(keyPair, {
      iss: account.slug,
      sub: account.accountId,
      scopes: ['read'],
    }, { kid: jwtKey.record.keyId });
    const res = await fetch(`http://127.0.0.1:${port}/sandbox/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 401);
  } finally {
    await closeServer(server);
  }
});

test('JWT auth: mixed mode — env key and JWT key coexist', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-jwt-mixed-'));
  const store = new FileManagedIdentityStore({ filePath: join(dir, 'managed.json') });
  const account = await store.createAccount({ slug: 'mixed-org', displayName: 'Mixed Org' });
  const keyPair = makeP256KeyPair();
  const jwtKey = await store.createJwtKey({ accountId: account.accountId, name: 'jwt-key', publicKey: keyPair.publicKey });

  const server = createServer({
    store,
    apiKeys: [{ name: 'env-key', key: 'env-secret', scopes: ['read', 'write', 'exec'] }],
  });
  const port = await listen(server);
  try {
    const res1 = await fetch(`http://127.0.0.1:${port}/sandbox/status`, {
      headers: { Authorization: 'Bearer env-secret' },
    });
    assert.equal(res1.status, 200);

    const jwtToken = await signJwt(keyPair, {
      iss: account.slug,
      sub: account.accountId,
      scopes: ['read'],
    }, { kid: jwtKey.record.keyId });
    const res2 = await fetch(`http://127.0.0.1:${port}/sandbox/status`, {
      headers: { Authorization: `Bearer ${jwtToken}` },
    });
    assert.equal(res2.status, 200);
  } finally {
    await closeServer(server);
  }
});

test('JWT auth: HTTP MCP with JWT token', async () => {
  const { store, token } = await startServerWithJwtKeys();
  const server = createServer({ store });
  const port = await listen(server);

  const client = new Client({ name: 'jwt-mcp-test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });

  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.ok(tools.tools.some((t) => t.name === 'sandbox_status'));
    assert.ok(tools.tools.some((t) => t.name === 'sandbox_start'));

    const result = await client.callTool({ name: 'sandbox_status', arguments: {} });
    assert.equal(result.content.length, 1);
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.provider, 'test');
    assert.equal(parsed.tenantId, 'scout-org');
  } finally {
    await transport.close().catch(() => undefined);
    await closeServer(server);
  }
});

test('JWT key management: create, list, disable, delete', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-jwt-mgmt-'));
  const store = new FileManagedIdentityStore({ filePath: join(dir, 'managed.json') });
  const account = await store.createAccount({ slug: 'jwt-mgmt', displayName: 'JWT Mgmt' });
  const keyPair = makeP256KeyPair();

  const created = await store.createJwtKey({
    accountId: account.accountId,
    name: 'jwt-key-1',
    publicKey: keyPair.publicKey,
  });
  assert.ok(created.record.keyId);
  assert.equal(created.record.name, 'jwt-key-1');

  const keys = await store.listJwtKeys(account.accountId);
  assert.equal(keys.length, 1);
  assert.equal(keys[0].keyId, created.record.keyId);

  const disabled = await store.updateJwtKey(created.record.keyId, { status: 'disabled' });
  assert.equal(disabled.status, 'disabled');

  const enabled = await store.updateJwtKey(created.record.keyId, { status: 'active' });
  assert.equal(enabled.status, 'active');

  const deleted = await store.deleteJwtKey(created.record.keyId);
  assert.equal(deleted, true);

  const keysAfter = await store.listJwtKeys(account.accountId);
  assert.equal(keysAfter.length, 0);
});

test('JWT key management: POST /management/accounts/{id}/jwt-keys via SANDBOX_MANAGEMENT_KEY-compatible HTTP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-jwt-http-mgmt-'));
  const store = new FileManagedIdentityStore({ filePath: join(dir, 'managed.json') });
  const account = await store.createAccount({ slug: 'http-mgmt', displayName: 'HTTP Mgmt' });

  const server = createServer({ store, managementKey: 'mgmt-key' });
  const port = await listen(server);
  try {
    const keyPair = makeP256KeyPair();
    const res = await fetch(`http://127.0.0.1:${port}/management/accounts/${account.accountId}/jwt-keys`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer mgmt-key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'scout-key',
        publicKey: keyPair.publicKey,
        scopes: ['read', 'write'],
      }),
    });
    assert.equal(res.status, 201);
    const created = await res.json();
    assert.ok(created.keyId);

    const token = await signJwt(keyPair, {
      iss: account.slug,
      sub: account.accountId,
      scopes: ['read'],
    }, { kid: created.keyId });
    const statusRes = await fetch(`http://127.0.0.1:${port}/sandbox/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(statusRes.status, 200);
  } finally {
    await closeServer(server);
  }
});

test('Admin clients: ADMIN_TOKEN registers public key, JWT works for REST and delete unregisters it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-admin-client-'));
  const store = new FileManagedIdentityStore({ filePath: join(dir, 'managed.json') });
  const server = createServer({ store, adminToken: 'admin-token', managementKey: 'legacy-token' });
  const port = await listen(server);
  try {
    const keyPair = makeP256KeyPair();
    const createRes = await fetch(`http://127.0.0.1:${port}/admin/clients`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'admin-client',
        displayName: 'Admin Client',
        publicKey: keyPair.publicKey,
        scopes: ['read', 'write'],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.account.slug, 'admin-client');
    assert.equal(created.jwtKeys.length, 1);
    assert.equal(created.signing[0].tenant, 'admin-client');
    assert.equal(created.signing[0].claims.sub, created.account.accountId);
    assert.equal(created.signing[0].header.kid, created.jwtKeys[0].keyId);

    const token = await signJwt(keyPair, {
      iss: created.account.slug,
      sub: created.account.accountId,
      scopes: ['read'],
    }, { kid: created.jwtKeys[0].keyId });
    const statusRes = await fetch(`http://127.0.0.1:${port}/sandbox/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(statusRes.status, 200);
    assert.equal((await statusRes.json()).tenantId, 'admin-client');

    const deleteRes = await fetch(`http://127.0.0.1:${port}/admin/clients/${created.account.accountId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer admin-token' },
    });
    assert.equal(deleteRes.status, 200);
    const deleted = await deleteRes.json();
    assert.equal(deleted.ok, true);
    assert.equal(deleted.deletedJwtKeys, 1);

    const revokedRes = await fetch(`http://127.0.0.1:${port}/sandbox/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(revokedRes.status, 401);
  } finally {
    await closeServer(server);
  }
});

test('Admin clients: ADMIN_TOKEN is preferred and SANDBOX_MANAGEMENT_KEY is legacy fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-admin-token-'));
  const store = new FileManagedIdentityStore({ filePath: join(dir, 'managed.json') });

  const fallbackServer = createServer({ store, managementKey: 'old-admin' });
  const fallbackPort = await listen(fallbackServer);
  try {
    const fallback = await fetch(`http://127.0.0.1:${fallbackPort}/admin/clients`, {
      headers: { Authorization: 'Bearer old-admin' },
    });
    assert.equal(fallback.status, 200);
  } finally {
    await closeServer(fallbackServer);
  }

  const preferredServer = createServer({ store, adminToken: 'new-admin', managementKey: 'old-admin' });
  const preferredPort = await listen(preferredServer);
  try {
    const legacy = await fetch(`http://127.0.0.1:${preferredPort}/admin/clients`, {
      headers: { Authorization: 'Bearer old-admin' },
    });
    assert.equal(legacy.status, 401);

    const preferred = await fetch(`http://127.0.0.1:${preferredPort}/admin/clients`, {
      headers: { Authorization: 'Bearer new-admin' },
    });
    assert.equal(preferred.status, 200);
  } finally {
    await closeServer(preferredServer);
  }
});

test('JWT auth: HTTP MCP rejects cross-tenant reuse of an existing session id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-jwt-mcp-session-'));
  const store = new FileManagedIdentityStore({ filePath: join(dir, 'managed.json') });

  async function createJwtClient(slug) {
    const account = await store.createAccount({ slug, displayName: slug });
    const keyPair = makeP256KeyPair();
    const jwtKey = await store.createJwtKey({ accountId: account.accountId, name: 'jwt', publicKey: keyPair.publicKey });
    const token = await signJwt(keyPair, {
      iss: account.slug,
      sub: account.accountId,
      scopes: ['read', 'write', 'exec'],
    }, { kid: jwtKey.record.keyId });
    return { account, token };
  }

  const alpha = await createJwtClient('alpha-client');
  const beta = await createJwtClient('beta-client');
  const server = createServer({ store });
  const port = await listen(server);

  const alphaClient = new Client({ name: 'alpha-mcp-session-test', version: '1.0.0' }, { capabilities: {} });
  const alphaTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${alpha.token}` } },
  });

  try {
    await alphaClient.connect(alphaTransport);
    assert.ok(alphaTransport.sessionId, 'alpha session id should be established after initialize');

    const betaReuse = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${beta.token}`,
        'Mcp-Session-Id': alphaTransport.sessionId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'sandbox_status', arguments: {} },
      }),
    });
    assert.equal(betaReuse.status, 403);
    assert.match((await betaReuse.json()).error, /session does not belong/i);

    const alphaStatus = await alphaClient.callTool({ name: 'sandbox_status', arguments: {} });
    assert.equal(JSON.parse(alphaStatus.content[0].text).tenantId, alpha.account.slug);
  } finally {
    await alphaTransport.close().catch(() => undefined);
    await closeServer(server);
  }
});

test('Admin clients: rejects public JWK with non-ES256 alg', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-admin-bad-alg-'));
  const store = new FileManagedIdentityStore({ filePath: join(dir, 'managed.json') });
  const server = createServer({ store, adminToken: 'admin-token' });
  const port = await listen(server);
  try {
    const keyPair = makeP256KeyPair();
    const createRes = await fetch(`http://127.0.0.1:${port}/admin/clients`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'bad-alg-client',
        displayName: 'Bad Alg Client',
        publicKey: { ...keyPair.publicKey, alg: 'RS256' },
      }),
    });
    assert.equal(createRes.status, 400);
    assert.match((await createRes.json()).error, /valid ES256 public JWK/);
  } finally {
    await closeServer(server);
  }
});

