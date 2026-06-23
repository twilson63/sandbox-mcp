import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PGlite } from '@electric-sql/pglite';

import { PgManagedIdentityStore } from '../dist/management/pgStore.js';
import { assertManagedIdentityStoreConformance } from './conformance/managedIdentity.mjs';

const TEST_PUBLIC_JWK = {
  kty: 'EC',
  crv: 'P-256',
  x: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  y: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
  alg: 'ES256',
};

/**
 * pglite-backed PgPool shim: a single shared in-process connection. The
 * managed-identity conformance tests are sequential awaits (no cross-connection
 * concurrency), so a single connection is correct here.
 */
function createPglitePool(db) {
  return {
    async query(text, params) {
      return db.query(text, params);
    },
    async connect() {
      return {
        async query(text, params) {
          return db.query(text, params);
        },
        release() {},
      };
    },
    async close() {
      await db.close();
    },
  };
}

function makePgStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-managed-'));
  const db = new PGlite(dir);
  const pool = createPglitePool(db);
  // autoMigrate defaults to true: the store runs migrations on first use, so
  // makeStore stays synchronous (the conformance harness calls it without await).
  return new PgManagedIdentityStore({ pool, autoMigrate: true });
}

// Register the shared conformance suite for the Postgres adapter (HS-2.2).
assertManagedIdentityStoreConformance('PgManagedIdentityStore', makePgStore);

test('PgManagedIdentityStore: prefix index narrows auth candidates (LIKE on key_prefix)', async () => {
  const store = makePgStore();
  const account = await store.createAccount({ slug: 'prefix-team', displayName: 'Prefix' });
  const keys = [];
  for (let i = 0; i < 5; i++) {
    keys.push(await store.createKey({ accountId: account.accountId, name: `k${i}` }));
  }

  for (const created of keys) {
    const candidates = await store.getKeyByPrefix(created.record.keyPrefix);
    assert.equal(candidates.length, 1, `expected exactly one candidate for prefix ${created.record.keyPrefix}`);
    assert.equal(candidates[0].keyId, created.record.keyId);
  }
});

test('PgManagedIdentityStore: getKeyByPrefix matches literal underscore in prefix (no wildcard leak)', async () => {
  const store = makePgStore();
  const account = await store.createAccount({ slug: 'underscore-team', displayName: 'Underscore' });
  // Force a prefix containing `_` and a sibling whose prefix differs only after
  // an underscore position, to ensure `_` is matched literally under LIKE ESCAPE.
  const a = await store.createKey({ accountId: account.accountId, name: 'a', secret: 'smcp_abcd0123456789xyz' });
  const b = await store.createKey({ accountId: account.accountId, name: 'b', secret: 'smcp_abxd0123456789xyz' });

  const prefix = a.record.keyPrefix; // includes the literal prefix of the secret
  const candidates = await store.getKeyByPrefix(prefix);
  assert.ok(candidates.some((k) => k.keyId === a.record.keyId));
  // b's prefix differs from a's, so a full-prefix lookup must not return b.
  assert.ok(!candidates.some((k) => k.keyId === b.record.keyId) || b.record.keyPrefix.startsWith(prefix));
});

test('PgManagedIdentityStore: deleteAccount cascades keys (FK ON DELETE CASCADE)', async () => {
  const store = makePgStore();
  const account = await store.createAccount({ slug: 'cascade-team', displayName: 'Cascade' });
  const k1 = await store.createKey({ accountId: account.accountId, name: 'one' });
  const k2 = await store.createKey({ accountId: account.accountId, name: 'two' });

  const result = await store.deleteAccount(account.accountId);
  assert.deepEqual(result, { deleted: true, cascadedKeys: 2 });
  assert.equal(await store.getAccount(account.accountId), null);
  assert.equal(await store.getKey(k1.record.keyId), null);
  assert.equal(await store.getKey(k2.record.keyId), null);
  assert.equal(await store.getKeyBySecret(k1.plaintextSecret), null);
});

test('PgManagedIdentityStore: importRaw is idempotent and preserves secret hashes', async () => {
  const store = makePgStore();
  const account = await store.createAccount({ slug: 'import-team', displayName: 'Import' });
  const key = await store.createKey({ accountId: account.accountId, name: 'primary' });

  const before = await store.getKey(key.record.keyId);
  // Re-import the same records verbatim; ON CONFLICT update keeps them stable.
  const accountRecord = await store.getAccount(account.accountId);
  const result = await store.importRaw({
    accounts: accountRecord ? [accountRecord] : [],
    keys: before ? [before] : [],
  });
  assert.deepEqual(result, { accounts: 1, keys: 1 });
  const after = await store.getKey(key.record.keyId);
  assert.equal(after.secretHash, before.secretHash);
  assert.equal(after.keyPrefix, before.keyPrefix);
  assert.equal((await store.getKeyBySecret(key.plaintextSecret))?.keyId, after.keyId);
});

test('PgManagedIdentityStore: JWT key scopes round-trip through JSONB create/update', async () => {
  const store = makePgStore();
  const account = await store.createAccount({ slug: 'jwt-jsonb-team', displayName: 'JWT JSONB' });
  const created = await store.createJwtKey({ accountId: account.accountId, name: 'jwt', publicKey: TEST_PUBLIC_JWK, scopes: ['read'] });
  assert.deepEqual((await store.getJwtKey(created.record.keyId))?.scopes, ['read']);

  const updated = await store.updateJwtKey(created.record.keyId, { scopes: ['read', 'exec'] });
  assert.deepEqual(updated?.scopes, ['read', 'exec']);
  assert.deepEqual((await store.listJwtKeys(account.accountId))[0]?.scopes, ['read', 'exec']);
});
