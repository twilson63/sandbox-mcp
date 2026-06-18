import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { LmdbManagedIdentityStore } from '../dist/management/lmdbStore.js';
import { assertManagedIdentityStoreConformance } from './conformance/managedIdentity.mjs';

function makeLmdbStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-lmdb-managed-'));
  const env = { LMDB_PATH: dir };
  return new LmdbManagedIdentityStore({ env, dropOnOpen: true });
}

// Register the shared conformance suite for the LMDB adapter (HS-1.3).
assertManagedIdentityStoreConformance('LmdbManagedIdentityStore', makeLmdbStore);

test('LmdbManagedIdentityStore: prefix index narrows auth candidates (no full scan)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-lmdb-prefix-'));
  const env = { LMDB_PATH: dir };
  const store = new LmdbManagedIdentityStore({ env, dropOnOpen: true });

  const account = await store.createAccount({ slug: 'prefix-team', displayName: 'Prefix' });
  const keys = [];
  for (let i = 0; i < 5; i++) {
    keys.push(await store.createKey({ accountId: account.accountId, name: `k${i}` }));
  }

  // Each key's 12-char prefix is unique with overwhelming probability; the
  // prefix index must return only the matching candidate, not all 5.
  for (const created of keys) {
    const candidates = await store.getKeyByPrefix(created.record.keyPrefix);
    assert.equal(candidates.length, 1, `expected exactly one candidate for prefix ${created.record.keyPrefix}`);
    assert.equal(candidates[0].keyId, created.record.keyId);
  }
});

test('LmdbManagedIdentityStore: cascade delete leaves no prefix-index orphans', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-lmdb-cascade-'));
  const env = { LMDB_PATH: dir };
  const store = new LmdbManagedIdentityStore({ env, dropOnOpen: true });

  const account = await store.createAccount({ slug: 'cascade-team', displayName: 'Cascade' });
  const k1 = await store.createKey({ accountId: account.accountId, name: 'one' });
  const k2 = await store.createKey({ accountId: account.accountId, name: 'two' });

  const result = await store.deleteAccount(account.accountId);
  assert.deepEqual(result, { deleted: true, cascadedKeys: 2 });

  // Prefix index entries must be gone, so getKeyByPrefix returns nothing.
  assert.deepEqual(await store.getKeyByPrefix(k1.record.keyPrefix), []);
  assert.deepEqual(await store.getKeyByPrefix(k2.record.keyPrefix), []);
  assert.equal(await store.getKeyBySecret(k1.plaintextSecret), null);
  assert.equal(await store.getKeyBySecret(k2.plaintextSecret), null);
});

test('LmdbManagedIdentityStore: survives restart (reopened instance reads prior writes)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-lmdb-restart-'));
  const env = { LMDB_PATH: dir };

  const store = new LmdbManagedIdentityStore({ env, dropOnOpen: true });
  const account = await store.createAccount({ slug: 'persist-team', displayName: 'Persist' });
  const key = await store.createKey({ accountId: account.accountId, name: 'primary' });

  const reopened = new LmdbManagedIdentityStore({ env });
  assert.equal((await reopened.getAccount(account.accountId))?.slug, 'persist-team');
  assert.equal((await reopened.getKey(key.record.keyId))?.name, 'primary');
  assert.equal((await reopened.getKeyBySecret(key.plaintextSecret))?.keyId, key.record.keyId);
});