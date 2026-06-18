/**
 * Port: durable sandbox-id state.
 *
 * Each authenticated client identity (tenant) manages one or more named
 * sandboxes. This port owns the durable mapping `(tenantId, sandboxName) ->
 * sandboxId`. Implementations must be safe to share across the process; a
 * future networked implementation (Postgres) makes multiple replicas possible.
 *
 * Invariants:
 *  - A `(tenantId, sandboxName)` pair maps to at most one sandboxId at a time.
 *  - `countTenantSandboxes` counts distinct sandboxNames for a tenant; quota
 *    enforcement relies on this being a store query, never an in-memory cache,
 *    so counts stay correct across replicas.
 *  - Non-persistent sandboxes NEVER reach this store (the provider keeps them
 *    per-process); see `DaytonaSandboxProvider` ephemeral handling.
 */
export type SandboxStateEntry = {
  tenantId: string;
  sandboxName: string;
  sandboxId: string;
};

export interface SandboxStateStore {
  getSandboxId(tenantId: string, sandboxName: string): Promise<string | null>;
  setSandboxId(tenantId: string, sandboxName: string, sandboxId: string): Promise<void>;
  clear(tenantId: string, sandboxName: string): Promise<void>;
  countTenantSandboxes(tenantId: string): Promise<number>;
  listAll(): Promise<SandboxStateEntry[]>;
}