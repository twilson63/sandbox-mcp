import { existsSync } from 'node:fs';

import type { SandboxStateStore } from './stateStore.js';
import type { PgManagedIdentityStore } from '../management/pgStore.js';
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
    return { skipped: true, importedSandboxes: 0, importedAccounts: 0, importedKeys: 0 };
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
  if (source.managedFilePath && existsSync(source.managedFilePath)) {
    const parsed = parseLegacyManagedFileFromDisk(source.managedFilePath);
    if (parsed) {
      const result = await identityStore.importRaw({ accounts: parsed.accounts, keys: parsed.keys });
      importedAccounts = result.accounts;
      importedKeys = result.keys;
    }
  }

  return { skipped: false, importedSandboxes, importedAccounts, importedKeys };
}