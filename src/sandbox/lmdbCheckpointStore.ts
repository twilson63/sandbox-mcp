import { rmSync } from 'node:fs';

import type { Database } from 'lmdb';

import { parseCheckpointEntry, sortCheckpointsNewestFirst, type SandboxCheckpointStore } from './checkpointStore.js';
import { openLmdbEnv, resolveLmdbPath, type LmdbEnvOptions } from './lmdbEnv.js';
import type { SandboxCheckpointEntry } from './types.js';

const KEY_PREFIX = 'ckpt:';
const DB_NAME = 'sandbox-checkpoints';

export type LmdbSandboxCheckpointStoreOptions = LmdbEnvOptions & {
  db?: Database;
  dropOnOpen?: boolean;
};

/** LMDB checkpoint store. Keys: ckpt:<tenantId>:<checkpointId>. */
export class LmdbSandboxCheckpointStore implements SandboxCheckpointStore {
  private readonly db: Database;

  constructor(options: LmdbSandboxCheckpointStoreOptions = {}) {
    if (options.dropOnOpen) {
      const env = options.env ?? process.env;
      const path = resolveLmdbPath(options.path, env);
      rmSync(path, { recursive: true, force: true });
    }
    if (options.db) {
      this.db = options.db;
    } else {
      const env = openLmdbEnv(options);
      this.db = env.openDB({ name: DB_NAME, encoding: 'json' });
    }
  }

  async create(entry: SandboxCheckpointEntry): Promise<void> {
    this.db.putSync(entryKey(entry.tenantId, entry.id), entry);
  }

  async update(tenantId: string, id: string, patch: Partial<SandboxCheckpointEntry>): Promise<void> {
    const key = entryKey(tenantId, id);
    const existing = parseCheckpointEntry(this.db.get(key));
    if (!existing) return;
    this.db.putSync(key, { ...existing, ...patch, tenantId, id });
  }

  async get(tenantId: string, id: string): Promise<SandboxCheckpointEntry | null> {
    const entry = parseCheckpointEntry(this.db.get(entryKey(tenantId, id)));
    return entry ? { ...entry } : null;
  }

  async list(tenantId: string, filter: { sandboxName?: string } = {}): Promise<SandboxCheckpointEntry[]> {
    const prefix = `${KEY_PREFIX}${tenantId}:`;
    const sandboxName = filter.sandboxName?.trim();
    const entries: SandboxCheckpointEntry[] = [];
    for (const rangeEntry of this.db.getRange({ start: prefix })) {
      if (!keyStartsWith(rangeEntry.key, prefix)) break;
      const entry = parseCheckpointEntry(rangeEntry.value);
      if (entry && (!sandboxName || entry.sourceSandboxName === sandboxName)) entries.push({ ...entry });
    }
    return sortCheckpointsNewestFirst(entries);
  }

  async delete(tenantId: string, id: string): Promise<void> {
    const key = entryKey(tenantId, id);
    if (this.db.get(key) !== undefined) this.db.removeSync(key);
  }

  async countTenantCheckpoints(tenantId: string): Promise<number> {
    const entries = await this.list(tenantId);
    return entries.filter((entry) => entry.state !== 'deleted').length;
  }
}

function entryKey(tenantId: string, id: string): string {
  return `${KEY_PREFIX}${tenantId}:${id}`;
}

function keyStartsWith(key: unknown, prefix: string): boolean {
  return typeof key === 'string' && key.startsWith(prefix);
}
