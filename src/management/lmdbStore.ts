import { rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import type { Database } from 'lmdb';

import { openLmdbEnv, resolveLmdbPath, type LmdbEnvOptions } from '../sandbox/lmdbEnv.js';
import type { ManagedIdentityStore } from './storage.js';
import { apiKeyPrefix, generateApiKeySecret, hashApiKeySecret, verifyApiKeySecret } from './secrets.js';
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
} from './types.js';

const DB_NAME = 'managed-identity';

const ACCT_PREFIX = 'acct:';
const SLUG_PREFIX = 'slug:';
const KEY_PREFIX = 'key:';
const KEY_PREFIX_INDEX = 'kp:'; // kp:<keyPrefix>:<keyId> -> keyId
const KEY_ACCT_INDEX = 'ka:';   // ka:<accountId>:<keyId> -> keyId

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
        updatedAt: new Date().toISOString(),
      });
      this.db.putSync(acctKey(accountId), JSON.stringify(updated));
      return updated;
    });
  }

  async deleteAccount(accountId: string): Promise<{ deleted: boolean; cascadedKeys: number }> {
    return this.db.transactionSync(() => {
      const account = readAccount(this.db, accountId);
      if (!account) return { deleted: false, cascadedKeys: 0 } as const;

      // Collect first, then remove — never mutate while iterating a range.
      const keyIds: string[] = [];
      for (const entry of this.db.getRange({ start: `${KEY_ACCT_INDEX}${accountId}:` })) {
        if (!isStringKey(entry.key, `${KEY_ACCT_INDEX}${accountId}:`)) break;
        if (typeof entry.value === 'string') keyIds.push(entry.value);
      }

      for (const keyId of keyIds) {
        const key = readKey(this.db, keyId);
        if (key) {
          this.db.removeSync(`${KEY_PREFIX_INDEX}${key.keyPrefix}:${keyId}`);
        }
        this.db.removeSync(`${KEY_PREFIX}${keyId}`);
        this.db.removeSync(`${KEY_ACCT_INDEX}${accountId}:${keyId}`);
      }
      this.db.removeSync(acctKey(accountId));
      this.db.removeSync(slugKey(account.slug));
      return { deleted: true, cascadedKeys: keyIds.length } as const;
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
  async importRaw(records: { accounts: ManagedAccount[]; keys: ManagedApiKeyRecord[] }): Promise<{ accounts: number; keys: number }> {
    this.db.transactionSync(() => {
      for (const account of records.accounts) {
        this.db.putSync(acctKey(account.accountId), JSON.stringify(account));
        this.db.putSync(slugKey(account.slug), account.accountId);
      }
      for (const key of records.keys) {
        this.db.putSync(keyKey(key.keyId), JSON.stringify(key));
        this.db.putSync(`${KEY_PREFIX_INDEX}${key.keyPrefix}:${key.keyId}`, key.keyId);
        this.db.putSync(`${KEY_ACCT_INDEX}${key.accountId}:${key.keyId}`, key.keyId);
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