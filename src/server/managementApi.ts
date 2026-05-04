import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { ManagedIdentityStore } from '../management/storage.js';
import { capabilitySchema } from '../management/types.js';
import { authenticateManagementKey } from './auth.js';
import { defaultLogger, InMemoryTelemetry, type LogEvent } from './telemetry.js';

export type AuditEvent = {
  requestId: string;
  actorType: 'management';
  action: string;
  targetType: 'account' | 'api_key';
  targetId: string;
  timestamp: string;
};

export type ManagementApiOptions = {
  managementKey?: string;
  store?: ManagedIdentityStore;
  onAuditEvent?: (event: AuditEvent) => void;
  telemetry?: InMemoryTelemetry;
  logger?: (event: LogEvent) => void;
};

class BadRequestError extends Error {}

export function createManagementApiHandler(options: ManagementApiOptions) {
  return async function handleManagementRequest(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    if (!url.pathname.startsWith('/management/')) return false;

    const started = Date.now();
    const auth = authenticateManagementKey(request.headers.authorization, options.managementKey);
    if (!auth.ok) {
      options.telemetry?.recordManagementAuthFailure();
      response.setHeader('WWW-Authenticate', 'Bearer');
      sendJson(response, auth.status, { error: auth.error });
      (options.logger ?? defaultLogger)({ level: 'warn', event: 'management.auth_failed', transport: 'management', route: url.pathname, statusCode: auth.status, outcome: 'unauthorized', error: auth.error, durationMs: Date.now() - started });
      return true;
    }

    if (!options.store) {
      sendJson(response, 503, { error: 'Management API storage is not configured.' });
      return true;
    }

    const requestId = readHeader(request, 'x-request-id') ?? randomUUID();
    response.setHeader('X-Request-Id', requestId);

    try {
      const body = request.method === 'GET' || request.method === 'DELETE' ? undefined : await readJsonBody(request);
      const method = request.method ?? 'GET';
      const path = url.pathname;

      if (method === 'POST' && path === '/management/accounts') {
        const account = await options.store.createAccount({
          slug: requireString(body, 'slug'),
          displayName: requireString(body, 'displayName'),
          capabilities: parseCapabilities((body as any)?.capabilities),
          status: optionalEnum((body as any)?.status, ['active', 'disabled']),
        });
        audit(options, { requestId, actorType: 'management', action: 'account.create', targetType: 'account', targetId: account.accountId, timestamp: new Date().toISOString() });
        sendJson(response, 201, account);
        options.telemetry?.recordManagementRequest(201, true);
        (options.logger ?? defaultLogger)({ level: 'info', event: 'management.request_completed', transport: 'management', requestId, route: path, statusCode: 201, outcome: 'success', durationMs: Date.now() - started });
        return true;
      }

      if (method === 'GET' && path === '/management/accounts') {
        sendJson(response, 200, { accounts: await options.store.listAccounts() });
        options.telemetry?.recordManagementRequest(200, false);
        (options.logger ?? defaultLogger)({ level: 'info', event: 'management.request_completed', transport: 'management', requestId, route: path, statusCode: 200, outcome: 'success', durationMs: Date.now() - started });
        return true;
      }

      const accountMatch = path.match(/^\/management\/accounts\/([^/]+)$/);
      if (method === 'GET' && accountMatch) {
        const account = await options.store.getAccount(decodeURIComponent(accountMatch[1]));
        if (!account) {
          sendJson(response, 404, { error: 'Account not found' });
          return true;
        }
        sendJson(response, 200, account);
        options.telemetry?.recordManagementRequest(200, false);
        (options.logger ?? defaultLogger)({ level: 'info', event: 'management.request_completed', transport: 'management', requestId, route: path, statusCode: 200, outcome: 'success', durationMs: Date.now() - started });
        return true;
      }

      const accountKeysMatch = path.match(/^\/management\/accounts\/([^/]+)\/keys$/);
      if (accountKeysMatch) {
        const accountId = decodeURIComponent(accountKeysMatch[1]);
        const account = await options.store.getAccount(accountId);
        if (!account) {
          sendJson(response, 404, { error: 'Account not found' });
          return true;
        }

        if (method === 'POST') {
          const created = await options.store.createKey({
            accountId,
            name: requireString(body, 'name'),
            scopes: optionalStringArray((body as any)?.scopes),
            capabilityOverrides: parseCapabilities((body as any)?.capabilityOverrides),
            status: optionalEnum((body as any)?.status, ['active', 'disabled', 'revoked']),
          });
          audit(options, { requestId, actorType: 'management', action: 'api_key.create', targetType: 'api_key', targetId: created.record.keyId, timestamp: new Date().toISOString() });
          sendJson(response, 201, { ...created.record, plaintextSecret: created.plaintextSecret });
          options.telemetry?.recordManagementRequest(201, true);
          (options.logger ?? defaultLogger)({ level: 'info', event: 'management.request_completed', transport: 'management', requestId, route: path, statusCode: 201, outcome: 'success', durationMs: Date.now() - started });
          return true;
        }

        if (method === 'GET') {
          sendJson(response, 200, { keys: await options.store.listKeys(accountId) });
          options.telemetry?.recordManagementRequest(200, false);
          (options.logger ?? defaultLogger)({ level: 'info', event: 'management.request_completed', transport: 'management', requestId, route: path, statusCode: 200, outcome: 'success', durationMs: Date.now() - started });
          return true;
        }
      }

      const keyActionMatch = path.match(/^\/management\/keys\/([^/]+)\/(disable|enable|rotate)$/);
      if (method === 'POST' && keyActionMatch) {
        const keyId = decodeURIComponent(keyActionMatch[1]);
        const action = keyActionMatch[2];
        if (action === 'rotate') {
          const rotated = await options.store.rotateKey(keyId);
          if (!rotated) {
            sendJson(response, 404, { error: 'API key not found' });
            return true;
          }
          audit(options, { requestId, actorType: 'management', action: 'api_key.rotate', targetType: 'api_key', targetId: keyId, timestamp: new Date().toISOString() });
          sendJson(response, 200, { ...rotated.record, plaintextSecret: rotated.plaintextSecret });
          options.telemetry?.recordManagementRequest(200, true);
          (options.logger ?? defaultLogger)({ level: 'info', event: 'management.request_completed', transport: 'management', requestId, route: path, statusCode: 200, outcome: 'success', durationMs: Date.now() - started });
          return true;
        }

        const updated = await options.store.updateKey(keyId, { status: action === 'disable' ? 'disabled' : 'active' });
        if (!updated) {
          sendJson(response, 404, { error: 'API key not found' });
          return true;
        }
        audit(options, { requestId, actorType: 'management', action: `api_key.${action}`, targetType: 'api_key', targetId: keyId, timestamp: new Date().toISOString() });
        sendJson(response, 200, updated);
        options.telemetry?.recordManagementRequest(200, true);
        (options.logger ?? defaultLogger)({ level: 'info', event: 'management.request_completed', transport: 'management', requestId, route: path, statusCode: 200, outcome: 'success', durationMs: Date.now() - started });
        return true;
      }

      const keyDeleteMatch = path.match(/^\/management\/keys\/([^/]+)$/);
      if (method === 'DELETE' && keyDeleteMatch) {
        const keyId = decodeURIComponent(keyDeleteMatch[1]);
        const deleted = await options.store.deleteKey(keyId);
        if (!deleted) {
          sendJson(response, 404, { error: 'API key not found' });
          return true;
        }
        audit(options, { requestId, actorType: 'management', action: 'api_key.delete', targetType: 'api_key', targetId: keyId, timestamp: new Date().toISOString() });
        sendJson(response, 200, { ok: true, keyId });
        options.telemetry?.recordManagementRequest(200, true);
        (options.logger ?? defaultLogger)({ level: 'info', event: 'management.request_completed', transport: 'management', requestId, route: path, statusCode: 200, outcome: 'success', durationMs: Date.now() - started });
        return true;
      }

      sendJson(response, 404, { error: 'Not found' });
      options.telemetry?.recordManagementRequest(404, false);
      (options.logger ?? defaultLogger)({ level: 'warn', event: 'management.request_completed', transport: 'management', requestId, route: path, statusCode: 404, outcome: 'error', durationMs: Date.now() - started, error: 'Not found' });
      return true;
    } catch (error) {
      const statusCode = error instanceof BadRequestError ? 400 : 500;
      sendJson(response, statusCode, {
        error: error instanceof Error ? error.message : 'Internal server error',
      });
      options.telemetry?.recordManagementRequest(statusCode, false);
      (options.logger ?? defaultLogger)({ level: statusCode >= 500 ? 'error' : 'warn', event: 'management.request_completed', transport: 'management', requestId, route: url.pathname, statusCode, outcome: 'error', durationMs: Date.now() - started, error: error instanceof Error ? error.message : 'Internal server error' });
      return true;
    }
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

function optionalStringArray(value: unknown): string[] | undefined {
  if (value == null) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !entry.trim())) {
    throw new BadRequestError('Request body field scopes must be an array of non-empty strings');
  }
  return value;
}

function optionalEnum<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new BadRequestError(`Request body field status must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

function parseCapabilities(value: unknown) {
  if (value == null) return undefined;
  try {
    return capabilitySchema.parse(value);
  } catch {
    throw new BadRequestError('Request body field capabilities must be a valid capability object');
  }
}

function readHeader(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function audit(options: ManagementApiOptions, event: AuditEvent) {
  options.onAuditEvent?.(event);
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown) {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(payload, null, 2));
}
