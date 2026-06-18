import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { LmdbSandboxStateStore } from '../dist/sandbox/lmdbStateStore.js';
import { assertStateStoreConformance } from './conformance/stateStore.mjs';

function makeLmdbStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-lmdb-state-'));
  const env = { LMDB_PATH: dir };
  return {
    store: new LmdbSandboxStateStore({ env, dropOnOpen: true }),
    reopen: () => new LmdbSandboxStateStore({ env }),
  };
}

// Register the shared conformance suite for the LMDB adapter (HS-1.2).
assertStateStoreConformance('LmdbSandboxStateStore', makeLmdbStore);

test('LmdbSandboxStateStore: env opens, writes, reopens, reads again (HS-1.1)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-lmdb-bootstrap-'));
  const env = { LMDB_PATH: dir };

  const store = new LmdbSandboxStateStore({ env, dropOnOpen: true });
  await store.setSandboxId('tenant-a', 'default', 'sbx-aaa');

  const reopened = new LmdbSandboxStateStore({ env });
  assert.equal(await reopened.getSandboxId('tenant-a', 'default'), 'sbx-aaa');
});

test('LmdbSandboxStateStore: countTenantSandboxes scales with prefix scan, not full table', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-lmdb-count-'));
  const env = { LMDB_PATH: dir };
  const store = new LmdbSandboxStateStore({ env, dropOnOpen: true });

  await store.setSandboxId('t1', 'default', 'sbx-1');
  await store.setSandboxId('t1', 'crm', 'sbx-2');
  await store.setSandboxId('t1', 'analytics', 'sbx-3');
  await store.setSandboxId('t2', 'default', 'sbx-4');
  await store.setSandboxId('t3', 'default', 'sbx-5');

  assert.equal(await store.countTenantSandboxes('t1'), 3);
  assert.equal(await store.countTenantSandboxes('t2'), 1);
  assert.equal(await store.countTenantSandboxes('t3'), 1);
  assert.equal(await store.countTenantSandboxes('t4'), 0);
});

test('LmdbSandboxStateStore: tenant id isolation — prefix scan does not bleed across tenants', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-lmdb-iso-'));
  const env = { LMDB_PATH: dir };
  const store = new LmdbSandboxStateStore({ env, dropOnOpen: true });

  // Tenant ids chosen so that naive string-prefix would leak: 't1' is a prefix
  // of 't1x'. The `sb:<tenantId>:` separator must prevent cross-tenant bleed.
  await store.setSandboxId('t1', 'default', 'sbx-t1');
  await store.setSandboxId('t1x', 'default', 'sbx-t1x');

  assert.equal(await store.countTenantSandboxes('t1'), 1);
  assert.equal(await store.countTenantSandboxes('t1x'), 1);
  assert.equal(await store.getSandboxId('t1', 'default'), 'sbx-t1');
  assert.equal(await store.getSandboxId('t1x', 'default'), 'sbx-t1x');
});