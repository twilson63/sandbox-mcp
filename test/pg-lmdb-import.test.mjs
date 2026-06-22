import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PGlite } from '@electric-sql/pglite';

import { LmdbSandboxStateStore } from '../dist/sandbox/lmdbStateStore.js';
import { LmdbManagedIdentityStore } from '../dist/management/lmdbStore.js';
import { PgSandboxStateStore } from '../dist/sandbox/pgStateStore.js';
import { PgManagedIdentityStore } from '../dist/management/pgStore.js';
import { importLmdbToPostgres } from '../dist/sandbox/pgMigrate.js';

const TEST_PUBLIC_JWK = {
  kty: 'EC',
  crv: 'P-256',
  x: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  y: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
  alg: 'ES256',
};

function createPglitePool(db) {
  return {
    async query(text, params) { return db.query(text, params); },
    async connect() {
      return { async query(text, params) { return db.query(text, params); }, release() {} };
    },
    async close() { await db.close(); },
  };
}

async function makePgliteBackend() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-lmdb-import-'));
  const db = new PGlite(dir);
  const pool = createPglitePool(db);
  return {
    pool,
    stateStore: new PgSandboxStateStore({ pool, autoMigrate: true }),
    identityStore: new PgManagedIdentityStore({ pool, autoMigrate: true }),
    async close() { await db.close(); },
  };
}

function makeLmdbSource() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-lmdb-source-'));
  const env = { LMDB_PATH: dir };
  return {
    stateStore: new LmdbSandboxStateStore({ env, dropOnOpen: true }),
    identityStore: new LmdbManagedIdentityStore({ env, dropOnOpen: true }),
  };
}

test('importLmdbToPostgres: copies state + accounts/keys verbatim into Postgres', async () => {
  const lmdb = makeLmdbSource();
  const pg = await makePgliteBackend();
  try {
    // Seed LMDB.
    await lmdb.stateStore.setSandboxId('tom', 'default', 'tom-sbx');
    await lmdb.stateStore.setSandboxId('tom', 'crm', 'tom-crm');
    await lmdb.stateStore.setSandboxId('bill', 'default', 'bill-sbx');
    const account = await lmdb.identityStore.createAccount({ slug: 'team-one', displayName: 'Team One' });
    const key = await lmdb.identityStore.createKey({ accountId: account.accountId, name: 'primary' });
    const jwtKey = await lmdb.identityStore.createJwtKey({ accountId: account.accountId, name: 'jwt-primary', publicKey: TEST_PUBLIC_JWK, scopes: ['read'] });

    const result = await importLmdbToPostgres(pg.stateStore, pg.identityStore, lmdb);
    assert.equal(result.skipped, false);
    assert.equal(result.importedSandboxes, 3);
    assert.equal(result.importedAccounts, 1);
    assert.equal(result.importedKeys, 1);
    assert.equal(result.importedJwtKeys, 1);

    // Postgres reads match LMDB.
    assert.equal(await pg.stateStore.getSandboxId('tom', 'default'), 'tom-sbx');
    assert.equal(await pg.stateStore.getSandboxId('tom', 'crm'), 'tom-crm');
    assert.equal(await pg.stateStore.getSandboxId('bill', 'default'), 'bill-sbx');
    assert.equal(await pg.stateStore.countTenantSandboxes('tom'), 2);
    assert.equal((await pg.identityStore.getAccount(account.accountId))?.slug, 'team-one');
    assert.equal((await pg.identityStore.getKey(key.record.keyId))?.name, 'primary');
    assert.equal((await pg.identityStore.getJwtKey(jwtKey.record.keyId))?.name, 'jwt-primary');
    assert.deepEqual((await pg.identityStore.getJwtKey(jwtKey.record.keyId))?.scopes, ['read']);
    // Imported secret still verifies.
    assert.equal((await pg.identityStore.getKeyBySecret(key.plaintextSecret))?.keyId, key.record.keyId);
  } finally {
    await pg.close();
  }
});

test('importLmdbToPostgres: idempotent — re-run skips when Postgres already holds data', async () => {
  const lmdb = makeLmdbSource();
  const pg = await makePgliteBackend();
  try {
    await lmdb.stateStore.setSandboxId('t', 'default', 'sbx-1');
    await lmdb.identityStore.createAccount({ slug: 's', displayName: 'S' });

    const first = await importLmdbToPostgres(pg.stateStore, pg.identityStore, lmdb);
    assert.equal(first.skipped, false);
    const second = await importLmdbToPostgres(pg.stateStore, pg.identityStore, lmdb);
    assert.equal(second.skipped, true);
    assert.equal(second.importedSandboxes, 0);
    assert.equal(await pg.stateStore.countTenantSandboxes('t'), 1);
  } finally {
    await pg.close();
  }
});

test('importLmdbToPostgres: empty LMDB source imports nothing (no rows)', async () => {
  const lmdb = makeLmdbSource();
  const pg = await makePgliteBackend();
  try {
    const result = await importLmdbToPostgres(pg.stateStore, pg.identityStore, lmdb);
    assert.equal(result.skipped, false);
    assert.equal(result.importedSandboxes, 0);
    assert.equal(result.importedAccounts, 0);
    assert.equal(result.importedKeys, 0);
    assert.equal((await pg.stateStore.listAll()).length, 0);
  } finally {
    await pg.close();
  }
});