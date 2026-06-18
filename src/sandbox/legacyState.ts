import { readFileSync } from 'node:fs';

import { managedStoreSchema, type ManagedStoreFile } from '../management/types.js';

const DEFAULT_SANDBOX_NAME = 'default';
const LEGACY_DEFAULT_TENANT = 'default';

export type NormalizedSandboxState = {
  version: 2;
  tenants: Record<string, { sandboxes: Record<string, { sandboxId: string }> }>;
};

/**
 * Shared legacy-file parsing for backend migrations (LMDB, Postgres).
 *
 * The sandbox-state file may be:
 *   - legacy singleton `{ sandboxId }`
 *   - v1 multi-tenant `{ version: 1, tenants: { [t]: { sandboxId } } }`
 *   - v2 multi-tenant `{ version: 2, tenants: { [t]: { sandboxes: { [s]: { sandboxId } } } } }`
 *
 * All forms normalize to a v2 `(tenant, sandbox) -> sandboxId` map so any
 * backend importer can iterate entries uniformly.
 */
export function parseLegacyStateFileFromDisk(filePath: string): NormalizedSandboxState | null {
  return parseLegacyStateFileRaw(readFileSync(filePath, 'utf8'));
}

export function parseLegacyStateFileRaw(raw: string): NormalizedSandboxState | null {
  let parsed: { version?: unknown; tenants?: unknown; sandboxId?: unknown };
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (typeof parsed.sandboxId === 'string' && parsed.sandboxId) {
    return {
      version: 2,
      tenants: { [LEGACY_DEFAULT_TENANT]: { sandboxes: { [DEFAULT_SANDBOX_NAME]: { sandboxId: parsed.sandboxId } } } },
    };
  }

  if (parsed.version === 1 && parsed.tenants && typeof parsed.tenants === 'object') {
    const legacy = parsed.tenants as Record<string, { sandboxId?: unknown }>;
    const tenants: NormalizedSandboxState['tenants'] = {};
    for (const [tenantId, value] of Object.entries(legacy)) {
      if (typeof value?.sandboxId === 'string' && value.sandboxId) {
        tenants[tenantId] = { sandboxes: { [DEFAULT_SANDBOX_NAME]: { sandboxId: value.sandboxId } } };
      }
    }
    return { version: 2, tenants };
  }

  if (parsed.version === 2 && parsed.tenants && typeof parsed.tenants === 'object') {
    const rawTenants = parsed.tenants as Record<string, { sandboxes?: Record<string, { sandboxId?: unknown }> }>;
    const tenants: NormalizedSandboxState['tenants'] = {};
    for (const [tenantId, tenant] of Object.entries(rawTenants)) {
      const sandboxes: Record<string, { sandboxId: string }> = {};
      for (const [sandboxName, entry] of Object.entries(tenant?.sandboxes ?? {})) {
        if (typeof entry?.sandboxId === 'string' && entry.sandboxId) {
          sandboxes[sandboxName] = { sandboxId: entry.sandboxId };
        }
      }
      if (Object.keys(sandboxes).length > 0) tenants[tenantId] = { sandboxes };
    }
    return { version: 2, tenants };
  }

  return null;
}

export function parseLegacyManagedFileFromDisk(filePath: string): ManagedStoreFile | null {
  try {
    return managedStoreSchema.parse(JSON.parse(readFileSync(filePath, 'utf8')));
  } catch {
    return null;
  }
}