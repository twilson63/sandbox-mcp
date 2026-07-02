import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PGlite } from '@electric-sql/pglite';

import { PgLockProvider } from '../dist/sandbox/pgLock.js';
import { runMigrations } from '../dist/pg/migrations.js';
import { assertLockProviderConformance } from './conformance/lock.mjs';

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

async function makePgliteLock() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-lock-'));
  const db = new PGlite(dir);
  const pool = createPglitePool(db);
  await runMigrations(pool);
  return { lock: new PgLockProvider({ pool }), pool };
}

// --- Basic mechanics (pglite, single connection): result return + error
// propagation + transaction cleanup. True cross-connection serialization is
// verified by the gated real-Postgres integration test below. ---

test('PgLockProvider: withLock returns the fn result', async () => {
  const { lock, pool } = await makePgliteLock();
  try {
    const value = await lock.withLock('k', async () => 42);
    assert.equal(value, 42);
  } finally {
    await pool.close();
  }
});

test('PgLockProvider: propagates fn errors and releases the lock', async () => {
  const { lock, pool } = await makePgliteLock();
  try {
    await assert.rejects(
      lock.withLock('k', async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    // A subsequent withLock must succeed — the transaction was rolled back and
    // the (transaction-scoped) advisory lock released.
    let ran = false;
    await lock.withLock('k', async () => {
      ran = true;
    });
    assert.equal(ran, true);
  } finally {
    await pool.close();
  }
});

test('PgLockProvider: holds a transaction-scoped advisory lock during fn', async () => {
  // Within withLock, the pinned connection has an open transaction holding the
  // advisory lock. We can observe that by querying pg_locks on the same
  // connection for an advisory lock of our key's hash. (pglite supports
  // pg_locks and hashtext.)
  const { lock, pool } = await makePgliteLock();
  try {
    let observed = false;
    await lock.withLock('tenant-a:sandbox-default', async () => {
      // Count advisory locks held by THIS backend while fn runs. The
      // transaction-scoped xact lock is held for the duration of withLock.
      const locks = await lock['pool'].query(
        `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
      );
      observed = (locks.rows[0]?.n ?? 0) > 0;
    });
    assert.equal(observed, true, 'advisory lock should be held while fn runs');
  } finally {
    await pool.close();
  }
});

// --- Cross-connection conformance against a REAL Postgres (gated). ---
// Run with: PG_TEST_DATABASE_URL=postgres://... node --test test/pg-lock.test.mjs
const realPgUrl = process.env.PG_TEST_DATABASE_URL?.trim();

if (realPgUrl) {
  const { createPgPoolFromEnv } = await import('../dist/pg/pgPool.js');

  function makeRealPgLock() {
    const pool = createPgPoolFromEnv({ connectionString: realPgUrl, max: 8 });
    return new PgLockProvider({ pool });
  }

  // The full conformance suite: same-key serialization across concurrent
  // connections, different-key concurrency (overlap), and error release.
  assertLockProviderConformance('PgLockProvider (real Postgres)', makeRealPgLock);

  test('PgLockProvider (real Postgres): two connections on the same key serialize (mutual exclusion)', async () => {
    const pool = createPgPoolFromEnv({ connectionString: realPgUrl, max: 4 });
    const lock = new PgLockProvider({ pool });
    try {
      let inFlight = false;
      let overlap = false;
      let completed = 0;
      const task = async (_id) =>
        lock.withLock('shared', async () => {
          if (inFlight) overlap = true;
          inFlight = true;
          await new Promise((r) => setTimeout(r, 25));
          inFlight = false;
          completed += 1;
        });
      await Promise.all([task(1), task(2), task(3)]);
      assert.equal(overlap, false, 'sections overlapped across connections');
      assert.equal(completed, 3, 'all tasks completed');
    } finally {
      await pool.close();
    }
  });
}