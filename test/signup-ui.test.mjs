import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHttpServer } from '../dist/server/httpServer.js';
import { FileManagedIdentityStore } from '../dist/management/fileStore.js';

async function startServer(options = {}) {
  const server = createHttpServer({
    operations: {},
    apiKeys: [],
    managementKey: 'signup-ui-mgmt-secret',
    managedIdentityStore: new FileManagedIdentityStore({ filePath: join(mkdtempSync(join(tmpdir(), 'signup-ui-')), 'managed.json') }),
    logger: () => {},
    signup: { enabled: true },
    ...options,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test('GET /signup serves the page with the admin-panel security header set', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/signup`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  const csp = response.headers.get('content-security-policy');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /connect-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('x-robots-tag'), /noindex/);
  const html = await response.text();
  assert.match(html, /signup/);

  const js = await fetch(`${baseUrl}/signup/app.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /text\/javascript/);
  const css = await fetch(`${baseUrl}/signup/style.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
});

test('signup page is 404 when the flag is off; unknown assets 404 when on', async (t) => {
  const disabled = await startServer({ signup: { enabled: false } });
  t.after(() => disabled.server.close());
  for (const path of ['/signup', '/signup/', '/signup/app.js', '/signup/style.css']) {
    const response = await fetch(`${disabled.baseUrl}${path}`);
    assert.equal(response.status, 404, `${path} must 404 when signup is disabled`);
  }

  const enabled = await startServer();
  t.after(() => enabled.server.close());
  const stray = await fetch(`${enabled.baseUrl}/signup/../admin/clients`);
  assert.notEqual(stray.status, 200, 'traversal from /signup must not unlock walled routes');
  const unknown = await fetch(`${enabled.baseUrl}/signup/nope.js`);
  assert.equal(unknown.status, 404);
});

test('signup page assets contain no external URLs, no innerHTML, no console output, no key exfiltration', () => {
  const dir = new URL('../src/server/signupUi/', import.meta.url);
  const html = readFileSync(new URL('index.html', dir), 'utf8');
  const js = readFileSync(new URL('app.js', dir), 'utf8');
  const css = readFileSync(new URL('style.css', dir), 'utf8');

  for (const [name, content] of [['index.html', html], ['app.js', js], ['style.css', css]]) {
    assert.ok(!/https?:\/\//.test(content), `${name} references an external URL`);
  }
  assert.ok(!js.includes('innerHTML'), 'app.js must not use innerHTML');
  assert.ok(!/console\./.test(js), 'app.js must not log');
  assert.ok(!js.includes('localStorage') && !js.includes('sessionStorage'), 'the page must not persist anything');
  // The page makes exactly one network request, and its body is pinned to a
  // payload shape that contains the PUBLIC key only. (privateJwk is
  // serialized locally for the download/copy affordances — never fetched.)
  const bodies = [...js.matchAll(/body:\s*(.+)$/gm)].map((match) => match[1].replace(/,\s*$/, '').trim());
  assert.deepEqual(bodies, ['JSON.stringify({ inviteCode, slug, displayName, publicKey })'], 'the only request body must carry the public key only');
  const fetches = [...js.matchAll(/fetch\(([^),]+)/g)].map((match) => match[1].trim());
  assert.deepEqual(fetches, ["'/signup'"], 'the page must talk to /signup and nowhere else');
  assert.ok(js.includes("crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }"), 'keygen uses WebCrypto ES256');
});

test('the page\'s WebCrypto keygen flow produces a JWK the signup API accepts', async (t) => {
  const store = new FileManagedIdentityStore({ filePath: join(mkdtempSync(join(tmpdir(), 'signup-ui-keygen-')), 'managed.json') });
  const withStore = await startServer({ managedIdentityStore: store });
  t.after(() => withStore.server.close());

  const invite = await store.createInvite({ note: 'webcrypto' });

  // Exactly what src/server/signupUi/app.js generateKeyPair() does.
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const publicKey = { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, y: publicJwk.y, alg: 'ES256' };

  const response = await fetch(`${withStore.baseUrl}/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ inviteCode: invite.plaintextCode, slug: 'webcrypto-tenant', displayName: 'WebCrypto Tenant', publicKey }),
  });
  assert.equal(response.status, 201);
  const created = await response.json();
  assert.equal(created.account.status, 'active');
  assert.equal(created.jwtKeys[0].publicKey.x, publicKey.x);
});

test('build copies signup page assets into dist', () => {
  const html = readFileSync(new URL('../dist/server/signupUi/index.html', import.meta.url), 'utf8');
  assert.match(html, /signup/);
  const js = readFileSync(new URL('../dist/server/signupUi/app.js', import.meta.url), 'utf8');
  assert.ok(js.length > 0);
});
