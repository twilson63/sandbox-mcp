import { resolve } from 'node:path';

import { loadEnv } from '../env.js';
import { createManagedIdentityStore } from '../management/index.js';
import { LmdbManagedIdentityStore } from '../management/lmdbStore.js';
import { PgManagedIdentityStore } from '../management/pgStore.js';
import { getSandboxProvider } from '../sandbox/index.js';
import { importLegacyFilesToLmdb } from '../sandbox/lmdbMigrate.js';
import { importLegacyFilesToPostgres, importLmdbToPostgres } from '../sandbox/pgMigrate.js';
import { LmdbSandboxStateStore } from '../sandbox/lmdbStateStore.js';
import { PgSandboxStateStore } from '../sandbox/pgStateStore.js';
import { closeSharedPgPool, createPgHealthProbe, getSharedPgPool, PgAuditEventStore } from '../pg/index.js';
import { loadApiKeys } from '../server/auth.js';
import { createHttpServer } from '../server/httpServer.js';
import { createSandboxOperations } from '../server/operations.js';
import { defaultLogger, InMemoryTelemetry } from '../server/telemetry.js';

loadEnv();

const env = process.env;
const sandbox = getSandboxProvider();
const operations = createSandboxOperations(sandbox);
const apiKeys = loadApiKeys();
const adminToken = env.ADMIN_TOKEN;
const managementKey = env.SANDBOX_MANAGEMENT_KEY;
const managedIdentityStore = createManagedIdentityStore(env);
const telemetry = new InMemoryTelemetry();
const port = Number(env.PORT ?? 3000);
const host = env.HOST ?? '0.0.0.0';
const SHUTDOWN_DEADLINE_MS = 10_000;

async function maybeMigrateToLmdb() {
  if (env.STATE_BACKEND?.trim() !== 'lmdb') return;
  if (!(managedIdentityStore instanceof LmdbManagedIdentityStore)) return;

  // The provider and this store share the cached LMDB env + named DB
  // (`sandbox-state`), so writes here are visible to the provider's reads.
  const stateStore = new LmdbSandboxStateStore({ env });

  const result = await importLegacyFilesToLmdb(
    stateStore,
    managedIdentityStore,
    {
      stateFilePath: resolveLegacyStateFilePath(env),
      managedFilePath: resolveLegacyManagedFilePath(env),
    },
  );

  if (!result.skipped) {
    defaultLogger({
      level: 'info',
      event: 'lmdb.migration',

      importedSandboxes: result.importedSandboxes,
      importedAccounts: result.importedAccounts,
      importedKeys: result.importedKeys,
      importedJwtKeys: result.importedJwtKeys,
    });
  }
}

async function maybeMigrateToPostgres() {
  if (env.STATE_BACKEND?.trim() !== 'postgres') return;
  if (!(managedIdentityStore instanceof PgManagedIdentityStore)) return;

  // The provider, lock provider, and this store share the cached `pg.Pool`, so
  // writes here are visible to every replica's reads. Self-migration runs on
  // first use; ensureReady is a no-op after the first call.
  const pool = getSharedPgPool(env);
  await managedIdentityStore.ready();
  const stateStore = new PgSandboxStateStore({ pool, autoMigrate: true });

  // Source: legacy JSON files (default) or an existing LMDB store. The lmdb
  // path closes the missing lmdb -> postgres transition for deployments that
  // went file -> lmdb first. Both importers are idempotent (skip if Postgres
  // already holds data), so concurrent booting replicas converge.
  const importSource = env.POSTGRES_IMPORT_SOURCE?.trim().toLowerCase();
  const result =
    importSource === 'lmdb'
      ? await importLmdbToPostgres(stateStore, managedIdentityStore, {
          stateStore: new LmdbSandboxStateStore({ env }),
          identityStore: new LmdbManagedIdentityStore({ env }),
        })
      : await importLegacyFilesToPostgres(stateStore, managedIdentityStore, {
          stateFilePath: resolveLegacyStateFilePath(env),
          managedFilePath: resolveLegacyManagedFilePath(env),
        });

  if (!result.skipped) {
    defaultLogger({
      level: 'info',
      event: 'postgres.migration',
      source: importSource === 'lmdb' ? 'lmdb' : 'file',
      importedSandboxes: result.importedSandboxes,
      importedAccounts: result.importedAccounts,
      importedKeys: result.importedKeys,
      importedJwtKeys: result.importedJwtKeys,
    });
  }
}

function resolveBackendHealthProbe() {
  if (env.STATE_BACKEND?.trim() !== 'postgres') return undefined;
  return createPgHealthProbe(getSharedPgPool(env));
}

function resolveAuditEventStore() {
  // Only Postgres persists audit events today; file/lmdb stay log-only.
  if (env.STATE_BACKEND?.trim() !== 'postgres') return undefined;
  return new PgAuditEventStore({ pool: getSharedPgPool(env) });
}

function resolveLegacyStateFilePath(env: Record<string, string | undefined>): string | undefined {
  const explicit = env.SANDBOX_STATE_FILE?.trim();
  if (explicit) return resolve(explicit);
  const dir = env.SANDBOX_STATE_DIR?.trim();
  return dir ? resolve(dir, 'sandbox-state.json') : undefined;
}

function resolveLegacyManagedFilePath(env: Record<string, string | undefined>): string | undefined {
  const explicit = env.MANAGED_API_KEYS_FILE?.trim();
  if (explicit) return resolve(explicit);
  const dir = env.MANAGED_API_KEYS_DIR?.trim() ?? env.SANDBOX_STATE_DIR?.trim();
  return dir ? resolve(dir, 'managed-api-keys.json') : undefined;
}

async function main() {
  if (apiKeys.length === 0) {
    console.warn('sandbox-mcp warning: no API keys configured yet; only /health will be usable until SANDBOX_API_KEYS or SANDBOX_API_KEYS_JSON is set.');
  }

  await maybeMigrateToLmdb();
  await maybeMigrateToPostgres();

  const auditEventStore = resolveAuditEventStore();
  const server = createHttpServer({
    operations,
    apiKeys,
    adminToken,
    managementKey,
    managedIdentityStore,
    onAuditEvent: (event) => {
      defaultLogger({ level: 'info', event: 'audit.event', transport: 'management', ...event });
      // Fire-and-forget: a persistence failure must never break the audited
      // request, so failures are logged and swallowed.
      if (auditEventStore) {
        void auditEventStore.record(event).catch((error) =>
          defaultLogger({
            level: 'warn',
            event: 'audit.persist_failed',
            transport: 'management',
            requestId: event.requestId,
            error: error instanceof Error ? error.message : 'audit persist failed',
          }),
        );
      }
    },
    telemetry,
    logger: defaultLogger,
    healthProbe: resolveBackendHealthProbe(),
  });
  server.listen(port, host, () => {
    console.log(`sandbox-mcp HTTP server listening on http://${host}:${port}`);
  });

  // Render (and any container platform) sends SIGTERM on deploy/restart:
  // stop accepting, let in-flight requests finish, drain the pg pool, then
  // exit 0. A hard deadline guarantees the process never hangs on a stuck
  // connection or long-lived MCP stream.
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    defaultLogger({ level: 'info', event: 'server.shutdown', signal });
    const deadline = setTimeout(() => {
      // Long-lived MCP/SSE streams are not closed by closeIdleConnections();
      // force-close them at the deadline. This is still an orderly shutdown,
      // not a crash, so exit 0.
      defaultLogger({ level: 'warn', event: 'server.shutdown_deadline_exceeded', signal });
      server.closeAllConnections();
      void closeSharedPgPool()
        .catch(() => undefined)
        .finally(() => process.exit(0));
    }, SHUTDOWN_DEADLINE_MS);
    deadline.unref();
    server.closeIdleConnections();
    server.close(() => {
      void closeSharedPgPool()
        .catch(() => undefined)
        .finally(() => process.exit(0));
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((error) => {
  console.error('http-server error:', error);
  process.exit(1);
});