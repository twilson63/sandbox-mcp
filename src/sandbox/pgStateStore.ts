import type { PgPool } from '../pg/client.js';
import { runMigrations } from '../pg/migrations.js';
import type { SandboxStateEntry, SandboxStateStore } from './stateStore.js';

export type PgSandboxStateStoreOptions = {
  pool: PgPool;
  autoMigrate?: boolean;
};

/**
 * Postgres-backed `SandboxStateStore` (HS-2.3). The networked store that lets
 * multiple replicas share durable `(tenant, sandbox) -> sandboxId` mappings.
 *
 * - `countTenantSandboxes` is a `SELECT count(*)` query (never an in-memory
 *   cache), so quota counts stay correct across replicas.
 * - The `(tenant_id, sandbox_name)` primary key makes `setSandboxId` an
 *   idempotent upsert: a concurrent create/reuse for the same pair converges
 *   to one row, which the `PgLockProvider` closes at the lifecycle level.
 *
 * Driver-agnostic: depends only on the `PgPool` port, so the shared conformance
 * suite runs against in-process pglite with no external infrastructure.
 */
export class PgSandboxStateStore implements SandboxStateStore {
  private readonly pool: PgPool;
  private readyPromise: Promise<void> | null = null;
  private readonly autoMigrate: boolean;

  constructor(options: PgSandboxStateStoreOptions) {
    this.pool = options.pool;
    this.autoMigrate = options.autoMigrate !== false;
  }

  ready(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = runMigrations(this.pool).then(() => undefined);
    }
    return this.readyPromise;
  }

  private async ensureReady(): Promise<void> {
    if (this.autoMigrate) await this.ready();
  }

  async getSandboxId(tenantId: string, sandboxName: string): Promise<string | null> {
    await this.ensureReady();
    const result = await this.pool.query<{ sandbox_id: string }>(
      `SELECT sandbox_id FROM sandbox_state WHERE tenant_id = $1 AND sandbox_name = $2`,
      [tenantId, sandboxName],
    );
    return result.rows[0]?.sandbox_id ?? null;
  }

  async setSandboxId(tenantId: string, sandboxName: string, sandboxId: string): Promise<void> {
    await this.ensureReady();
    await this.pool.query(
      `INSERT INTO sandbox_state (tenant_id, sandbox_name, sandbox_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, sandbox_name) DO UPDATE SET sandbox_id = EXCLUDED.sandbox_id`,
      [tenantId, sandboxName, sandboxId],
    );
  }

  async clear(tenantId: string, sandboxName: string): Promise<void> {
    await this.ensureReady();
    await this.pool.query(
      `DELETE FROM sandbox_state WHERE tenant_id = $1 AND sandbox_name = $2`,
      [tenantId, sandboxName],
    );
  }

  async countTenantSandboxes(tenantId: string): Promise<number> {
    await this.ensureReady();
    const result = await this.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sandbox_state WHERE tenant_id = $1`,
      [tenantId],
    );
    return result.rows[0]?.n ?? 0;
  }

  async listAll(): Promise<SandboxStateEntry[]> {
    await this.ensureReady();
    const result = await this.pool.query<{ tenant_id: string; sandbox_name: string; sandbox_id: string }>(
      `SELECT tenant_id, sandbox_name, sandbox_id FROM sandbox_state ORDER BY tenant_id, sandbox_name`,
    );
    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      sandboxName: row.sandbox_name,
      sandboxId: row.sandbox_id,
    }));
  }
}