import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PGlite } from '@electric-sql/pglite';

import { runMigrations } from '../dist/pg/migrations.js';
import { PgSandboxCheckpointStore } from '../dist/sandbox/pgCheckpointStore.js';
import { assertCheckpointStoreConformance, makeEntry } from './conformance/checkpointStore.mjs';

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

function makePgCheckpointStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-checkpoints-'));
  const db = new PGlite(dir);
  const pool = createPglitePool(db);
  return {
    store: new PgSandboxCheckpointStore({ pool, autoMigrate: true }),
    reopen: () => new PgSandboxCheckpointStore({ pool, autoMigrate: true }),
  };
}

assertCheckpointStoreConformance('PgSandboxCheckpointStore', makePgCheckpointStore);

test('PgSandboxCheckpointStore: migration is idempotent and creates checkpoint table/index', async () => {
  const db = new PGlite();
  const pool = createPglitePool(db);
  const first = await runMigrations(pool);
  const second = await runMigrations(pool);
  assert.ok(first.includes('2026-06-23-sandbox-checkpoints'));
  assert.deepEqual(second, []);

  const tables = await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'sandbox_checkpoints'`);
  assert.equal(tables.rows.length, 1);
  await db.close();
});

test('PgSandboxCheckpointStore: list/count queries are tenant scoped', async () => {
  const { store } = makePgCheckpointStore();
  await store.create(makeEntry({ tenantId: 't1', id: 'a', sourceSandboxName: 'default' }));
  await store.create(makeEntry({ tenantId: 't1-prefix', id: 'b', sourceSandboxName: 'default' }));
  assert.deepEqual((await store.list('t1')).map((entry) => entry.id), ['a']);
  assert.equal(await store.countTenantCheckpoints('t1'), 1);
});
