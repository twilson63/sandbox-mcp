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
import { assertManagedIdentityStoreConformance } from './conformance/managedIdentity.mjs';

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

test('FileManagedIdentityStore: managed key secrets are never persisted in plaintext', async () => {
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
  assert.equal(await verifyApiKeySecret(createdKey.plaintextSecret, createdKey.record.secretHash), true);
});

test('FileManagedIdentityStore: recovers from malformed persisted state by resetting to empty store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-managed-'));
  const filePath = join(dir, 'managed.json');
  writeFileSync(filePath, '{"version":1,"accounts":[{"bad":true}],"keys":"oops"}');

  const store = new FileManagedIdentityStore({ filePath });
  assert.deepEqual(await store.listAccounts(), []);

  const account = await store.createAccount({ slug: 'team-three', displayName: 'Team Three' });
  assert.equal(account.slug, 'team-three');

  const persisted = JSON.parse(readFileSync(filePath, 'utf8'));
  assert.equal(persisted.version, 2);
  assert.equal(Array.isArray(persisted.accounts), true);
  assert.equal(Array.isArray(persisted.keys), true);
});

test('FileManagedIdentityStore: pre-invite-feature files load cleanly and invite plaintext is never persisted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-managed-'));
  const filePath = join(dir, 'managed.json');
  // A store file written before the invites feature existed: no `invites` key.
  writeFileSync(filePath, JSON.stringify({
    version: 2,
    accounts: [{
      accountId: 'acct-legacy',
      slug: 'legacy-team',
      displayName: 'Legacy Team',
      status: 'active',
      capabilities: {},
      createdAt: '2026-05-01T00:00:00.000Z',
      updatedAt: '2026-05-01T00:00:00.000Z',
    }],
    keys: [],
    jwtKeys: [],
  }));

  const store = new FileManagedIdentityStore({ filePath });
  assert.equal((await store.getAccountBySlug('legacy-team'))?.accountId, 'acct-legacy');
  assert.deepEqual(await store.listInvites(), []);

  const created = await store.createInvite({ note: 'first invite on legacy file' });
  const raw = readFileSync(filePath, 'utf8');
  assert.ok(!raw.includes(created.plaintextCode));
  assert.ok(raw.includes(created.record.codeHash));
  // Legacy account untouched by the write.
  assert.equal((await store.getAccountBySlug('legacy-team'))?.accountId, 'acct-legacy');
});

// Register the shared conformance suite for the File adapter.
function makeFileStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-managed-conf-'));
  return new FileManagedIdentityStore({ filePath: join(dir, 'managed.json') });
}

assertManagedIdentityStoreConformance('FileManagedIdentityStore', makeFileStore);