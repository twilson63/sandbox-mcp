/**
 * Ports for Postgres access.
 *
 * The HS-2 adapters (`PgManagedIdentityStore`, `PgSandboxStateStore`,
 * `PgLockProvider`) depend ONLY on these interfaces, never on a concrete
 * driver. Production wires `pg.Pool` via `createPgPoolFromEnv`; tests wire an
 * in-process pglite pool. This keeps the port abstraction honest and lets the
 * shared conformance suite run without external infrastructure.
 *
 * Why a separate `PgConnection` with `release()`: the `PgLockProvider` must
 * pin a single connection for the duration of a transaction so that
 * `pg_advisory_xact_lock` is held until `COMMIT`. A pooled `query()` would
 * hand each statement to an arbitrary connection and the lock would release
 * immediately.
 */
export interface PgQueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount?: number;
}

export interface PgClient {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<PgQueryResult<T>>;
}

export interface PgConnection extends PgClient {
  release(): void;
}

export interface PgPool extends PgClient {
  /** Acquire a pinned connection for multi-statement transactions. */
  connect(): Promise<PgConnection>;
  /** Drain the pool; used on shutdown. */
  close(): Promise<void>;
}