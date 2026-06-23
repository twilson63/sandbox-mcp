import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { parseCheckpointEntry, sortCheckpointsNewestFirst, type SandboxCheckpointStore } from './checkpointStore.js';
import type { SandboxCheckpointEntry } from './types.js';

const DEFAULT_CHECKPOINTS_FILENAME = 'sandbox-checkpoints.json';

type PersistedCheckpoints = {
  version: 1;
  checkpoints: SandboxCheckpointEntry[];
};

export type FileSandboxCheckpointStoreOptions = {
  filePath?: string;
  env?: Record<string, string | undefined>;
};

/** JSON-file checkpoint store. Corrupt or unknown files are ignored safely. */
export class FileSandboxCheckpointStore implements SandboxCheckpointStore {
  private readonly entries = new Map<string, SandboxCheckpointEntry>();
  private readonly filePath: string | null;

  constructor(options: FileSandboxCheckpointStoreOptions = {}) {
    const env = options.env ?? process.env;
    this.filePath = resolveCheckpointFilePath(options.filePath, env);
    this.loadFromDisk();
  }

  async create(entry: SandboxCheckpointEntry): Promise<void> {
    this.entries.set(entryKey(entry.tenantId, entry.id), { ...entry });
    this.persist();
  }

  async update(tenantId: string, id: string, patch: Partial<SandboxCheckpointEntry>): Promise<void> {
    const key = entryKey(tenantId, id);
    const existing = this.entries.get(key);
    if (!existing) return;
    this.entries.set(key, { ...existing, ...patch, tenantId, id });
    this.persist();
  }

  async get(tenantId: string, id: string): Promise<SandboxCheckpointEntry | null> {
    const entry = this.entries.get(entryKey(tenantId, id));
    return entry ? { ...entry } : null;
  }

  async list(tenantId: string, filter: { sandboxName?: string } = {}): Promise<SandboxCheckpointEntry[]> {
    const sandboxName = filter.sandboxName?.trim();
    const entries = [...this.entries.values()]
      .filter((entry) => entry.tenantId === tenantId)
      .filter((entry) => !sandboxName || entry.sourceSandboxName === sandboxName)
      .map((entry) => ({ ...entry }));
    return sortCheckpointsNewestFirst(entries);
  }

  async delete(tenantId: string, id: string): Promise<void> {
    this.entries.delete(entryKey(tenantId, id));
    this.persist();
  }

  async countTenantCheckpoints(tenantId: string): Promise<number> {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.tenantId === tenantId && entry.state !== 'deleted') count += 1;
    }
    return count;
  }

  private loadFromDisk(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedCheckpoints>;
      if (parsed.version !== 1 || !Array.isArray(parsed.checkpoints)) return;
      for (const value of parsed.checkpoints) {
        const entry = parseCheckpointEntry(value);
        if (entry) this.entries.set(entryKey(entry.tenantId, entry.id), entry);
      }
    } catch {
      return;
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const checkpoints = sortCheckpointsNewestFirst([...this.entries.values()]);
    if (checkpoints.length === 0) {
      if (existsSync(this.filePath)) rmSync(this.filePath, { force: true });
      return;
    }
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify({ version: 1, checkpoints }, null, 2));
  }
}

function entryKey(tenantId: string, id: string): string {
  return `${tenantId}:${id}`;
}

function resolveCheckpointFilePath(explicitFile: string | undefined, env: Record<string, string | undefined>): string | null {
  if (explicitFile?.trim()) return resolve(explicitFile);
  const explicitEnvFile = env.SANDBOX_CHECKPOINTS_FILE?.trim();
  if (explicitEnvFile) return resolve(explicitEnvFile);
  const stateDir = env.SANDBOX_STATE_DIR?.trim();
  return stateDir ? resolve(stateDir, DEFAULT_CHECKPOINTS_FILENAME) : null;
}
