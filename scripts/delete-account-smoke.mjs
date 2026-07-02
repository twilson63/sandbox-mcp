import { config } from 'dotenv';
config({ path: '.env', override: true });

const BASE = process.env.SMOKE_TEST_BASE_URL ?? 'https://sandbox-mcp.onrender.com';
const MGMT = process.env.SANDBOX_MANAGEMENT_KEY;
if (!MGMT) { console.error('SANDBOX_MANAGEMENT_KEY missing in .env'); process.exit(1); }

const ORPHAN_ID = 'e90d887e-6917-4b75-aac4-1b7d464f21da'; // from yesterday's smoke run
const _ORPHAN_SLUG = 'smoke-mgmt-moukp9t9';

async function call(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MGMT}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, json };
}

function expect(label, actual, expected) {
  if (actual === expected) {
    console.log(`✓ ${label} → ${actual}`);
  } else {
    console.error(`✗ ${label} → ${actual} (expected ${expected})`);
    process.exit(1);
  }
}

console.log(`Smoke testing DELETE /management/accounts/{id} against ${BASE}\n`);

// 1. 404 on truly missing account
let r = await call('DELETE', '/management/accounts/does-not-exist-at-all');
expect('404 on missing account', r.status, 404);

// 2. 404 message is the route-specific one (not the catchall)
if (r.json?.error !== 'Account not found') {
  console.error(`✗ expected "Account not found", got: ${JSON.stringify(r.json)}`);
  process.exit(1);
}
console.log(`✓ 404 message is route-specific: "${r.json.error}"`);

// 3. Clean up yesterday's orphan (slug ${ORPHAN_SLUG}, id ${ORPHAN_ID})
const before = await call('GET', `/management/accounts/${ORPHAN_ID}`);
if (before.status === 200) {
  console.log(`\n  Found orphan account from prior smoke: slug=${before.json.slug} id=${ORPHAN_ID}`);
  r = await call('DELETE', `/management/accounts/${ORPHAN_ID}`);
  expect('DELETE orphan (no keys)', r.status, 200);
  if (r.json.deletedKeys !== 0) {
    console.error(`✗ expected deletedKeys=0, got ${r.json.deletedKeys}`);
    process.exit(1);
  }
  console.log(`  ✓ orphan removed: ${JSON.stringify(r.json)}`);

  const verify = await call('GET', `/management/accounts/${ORPHAN_ID}`);
  expect('verify orphan gone', verify.status, 404);
} else {
  console.log(`\n  (Orphan ${ORPHAN_ID} was already gone, skipping cleanup step)`);
}

// 4. Empty account: create → delete → 200, deletedKeys: 0
console.log('\n--- empty-account flow ---');
const slugEmpty = `smoke-del-empty-${Date.now().toString(36)}`;
r = await call('POST', '/management/accounts', { slug: slugEmpty, displayName: 'Smoke Delete Empty' });
expect(`create ${slugEmpty}`, r.status, 201);
const emptyId = r.json.accountId;

r = await call('DELETE', `/management/accounts/${emptyId}`);
expect('DELETE empty account', r.status, 200);
if (r.json.ok !== true || r.json.accountId !== emptyId || r.json.deletedKeys !== 0) {
  console.error(`✗ unexpected body: ${JSON.stringify(r.json)}`);
  process.exit(1);
}
console.log(`  body: ${JSON.stringify(r.json)}`);

// 5. Account with key, no cascade: 409
console.log('\n--- account-with-keys, no cascade flow ---');
const slugWithKeys = `smoke-del-keys-${Date.now().toString(36)}`;
r = await call('POST', '/management/accounts', { slug: slugWithKeys, displayName: 'Smoke Delete Keys' });
expect(`create ${slugWithKeys}`, r.status, 201);
const keysId = r.json.accountId;

r = await call('POST', `/management/accounts/${keysId}/keys`, { name: 'k1' });
expect('create key 1', r.status, 201);
r = await call('POST', `/management/accounts/${keysId}/keys`, { name: 'k2' });
expect('create key 2', r.status, 201);

r = await call('DELETE', `/management/accounts/${keysId}`);
expect('DELETE without cascade', r.status, 409);
if (!/2 key\(s\)/.test(r.json?.error || '') || !/cascade=true/.test(r.json?.error || '')) {
  console.error(`✗ 409 error message missing key count or cascade hint: ${JSON.stringify(r.json)}`);
  process.exit(1);
}
console.log(`  409 message: "${r.json.error}"`);

// Verify account + keys still present after refused delete
const stillThere = await call('GET', `/management/accounts/${keysId}`);
expect('account still present after 409', stillThere.status, 200);
const keysList = await call('GET', `/management/accounts/${keysId}/keys`);
if (keysList.json.keys.length !== 2) {
  console.error(`✗ expected 2 keys preserved, got ${keysList.json.keys.length}`);
  process.exit(1);
}
console.log(`  ✓ account + 2 keys preserved after 409`);

// 6. Same account, cascade=true → 200, deletedKeys: 2
console.log('\n--- cascade=true flow ---');
r = await call('DELETE', `/management/accounts/${keysId}?cascade=true`);
expect('DELETE with cascade', r.status, 200);
if (r.json.deletedKeys !== 2 || r.json.accountId !== keysId) {
  console.error(`✗ unexpected body: ${JSON.stringify(r.json)}`);
  process.exit(1);
}
console.log(`  body: ${JSON.stringify(r.json)}`);

const cascadeVerify = await call('GET', `/management/accounts/${keysId}`);
expect('account gone after cascade', cascadeVerify.status, 404);

// 7. Final state: list accounts
console.log('\n--- final state ---');
r = await call('GET', '/management/accounts');
console.log(`  accounts remaining: ${r.json.accounts.length}`);
r.json.accounts.forEach((a) => console.log(`    - ${a.slug} (${a.accountId})`));

console.log('\n✓ All DELETE-account scenarios verified live on prod.');
