import { timingSafeEqual } from 'node:crypto';

export type ApiKeyRecord = {
  name: string;
  key: string;
  scopes: string[];
};

export type AuthResult =
  | { ok: true; apiKey: ApiKeyRecord }
  | { ok: false; status: 401; error: string };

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
    }));
}

export function authenticateBearerToken(
  authorizationHeader: string | undefined,
  apiKeys: ApiKeyRecord[],
): AuthResult {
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

  for (const apiKey of apiKeys) {
    if (safeEqual(token, apiKey.key)) {
      return { ok: true, apiKey };
    }
  }

  return { ok: false, status: 401, error: 'Invalid API key' };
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
  };
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);

  if (leftBuffer.length !== rightBuffer.length) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}
