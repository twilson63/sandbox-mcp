import test from 'node:test';
import assert from 'node:assert/strict';

import { authenticateBearerToken, loadApiKeys } from '../dist/server/auth.js';

test('loadApiKeys parses CSV env keys', () => {
  const keys = loadApiKeys({ SANDBOX_API_KEYS: 'alpha, beta ' });
  assert.equal(keys.length, 2);
  assert.equal(keys[0].key, 'alpha');
  assert.equal(keys[1].key, 'beta');
  assert.deepEqual(keys[0].scopes, ['read', 'write', 'exec']);
});

test('loadApiKeys parses JSON env keys', () => {
  const keys = loadApiKeys({
    SANDBOX_API_KEYS_JSON: JSON.stringify([{ name: 'scout', key: 'secret', scopes: ['read'] }]),
  });

  assert.equal(keys.length, 1);
  assert.equal(keys[0].name, 'scout');
  assert.equal(keys[0].key, 'secret');
  assert.deepEqual(keys[0].scopes, ['read']);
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
