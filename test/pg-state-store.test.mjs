import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PGlite } from '@electric-sql/pglite';

import { PgSandboxStateStore } from '../dist/sandbox/pgStateStore.js';
import { assertStateStoreConformance } from './conformance/stateStore.mjs';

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

/**
 * makeStore returns a fresh store over a DISK-backed pglite (per temp dir) so
 * `reopen()` reads the same data — mirroring the restart-survival contract the
 * File/LMDB conformance harnesses verify.
 */
function makePgStateStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-state-'));
  const db = new PGlite(dir);
  const pool = createPglitePool(db);
  return {
    store: new PgSandboxStateStore({ pool, autoMigrate: true }),
    reopen: () => new PgSandboxStateStore({ pool, autoMigrate: true }),
  };
}

// Register the shared conformance suite for the Postgres adapter (HS-2.3).
assertStateStoreConformance('PgSandboxStateStore', makePgStateStore);

test('PgSandboxStateStore: countTenantSandboxes is a SQL count (correct across replicas)', async () => {
  const { store } = makePgStateStore();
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

test('PgSandboxStateStore: setSandboxId is an idempotent upsert (no duplicate rows)', async () => {
  const { store } = makePgStateStore();
  await store.setSandboxId('t1', 'default', 'sbx-1');
  await store.setSandboxId('t1', 'default', 'sbx-2'); // reuse / update
  assert.equal(await store.getSandboxId('t1', 'default'), 'sbx-2');
  assert.equal(await store.countTenantSandboxes('t1'), 1);
});

test('PgSandboxStateStore: tenant id isolation — no cross-tenant bleed', async () => {
  const { store } = makePgStateStore();
  await store.setSandboxId('t1', 'default', 'sbx-t1');
  await store.setSandboxId('t1x', 'default', 'sbx-t1x');
  assert.equal(await store.countTenantSandboxes('t1'), 1);
  assert.equal(await store.countTenantSandboxes('t1x'), 1);
  assert.equal(await store.getSandboxId('t1', 'default'), 'sbx-t1');
  assert.equal(await store.getSandboxId('t1x', 'default'), 'sbx-t1x');
});
test('PgSandboxStateStore: data persists across a fresh pglite instance (true restart)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-state-restart-'));
  const db1 = new PGlite(dir);
  const pool1 = createPglitePool(db1);
  const store1 = new PgSandboxStateStore({ pool: pool1, autoMigrate: true });
  await store1.setSandboxId('persist', 'default', 'sbx-persistent');
  await db1.close();

  const db2 = new PGlite(dir);
  const pool2 = createPglitePool(db2);
  const store2 = new PgSandboxStateStore({ pool: pool2, autoMigrate: true });
  assert.equal(await store2.getSandboxId('persist', 'default'), 'sbx-persistent');
  assert.equal(await store2.countTenantSandboxes('persist'), 1);
  await db2.close();
});
