import { timingSafeEqual } from 'node:crypto';

import type { ManagedIdentityStore } from '../management/storage.js';
import { apiKeyPrefix, verifyApiKeySecret } from '../management/secrets.js';
import type { CapabilitySet } from '../management/types.js';
import { mergeCapabilities } from './authorization.js';

export type ApiKeyRecord = {
  name: string;
  key: string;
  scopes: string[];
  capabilities: CapabilitySet;
};

export type AuthResult =
  | { ok: true; apiKey: ApiKeyRecord }
  | { ok: false; status: 401; error: string };

export type ManagementAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; error: string };

export function loadApiKeys(env: Record<string, string | undefined> = process.env): ApiKeyRecord[] {
  const fromJson = env.SANDBOX_API_KEYS_JSON?.trim();
  if (fromJson) {
    const parsed = JSON.parse(fromJson) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error('SANDBOX_API_KEYS_JSON must be a JSON array');
    }

    return parsed.map((item, index) => normalizeApiKeyRecord(item, `key-${index + 1}`));
  }

  const fromCsv = env.SANDBOX_API_KEYS?.trim();
  if (!fromCsv) return [];

  return fromCsv
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .map((key, index) => ({
      name: `key-${index + 1}`,
      key,
      scopes: ['read', 'write', 'exec'],
      capabilities: {},
    }));
}

export function authenticateBearerToken(
  authorizationHeader: string | undefined,
  apiKeys: ApiKeyRecord[],
): AuthResult {
  const parsed = parseBearerToken(authorizationHeader);
  if (!parsed.ok) return parsed;

  for (const apiKey of apiKeys) {
    if (safeEqual(parsed.token, apiKey.key)) {
      return { ok: true, apiKey };
    }
  }

  return { ok: false, status: 401, error: 'Invalid API key' };
}

export async function authenticateSandboxRequest(
  authorizationHeader: string | undefined,
  apiKeys: ApiKeyRecord[],
  managedIdentityStore?: ManagedIdentityStore,
): Promise<AuthResult> {
  const parsed = parseBearerToken(authorizationHeader);
  if (!parsed.ok) return parsed;

  // 1. Env-backed keys (fast path for local development)
  for (const apiKey of apiKeys) {
    if (safeEqual(parsed.token, apiKey.key)) {
      return { ok: true, apiKey };
    }
  }

  // 2. Managed secret keys (prefix-indexed scrypt verify)
  if (managedIdentityStore) {
    const prefix = apiKeyPrefix(parsed.token);
    const candidates = await managedIdentityStore.getKeyByPrefix(prefix);
    for (const candidate of candidates) {
      if (candidate.status !== 'active') continue;
      if (!(await verifyApiKeySecret(parsed.token, candidate.secretHash))) continue;

      const account = await managedIdentityStore.getAccount(candidate.accountId);
      if (account && account.status === 'active') {
        return {
          ok: true,
          apiKey: {
            name: account.slug,
            key: parsed.token,
            scopes: candidate.scopes,
            capabilities: mergeCapabilities(account.capabilities, candidate.capabilityOverrides),
          },
        };
      }
    }

    // 3. JWT keys (Scout Studio org JWT Bearer tokens)
    const jwtResult = await authenticateJwtToken(authorizationHeader, managedIdentityStore);
    if (jwtResult.ok) return jwtResult;
  }

  return { ok: false, status: 401, error: 'Invalid API key' };
}

export function authenticateManagementKey(
  authorizationHeader: string | undefined,
  managementKey: string | undefined,
): ManagementAuthResult {
  const configuredKey = managementKey?.trim();
  if (!configuredKey) {
    return { ok: false, status: 503, error: 'Management API not configured yet. Set ADMIN_TOKEN or SANDBOX_MANAGEMENT_KEY and redeploy.' };
  }

  const parsed = parseBearerToken(authorizationHeader);
  if (!parsed.ok) return parsed;

  return safeEqual(parsed.token, configuredKey)
    ? { ok: true }
    : { ok: false, status: 401, error: 'Invalid management key' };
}

function normalizeApiKeyRecord(input: unknown, fallbackName: string): ApiKeyRecord {
  if (!input || typeof input !== 'object') {
    throw new Error('Each API key record must be an object');
  }

  const record = input as { name?: unknown; key?: unknown; scopes?: unknown };
  if (typeof record.key !== 'string' || !record.key.trim()) {
    throw new Error('Each API key record must include a non-empty string key');
  }

  return {
    name: typeof record.name === 'string' && record.name.trim() ? record.name : fallbackName,
    key: record.key,
    scopes: Array.isArray(record.scopes)
      ? record.scopes.filter((scope): scope is string => typeof scope === 'string' && !!scope.trim())
      : ['read', 'write', 'exec'],
    capabilities: {},
  };
}

function parseBearerToken(authorizationHeader: string | undefined): { ok: true; token: string } | { ok: false; status: 401; error: string } {
  if (!authorizationHeader) {
    return { ok: false, status: 401, error: 'Missing Authorization header' };
  }

  const match = authorizationHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return { ok: false, status: 401, error: 'Authorization header must use Bearer token format' };
  }

  const token = match[1].trim();
  if (!token) {
    return { ok: false, status: 401, error: 'Bearer token is empty' };
  }

  return { ok: true, token };
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);

  if (leftBuffer.length !== rightBuffer.length) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}
// ─── JWT authentication ─────────────────────────────────────────────────────

import type { JwtPayload } from '../management/secrets.js';
import {
  looksLikeJwt,
  parseJwtHeader,
  jwtPublicJwkToImportKey,
} from '../management/secrets.js';

export type JwtClaims = {
  issuer: string;
  subject: string;
  kid: string;
  scopes: string[];
  capabilities: CapabilitySet;
};

/**
 * Verify a JWT Bearer token against a stored public key.
 *
 * Flow:
 *   1. Parse JWT header → get `kid` and `alg`
 *   2. Look up public key by kid in managed identity store
 *   3. Verify signature using jose
 *   4. Validate account status, key status, and expiration
 *   5. Extract scopes + capabilities from JWT claims
 *
 * Returns { ok: true, apiKey } on success, { ok: false } on failure.
 */
export async function authenticateJwtToken(
  authorizationHeader: string | undefined,
  managedIdentityStore?: ManagedIdentityStore,
): Promise<AuthResult> {
  const parsed = parseBearerToken(authorizationHeader);
  if (!parsed.ok) return parsed;

  // Fast path: skip if token doesn't look like a JWT
  if (!looksLikeJwt(parsed.token)) {
    return { ok: false, status: 401, error: 'Invalid token format' };
  }

  if (!managedIdentityStore) {
    return { ok: false, status: 401, error: 'JWT authentication not configured' };
  }

  // 1. Parse JWT header
  const header = parseJwtHeader(parsed.token);
  if (!header || !header.kid) {
    return { ok: false, status: 401, error: 'Malformed JWT header' };
  }

  // 2. Look up public key by kid
  const jwtKey = await managedIdentityStore.getJwtKeyByKeyId(header.kid);
  if (!jwtKey) {
    return { ok: false, status: 401, error: 'Unknown JWT key' };
  }

  // 3. Check key and account status
  if (jwtKey.status !== 'active') {
    return { ok: false, status: 401, error: 'JWT key is not active' };
  }

  const account = await managedIdentityStore.getAccount(jwtKey.accountId);
  if (!account || account.status !== 'active') {
    return { ok: false, status: 401, error: 'Account is not active' };
  }

  // 4. Verify signature using jose
  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await jwtPublicJwkToImportKey(jwtKey.publicKey);
  } catch (err) {
    return { ok: false, status: 401, error: `JWT key verification error: ${err instanceof Error ? err.message : 'unknown'}` };
  }

  let claims: JwtPayload;
  try {
    const { payload } = await import('jose').then((jose) =>
      jose.jwtVerify(parsed.token, cryptoKey, {
        algorithms: ['ES256'],
      }),
    );
    claims = payload as unknown as JwtPayload;
  } catch {
    return { ok: false, status: 401, error: 'JWT signature verification failed' };
  }

  // 5. Validate expiration
  if (typeof claims.exp !== 'number' || claims.exp < Math.floor(Date.now() / 1000)) {
    return { ok: false, status: 401, error: 'JWT token has expired' };
  }

  // 6. Validate required claims and bind them to the stored account/key.
  if (typeof claims.iss !== 'string' || !claims.iss.trim()) {
    return { ok: false, status: 401, error: 'JWT missing required claim: iss' };
  }
  if (claims.iss !== account.slug) {
    return { ok: false, status: 401, error: 'JWT issuer does not match account' };
  }
  if (typeof claims.sub !== 'string' || !claims.sub.trim()) {
    return { ok: false, status: 401, error: 'JWT missing required claim: sub' };
  }
  if (claims.sub !== account.accountId || claims.sub !== jwtKey.accountId) {
    return { ok: false, status: 401, error: 'JWT subject does not match account' };
  }
  if (!Array.isArray(claims.scopes) || claims.scopes.length === 0 || claims.scopes.some((scope) => typeof scope !== 'string' || !scope.trim())) {
    return { ok: false, status: 401, error: 'JWT missing required claim: scopes' };
  }
  const requestedScopes = claims.scopes as string[];
  const extraScopes = requestedScopes.filter((scope) => !jwtKey.scopes.includes(scope));
  if (extraScopes.length > 0) {
    return { ok: false, status: 401, error: `JWT scopes exceed registered key scopes: ${extraScopes.join(', ')}` };
  }

  // 7. Build AuthResult from stored account/key policy. JWT claims may narrow
  // scopes, but may not select the tenant or expand capabilities.
  return {
    ok: true,
    apiKey: {
      name: account.slug,
      key: parsed.token,
      scopes: requestedScopes,
      capabilities: mergeCapabilities(account.capabilities ?? {}, jwtKey.capabilityOverrides ?? {}),
    },
  };
}
