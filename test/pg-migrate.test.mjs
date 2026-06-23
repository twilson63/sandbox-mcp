import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PGlite } from '@electric-sql/pglite';

import { PgManagedIdentityStore } from '../dist/management/pgStore.js';
import { PgSandboxStateStore } from '../dist/sandbox/pgStateStore.js';
import { importLegacyFilesToPostgres } from '../dist/sandbox/pgMigrate.js';

const TEST_PUBLIC_JWK = {
  kty: 'EC',
  crv: 'P-256',
  x: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  y: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
  alg: 'ES256',
};

function createPglitePool(db) {
  return {
    async query(text, params) {
      return db.query(text, params);
    },
    async connect() {
      return {
        async query(text, params) {
          return db.query(text, params);
        },
        release() {},
      };
    },
    async close() {
      await db.close();
    },
  };
}

async function makeBackend() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-migrate-'));
  const db = new PGlite(dir);
  const pool = createPglitePool(db);
  const identityStore = new PgManagedIdentityStore({ pool, autoMigrate: true });
  const stateStore = new PgSandboxStateStore({ pool, autoMigrate: true });
  return { identityStore, stateStore, async close() { await db.close(); } };
}

test('HS-2 migration: legacy singleton state file imports into Postgres', async () => {
  const backend = await makeBackend();
  try {
    const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-migrate-src-'));
    const stateFile = join(dir, 'sandbox-state.json');
    writeFileSync(stateFile, JSON.stringify({ sandboxId: 'legacy-sbx' }));

    const result = await importLegacyFilesToPostgres(backend.stateStore, backend.identityStore, { stateFilePath: stateFile });
    assert.equal(result.skipped, false);
    assert.equal(result.importedSandboxes, 1);
    assert.equal(result.importedAccounts, 0);
    assert.equal(await backend.stateStore.getSandboxId('default', 'default'), 'legacy-sbx');
  } finally {
    await backend.close();
  }
});

test('HS-2 migration: legacy v2 multi-tenant state + managed file imports into Postgres', async () => {
  const backend = await makeBackend();
  try {
    const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-migrate-v2-'));
    writeFileSync(
      join(dir, 'sandbox-state.json'),
      JSON.stringify({
        version: 2,
        tenants: {
          tom: { sandboxes: { default: { sandboxId: 'tom-sbx' }, crm: { sandboxId: 'tom-crm' } } },
          bill: { sandboxes: { default: { sandboxId: 'bill-sbx' } } },
        },
      }),
    );
    writeFileSync(
      join(dir, 'managed-api-keys.json'),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            accountId: 'a1',
            slug: 'team-one',
            displayName: 'Team One',
            status: 'active',
            capabilities: { maxSandboxes: 3, persistenceAllowed: true },
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        keys: [
          {
            keyId: 'k1',
            accountId: 'a1',
            name: 'primary',
            keyPrefix: 'smcp_abc',
            secretHash: 's1$salt$hash',
            status: 'active',
            scopes: ['read', 'write'],
            capabilityOverrides: {},
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            lastUsedAt: null,
          },
        ],
        jwtKeys: [
          {
            keyId: 'jk1',
            accountId: 'a1',
            name: 'jwt-primary',
            publicKey: TEST_PUBLIC_JWK,
            status: 'active',
            scopes: ['read'],
            capabilityOverrides: {},
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            lastUsedAt: null,
          },
        ],
      }),
    );

    const result = await importLegacyFilesToPostgres(backend.stateStore, backend.identityStore, {
      stateFilePath: join(dir, 'sandbox-state.json'),
      managedFilePath: join(dir, 'managed-api-keys.json'),
    });
    assert.equal(result.skipped, false);
    assert.equal(result.importedSandboxes, 3);
    assert.equal(result.importedAccounts, 1);
    assert.equal(result.importedKeys, 1);
    assert.equal(result.importedJwtKeys, 1);

    assert.equal(await backend.stateStore.getSandboxId('tom', 'default'), 'tom-sbx');
    assert.equal(await backend.stateStore.getSandboxId('tom', 'crm'), 'tom-crm');
    assert.equal(await backend.stateStore.getSandboxId('bill', 'default'), 'bill-sbx');
    assert.equal(await backend.stateStore.countTenantSandboxes('tom'), 2);

    assert.equal((await backend.identityStore.getAccount('a1'))?.slug, 'team-one');
    assert.equal((await backend.identityStore.getKey('k1'))?.name, 'primary');
    assert.equal((await backend.identityStore.getJwtKey('jk1'))?.name, 'jwt-primary');
    assert.deepEqual((await backend.identityStore.getJwtKey('jk1'))?.scopes, ['read']);
  } finally {
    await backend.close();
  }
});

test('HS-2 migration: idempotent — re-run skips when target already holds data', async () => {
  const backend = await makeBackend();
  try {
    const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-migrate-idem-'));
    const stateFile = join(dir, 'sandbox-state.json');
    writeFileSync(stateFile, JSON.stringify({ sandboxId: 'legacy-sbx' }));

    const first = await importLegacyFilesToPostgres(backend.stateStore, backend.identityStore, { stateFilePath: stateFile });
    assert.equal(first.skipped, false);
    const second = await importLegacyFilesToPostgres(backend.stateStore, backend.identityStore, { stateFilePath: stateFile });
    assert.equal(second.skipped, true);
    assert.equal(second.importedSandboxes, 0);
    // Still exactly one mapping.
    assert.equal(await backend.stateStore.countTenantSandboxes('default'), 1);
  } finally {
    await backend.close();
  }
});