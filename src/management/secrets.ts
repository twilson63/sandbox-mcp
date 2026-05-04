import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const KEY_SECRET_PREFIX = 'smcp_';
const HASH_VERSION = 's1';

export function generateApiKeySecret(): string {
  return `${KEY_SECRET_PREFIX}${randomBytes(24).toString('hex')}`;
}

export function hashApiKeySecret(secret: string): string {
  const salt = randomBytes(16).toString('hex');
  const digest = scryptSync(secret, salt, 32).toString('hex');
  return `${HASH_VERSION}$${salt}$${digest}`;
}

export function verifyApiKeySecret(secret: string, encodedHash: string): boolean {
  const [version, salt, digest] = encodedHash.split('$');
  if (version !== HASH_VERSION || !salt || !digest) return false;

  const expected = Buffer.from(digest, 'hex');
  const actual = scryptSync(secret, salt, expected.length);
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

export function apiKeyPrefix(secret: string): string {
  return secret.slice(0, Math.min(secret.length, 12));
}
