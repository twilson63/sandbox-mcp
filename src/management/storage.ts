import type {
  CreateManagedAccountInput,
  CreateManagedApiKeyInput,
  CreatedManagedApiKey,
  ManagedAccount,
  ManagedApiKeyRecord,
  UpdateManagedAccountInput,
  UpdateManagedApiKeyInput,
  JwtKeyRecord,
  CreateManagedJwtKeyInput,
  CreatedManagedJwtKey,
  UpdateManagedJwtKeyInput,
} from './types.js';

export interface ManagedIdentityStore {
  createAccount(input: CreateManagedAccountInput): Promise<ManagedAccount>;
  getAccount(accountId: string): Promise<ManagedAccount | null>;
  getAccountBySlug(slug: string): Promise<ManagedAccount | null>;
  listAccounts(): Promise<ManagedAccount[]>;
  updateAccount(accountId: string, patch: UpdateManagedAccountInput): Promise<ManagedAccount | null>;
  deleteAccount(accountId: string): Promise<{ deleted: boolean; cascadedKeys: number; cascadedJwtKeys?: number }>;
  createKey(input: CreateManagedApiKeyInput): Promise<CreatedManagedApiKey>;
  getKey(keyId: string): Promise<ManagedApiKeyRecord | null>;
  getKeyBySecret(secret: string): Promise<ManagedApiKeyRecord | null>;
  /**
   * Return all keys whose stored `keyPrefix` starts with `prefix`.
   *
   * Used by the auth path to avoid scanning every key with scrypt: the request
   * secret's prefix narrows the candidate set, then each candidate is verified
   * with a timing-safe scrypt compare. Implementations may use a naive scan
   * (File store) or a prefix index/range scan (LMDB/Postgres).
   */
  getKeyByPrefix(prefix: string): Promise<ManagedApiKeyRecord[]>;
  listKeys(accountId: string): Promise<ManagedApiKeyRecord[]>;
  updateKey(keyId: string, patch: UpdateManagedApiKeyInput): Promise<ManagedApiKeyRecord | null>;
  rotateKey(keyId: string): Promise<CreatedManagedApiKey | null>;
  deleteKey(keyId: string): Promise<boolean>;

  // ─── JWT key management ────────────────────────────────────────────────────

  createJwtKey(input: CreateManagedJwtKeyInput): Promise<CreatedManagedJwtKey>;
  getJwtKey(keyId: string): Promise<JwtKeyRecord | null>;
  listJwtKeys(accountId: string): Promise<JwtKeyRecord[]>;
  updateJwtKey(keyId: string, patch: UpdateManagedJwtKeyInput): Promise<JwtKeyRecord | null>;
  deleteJwtKey(keyId: string): Promise<boolean>;
  getJwtKeyByKeyId(keyId: string): Promise<JwtKeyRecord | null>;
}