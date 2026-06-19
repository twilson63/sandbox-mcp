import type { AuditEvent } from './managementApi.js';

/**
 * Port: durable audit-event persistence.
 *
 * The control plane already emits structured audit events (create/disable/
 * enable/rotate/delete) via `onAuditEvent`; they are logged regardless of
 * backend. This port optionally *persists* them so operators can query a
 * tamper-evident history. The default is no persistence (events stay log-only);
 * the Postgres backend wires `PgAuditEventStore`.
 *
 * `record` must be safe to call fire-and-forget: it must not throw synchronously
 * and a persistence failure must never break the audited request. Callers wrap
 * it in a swallowed `catch`.
 */
export interface AuditEventStore {
  record(event: AuditEvent): Promise<void>;
  list(limit?: number): Promise<AuditEvent[]>;
}