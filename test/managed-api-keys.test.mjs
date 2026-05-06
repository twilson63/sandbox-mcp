import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  FileManagedIdentityStore,
  managedAccountSchema,
  managedApiKeySchema,
  verifyApiKeySecret,
} from '../dist/management/index.js';

test('managed account and key schemas validate expected records', () => {
  const account = managedAccountSchema.parse({
    accountId: 'acct-1',
    slug: 'team-one',
    displayName: 'Team One',
    status: 'active',
    capabilities: { maxSandboxes: 3, persistenceAllowed: true, extraFlag: true },
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-05-01T00:00:00.000Z',
  });

  const key = managedApiKeySchema.parse({
    keyId: 'key-1',
    accountId: 'acct-1',
    name: 'default',
    keyPrefix: 'smcp_123',
    secretHash: 's1$salt$hash',
    status: 'active',
    scopes: ['read'],
    capabilityOverrides: { customImagesAllowed: false },
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-05-01T00:00:00.000Z',
    lastUsedAt: null,
  });

  assert.equal(account.slug, 'team-one');
  assert.equal(key.name, 'default');
});

test('managed schemas reject malformed records deterministically', () => {
  assert.throws(() => managedAccountSchema.parse({
    accountId: 'acct-1',
    slug: 'Bad Slug',
    displayName: 'Broken',
    status: 'active',
    capabilities: {},
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-05-01T00:00:00.000Z',
  }), /slug must be lowercase letters, digits, or hyphens/);

  assert.throws(() => managedApiKeySchema.parse({
    keyId: 'key-1',
    accountId: 'acct-1',
    name: 'default',
    keyPrefix: 'smcp_123',
    secretHash: 'hash',
    status: 'paused',
    scopes: ['read'],
    capabilityOverrides: {},
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-05-01T00:00:00.000Z',
    lastUsedAt: null,
  }), /Invalid option/);
});

test('file-backed managed identity store supports account and key CRUD', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-managed-'));
  const filePath = join(dir, 'managed.json');
  const store = new FileManagedIdentityStore({ filePath });

  const account = await store.createAccount({
    slug: 'team-one',
    displayName: 'Team One',
    capabilities: { maxSandboxes: 2, persistenceAllowed: true },
  });

  assert.equal((await store.getAccount(account.accountId))?.slug, 'team-one');
  assert.equal((await store.getAccountBySlug('team-one'))?.accountId, account.accountId);
  assert.equal((await store.listAccounts()).length, 1);

  const updatedAccount = await store.updateAccount(account.accountId, {
    displayName: 'Team One Renamed',
    capabilities: { maxSandboxes: 5, persistenceAllowed: false },
  });
  assert.equal(updatedAccount?.displayName, 'Team One Renamed');
  assert.equal(updatedAccount?.capabilities.maxSandboxes, 5);

  const createdKey = await store.createKey({
    accountId: account.accountId,
    name: 'primary',
    scopes: ['read', 'write'],
    capabilityOverrides: { customImagesAllowed: false },
  });

  assert.equal(createdKey.record.accountId, account.accountId);
  assert.deepEqual((await store.listKeys(account.accountId)).map((key) => key.keyId), [createdKey.record.keyId]);
  assert.equal((await store.getKey(createdKey.record.keyId))?.name, 'primary');
  assert.equal((await store.getKeyBySecret(createdKey.plaintextSecret))?.keyId, createdKey.record.keyId);

  const updatedKey = await store.updateKey(createdKey.record.keyId, {
    status: 'disabled',
    scopes: ['read'],
    lastUsedAt: '2026-05-02T00:00:00.000Z',
  });
  assert.equal(updatedKey?.status, 'disabled');
  assert.deepEqual(updatedKey?.scopes, ['read']);

  const rotated = await store.rotateKey(createdKey.record.keyId);
  assert.ok(rotated);
  assert.notEqual(rotated?.plaintextSecret, createdKey.plaintextSecret);
  assert.equal((await store.getKeyBySecret(createdKey.plaintextSecret))?.keyId ?? null, null);
  assert.equal((await store.getKeyBySecret(rotated.plaintextSecret))?.keyId, createdKey.record.keyId);

  assert.equal(await store.deleteKey(createdKey.record.keyId), true);
  assert.equal(await store.deleteKey(createdKey.record.keyId), false);
  assert.deepEqual(await store.listKeys(account.accountId), []);
});

test('deleteAccount removes account and cascades its keys atomically', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-managed-'));
  const filePath = join(dir, 'managed.json');
  const store = new FileManagedIdentityStore({ filePath });

  // Account with no keys → deleted, 0 cascaded
  const empty = await store.createAccount({ slug: 'empty', displayName: 'Empty' });
  const emptyResult = await store.deleteAccount(empty.accountId);
  assert.deepEqual(emptyResult, { deleted: true, cascadedKeys: 0 });
  assert.equal(await store.getAccount(empty.accountId), null);

  // Re-deleting same account → not deleted
  const repeat = await store.deleteAccount(empty.accountId);
  assert.deepEqual(repeat, { deleted: false, cascadedKeys: 0 });

  // Unknown account → not deleted
  const missing = await store.deleteAccount('does-not-exist');
  assert.deepEqual(missing, { deleted: false, cascadedKeys: 0 });

  // Account with keys → deleted, all keys gone
  const withKeys = await store.createAccount({ slug: 'with-keys', displayName: 'With Keys' });
  const k1 = await store.createKey({ accountId: withKeys.accountId, name: 'one' });
  const k2 = await store.createKey({ accountId: withKeys.accountId, name: 'two' });

  // Sibling account's keys must survive
  const sibling = await store.createAccount({ slug: 'sibling', displayName: 'Sibling' });
  const sk = await store.createKey({ accountId: sibling.accountId, name: 'sib' });

  const cascadeResult = await store.deleteAccount(withKeys.accountId);
  assert.deepEqual(cascadeResult, { deleted: true, cascadedKeys: 2 });
  assert.equal(await store.getAccount(withKeys.accountId), null);
  assert.equal(await store.getKey(k1.record.keyId), null);
  assert.equal(await store.getKey(k2.record.keyId), null);
  assert.equal(await store.getKeyBySecret(k1.plaintextSecret), null);

  // Sibling still intact
  assert.equal((await store.getAccount(sibling.accountId))?.slug, 'sibling');
  assert.equal((await store.getKey(sk.record.keyId))?.name, 'sib');
});

test('managed key secrets are stored hashed and never persisted in plaintext', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-managed-'));
  const filePath = join(dir, 'managed.json');
  const store = new FileManagedIdentityStore({ filePath });

  const account = await store.createAccount({ slug: 'team-two', displayName: 'Team Two' });
  const createdKey = await store.createKey({
    accountId: account.accountId,
    name: 'primary',
    secret: 'smcp_super_secret_value',
  });

  const raw = readFileSync(filePath, 'utf8');
  assert.ok(!raw.includes(createdKey.plaintextSecret));
  assert.ok(raw.includes(createdKey.record.secretHash));
  assert.equal(verifyApiKeySecret(createdKey.plaintextSecret, createdKey.record.secretHash), true);
});

test('managed identity store recovers from malformed persisted state by resetting to empty store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-managed-'));
  const filePath = join(dir, 'managed.json');
  writeFileSync(filePath, '{"version":1,"accounts":[{"bad":true}],"keys":"oops"}');

  const store = new FileManagedIdentityStore({ filePath });
  assert.deepEqual(await store.listAccounts(), []);

  const account = await store.createAccount({ slug: 'team-three', displayName: 'Team Three' });
  assert.equal(account.slug, 'team-three');

  const persisted = JSON.parse(readFileSync(filePath, 'utf8'));
  assert.equal(persisted.version, 1);
  assert.equal(Array.isArray(persisted.accounts), true);
  assert.equal(Array.isArray(persisted.keys), true);
});
