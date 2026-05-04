import { loadEnv } from '../env.js';
import { FileManagedIdentityStore } from '../management/index.js';
import { getSandboxProvider } from '../sandbox/index.js';
import { loadApiKeys } from '../server/auth.js';
import { createHttpServer } from '../server/httpServer.js';
import { createSandboxOperations } from '../server/operations.js';
import { defaultLogger, InMemoryTelemetry } from '../server/telemetry.js';

loadEnv();

const sandbox = getSandboxProvider();
const operations = createSandboxOperations(sandbox);
const apiKeys = loadApiKeys();
const managementKey = process.env.SANDBOX_MANAGEMENT_KEY;
const managedIdentityStore = new FileManagedIdentityStore({ env: process.env });
const telemetry = new InMemoryTelemetry();
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';

async function main() {
  if (apiKeys.length === 0) {
    console.warn('sandbox-mcp warning: no API keys configured yet; only /health will be usable until SANDBOX_API_KEYS or SANDBOX_API_KEYS_JSON is set.');
  }

  const server = createHttpServer({
    operations,
    apiKeys,
    managementKey,
    managedIdentityStore,
    onAuditEvent: (event) => defaultLogger({ level: 'info', event: 'audit.event', transport: 'management', ...event }),
    telemetry,
    logger: defaultLogger,
  });
  server.listen(port, host, () => {
    console.log(`sandbox-mcp HTTP server listening on http://${host}:${port}`);
  });
}

main().catch((error) => {
  console.error('http-server error:', error);
  process.exit(1);
});
