import { existsSync } from 'node:fs';

import type { SandboxStateStore } from './stateStore.js';
import type { LmdbManagedIdentityStore } from '../management/lmdbStore.js';
import {
  parseLegacyStateFileFromDisk,
  parseLegacyManagedFileFromDisk,
  type NormalizedSandboxState,
} from './legacyState.js';

export type MigrationSource = {
  stateFilePath?: string;
  managedFilePath?: string;
};

export type MigrationResult = {
  skipped: boolean;
  importedSandboxes: number;
  importedAccounts: number;
  importedKeys: number;
  importedJwtKeys: number;
};

/**
 * One-time import of legacy JSON state (file backend) into LMDB, with
 * idempotent behavior: if the target stores already hold any data, the import
 * is skipped so re-running never duplicates.
 *
 * Single-node, run on startup when switching `STATE_BACKEND` to `lmdb`. The
 * sandbox-state file may be legacy singleton `{ sandboxId }`, v1, or v2; all
 * are normalized to v2 `(tenant, sandbox) -> sandboxId` entries. Managed
 * account/key records are imported verbatim so existing secrets keep working.
 */
export async function importLegacyFilesToLmdb(
  stateStore: SandboxStateStore,
  identityStore: LmdbManagedIdentityStore,
  source: MigrationSource,
): Promise<MigrationResult> {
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
