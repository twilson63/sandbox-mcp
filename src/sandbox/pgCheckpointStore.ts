import type { PgPool } from '../pg/client.js';
import { runMigrations } from '../pg/migrations.js';
import { sortCheckpointsNewestFirst, type SandboxCheckpointStore } from './checkpointStore.js';
import type { SandboxCheckpointEntry } from './types.js';

export type PgSandboxCheckpointStoreOptions = {
  pool: PgPool;
  autoMigrate?: boolean;
};

/** Postgres-backed checkpoint store, tenant-scoped by every query. */
export class PgSandboxCheckpointStore implements SandboxCheckpointStore {
  private readonly pool: PgPool;
  private readonly autoMigrate: boolean;
  private readyPromise: Promise<void> | null = null;

  constructor(options: PgSandboxCheckpointStoreOptions) {
    this.pool = options.pool;
    this.autoMigrate = options.autoMigrate !== false;
  }

  ready(): Promise<void> {
    if (!this.readyPromise) this.readyPromise = runMigrations(this.pool).then(() => undefined);
    return this.readyPromise;
  }

  private async ensureReady(): Promise<void> {
    if (this.autoMigrate) await this.ready();
  }

  async create(entry: SandboxCheckpointEntry): Promise<void> {
    await this.ensureReady();
    await this.pool.query(
      `INSERT INTO sandbox_checkpoints (
        tenant_id, checkpoint_id, logical_name, description, source_sandbox_name,
        source_sandbox_id, daytona_snapshot_name, state, error, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [entry.tenantId, entry.id, entry.name, entry.description ?? null, entry.sourceSandboxName, entry.sourceSandboxId, entry.daytonaSnapshotName, entry.state, entry.error ?? null, entry.createdAt, entry.updatedAt],
    );
  }

  async update(tenantId: string, id: string, patch: Partial<SandboxCheckpointEntry>): Promise<void> {
    await this.ensureReady();
    const existing = await this.get(tenantId, id);
    if (!existing) return;
    const next = { ...existing, ...patch, tenantId, id };
    await this.pool.query(
      `UPDATE sandbox_checkpoints
       SET logical_name = $3, description = $4, source_sandbox_name = $5,
           source_sandbox_id = $6, daytona_snapshot_name = $7, state = $8,
           error = $9, created_at = $10, updated_at = $11
       WHERE tenant_id = $1 AND checkpoint_id = $2`,
      [tenantId, id, next.name, next.description ?? null, next.sourceSandboxName, next.sourceSandboxId, next.daytonaSnapshotName, next.state, next.error ?? null, next.createdAt, next.updatedAt],
    );
  }

  async get(tenantId: string, id: string): Promise<SandboxCheckpointEntry | null> {
    await this.ensureReady();
    const result = await this.pool.query<Row>(
      `SELECT * FROM sandbox_checkpoints WHERE tenant_id = $1 AND checkpoint_id = $2`,
      [tenantId, id],
    );
    return result.rows[0] ? rowToEntry(result.rows[0]) : null;
  }

  async list(tenantId: string, filter: { sandboxName?: string } = {}): Promise<SandboxCheckpointEntry[]> {
    await this.ensureReady();
    const sandboxName = filter.sandboxName?.trim();
    const result = sandboxName
      ? await this.pool.query<Row>(`SELECT * FROM sandbox_checkpoints WHERE tenant_id = $1 AND source_sandbox_name = $2`, [tenantId, sandboxName])
      : await this.pool.query<Row>(`SELECT * FROM sandbox_checkpoints WHERE tenant_id = $1`, [tenantId]);
    return sortCheckpointsNewestFirst(result.rows.map(rowToEntry));
  }

  async delete(tenantId: string, id: string): Promise<void> {
    await this.ensureReady();
    await this.pool.query(`DELETE FROM sandbox_checkpoints WHERE tenant_id = $1 AND checkpoint_id = $2`, [tenantId, id]);
  }

  async countTenantCheckpoints(tenantId: string): Promise<number> {
    await this.ensureReady();
    const result = await this.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sandbox_checkpoints WHERE tenant_id = $1 AND state <> 'deleted'`,
      [tenantId],
    );
    return result.rows[0]?.n ?? 0;
  }
}

type Row = {
  tenant_id: string;
  checkpoint_id: string;
  logical_name: string;
  description: string | null;
  source_sandbox_name: string;
  source_sandbox_id: string;
  daytona_snapshot_name: string;
  state: SandboxCheckpointEntry['state'];
  error: string | null;
  created_at: string;
  updated_at: string;
};

function rowToEntry(row: Row): SandboxCheckpointEntry {
  return {
    tenantId: row.tenant_id,
    id: row.checkpoint_id,
    name: row.logical_name,
    ...(row.description !== null ? { description: row.description } : {}),
    sourceSandboxName: row.source_sandbox_name,
    sourceSandboxId: row.source_sandbox_id,
    daytonaSnapshotName: row.daytona_snapshot_name,
    state: row.state,
    ...(row.error !== null ? { error: row.error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
