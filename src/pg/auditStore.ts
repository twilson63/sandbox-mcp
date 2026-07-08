import type { PgPool } from './client.js';
import type { AuditEvent } from '../server/managementApi.js';
import type { AuditEventStore } from '../server/auditStore.js';

export type PgAuditEventStoreOptions = {
  pool: PgPool;
};

/**
 * Postgres-backed `AuditEventStore` (HS-2 follow-up). Persists control-plane
 * audit events to the `audit_events` table shipped in the HS-2 schema.
 *
 * The `AuditEvent` shape (requestId, actorType, action, targetType, targetId,
 * timestamp) maps onto `audit_events` columns; `targetType` and any future
 * extra fields ride in the `meta` JSONB column so the table stays forward-
 * compatible without a migration per field.
 *
 * `record` is fire-and-forget safe: insert failures are surfaced to the caller
 * (which swallows them) and never propagate to the audited request.
 */
export class PgAuditEventStore implements AuditEventStore {
  private readonly pool: PgPool;

  constructor(options: PgAuditEventStoreOptions) {
    this.pool = options.pool;
  }

  async record(event: AuditEvent): Promise<void> {
    await this.pool.query(
      `INSERT INTO audit_events (ts, request_id, actor_type, actor_id, action, target_id, outcome, meta)
       VALUES ($1, $2, $3, NULL, $4, $5, NULL, $6)`,
      [
        event.timestamp,
        event.requestId,
        event.actorType,
        event.action,
        event.targetId,
        JSON.stringify({ targetType: event.targetType, ...(event.meta ?? {}) }),
      ],
    );
  }

  async list(limit = 100): Promise<AuditEvent[]> {
    const result = await this.pool.query<DbRow>(
      `SELECT ts, request_id, actor_type, action, target_id, meta
       FROM audit_events ORDER BY ts DESC, id DESC LIMIT $1`,
      [limit],
    );
    return result.rows.map(mapRow);
  }
}

type DbRow = {
  ts: string | Date;
  request_id: string;
  actor_type: string;
  action: string;
  target_id: string;
  meta: { targetType?: 'account' | 'api_key' } | null;
};

function mapRow(row: DbRow): AuditEvent {
  const ts = row.ts instanceof Date ? row.ts.toISOString() : String(row.ts);
  return {
    requestId: row.request_id,
    actorType: row.actor_type as AuditEvent['actorType'],
    action: row.action,
    targetType: (row.meta?.targetType ?? 'account') as AuditEvent['targetType'],
    targetId: row.target_id,
    timestamp: ts,
  };
}