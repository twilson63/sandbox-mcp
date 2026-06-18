import { Pool, type PoolConfig } from 'pg';

import type { PgConnection, PgPool, PgQueryResult } from './client.js';

export type PgPoolOptions = {
  /** Explicit connection string; overrides env. */
  connectionString?: string;
  /** Override env source (tests). */
  env?: Record<string, string | undefined>;
  /** Max pool size forwarded to `pg.Pool`. */
  max?: number;
};

/**
 * Resolve a Postgres connection config from env, in priority order:
 *   1. explicit `options.connectionString`
 *   2. `DATABASE_URL`
 *   3. individual `PG*` vars (PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE)
 *
 * `STATE_BACKEND=postgres` selects this backend in the factories.
 */
export function resolvePgPoolConfig(options: PgPoolOptions = {}): PoolConfig {
  if (options.connectionString?.trim()) {
    return { connectionString: options.connectionString, max: options.max };
  }
  const env = options.env ?? process.env;
  const databaseUrl = env.DATABASE_URL?.trim();
  if (databaseUrl) {
    return { connectionString: databaseUrl, max: options.max };
  }
  return {
    host: env.PGHOST,
    port: env.PGPORT ? Number.parseInt(env.PGPORT, 10) : undefined,
    user: env.PGUSER,
    password: env.PGPASSWORD,
    database: env.PGDATABASE,
    max: options.max,
  };
}

/**
 * Build a `PgPool` backed by `pg.Pool`. The `pg` driver is a runtime
 * dependency; this is the only module that imports it, so everything else
 * stays driver-agnostic and testable against pglite.
 */
export function createPgPoolFromEnv(options: PgPoolOptions = {}): PgPool {
  const pool = new Pool(resolvePgPoolConfig(options));
  return {
    query: <T extends Record<string, unknown> = Record<string, unknown>>(
      text: string,
      params?: unknown[],
    ): Promise<PgQueryResult<T>> => pool.query(text, params) as unknown as Promise<PgQueryResult<T>>,
    async connect(): Promise<PgConnection> {
      const client = await pool.connect();
      return {
        query: <T extends Record<string, unknown> = Record<string, unknown>>(
          text: string,
          params?: unknown[],
        ): Promise<PgQueryResult<T>> => client.query(text, params) as unknown as Promise<PgQueryResult<T>>,
        release() {
          client.release();
        },
      };
    },
    async close() {
      await pool.end();
    },
  };
}