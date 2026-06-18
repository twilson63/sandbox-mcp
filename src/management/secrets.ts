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