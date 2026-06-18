import { resolve } from 'node:path';
import { open, type RootDatabase } from 'lmdb';

const DEFAULT_LMDB_DIRNAME = 'sandbox-state.lmdb';

const envCache = new Map<string, RootDatabase>();

export type LmdbEnvOptions = {
  path?: string;
  env?: Record<string, string | undefined>;
  maxDbs?: number;
};

/**
 * Open one shared LMDB environment for the process, cached per resolved path.
 *
 * Multiple adapters (sandbox state, managed identity) on the same path share
 * one env and isolate their keyspaces via named databases. LMDB allows at most
 * one env per path per process, so caching is also correctness, not just reuse.
 *
 * Path resolution mirrors `SANDBOX_STATE_DIR`:
 *   - explicit `options.path`
 *   - `LMDB_PATH` env
 *   - `${SANDBOX_STATE_DIR}/sandbox-state.lmdb`
 *
 * LMDB is an embedded, memory-mapped, single-host store. It must NEVER live on
 * a network filesystem. This keeps us single-node; the port abstraction (not
 * the store) is what makes us scalable-ready. Postgres is the networked store
 * multiple replicas share.
 */
export function openLmdbEnv(options: LmdbEnvOptions = {}): RootDatabase {
  const env = options.env ?? process.env;
  const path = resolveLmdbPath(options.path, env);
  const cached = envCache.get(path);
  if (cached) return cached;

  const opened = open({ path, maxDbs: options.maxDbs ?? 8 }) as RootDatabase;
  envCache.set(path, opened);
  return opened;
}

export function resolveLmdbPath(explicitPath: string | undefined, env: Record<string, string | undefined>): string {
  if (explicitPath?.trim()) return resolve(explicitPath);
  const lmdbPath = env.LMDB_PATH?.trim();
  if (lmdbPath) return resolve(lmdbPath);
  const stateDir = env.SANDBOX_STATE_DIR?.trim();
  if (stateDir) return resolve(stateDir, DEFAULT_LMDB_DIRNAME);
  return resolve(process.cwd(), DEFAULT_LMDB_DIRNAME);
}