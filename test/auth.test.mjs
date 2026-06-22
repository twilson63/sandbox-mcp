import test from 'node:test';
import assert from 'node:assert/strict';

import { apiKeyPrefix, hashApiKeySecret } from '../dist/management/index.js';
import { authenticateBearerToken, authenticateManagementKey, authenticateSandboxRequest, loadApiKeys } from '../dist/server/auth.js';

test('loadApiKeys parses CSV env keys', () => {
  const keys = loadApiKeys({ SANDBOX_API_KEYS: 'alpha, beta ' });
  assert.equal(keys.length, 2);
  assert.equal(keys[0].key, 'alpha');
  assert.equal(keys[1].key, 'beta');
  assert.deepEqual(keys[0].scopes, ['read', 'write', 'exec']);
  assert.deepEqual(keys[0].capabilities, {});
  assert.deepEqual(keys[1].capabilities, {});
});

test('loadApiKeys parses JSON env keys', () => {
  const keys = loadApiKeys({
    SANDBOX_API_KEYS_JSON: JSON.stringify([{ name: 'scout', key: 'secret', scopes: ['read'] }]),
  });

  assert.equal(keys.length, 1);
  assert.equal(keys[0].name, 'scout');
  assert.equal(keys[0].key, 'secret');
  assert.deepEqual(keys[0].scopes, ['read']);
  assert.deepEqual(keys[0].capabilities, {});
});

test('authenticateBearerToken accepts valid bearer token', () => {
  const result = authenticateBearerToken('Bearer secret', [{ name: 'scout', key: 'secret', scopes: ['read'] }]);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.apiKey.name, 'scout');
  }
});

test('authenticateBearerToken rejects missing and invalid tokens', () => {
  const apiKeys = [{ name: 'scout', key: 'secret', scopes: ['read'] }];

  assert.deepEqual(authenticateBearerToken(undefined, apiKeys), {
    ok: false,
    status: 401,
    error: 'Missing Authorization header',
  });

  assert.deepEqual(authenticateBearerToken('Basic secret', apiKeys), {
    ok: false,
    status: 401,
    error: 'Authorization header must use Bearer token format',
  });

  assert.deepEqual(authenticateBearerToken('Bearer wrong', apiKeys), {
    ok: false,
    status: 401,
    error: 'Invalid API key',
  });
});

test('authenticateManagementKey accepts configured management key and rejects others', () => {
  assert.deepEqual(authenticateManagementKey('Bearer manage-secret', 'manage-secret'), { ok: true });
  assert.deepEqual(authenticateManagementKey('Bearer wrong', 'manage-secret'), {
    ok: false,
    status: 401,
    error: 'Invalid management key',
  });
  assert.deepEqual(authenticateManagementKey(undefined, 'manage-secret'), {
    ok: false,
    status: 401,
    error: 'Missing Authorization header',
  });
  assert.deepEqual(authenticateManagementKey('Bearer manage-secret', undefined), {
    ok: false,
    status: 503,
    error: 'Management API not configured yet. Set ADMIN_TOKEN or SANDBOX_MANAGEMENT_KEY and redeploy.',
  });
});

test('authenticateSandboxRequest accepts managed keys for active accounts only', async () => {
  const managedSecret = 'managed-secret';
  const disabledSecret = 'disabled-secret';

  const managedIdentityStore = {
    async getKeyByPrefix(prefix) {
      const results = [];
      if (prefix === apiKeyPrefix(managedSecret)) {
        results.push({
          keyId: 'key-1',
          accountId: 'acct-1',
          name: 'primary',
          keyPrefix: apiKeyPrefix(managedSecret),
          secretHash: hashApiKeySecret(managedSecret),
          status: 'active',
          scopes: ['read'],
          capabilityOverrides: { persistenceAllowed: false },
          createdAt: '2026-05-01T00:00:00.000Z',
          updatedAt: '2026-05-01T00:00:00.000Z',
          lastUsedAt: null,
        });
      }
      if (prefix === apiKeyPrefix(disabledSecret)) {
        results.push({
          keyId: 'key-2',
          accountId: 'acct-2',
          name: 'primary',
          keyPrefix: apiKeyPrefix(disabledSecret),
          secretHash: hashApiKeySecret(disabledSecret),
          status: 'disabled',
          scopes: ['read'],
          capabilityOverrides: {},
          createdAt: '2026-05-01T00:00:00.000Z',
          updatedAt: '2026-05-01T00:00:00.000Z',
          lastUsedAt: null,
        });
      }
      return results;
    },
    async getAccount(accountId) {
      if (accountId === 'acct-1') return {
        accountId: 'acct-1', slug: 'team-one', displayName: 'Team One', status: 'active', capabilities: { maxSandboxes: 2, persistenceAllowed: true }, createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-01T00:00:00.000Z',
      };
      if (accountId === 'acct-2') return {
        accountId: 'acct-2', slug: 'team-two', displayName: 'Team Two', status: 'disabled', capabilities: {}, createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-01T00:00:00.000Z',
      };
      return null;
    },
  };

  const valid = await authenticateSandboxRequest('Bearer managed-secret', [], managedIdentityStore);
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.apiKey.name, 'team-one');
    assert.deepEqual(valid.apiKey.scopes, ['read']);
    assert.deepEqual(valid.apiKey.capabilities, { maxSandboxes: 2, persistenceAllowed: false });
  }

  assert.deepEqual(await authenticateSandboxRequest('Bearer disabled-secret', [], managedIdentityStore), {
    ok: false,
    status: 401,
    error: 'Invalid API key',
  });

  assert.deepEqual(await authenticateSandboxRequest('Bearer no-such-key', [], managedIdentityStore), {
    ok: false,
    status: 401,
    error: 'Invalid API key',
  });
});