import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { apiKeyPrefix, jwtPublicJwkToImportKey, verifyApiKeySecret } from '../management/secrets.js';
import type { ManagedIdentityStore } from '../management/storage.js';
import {
  capabilitySchema,
  jwtPublicKeySchema,
  managedAccountSchema,
  type CapabilitySet,
  type InviteCodeRecord,
  type JwtPublicKey,
  type ManagedAccount,
} from '../management/types.js';
import { formatAdminClient, type AuditEvent } from './managementApi.js';
import { clientKey, createAuthFailureRateLimiter, type AuthFailureRateLimiter } from './rateLimit.js';
import { defaultLogger, InMemoryTelemetry, type LogEvent } from './telemetry.js';
import { BadRequestError, MAX_NAME_LENGTH, PayloadTooLargeError, readJsonBody } from './validation.js';

/**
 * Public self-serve signup: redeem an operator-minted invite code, register an
 * ES256 public key, receive an account on the existing JWT auth rails.
 *
 * This is the only unauthenticated mutating route on the server, so the
 * handler is deliberately paranoid:
 *  - flag off (default) → not handled at all: zero store access, the request
 *    falls through to the ordinary 404 path;
 *  - a dedicated per-client failure budget (never shared with the
 *    auth-failure bucket) is checked before any scrypt or store work;
 *  - the invite is validated before the slug, so slug existence is only ever
 *    revealed to holders of a valid code;
 *  - accounts are created `disabled` and activated only after the invite is
 *    atomically consumed — a crash mid-flow leaves an inert record, never a
 *    usable orphan;
 *  - submitted private-key material is rejected on the raw input, before any
 *    stripping parser could silently launder it.
 */

/** Conservative starting capabilities for self-signup accounts. */
export const SELF_SIGNUP_DEFAULT_CAPABILITIES: CapabilitySet = {
  maxSandboxes: 1,
  maxCheckpoints: 3,
  persistenceAllowed: false,
  customImagesAllowed: false,
};

/** Slugs that collide with routes, special tenants, or operator vocabulary. */
export const RESERVED_SLUGS = new Set([
  'default',
  'admin',
  'management',
  'signup',
  'mcp',
  'health',
  'metrics',
  'sandbox',
  'api',
  'system',
  'operator',
  'root',
]);

/** A JWK + slug fit in well under 1 KB; anything near this cap is not a signup. */
export const SIGNUP_MAX_BODY_BYTES = 16 * 1024;

const DEFAULT_SIGNUP_MAX_FAILURES = 5;
const DEFAULT_SIGNUP_WINDOW_MS = 15 * 60_000;

const PRIVATE_JWK_FIELDS = ['d', 'p', 'q', 'dp', 'dq', 'qi'] as const;
const PRIVATE_KEY_MESSAGE =
  'That looks like a private key — it was rejected and nothing was stored. ' +
  'Submit only the public key, and since the private key has now touched the network, generate a fresh keypair first.';

export type SignupHandlerOptions = {
  enabled: boolean;
  store?: ManagedIdentityStore;
  /** Operator override for signup capability defaults (env-resolved). */
  defaultCapabilities?: CapabilitySet;
  onAuditEvent?: (event: AuditEvent) => void;
  telemetry?: InMemoryTelemetry;
  logger?: (event: LogEvent) => void;
  /** MUST be a dedicated instance — never the shared auth-failure bucket. */
  rateLimiter: AuthFailureRateLimiter;
  trustProxy?: boolean;
};

export function resolveSignupConfigFromEnv(env: Record<string, string | undefined> = process.env): {
  enabled: boolean;
  defaultCapabilities?: CapabilitySet;
} {
  const enabled = env.SIGNUP_ENABLED?.trim().toLowerCase() === 'true';
  let defaultCapabilities: CapabilitySet | undefined;
  const raw = env.SIGNUP_DEFAULT_CAPABILITIES?.trim();
  if (raw) {
    try {
      defaultCapabilities = capabilitySchema.parse(JSON.parse(raw));
    } catch {
      // Fail at boot, not at first signup: a typo here must not silently grant
      // the built-in defaults.
      throw new Error('SIGNUP_DEFAULT_CAPABILITIES must be a JSON object matching the capability schema');
    }
  }
  return { enabled, defaultCapabilities };
}

export function createSignupRateLimiterFromEnv(env: Record<string, string | undefined> = process.env): AuthFailureRateLimiter {
  return createAuthFailureRateLimiter({
    maxFailures: parsePositiveInt(env.SIGNUP_RATE_LIMIT_ATTEMPTS, DEFAULT_SIGNUP_MAX_FAILURES),
    windowMs: parsePositiveInt(env.SIGNUP_RATE_LIMIT_WINDOW_MS, DEFAULT_SIGNUP_WINDOW_MS),
  });
}

/**
 * Returns true when the request was handled. With the flag off this returns
 * false without touching the store, so `/signup*` behaves exactly as it did
 * before the feature existed (ordinary 404).
 */
export function createSignupHandler(options: SignupHandlerOptions) {
  return async function handleSignupRequest(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    if (url.pathname !== '/signup' && !url.pathname.startsWith('/signup/')) return false;
    if (!options.enabled) return false;

    const method = request.method ?? 'GET';
    // GET is the static signup page (served by the signup UI handler); the API
    // owns POST /signup and rejects everything else on the exact path.
    if (url.pathname === '/signup' && method !== 'POST' && method !== 'GET' && method !== 'HEAD') {
      response.setHeader('Allow', 'GET, POST');
      sendJson(response, 405, { error: 'Method not allowed. POST /signup to redeem an invite.' });
      return true;
    }
    if (method !== 'POST' || url.pathname !== '/signup') return false;

    const started = Date.now();
    const requestId = readHeader(request, 'x-request-id') ?? randomUUID();
    response.setHeader('X-Request-Id', requestId);
    const log = options.logger ?? defaultLogger;
    options.telemetry?.recordSignupAttempt();

    const fail = (statusCode: number, publicMessage: string, reason: string, client?: string): true => {
      // Every 4xx outcome consumes one failure from the dedicated budget.
      if (client) options.rateLimiter.recordFailure(client);
      options.telemetry?.recordSignupResult(false);
      // Reason categories only — never the submitted code, key, or slug.
      log({ level: 'warn', event: 'signup.failed', transport: 'rest', requestId, route: 'POST /signup', statusCode, outcome: 'error', reason, durationMs: Date.now() - started });
      sendJson(response, statusCode, { error: publicMessage });
      return true;
    };

    if (!options.store) {
      sendJson(response, 503, { error: 'Signup is enabled but identity storage is not configured.' });
      return true;
    }
    const store = options.store;

    const client = clientKey(request, options.trustProxy ?? false);
    const throttle = options.rateLimiter.check(client);
    if (throttle.throttled) {
      // No scrypt, no store reads on a throttled request.
      response.setHeader('Retry-After', String(throttle.retryAfterSeconds));
      options.telemetry?.recordSignupResult(false);
      log({ level: 'warn', event: 'signup.rate_limited', transport: 'rest', requestId, route: 'POST /signup', statusCode: 429, outcome: 'rate_limited', durationMs: Date.now() - started });
      sendJson(response, 429, { error: 'Too many signup attempts. Retry later.' });
      return true;
    }

    let body: unknown;
    try {
      body = await readJsonBody(request, { maxBytes: SIGNUP_MAX_BODY_BYTES });
    } catch (error) {
      if (error instanceof PayloadTooLargeError) return fail(413, error.message, 'body_too_large', client);
      return fail(400, 'Request body must be valid JSON.', 'invalid_json', client);
    }

    try {
      const input = parseSignupInput(body);
      const publicKey = await parseSignupPublicKey(input.publicKey);

      // Invite first: nothing about this deployment (including which slugs
      // exist) is revealed without a valid code.
      const invite = await findInviteByCode(store, input.inviteCode);
      if (!invite.ok) return fail(403, invite.publicMessage, invite.reason, client);

      if (RESERVED_SLUGS.has(input.slug)) {
        return fail(400, `The slug "${input.slug}" is reserved. Pick another.`, 'reserved_slug', client);
      }
      if (await store.getAccountBySlug(input.slug)) {
        return fail(409, `The slug "${input.slug}" is already taken. Pick another.`, 'slug_taken', client);
      }

      const now = new Date().toISOString();
      const capabilities: CapabilitySet = {
        ...SELF_SIGNUP_DEFAULT_CAPABILITIES,
        ...(options.defaultCapabilities ?? {}),
        ...(invite.record.capabilities ?? {}),
      };

      // Disabled until the invite is consumed: a crash anywhere in this block
      // leaves an inert record that fails JWT auth, never a usable orphan.
      let account: ManagedAccount;
      try {
        account = await store.createAccount({
          slug: input.slug,
          displayName: input.displayName,
          capabilities,
          status: 'disabled',
          signup: { inviteId: invite.record.inviteId, redeemedAt: now },
        });
      } catch (error) {
        // Store's explicit dup message, or a raw Postgres unique-constraint
        // violation from a concurrent same-slug signup that raced the
        // pre-check — both mean "slug taken", not a 500.
        if (error instanceof Error && /slug already exists|duplicate key|unique constraint/i.test(error.message)) {
          return fail(409, `The slug "${input.slug}" is already taken. Pick another.`, 'slug_taken', client);
        }
        throw error;
      }

      let jwtKeyRecord;
      try {
        const created = await store.createJwtKey({ accountId: account.accountId, name: 'default', publicKey });
        jwtKeyRecord = created.record;
      } catch (error) {
        await compensateDeleteAccount(store, account.accountId, requestId, log, options.onAuditEvent);
        throw error;
      }

      const redemption = await store.redeemInvite(invite.record.inviteId, now);
      if (!redemption.redeemed) {
        // Lost the race to a concurrent redeem or revoke: undo and report.
        await compensateDeleteAccount(store, account.accountId, requestId, log, options.onAuditEvent);
        return fail(409, 'That invite code is no longer available.', `redeem_${redemption.reason}`, client);
      }

      const activated = await store.updateAccount(account.accountId, { status: 'active' });
      if (!activated) {
        // Invite consumed but activation failed — safe (no usable creds) but
        // needs the operator: this is the one case a user paid a redemption
        // and got nothing. Log AND audit for parity with the orphan path.
        log({ level: 'error', event: 'signup.activation_failed', transport: 'rest', requestId, route: 'POST /signup', accountId: account.accountId, durationMs: Date.now() - started });
        options.onAuditEvent?.({
          requestId,
          actorType: 'public',
          action: 'signup.activation_failed',
          targetType: 'account',
          targetId: account.accountId,
          timestamp: new Date().toISOString(),
          meta: { inviteId: invite.record.inviteId },
        });
        sendJson(response, 500, { error: 'Signup could not be completed. Contact the operator with this request id.', requestId });
        return true;
      }

      options.onAuditEvent?.({
        requestId,
        actorType: 'public',
        action: 'signup.redeem',
        targetType: 'invite',
        targetId: invite.record.inviteId,
        timestamp: new Date().toISOString(),
        meta: { accountId: account.accountId },
      });
      options.telemetry?.recordSignupResult(true);
      log({ level: 'info', event: 'signup.completed', transport: 'rest', requestId, route: 'POST /signup', statusCode: 201, outcome: 'success', accountId: account.accountId, durationMs: Date.now() - started });
      sendJson(response, 201, formatAdminClient(activated, [jwtKeyRecord]));
      return true;
    } catch (error) {
      if (error instanceof BadRequestError) return fail(400, error.message, 'invalid_input', client);
      const message = error instanceof Error ? error.message : 'Internal server error';
      log({ level: 'error', event: 'signup.error', transport: 'rest', requestId, route: 'POST /signup', statusCode: 500, outcome: 'error', error: message, durationMs: Date.now() - started });
      options.telemetry?.recordSignupResult(false);
      sendJson(response, 500, { error: 'Signup failed. Try again or contact the operator.', requestId });
      return true;
    }
  };
}

type SignupInput = { inviteCode: string; slug: string; displayName: string; publicKey: unknown };

function parseSignupInput(body: unknown): SignupInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestError('Request body must be a JSON object with inviteCode, slug, displayName, and publicKey.');
  }
  const raw = body as Record<string, unknown>;

  const inviteCode = raw.inviteCode;
  // Enforce the exact minted shape (`inv_` + 32 hex) BEFORE any store lookup.
  // A short/partial code would otherwise collapse the prefix index to a broad
  // match and run a full scrypt verify against every candidate invite — an
  // unauthenticated CPU-amplification vector. Real codes always match this.
  if (typeof inviteCode !== 'string' || !/^inv_[0-9a-f]{32}$/.test(inviteCode)) {
    throw new BadRequestError('inviteCode must be the code you were given (it starts with "inv_").');
  }

  const slug = raw.slug;
  if (typeof slug !== 'string' || !managedAccountSchema.shape.slug.safeParse(slug).success) {
    throw new BadRequestError('slug must be 1-64 lowercase letters, digits, or hyphens (it becomes your tenant id and JWT issuer).');
  }

  const displayName = raw.displayName;
  if (typeof displayName !== 'string' || !displayName.trim() || displayName.length > MAX_NAME_LENGTH) {
    throw new BadRequestError(`displayName must be a non-empty string of at most ${MAX_NAME_LENGTH} characters.`);
  }

  return { inviteCode: inviteCode.trim(), slug, displayName, publicKey: raw.publicKey };
}

/**
 * Accepts an ES256 public JWK object or an SPKI PEM string. Private-key
 * material is rejected on the RAW input, before any stripping parser runs:
 * `jwtPublicKeySchema` is a plain z.object that would silently drop a private
 * JWK's `d` and store the public half — laundering the user's mistake.
 */
async function parseSignupPublicKey(raw: unknown): Promise<JwtPublicKey> {
  let jwk: JwtPublicKey;

  if (typeof raw === 'string') {
    if (raw.includes('PRIVATE KEY')) throw new BadRequestError(PRIVATE_KEY_MESSAGE);
    if (!raw.includes('BEGIN PUBLIC KEY')) {
      throw new BadRequestError('publicKey must be an ES256 public JWK object or an SPKI PEM ("-----BEGIN PUBLIC KEY-----").');
    }
    try {
      const { importSPKI, exportJWK } = await import('jose');
      const key = await importSPKI(raw, 'ES256', { extractable: true });
      const exported = await exportJWK(key);
      jwk = jwtPublicKeySchema.parse({ ...exported, alg: 'ES256' });
    } catch {
      throw new BadRequestError('publicKey PEM could not be parsed as an ES256 (P-256) public key.');
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const field of PRIVATE_JWK_FIELDS) {
      if (field in (raw as Record<string, unknown>)) throw new BadRequestError(PRIVATE_KEY_MESSAGE);
    }
    try {
      jwk = jwtPublicKeySchema.parse(raw);
    } catch {
      throw new BadRequestError('publicKey must be a valid ES256 public JWK (kty "EC", crv "P-256", x, y).');
    }
  } else {
    throw new BadRequestError('publicKey must be an ES256 public JWK object or an SPKI PEM string.');
  }

  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
    throw new BadRequestError('publicKey must be a valid ES256 public JWK (kty "EC", crv "P-256", x, y).');
  }

  // Round-trip through the verifier's import path so garbage coordinates fail
  // here, at signup, instead of at the user's first JWT authentication.
  try {
    await jwtPublicJwkToImportKey(jwk);
  } catch {
    throw new BadRequestError('publicKey is not a usable ES256 public key (the coordinates failed to import).');
  }

  return jwk;
}

type InviteLookup =
  | { ok: true; record: InviteCodeRecord }
  | { ok: false; reason: string; publicMessage: string };

async function findInviteByCode(store: ManagedIdentityStore, code: string): Promise<InviteLookup> {
  // Prefix index narrows candidates so unmatched codes never reach scrypt.
  const candidates = await store.getInviteByCodePrefix(apiKeyPrefix(code));
  for (const candidate of candidates) {
    if (!(await verifyApiKeySecret(code, candidate.codeHash))) continue;
    // Pre-checks give accurate errors; redeemInvite re-checks all three
    // atomically, so a stale answer here can never over-issue.
    if (candidate.status !== 'active') {
      return { ok: false, reason: 'invite_revoked', publicMessage: 'That invite code has been revoked.' };
    }
    if (candidate.expiresAt && candidate.expiresAt <= new Date().toISOString()) {
      return { ok: false, reason: 'invite_expired', publicMessage: 'That invite code has expired.' };
    }
    if (candidate.redemptions >= candidate.maxRedemptions) {
      return { ok: false, reason: 'invite_exhausted', publicMessage: 'That invite code has already been used.' };
    }
    return { ok: true, record: candidate };
  }
  return { ok: false, reason: 'invite_invalid', publicMessage: 'Invalid invite code.' };
}

async function compensateDeleteAccount(
  store: ManagedIdentityStore,
  accountId: string,
  requestId: string,
  log: (event: LogEvent) => void,
  onAuditEvent?: (event: AuditEvent) => void,
): Promise<void> {
  try {
    await store.deleteAccount(accountId);
  } catch (error) {
    // The account is disabled (inert), but it squats the slug until an
    // operator reaps it — make that loudly visible.
    log({ level: 'error', event: 'signup.orphan', transport: 'rest', requestId, accountId, error: error instanceof Error ? error.message : 'compensating delete failed' });
    onAuditEvent?.({
      requestId,
      actorType: 'public',
      action: 'signup.orphan',
      targetType: 'account',
      targetId: accountId,
      timestamp: new Date().toISOString(),
    });
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const value = raw?.trim() ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(value) && value > 0 ? value : fallback;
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
