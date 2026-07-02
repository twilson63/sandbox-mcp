import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createHttpServer } from '../dist/server/httpServer.js';
import { FileManagedIdentityStore } from '../dist/management/fileStore.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MGMT = 'admin-ui-mgmt-secret';

async function startServer(options = {}) {
  const server = createHttpServer({
    operations: {},
    apiKeys: [],
    managementKey: MGMT,
    managedIdentityStore: new FileManagedIdentityStore({ filePath: join(mkdtempSync(join(tmpdir(), 'admin-ui-')), 'managed.json') }),
    ...options,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

// ── 7a: serving infrastructure ─────────────────────────────────────────────

test('GET /admin/ui serves the panel with security headers, no auth required', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/admin/ui`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  const csp = response.headers.get('content-security-policy');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('x-robots-tag'), /noindex/);
  const html = await response.text();
  assert.match(html, /control plane/);
});

test('panel js and css are served with correct content types', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const js = await fetch(`${baseUrl}/admin/ui/app.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /text\/javascript/);

  const css = await fetch(`${baseUrl}/admin/ui/style.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
});

test('panel is 404 when no management key is configured', async (t) => {
  const { server, baseUrl } = await startServer({ managementKey: undefined, adminToken: undefined });
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/admin/ui`);
  assert.equal(response.status, 404);
});

test('management routes under /admin/* remain auth-walled (dispatch ordering)', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const clients = await fetch(`${baseUrl}/admin/clients`);
  assert.equal(clients.status, 401);

  // Unknown admin-ui subpaths do not fall through to the management handler.
  const stray = await fetch(`${baseUrl}/admin/ui/../clients`);
  assert.notEqual(stray.status, 200);
});

test('panel assets contain no external URLs, no innerHTML, and a password unlock field', () => {
  const dir = new URL('../src/server/adminUi/', import.meta.url);
  const html = readFileSync(new URL('index.html', dir), 'utf8');
  const js = readFileSync(new URL('app.js', dir), 'utf8');
  const css = readFileSync(new URL('style.css', dir), 'utf8');

  for (const [name, content] of [['index.html', html], ['app.js', js], ['style.css', css]]) {
    assert.ok(!/https?:\/\//.test(content), `${name} references an external URL`);
  }
  assert.ok(!js.includes('innerHTML'), 'app.js must not use innerHTML');
  assert.ok(!/console\./.test(js), 'app.js must not log');
  assert.ok(js.includes("type: 'password'"), 'unlock input must be a password field');
  assert.ok(js.includes("autocomplete: 'off'"), 'unlock input must disable autofill');
  assert.ok(js.includes('sessionStorage'), 'remember-for-tab uses sessionStorage');
  assert.ok(!js.includes('localStorage'), 'the key must never reach localStorage');
});

test('build copies panel assets into dist', () => {
  const html = readFileSync(new URL('../dist/server/adminUi/index.html', import.meta.url), 'utf8');
  assert.match(html, /control plane/);
});

// ── 7c: panel contract — the exact call sequence app.js makes ──────────────

test('panel contract: create account → issue key → rotate → disable → account disable', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());
  const headers = { Authorization: `Bearer ${MGMT}`, 'Content-Type': 'application/json' };

  // Unlock validation call.
  const list = await fetch(`${baseUrl}/management/accounts`, { headers });
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).accounts, []);

  // Wizard step 1: create account.
  const accountResponse = await fetch(`${baseUrl}/management/accounts`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ slug: 'acme-agents', displayName: 'Acme Agents', capabilities: { maxSandboxes: 3 } }),
  });
  assert.equal(accountResponse.status, 201);
  const account = await accountResponse.json();
  assert.equal(account.slug, 'acme-agents');
  assert.ok(account.accountId, 'accountId is required by the panel');
  assert.equal(account.status, 'active');

  // Wizard step 2: issue the first key. The panel depends on
  // plaintextSecret, keyPrefix, name, scopes, keyId, status.
  const keyResponse = await fetch(`${baseUrl}/management/accounts/${account.accountId}/keys`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'default', scopes: ['read', 'write'] }),
  });
  assert.equal(keyResponse.status, 201);
  const created = await keyResponse.json();
  assert.match(created.plaintextSecret, /^smcp_/);
  assert.ok(created.keyPrefix.length >= 8);
  assert.equal(created.name, 'default');
  assert.deepEqual(created.scopes, ['read', 'write']);
  assert.equal(created.status, 'active');
  assert.ok(created.keyId);

  // Detail view reads.
  const keys = await fetch(`${baseUrl}/management/accounts/${account.accountId}/keys`, { headers });
  assert.equal((await keys.json()).keys.length, 1);
  const jwtKeys = await fetch(`${baseUrl}/management/accounts/${account.accountId}/jwt-keys`, { headers });
  assert.deepEqual((await jwtKeys.json()).jwtKeys, []);

  // Rotate: returns a fresh plaintextSecret.
  const rotateResponse = await fetch(`${baseUrl}/management/keys/${created.keyId}/rotate`, { method: 'POST', headers });
  assert.equal(rotateResponse.status, 200);
  const rotated = await rotateResponse.json();
  assert.match(rotated.plaintextSecret, /^smcp_/);
  assert.notEqual(rotated.plaintextSecret, created.plaintextSecret);

  // Disable key, then disable account (PATCH status) as the detail view does.
  const disable = await fetch(`${baseUrl}/management/keys/${created.keyId}/disable`, { method: 'POST', headers });
  assert.equal(disable.status, 200);
  assert.equal((await disable.json()).status, 'disabled');

  const patch = await fetch(`${baseUrl}/management/accounts/${account.accountId}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status: 'disabled' }),
  });
  assert.equal(patch.status, 200);
  assert.equal((await patch.json()).status, 'disabled');

  // Cascade delete path used by the panel's delete-account action.
  const del = await fetch(`${baseUrl}/management/accounts/${account.accountId}?cascade=true`, { method: 'DELETE', headers });
  assert.equal(del.status, 200);
  assert.equal((await del.json()).ok, true);
});

test('panel contract: JWT key register/disable/delete sequence', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());
  const headers = { Authorization: `Bearer ${MGMT}`, 'Content-Type': 'application/json' };

  const account = await (await fetch(`${baseUrl}/management/accounts`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ slug: 'jwt-client', displayName: 'JWT Client' }),
  })).json();

  const { publicKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', publicKey);

  const registered = await fetch(`${baseUrl}/management/accounts/${account.accountId}/jwt-keys`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'studio', publicKey: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, scopes: ['read'] }),
  });
  assert.equal(registered.status, 201);
  const record = await registered.json();
  assert.equal(record.name, 'studio');
  assert.equal(record.status, 'active');

  const disabled = await fetch(`${baseUrl}/management/jwt-keys/${record.keyId}/disable`, { method: 'POST', headers });
  assert.equal(disabled.status, 200);
  assert.equal((await disabled.json()).status, 'disabled');

  const deleted = await fetch(`${baseUrl}/management/jwt-keys/${record.keyId}`, { method: 'DELETE', headers });
  assert.equal(deleted.status, 200);
});
