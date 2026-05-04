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

export type HttpServerOptions = {
  operations: SandboxOperations;
  apiKeys: ApiKeyRecord[];
  managementKey?: string;
  managedIdentityStore?: ManagedIdentityStore;
  onAuditEvent?: (event: AuditEvent) => void;
  telemetry?: InMemoryTelemetry;
  logger?: (event: LogEvent) => void;
};

class ServiceUnavailableError extends Error {}
class BadRequestError extends Error {}

export function createHttpServer(options: HttpServerOptions): Server {
  const { operations, apiKeys } = options;
  const telemetry = options.telemetry ?? new InMemoryTelemetry();
  const logger = options.logger ?? defaultLogger;
  const isConfigured = apiKeys.length > 0 || !!options.managedIdentityStore;
  const mcpHandler = createMcpHttpHandler({ operations, apiKeys, managedIdentityStore: options.managedIdentityStore, telemetry, logger });
  const managementHandler = createManagementApiHandler({
    managementKey: options.managementKey,
    store: options.managedIdentityStore,
    onAuditEvent: options.onAuditEvent,
    telemetry,
    logger,
  });

  const routes: Record<string, { scopes?: Scope[]; handler: (body: any, context: SandboxTenantContext) => Promise<unknown> }> = {
    'GET /health': { handler: async () => ({ ok: true, configured: isConfigured, auth: { apiKeysConfigured: apiKeys.length } }) },
    'GET /metrics': { handler: async () => telemetry.getSnapshot() },
    'GET /sandbox/status': { scopes: ['read'], handler: async (_body, context) => await operations.status(context) },
    'POST /sandbox/start': { scopes: ['write'], handler: async (_body, context) => await operations.start(context) },
    'POST /sandbox/reset': { scopes: ['write'], handler: async (_body, context) => await operations.reset(context) },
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

      if (url.pathname.startsWith('/management/')) {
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

  const body = method === 'GET' ? undefined : await readJsonBody(request);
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

function requireString(body: any, key: string): string {
  if (!body || typeof body !== 'object' || typeof body[key] !== 'string' || !body[key].trim()) {
    throw new BadRequestError(`Request body must include a non-empty string ${key}`);
  }

  return body[key];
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

function optionalPositiveInt(body: any, key: string): number | undefined {
  if (!body || typeof body !== 'object' || body[key] == null) return undefined;
  if (typeof body[key] !== 'number' || !Number.isInteger(body[key]) || body[key] <= 0) {
    throw new BadRequestError(`Request body field ${key} must be a positive integer`);
  }

  return body[key];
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
