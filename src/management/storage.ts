import type {
  CreateManagedAccountInput,
  CreateManagedApiKeyInput,
  CreatedManagedApiKey,
  ManagedAccount,
  ManagedApiKeyRecord,
  UpdateManagedAccountInput,
  UpdateManagedApiKeyInput,
} from './types.js';

export interface ManagedIdentityStore {
  createAccount(input: CreateManagedAccountInput): Promise<ManagedAccount>;
  getAccount(accountId: string): Promise<ManagedAccount | null>;
  getAccountBySlug(slug: string): Promise<ManagedAccount | null>;
  listAccounts(): Promise<ManagedAccount[]>;
  updateAccount(accountId: string, patch: UpdateManagedAccountInput): Promise<ManagedAccount | null>;
  deleteAccount(accountId: string): Promise<{ deleted: boolean; cascadedKeys: number }>;
  createKey(input: CreateManagedApiKeyInput): Promise<CreatedManagedApiKey>;
  getKey(keyId: string): Promise<ManagedApiKeyRecord | null>;
  getKeyBySecret(secret: string): Promise<ManagedApiKeyRecord | null>;
  listKeys(accountId: string): Promise<ManagedApiKeyRecord[]>;
  updateKey(keyId: string, patch: UpdateManagedApiKeyInput): Promise<ManagedApiKeyRecord | null>;
  rotateKey(keyId: string): Promise<CreatedManagedApiKey | null>;
  deleteKey(keyId: string): Promise<boolean>;
}
