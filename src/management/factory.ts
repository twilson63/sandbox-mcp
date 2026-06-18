import { FileManagedIdentityStore } from './fileStore.js';
import { LmdbManagedIdentityStore } from './lmdbStore.js';
import { PgManagedIdentityStore } from './pgStore.js';
import { getSharedPgPool } from '../pg/poolCache.js';
import type { ManagedIdentityStore } from './storage.js';

/**
 * Select the managed-identity store backend from `STATE_BACKEND`:
 *   - `postgres` -> `PgManagedIdentityStore` (networked, multi-replica)
 *   - `lmdb`     -> `LmdbManagedIdentityStore` (single-node, prefix-indexed)
 *   - default    -> `FileManagedIdentityStore` (JSON file)
 *
 * The Postgres store shares one `pg.Pool` with the sandbox-state store and
 * lock provider via `getSharedPgPool`, and self-migrates on first use.
 */
export function createManagedIdentityStore(env: Record<string, string | undefined> = process.env): ManagedIdentityStore {
  if (env.STATE_BACKEND?.trim() === 'postgres') {
    return new PgManagedIdentityStore({ pool: getSharedPgPool(env) });
  }
  if (env.STATE_BACKEND?.trim() === 'lmdb') {
    return new LmdbManagedIdentityStore({ env });
  }
  return new FileManagedIdentityStore({ env });
}