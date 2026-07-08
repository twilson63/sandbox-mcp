import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

import { apiKeyPrefix, generateApiKeySecret, generateInviteCode, hashApiKeySecret, verifyApiKeySecret } from './secrets.js';
import type { ManagedIdentityStore } from './storage.js';
import {
  createManagedAccountRecord,
  managedApiKeySchema,
  managedStoreSchema,
  managedAccountSchema,
  type CreateManagedAccountInput,
  type CreateManagedApiKeyInput,
  type CreatedManagedApiKey,
  type ManagedAccount,
  type ManagedApiKeyRecord,
  type ManagedStoreFile,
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

const DEFAULT_MANAGED_STATE_FILENAME = 'managed-api-keys.json';

export type FileManagedIdentityStoreOptions = {
  filePath?: string;
  env?: Record<string, string | undefined>;
};

export class FileManagedIdentityStore implements ManagedIdentityStore {
  private readonly filePath: string;

  constructor(options: FileManagedIdentityStoreOptions = {}) {
    this.filePath = resolveManagedStorePath(options.filePath, options.env ?? process.env);
  }

  async createAccount(input: CreateManagedAccountInput): Promise<ManagedAccount> {
    const store = this.readStore();
    if (store.accounts.some((account) => account.slug === input.slug)) {
      throw new Error(`Account slug already exists: ${input.slug}`);
    }

    const account = createManagedAccountRecord(input);
    store.accounts.push(account);
    this.writeStore(store);
    return account;
  }

  async getAccount(accountId: string): Promise<ManagedAccount | null> {
    return this.readStore().accounts.find((account) => account.accountId === accountId) ?? null;
  }

  async getAccountBySlug(slug: string): Promise<ManagedAccount | null> {
    return this.readStore().accounts.find((account) => account.slug === slug) ?? null;
  }

  async listAccounts(): Promise<ManagedAccount[]> {
    return this.readStore().accounts;
  }

  async updateAccount(accountId: string, patch: UpdateManagedAccountInput): Promise<ManagedAccount | null> {
    const store = this.readStore();
    const index = store.accounts.findIndex((account) => account.accountId === accountId);
    if (index === -1) return null;

    const current = store.accounts[index];
    const updated = managedAccountSchema.parse({
      ...current,
      ...patch,
      updatedAt: nextTimestamp(current.updatedAt),
    });

    store.accounts[index] = updated;
    this.writeStore(store);
    return updated;
  }

  async deleteAccount(accountId: string): Promise<{ deleted: boolean; cascadedKeys: number; cascadedJwtKeys?: number }> {
    const store = this.readStore();
    const nextAccounts = store.accounts.filter((account) => account.accountId !== accountId);
    if (nextAccounts.length === store.accounts.length) return { deleted: false, cascadedKeys: 0 };

    const nextKeys = store.keys.filter((key) => key.accountId !== accountId);
    const nextJwtKeys = store.jwtKeys.filter((key) => key.accountId !== accountId);
    const cascadedKeys = store.keys.length - nextKeys.length;
    const cascadedJwtKeys = store.jwtKeys.length - nextJwtKeys.length;
    this.writeStore({ ...store, accounts: nextAccounts, keys: nextKeys, jwtKeys: nextJwtKeys });
    return cascadedJwtKeys > 0 ? { deleted: true, cascadedKeys, cascadedJwtKeys } : { deleted: true, cascadedKeys };
  }

  async createKey(input: CreateManagedApiKeyInput): Promise<CreatedManagedApiKey> {
    const store = this.readStore();
    const account = store.accounts.find((entry) => entry.accountId === input.accountId);
    if (!account) throw new Error(`Unknown account: ${input.accountId}`);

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

    store.keys.push(record);
    this.writeStore(store);
    return { record, plaintextSecret };
  }

  async getKey(keyId: string): Promise<ManagedApiKeyRecord | null> {
    return this.readStore().keys.find((key) => key.keyId === keyId) ?? null;
  }

  async getKeyBySecret(secret: string): Promise<ManagedApiKeyRecord | null> {
    const store = this.readStore();
    for (const key of store.keys) {
      if (await verifyApiKeySecret(secret, key.secretHash)) return key;
    }
    return null;
  }

  async getKeyByPrefix(prefix: string): Promise<ManagedApiKeyRecord[]> {
    if (!prefix) return [];
    return this.readStore().keys.filter((key) => key.keyPrefix.startsWith(prefix));
  }

  async listKeys(accountId: string): Promise<ManagedApiKeyRecord[]> {
    return this.readStore().keys.filter((key) => key.accountId === accountId);
  }

  async updateKey(keyId: string, patch: UpdateManagedApiKeyInput): Promise<ManagedApiKeyRecord | null> {
    const store = this.readStore();
    const index = store.keys.findIndex((key) => key.keyId === keyId);
    if (index === -1) return null;

    const current = store.keys[index];
    const updated = managedApiKeySchema.parse({
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    });

    store.keys[index] = updated;
    this.writeStore(store);
    return updated;
  }

  async rotateKey(keyId: string): Promise<CreatedManagedApiKey | null> {
    const store = this.readStore();
    const index = store.keys.findIndex((key) => key.keyId === keyId);
    if (index === -1) return null;

    const plaintextSecret = generateApiKeySecret();
    const current = store.keys[index];
    const updated = managedApiKeySchema.parse({
      ...current,
      keyPrefix: apiKeyPrefix(plaintextSecret),
      secretHash: hashApiKeySecret(plaintextSecret),
      updatedAt: new Date().toISOString(),
    });

    store.keys[index] = updated;
    this.writeStore(store);
    return { record: updated, plaintextSecret };
  }

  async deleteKey(keyId: string): Promise<boolean> {
    const store = this.readStore();
    const nextKeys = store.keys.filter((key) => key.keyId !== keyId);
    if (nextKeys.length === store.keys.length) return false;
    this.writeStore({ ...store, keys: nextKeys });
    return true;
  }

  private readStore(): ManagedStoreFile {
    if (!existsSync(this.filePath)) return { version: 2, accounts: [], keys: [], jwtKeys: [], invites: [] };

    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      return managedStoreSchema.parse(parsed);
    } catch {
      return { version: 2, accounts: [], keys: [], jwtKeys: [], invites: [] };
    }
  }

  private writeStore(store: ManagedStoreFile): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
    writeFileSync(tempPath, JSON.stringify(store, null, 2));
    renameSync(tempPath, this.filePath);
  }

  // ─── JWT key methods ───────────────────────────────────────────────────────

  async createJwtKey(input: CreateManagedJwtKeyInput): Promise<CreatedManagedJwtKey> {
    const store = this.readStore();
    const account = store.accounts.find((entry) => entry.accountId === input.accountId);
    if (!account) throw new Error(`Unknown account: ${input.accountId}`);

    const now = new Date().toISOString();
    const record = createManagedJwtKeyRecord(input, now);

    store.jwtKeys.push(record);
    this.writeStore(store);
    return { record };
  }

  async getJwtKey(keyId: string): Promise<JwtKeyRecord | null> {
    return this.readStore().jwtKeys.find((key) => key.keyId === keyId) ?? null;
  }

  async listJwtKeys(accountId: string): Promise<JwtKeyRecord[]> {
    return this.readStore().jwtKeys.filter((key) => key.accountId === accountId);
  }

  async updateJwtKey(keyId: string, patch: UpdateManagedJwtKeyInput): Promise<JwtKeyRecord | null> {
    const store = this.readStore();
    const index = store.jwtKeys.findIndex((key) => key.keyId === keyId);
    if (index === -1) return null;

    const current = store.jwtKeys[index];
    const updated = jwtKeySchema.parse({
      ...current,
      ...patch,
      publicKey: patch.publicKey ?? current.publicKey,
      updatedAt: new Date().toISOString(),
    });

    store.jwtKeys[index] = updated;
    this.writeStore(store);
    return updated;
  }

  async deleteJwtKey(keyId: string): Promise<boolean> {
    const store = this.readStore();
    const nextKeys = store.jwtKeys.filter((key) => key.keyId !== keyId);
    if (nextKeys.length === store.jwtKeys.length) return false;
    this.writeStore({ ...store, jwtKeys: nextKeys });
    return true;
  }

  async getJwtKeyByKeyId(keyId: string): Promise<JwtKeyRecord | null> {
    return this.getJwtKey(keyId);
  }

  // ─── Invite code methods ───────────────────────────────────────────────────

  async createInvite(input: CreateInviteCodeInput): Promise<CreatedInviteCode> {
    const store = this.readStore();
    const plaintextCode = generateInviteCode();
    const record = createInviteCodeRecord({
      ...input,
      codePrefix: apiKeyPrefix(plaintextCode),
      codeHash: hashApiKeySecret(plaintextCode),
    });

    store.invites.push(record);
    this.writeStore(store);
    return { record, plaintextCode };
  }

  async getInvite(inviteId: string): Promise<InviteCodeRecord | null> {
    return this.readStore().invites.find((invite) => invite.inviteId === inviteId) ?? null;
  }

  async listInvites(): Promise<InviteCodeRecord[]> {
    return this.readStore().invites;
  }

  async getInviteByCodePrefix(prefix: string): Promise<InviteCodeRecord[]> {
    if (!prefix) return [];
    return this.readStore().invites.filter((invite) => invite.codePrefix.startsWith(prefix));
  }

  async updateInvite(inviteId: string, patch: UpdateInviteCodeInput): Promise<InviteCodeRecord | null> {
    const store = this.readStore();
    const index = store.invites.findIndex((invite) => invite.inviteId === inviteId);
    if (index === -1) return null;

    const current = store.invites[index];
    const updated = inviteCodeSchema.parse({
      ...current,
      ...patch,
      updatedAt: nextTimestamp(current.updatedAt),
    });

    store.invites[index] = updated;
    this.writeStore(store);
    return updated;
  }

  async deleteInvite(inviteId: string): Promise<boolean> {
    const store = this.readStore();
    const nextInvites = store.invites.filter((invite) => invite.inviteId !== inviteId);
    if (nextInvites.length === store.invites.length) return false;
    this.writeStore({ ...store, invites: nextInvites });
    return true;
  }

  async redeemInvite(inviteId: string, now = new Date().toISOString()): Promise<RedeemInviteResult> {
    // Synchronous read-modify-write: atomic within a single process, which is
    // the file backend's documented deployment shape.
    const store = this.readStore();
    const index = store.invites.findIndex((invite) => invite.inviteId === inviteId);
    if (index === -1) return { redeemed: false, reason: 'not_found' };

    const invite = store.invites[index];
    if (invite.status !== 'active') return { redeemed: false, reason: 'revoked' };
    if (invite.expiresAt && invite.expiresAt <= now) return { redeemed: false, reason: 'expired' };
    if (invite.redemptions >= invite.maxRedemptions) return { redeemed: false, reason: 'exhausted' };

    const updated = inviteCodeSchema.parse({
      ...invite,
      redemptions: invite.redemptions + 1,
      lastRedeemedAt: now,
      updatedAt: nextTimestamp(invite.updatedAt),
    });
    store.invites[index] = updated;
    this.writeStore(store);
    return { redeemed: true, record: updated };
  }

}

function resolveManagedStorePath(explicitFilePath: string | undefined, env: Record<string, string | undefined>): string {
  if (explicitFilePath?.trim()) return resolve(explicitFilePath);
  if (env.MANAGED_API_KEYS_FILE?.trim()) return resolve(env.MANAGED_API_KEYS_FILE);
  if (env.MANAGED_API_KEYS_DIR?.trim()) return resolve(env.MANAGED_API_KEYS_DIR, DEFAULT_MANAGED_STATE_FILENAME);
  if (env.SANDBOX_STATE_DIR?.trim()) return resolve(env.SANDBOX_STATE_DIR, DEFAULT_MANAGED_STATE_FILENAME);
  return resolve(process.cwd(), DEFAULT_MANAGED_STATE_FILENAME);
}

function nextTimestamp(previous: string): string {
  const now = Date.now();
  const previousTime = Date.parse(previous);
  const next = Number.isFinite(previousTime) ? Math.max(now, previousTime + 1) : now;
  return new Date(next).toISOString();
}