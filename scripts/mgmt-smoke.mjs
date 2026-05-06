import { config } from 'dotenv';
config({ path: '.env', override: true });

const BASE = process.env.SMOKE_TEST_BASE_URL ?? 'https://sandbox-mcp.onrender.com';
const MGMT = process.env.SANDBOX_MANAGEMENT_KEY;
if (!MGMT) { console.error('SANDBOX_MANAGEMENT_KEY missing in .env'); process.exit(1); }

const slug = `smoke-mgmt-${Date.now().toString(36)}`;
const mask = (s) => s ? `${s.slice(0, 8)}…(${s.length}ch)` : 'null';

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

console.log(`Lifecycle smoke against ${BASE}`);
console.log(`Slug: ${slug}\n`);

// 1. List accounts (proof mgmt key works)
let r = await call('GET', '/management/accounts', { mgmt: true });
if (r.status !== 200) fail('list accounts', r);
console.log(`1. GET /management/accounts                  → 200 (${r.json.accounts.length} existing)`);

// 2. Create account
r = await call('POST', '/management/accounts', { mgmt: true, body: { slug, displayName: 'Smoke Mgmt Test' } });
if (r.status !== 201) fail('create account', r);
const accountId = r.json.accountId;
console.log(`2. POST /management/accounts                 → 201, accountId=${accountId}`);

// 3. Create key on that account
r = await call('POST', `/management/accounts/${accountId}/keys`, { mgmt: true, body: { name: 'smoke', scopes: ['read', 'write', 'exec'] } });
if (r.status !== 201) fail('create key', r);
const keyId = r.json.keyId;
const secret = r.json.plaintextSecret;
console.log(`3. POST /management/accounts/{id}/keys       → 201, keyId=${keyId}, secret=${mask(secret)}`);

// 4. Use new key as Bearer on /sandbox/status (read scope)
r = await call('GET', '/sandbox/status', { bearer: secret });
if (r.status !== 200) fail('sandbox/status with new key', r);
console.log(`4. GET /sandbox/status (new key as Bearer)   → 200, state=${r.json.state}`);

// 5. Rotate the key
r = await call('POST', `/management/keys/${keyId}/rotate`, { mgmt: true });
if (r.status !== 200) fail('rotate key', r);
const rotatedSecret = r.json.plaintextSecret;
console.log(`5. POST /management/keys/{id}/rotate         → 200, new secret=${mask(rotatedSecret)}`);

// 6. Old secret should now fail
r = await call('GET', '/sandbox/status', { bearer: secret });
if (r.status !== 401) fail('old secret should 401 after rotate', r);
console.log(`6. GET /sandbox/status (old secret)          → 401 ✓ rotation invalidated old`);

// 7. New (rotated) secret should work
r = await call('GET', '/sandbox/status', { bearer: rotatedSecret });
if (r.status !== 200) fail('rotated secret should work', r);
console.log(`7. GET /sandbox/status (rotated secret)      → 200 ✓`);

// 8. Disable the key
r = await call('POST', `/management/keys/${keyId}/disable`, { mgmt: true });
if (r.status !== 200) fail('disable key', r);
console.log(`8. POST /management/keys/{id}/disable        → 200, status=${r.json.status}`);

// 9. Disabled key should now fail
r = await call('GET', '/sandbox/status', { bearer: rotatedSecret });
if (r.status !== 401) fail('disabled key should 401', r);
console.log(`9. GET /sandbox/status (disabled key)        → 401 ✓ disable enforced`);

// 10. Delete the key
r = await call('DELETE', `/management/keys/${keyId}`, { mgmt: true });
if (r.status !== 200) fail('delete key', r);
console.log(`10. DELETE /management/keys/{id}             → 200`);

// 11. Cross-check: list keys for the account, should be empty
r = await call('GET', `/management/accounts/${accountId}/keys`, { mgmt: true });
if (r.status !== 200) fail('list keys after delete', r);
console.log(`11. GET /management/accounts/{id}/keys       → 200, ${r.json.keys.length} key(s) remaining`);

// 12. Auth gate sanity: bad mgmt key
r = await fetch(`${BASE}/management/accounts`, { headers: { Authorization: 'Bearer wrong' } });
console.log(`12. Bad mgmt key                             → ${r.status} (expect 401)`);

// 13. Clean up the smoke account itself
r = await call('DELETE', `/management/accounts/${accountId}`, { mgmt: true });
if (r.status !== 200) fail('delete smoke account', r);
console.log(`13. DELETE /management/accounts/{id}         → 200, account "${slug}" removed`);

console.log(`\nAll lifecycle steps passed.`);
