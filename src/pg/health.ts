import type { PgPool } from './client.js';

/**
 * Build a `/health` reachability probe for the Postgres backend. Runs a cheap
 * `SELECT 1` on the shared pool; reports `backend: 'postgres'` with `ok` and an
 * optional `error`. The pool is shared with the state/lock/identity stores, so
 * a healthy probe means all durable backends are reachable.
 */
export function createPgHealthProbe(pool: PgPool): () => Promise<{ backend: string; ok: boolean; error?: string }> {
  return async () => {
    try {
      await pool.query('SELECT 1');
      return { backend: 'postgres', ok: true };
    } catch (error) {
      return { backend: 'postgres', ok: false, error: error instanceof Error ? error.message : 'postgres unreachable' };
    }
  };
}