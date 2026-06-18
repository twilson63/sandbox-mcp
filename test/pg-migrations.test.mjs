import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PGlite } from '@electric-sql/pglite';

import { runMigrations, MIGRATIONS } from '../dist/pg/migrations.js';

/**
 * pglite-backed PgPool shim: a single shared in-process connection. Good
 * enough for sequential conformance tests; NOT for true cross-connection
 * concurrency (the PgLockProvider cross-replica test uses a real Postgres).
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

async function withPgliteDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-migrate-'));
  const db = new PGlite(dir);
  try {
    await fn(createPglitePool(db), db);
  } finally {
    await db.close().catch(() => undefined);
  }
}

test('HS-2.1: migrations apply to a fresh pglite DB and create all tables', async () => {
  await withPgliteDb(async (pool, db) => {
    const applied = await runMigrations(pool);
    assert.deepEqual(applied, MIGRATIONS.map((m) => m.id));

    const tables = await db.query(`
      SELECT tablename FROM pg_tables
      WHERE schemaname = 'public'
      ORDER BY tablename
    `);
    const names = tables.rows.map((r) => r.tablename);
    assert.ok(names.includes('accounts'));
    assert.ok(names.includes('api_keys'));
    assert.ok(names.includes('sandbox_state'));
    assert.ok(names.includes('audit_events'));
    assert.ok(names.includes('schema_migrations'));

    // key_prefix index present
    const indexes = await db.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'api_keys'`);
    const idxNames = indexes.rows.map((r) => r.indexname);
    assert.ok(idxNames.includes('idx_api_keys_prefix'));
    assert.ok(idxNames.includes('idx_api_keys_account'));
  });
});

test('HS-2.1: migrations are idempotent (re-run applies nothing)', async () => {
  await withPgliteDb(async (pool) => {
    await runMigrations(pool);
    const second = await runMigrations(pool);
    assert.deepEqual(second, []);
  });
});

test('HS-2.1: sandbox_state PK is (tenant_id, sandbox_name)', async () => {
  await withPgliteDb(async (pool, db) => {
    await runMigrations(pool);
    await db.query(`INSERT INTO sandbox_state (tenant_id, sandbox_name, sandbox_id) VALUES ('t1','default','sbx-1')`);
    // upserting the same (tenant, name) replaces the id (idempotent create/reuse contract)
    await db.query(`
      INSERT INTO sandbox_state (tenant_id, sandbox_name, sandbox_id) VALUES ('t1','default','sbx-2')
      ON CONFLICT (tenant_id, sandbox_name) DO UPDATE SET sandbox_id = EXCLUDED.sandbox_id
    `);
    const rows = await db.query(`SELECT sandbox_id FROM sandbox_state WHERE tenant_id = 't1' AND sandbox_name = 'default'`);
    assert.equal(rows.rows[0].sandbox_id, 'sbx-2');
    // distinct (tenant, name) coexists
    await db.query(`INSERT INTO sandbox_state (tenant_id, sandbox_name, sandbox_id) VALUES ('t1','crm','sbx-3')`);
    const count = await db.query(`SELECT count(*)::int AS n FROM sandbox_state WHERE tenant_id = 't1'`);
    assert.equal(count.rows[0].n, 2);
  });
});

test('HS-2.1: api_keys cascade-delete on account removal', async () => {
  await withPgliteDb(async (pool, db) => {
    await runMigrations(pool);
    await db.query(`INSERT INTO accounts (account_id, slug, display_name, status, capabilities, created_at, updated_at)
                    VALUES ('a1','team','Team','active','{}','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`);
    await db.query(`INSERT INTO api_keys (key_id, account_id, name, key_prefix, secret_hash, status, scopes, capability_overrides, created_at, updated_at, last_used_at)
                    VALUES ('k1','a1','primary','smcp_abc','hash','active','["read"]','{}','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',NULL)`);
    await db.query(`DELETE FROM accounts WHERE account_id = 'a1'`);
    const keys = await db.query(`SELECT count(*)::int AS n FROM api_keys WHERE account_id = 'a1'`);
    assert.equal(keys.rows[0].n, 0);
  });
});

export { createPglitePool };