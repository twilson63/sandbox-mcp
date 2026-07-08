import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { ManagedIdentityStore } from '../management/storage.js';
import { capabilitySchema, jwtPublicKeySchema, type InviteCodeRecord, type JwtKeyRecord, type ManagedAccount, type UpdateManagedAccountInput } from '../management/types.js';
import { authenticateManagementKey } from './auth.js';
import { defaultLogger, InMemoryTelemetry, type LogEvent } from './telemetry.js';
import { BadRequestError, DEFAULT_MANAGEMENT_MAX_BODY_BYTES, MAX_NAME_LENGTH, PayloadTooLargeError, readJsonBody, resolveMaxBodyBytes } from './validation.js';
import { clientKey, type AuthFailureRateLimiter } from './rateLimit.js';

export type AuditEvent = {
  requestId: string;
  /** 'public' marks events originating from the unauthenticated signup flow. */
  actorType: 'management' | 'public';
  action: string;
  targetType: 'account' | 'api_key' | 'jwt_key' | 'invite';
  targetId: string;
  timestamp: string;
  /** Extra correlation fields (e.g. signup.redeem carries the accountId). Never secrets. */
  meta?: Record<string, unknown>;
};

export type ManagementApiOptions = {
  managementKey?: string;
  store?: ManagedIdentityStore;
  onAuditEvent?: (event: AuditEvent) => void;
  telemetry?: InMemoryTelemetry;
  logger?: (event: LogEvent) => void;
  rateLimiter?: AuthFailureRateLimiter;
  trustProxy?: boolean;
};

export function createManagementApiHandler(options: ManagementApiOptions) {
  return async function handleManagementRequest(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    if (!url.pathname.startsWith('/management/') && !url.pathname.startsWith('/admin/')) return false;

    const started = Date.now();
    const client = clientKey(request, options.trustProxy ?? false);
    if (options.rateLimiter) {
      const throttle = options.rateLimiter.check(client);
      if (throttle.throttled) {
        response.setHeader('Retry-After', String(throttle.retryAfterSeconds));
        sendJson(response, 429, { error: 'Too many failed authentication attempts. Retry later.' });
        (options.logger ?? defaultLogger)({ level: 'warn', event: 'management.rate_limited', transport: 'management', route: url.pathname, statusCode: 429, outcome: 'rate_limited', durationMs: Date.now() - started });
        return true;
      }
    }

    const auth = authenticateManagementKey(request.headers.authorization, options.managementKey);
    if (!auth.ok) {
      if (auth.status === 401) options.rateLimiter?.recordFailure(client);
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
    const log = options.logger ?? defaultLogger;

    const finish = (status: number, body: unknown, opts: { mutation?: boolean; error?: string } = {}): true => {
      sendJson(response, status, body);
      options.telemetry?.recordManagementRequest(status, !!opts.mutation);
      log({
        level: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
        event: 'management.request_completed',
        transport: 'management',
        requestId,
        route: url.pathname,
        statusCode: status,
        outcome: status >= 400 ? 'error' : 'success',
        durationMs: Date.now() - started,
        ...(opts.error ? { error: opts.error } : {}),
      });
      return true;
    };

    try {
      const body =
        request.method === 'GET' || request.method === 'DELETE'
          ? undefined
          : await readJsonBody(request, { maxBytes: resolveMaxBodyBytes(process.env.MANAGEMENT_MAX_BODY_BYTES, DEFAULT_MANAGEMENT_MAX_BODY_BYTES) });
      const method = request.method ?? 'GET';
      const path = url.pathname;

      if (method === 'POST' && path === '/admin/clients') {
        const account = await options.store.createAccount({
          slug: requireString(body, 'slug'),
          displayName: requireString(body, 'displayName'),
          capabilities: parseCapabilities((body as any)?.capabilities),
          status: optionalEnum((body as any)?.status, ['active', 'disabled']),
        });

        try {
          const created = await options.store.createJwtKey({
            accountId: account.accountId,
            name: optionalString((body as any)?.name) ?? 'default',
            publicKey: parsePublicKey((body as any)?.publicKey),
            scopes: optionalStringArray((body as any)?.scopes),
            capabilityOverrides: parseCapabilities((body as any)?.capabilityOverrides),
          });
          audit(options, { requestId, actorType: 'management', action: 'admin.client.create', targetType: 'account', targetId: account.accountId, timestamp: new Date().toISOString() });
          audit(options, { requestId, actorType: 'management', action: 'jwt_key.create', targetType: 'jwt_key', targetId: created.record.keyId, timestamp: new Date().toISOString() });
          return finish(201, formatAdminClient(account, [created.record]), { mutation: true });
        } catch (error) {
          await options.store.deleteAccount(account.accountId);
          throw error;
        }
      }

      if (method === 'GET' && path === '/admin/clients') {
        const clients = await Promise.all((await options.store.listAccounts()).map(async (account) => formatAdminClient(account, await options.store!.listJwtKeys(account.accountId))));
        return finish(200, { clients });
      }

      const adminClientMatch = path.match(/^\/admin\/clients\/([^/]+)$/);
      if (adminClientMatch) {
        const accountId = decodeURIComponent(adminClientMatch[1]);
        const account = await options.store.getAccount(accountId);
        if (!account) {
          sendJson(response, 404, { error: 'Client not found' });
          return true;
        }

        if (method === 'GET') {
          return finish(200, formatAdminClient(account, await options.store.listJwtKeys(accountId)));
        }

        if (method === 'DELETE') {
          const jwtKeyCount = (await options.store.listJwtKeys(accountId)).length;
          const keyCount = (await options.store.listKeys(accountId)).length;
          const result = await options.store.deleteAccount(accountId);
          audit(options, { requestId, actorType: 'management', action: 'admin.client.delete', targetType: 'account', targetId: accountId, timestamp: new Date().toISOString() });
          return finish(200, { ok: result.deleted, accountId, deletedKeys: keyCount, deletedJwtKeys: result.cascadedJwtKeys ?? jwtKeyCount }, { mutation: true });
        }
      }

      if (method === 'POST' && path === '/management/accounts') {
        const account = await options.store.createAccount({
          slug: requireString(body, 'slug'),
          displayName: requireString(body, 'displayName'),
          capabilities: parseCapabilities((body as any)?.capabilities),
          status: optionalEnum((body as any)?.status, ['active', 'disabled']),
        });
        audit(options, { requestId, actorType: 'management', action: 'account.create', targetType: 'account', targetId: account.accountId, timestamp: new Date().toISOString() });
        return finish(201, account, { mutation: true });
      }

      if (method === 'GET' && path === '/management/accounts') {
        return finish(200, { accounts: await options.store.listAccounts() });
      }

      const accountMatch = path.match(/^\/management\/accounts\/([^/]+)$/);
      if (method === 'GET' && accountMatch) {
        const account = await options.store.getAccount(decodeURIComponent(accountMatch[1]));
        if (!account) {
          sendJson(response, 404, { error: 'Account not found' });
          return true;
        }
        return finish(200, account);
      }

      if (method === 'DELETE' && accountMatch) {
        const accountId = decodeURIComponent(accountMatch[1]);
        const account = await options.store.getAccount(accountId);
        if (!account) {
          sendJson(response, 404, { error: 'Account not found' });
          return true;
        }

        const cascade = url.searchParams.get('cascade') === 'true';
        if (!cascade) {
          const keys = await options.store.listKeys(accountId);
          const jwtKeys = await options.store.listJwtKeys(accountId);
          if (keys.length > 0 || jwtKeys.length > 0) {
            const message = jwtKeys.length > 0
              ? `Account has ${keys.length} API key(s) and ${jwtKeys.length} JWT key(s); pass ?cascade=true to delete them along with the account, or delete keys first`
              : `Account has ${keys.length} key(s); pass ?cascade=true to delete them along with the account, or delete keys first`;
            return finish(409, { error: message }, { error: message });
          }
        }

        const result = await options.store.deleteAccount(accountId);
        audit(options, { requestId, actorType: 'management', action: 'account.delete', targetType: 'account', targetId: accountId, timestamp: new Date().toISOString() });
        return finish(200, result.cascadedJwtKeys
          ? { ok: true, accountId, deletedKeys: result.cascadedKeys, deletedJwtKeys: result.cascadedJwtKeys }
          : { ok: true, accountId, deletedKeys: result.cascadedKeys }, { mutation: true });
      }

      if (method === 'PATCH' && accountMatch) {
        const accountId = decodeURIComponent(accountMatch[1]);
        const patch = parseAccountPatch(body);
        const updated = await options.store.updateAccount(accountId, patch);
        if (!updated) {
          sendJson(response, 404, { error: 'Account not found' });
          return true;
        }
        audit(options, { requestId, actorType: 'management', action: 'account.update', targetType: 'account', targetId: accountId, timestamp: new Date().toISOString() });
        return finish(200, updated, { mutation: true });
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
          return finish(201, { ...created.record, plaintextSecret: created.plaintextSecret }, { mutation: true });
        }

        if (method === 'GET') {
          return finish(200, { keys: await options.store.listKeys(accountId) });
        }
      }

      const accountJwtKeysMatch = path.match(/^\/management\/accounts\/([^/]+)\/jwt-keys$/);
      if (accountJwtKeysMatch) {
        const accountId = decodeURIComponent(accountJwtKeysMatch[1]);
        const account = await options.store.getAccount(accountId);
        if (!account) {
          sendJson(response, 404, { error: 'Account not found' });
          return true;
        }

        if (method === 'POST') {
          const created = await options.store.createJwtKey({
            accountId,
            name: optionalString((body as any)?.name) ?? 'default',
            publicKey: parsePublicKey((body as any)?.publicKey),
            scopes: optionalStringArray((body as any)?.scopes),
            capabilityOverrides: parseCapabilities((body as any)?.capabilityOverrides),
            status: optionalEnum((body as any)?.status, ['active', 'disabled', 'revoked']),
          });
          audit(options, { requestId, actorType: 'management', action: 'jwt_key.create', targetType: 'jwt_key', targetId: created.record.keyId, timestamp: new Date().toISOString() });
          return finish(201, created.record, { mutation: true });
        }

        if (method === 'GET') {
          return finish(200, { jwtKeys: await options.store.listJwtKeys(accountId) });
        }
      }

      const jwtKeyActionMatch = path.match(/^\/management\/jwt-keys\/([^/]+)\/(disable|enable)$/);
      if (method === 'POST' && jwtKeyActionMatch) {
        const keyId = decodeURIComponent(jwtKeyActionMatch[1]);
        const action = jwtKeyActionMatch[2];
        const updated = await options.store.updateJwtKey(keyId, { status: action === 'disable' ? 'disabled' : 'active' });
        if (!updated) {
          sendJson(response, 404, { error: 'JWT key not found' });
          return true;
        }
        audit(options, { requestId, actorType: 'management', action: `jwt_key.${action}`, targetType: 'jwt_key', targetId: keyId, timestamp: new Date().toISOString() });
        return finish(200, updated, { mutation: true });
      }

      const jwtKeyDeleteMatch = path.match(/^\/management\/jwt-keys\/([^/]+)$/);
      if (method === 'DELETE' && jwtKeyDeleteMatch) {
        const keyId = decodeURIComponent(jwtKeyDeleteMatch[1]);
        const deleted = await options.store.deleteJwtKey(keyId);
        if (!deleted) {
          sendJson(response, 404, { error: 'JWT key not found' });
          return true;
        }
        audit(options, { requestId, actorType: 'management', action: 'jwt_key.delete', targetType: 'jwt_key', targetId: keyId, timestamp: new Date().toISOString() });
        return finish(200, { ok: true, keyId }, { mutation: true });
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
          return finish(200, { ...rotated.record, plaintextSecret: rotated.plaintextSecret }, { mutation: true });
        }

        const updated = await options.store.updateKey(keyId, { status: action === 'disable' ? 'disabled' : 'active' });
        if (!updated) {
          sendJson(response, 404, { error: 'API key not found' });
          return true;
        }
        audit(options, { requestId, actorType: 'management', action: `api_key.${action}`, targetType: 'api_key', targetId: keyId, timestamp: new Date().toISOString() });
        return finish(200, updated, { mutation: true });
      }

      // ─── Invite codes (self-serve signup gating) ─────────────────────────
      // Available regardless of SIGNUP_ENABLED so operators can pre-mint codes
      // before flipping the public flag on.

      if (method === 'POST' && path === '/admin/invites') {
        const created = await options.store.createInvite({
          note: optionalString((body as any)?.note, 'note'),
          maxRedemptions: optionalPositiveInt((body as any)?.maxRedemptions, 'maxRedemptions', 10_000),
          expiresAt: optionalDatetime((body as any)?.expiresAt, 'expiresAt'),
          capabilities: parseCapabilities((body as any)?.capabilities),
        });
        audit(options, { requestId, actorType: 'management', action: 'invite.create', targetType: 'invite', targetId: created.record.inviteId, timestamp: new Date().toISOString() });
        // The plaintext code exists in a response exactly once — list/get only
        // ever expose the prefix.
        return finish(201, { ...formatInvite(created.record), plaintextCode: created.plaintextCode }, { mutation: true });
      }

      if (method === 'GET' && path === '/admin/invites') {
        const invites = (await options.store.listInvites()).map(formatInvite);
        return finish(200, { invites });
      }

      const inviteRevokeMatch = path.match(/^\/admin\/invites\/([^/]+)\/revoke$/);
      if (method === 'POST' && inviteRevokeMatch) {
        const inviteId = decodeURIComponent(inviteRevokeMatch[1]);
        const updated = await options.store.updateInvite(inviteId, { status: 'revoked' });
        if (!updated) {
          sendJson(response, 404, { error: 'Invite not found' });
          return true;
        }
        audit(options, { requestId, actorType: 'management', action: 'invite.revoke', targetType: 'invite', targetId: inviteId, timestamp: new Date().toISOString() });
        return finish(200, formatInvite(updated), { mutation: true });
      }

      const inviteDeleteMatch = path.match(/^\/admin\/invites\/([^/]+)$/);
      if (method === 'DELETE' && inviteDeleteMatch) {
        const inviteId = decodeURIComponent(inviteDeleteMatch[1]);
        const deleted = await options.store.deleteInvite(inviteId);
        if (!deleted) {
          sendJson(response, 404, { error: 'Invite not found' });
          return true;
        }
        audit(options, { requestId, actorType: 'management', action: 'invite.delete', targetType: 'invite', targetId: inviteId, timestamp: new Date().toISOString() });
        return finish(200, { ok: true, inviteId }, { mutation: true });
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
        return finish(200, { ok: true, keyId }, { mutation: true });
      }

      return finish(404, { error: 'Not found' }, { error: 'Not found' });
    } catch (error) {
      const statusCode = error instanceof BadRequestError ? 400 : error instanceof PayloadTooLargeError ? 413 : 500;
      const message = error instanceof Error ? error.message : 'Internal server error';
      return finish(statusCode, { error: message }, { error: message });
    }
  };
}

function requireString(body: any, key: string): string {
  if (!body || typeof body !== 'object' || typeof body[key] !== 'string' || !body[key].trim()) {
    throw new BadRequestError(`Request body must include a non-empty string ${key}`);
  }
  if (body[key].length > MAX_NAME_LENGTH) {
    throw new BadRequestError(`Request body field ${key} exceeds the ${MAX_NAME_LENGTH}-character limit`);
  }
  return body[key];
}

function optionalStringArray(value: unknown): string[] | undefined {
  if (value == null) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > 16 ||
    value.some((entry) => typeof entry !== 'string' || !entry.trim() || entry.length > 64)
  ) {
    throw new BadRequestError('Request body field scopes must be an array of at most 16 short non-empty strings');
  }
  return value;
}

function optionalString(value: unknown, key = 'name'): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new BadRequestError(`Request body field ${key} must be a non-empty string`);
  }
  if (value.length > MAX_NAME_LENGTH) {
    throw new BadRequestError(`Request body field ${key} exceeds the ${MAX_NAME_LENGTH}-character limit`);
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

function parsePublicKey(value: unknown) {
  try {
    const publicKey = jwtPublicKeySchema.parse(value);
    if (publicKey.kty !== 'EC' || publicKey.crv !== 'P-256' || !publicKey.x || !publicKey.y) {
      throw new Error('invalid ES256 JWK');
    }
    return publicKey;
  } catch {
    throw new BadRequestError('Request body field publicKey must be a valid ES256 public JWK');
  }
}

function optionalPositiveInt(value: unknown, key: string, max: number): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new BadRequestError(`Request body field ${key} must be an integer between 1 and ${max}`);
  }
  return value;
}

function optionalDatetime(value: unknown, key: string): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new BadRequestError(`Request body field ${key} must be an ISO-8601 datetime string`);
  }
  return value;
}

/** Public shape of an invite: everything except the scrypt hash. */
function formatInvite(record: InviteCodeRecord) {
  const { codeHash: _codeHash, ...rest } = record;
  return rest;
}

export function formatAdminClient(account: ManagedAccount, jwtKeys: JwtKeyRecord[]) {
  return {
    account,
    jwtKeys,
    signing: jwtKeys.map((jwtKey) => ({
      tenant: account.slug,
      accountId: account.accountId,
      keyId: jwtKey.keyId,
      alg: jwtKey.publicKey.alg ?? 'ES256',
      header: { alg: jwtKey.publicKey.alg ?? 'ES256', typ: 'JWT', kid: jwtKey.keyId },
      claims: { iss: account.slug, sub: account.accountId, scopes: jwtKey.scopes },
    })),
  };
}

function parseAccountPatch(body: unknown): UpdateManagedAccountInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestError('Request body must be a JSON object with at least one of: displayName, capabilities, status');
  }

  const raw = body as Record<string, unknown>;
  if ('slug' in raw) {
    throw new BadRequestError('Request body field slug is not patchable');
  }

  const patch: UpdateManagedAccountInput = {};

  if (raw.displayName !== undefined) {
    if (typeof raw.displayName !== 'string' || !raw.displayName.trim()) {
      throw new BadRequestError('Request body field displayName must be a non-empty string');
    }
    patch.displayName = raw.displayName;
  }

  if (raw.capabilities !== undefined) {
    const capabilities = parseCapabilities(raw.capabilities);
    if (capabilities !== undefined) patch.capabilities = capabilities;
  }

  if (raw.status !== undefined) {
    const status = optionalEnum(raw.status, ['active', 'disabled']);
    if (status !== undefined) patch.status = status;
  }

  if (Object.keys(patch).length === 0) {
    throw new BadRequestError('Request body must include at least one of: displayName, capabilities, status');
  }

  return patch;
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
