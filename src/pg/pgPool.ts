import { Pool, type PoolConfig } from 'pg';

import type { PgConnection, PgPool, PgQueryResult } from './client.js';

export type PgPoolOptions = {
  /** Explicit connection string; overrides env. */
  connectionString?: string;
  /** Override env source (tests). */
  env?: Record<string, string | undefined>;
  /** Max pool size forwarded to `pg.Pool`. */
  max?: number;
  /** Called on idle-client pool errors; defaults to a structured console log. */
  onIdleError?: (error: Error) => void;
  /** Visible for tests: substitute the `pg.Pool` construction. */
  poolFactory?: (config: PoolConfig) => Pool;
};

/**
 * Resolve a Postgres connection config from env, in priority order:
 *   1. explicit `options.connectionString`
 *   2. `DATABASE_URL`
 *   3. individual `PG*` vars (PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE)
 *
 * SSL: Render's managed Postgres (and most networked PGs) require SSL. We
 * honor, in priority order:
 *   - an `ssl`/`sslmode` query param on the connection string (parsed by `pg`)
 *   - `PGSSL=true|1`  -> ssl with `rejectUnauthorized: false` (Render's cert
 *     is not in the trust store on the container; this is the common setup)
 *   - `PGSSLMODE=disable|prefer|require|verify-ca|verify-full`
 *   - default: no SSL (local/CI/pglite) — preserved for backward compat
 *
 * `STATE_BACKEND=postgres` selects this backend in the factories.
 */
export function resolvePgPoolConfig(options: PgPoolOptions = {}): PoolConfig {
  const env = options.env ?? process.env;
  const timeouts = resolveTimeouts(env);
  if (options.connectionString?.trim()) {
    return { connectionString: options.connectionString, max: options.max, ssl: resolveSsl(options.connectionString, env), ...timeouts };
  }
  const databaseUrl = env.DATABASE_URL?.trim();
  if (databaseUrl) {
    return { connectionString: databaseUrl, max: options.max, ssl: resolveSsl(databaseUrl, env), ...timeouts };
  }
  return {
    host: env.PGHOST,
    port: env.PGPORT ? Number.parseInt(env.PGPORT, 10) : undefined,
    user: env.PGUSER,
    password: env.PGPASSWORD,
    database: env.PGDATABASE,
    max: options.max,
    ssl: resolveSsl('', env),
    ...timeouts,
  };
}

/**
 * Bound how long we wait for a connection, keep idle clients, and let a single
 * statement run. Without these a hung query pins a pooled connection forever
 * and, at pool exhaustion, every request blocks.
 */
function resolveTimeouts(env: Record<string, string | undefined>): Pick<PoolConfig, 'connectionTimeoutMillis' | 'idleTimeoutMillis' | 'statement_timeout'> {
  return {
    connectionTimeoutMillis: parsePositiveInt(env.PG_CONNECT_TIMEOUT_MS, 10_000),
    idleTimeoutMillis: parsePositiveInt(env.PG_IDLE_TIMEOUT_MS, 30_000),
    statement_timeout: parsePositiveInt(env.PG_STATEMENT_TIMEOUT_MS, 30_000),
  };
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const value = raw?.trim() ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Resolve the `pg` `ssl` option. Returns `undefined` when SSL is not requested
 * so local/CI/pglite behavior is unchanged.
 */
function resolveSsl(connectionString: string, env: Record<string, string | undefined>): boolean | { rejectUnauthorized: boolean } | undefined {
  // An explicit ssl/sslmode query param in the URL is handled by `pg` itself;
  // don't double-set it.
  const hasUrlSsl = /(?:^|[?&])ssl(?:=|&|$)/i.test(connectionString) || /(?:^|[?&])sslmode=/i.test(connectionString);
  if (hasUrlSsl) return undefined;

  const pgssl = env.PGSSL?.trim().toLowerCase();
  if (pgssl === 'true' || pgssl === '1' || pgssl === 'yes') {
    return { rejectUnauthorized: false };
  }
  if (pgssl === 'false' || pgssl === '0' || pgssl === 'no') {
    return false;
  }

  const sslmode = env.PGSSLMODE?.trim().toLowerCase();
  if (sslmode === 'disable') return false;
  if (sslmode === 'prefer' || sslmode === 'require' || sslmode === 'allow') {
    return { rejectUnauthorized: false };
  }
  if (sslmode === 'verify-ca' || sslmode === 'verify-full') {
    return { rejectUnauthorized: true };
  }

  return undefined;
}

/**
 * Build a `PgPool` backed by `pg.Pool`. The `pg` driver is a runtime
 * dependency; this is the only module that imports it, so everything else
 * stays driver-agnostic and testable against pglite.
 */
export function createPgPoolFromEnv(options: PgPoolOptions = {}): PgPool {
  const pool = (options.poolFactory ?? ((config) => new Pool(config)))(resolvePgPoolConfig(options));
  // An idle client emitting 'error' with no listener crashes the process;
  // backend restarts and dropped connections must be survivable.
  const onIdleError =
    options.onIdleError ??
    ((error: Error) =>
      console.error(JSON.stringify({ level: 'error', event: 'pg.pool_idle_error', error: error.message })));
  pool.on('error', onIdleError);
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