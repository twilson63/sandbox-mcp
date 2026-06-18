import type { PgConnection, PgPool } from '../pg/client.js';
import type { LockProvider } from './locking.js';

export type PgLockProviderOptions = {
  pool: PgPool;
};

/**
 * Postgres-backed `LockProvider` (HS-2.4). Serializes lifecycle ops across
 * replicas, closing the cross-replica race that the in-process mutex cannot.
 *
 * Implementation:
 *   - Acquire a pinned connection and `BEGIN` a transaction.
 *   - `SELECT pg_advisory_xact_lock(hashtext($1))` — a transaction-scoped
 *     advisory lock keyed by a hash of `key` (`${tenantId}:${sandboxName}`).
 *     The lock is held until `COMMIT`/`ROLLBACK`, so the critical section
 *     (`fn`) runs while we hold it.
 *   - `hashtext` maps an arbitrary text key to a 32-bit int, the input domain
 *     of the integer advisory-lock family. Hash collisions are harmless: a
 *     spurious serialization between unrelated keys is a rare, safe
 *     worst-case (never a lost lock).
 *   - On `fn` error we `ROLLBACK` (releasing the lock) and rethrow; on success
 *     we `COMMIT`. The `finally` always releases the connection.
 *
 * `pg_advisory_xact_lock` is non-transactional-only in the sense that it
 * releases at transaction end — exactly what we want: no leak risk, no manual
 * unlock, no deadlock-recovery code.
 *
 * Single-connection pglite cannot truly run two transactions concurrently, so
 * the distinguishing cross-connection serialization is verified by a separate
 * integration test against a real Postgres (`PG_TEST_DATABASE_URL`). The
 * basic serialize/error contract is covered on pglite in `pg-lock.test.mjs`.
 */
export class PgLockProvider implements LockProvider {
  private readonly pool: PgPool;

  constructor(options: PgLockProviderOptions) {
    this.pool = options.pool;
  }

  async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      await conn.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
      const result = await fn();
      await conn.query('COMMIT');
      return result;
    } catch (error) {
      await safeRollback(conn);
      throw error;
    } finally {
      conn.release();
    }
  }
}

async function safeRollback(conn: PgConnection): Promise<void> {
  try {
    await conn.query('ROLLBACK');
  } catch {
    // Ignore rollback errors; the original error is what matters.
  }
}