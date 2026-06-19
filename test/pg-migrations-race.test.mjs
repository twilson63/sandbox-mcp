import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';

// HS-2 hardening: N replicas booting concurrently against the same Postgres
// must not race on schema_migrations. Before the advisory-lock guard, two
// replicas both saw the table empty, both ran the idempotent DDL, and both
// INSERTed the same migration id -> one crashed with a PK unique violation.
// Now runMigrations holds a session-level advisory lock for the whole run.
//
// Gated on a real Postgres; skipped otherwise (pglite is single-connection
// and cannot model two independent pools to a shared DB).
//   PG_TEST_DATABASE_URL=postgres://... node --test test/pg-migrations-race.test.mjs

const realPgUrl = process.env.PG_TEST_DATABASE_URL?.trim();

if (!realPgUrl) {
  test('pg migrations race: skipped (set PG_TEST_DATABASE_URL)', { skip: true }, () => {});
} else {
  const { runMigrations, MIGRATIONS } = await import('../dist/pg/migrations.js');
  const { createPgPoolFromEnv } = await import('../dist/pg/pgPool.js');

  // Derive a maintenance URL (connect to the `postgres` maintenance DB) so we
  // can CREATE/DROP a throwaway database per run for full isolation.
  const maintenanceUrl = toMaintenanceDbUrl(realPgUrl);

  async function withFreshDatabase(fn) {
    const dbName = `pgtest_race_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const admin = new Pool({ connectionString: maintenanceUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const dbUrl = replaceDb(realPgUrl, dbName);
    try {
      await fn(dbUrl);
    } finally {
      const admin2 = new Pool({ connectionString: maintenanceUrl });
      await admin2.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin2.end();
    }
  }

  test('concurrent runMigrations from two replicas -> both succeed, migrations applied once', async () => {
    await withFreshDatabase(async (dbUrl) => {
      const poolA = createPgPoolFromEnv({ connectionString: dbUrl, max: 4 });
      const poolB = createPgPoolFromEnv({ connectionString: dbUrl, max: 4 });

      // Fire both migrations concurrently, mimicking two replicas booting at
      // the same instant against an empty DB.
      const [a, b] = await Promise.all([
        runMigrations(poolA),
        runMigrations(poolB),
      ]);

      // At least one applied the full set; the other no-op'd (saw rows done).
      const appliedOnce = [a, b].filter((r) => r.length === MIGRATIONS.length);
      assert.equal(appliedOnce.length, 1, 'exactly one replica should apply the migrations');
      const noop = [a, b].filter((r) => r.length === 0);
      assert.equal(noop.length, 1, 'the other replica should no-op');

      // schema_migrations has each id exactly once.
      const rows = await poolA.query(`SELECT id FROM schema_migrations ORDER BY id`);
      assert.deepEqual(
        rows.rows.map((r) => r.id),
        MIGRATIONS.map((m) => m.id),
      );

      await poolA.close();
      await poolB.close();
    });
  });

  test('concurrent runMigrations from four replicas -> no crash, applied once', async () => {
    await withFreshDatabase(async (dbUrl) => {
      const pools = Array.from({ length: 4 }, () => createPgPoolFromEnv({ connectionString: dbUrl, max: 2 }));
      const results = await Promise.all(pools.map((p) => runMigrations(p)));
      const totalApplied = results.reduce((n, r) => n + r.length, 0);
      assert.equal(totalApplied, MIGRATIONS.length, 'migrations applied exactly once across all replicas');
      for (const p of pools) await p.close();
    });
  });

  test('runMigrations is still idempotent when called serially on one pool', async () => {
    await withFreshDatabase(async (dbUrl) => {
      const pool = createPgPoolFromEnv({ connectionString: dbUrl });
      const first = await runMigrations(pool);
      const second = await runMigrations(pool);
      assert.equal(first.length, MIGRATIONS.length);
      assert.equal(second.length, 0);
      await pool.close();
    });
  });

  function toMaintenanceDbUrl(url) {
    // Replace the path (database) with /postgres.
    const u = new URL(url);
    u.pathname = '/postgres';
    return u.toString();
  }

  function replaceDb(url, dbName) {
    const u = new URL(url);
    u.pathname = `/${dbName}`;
    return u.toString();
  }
}