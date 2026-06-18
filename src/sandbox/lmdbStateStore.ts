import { rmSync } from 'node:fs';

import type { Database } from 'lmdb';

import { openLmdbEnv, resolveLmdbPath, type LmdbEnvOptions } from './lmdbEnv.js';
import type { SandboxStateEntry, SandboxStateStore } from './stateStore.js';

const KEY_PREFIX = 'sb:';
const DB_NAME = 'sandbox-state';

export type LmdbSandboxStateStoreOptions = LmdbEnvOptions & {
  db?: Database;
  /**
   * When true, the LMDB directory is removed on construction for a clean slate
   * (used by tests). Production leaves the existing env on disk.
   */
  dropOnOpen?: boolean;
};

/**
 * LMDB-backed `SandboxStateStore` adapter (single-node, correct + fast).
 *
 * Keys: `sb:<tenantId>:<sandboxName> -> sandboxId`.
 * `countTenantSandboxes` = range scan on `sb:<tenantId>:`.
 * `listAll` = range scan on `sb:`.
 *
 * LMDB gives ACID writes, prefix scans, and no full-file rewrite. It is still
 * single-node (embedded, memory-mapped, one disk). Postgres is the networked
 * store for horizontal scale; the port makes that a config swap + migration.
 */
export class LmdbSandboxStateStore implements SandboxStateStore {
  private readonly db: Database;

  constructor(options: LmdbSandboxStateStoreOptions = {}) {
    if (options.dropOnOpen) {
      const env = options.env ?? process.env;
      const path = resolveLmdbPath(options.path, env);
      rmSync(path, { recursive: true, force: true });
    }
    const envDb = options.db;
    if (envDb) {
      this.db = envDb;
    } else {
      const env = openLmdbEnv(options);
      this.db = env.openDB({ name: DB_NAME, encoding: 'string' });
    }
  }

  async getSandboxId(tenantId: string, sandboxName: string): Promise<string | null> {
    const value = this.db.get(stateKey(tenantId, sandboxName));
    return typeof value === 'string' ? value : null;
  }

  async setSandboxId(tenantId: string, sandboxName: string, sandboxId: string): Promise<void> {
    this.db.putSync(stateKey(tenantId, sandboxName), sandboxId);
  }

  async clear(tenantId: string, sandboxName: string): Promise<void> {
    const key = stateKey(tenantId, sandboxName);
    if (this.db.get(key) !== undefined) {
      this.db.removeSync(key);
    }
  }

  async countTenantSandboxes(tenantId: string): Promise<number> {
    const prefix = `${KEY_PREFIX}${tenantId}:`;
    let count = 0;
    for (const entry of this.db.getRange({ start: prefix })) {
      if (!keyStartsWith(entry.key, prefix)) break;
      count += 1;
    }
    return count;
  }

  async listAll(): Promise<SandboxStateEntry[]> {
    const entries: SandboxStateEntry[] = [];
    for (const entry of this.db.getRange({ start: KEY_PREFIX })) {
      if (!keyStartsWith(entry.key, KEY_PREFIX)) break;
      const parsed = parseStateKey(entry.key);
      if (parsed && typeof entry.value === 'string') {
        entries.push({ tenantId: parsed.tenantId, sandboxName: parsed.sandboxName, sandboxId: entry.value });
      }
    }
    return entries;
  }
}

function stateKey(tenantId: string, sandboxName: string): string {
  return `${KEY_PREFIX}${tenantId}:${sandboxName}`;
}

function parseStateKey(key: unknown): { tenantId: string; sandboxName: string } | null {
  if (typeof key !== 'string' || !key.startsWith(KEY_PREFIX)) return null;
  const rest = key.slice(KEY_PREFIX.length);
  const separator = rest.indexOf(':');
  if (separator === -1) return null;
  return { tenantId: rest.slice(0, separator), sandboxName: rest.slice(separator + 1) };
}

function keyStartsWith(key: unknown, prefix: string): boolean {
  return typeof key === 'string' && key.startsWith(prefix);
}