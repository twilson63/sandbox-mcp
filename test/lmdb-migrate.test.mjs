import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { FileManagedIdentityStore } from '../dist/management/fileStore.js';
import { LmdbManagedIdentityStore } from '../dist/management/lmdbStore.js';
import { LmdbSandboxStateStore } from '../dist/sandbox/lmdbStateStore.js';
import { importLegacyFilesToLmdb } from '../dist/sandbox/lmdbMigrate.js';
import { apiKeyPrefix } from '../dist/management/index.js';

const TEST_PUBLIC_JWK = {
  kty: 'EC',
  crv: 'P-256',
  x: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  y: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
  alg: 'ES256',
};

function writeLegacyStateFile(dir, state) {
  writeFileSync(join(dir, 'sandbox-state.json'), JSON.stringify(state));
}

function writeLegacyManagedFile(dir, store) {
  writeFileSync(join(dir, 'managed.json'), JSON.stringify(store));
}

test('migration: imports legacy v2 sandbox state + managed keys into LMDB verbatim', async () => {
  const legacyDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-migrate-src-'));
  const lmdbDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-migrate-lmdb-'));

  writeLegacyStateFile(legacyDir, {
    version: 2,
    tenants: {
      default: { sandboxes: { default: { sandboxId: 'sbx-tom' }, crm: { sandboxId: 'sbx-crm' } } },
      bill: { sandboxes: { default: { sandboxId: 'sbx-bill' } } },
    },
  });

  // Build a real managed store file with hashed keys via the File adapter.
  const fileStore = new FileManagedIdentityStore({ filePath: join(legacyDir, 'managed.json') });
  const account = await fileStore.createAccount({ slug: 'migrated-team', displayName: 'Migrated', capabilities: { maxSandboxes: 3 } });
  const key = await fileStore.createKey({ accountId: account.accountId, name: 'primary' });
  const jwtKey = await fileStore.createJwtKey({ accountId: account.accountId, name: 'jwt-primary', publicKey: TEST_PUBLIC_JWK, scopes: ['read'] });
  // Ensure the file is flushed to disk (File adapter writes on each mutation).
  readFileSync(join(legacyDir, 'managed.json'), 'utf8');

  // Target LMDB stores (empty to start).
  const lmdbEnv = { LMDB_PATH: lmdbDir };
  const stateStore = new LmdbSandboxStateStore({ env: lmdbEnv, dropOnOpen: true });
  const identityStore = new LmdbManagedIdentityStore({ env: lmdbEnv });

  const result = await importLegacyFilesToLmdb(stateStore, identityStore, {
    stateFilePath: join(legacyDir, 'sandbox-state.json'),
    managedFilePath: join(legacyDir, 'managed.json'),
  });

  assert.equal(result.skipped, false);
  assert.equal(result.importedSandboxes, 3);
  assert.equal(result.importedAccounts, 1);
  assert.equal(result.importedKeys, 1);
  assert.equal(result.importedJwtKeys, 1);

  // State imported verbatim.
  assert.equal(await stateStore.getSandboxId('default', 'default'), 'sbx-tom');
  assert.equal(await stateStore.getSandboxId('default', 'crm'), 'sbx-crm');
  assert.equal(await stateStore.getSandboxId('bill', 'default'), 'sbx-bill');
  assert.equal(await stateStore.countTenantSandboxes('default'), 2);

  // Managed identity imported verbatim: same accountId/keyId, secret still works.
  const importedAccount = (await identityStore.listAccounts())[0];
  assert.equal(importedAccount.accountId, account.accountId);
  assert.equal(importedAccount.slug, 'migrated-team');
  const importedKey = await identityStore.getKey(key.record.keyId);
  assert.ok(importedKey, 'keyId preserved across migration');
  assert.equal(importedKey?.secretHash, key.record.secretHash, 'secretHash preserved — no re-issue');
  assert.equal((await identityStore.getKeyBySecret(key.plaintextSecret))?.keyId, key.record.keyId);
  const importedJwtKey = await identityStore.getJwtKey(jwtKey.record.keyId);
  assert.equal(importedJwtKey?.name, 'jwt-primary');
  assert.deepEqual(importedJwtKey?.scopes, ['read']);

  // Prefix index rebuilt for the migrated key.
  const candidates = await identityStore.getKeyByPrefix(apiKeyPrefix(key.plaintextSecret));
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].keyId, key.record.keyId);
});

test('migration: is idempotent — re-running does not duplicate', async () => {
  const legacyDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-migrate-idem-src-'));
  const lmdbDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-migrate-idem-lmdb-'));

  writeLegacyStateFile(legacyDir, {
    version: 2,
    tenants: { default: { sandboxes: { default: { sandboxId: 'sbx-1' } } } },
  });
  writeLegacyManagedFile(legacyDir, { version: 1, accounts: [], keys: [] });

  const lmdbEnv = { LMDB_PATH: lmdbDir };
  const stateStore = new LmdbSandboxStateStore({ env: lmdbEnv, dropOnOpen: true });
  const identityStore = new LmdbManagedIdentityStore({ env: lmdbEnv });

  const first = await importLegacyFilesToLmdb(stateStore, identityStore, {
    stateFilePath: join(legacyDir, 'sandbox-state.json'),
    managedFilePath: join(legacyDir, 'managed.json'),
  });
  assert.equal(first.skipped, false);
  assert.equal(first.importedSandboxes, 1);

  const second = await importLegacyFilesToLmdb(stateStore, identityStore, {
    stateFilePath: join(legacyDir, 'sandbox-state.json'),
    managedFilePath: join(legacyDir, 'managed.json'),
  });
  assert.equal(second.skipped, true);
  assert.equal(second.importedSandboxes, 0);
  assert.equal(second.importedAccounts, 0);

  assert.equal(await stateStore.countTenantSandboxes('default'), 1);
});

test('migration: handles legacy singleton { sandboxId } state file', async () => {
  const legacyDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-migrate-legacy-src-'));
  const lmdbDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-migrate-legacy-lmdb-'));

  writeFileSync(join(legacyDir, 'sandbox-state.json'), JSON.stringify({ sandboxId: 'legacy-sbx' }));

  const lmdbEnv = { LMDB_PATH: lmdbDir };
  const stateStore = new LmdbSandboxStateStore({ env: lmdbEnv, dropOnOpen: true });
  const identityStore = new LmdbManagedIdentityStore({ env: lmdbEnv });

  const result = await importLegacyFilesToLmdb(stateStore, identityStore, {
    stateFilePath: join(legacyDir, 'sandbox-state.json'),
  });

  assert.equal(result.importedSandboxes, 1);
  assert.equal(await stateStore.getSandboxId('default', 'default'), 'legacy-sbx');
});

test('migration: missing legacy files is a no-op (not an error)', async () => {
  const lmdbDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-migrate-empty-lmdb-'));
  const lmdbEnv = { LMDB_PATH: lmdbDir };
  const stateStore = new LmdbSandboxStateStore({ env: lmdbEnv, dropOnOpen: true });
  const identityStore = new LmdbManagedIdentityStore({ env: lmdbEnv });

  const result = await importLegacyFilesToLmdb(stateStore, identityStore, {
    stateFilePath: '/does/not/exist/sandbox-state.json',
    managedFilePath: '/does/not/exist/managed.json',
  });

  assert.equal(result.skipped, false);
  assert.equal(result.importedSandboxes, 0);
  assert.equal(result.importedAccounts, 0);
  assert.equal(result.importedKeys, 0);
  assert.deepEqual(await stateStore.listAll(), []);
  assert.deepEqual(await identityStore.listAccounts(), []);
});