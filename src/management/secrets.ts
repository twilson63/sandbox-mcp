import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const KEY_SECRET_PREFIX = 'smcp_';
const HASH_VERSION = 's1';

const scryptAsync = promisify(scrypt);

export function generateApiKeySecret(): string {
  return `${KEY_SECRET_PREFIX}${randomBytes(24).toString('hex')}`;
}

export function hashApiKeySecret(secret: string): string {
  const salt = randomBytes(16).toString('hex');
  const digest = scryptSync(secret, salt, 32).toString('hex');
  return `${HASH_VERSION}$${salt}$${digest}`;
}

/**
 * Verify a plaintext secret against a stored hash.
 *
 * Async so the request path never blocks the event loop on scrypt. Timing-safe
 * comparison guards against timing leaks; the prefix index narrows candidates
 * first so we only scrypt-verify the matching prefix set.
 */
export async function verifyApiKeySecret(secret: string, encodedHash: string): Promise<boolean> {
  const [version, salt, digest] = encodedHash.split('$');
  if (version !== HASH_VERSION || !salt || !digest) return false;

  const expected = Buffer.from(digest, 'hex');
  const actual = (await scryptAsync(secret, salt, expected.length)) as Buffer;
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

export function apiKeyPrefix(secret: string): string {
  return secret.slice(0, Math.min(secret.length, 12));
}

const INVITE_CODE_PREFIX = 'inv_';

/**
 * Generate a self-serve signup invite code: `inv_` + 32 hex chars (128 bits).
 * The `inv_` prefix keeps codes visually distinct from `smcp_` API keys.
 * Stored scrypt-hashed via `hashApiKeySecret`, indexed by `apiKeyPrefix`.
 */
export function generateInviteCode(): string {
  return `${INVITE_CODE_PREFIX}${randomBytes(16).toString('hex')}`;
}
// ─── JWT helpers (used by auth layer) ────────────────────────────────────────

import type { JwtKeyRecord } from './types.js';

/**
 * Minimal JWT shape extracted from the encoded header / payload.
 */
export type JwtPayload = {
  iss?: unknown;
  sub?: unknown;
  exp?: unknown;
  scopes?: unknown;
  capabilities?: unknown;
};

export type JwtHeader = {
  alg: string;
  kid: string;
  typ?: string;
};

/**
 * Quick heuristic to check whether a string looks like a JWT
 * (three base64url segments separated by dots).
 */
export function looksLikeJwt(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  return parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p) && p.length > 0);
}

/**
 * Base64url-decode a JWT segment.
 */
export function base64urlDecode(str: string): string {
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) base64 += '=';
  return Buffer.from(base64, 'base64').toString('utf8');
}

/**
 * Parse a JWT header from the raw token string without verifying.
 */
export function parseJwtHeader(token: string): JwtHeader | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const headerJson = base64urlDecode(parts[0]);
    return JSON.parse(headerJson) as JwtHeader;
  } catch {
    return null;
  }
}

/**
 * Convert a stored public key JWK to a jose import key format.
 *
 * Supports ES256 (EC P-256) as the primary curve. The function validates that
 * all required JWK fields are present before proceeding.
 */
export async function jwtPublicJwkToImportKey(jwk: JwtKeyRecord['publicKey']): Promise<CryptoKey> {
  const { importJWK } = await import('jose');
  const jwkObj: Record<string, unknown> = { ...jwk };

  // Validate ES256 (EC P-256) JWK structure
  if (jwkObj.kty !== 'EC') {
    throw new Error(`Unsupported JWT key type: ${jwkObj.kty ?? 'unknown'}`);
  }
  if (!jwkObj.crv || jwkObj.crv !== 'P-256') {
    throw new Error(`Unsupported curve: ${jwkObj.crv ?? 'unknown'} (expected P-256)`);
  }
  if (!jwkObj.x || !jwkObj.y) {
    throw new Error('ES256 JWK must include x and y coordinates');
  }

  jwkObj.alg = jwkObj.alg ?? 'ES256';
  const result = await importJWK(jwkObj);
  if (!(result instanceof CryptoKey)) {
    throw new Error('importJWK returned a symmetric key instead of an asymmetric CryptoKey');
  }
  return result;
}
