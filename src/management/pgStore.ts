import { randomUUID } from 'node:crypto';

import type { PgPool } from '../pg/client.js';
import { runMigrations } from '../pg/migrations.js';
import type { ManagedIdentityStore } from './storage.js';
import { apiKeyPrefix, generateApiKeySecret, generateInviteCode, hashApiKeySecret, verifyApiKeySecret } from './secrets.js';
import {
  createManagedAccountRecord,
  managedAccountSchema,
  managedApiKeySchema,
  type CreateManagedAccountInput,
  type CreateManagedApiKeyInput,
  type CreatedManagedApiKey,
  type ManagedAccount,
  type ManagedApiKeyRecord,
  type UpdateManagedAccountInput,
  type UpdateManagedApiKeyInput,
  type CreateManagedJwtKeyInput,
  type CreatedManagedJwtKey,
  type JwtKeyRecord,
  type UpdateManagedJwtKeyInput,
  createManagedJwtKeyRecord,
  jwtKeySchema,
  createInviteCodeRecord,
  inviteCodeSchema,
  type CreateInviteCodeInput,
  type CreatedInviteCode,
  type InviteCodeRecord,
  type RedeemInviteResult,
  type UpdateInviteCodeInput,
} from './types.js';

export type PgManagedIdentityStoreOptions = {
  pool: PgPool;
  /** Run migrations on construction (default true). Tests pre-run them. */
  autoMigrate?: boolean;
};

/**
 * Postgres-backed `ManagedIdentityStore` (HS-2.2). The networked store that
 * multiple replicas share → horizontal scale.
 *
 * - `getKeyByPrefix` uses the `idx_api_keys_prefix` index via a `LIKE` range
 *   with an escaped prefix, so auth no longer scans every key.
 * - `getKeyBySecret` derives the prefix, narrows to candidates, and verifies
 *   each with a timing-safe scrypt compare (same path as File/LMDB).
 * - Multi-step mutations run in one transaction on a pinned connection.
 * - `deleteAccount` cascades keys via the FK `ON DELETE CASCADE`; the count is
 *   read before the delete so the result stays accurate.
 *
 * Driver-agnostic: depends only on the `PgPool` port, so the shared conformance
 * suite runs against in-process pglite with no external infrastructure.
 */
export class PgManagedIdentityStore implements ManagedIdentityStore {
  private readonly pool: PgPool;
  private readyPromise: Promise<void> | null = null;
  private readonly autoMigrate: boolean;

  constructor(options: PgManagedIdentityStoreOptions) {
    this.pool = options.pool;
    this.autoMigrate = options.autoMigrate !== false;
  }

  /** Apply pending migrations. Safe to call from every replica on boot. */
  ready(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = runMigrations(this.pool).then(() => undefined);
    }
    return this.readyPromise;
  }

  /**
   * Memoized self-migration. Awaited before every public operation so the
   * store is usable without an explicit `ready()` call, while staying cheap
   * after the first call. Multiple replicas booting against the same DB all
   * converge: `schema_migrations` makes the migration idempotent.
   */
  private async ensureReady(): Promise<void> {
    if (this.autoMigrate) await this.ready();
  }

  async createAccount(input: CreateManagedAccountInput): Promise<ManagedAccount> {
    await this.ensureReady();
    const account = createManagedAccountRecord(input);
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      const dup = await conn.query<{ slug: string }>(`SELECT slug FROM accounts WHERE slug = $1`, [account.slug]);
      if (dup.rows.length > 0) {
        await conn.query('ROLLBACK');
        throw new Error(`Account slug already exists: ${account.slug}`);
      }
      await conn.query(
        `INSERT INTO accounts (account_id, slug, display_name, status, capabilities, signup, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [account.accountId, account.slug, account.displayName, account.status, account.capabilities, account.signup ?? null, account.createdAt, account.updatedAt],
      );
      await conn.query('COMMIT');
      return account;
    } catch (error) {
      await safeRollback(conn);
      throw error;
    } finally {
      conn.release();
    }
  }

  async getAccount(accountId: string): Promise<ManagedAccount | null> {
    await this.ensureReady();
    const result = await this.pool.query<AccountRow>(`SELECT * FROM accounts WHERE account_id = $1`, [accountId]);
    return result.rows[0] ? mapAccount(result.rows[0]) : null;
  }

  async getAccountBySlug(slug: string): Promise<ManagedAccount | null> {
    await this.ensureReady();
    const result = await this.pool.query<AccountRow>(`SELECT * FROM accounts WHERE slug = $1`, [slug]);
    return result.rows[0] ? mapAccount(result.rows[0]) : null;
  }

  async listAccounts(): Promise<ManagedAccount[]> {
    await this.ensureReady();
    const result = await this.pool.query<AccountRow>(`SELECT * FROM accounts ORDER BY slug`);
    return result.rows.map(mapAccount);
  }

  async updateAccount(accountId: string, patch: UpdateManagedAccountInput): Promise<ManagedAccount | null> {
    await this.ensureReady();
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      const current = await conn.query<AccountRow>(`SELECT * FROM accounts WHERE account_id = $1 FOR UPDATE`, [accountId]);
      if (current.rows.length === 0) {
        await conn.query('ROLLBACK');
        return null;
      }
      const currentRecord = mapAccount(current.rows[0]);
      const updated = managedAccountSchema.parse({
        ...currentRecord,
        ...patch,
        updatedAt: nextTimestamp(currentRecord.updatedAt),
      });
      await conn.query(
        `UPDATE accounts SET display_name = $2, status = $3, capabilities = $4, updated_at = $5 WHERE account_id = $1`,
        [accountId, updated.displayName, updated.status, updated.capabilities, updated.updatedAt],
      );
      await conn.query('COMMIT');
      return updated;
    } catch (error) {
      await safeRollback(conn);
      throw error;
    } finally {
      conn.release();
    }
  }

  async deleteAccount(accountId: string): Promise<{ deleted: boolean; cascadedKeys: number; cascadedJwtKeys?: number }> {
    await this.ensureReady();
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      const account = await conn.query<AccountRow>(`SELECT * FROM accounts WHERE account_id = $1 FOR UPDATE`, [accountId]);
      if (account.rows.length === 0) {
        await conn.query('ROLLBACK');
        return { deleted: false, cascadedKeys: 0 };
      }
      const countResult = await conn.query<{ n: number }>(`SELECT count(*)::int AS n FROM api_keys WHERE account_id = $1`, [accountId]);
      const jwtCountResult = await conn.query<{ n: number }>(`SELECT count(*)::int AS n FROM jwt_keys WHERE account_id = $1`, [accountId]);
      const cascadedKeys = countResult.rows[0]?.n ?? 0;
      const cascadedJwtKeys = jwtCountResult.rows[0]?.n ?? 0;
      // FK ON DELETE CASCADE removes API keys and JWT keys.
      await conn.query(`DELETE FROM accounts WHERE account_id = $1`, [accountId]);
      await conn.query('COMMIT');
      return cascadedJwtKeys > 0 ? { deleted: true, cascadedKeys, cascadedJwtKeys } : { deleted: true, cascadedKeys };
    } catch (error) {
      await safeRollback(conn);
      throw error;
    } finally {
      conn.release();
    }
  }

  async createKey(input: CreateManagedApiKeyInput): Promise<CreatedManagedApiKey> {
    await this.ensureReady();
    const plaintextSecret = input.secret ?? generateApiKeySecret();
    const now = new Date().toISOString();
    const record = managedApiKeySchema.parse({
      keyId: randomUUID(),
      accountId: input.accountId,
      name: input.name,
      keyPrefix: apiKeyPrefix(plaintextSecret),
      secretHash: hashApiKeySecret(plaintextSecret),
      status: input.status ?? 'active',
      scopes: input.scopes ?? ['read', 'write', 'exec'],
      capabilityOverrides: input.capabilityOverrides ?? {},
      createdAt: now,
      updatedAt: now,
      lastUsedAt: null,
    });

    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      const account = await conn.query<{ account_id: string }>(`SELECT account_id FROM accounts WHERE account_id = $1`, [input.accountId]);
      if (account.rows.length === 0) {
        await conn.query('ROLLBACK');
        throw new Error(`Unknown account: ${input.accountId}`);
      }
      await conn.query(
        `INSERT INTO api_keys
           (key_id, account_id, name, key_prefix, secret_hash, status, scopes, capability_overrides, created_at, updated_at, last_used_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL)`,
        [
          record.keyId,
          record.accountId,
          record.name,
          record.keyPrefix,
          record.secretHash,
          record.status,
          record.scopes,
          record.capabilityOverrides,
          record.createdAt,
          record.updatedAt,
        ],
      );
      await conn.query('COMMIT');
      return { record, plaintextSecret };
    } catch (error) {
      await safeRollback(conn);
      throw error;
    } finally {
      conn.release();
    }
  }

  async getKey(keyId: string): Promise<ManagedApiKeyRecord | null> {
    await this.ensureReady();
    const result = await this.pool.query<KeyRow>(`SELECT * FROM api_keys WHERE key_id = $1`, [keyId]);
    return result.rows[0] ? mapKey(result.rows[0]) : null;
  }

  async getKeyBySecret(secret: string): Promise<ManagedApiKeyRecord | null> {
    await this.ensureReady();
    const prefix = apiKeyPrefix(secret);
    for (const candidate of await this.getKeyByPrefix(prefix)) {
      if (await verifyApiKeySecret(secret, candidate.secretHash)) return candidate;
    }
    return null;
  }

  async getKeyByPrefix(prefix: string): Promise<ManagedApiKeyRecord[]> {
    await this.ensureReady();
    if (!prefix) return [];
    // LIKE with trailing '%' uses the btree index on key_prefix. Escape LIKE
    // wildcards (`%`, `_`, `\`) so a prefix containing `_` (valid in our
    // base64url alphabet) matches literally, not as a single-char wildcard.
    const escaped = prefix.replace(/[%_\\]/g, (c) => `\\${c}`);
    const result = await this.pool.query<KeyRow>(
      `SELECT * FROM api_keys WHERE key_prefix LIKE $1 ESCAPE '\\' ORDER BY key_id`,
      [`${escaped}%`],
    );
    return result.rows.map(mapKey);
  }

  async listKeys(accountId: string): Promise<ManagedApiKeyRecord[]> {
    await this.ensureReady();
    const result = await this.pool.query<KeyRow>(
      `SELECT * FROM api_keys WHERE account_id = $1 ORDER BY created_at, key_id`,
      [accountId],
    );
    return result.rows.map(mapKey);
  }

  async updateKey(keyId: string, patch: UpdateManagedApiKeyInput): Promise<ManagedApiKeyRecord | null> {
    await this.ensureReady();
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      const current = await conn.query<KeyRow>(`SELECT * FROM api_keys WHERE key_id = $1 FOR UPDATE`, [keyId]);
      if (current.rows.length === 0) {
        await conn.query('ROLLBACK');
        return null;
      }
      const updated = managedApiKeySchema.parse({
        ...mapKey(current.rows[0]),
        ...patch,
        updatedAt: new Date().toISOString(),
      });
      await conn.query(
        `UPDATE api_keys
           SET name = $2, scopes = $3, capability_overrides = $4, status = $5, last_used_at = $6, updated_at = $7
         WHERE key_id = $1`,
        [keyId, updated.name, updated.scopes, updated.capabilityOverrides, updated.status, updated.lastUsedAt, updated.updatedAt],
      );
      await conn.query('COMMIT');
      return updated;
    } catch (error) {
      await safeRollback(conn);
      throw error;
    } finally {
      conn.release();
    }
  }

  async rotateKey(keyId: string): Promise<CreatedManagedApiKey | null> {
    await this.ensureReady();
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      const current = await conn.query<KeyRow>(`SELECT * FROM api_keys WHERE key_id = $1 FOR UPDATE`, [keyId]);
      if (current.rows.length === 0) {
        await conn.query('ROLLBACK');
        return null;
      }
      const plaintextSecret = generateApiKeySecret();
      const updated = managedApiKeySchema.parse({
        ...mapKey(current.rows[0]),
        keyPrefix: apiKeyPrefix(plaintextSecret),
        secretHash: hashApiKeySecret(plaintextSecret),
        updatedAt: new Date().toISOString(),
      });
      await conn.query(
        `UPDATE api_keys SET key_prefix = $2, secret_hash = $3, updated_at = $4 WHERE key_id = $1`,
        [keyId, updated.keyPrefix, updated.secretHash, updated.updatedAt],
      );
      await conn.query('COMMIT');
      return { record: updated, plaintextSecret };
    } catch (error) {
      await safeRollback(conn);
      throw error;
    } finally {
      conn.release();
    }
  }

  async deleteKey(keyId: string): Promise<boolean> {
    await this.ensureReady();
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      const current = await conn.query<KeyRow>(`SELECT * FROM api_keys WHERE key_id = $1 FOR UPDATE`, [keyId]);
      if (current.rows.length === 0) {
        await conn.query('ROLLBACK');
        return false;
      }
      await conn.query(`DELETE FROM api_keys WHERE key_id = $1`, [keyId]);
      await conn.query('COMMIT');
      return true;
    } catch (error) {
      await safeRollback(conn);
      throw error;
    } finally {
      conn.release();
    }
  }

  /**
   * Verbatim import of parsed account/key records (migration from the file or
   * LMDB backend). Preserves existing accountId/keyId/secretHash so migrated
   * keys keep working without re-issuing secrets. One transaction.
   */
  async importRaw(records: { accounts: ManagedAccount[]; keys: ManagedApiKeyRecord[]; jwtKeys?: JwtKeyRecord[] }): Promise<{ accounts: number; keys: number }> {
    await this.ensureReady();
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      for (const account of records.accounts) {
        await conn.query(
          `INSERT INTO accounts (account_id, slug, display_name, status, capabilities, signup, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (account_id) DO UPDATE SET
             slug = EXCLUDED.slug,
             display_name = EXCLUDED.display_name,
             status = EXCLUDED.status,
             capabilities = EXCLUDED.capabilities,
             signup = EXCLUDED.signup,
             updated_at = EXCLUDED.updated_at`,
          [account.accountId, account.slug, account.displayName, account.status, account.capabilities, account.signup ?? null, account.createdAt, account.updatedAt],
        );
      }
      for (const key of records.keys) {
        await conn.query(
          `INSERT INTO api_keys
             (key_id, account_id, name, key_prefix, secret_hash, status, scopes, capability_overrides, created_at, updated_at, last_used_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (key_id) DO UPDATE SET
             account_id = EXCLUDED.account_id,
             name = EXCLUDED.name,
             key_prefix = EXCLUDED.key_prefix,
             secret_hash = EXCLUDED.secret_hash,
             status = EXCLUDED.status,
             scopes = EXCLUDED.scopes,
             capability_overrides = EXCLUDED.capability_overrides,
             updated_at = EXCLUDED.updated_at,
             last_used_at = EXCLUDED.last_used_at`,
          [
            key.keyId,
            key.accountId,
            key.name,
            key.keyPrefix,
            key.secretHash,
            key.status,
            key.scopes,
            key.capabilityOverrides,
            key.createdAt,
            key.updatedAt,
            key.lastUsedAt,
          ],
        );
      }
      for (const jwtKey of records.jwtKeys ?? []) {
        await conn.query(
          `INSERT INTO jwt_keys
             (key_id, account_id, name, public_key, status, scopes, capability_overrides, created_at, updated_at, last_used_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (key_id) DO UPDATE SET
             account_id = EXCLUDED.account_id,
             name = EXCLUDED.name,
             public_key = EXCLUDED.public_key,
             status = EXCLUDED.status,
             scopes = EXCLUDED.scopes,
             capability_overrides = EXCLUDED.capability_overrides,
             updated_at = EXCLUDED.updated_at,
             last_used_at = EXCLUDED.last_used_at`,
          [
            jwtKey.keyId,
            jwtKey.accountId,
            jwtKey.name,
            JSON.stringify(jwtKey.publicKey),
            jwtKey.status,
            JSON.stringify(jwtKey.scopes),
            JSON.stringify(jwtKey.capabilityOverrides),
            jwtKey.createdAt,
            jwtKey.updatedAt,
            jwtKey.lastUsedAt,
          ],
        );
      }
      await conn.query('COMMIT');
      return { accounts: records.accounts.length, keys: records.keys.length };
    } catch (error) {
      await safeRollback(conn);
      throw error;
    } finally {
      conn.release();
    }
  }

  // ─── JWT key methods ───────────────────────────────────────────────────────

  async createJwtKey(input: CreateManagedJwtKeyInput): Promise<CreatedManagedJwtKey> {
    await this.ensureReady();
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      const account = await conn.query(`SELECT account_id FROM accounts WHERE account_id = $1`, [input.accountId]);
      if (account.rows.length === 0) {
        await conn.query('ROLLBACK');
        throw new Error(`Unknown account: ${input.accountId}`);
      }

      const now = new Date().toISOString();
      const record = createManagedJwtKeyRecord(input, now);

      await conn.query(
        `INSERT INTO jwt_keys (key_id, account_id, name, public_key, status, scopes, capability_overrides, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          record.keyId,
          record.accountId,
          record.name,
          JSON.stringify(record.publicKey),
          record.status,
          JSON.stringify(record.scopes),
          JSON.stringify(record.capabilityOverrides),
          record.createdAt,
          record.updatedAt,
        ],
      );

      await conn.query('COMMIT');
      return { record };
    } catch (error) {
      await safeRollback(conn);
      throw error;
    } finally {
      conn.release();
    }
  }

  async getJwtKey(keyId: string): Promise<JwtKeyRecord | null> {
    await this.ensureReady();
    const result = await this.pool.query<JwtKeyRow>(
      `SELECT key_id, account_id, name, public_key, status, scopes, capability_overrides, created_at, updated_at, last_used_at
       FROM jwt_keys WHERE key_id = $1`,
      [keyId],
    );
    if (result.rows.length === 0) return null;
    return mapJwtKey(result.rows[0]);
  }

  async listJwtKeys(accountId: string): Promise<JwtKeyRecord[]> {
    await this.ensureReady();
    const result = await this.pool.query<JwtKeyRow>(
      `SELECT key_id, account_id, name, public_key, status, scopes, capability_overrides, created_at, updated_at, last_used_at
       FROM jwt_keys WHERE account_id = $1`,
      [accountId],
    );
    return result.rows.map(mapJwtKey);
  }

  async updateJwtKey(keyId: string, patch: UpdateManagedJwtKeyInput): Promise<JwtKeyRecord | null> {
    await this.ensureReady();
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      const current = await conn.query<JwtKeyRow>(`SELECT * FROM jwt_keys WHERE key_id = $1 FOR UPDATE`, [keyId]);
      if (current.rows.length === 0) {
        await conn.query('ROLLBACK');
        return null;
      }

      const currentRecord = mapJwtKey(current.rows[0]);
      const now = new Date().toISOString();
      const updated = jwtKeySchema.parse({
        ...currentRecord,
        ...patch,
        publicKey: patch.publicKey ?? currentRecord.publicKey,
        updatedAt: now,
      });

      await conn.query(
        `UPDATE jwt_keys SET name = $2, public_key = $3, status = $4, scopes = $5, capability_overrides = $6, updated_at = $7, last_used_at = $8
         WHERE key_id = $1`,
        [
          keyId,
          updated.name,
          JSON.stringify(updated.publicKey),
          updated.status,
          JSON.stringify(updated.scopes),
          JSON.stringify(updated.capabilityOverrides),
          now,
          updated.lastUsedAt,
        ],
      );

      await conn.query('COMMIT');
      return updated;
    } catch (error) {
      await safeRollback(conn);
      throw error;
    } finally {
      conn.release();
    }
  }

  async deleteJwtKey(keyId: string): Promise<boolean> {
    await this.ensureReady();
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      const current = await conn.query(`SELECT key_id FROM jwt_keys WHERE key_id = $1 FOR UPDATE`, [keyId]);
      if (current.rows.length === 0) {
        await conn.query('ROLLBACK');
        return false;
      }
      await conn.query(`DELETE FROM jwt_keys WHERE key_id = $1`, [keyId]);
      await conn.query('COMMIT');
      return true;
    } catch (error) {
      await safeRollback(conn);
      throw error;
    } finally {
      conn.release();
    }
  }

  async getJwtKeyByKeyId(keyId: string): Promise<JwtKeyRecord | null> {
    return this.getJwtKey(keyId);
  }

  // ─── Invite code methods ───────────────────────────────────────────────────

  async createInvite(input: CreateInviteCodeInput): Promise<CreatedInviteCode> {
    await this.ensureReady();
    const plaintextCode = generateInviteCode();
    const record = createInviteCodeRecord({
      ...input,
      codePrefix: apiKeyPrefix(plaintextCode),
      codeHash: hashApiKeySecret(plaintextCode),
    });

    await this.pool.query(
      `INSERT INTO invite_codes
         (invite_id, code_prefix, code_hash, note, status, max_redemptions, redemptions, expires_at, capabilities, created_at, updated_at, last_redeemed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL)`,
      [
        record.inviteId,
        record.codePrefix,
        record.codeHash,
        record.note,
        record.status,
        record.maxRedemptions,
        record.redemptions,
        record.expiresAt,
        record.capabilities ?? null,
        record.createdAt,
        record.updatedAt,
      ],
    );
    return { record, plaintextCode };
  }

  async getInvite(inviteId: string): Promise<InviteCodeRecord | null> {
    await this.ensureReady();
    const result = await this.pool.query<InviteRow>(`SELECT * FROM invite_codes WHERE invite_id = $1`, [inviteId]);
    return result.rows[0] ? mapInvite(result.rows[0]) : null;
  }

  async listInvites(): Promise<InviteCodeRecord[]> {
    await this.ensureReady();
    const result = await this.pool.query<InviteRow>(`SELECT * FROM invite_codes ORDER BY created_at, invite_id`);
    return result.rows.map(mapInvite);
  }

  async getInviteByCodePrefix(prefix: string): Promise<InviteCodeRecord[]> {
    await this.ensureReady();
    if (!prefix) return [];
    const escaped = prefix.replace(/[%_\\]/g, (c) => `\\${c}`);
    const result = await this.pool.query<InviteRow>(
      `SELECT * FROM invite_codes WHERE code_prefix LIKE $1 ESCAPE '\\' ORDER BY invite_id`,
      [`${escaped}%`],
    );
    return result.rows.map(mapInvite);
  }

  async updateInvite(inviteId: string, patch: UpdateInviteCodeInput): Promise<InviteCodeRecord | null> {
    await this.ensureReady();
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      const current = await conn.query<InviteRow>(`SELECT * FROM invite_codes WHERE invite_id = $1 FOR UPDATE`, [inviteId]);
      if (current.rows.length === 0) {
        await conn.query('ROLLBACK');
        return null;
      }
      const updated = inviteCodeSchema.parse({
        ...mapInvite(current.rows[0]),
        ...patch,
        updatedAt: nextTimestamp(mapInvite(current.rows[0]).updatedAt),
      });
      await conn.query(
        `UPDATE invite_codes SET note = $2, status = $3, updated_at = $4 WHERE invite_id = $1`,
        [inviteId, updated.note, updated.status, updated.updatedAt],
      );
      await conn.query('COMMIT');
      return updated;
    } catch (error) {
      await safeRollback(conn);
      throw error;
    } finally {
      conn.release();
    }
  }

  async deleteInvite(inviteId: string): Promise<boolean> {
    await this.ensureReady();
    const result = await this.pool.query<{ invite_id: string }>(
      `DELETE FROM invite_codes WHERE invite_id = $1 RETURNING invite_id`,
      [inviteId],
    );
    return result.rows.length > 0;
  }

  async redeemInvite(inviteId: string, now = new Date().toISOString()): Promise<RedeemInviteResult> {
    await this.ensureReady();
    // Single conditional UPDATE = the atomic consume: status, expiry, and the
    // redemption count are all re-checked inside the statement, so concurrent
    // redeems across replicas can never exceed max_redemptions. Timestamps are
    // full-precision toISOString() (normalized at record creation), so text
    // comparison is chronologically correct.
    const result = await this.pool.query<InviteRow>(
      `UPDATE invite_codes
         SET redemptions = redemptions + 1, last_redeemed_at = $2, updated_at = $2
       WHERE invite_id = $1
         AND status = 'active'
         AND redemptions < max_redemptions
         AND (expires_at IS NULL OR expires_at > $2)
       RETURNING *`,
      [inviteId, now],
    );
    if (result.rows.length > 0) {
      return { redeemed: true, record: mapInvite(result.rows[0]) };
    }

    const current = await this.pool.query<InviteRow>(`SELECT * FROM invite_codes WHERE invite_id = $1`, [inviteId]);
    if (current.rows.length === 0) return { redeemed: false, reason: 'not_found' };
    const invite = mapInvite(current.rows[0]);
    if (invite.status !== 'active') return { redeemed: false, reason: 'revoked' };
    if (invite.expiresAt && invite.expiresAt <= now) return { redeemed: false, reason: 'expired' };
    return { redeemed: false, reason: 'exhausted' };
  }
}

type AccountRow = {
  account_id: string;
  slug: string;
  display_name: string;
  status: string;
  capabilities: Record<string, unknown>;
  signup?: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
};

type KeyRow = {
  key_id: string;
  account_id: string;
  name: string;
  key_prefix: string;
  secret_hash: string;
  status: string;
  scopes: unknown[];
  capability_overrides: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
};

function mapAccount(row: AccountRow): ManagedAccount {
  return managedAccountSchema.parse({
    accountId: row.account_id,
    slug: row.slug,
    displayName: row.display_name,
    status: row.status,
    capabilities: row.capabilities ?? {},
    signup: row.signup ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function mapKey(row: KeyRow): ManagedApiKeyRecord {
  return managedApiKeySchema.parse({
    keyId: row.key_id,
    accountId: row.account_id,
    name: row.name,
    keyPrefix: row.key_prefix,
    secretHash: row.secret_hash,
    status: row.status,
    scopes: row.scopes ?? [],
    capabilityOverrides: row.capability_overrides ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at ?? null,
  });
}

type InviteRow = {
  invite_id: string;
  code_prefix: string;
  code_hash: string;
  note: string;
  status: string;
  max_redemptions: number;
  redemptions: number;
  expires_at: string | null;
  capabilities: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  last_redeemed_at: string | null;
};

function mapInvite(row: InviteRow): InviteCodeRecord {
  return inviteCodeSchema.parse({
    inviteId: row.invite_id,
    codePrefix: row.code_prefix,
    codeHash: row.code_hash,
    note: row.note ?? '',
    status: row.status,
    maxRedemptions: row.max_redemptions,
    redemptions: row.redemptions,
    expiresAt: row.expires_at ?? null,
    capabilities: row.capabilities ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastRedeemedAt: row.last_redeemed_at ?? null,
  });
}

type JwtKeyRow = {
  key_id: string;
  account_id: string;
  name: string;
  public_key: Record<string, unknown>;
  status: string;
  scopes: unknown[];
  capability_overrides: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
};

function mapJwtKey(row: JwtKeyRow): JwtKeyRecord {
  return jwtKeySchema.parse({
    keyId: row.key_id,
    accountId: row.account_id,
    name: row.name,
    publicKey: row.public_key,
    status: row.status,
    scopes: row.scopes ?? [],
    capabilityOverrides: row.capability_overrides ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at ?? null,
  });
}

function nextTimestamp(previous: string): string {
  const now = Date.now();
  const previousTime = Date.parse(previous);
  const next = Number.isFinite(previousTime) ? Math.max(now, previousTime + 1) : now;
  return new Date(next).toISOString();
}

async function safeRollback(conn: { query: (text: string, params?: unknown[]) => Promise<unknown> }): Promise<void> {
  try {
    await conn.query('ROLLBACK');
  } catch {
    // Ignore rollback errors; the original error is what matters.
  }
}