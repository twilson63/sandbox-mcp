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

  for (const apiKey of apiKeys) {
    if (safeEqual(parsed.token, apiKey.key)) {
      return { ok: true, apiKey };
    }
  }

  if (managedIdentityStore) {
    // Prefix-indexed auth: derive the key prefix from the presented secret and
    // ask the store only for candidates whose stored keyPrefix matches, then
    // timing-safe scrypt-verify each candidate. No all-keys scan, no
    // synchronous scrypt on the request path.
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
  }

  return { ok: false, status: 401, error: 'Invalid API key' };
}

export function authenticateManagementKey(
  authorizationHeader: string | undefined,
  managementKey: string | undefined,
): ManagementAuthResult {
  const configuredKey = managementKey?.trim();
  if (!configuredKey) {
    return { ok: false, status: 503, error: 'Management API not configured yet. Set SANDBOX_MANAGEMENT_KEY and redeploy.' };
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