import type { SandboxCheckpoint, SandboxCheckpointEntry, SandboxCheckpointState } from './types.js';

export interface SandboxCheckpointStore {
  create(entry: SandboxCheckpointEntry): Promise<void>;
  update(tenantId: string, id: string, patch: Partial<SandboxCheckpointEntry>): Promise<void>;
  get(tenantId: string, id: string): Promise<SandboxCheckpointEntry | null>;
  list(tenantId: string, filter?: { sandboxName?: string }): Promise<SandboxCheckpointEntry[]>;
  delete(tenantId: string, id: string): Promise<void>;
  countTenantCheckpoints(tenantId: string): Promise<number>;
}

export function toPublicCheckpoint(entry: SandboxCheckpointEntry): SandboxCheckpoint {
  const checkpoint: SandboxCheckpoint = {
    id: entry.id,
    name: entry.name,
    sourceSandboxName: entry.sourceSandboxName,
    sourceSandboxId: entry.sourceSandboxId,
    state: entry.state,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
  if (entry.description !== undefined) checkpoint.description = entry.description;
  if (entry.error !== undefined) checkpoint.error = entry.error;
  return checkpoint;
}

const VALID_STATES = new Set<SandboxCheckpointState>(['creating', 'ready', 'error', 'deleted']);

export function parseCheckpointEntry(value: unknown): SandboxCheckpointEntry | null {
  if (!value || typeof value !== 'object') return null;
  const entry = value as Partial<SandboxCheckpointEntry>;
  if (!isNonEmptyString(entry.tenantId)) return null;
  if (!isNonEmptyString(entry.id)) return null;
  if (!isNonEmptyString(entry.name)) return null;
  if (!isNonEmptyString(entry.sourceSandboxName)) return null;
  if (!isNonEmptyString(entry.sourceSandboxId)) return null;
  if (!isNonEmptyString(entry.daytonaSnapshotName)) return null;
  if (!isNonEmptyString(entry.createdAt)) return null;
  if (!isNonEmptyString(entry.updatedAt)) return null;
  if (!entry.state || !VALID_STATES.has(entry.state)) return null;

  return {
    tenantId: entry.tenantId,
    id: entry.id,
    name: entry.name,
    ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
    sourceSandboxName: entry.sourceSandboxName,
    sourceSandboxId: entry.sourceSandboxId,
    daytonaSnapshotName: entry.daytonaSnapshotName,
    state: entry.state,
    ...(typeof entry.error === 'string' ? { error: entry.error } : {}),
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

export function sortCheckpointsNewestFirst<T extends { createdAt: string; id: string }>(entries: T[]): T[] {
  return [...entries].sort((a, b) => {
    const byTime = b.createdAt.localeCompare(a.createdAt);
    return byTime !== 0 ? byTime : b.id.localeCompare(a.id);
  });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
