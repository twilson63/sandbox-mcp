import test from 'node:test';
import assert from 'node:assert/strict';

import { createManagedIdentityStore } from '../dist/management/index.js';
import { PgManagedIdentityStore } from '../dist/management/pgStore.js';
import { FileManagedIdentityStore } from '../dist/management/fileStore.js';
import { LmdbManagedIdentityStore } from '../dist/management/lmdbStore.js';
import { resetSharedPgPoolCache } from '../dist/pg/poolCache.js';

// HS-2.5: STATE_BACKEND selects the right adapter. Constructing the Postgres
// store does NOT connect (pg.Pool is lazy; the store only queries on first
// op), so this verifies wiring without a live DB.

test('createManagedIdentityStore: STATE_BACKEND=postgres returns PgManagedIdentityStore', () => {
  const store = createManagedIdentityStore({ STATE_BACKEND: 'postgres', DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db' });
  assert.ok(store instanceof PgManagedIdentityStore, 'expected PgManagedIdentityStore');
  resetSharedPgPoolCache();
});

test('createManagedIdentityStore: STATE_BACKEND=lmdb returns LmdbManagedIdentityStore', () => {
  const store = createManagedIdentityStore({ STATE_BACKEND: 'lmdb', LMDB_PATH: '/tmp/sandbox-mcp-factory-lmdb' });
  assert.ok(store instanceof LmdbManagedIdentityStore);
});

test('createManagedIdentityStore: default returns FileManagedIdentityStore', () => {
  const store = createManagedIdentityStore({ SANDBOX_STATE_DIR: '/tmp/sandbox-mcp-factory-file' });
  assert.ok(store instanceof FileManagedIdentityStore);
});

test('createManagedIdentityStore: whitespace-only STATE_BACKEND falls back to file', () => {
  const store = createManagedIdentityStore({ STATE_BACKEND: '  ', SANDBOX_STATE_DIR: '/tmp/sandbox-mcp-factory-file2' });
  assert.ok(store instanceof FileManagedIdentityStore);
});