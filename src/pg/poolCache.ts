import type { PgPool } from './client.js';
import { createPgPoolFromEnv } from './pgPool.js';

/**
 * Process-wide cache of the shared Postgres pool, keyed by connection string.
 *
 * The sandbox-state store, the lock provider, and the managed-identity store
 * all share one `pg.Pool` when `STATE_BACKEND=postgres`, so a single bounded
 * set of connections serves every backend. Opening multiple pools to the same
 * DB would fragment the connection budget; caching is also correctness.
 */
const poolCache = new Map<string, PgPool>();

export function getSharedPgPool(env: Record<string, string | undefined> = process.env): PgPool {
  const key = resolvePoolCacheKey(env);
  const cached = poolCache.get(key);
  if (cached) return cached;
  const pool = createPgPoolFromEnv({ env });
  poolCache.set(key, pool);
  return pool;
}

/** Drain and close every cached pool; used by graceful shutdown. */
export async function closeSharedPgPool(): Promise<void> {
  const pools = [...poolCache.values()];
  poolCache.clear();
  await Promise.all(pools.map((pool) => pool.close().catch(() => undefined)));
}

/** Visible for tests: drop the cached pool for a given env. */
export function resetSharedPgPoolCache(): void {
  for (const pool of poolCache.values()) {
    void pool.close().catch(() => undefined);
  }
  poolCache.clear();
}

function resolvePoolCacheKey(env: Record<string, string | undefined>): string {
  return (
    env.DATABASE_URL?.trim() ??
    `pg://${env.PGHOST ?? ''}:${env.PGPORT ?? '5432'}/${env.PGDATABASE ?? ''}?user=${env.PGUSER ?? ''}`
  );
}