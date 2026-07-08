import type { PgPool } from './client.js';

/**
 * Idempotent schema migrations for the Postgres backend (HS-2).
 *
 * Each migration is `idempotent DDL` (every statement uses `IF NOT EXISTS` or
 * `OR REPLACE`) and is recorded in `schema_migrations`. Re-running is a no-op,
 * so multiple replicas booting against the same DB all converge safely.
 *
 * Tables:
 *   - accounts            operator-managed tenant accounts
 *   - api_keys            managed API keys (index on key_prefix for auth)
 *   - sandbox_state       durable (tenant, sandbox) -> sandboxId mapping
 *   - audit_events        append-only control-plane audit log
 *
 * Timestamps are stored as TEXT (ISO-8601) to round-trip exactly with the zod
 * `datetime()` schemas used by the File/LMDB stores. Capability/scope blobs
 * are JSONB so they can be indexed/queried later if needed.
 */
export type Migration = {
  id: string;
  appliedSql: string;
};

export const MIGRATIONS: Migration[] = [
  {
    id: '2026-06-18-hs2-initial',
    appliedSql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS accounts (
        account_id    TEXT PRIMARY KEY,
        slug          TEXT UNIQUE NOT NULL,
        display_name  TEXT NOT NULL,
        status        TEXT NOT NULL,
        capabilities  JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_keys (
        key_id              TEXT PRIMARY KEY,
        account_id          TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
        name                TEXT NOT NULL,
        key_prefix          TEXT NOT NULL,
        secret_hash         TEXT NOT NULL,
        status              TEXT NOT NULL,
        scopes              JSONB NOT NULL DEFAULT '["read","write","exec"]'::jsonb,
        capability_overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at          TEXT NOT NULL,
        updated_at          TEXT NOT NULL,
        last_used_at        TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_api_keys_prefix  ON api_keys(key_prefix);
      CREATE INDEX IF NOT EXISTS idx_api_keys_account ON api_keys(account_id);

      CREATE TABLE IF NOT EXISTS sandbox_state (
        tenant_id     TEXT NOT NULL,
        sandbox_name  TEXT NOT NULL,
        sandbox_id    TEXT NOT NULL,
        PRIMARY KEY (tenant_id, sandbox_name)
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        id          BIGSERIAL PRIMARY KEY,
        ts          TIMESTAMPTZ NOT NULL DEFAULT now(),
        request_id  TEXT,
        actor_type  TEXT,
        actor_id    TEXT,
        action      TEXT NOT NULL,
        target_id   TEXT,
        outcome     TEXT,
        meta        JSONB NOT NULL DEFAULT '{}'::jsonb
      );
      CREATE INDEX IF NOT EXISTS idx_audit_events_ts ON audit_events(ts DESC);
    `,
  },
  {
    id: '2026-06-21-jwt-keys',
    appliedSql: `
      CREATE TABLE IF NOT EXISTS jwt_keys (
        key_id              TEXT PRIMARY KEY,
        account_id          TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
        name                TEXT NOT NULL DEFAULT 'default',
        public_key          JSONB NOT NULL,
        status              TEXT NOT NULL DEFAULT 'active',
        scopes              JSONB NOT NULL DEFAULT '["read","write","exec"]'::jsonb,
        capability_overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at          TEXT NOT NULL,
        updated_at          TEXT NOT NULL,
        last_used_at        TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_jwt_keys_account ON jwt_keys(account_id);
    `,
  },
  {
    id: '2026-06-23-sandbox-checkpoints',
    appliedSql: `
      CREATE TABLE IF NOT EXISTS sandbox_checkpoints (
        tenant_id TEXT NOT NULL,
        checkpoint_id TEXT NOT NULL,
        logical_name TEXT NOT NULL,
        description TEXT,
        source_sandbox_name TEXT NOT NULL,
        source_sandbox_id TEXT NOT NULL,
        daytona_snapshot_name TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, checkpoint_id)
      );
      CREATE INDEX IF NOT EXISTS idx_sandbox_checkpoints_tenant_sandbox
        ON sandbox_checkpoints (tenant_id, source_sandbox_name);
    `,
  },
  {
    id: '2026-07-08-invite-codes',
    appliedSql: `
      CREATE TABLE IF NOT EXISTS invite_codes (
        invite_id        TEXT PRIMARY KEY,
        code_prefix      TEXT NOT NULL,
        code_hash        TEXT NOT NULL,
        note             TEXT NOT NULL DEFAULT '',
        status           TEXT NOT NULL,
        max_redemptions  INTEGER NOT NULL DEFAULT 1,
        redemptions      INTEGER NOT NULL DEFAULT 0,
        expires_at       TEXT,
        capabilities     JSONB,
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL,
        last_redeemed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_invite_codes_prefix ON invite_codes(code_prefix);

      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS signup JSONB;
    `,
  },

];

const MIGRATION_LOCK_KEY = 'sandbox-mcp:migrations';

/**
 * Apply all pending migrations in order, each in its own transaction. Safe to
 * call from every replica on boot: the whole run is guarded by a session-level
 * Postgres advisory lock so that N replicas booting concurrently against the
 * same DB do not race on `schema_migrations` (which would make one fail with a
 * PK unique violation). The first replica migrates; siblings block on the
 * lock, then see the rows already applied and no-op. Returns the ids applied
 * by this call.
 */
export async function runMigrations(pool: PgPool): Promise<string[]> {
  const conn = await pool.connect();
  try {
    // Session-level lock (not xact): held across the multiple transactions
    // below, released explicitly in `finally`. pglite is single-connection so
    // this is a no-op serialization there; the value is on real multi-replica PG.
    await conn.query(`SELECT pg_advisory_lock(hashtext($1))`, [MIGRATION_LOCK_KEY]);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const applied = await conn.query<{ id: string }>(`SELECT id FROM schema_migrations`);
    const done = new Set(applied.rows.map((row) => row.id));

    const newlyApplied: string[] = [];
    for (const migration of MIGRATIONS) {
      if (done.has(migration.id)) continue;
      try {
        await conn.query('BEGIN');
        // Drivers differ on multi-statement queries: `pg` allows them on the
        // simple protocol, but pglite (and parameterized `pg` queries) reject
        // "multiple commands into a prepared statement". Splitting on `;` and
        // executing each statement individually works uniformly. Our DDL has no
        // `;` inside string literals or comments, so a plain split is safe.
        for (const stmt of splitStatements(migration.appliedSql)) {
          await conn.query(stmt);
        }
        await conn.query(`INSERT INTO schema_migrations (id) VALUES ($1)`, [migration.id]);
        await conn.query('COMMIT');
        newlyApplied.push(migration.id);
      } catch (error) {
        await conn.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    }
    return newlyApplied;
  } finally {
    await conn.query(`SELECT pg_advisory_unlock(hashtext($1))`, [MIGRATION_LOCK_KEY]).catch(() => undefined);
    conn.release();
  }
}

function splitStatements(sql: string): string[] {
  return sql
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}