import { rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import type { Database } from 'lmdb';

import { openLmdbEnv, resolveLmdbPath, type LmdbEnvOptions } from '../sandbox/lmdbEnv.js';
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
  type UpdateManagedJwtKeyInput,
  type CreateManagedJwtKeyInput,
  type CreatedManagedJwtKey,
  type JwtKeyRecord,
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

const DB_NAME = 'managed-identity';

const ACCT_PREFIX = 'acct:';
const SLUG_PREFIX = 'slug:';
const KEY_PREFIX = 'key:';
const KEY_PREFIX_INDEX = 'kp:'; // kp:<keyPrefix>:<keyId> -> keyId
const KEY_ACCT_INDEX = 'ka:';   // ka:<accountId>:<keyId> -> keyId
const JWT_KEY_PREFIX = 'jk:';           // jk:<keyId> -> JSON(jwtKeyRecord)
const JWT_ACCT_INDEX = 'ja:';           // ja:<accountId>:<keyId> -> keyId
const JWT_ACCT_LIST = 'ajc:';           // ajc:<accountId> -> JSON([keyId, ...])
const INVITE_PREFIX = 'invite:';        // invite:<inviteId> -> JSON(inviteRecord)
const INVITE_CODE_INDEX = 'ivp:';       // ivp:<codePrefix>:<inviteId> -> inviteId

export type LmdbManagedIdentityStoreOptions = LmdbEnvOptions & {
  db?: Database;
  dropOnOpen?: boolean;
};

/**
 * LMDB-backed `ManagedIdentityStore` with a `keyPrefix` index.
 *
 * Keyspaces (all in one named DB, string encoding):
 *   acct:<accountId>           -> JSON(account)
 *   slug:<slug>                 -> accountId            (slug uniqueness + lookup)
 *   key:<keyId>                 -> JSON(keyRecord)
 *   kp:<keyPrefix>:<keyId>      -> keyId                (prefix index for auth)
 *   ka:<accountId>:<keyId>      -> keyId                (account -> keys listing)
 *
 * `getKeyByPrefix` is a range scan over `kp:<prefix>` → fetch each key record.
 * `getKeyBySecret` derives the prefix and verifies only the candidates, so auth
 * no longer scans every key with scrypt. Multi-step mutations (createKey,
 * rotateKey, deleteKey, deleteAccount cascade) run in one LMDB transaction.
 *
 * Single-node only. Postgres replaces this for horizontal scale.
 */
export class LmdbManagedIdentityStore implements ManagedIdentityStore {
  private readonly db: Database;

  constructor(options: LmdbManagedIdentityStoreOptions = {}) {
    if (options.dropOnOpen) {
      const env = options.env ?? process.env;
      const path = resolveLmdbPath(options.path, env);
      rmSync(path, { recursive: true, force: true });
    }
    if (options.db) {
      this.db = options.db;
    } else {
      const env = openLmdbEnv(options);
      this.db = env.openDB({ name: DB_NAME, encoding: 'string' });
    }
  }

  async createAccount(input: CreateManagedAccountInput): Promise<ManagedAccount> {
    const account = createManagedAccountRecord(input);
    this.db.transactionSync(() => {
      if (this.db.get(slugKey(account.slug)) !== undefined) {
        throw new Error(`Account slug already exists: ${account.slug}`);
      }
      this.db.putSync(acctKey(account.accountId), JSON.stringify(account));
      this.db.putSync(slugKey(account.slug), account.accountId);
    });
    return account;
  }

  async getAccount(accountId: string): Promise<ManagedAccount | null> {
    return readAccount(this.db, accountId);
  }

  async getAccountBySlug(slug: string): Promise<ManagedAccount | null> {
    const accountId = this.db.get(slugKey(slug));
    if (typeof accountId !== 'string') return null;
    return readAccount(this.db, accountId);
  }

  async listAccounts(): Promise<ManagedAccount[]> {
    const accounts: ManagedAccount[] = [];
    for (const entry of this.db.getRange({ start: ACCT_PREFIX })) {
      if (!isStringKey(entry.key, ACCT_PREFIX)) break;
      if (typeof entry.value === 'string') {
        accounts.push(managedAccountSchema.parse(JSON.parse(entry.value)));
      }
    }
    return accounts;
  }

  async updateAccount(accountId: string, patch: UpdateManagedAccountInput): Promise<ManagedAccount | null> {
    return this.db.transactionSync(() => {
      const current = readAccount(this.db, accountId);
      if (!current) return null;
      const updated = managedAccountSchema.parse({
        ...current,
        ...patch,
        updatedAt: nextTimestamp(current.updatedAt),
      });
      this.db.putSync(acctKey(accountId), JSON.stringify(updated));
      return updated;
    });
  }

  async deleteAccount(accountId: string): Promise<{ deleted: boolean; cascadedKeys: number; cascadedJwtKeys?: number }> {
    return this.db.transactionSync(() => {
      const account = readAccount(this.db, accountId);
      if (!account) return { deleted: false, cascadedKeys: 0 } as const;

      // Collect first, then remove — never mutate while iterating a range.
      const keyIds: string[] = [];
      for (const entry of this.db.getRange({ start: `${KEY_ACCT_INDEX}${accountId}:` })) {
        if (!isStringKey(entry.key, `${KEY_ACCT_INDEX}${accountId}:`)) break;
        if (typeof entry.value === 'string') keyIds.push(entry.value);
      }
      const jwtKeyIds: string[] = [];
      for (const entry of this.db.getRange({ start: `${JWT_ACCT_INDEX}${accountId}:` })) {
        if (!isStringKey(entry.key, `${JWT_ACCT_INDEX}${accountId}:`)) break;
        if (typeof entry.value === 'string') jwtKeyIds.push(entry.value);
      }

      for (const keyId of keyIds) {
        const key = readKey(this.db, keyId);
        if (key) {
          this.db.removeSync(`${KEY_PREFIX_INDEX}${key.keyPrefix}:${keyId}`);
        }
        this.db.removeSync(`${KEY_PREFIX}${keyId}`);
        this.db.removeSync(`${KEY_ACCT_INDEX}${accountId}:${keyId}`);
      }
      for (const keyId of jwtKeyIds) {
        this.db.removeSync(jwtKeyKey(keyId));
        this.db.removeSync(`${JWT_ACCT_INDEX}${accountId}:${keyId}`);
      }
      this.db.removeSync(`${JWT_ACCT_LIST}${accountId}`);
      this.db.removeSync(acctKey(accountId));
      this.db.removeSync(slugKey(account.slug));
      return jwtKeyIds.length > 0
        ? { deleted: true, cascadedKeys: keyIds.length, cascadedJwtKeys: jwtKeyIds.length } as const
        : { deleted: true, cascadedKeys: keyIds.length } as const;
    });
  }

  async createKey(input: CreateManagedApiKeyInput): Promise<CreatedManagedApiKey> {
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

    this.db.transactionSync(() => {
      const account = readAccount(this.db, input.accountId);
      if (!account) throw new Error(`Unknown account: ${input.accountId}`);
      this.db.putSync(keyKey(record.keyId), JSON.stringify(record));
      this.db.putSync(`${KEY_PREFIX_INDEX}${record.keyPrefix}:${record.keyId}`, record.keyId);
      this.db.putSync(`${KEY_ACCT_INDEX}${record.accountId}:${record.keyId}`, record.keyId);
    });
    return { record, plaintextSecret };
  }

  async getKey(keyId: string): Promise<ManagedApiKeyRecord | null> {
    return readKey(this.db, keyId);
  }

  async getKeyBySecret(secret: string): Promise<ManagedApiKeyRecord | null> {
    const prefix = apiKeyPrefix(secret);
    for (const candidate of await this.getKeyByPrefix(prefix)) {
      if (await verifyApiKeySecret(secret, candidate.secretHash)) return candidate;
    }
    return null;
  }

  async getKeyByPrefix(prefix: string): Promise<ManagedApiKeyRecord[]> {
    if (!prefix) return [];
    const keys: ManagedApiKeyRecord[] = [];
    // Collect keyIds first so we don't hold the range iterator across fetches.
    const keyIds: string[] = [];
    for (const entry of this.db.getRange({ start: `${KEY_PREFIX_INDEX}${prefix}` })) {
      if (!isStringKey(entry.key, `${KEY_PREFIX_INDEX}${prefix}`)) break;
      if (typeof entry.value === 'string') keyIds.push(entry.value);
    }
    for (const keyId of keyIds) {
      const key = readKey(this.db, keyId);
      if (key) keys.push(key);
    }
    return keys;
  }

  async listKeys(accountId: string): Promise<ManagedApiKeyRecord[]> {
    const keyIds: string[] = [];
    for (const entry of this.db.getRange({ start: `${KEY_ACCT_INDEX}${accountId}:` })) {
      if (!isStringKey(entry.key, `${KEY_ACCT_INDEX}${accountId}:`)) break;
      if (typeof entry.value === 'string') keyIds.push(entry.value);
    }
    const keys: ManagedApiKeyRecord[] = [];
    for (const keyId of keyIds) {
      const key = readKey(this.db, keyId);
      if (key) keys.push(key);
    }
    return keys;
  }

  async updateKey(keyId: string, patch: UpdateManagedApiKeyInput): Promise<ManagedApiKeyRecord | null> {
    return this.db.transactionSync(() => {
      const current = readKey(this.db, keyId);
      if (!current) return null;
      const updated = managedApiKeySchema.parse({
        ...current,
        ...patch,
        updatedAt: new Date().toISOString(),
      });
      this.db.putSync(keyKey(keyId), JSON.stringify(updated));
      return updated;
    });
  }

  async rotateKey(keyId: string): Promise<CreatedManagedApiKey | null> {
    return this.db.transactionSync(() => {
      const current = readKey(this.db, keyId);
      if (!current) return null;

      const plaintextSecret = generateApiKeySecret();
      const updated = managedApiKeySchema.parse({
        ...current,
        keyPrefix: apiKeyPrefix(plaintextSecret),
        secretHash: hashApiKeySecret(plaintextSecret),
        updatedAt: new Date().toISOString(),
      });

      this.db.removeSync(`${KEY_PREFIX_INDEX}${current.keyPrefix}:${keyId}`);
      this.db.putSync(keyKey(keyId), JSON.stringify(updated));
      this.db.putSync(`${KEY_PREFIX_INDEX}${updated.keyPrefix}:${keyId}`, keyId);
      return { record: updated, plaintextSecret };
    });
  }

  /**
   * Verbatim import of parsed account/key records (migration from the file
   * backend). Preserves existing accountId/keyId/secretHash so migrated keys
   * keep working without re-issuing secrets. Writes all records + indexes in
   * one transaction. Intended for one-time import when the LMDB store is empty.
   */
  async importRaw(records: { accounts: ManagedAccount[]; keys: ManagedApiKeyRecord[]; jwtKeys?: JwtKeyRecord[] }): Promise<{ accounts: number; keys: number }> {
    this.db.transactionSync(() => {
      const jwtKeyIdsByAccount = new Map<string, string[]>();
      for (const account of records.accounts) {
        this.db.putSync(acctKey(account.accountId), JSON.stringify(account));
        this.db.putSync(slugKey(account.slug), account.accountId);
      }
      for (const key of records.keys) {
        this.db.putSync(keyKey(key.keyId), JSON.stringify(key));
        this.db.putSync(`${KEY_PREFIX_INDEX}${key.keyPrefix}:${key.keyId}`, key.keyId);
        this.db.putSync(`${KEY_ACCT_INDEX}${key.accountId}:${key.keyId}`, key.keyId);
      }
      for (const jwtKey of records.jwtKeys ?? []) {
        this.db.putSync(jwtKeyKey(jwtKey.keyId), JSON.stringify(jwtKey));
        this.db.putSync(`${JWT_ACCT_INDEX}${jwtKey.accountId}:${jwtKey.keyId}`, jwtKey.keyId);
        const accountKeyIds = jwtKeyIdsByAccount.get(jwtKey.accountId) ?? [];
        if (!accountKeyIds.includes(jwtKey.keyId)) accountKeyIds.push(jwtKey.keyId);
        jwtKeyIdsByAccount.set(jwtKey.accountId, accountKeyIds);
      }
      for (const [accountId, importedKeyIds] of jwtKeyIdsByAccount.entries()) {
        const listRaw = this.db.get(`${JWT_ACCT_LIST}${accountId}`);
        const keyIds: string[] = typeof listRaw === 'string' ? JSON.parse(listRaw) : [];
        for (const keyId of importedKeyIds) {
          if (!keyIds.includes(keyId)) keyIds.push(keyId);
        }
        this.db.putSync(`${JWT_ACCT_LIST}${accountId}`, JSON.stringify(keyIds));
      }
    });
    return { accounts: records.accounts.length, keys: records.keys.length };
  }

  async deleteKey(keyId: string): Promise<boolean> {
    return this.db.transactionSync(() => {
      const current = readKey(this.db, keyId);
      if (!current) return false;
      this.db.removeSync(`${KEY_PREFIX_INDEX}${current.keyPrefix}:${keyId}`);
      this.db.removeSync(`${KEY_ACCT_INDEX}${current.accountId}:${keyId}`);
      this.db.removeSync(keyKey(keyId));
      return true;
    });
  }

  // ─── JWT key methods ───────────────────────────────────────────────────────

  async createJwtKey(input: CreateManagedJwtKeyInput): Promise<CreatedManagedJwtKey> {
    const accountRaw = this.db.get(acctKey(input.accountId));
    if (typeof accountRaw !== 'string') throw new Error(`Unknown account: ${input.accountId}`);

    const now = new Date().toISOString();
    const record = createManagedJwtKeyRecord(input, now);

    this.db.transactionSync(() => {
      this.db.putSync(jwtKeyKey(record.keyId), JSON.stringify(record));
      this.db.putSync(`${JWT_ACCT_INDEX}${record.accountId}:${record.keyId}`, record.keyId);
      const listRaw = this.db.get(`${JWT_ACCT_LIST}${record.accountId}`);
      const keyIds: string[] = typeof listRaw === 'string' ? JSON.parse(listRaw) : [];
      keyIds.push(record.keyId);
      this.db.putSync(`${JWT_ACCT_LIST}${record.accountId}`, JSON.stringify(keyIds));
    });

    return { record };
  }

  async getJwtKey(keyId: string): Promise<JwtKeyRecord | null> {
    const raw = this.db.get(jwtKeyKey(keyId));
    if (typeof raw !== 'string') return null;
    return jwtKeySchema.parse(JSON.parse(raw));
  }

  async listJwtKeys(accountId: string): Promise<JwtKeyRecord[]> {
    const rawList = this.db.get(`${JWT_ACCT_LIST}${accountId}`);
    if (typeof rawList !== 'string') return [];
    const keyIds: string[] = JSON.parse(rawList);
    const results: JwtKeyRecord[] = [];
    for (const kid of keyIds) {
      const jwtKey = await this.getJwtKey(kid);
      if (jwtKey) results.push(jwtKey);
    }
    return results;
  }

  async updateJwtKey(keyId: string, patch: UpdateManagedJwtKeyInput): Promise<JwtKeyRecord | null> {
    return this.db.transactionSync(() => {
      const current = readJwtKey(this.db, keyId);
      if (!current) return null;

      const updated = jwtKeySchema.parse({
        ...current,
        ...patch,
        publicKey: patch.publicKey ?? current.publicKey,
        updatedAt: new Date().toISOString(),
      });

      this.db.putSync(jwtKeyKey(keyId), JSON.stringify(updated));

      // Maintain the account list index
      const listRaw = this.db.get(`${JWT_ACCT_LIST}${updated.accountId}`);
      const keyIds: string[] = typeof listRaw === 'string' ? JSON.parse(listRaw) : [];
      if (!keyIds.includes(keyId)) keyIds.push(keyId);
      this.db.putSync(`${JWT_ACCT_LIST}${updated.accountId}`, JSON.stringify(keyIds));

      return updated;
    });
  }

  async deleteJwtKey(keyId: string): Promise<boolean> {
    return this.db.transactionSync(() => {
      const current = readJwtKey(this.db, keyId);
      if (!current) return false;
      this.db.removeSync(jwtKeyKey(keyId));
      this.db.removeSync(`${JWT_ACCT_INDEX}${current.accountId}:${keyId}`);
      const listRaw = this.db.get(`${JWT_ACCT_LIST}${current.accountId}`);
      if (typeof listRaw === 'string') {
        const keyIds: string[] = JSON.parse(listRaw).filter((id: string) => id !== keyId);
        this.db.putSync(`${JWT_ACCT_LIST}${current.accountId}`, JSON.stringify(keyIds));
      }
      return true;
    });
  }

  async getJwtKeyByKeyId(keyId: string): Promise<JwtKeyRecord | null> {
    return this.getJwtKey(keyId);
  }

  // ─── Invite code methods ───────────────────────────────────────────────────

  async createInvite(input: CreateInviteCodeInput): Promise<CreatedInviteCode> {
    const plaintextCode = generateInviteCode();
    const record = createInviteCodeRecord({
      ...input,
      codePrefix: apiKeyPrefix(plaintextCode),
      codeHash: hashApiKeySecret(plaintextCode),
    });

    this.db.transactionSync(() => {
      this.db.putSync(inviteKey(record.inviteId), JSON.stringify(record));
      this.db.putSync(`${INVITE_CODE_INDEX}${record.codePrefix}:${record.inviteId}`, record.inviteId);
    });
    return { record, plaintextCode };
  }

  async getInvite(inviteId: string): Promise<InviteCodeRecord | null> {
    return readInvite(this.db, inviteId);
  }

  async listInvites(): Promise<InviteCodeRecord[]> {
    const invites: InviteCodeRecord[] = [];
    for (const entry of this.db.getRange({ start: INVITE_PREFIX })) {
      if (!isStringKey(entry.key, INVITE_PREFIX)) break;
      if (typeof entry.value === 'string') {
        invites.push(inviteCodeSchema.parse(JSON.parse(entry.value)));
      }
    }
    return invites;
  }

  async getInviteByCodePrefix(prefix: string): Promise<InviteCodeRecord[]> {
    if (!prefix) return [];
    // Collect inviteIds first so we don't hold the range iterator across fetches.
    const inviteIds: string[] = [];
    for (const entry of this.db.getRange({ start: `${INVITE_CODE_INDEX}${prefix}` })) {
      if (!isStringKey(entry.key, `${INVITE_CODE_INDEX}${prefix}`)) break;
      if (typeof entry.value === 'string') inviteIds.push(entry.value);
    }
    const invites: InviteCodeRecord[] = [];
    for (const inviteId of inviteIds) {
      const invite = readInvite(this.db, inviteId);
      if (invite) invites.push(invite);
    }
    return invites;
  }

  async updateInvite(inviteId: string, patch: UpdateInviteCodeInput): Promise<InviteCodeRecord | null> {
    return this.db.transactionSync(() => {
      const current = readInvite(this.db, inviteId);
      if (!current) return null;
      const updated = inviteCodeSchema.parse({
        ...current,
        ...patch,
        updatedAt: nextTimestamp(current.updatedAt),
      });
      this.db.putSync(inviteKey(inviteId), JSON.stringify(updated));
      return updated;
    });
  }

  async deleteInvite(inviteId: string): Promise<boolean> {
    return this.db.transactionSync(() => {
      const current = readInvite(this.db, inviteId);
      if (!current) return false;
      this.db.removeSync(`${INVITE_CODE_INDEX}${current.codePrefix}:${inviteId}`);
      this.db.removeSync(inviteKey(inviteId));
      return true;
    });
  }

  async redeemInvite(inviteId: string, now = new Date().toISOString()): Promise<RedeemInviteResult> {
    return this.db.transactionSync((): RedeemInviteResult => {
      const invite = readInvite(this.db, inviteId);
      if (!invite) return { redeemed: false, reason: 'not_found' };
      if (invite.status !== 'active') return { redeemed: false, reason: 'revoked' };
      if (invite.expiresAt && invite.expiresAt <= now) return { redeemed: false, reason: 'expired' };
      if (invite.redemptions >= invite.maxRedemptions) return { redeemed: false, reason: 'exhausted' };

      const updated = inviteCodeSchema.parse({
        ...invite,
        redemptions: invite.redemptions + 1,
        lastRedeemedAt: now,
        updatedAt: nextTimestamp(invite.updatedAt),
      });
      this.db.putSync(inviteKey(inviteId), JSON.stringify(updated));
      return { redeemed: true, record: updated };
    });
  }

}


function jwtKeyKey(keyId: string): string {
  return `${JWT_KEY_PREFIX}${keyId}`;
}

function readJwtKey(db: Database, keyId: string): JwtKeyRecord | null {
  const raw = db.get(jwtKeyKey(keyId));
  if (typeof raw !== 'string') return null;
  return jwtKeySchema.parse(JSON.parse(raw));
}

function readAccount(db: Database, accountId: string): ManagedAccount | null {
  const raw = db.get(acctKey(accountId));
  if (typeof raw !== 'string') return null;
  return managedAccountSchema.parse(JSON.parse(raw));
}

function readKey(db: Database, keyId: string): ManagedApiKeyRecord | null {
  const raw = db.get(keyKey(keyId));
  if (typeof raw !== 'string') return null;
  return managedApiKeySchema.parse(JSON.parse(raw));
}

function inviteKey(inviteId: string): string {
  return `${INVITE_PREFIX}${inviteId}`;
}

function readInvite(db: Database, inviteId: string): InviteCodeRecord | null {
  const raw = db.get(inviteKey(inviteId));
  if (typeof raw !== 'string') return null;
  return inviteCodeSchema.parse(JSON.parse(raw));
}

function acctKey(accountId: string): string {
  return `${ACCT_PREFIX}${accountId}`;
}

function slugKey(slug: string): string {
  return `${SLUG_PREFIX}${slug}`;
}

function keyKey(keyId: string): string {
  return `${KEY_PREFIX}${keyId}`;
}

function isStringKey(key: unknown, prefix: string): boolean {
  return typeof key === 'string' && key.startsWith(prefix);
}

function nextTimestamp(previous: string): string {
  const now = Date.now();
  const previousTime = Date.parse(previous);
  const next = Number.isFinite(previousTime) ? Math.max(now, previousTime + 1) : now;
  return new Date(next).toISOString();
}