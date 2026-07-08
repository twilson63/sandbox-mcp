// Self-serve signup smoke: mint invite → redeem at POST /signup with a fresh
// ES256 keypair → mint a JWT → call the data plane → clean up. Run against a
// server with SIGNUP_ENABLED=true. Local example:
//   SMOKE_TEST_BASE_URL=http://127.0.0.1:3000 node scripts/signup-smoke.mjs
import { config } from 'dotenv';
import { generateKeyPairSync } from 'node:crypto';
import { SignJWT, importJWK } from 'jose';

config({ path: '.env', override: true });

const BASE = process.env.SMOKE_TEST_BASE_URL ?? 'https://sandbox-mcp.onrender.com';
const MGMT = process.env.ADMIN_TOKEN ?? process.env.SANDBOX_MANAGEMENT_KEY;
if (!MGMT) { console.error('ADMIN_TOKEN or SANDBOX_MANAGEMENT_KEY missing in .env'); process.exit(1); }

const slug = `smoke-signup-${Date.now().toString(36)}`;

async function call(method, path, { mgmt = false, bearer = null, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (mgmt) headers.Authorization = `Bearer ${MGMT}`;
  else if (bearer) headers.Authorization = `Bearer ${bearer}`;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, json };
}

function fail(label, got) {
  console.error(`✗ ${label} — got HTTP ${got.status}: ${JSON.stringify(got.json).slice(0, 200)}`);
  process.exit(1);
}

console.log(`Signup smoke against ${BASE}`);
console.log(`Slug: ${slug}\n`);

// 0. Page reachable (also proves SIGNUP_ENABLED).
let r = await fetch(`${BASE}/signup`);
if (r.status === 404) {
  console.error('✗ GET /signup → 404. Set SIGNUP_ENABLED=true on the target server.');
  process.exit(1);
}
if (r.status !== 200) fail('signup page', { status: r.status, json: await r.text() });
console.log('0. GET /signup                               → 200 (page served)');

// 1. Mint a single-use invite.
r = await call('POST', '/admin/invites', { mgmt: true, body: { note: `smoke ${slug}` } });
if (r.status !== 201) fail('mint invite', r);
const invite = r.json;
console.log(`1. POST /admin/invites                       → 201, prefix=${invite.codePrefix}…`);

// 2. Redeem it with a fresh keypair.
const keyPair = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  publicKeyEncoding: { format: 'jwk' },
  privateKeyEncoding: { format: 'jwk' },
});
r = await call('POST', '/signup', {
  body: { inviteCode: invite.plaintextCode, slug, displayName: 'Signup Smoke', publicKey: keyPair.publicKey },
});
if (r.status !== 201) fail('signup', r);
const { account, signing } = r.json;
console.log(`2. POST /signup                              → 201, accountId=${account.accountId}, status=${account.status}`);

// 3. Double-redeem must fail (single-use).
r = await call('POST', '/signup', {
  body: { inviteCode: invite.plaintextCode, slug: `${slug}-again`, displayName: 'Again', publicKey: keyPair.publicKey },
});
if (r.status !== 403 && r.status !== 409) fail('double redeem rejected', r);
console.log(`3. POST /signup (same code again)            → ${r.status} (correctly rejected)`);

// 4. Mint a JWT per the signing recipe and hit the data plane.
const recipe = signing[0];
const token = await new SignJWT({ iss: recipe.claims.iss, sub: recipe.claims.sub, scopes: recipe.claims.scopes })
  .setProtectedHeader(recipe.header)
  .setIssuedAt()
  .setExpirationTime('10m')
  .sign(await importJWK(keyPair.privateKey, 'ES256'));
r = await call('GET', '/sandbox/status', { bearer: token });
if (r.status !== 200) fail('JWT data-plane call', r);
console.log(`4. GET /sandbox/status (self-signed JWT)     → 200, state=${r.json.state}`);

// 5. Clean up: delete the account (cascades the JWT key) and the invite.
r = await call('DELETE', `/admin/clients/${account.accountId}`, { mgmt: true });
if (r.status !== 200) fail('delete account', r);
r = await call('DELETE', `/admin/invites/${invite.inviteId}`, { mgmt: true });
if (r.status !== 200) fail('delete invite', r);
console.log('5. cleanup (account + invite deleted)        → 200');

console.log('\n✓ signup smoke passed');
