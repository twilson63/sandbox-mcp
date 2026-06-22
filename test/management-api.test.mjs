import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { FileManagedIdentityStore } from '../dist/management/index.js';
import { createHttpServer } from '../dist/server/httpServer.js';
import { InMemoryTelemetry } from '../dist/server/telemetry.js';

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
  const auditEvents = [];
  const logs = [];
  const telemetry = new InMemoryTelemetry();
  const store = new FileManagedIdentityStore({ filePath: join(mkdtempSync(join(tmpdir(), 'sandbox-mcp-management-')), 'managed.json') });
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'tenant-1', key: 'tenant-secret', scopes: ['read', 'write', 'exec'] }],
    managementKey: 'manage-secret',
    managedIdentityStore: store,
    onAuditEvent: (event) => auditEvents.push(event),
    telemetry,
    logger: (event) => logs.push(event),
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  assert.ok(port);
  return { server, baseUrl: `http://127.0.0.1:${port}`, auditEvents, store, telemetry, logs };
}

test('management API requires configured management key and rejects tenant keys', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const missing = await fetch(`${baseUrl}/management/accounts`);
  assert.equal(missing.status, 401);
  assert.deepEqual(await missing.json(), { error: 'Missing Authorization header' });

  const tenant = await fetch(`${baseUrl}/management/accounts`, {
    headers: { Authorization: 'Bearer tenant-secret' },
  });
  assert.equal(tenant.status, 401);
  assert.deepEqual(await tenant.json(), { error: 'Invalid management key' });

  const sandbox = await fetch(`${baseUrl}/sandbox/status`, {
    headers: { Authorization: 'Bearer manage-secret' },
  });
  assert.equal(sandbox.status, 401);
  assert.deepEqual(await sandbox.json(), { error: 'Invalid API key' });
});

test('management API supports account and key lifecycle', async (t) => {
  const { server, baseUrl, auditEvents, store, telemetry, logs } = await startServer();
  t.after(() => server.close());

  const headers = {
    Authorization: 'Bearer manage-secret',
    'Content-Type': 'application/json',
    'X-Request-Id': 'req-123',
  };

  const createAccount = await fetch(`${baseUrl}/management/accounts`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ slug: 'team-one', displayName: 'Team One', capabilities: { maxSandboxes: 2, persistenceAllowed: true } }),
  });
  assert.equal(createAccount.status, 201);
  assert.equal(createAccount.headers.get('x-request-id'), 'req-123');
  const account = await createAccount.json();
  assert.equal(account.slug, 'team-one');
  assert.equal(account.capabilities.maxSandboxes, 2);

  const listAccounts = await fetch(`${baseUrl}/management/accounts`, { headers: { Authorization: 'Bearer manage-secret' } });
  assert.equal(listAccounts.status, 200);
  assert.equal((await listAccounts.json()).accounts.length, 1);

  const getAccount = await fetch(`${baseUrl}/management/accounts/${account.accountId}`, { headers: { Authorization: 'Bearer manage-secret' } });
  assert.equal(getAccount.status, 200);
  assert.equal((await getAccount.json()).displayName, 'Team One');

  const createKey = await fetch(`${baseUrl}/management/accounts/${account.accountId}/keys`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'primary', scopes: ['read', 'write'], capabilityOverrides: { customImagesAllowed: false } }),
  });
  assert.equal(createKey.status, 201);
  const createdKey = await createKey.json();
  assert.equal(typeof createdKey.plaintextSecret, 'string');
  assert.equal(createdKey.name, 'primary');

  const listKeys = await fetch(`${baseUrl}/management/accounts/${account.accountId}/keys`, { headers: { Authorization: 'Bearer manage-secret' } });
  assert.equal(listKeys.status, 200);
  assert.equal((await listKeys.json()).keys.length, 1);

  const disable = await fetch(`${baseUrl}/management/keys/${createdKey.keyId}/disable`, { method: 'POST', headers: { Authorization: 'Bearer manage-secret' } });
  assert.equal(disable.status, 200);
  assert.equal((await disable.json()).status, 'disabled');

  const enable = await fetch(`${baseUrl}/management/keys/${createdKey.keyId}/enable`, { method: 'POST', headers: { Authorization: 'Bearer manage-secret' } });
  assert.equal(enable.status, 200);
  assert.equal((await enable.json()).status, 'active');

  const rotate = await fetch(`${baseUrl}/management/keys/${createdKey.keyId}/rotate`, { method: 'POST', headers: { Authorization: 'Bearer manage-secret' } });
  assert.equal(rotate.status, 200);
  const rotated = await rotate.json();
  assert.equal(typeof rotated.plaintextSecret, 'string');
  assert.notEqual(rotated.plaintextSecret, createdKey.plaintextSecret);

  const deleted = await fetch(`${baseUrl}/management/keys/${createdKey.keyId}`, { method: 'DELETE', headers: { Authorization: 'Bearer manage-secret' } });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { ok: true, keyId: createdKey.keyId });
  assert.deepEqual(await store.listKeys(account.accountId), []);

  assert.deepEqual(auditEvents.map((event) => event.action), [
    'account.create',
    'api_key.create',
    'api_key.disable',
    'api_key.enable',
    'api_key.rotate',
    'api_key.delete',
  ]);
  assert.equal(telemetry.getSnapshot().management.mutations, 6);
  assert.ok(logs.some((event) => event.event === 'management.request_completed'));
  assert.deepEqual(auditEvents.map((event) => event.action), [
    'account.create',
    'api_key.create',
    'api_key.disable',
    'api_key.enable',
    'api_key.rotate',
    'api_key.delete',
  ]);
  assert.ok(auditEvents.every((event) => event.requestId === 'req-123' || event.requestId));
});

test('management API supports account deletion with cascade enforcement', async (t) => {
  const { server, baseUrl, auditEvents, store } = await startServer();
  t.after(() => server.close());

  const mgmt = { Authorization: 'Bearer manage-secret' };
  const mgmtJson = { ...mgmt, 'Content-Type': 'application/json' };

  // 404 on missing account
  const missing = await fetch(`${baseUrl}/management/accounts/does-not-exist`, { method: 'DELETE', headers: mgmt });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'Account not found' });

  // Account with no keys → 200, deletedKeys=0
  const emptyCreate = await fetch(`${baseUrl}/management/accounts`, {
    method: 'POST',
    headers: mgmtJson,
    body: JSON.stringify({ slug: 'empty', displayName: 'Empty' }),
  });
  const emptyAccount = await emptyCreate.json();
  const emptyDelete = await fetch(`${baseUrl}/management/accounts/${emptyAccount.accountId}`, { method: 'DELETE', headers: mgmt });
  assert.equal(emptyDelete.status, 200);
  assert.deepEqual(await emptyDelete.json(), { ok: true, accountId: emptyAccount.accountId, deletedKeys: 0 });
  assert.equal(await store.getAccount(emptyAccount.accountId), null);

  // Account with keys + no cascade → 409, account and keys still present
  const withKeysCreate = await fetch(`${baseUrl}/management/accounts`, {
    method: 'POST',
    headers: mgmtJson,
    body: JSON.stringify({ slug: 'with-keys', displayName: 'With Keys' }),
  });
  const withKeysAccount = await withKeysCreate.json();
  await fetch(`${baseUrl}/management/accounts/${withKeysAccount.accountId}/keys`, {
    method: 'POST',
    headers: mgmtJson,
    body: JSON.stringify({ name: 'k1' }),
  });
  await fetch(`${baseUrl}/management/accounts/${withKeysAccount.accountId}/keys`, {
    method: 'POST',
    headers: mgmtJson,
    body: JSON.stringify({ name: 'k2' }),
  });

  const blocked = await fetch(`${baseUrl}/management/accounts/${withKeysAccount.accountId}`, { method: 'DELETE', headers: mgmt });
  assert.equal(blocked.status, 409);
  const blockedBody = await blocked.json();
  assert.match(blockedBody.error, /2 key\(s\)/);
  assert.match(blockedBody.error, /cascade=true/);
  assert.notEqual(await store.getAccount(withKeysAccount.accountId), null);
  assert.equal((await store.listKeys(withKeysAccount.accountId)).length, 2);

  // With cascade=true → 200, deletedKeys=2, both account and keys gone
  const cascade = await fetch(`${baseUrl}/management/accounts/${withKeysAccount.accountId}?cascade=true`, { method: 'DELETE', headers: mgmt });
  assert.equal(cascade.status, 200);
  assert.deepEqual(await cascade.json(), { ok: true, accountId: withKeysAccount.accountId, deletedKeys: 2 });
  assert.equal(await store.getAccount(withKeysAccount.accountId), null);
  assert.deepEqual(await store.listKeys(withKeysAccount.accountId), []);

  // Audit events: each successful delete should emit account.delete
  const deletes = auditEvents.filter((event) => event.action === 'account.delete');
  assert.equal(deletes.length, 2);
  assert.equal(deletes[0].targetId, emptyAccount.accountId);
  assert.equal(deletes[1].targetId, withKeysAccount.accountId);
  assert.ok(deletes.every((event) => event.targetType === 'account' && event.actorType === 'management'));
});

test('management API supports PATCH /management/accounts/{id}', async (t) => {
  const { server, baseUrl, auditEvents, store } = await startServer();
  t.after(() => server.close());

  const mgmt = { Authorization: 'Bearer manage-secret' };
  const mgmtJson = { ...mgmt, 'Content-Type': 'application/json' };

  // Set up an account with initial state
  const create = await fetch(`${baseUrl}/management/accounts`, {
    method: 'POST',
    headers: mgmtJson,
    body: JSON.stringify({ slug: 'patch-target', displayName: 'Original Name', capabilities: { maxSandboxes: 3, persistenceAllowed: true } }),
  });
  assert.equal(create.status, 201);
  const account = await create.json();
  const accountId = account.accountId;

  // 1. Patch displayName only — capabilities and status preserved
  let r = await fetch(`${baseUrl}/management/accounts/${accountId}`, {
    method: 'PATCH',
    headers: mgmtJson,
    body: JSON.stringify({ displayName: 'Renamed Account' }),
  });
  assert.equal(r.status, 200);
  let body = await r.json();
  assert.equal(body.displayName, 'Renamed Account');
  assert.equal(body.capabilities.maxSandboxes, 3);
  assert.equal(body.capabilities.persistenceAllowed, true);
  assert.equal(body.status, 'active');
  assert.notEqual(body.updatedAt, account.updatedAt);

  // 2. Patch capabilities only — replace semantics (full replacement, not merge)
  r = await fetch(`${baseUrl}/management/accounts/${accountId}`, {
    method: 'PATCH',
    headers: mgmtJson,
    body: JSON.stringify({ capabilities: { maxSandboxes: 10 } }),
  });
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.capabilities.maxSandboxes, 10);
  assert.equal(body.capabilities.persistenceAllowed, undefined, 'capabilities should be fully replaced, not merged');
  assert.equal(body.displayName, 'Renamed Account');

  // 3. Patch status active → disabled, then verify a key on this account stops authenticating
  const keyCreate = await fetch(`${baseUrl}/management/accounts/${accountId}/keys`, {
    method: 'POST',
    headers: mgmtJson,
    body: JSON.stringify({ name: 'patch-test-key' }),
  });
  assert.equal(keyCreate.status, 201);
  const tenantSecret = (await keyCreate.json()).plaintextSecret;

  // Key works while account is active
  let auth = await fetch(`${baseUrl}/sandbox/status`, { headers: { Authorization: `Bearer ${tenantSecret}` } });
  assert.equal(auth.status, 200, 'tenant key should work on active account');

  // Disable account via PATCH
  r = await fetch(`${baseUrl}/management/accounts/${accountId}`, {
    method: 'PATCH',
    headers: mgmtJson,
    body: JSON.stringify({ status: 'disabled' }),
  });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).status, 'disabled');

  // Same key now rejected because the account is disabled
  auth = await fetch(`${baseUrl}/sandbox/status`, { headers: { Authorization: `Bearer ${tenantSecret}` } });
  assert.equal(auth.status, 401, 'tenant key should 401 once its account is disabled');

  // 4. Empty body → 400
  r = await fetch(`${baseUrl}/management/accounts/${accountId}`, { method: 'PATCH', headers: mgmtJson, body: '{}' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /at least one of/);

  // 5. Invalid status enum → 400
  r = await fetch(`${baseUrl}/management/accounts/${accountId}`, {
    method: 'PATCH',
    headers: mgmtJson,
    body: JSON.stringify({ status: 'paused' }),
  });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /status must be one of/);

  // 5b. Empty displayName → 400
  r = await fetch(`${baseUrl}/management/accounts/${accountId}`, {
    method: 'PATCH',
    headers: mgmtJson,
    body: JSON.stringify({ displayName: '   ' }),
  });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /displayName must be a non-empty string/);

  // 5c. Attempt to patch slug → 400
  r = await fetch(`${baseUrl}/management/accounts/${accountId}`, {
    method: 'PATCH',
    headers: mgmtJson,
    body: JSON.stringify({ slug: 'new-slug' }),
  });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /slug is not patchable/);

  // 6. PATCH on missing account → 404
  r = await fetch(`${baseUrl}/management/accounts/does-not-exist`, {
    method: 'PATCH',
    headers: mgmtJson,
    body: JSON.stringify({ displayName: 'whatever' }),
  });
  assert.equal(r.status, 404);
  assert.deepEqual(await r.json(), { error: 'Account not found' });

  // Audit: each successful PATCH emits account.update; failed PATCHes do not
  const updates = auditEvents.filter((event) => event.action === 'account.update');
  assert.equal(updates.length, 3, 'three successful PATCH calls should produce three audit events');
  assert.ok(updates.every((event) => event.targetType === 'account' && event.targetId === accountId && event.actorType === 'management'));

  // Storage cross-check: the disabled status persisted
  const stored = await store.getAccount(accountId);
  assert.equal(stored?.status, 'disabled');
  assert.equal(stored?.displayName, 'Renamed Account');
});

test('management API returns 503 when management key is not configured', async (t) => {
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'tenant-1', key: 'tenant-secret', scopes: ['read', 'write', 'exec'] }],
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  assert.ok(port);

  const response = await fetch(`http://127.0.0.1:${port}/management/accounts`, {
    headers: { Authorization: 'Bearer manage-secret' },
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: 'Management API not configured yet. Set ADMIN_TOKEN or SANDBOX_MANAGEMENT_KEY and redeploy.',
  });
});
