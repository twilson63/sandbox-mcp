import { existsSync } from 'node:fs';

import type { SandboxStateStore } from './stateStore.js';
import type { LmdbSandboxStateStore } from './lmdbStateStore.js';
import type { LmdbManagedIdentityStore } from '../management/lmdbStore.js';
import type { PgManagedIdentityStore } from '../management/pgStore.js';
import type { JwtKeyRecord, ManagedApiKeyRecord } from '../management/types.js';
import {
  parseLegacyStateFileFromDisk,
  parseLegacyManagedFileFromDisk,
} from './legacyState.js';

export type PgMigrationSource = {
  stateFilePath?: string;
  managedFilePath?: string;
};

export type PgMigrationResult = {
  skipped: boolean;
  importedSandboxes: number;
  importedAccounts: number;
  importedKeys: number;
  importedJwtKeys: number;
};

/**
 * One-time import of legacy JSON state (file backend) into Postgres, with
 * idempotent behavior: if the target stores already hold any data, the import
 * is skipped so re-running never duplicates.
 *
 * Run on startup when switching `STATE_BACKEND` to `postgres`. Safe for
 * multiple replicas: the skip-if-non-empty check plus `importRaw`'s
 * `ON CONFLICT … DO UPDATE` mean concurrent booting replicas converge without
 * duplicating rows.
 */
export async function importLegacyFilesToPostgres(
  stateStore: SandboxStateStore,
  identityStore: PgManagedIdentityStore,
  source: PgMigrationSource,
): Promise<PgMigrationResult> {
  const existingState = await stateStore.listAll();
  const existingAccounts = await identityStore.listAccounts();
  if (existingState.length > 0 || existingAccounts.length > 0) {
    return { skipped: true, importedSandboxes: 0, importedAccounts: 0, importedKeys: 0, importedJwtKeys: 0 };
  }

  let importedSandboxes = 0;
  if (source.stateFilePath && existsSync(source.stateFilePath)) {
    const normalized = parseLegacyStateFileFromDisk(source.stateFilePath);
    if (normalized) {
      for (const [tenantId, tenant] of Object.entries(normalized.tenants)) {
        for (const [sandboxName, entry] of Object.entries(tenant.sandboxes)) {
          await stateStore.setSandboxId(tenantId, sandboxName, entry.sandboxId);
          importedSandboxes += 1;
        }
      }
    }
  }

  let importedAccounts = 0;
  let importedKeys = 0;
  let importedJwtKeys = 0;
  if (source.managedFilePath && existsSync(source.managedFilePath)) {
    const parsed = parseLegacyManagedFileFromDisk(source.managedFilePath);
    if (parsed) {
      const result = await identityStore.importRaw({ accounts: parsed.accounts, keys: parsed.keys, jwtKeys: parsed.jwtKeys });
      importedAccounts = result.accounts;
      importedKeys = result.keys;
      importedJwtKeys = parsed.jwtKeys.length;
    }
  }

  return { skipped: false, importedSandboxes, importedAccounts, importedKeys, importedJwtKeys };
}

export type LmdbImportSource = {
  stateStore: LmdbSandboxStateStore;
  identityStore: LmdbManagedIdentityStore;
};

/**
 * One-time import of existing LMDB state into Postgres, with idempotent
 * behavior: if the Postgres stores already hold any data, the import is
 * skipped so re-running never duplicates.
 *
 * Closes the missing lmdb -> postgres transition (the plan's cross-cutting
 * "idempotent importer per backend transition" gotcha). Safe for multiple
 * replicas: skip-if-non-empty plus `importRaw`'s `ON CONFLICT … DO UPDATE`
 * converge without duplicating rows.
 */
export async function importLmdbToPostgres(
  pgStateStore: SandboxStateStore,
  pgIdentityStore: PgManagedIdentityStore,
  source: LmdbImportSource,
): Promise<PgMigrationResult> {
  const existingState = await pgStateStore.listAll();
  const existingAccounts = await pgIdentityStore.listAccounts();
  if (existingState.length > 0 || existingAccounts.length > 0) {
    return { skipped: true, importedSandboxes: 0, importedAccounts: 0, importedKeys: 0, importedJwtKeys: 0 };
  }

  let importedSandboxes = 0;
  for (const entry of await source.stateStore.listAll()) {
    await pgStateStore.setSandboxId(entry.tenantId, entry.sandboxName, entry.sandboxId);
    importedSandboxes += 1;
  }

  const accounts = await source.identityStore.listAccounts();
  const keys: ManagedApiKeyRecord[] = [];
  const jwtKeys: JwtKeyRecord[] = [];
  for (const account of accounts) {
    keys.push(...(await source.identityStore.listKeys(account.accountId)));
    jwtKeys.push(...(await source.identityStore.listJwtKeys(account.accountId)));
  }
  const identityResult = await pgIdentityStore.importRaw({ accounts, keys, jwtKeys });

  return {
    skipped: false,
    importedSandboxes,
    importedAccounts: identityResult.accounts,
    importedKeys: identityResult.keys,
    importedJwtKeys: jwtKeys.length,
  };
}
