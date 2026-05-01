import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import { authenticateBearerToken, type ApiKeyRecord } from './auth.js';
import { createMcpServer } from './mcpServer.js';
import type { SandboxOperations } from './operations.js';

type SessionEntry = {
  transport: StreamableHTTPServerTransport;
};

export type McpHttpHandlerOptions = {
  operations: SandboxOperations;
  apiKeys: ApiKeyRecord[];
};

export function createMcpHttpHandler(options: McpHttpHandlerOptions) {
  const sessions = new Map<string, SessionEntry>();

  return async function handleMcpRequest(request: IncomingMessage, response: ServerResponse) {
    if (options.apiKeys.length === 0) {
      sendJson(response, 503, {
        error: 'Server not configured yet. Set SANDBOX_API_KEYS or SANDBOX_API_KEYS_JSON and redeploy.',
      });
      return;
    }

    const auth = authenticateBearerToken(request.headers.authorization, options.apiKeys);
    if (!auth.ok) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      sendJson(response, auth.status, { error: auth.error });
      return;
    }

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

      await existing.transport.handleRequest(request, response);
      return;
    }

    if (method !== 'POST') {
      sendPlain(response, 405, 'Method not allowed');
      return;
    }

    const body = await readJsonBody(request);

    if (sessionId) {
      const existing = sessions.get(sessionId);
      if (!existing) {
        sendPlain(response, 404, 'Unknown session');
        return;
      }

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
        sessions.set(newSessionId, { transport });
      },
    });

    transport.onclose = () => {
      const activeSessionId = transport.sessionId;
      if (activeSessionId) {
        sessions.delete(activeSessionId);
      }
    };

    const server = createMcpServer(options.operations, { tenantId: auth.apiKey.name, sandboxName: 'default' });
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  };
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  if (chunks.length === 0) return undefined;

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return undefined;

  return JSON.parse(text);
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
