import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import type { ManagedIdentityStore } from '../management/storage.js';
import type { SandboxTenantContext } from '../sandbox/types.js';
import { createAdminUiHandler, isAdminUiPath } from './adminUi.js';
import { authenticateManagementKey, authenticateSandboxRequest, type ApiKeyRecord } from './auth.js';
import { clientKey, resolveRateLimiterFromEnv, resolveTrustProxy, type AuthFailureRateLimiter } from './rateLimit.js';
import { ForbiddenError, requireScopes, type Scope } from './authorization.js';
import { createMcpHttpHandler } from './httpMcp.js';
import { createManagementApiHandler, type AuditEvent } from './managementApi.js';
import { createSignupHandler, createSignupRateLimiterFromEnv, resolveSignupConfigFromEnv } from './signup.js';
import { createSignupUiHandler } from './signupUi.js';
import type { CapabilitySet } from '../management/types.js';
import type { SandboxOperations } from './operations.js';
import { defaultLogger, InMemoryTelemetry, type LogEvent } from './telemetry.js';
import {
  BadRequestError,
  DEFAULT_MAX_BODY_BYTES,
  MAX_COMMAND_LENGTH,
  MAX_PATH_LENGTH,
  PayloadTooLargeError,
  optionalEncoding,
  optionalPositiveInt,
  optionalString,
  parseSandboxEnvHeaders,
  readJsonBody,
  requireFilePushArray,
  requireString,
  requireStringArray,
  resolveMaxBodyBytes,
  SANDBOX_MAX_HEADER_BYTES,
} from './validation.js';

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
  /** Override the auth-failure rate limiter (tests). */
  rateLimiter?: AuthFailureRateLimiter;
  /** Self-serve signup overrides (tests); defaults resolve from SIGNUP_* env. */
  signup?: {
    enabled?: boolean;
    defaultCapabilities?: CapabilitySet;
    rateLimiter?: AuthFailureRateLimiter;
  };
};

class ServiceUnavailableError extends Error {}

async function probeBackend(
  healthProbe: (() => Promise<{ backend: string; ok: boolean; error?: string }>) | undefined,
): Promise<{ backend: string; ok: boolean } | null> {
  if (!healthProbe) return null;
  // Raw probe error strings can leak infra details (hosts, drivers) to
  // unauthenticated callers; /health only reports the boolean.
  try {
    const result = await healthProbe();
    return { backend: result.backend, ok: result.ok };
  } catch {
    return { backend: 'unknown', ok: false };
  }
}

export function createHttpServer(options: HttpServerOptions): Server {
  const { operations, apiKeys } = options;
  const telemetry = options.telemetry ?? new InMemoryTelemetry();
  const logger = options.logger ?? defaultLogger;
  const isConfigured = apiKeys.length > 0 || !!options.managedIdentityStore;
  const maxBodyBytes = resolveMaxBodyBytes(process.env.SANDBOX_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES);
  const managementKey = options.adminToken?.trim() ? options.adminToken : options.managementKey;
  const rateLimiter = options.rateLimiter ?? resolveRateLimiterFromEnv();
  const trustProxy = resolveTrustProxy();
  const adminUiHandler = createAdminUiHandler({ enabled: !!managementKey?.trim() });
  const mcpHandler = createMcpHttpHandler({ operations, apiKeys, managedIdentityStore: options.managedIdentityStore, telemetry, logger, rateLimiter, trustProxy });
  const managementHandler = createManagementApiHandler({
    managementKey,
    store: options.managedIdentityStore,
    onAuditEvent: options.onAuditEvent,
    telemetry,
    logger,
    rateLimiter,
    trustProxy,
  });
  const signupEnv = resolveSignupConfigFromEnv();
  const signupEnabled = options.signup?.enabled ?? signupEnv.enabled;
  const signupUiHandler = createSignupUiHandler();
  const signupHandler = createSignupHandler({
    enabled: signupEnabled,
    defaultCapabilities: options.signup?.defaultCapabilities ?? signupEnv.defaultCapabilities,
    store: options.managedIdentityStore,
    onAuditEvent: options.onAuditEvent,
    telemetry,
    logger,
    // Dedicated budget: signup failures must never lock a NAT-shared client
    // out of data-plane/management auth, or vice versa.
    rateLimiter: options.signup?.rateLimiter ?? createSignupRateLimiterFromEnv(),
    trustProxy,
  });

  const routes: Record<string, { scopes?: Scope[]; handler: (body: any, context: SandboxTenantContext) => Promise<unknown> }> = {
    'GET /health': { handler: async () => ({ ok: true, configured: isConfigured, commit: process.env.BUILD_COMMIT ?? process.env.RENDER_GIT_COMMIT ?? 'unknown', auth: { apiKeysConfigured: apiKeys.length }, backend: await probeBackend(options.healthProbe) }) },
    'GET /sandbox/status': { scopes: ['read'], handler: async (_body, context) => await operations.status(context) },
    'GET /sandbox/snapshots': { scopes: ['read'], handler: async (_body, context) => await operations.listSnapshots(context) },
    'GET /sandbox/checkpoints': { scopes: ['read'], handler: async (body, context) => await operations.listCheckpoints({ sandbox: optionalString(body, 'sandbox') }, context) },
    'POST /sandbox/start': { scopes: ['write'], handler: async (body, context) => await operations.start({ snapshot: optionalString(body, 'snapshot') }, context) },
    'POST /sandbox/checkpoints': { scopes: ['write'], handler: async (body, context) => await operations.createCheckpoint({ sandbox: optionalString(body, 'sandbox'), name: optionalString(body, 'name'), description: optionalString(body, 'description', MAX_PATH_LENGTH), timeoutSeconds: optionalPositiveInt(body, 'timeoutSeconds') }, context) },
    'POST /sandbox/resume': { scopes: ['write'], handler: async (body, context) => await operations.resumeCheckpoint({ checkpointId: requireString(body, 'checkpointId', 256), sandbox: requireString(body, 'sandbox', 256) }, context) },
    'POST /sandbox/reset': { scopes: ['write'], handler: async (_body, context) => await operations.reset(context) },
    'POST /sandbox/destroy': { scopes: ['write'], handler: async (_body, context) => await operations.destroy(context) },
    'POST /sandbox/archive': { scopes: ['write'], handler: async (_body, context) => await operations.archive(context) },
    'POST /sandbox/list-files': { scopes: ['read'], handler: async (body, context) => await operations.listFiles(body ?? {}, context) },
    'POST /sandbox/read-file': { scopes: ['read'], handler: async (body, context) => await operations.readFile({ path: requireString(body, 'path', MAX_PATH_LENGTH) }, context) },
    'POST /sandbox/write-file': {
      scopes: ['write'],
      handler: async (body, context) =>
        await operations.writeFile(
          {
            path: requireString(body, 'path', MAX_PATH_LENGTH),
            // content is bounded by the (env-overridable) body cap, not the
            // compile-time default.
            content: requireString(body, 'content', maxBodyBytes),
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
      handler: async (body, context) => await operations.runCommand({ command: requireString(body, 'command', MAX_COMMAND_LENGTH) }, context),
    },
    'POST /sandbox/run-app': { scopes: ['exec'], handler: async (_body, context) => await operations.runApp(context) },
    'POST /sandbox/preview': {
      scopes: ['read'],
      handler: async (body, context) => await operations.preview({ port: optionalPositiveInt(body, 'port') }, context),
    },
  };

  // Raise the per-request header ceiling (Node default 16 KiB) so the
  // X-Sandbox-Env-* value/total caps in validation.ts are actually reachable
  // — otherwise the parser rejects an oversized header before our validation
  // and callers passing several secrets hit a confusing 431.
  return createServer({ maxHeaderSize: SANDBOX_MAX_HEADER_BYTES }, async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    try {
      if (url.pathname === '/mcp') {
        await mcpHandler(request, response);
        return;
      }

      if (url.pathname === '/metrics') {
        // Telemetry (auth-failure counts, route stats) is operator data:
        // require the management bearer rather than exposing it publicly.
        // Guess attempts here count against the same throttle as
        // /management/* — otherwise this endpoint is an unthrottled oracle
        // for the root credential.
        const client = clientKey(request, trustProxy);
        const throttle = rateLimiter.check(client);
        if (throttle.throttled) {
          response.setHeader('Retry-After', String(throttle.retryAfterSeconds));
          sendJson(response, 429, { error: 'Too many failed authentication attempts. Retry later.' });
          return;
        }
        const auth = authenticateManagementKey(request.headers.authorization, managementKey);
        if (!auth.ok) {
          if (auth.status === 401) rateLimiter.recordFailure(client);
          telemetry.recordManagementAuthFailure();
          response.setHeader('WWW-Authenticate', 'Bearer');
          sendJson(response, auth.status, { error: auth.error });
          return;
        }
        sendJson(response, 200, telemetry.getSnapshot());
        return;
      }

      // Must dispatch before the management handler: everything else under
      // /admin/* is auth-walled, and the static panel must stay reachable.
      if (isAdminUiPath(url.pathname)) {
        adminUiHandler(request.method ?? 'GET', url.pathname, response);
        return;
      }

      if (url.pathname.startsWith('/management/') || url.pathname.startsWith('/admin/')) {
        if (await managementHandler(request, response)) return;
      }

      // Public signup: only ever claims /signup* and only when the flag is
      // on; otherwise the request falls through to the ordinary 404 below
      // (no auth wall involved, no store access). GET/HEAD serve the static
      // page; POST (and 405s) go to the API handler.
      if (url.pathname === '/signup' || url.pathname.startsWith('/signup/')) {
        const method = request.method ?? 'GET';
        if (signupEnabled && (method === 'GET' || method === 'HEAD')) {
          signupUiHandler(method, url.pathname, response);
          return;
        }
        if (await signupHandler(request, response)) return;
      }

      await handleRequest(request, response, routes, apiKeys, options.managedIdentityStore, telemetry, logger, maxBodyBytes, rateLimiter, trustProxy);
    } catch (error) {
      const requestId = readHeader(request, 'x-request-id') ?? randomUUID();
      const statusCode = error instanceof BadRequestError ? 400 : error instanceof ForbiddenError ? 403 : error instanceof PayloadTooLargeError ? 413 : error instanceof ServiceUnavailableError ? 503 : 500;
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
  maxBodyBytes: number,
  rateLimiter: AuthFailureRateLimiter,
  trustProxy: boolean,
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

  if (routeKey !== 'GET /health') {
    if (apiKeys.length === 0 && !managedIdentityStore) {
      throw new ServiceUnavailableError('Server not configured yet. Set SANDBOX_API_KEYS or SANDBOX_API_KEYS_JSON and redeploy.');
    }

    const client = clientKey(request, trustProxy);
    const throttle = rateLimiter.check(client);
    if (throttle.throttled) {
      telemetry.recordRestRequest(429);
      response.setHeader('Retry-After', String(throttle.retryAfterSeconds));
      logger({ level: 'warn', event: 'rest.rate_limited', transport: 'rest', requestId, route: routeKey, statusCode: 429, outcome: 'rate_limited', durationMs: Date.now() - started });
      sendJson(response, 429, { error: 'Too many failed authentication attempts. Retry later.' });
      return;
    }

    const auth = await authenticateSandboxRequest(request.headers.authorization, apiKeys, managedIdentityStore);
    if (!auth.ok) {
      if (auth.status === 401) rateLimiter.recordFailure(client);
      telemetry.recordRestAuthFailure();
      response.setHeader('WWW-Authenticate', 'Bearer');
      logger({ level: 'warn', event: 'rest.auth_failed', transport: 'rest', requestId, route: routeKey, statusCode: auth.status, outcome: 'unauthorized', durationMs: Date.now() - started, error: auth.error });
      sendJson(response, auth.status, { error: auth.error });
      return;
    }

    requireScopes(auth.apiKey.scopes, route.scopes ?? [], routeKey);
    response.setHeader('X-Authenticated-Client', auth.apiKey.name);
    // Per-request env from X-Sandbox-Env-* headers (secrets). Parsed from
    // rawHeaders so duplicate/case-variant names are detectable; throws
    // BadRequestError → 400 on any violation. Only run-command/run-app consume
    // it (provider), but we validate here so bad env always 400s. Never logged.
    const commandEnv = parseSandboxEnvHeaders(request.rawHeaders);
    context = { tenantId: auth.apiKey.name, sandboxName: 'default', capabilities: auth.apiKey.capabilities, commandEnv };
  }

  const body = method === 'GET' ? Object.fromEntries(url.searchParams.entries()) : await readJsonBody(request, { maxBytes: maxBodyBytes });
  if (routeKey !== 'GET /health') {
    context = { ...context, sandboxName: resolveSandboxName(method, url, body) };
  }

  const result = await route.handler(body, context);
  telemetry.recordRestRequest(200);
  logger({ level: 'info', event: 'rest.request_completed', transport: 'rest', requestId, route: routeKey, tenantId: context.tenantId !== 'default' || routeKey.startsWith('POST /sandbox') || routeKey === 'GET /sandbox/status' ? context.tenantId : undefined, sandboxName: context.sandboxName, statusCode: 200, outcome: 'success', durationMs: Date.now() - started });
  sendJson(response, 200, result);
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
