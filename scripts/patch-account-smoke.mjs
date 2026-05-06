import { config } from 'dotenv';
config({ path: '.env', override: true });

const BASE = process.env.SMOKE_TEST_BASE_URL ?? 'https://sandbox-mcp.onrender.com';
const MGMT = process.env.SANDBOX_MANAGEMENT_KEY;
if (!MGMT) { console.error('SANDBOX_MANAGEMENT_KEY missing in .env'); process.exit(1); }

async function call(method, path, { mgmt = false, bearer = null, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (mgmt) headers.Authorization = `Bearer ${MGMT}`;
  else if (bearer) headers.Authorization = `Bearer ${bearer}`;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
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

console.log(`Smoke testing PATCH /management/accounts/{id} against ${BASE}\n`);

const slug = `smoke-patch-${Date.now().toString(36)}`;
const create = await call('POST', '/management/accounts', {
  mgmt: true,
  body: { slug, displayName: 'Original Name', capabilities: { maxSandboxes: 3, persistenceAllowed: true } },
});
expect(`create test account "${slug}"`, create.status, 201);
const accountId = create.json.accountId;

// 1. PATCH displayName only — capabilities + status preserved
console.log('\n--- 1. PATCH displayName only ---');
let r = await call('PATCH', `/management/accounts/${accountId}`, { mgmt: true, body: { displayName: 'Renamed' } });
expect('PATCH displayName', r.status, 200);
if (r.json.displayName !== 'Renamed' || r.json.capabilities.maxSandboxes !== 3 || r.json.status !== 'active') {
  console.error(`✗ unexpected body: ${JSON.stringify(r.json)}`);
  process.exit(1);
}
console.log(`  displayName=${r.json.displayName}, capabilities preserved (maxSandboxes=${r.json.capabilities.maxSandboxes}), status=${r.json.status}`);

// 2. PATCH capabilities only — replace semantics
console.log('\n--- 2. PATCH capabilities (replace semantics) ---');
r = await call('PATCH', `/management/accounts/${accountId}`, { mgmt: true, body: { capabilities: { maxSandboxes: 10 } } });
expect('PATCH capabilities', r.status, 200);
if (r.json.capabilities.maxSandboxes !== 10 || r.json.capabilities.persistenceAllowed !== undefined) {
  console.error(`✗ replace semantics broken: ${JSON.stringify(r.json.capabilities)}`);
  process.exit(1);
}
console.log(`  capabilities replaced: ${JSON.stringify(r.json.capabilities)} (persistenceAllowed correctly absent)`);

// 3. Create a key, verify it works, then disable account, verify it 401s
console.log('\n--- 3. Status disable cascades to keys ---');
const keyRes = await call('POST', `/management/accounts/${accountId}/keys`, { mgmt: true, body: { name: 'patch-smoke' } });
expect('create tenant key', keyRes.status, 201);
const tenantSecret = keyRes.json.plaintextSecret;

let auth = await call('GET', '/sandbox/status', { bearer: tenantSecret });
expect('key works while account active', auth.status, 200);

r = await call('PATCH', `/management/accounts/${accountId}`, { mgmt: true, body: { status: 'disabled' } });
expect('PATCH status: disabled', r.status, 200);
if (r.json.status !== 'disabled') { console.error(`✗ status not persisted`); process.exit(1); }

auth = await call('GET', '/sandbox/status', { bearer: tenantSecret });
expect('key 401s after account disabled', auth.status, 401);
console.log(`  ✓ disable cascade verified end-to-end`);

// 4. Validation: empty body → 400
console.log('\n--- 4. Validation cases ---');
r = await call('PATCH', `/management/accounts/${accountId}`, { mgmt: true, body: {} });
expect('empty patch → 400', r.status, 400);
if (!/at least one of/.test(r.json.error || '')) { console.error(`✗ wrong error: ${r.json.error}`); process.exit(1); }

// 5. Bad status enum → 400
r = await call('PATCH', `/management/accounts/${accountId}`, { mgmt: true, body: { status: 'paused' } });
expect('invalid status → 400', r.status, 400);
if (!/status must be one of/.test(r.json.error || '')) { console.error(`✗ wrong error: ${r.json.error}`); process.exit(1); }

// 6. Empty displayName → 400
r = await call('PATCH', `/management/accounts/${accountId}`, { mgmt: true, body: { displayName: '   ' } });
expect('blank displayName → 400', r.status, 400);
if (!/displayName must be a non-empty/.test(r.json.error || '')) { console.error(`✗ wrong error: ${r.json.error}`); process.exit(1); }

// 7. Slug rename → 400
r = await call('PATCH', `/management/accounts/${accountId}`, { mgmt: true, body: { slug: 'new-slug' } });
expect('slug rename → 400', r.status, 400);
if (!/slug is not patchable/.test(r.json.error || '')) { console.error(`✗ wrong error: ${r.json.error}`); process.exit(1); }

// 8. PATCH on missing account → 404
console.log('\n--- 5. 404 on missing account ---');
r = await call('PATCH', '/management/accounts/does-not-exist-at-all', { mgmt: true, body: { displayName: 'whatever' } });
expect('PATCH missing → 404', r.status, 404);
if (r.json.error !== 'Account not found') { console.error(`✗ wrong message: ${r.json.error}`); process.exit(1); }

// Cleanup: cascade-delete the test account
console.log('\n--- cleanup ---');
r = await call('DELETE', `/management/accounts/${accountId}?cascade=true`, { mgmt: true });
expect('cleanup DELETE cascade', r.status, 200);
console.log(`  removed ${slug} (deletedKeys=${r.json.deletedKeys})`);

console.log('\n✓ All PATCH-account scenarios verified live on prod.');
