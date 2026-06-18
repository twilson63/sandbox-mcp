import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import type { SandboxStateEntry, SandboxStateStore } from './stateStore.js';

const DEFAULT_STATE_FILENAME = 'sandbox-state.json';
const DEFAULT_SANDBOX_NAME = 'default';
const LEGACY_DEFAULT_TENANT = 'default';

type PersistedStateV2 = {
  version: 2;
  tenants: Record<string, { sandboxes: Record<string, { sandboxId: string }> }>;
};

type PersistedStateV1 = {
  version: 1;
  tenants: Record<string, { sandboxId: string }>;
};

type PersistedState = PersistedStateV2;

export type FileSandboxStateStoreOptions = {
  filePath?: string;
  env?: Record<string, string | undefined>;
};

/**
 * Default `SandboxStateStore` adapter: a JSON state file.
 *
 * Reproduces the exact on-disk format the provider used to own directly
 * (v2 multi-tenant, plus legacy singleton `{ sandboxId }` and v1 migration on
 * load). The in-memory `Map` is the authoritative read view; every mutation
 * rewrites the whole file (byte-compatible with the previous provider logic).
 *
 * Single-node only. LMDB/Postgres adapters replace this for scale.
 */
export class FileSandboxStateStore implements SandboxStateStore {
  private readonly entries = new Map<string, string>();
  private readonly stateFilePath: string | null;

  constructor(options: FileSandboxStateStoreOptions = {}) {
    const env = options.env ?? process.env;
    this.stateFilePath = resolveStateFilePath(options.filePath, env);
    this.loadFromDisk();
  }

  async getSandboxId(tenantId: string, sandboxName: string): Promise<string | null> {
    return this.entries.get(stateKey(tenantId, sandboxName)) ?? null;
  }

  async setSandboxId(tenantId: string, sandboxName: string, sandboxId: string): Promise<void> {
    this.entries.set(stateKey(tenantId, sandboxName), sandboxId);
    this.persist();
  }

  async clear(tenantId: string, sandboxName: string): Promise<void> {
    this.entries.delete(stateKey(tenantId, sandboxName));
    this.persist();
  }

  async countTenantSandboxes(tenantId: string): Promise<number> {
    let count = 0;
    const prefix = `${tenantId}:`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) count += 1;
    }
    return count;
  }

  async listAll(): Promise<SandboxStateEntry[]> {
    return [...this.entries.entries()].map((entry) => {
      const [tenantId, sandboxName] = entry[0].split(':', 2);
      return { tenantId, sandboxName, sandboxId: entry[1] };
    });
  }

  private loadFromDisk(): void {
    const state = this.readPersistedState();
    if (!state) return;

    for (const [tenantId, tenantState] of Object.entries(state.tenants)) {
      for (const [sandboxName, entry] of Object.entries(tenantState.sandboxes)) {
        this.entries.set(`${tenantId}:${sandboxName}`, entry.sandboxId);
      }
    }

    // Re-write as v2 so legacy singleton / v1 files migrate on first load,
    // matching the previous provider behavior.
    this.writePersistedState(state);
  }

  private persist(): void {
    if (!this.stateFilePath) return;

    const tenants: PersistedState['tenants'] = {};
    for (const [key, sandboxId] of this.entries.entries()) {
      const [tenantId, sandboxName] = key.split(':', 2);
      tenants[tenantId] ??= { sandboxes: {} };
      tenants[tenantId].sandboxes[sandboxName] = { sandboxId };
    }

    if (Object.keys(tenants).length === 0) {
      if (existsSync(this.stateFilePath)) rmSync(this.stateFilePath, { force: true });
      return;
    }

    this.writePersistedState({ version: 2, tenants });
  }

  private readPersistedState(): PersistedState | null {
    if (!this.stateFilePath || !existsSync(this.stateFilePath)) return null;

    try {
      const raw = readFileSync(this.stateFilePath, 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown; tenants?: unknown; sandboxId?: unknown };

      if (typeof parsed.sandboxId === 'string' && parsed.sandboxId) {
        return {
          version: 2,
          tenants: {
            [LEGACY_DEFAULT_TENANT]: {
              sandboxes: {
                [DEFAULT_SANDBOX_NAME]: { sandboxId: parsed.sandboxId },
              },
            },
          },
        };
      }

      if (parsed.version === 1 && parsed.tenants && typeof parsed.tenants === 'object') {
        const legacyTenants = parsed.tenants as PersistedStateV1['tenants'];
        return {
          version: 2,
          tenants: Object.fromEntries(
            Object.entries(legacyTenants)
              .filter(([, value]) => typeof value?.sandboxId === 'string' && !!value.sandboxId)
              .map(([tenantId, value]) => [tenantId, { sandboxes: { [DEFAULT_SANDBOX_NAME]: { sandboxId: value.sandboxId } } }]),
          ),
        };
      }

      if (parsed.version === 2 && parsed.tenants && typeof parsed.tenants === 'object') {
        const tenants = Object.fromEntries(
          Object.entries(parsed.tenants as Record<string, unknown>).map(([tenantId, tenantValue]) => {
            const sandboxes = Object.fromEntries(
              Object.entries(((tenantValue as { sandboxes?: unknown })?.sandboxes as Record<string, unknown>) ?? {})
                .map(([sandboxName, sandboxValue]) => {
                  const sandboxId = typeof (sandboxValue as { sandboxId?: unknown })?.sandboxId === 'string'
                    ? (sandboxValue as { sandboxId: string }).sandboxId
                    : null;
                  return sandboxId ? [sandboxName, { sandboxId }] : [sandboxName, null];
                })
                .filter((entry): entry is [string, { sandboxId: string }] => entry[1] !== null),
            );
            return [tenantId, { sandboxes }];
          }),
        );
        return { version: 2, tenants };
      }

      return null;
    } catch {
      return null;
    }
  }

  private writePersistedState(state: PersistedState): void {
    if (!this.stateFilePath) return;
    mkdirSync(dirname(this.stateFilePath), { recursive: true });
    writeFileSync(this.stateFilePath, JSON.stringify(state, null, 2));
  }
}

function stateKey(tenantId: string, sandboxName: string): string {
  return `${tenantId}:${sandboxName}`;
}

function resolveStateFilePath(explicitFile: string | undefined, env: Record<string, string | undefined>): string | null {
  if (explicitFile?.trim()) return resolve(explicitFile);
  const explicitEnvFile = env.SANDBOX_STATE_FILE?.trim();
  if (explicitEnvFile) return resolve(explicitEnvFile);
  const stateDir = env.SANDBOX_STATE_DIR?.trim();
  return stateDir ? resolve(stateDir, DEFAULT_STATE_FILENAME) : null;
}