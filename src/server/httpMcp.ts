import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { ManagedIdentityStore } from '../management/storage.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import { authenticateSandboxRequest, type ApiKeyRecord } from './auth.js';
import { createMcpServer } from './mcpServer.js';
import type { SandboxOperations } from './operations.js';
import { defaultLogger, InMemoryTelemetry, type LogEvent } from './telemetry.js';
import { BadRequestError, DEFAULT_MAX_BODY_BYTES, PayloadTooLargeError, readJsonBody, resolveMaxBodyBytes } from './validation.js';
import { clientKey, type AuthFailureRateLimiter } from './rateLimit.js';

const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;

type SessionEntry = {
  transport: StreamableHTTPServerTransport;
  authPolicy: SessionAuthPolicy;
  lastSeenAt: number;
};

type SessionAuthPolicy = {
  tenantId: string;
  scopes: string[];
  capabilities: string;
};

export type McpHttpHandlerOptions = {
  operations: SandboxOperations;
  apiKeys: ApiKeyRecord[];
  managedIdentityStore?: ManagedIdentityStore;
  telemetry?: InMemoryTelemetry;
  logger?: (event: LogEvent) => void;
  rateLimiter?: AuthFailureRateLimiter;
  trustProxy?: boolean;
  /** Idle-session eviction TTL; defaults to MCP_SESSION_TTL_MS or 30 min. */
  sessionTtlMs?: number;
};

export function createMcpHttpHandler(options: McpHttpHandlerOptions) {
  const sessions = new Map<string, SessionEntry>();
  const telemetry = options.telemetry ?? new InMemoryTelemetry();
  const logger = options.logger ?? defaultLogger;
  const sessionTtlMs = options.sessionTtlMs ?? resolveSessionTtlMs(process.env.MCP_SESSION_TTL_MS);

  // Sessions are in-memory: without eviction, abandoned transports
  // accumulate for the life of the process.
  const sweep = setInterval(() => {
    const cutoff = Date.now() - sessionTtlMs;
    for (const [sessionId, entry] of sessions) {
      if (entry.lastSeenAt < cutoff) {
        sessions.delete(sessionId);
        void entry.transport.close().catch(() => undefined);
        logger({ level: 'info', event: 'mcp.session_expired', transport: 'mcp', sessionId, outcome: 'expired' });
      }
    }
  }, Math.min(sessionTtlMs, 60_000));
  sweep.unref();

  const handleMcpRequest = async function handleMcpRequest(request: IncomingMessage, response: ServerResponse) {
    const started = Date.now();
    const requestId = readHeader(request, 'x-request-id') ?? randomUUID();
    response.setHeader('X-Request-Id', requestId);

    if (options.apiKeys.length === 0 && !options.managedIdentityStore) {
      sendJson(response, 503, {
        error: 'Server not configured yet. Set SANDBOX_API_KEYS or SANDBOX_API_KEYS_JSON and redeploy.',
      });
      logger({ level: 'warn', event: 'mcp.request_completed', transport: 'mcp', requestId, statusCode: 503, outcome: 'error', durationMs: Date.now() - started, error: 'Server not configured yet. Set SANDBOX_API_KEYS or SANDBOX_API_KEYS_JSON and redeploy.' });
      return;
    }

    const client = clientKey(request, options.trustProxy ?? false);
    if (options.rateLimiter) {
      const throttle = options.rateLimiter.check(client);
      if (throttle.throttled) {
        response.setHeader('Retry-After', String(throttle.retryAfterSeconds));
        sendJson(response, 429, { error: 'Too many failed authentication attempts. Retry later.' });
        logger({ level: 'warn', event: 'mcp.rate_limited', transport: 'mcp', requestId, statusCode: 429, outcome: 'rate_limited', durationMs: Date.now() - started });
        return;
      }
    }

    const auth = await authenticateSandboxRequest(request.headers.authorization, options.apiKeys, options.managedIdentityStore);
    if (!auth.ok) {
      if (auth.status === 401) options.rateLimiter?.recordFailure(client);
      telemetry.recordMcpAuthFailure();
      response.setHeader('WWW-Authenticate', 'Bearer');
      sendJson(response, auth.status, { error: auth.error });
      logger({ level: 'warn', event: 'mcp.auth_failed', transport: 'mcp', requestId, statusCode: auth.status, outcome: 'unauthorized', durationMs: Date.now() - started, error: auth.error });
      return;
    }

    const authPolicy = authPolicyFromApiKey(auth.apiKey);
    const method = request.method ?? 'GET';
    const sessionId = readHeader(request, 'mcp-session-id');

    if (method === 'GET' || method === 'DELETE') {
      if (!sessionId) {
        sendPlain(response, 400, 'Missing Mcp-Session-Id header');
        return;
      }

      const existing = sessions.get(sessionId);
      if (!existing) {
        sendPlain(response, 404, 'Unknown session');
        return;
      }
      if (!sameAuthPolicy(authPolicy, existing.authPolicy)) {
        rejectSessionAuthMismatch(response, logger, requestId, started, sessionId, auth.apiKey.name, existing.authPolicy.tenantId);
        return;
      }

      existing.lastSeenAt = Date.now();
      await existing.transport.handleRequest(request, response);
      return;
    }

    if (method !== 'POST') {
      sendPlain(response, 405, 'Method not allowed');
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(request, { maxBytes: resolveMaxBodyBytes(process.env.SANDBOX_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES) });
    } catch (error) {
      if (error instanceof BadRequestError || error instanceof PayloadTooLargeError) {
        const statusCode = error instanceof PayloadTooLargeError ? 413 : 400;
        sendJson(response, statusCode, { error: error.message });
        logger({ level: 'warn', event: 'mcp.request_completed', transport: 'mcp', requestId, statusCode, outcome: 'error', durationMs: Date.now() - started, error: error.message });
        return;
      }
      throw error;
    }

    if (sessionId) {
      const existing = sessions.get(sessionId);
      if (!existing) {
        sendPlain(response, 404, 'Unknown session');
        return;
      }
      if (!sameAuthPolicy(authPolicy, existing.authPolicy)) {
        rejectSessionAuthMismatch(response, logger, requestId, started, sessionId, auth.apiKey.name, existing.authPolicy.tenantId);
        return;
      }

      existing.lastSeenAt = Date.now();
      await existing.transport.handleRequest(request, response, body);
      return;
    }

    if (!isInitializeRequest(body)) {
      sendJson(response, 400, {
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'Initialization required before using MCP session',
        },
        id: (body as any)?.id ?? null,
      });
      return;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (newSessionId) => {
        sessions.set(newSessionId, { transport, authPolicy, lastSeenAt: Date.now() });
        telemetry.recordMcpSessionStarted();
        logger({ level: 'info', event: 'mcp.session_started', transport: 'mcp', requestId, tenantId: auth.apiKey.name, statusCode: 200, outcome: 'success', durationMs: Date.now() - started, sessionId: newSessionId });
      },
    });

    transport.onclose = () => {
      const activeSessionId = transport.sessionId;
      if (activeSessionId) {
        sessions.delete(activeSessionId);
        telemetry.recordMcpSessionClosed();
        logger({ level: 'info', event: 'mcp.session_closed', transport: 'mcp', tenantId: auth.apiKey.name, sessionId: activeSessionId, outcome: 'success' });
      }
    };

    const server = createMcpServer(
      options.operations,
      { tenantId: auth.apiKey.name, sandboxName: 'default', capabilities: auth.apiKey.capabilities },
      auth.apiKey.scopes,
      {
        onToolResult: ({ tool, isError, sandboxName }) => {
          telemetry.recordMcpToolCall(isError);
          logger({ level: isError ? 'warn' : 'info', event: 'mcp.tool_call', transport: 'mcp', requestId, tenantId: auth.apiKey.name, sandboxName, tool, outcome: isError ? 'error' : 'success' });
        },
      },
    );
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  };

  /** Visible for tests: live session count. */
  handleMcpRequest.sessionCount = () => sessions.size;
  return handleMcpRequest;
}


function resolveSessionTtlMs(raw: string | undefined): number {
  const value = raw?.trim() ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_SESSION_TTL_MS;
}

function authPolicyFromApiKey(apiKey: ApiKeyRecord): SessionAuthPolicy {
  return {
    tenantId: apiKey.name,
    scopes: [...apiKey.scopes].sort(),
    capabilities: stableJson(apiKey.capabilities ?? {}),
  };
}

function sameAuthPolicy(left: SessionAuthPolicy, right: SessionAuthPolicy): boolean {
  return left.tenantId === right.tenantId
    && left.capabilities === right.capabilities
    && left.scopes.length === right.scopes.length
    && left.scopes.every((scope, index) => scope === right.scopes[index]);
}

function rejectSessionAuthMismatch(
  response: ServerResponse,
  logger: (event: LogEvent) => void,
  requestId: string,
  started: number,
  sessionId: string,
  authenticatedTenantId: string,
  sessionTenantId: string,
) {
  sendJson(response, 403, { error: 'MCP session does not belong to authenticated client' });
  logger({
    level: 'warn',
    event: 'mcp.session_auth_mismatch',
    transport: 'mcp',
    requestId,
    tenantId: authenticatedTenantId,
    statusCode: 403,
    outcome: 'forbidden',
    durationMs: Date.now() - started,
    sessionId,
    error: `MCP session belongs to ${sessionTenantId}`,
  });
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function readHeader(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown) {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(payload));
}

function sendPlain(response: ServerResponse, statusCode: number, message: string) {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'text/plain; charset=utf-8');
  response.end(message);
}
