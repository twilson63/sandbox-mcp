import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import type { SandboxTenantContext } from '../sandbox/types.js';
import { authenticateBearerToken, type ApiKeyRecord } from './auth.js';
import { createMcpHttpHandler } from './httpMcp.js';
import type { SandboxOperations } from './operations.js';

export type HttpServerOptions = {
  operations: SandboxOperations;
  apiKeys: ApiKeyRecord[];
};

class ServiceUnavailableError extends Error {}
class BadRequestError extends Error {}

export function createHttpServer(options: HttpServerOptions): Server {
  const { operations, apiKeys } = options;
  const isConfigured = apiKeys.length > 0;
  const mcpHandler = createMcpHttpHandler({ operations, apiKeys });

  const routes: Record<string, (body: any, context: SandboxTenantContext) => Promise<unknown>> = {
    'GET /health': async () => ({ ok: true, configured: isConfigured, auth: { apiKeysConfigured: apiKeys.length } }),
    'GET /sandbox/status': async (_body, context) => await operations.status(context),
    'POST /sandbox/start': async (_body, context) => await operations.start(context),
    'POST /sandbox/reset': async (_body, context) => await operations.reset(context),
    'POST /sandbox/list-files': async (body, context) => await operations.listFiles(body ?? {}, context),
    'POST /sandbox/read-file': async (body, context) => await operations.readFile({ path: requireString(body, 'path') }, context),
    'POST /sandbox/write-file': async (body, context) =>
      await operations.writeFile(
        {
          path: requireString(body, 'path'),
          content: requireString(body, 'content'),
        },
        context,
      ),
    'POST /sandbox/run-command': async (body, context) =>
      await operations.runCommand({ command: requireString(body, 'command') }, context),
    'POST /sandbox/run-app': async (_body, context) => await operations.runApp(context),
    'POST /sandbox/preview': async (body, context) => await operations.preview({ port: optionalPositiveInt(body, 'port') }, context),
  };

  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
      if (url.pathname === '/mcp') {
        await mcpHandler(request, response);
        return;
      }

      await handleRequest(request, response, routes, apiKeys);
    } catch (error) {
      const statusCode = error instanceof BadRequestError ? 400 : error instanceof ServiceUnavailableError ? 503 : 500;
      sendJson(response, statusCode, {
        error: error instanceof Error ? error.message : 'Internal server error',
      });
    }
  });
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  routes: Record<string, (body: any, context: SandboxTenantContext) => Promise<unknown>>,
  apiKeys: ApiKeyRecord[],
) {
  const method = request.method ?? 'GET';
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
  const routeKey = `${method} ${url.pathname}`;
  const route = routes[routeKey];

  if (!route) {
    sendJson(response, 404, { error: 'Not found' });
    return;
  }

  let context: SandboxTenantContext = { tenantId: 'default', sandboxName: 'default' };

  if (routeKey !== 'GET /health') {
    if (apiKeys.length === 0) {
      throw new ServiceUnavailableError('Server not configured yet. Set SANDBOX_API_KEYS or SANDBOX_API_KEYS_JSON and redeploy.');
    }

    const auth = authenticateBearerToken(request.headers.authorization, apiKeys);
    if (!auth.ok) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      sendJson(response, auth.status, { error: auth.error });
      return;
    }

    response.setHeader('X-Authenticated-Client', auth.apiKey.name);
    context = { tenantId: auth.apiKey.name, sandboxName: 'default' };
  }

  const body = method === 'GET' ? undefined : await readJsonBody(request);
  if (routeKey !== 'GET /health') {
    context = { ...context, sandboxName: resolveSandboxName(method, url, body) };
  }

  const result = await route(body, context);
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

function sendJson(response: ServerResponse, statusCode: number, payload: unknown) {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(payload, null, 2));
}
