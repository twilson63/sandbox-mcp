import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import type { ManagedIdentityStore } from '../management/storage.js';
import type { SandboxTenantContext } from '../sandbox/types.js';
import { authenticateSandboxRequest, type ApiKeyRecord } from './auth.js';
import { ForbiddenError, requireScopes, type Scope } from './authorization.js';
import { createMcpHttpHandler } from './httpMcp.js';
import { createManagementApiHandler, type AuditEvent } from './managementApi.js';
import type { SandboxOperations } from './operations.js';
import { defaultLogger, InMemoryTelemetry, type LogEvent } from './telemetry.js';
import { BadRequestError, optionalEncoding, optionalPositiveInt, optionalString, requireFilePushArray, requireString, requireStringArray } from './validation.js';

export type HttpServerOptions = {
  operations: SandboxOperations;
  apiKeys: ApiKeyRecord[];
  /** Preferred control-plane bearer token. Falls back to managementKey for backwards compatibility. */
  adminToken?: string;
  managementKey?: string;
  managedIdentityStore?: ManagedIdentityStore;
  onAuditEvent?: (event: AuditEvent) => void;
  telemetry?: InMemoryTelemetry;
  logger?: (event: LogEvent) => void;
  /** Optional backend reachability probe surfaced on GET /health. */
  healthProbe?: () => Promise<{ backend: string; ok: boolean; error?: string }>;
};

class ServiceUnavailableError extends Error {}

async function probeBackend(
  healthProbe: (() => Promise<{ backend: string; ok: boolean; error?: string }>) | undefined,
): Promise<{ backend: string; ok: boolean; error?: string } | null> {
  if (!healthProbe) return null;
  try {
    return await healthProbe();
  } catch (error) {
    return { backend: 'unknown', ok: false, error: error instanceof Error ? error.message : 'health probe failed' };
  }
}

export function createHttpServer(options: HttpServerOptions): Server {
  const { operations, apiKeys } = options;
  const telemetry = options.telemetry ?? new InMemoryTelemetry();
  const logger = options.logger ?? defaultLogger;
  const isConfigured = apiKeys.length > 0 || !!options.managedIdentityStore;
  const mcpHandler = createMcpHttpHandler({ operations, apiKeys, managedIdentityStore: options.managedIdentityStore, telemetry, logger });
  const managementHandler = createManagementApiHandler({
    managementKey: options.adminToken?.trim() ? options.adminToken : options.managementKey,
    store: options.managedIdentityStore,
    onAuditEvent: options.onAuditEvent,
    telemetry,
    logger,
  });

  const routes: Record<string, { scopes?: Scope[]; handler: (body: any, context: SandboxTenantContext) => Promise<unknown> }> = {
    'GET /health': { handler: async () => ({ ok: true, configured: isConfigured, commit: process.env.BUILD_COMMIT ?? process.env.RENDER_GIT_COMMIT ?? 'unknown', auth: { apiKeysConfigured: apiKeys.length }, backend: await probeBackend(options.healthProbe) }) },
    'GET /metrics': { handler: async () => telemetry.getSnapshot() },
    'GET /sandbox/status': { scopes: ['read'], handler: async (_body, context) => await operations.status(context) },
    'GET /sandbox/snapshots': { scopes: ['read'], handler: async (_body, context) => await operations.listSnapshots(context) },
    'GET /sandbox/checkpoints': { scopes: ['read'], handler: async (body, context) => await operations.listCheckpoints({ sandbox: optionalString(body, 'sandbox') }, context) },
    'POST /sandbox/start': { scopes: ['write'], handler: async (body, context) => await operations.start({ snapshot: optionalString(body, 'snapshot') }, context) },
    'POST /sandbox/checkpoints': { scopes: ['write'], handler: async (body, context) => await operations.createCheckpoint({ sandbox: optionalString(body, 'sandbox'), name: optionalString(body, 'name'), description: optionalString(body, 'description'), timeoutSeconds: optionalPositiveInt(body, 'timeoutSeconds') }, context) },
    'POST /sandbox/resume': { scopes: ['write'], handler: async (body, context) => await operations.resumeCheckpoint({ checkpointId: requireString(body, 'checkpointId'), sandbox: requireString(body, 'sandbox') }, context) },
    'POST /sandbox/reset': { scopes: ['write'], handler: async (_body, context) => await operations.reset(context) },
    'POST /sandbox/destroy': { scopes: ['write'], handler: async (_body, context) => await operations.destroy(context) },
    'POST /sandbox/archive': { scopes: ['write'], handler: async (_body, context) => await operations.archive(context) },
    'POST /sandbox/list-files': { scopes: ['read'], handler: async (body, context) => await operations.listFiles(body ?? {}, context) },
    'POST /sandbox/read-file': { scopes: ['read'], handler: async (body, context) => await operations.readFile({ path: requireString(body, 'path') }, context) },
    'POST /sandbox/write-file': {
      scopes: ['write'],
      handler: async (body, context) =>
        await operations.writeFile(
          {
            path: requireString(body, 'path'),
            content: requireString(body, 'content'),
          },
          context,
        ),
    },
    'POST /sandbox/pull-files': {
      scopes: ['read'],
      handler: async (body, context) => await operations.pullFiles({ paths: requireStringArray(body, 'paths'), encoding: optionalEncoding(body, 'encoding') }, context),
    },
    'POST /sandbox/push-files': {
      scopes: ['write'],
      handler: async (body, context) => await operations.pushFiles({ files: requireFilePushArray(body, 'files') }, context),
    },
    'POST /sandbox/run-command': {
      scopes: ['exec'],
      handler: async (body, context) => await operations.runCommand({ command: requireString(body, 'command') }, context),
    },
    'POST /sandbox/run-app': { scopes: ['exec'], handler: async (_body, context) => await operations.runApp(context) },
    'POST /sandbox/preview': {
      scopes: ['read'],
      handler: async (body, context) => await operations.preview({ port: optionalPositiveInt(body, 'port') }, context),
    },
  };

  return createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    try {
      if (url.pathname === '/mcp') {
        await mcpHandler(request, response);
        return;
      }

      if (url.pathname.startsWith('/management/') || url.pathname.startsWith('/admin/')) {
        if (await managementHandler(request, response)) return;
      }

      await handleRequest(request, response, routes, apiKeys, options.managedIdentityStore, telemetry, logger);
    } catch (error) {
      const requestId = readHeader(request, 'x-request-id') ?? randomUUID();
      const statusCode = error instanceof BadRequestError ? 400 : error instanceof ForbiddenError ? 403 : error instanceof ServiceUnavailableError ? 503 : 500;
      telemetry.recordRestRequest(statusCode);
      logger({ level: statusCode >= 500 ? 'error' : 'warn', event: 'rest.request_completed', transport: 'rest', requestId, route: `${request.method ?? 'GET'} ${url.pathname}`, statusCode, outcome: statusCode === 403 ? 'forbidden' : 'error', error: error instanceof Error ? error.message : 'Internal server error' });
      sendJson(response, statusCode, {
        error: error instanceof Error ? error.message : 'Internal server error',
      });
    }
  });
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  routes: Record<string, { scopes?: Scope[]; handler: (body: any, context: SandboxTenantContext) => Promise<unknown> }>,
  apiKeys: ApiKeyRecord[],
  managedIdentityStore: ManagedIdentityStore | undefined,
  telemetry: InMemoryTelemetry,
  logger: (event: LogEvent) => void,
) {
  const started = Date.now();
  const requestId = readHeader(request, 'x-request-id') ?? randomUUID();
  response.setHeader('X-Request-Id', requestId);
  const method = request.method ?? 'GET';
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
  const routeKey = `${method} ${url.pathname}`;
  const route = routes[routeKey];

  if (!route) {
    telemetry.recordRestRequest(404);
    logger({ level: 'warn', event: 'rest.request_completed', transport: 'rest', requestId, route: routeKey, statusCode: 404, outcome: 'error', durationMs: Date.now() - started, error: 'Not found' });
    sendJson(response, 404, { error: 'Not found' });
    return;
  }

  let context: SandboxTenantContext = { tenantId: 'default', sandboxName: 'default' };

  if (routeKey !== 'GET /health' && routeKey !== 'GET /metrics') {
    if (apiKeys.length === 0 && !managedIdentityStore) {
      throw new ServiceUnavailableError('Server not configured yet. Set SANDBOX_API_KEYS or SANDBOX_API_KEYS_JSON and redeploy.');
    }

    const auth = await authenticateSandboxRequest(request.headers.authorization, apiKeys, managedIdentityStore);
    if (!auth.ok) {
      telemetry.recordRestAuthFailure();
      response.setHeader('WWW-Authenticate', 'Bearer');
      logger({ level: 'warn', event: 'rest.auth_failed', transport: 'rest', requestId, route: routeKey, statusCode: auth.status, outcome: 'unauthorized', durationMs: Date.now() - started, error: auth.error });
      sendJson(response, auth.status, { error: auth.error });
      return;
    }

    requireScopes(auth.apiKey.scopes, route.scopes ?? [], routeKey);
    response.setHeader('X-Authenticated-Client', auth.apiKey.name);
    context = { tenantId: auth.apiKey.name, sandboxName: 'default', capabilities: auth.apiKey.capabilities };
  }

  const body = method === 'GET' ? Object.fromEntries(url.searchParams.entries()) : await readJsonBody(request);
  if (routeKey !== 'GET /health' && routeKey !== 'GET /metrics') {
    context = { ...context, sandboxName: resolveSandboxName(method, url, body) };
  }

  const result = await route.handler(body, context);
  telemetry.recordRestRequest(200);
  logger({ level: 'info', event: 'rest.request_completed', transport: 'rest', requestId, route: routeKey, tenantId: context.tenantId !== 'default' || routeKey.startsWith('POST /sandbox') || routeKey === 'GET /sandbox/status' ? context.tenantId : undefined, sandboxName: context.sandboxName, statusCode: 200, outcome: 'success', durationMs: Date.now() - started });
  sendJson(response, 200, result);
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  if (chunks.length === 0) return undefined;

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return undefined;

  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequestError('Request body must be valid JSON');
  }
}

function resolveSandboxName(method: string, url: URL, body: any): string {
  if (method === 'GET') {
    const fromQuery = url.searchParams.get('sandbox');
    return fromQuery?.trim() || 'default';
  }

  return body && typeof body === 'object' && typeof body.sandbox === 'string' && body.sandbox.trim()
    ? body.sandbox.trim()
    : 'default';
}

function readHeader(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown) {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(payload, null, 2));
}
