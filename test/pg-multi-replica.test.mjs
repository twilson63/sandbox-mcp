import test from 'node:test';
import assert from 'node:assert/strict';

// HS-2.5 capstone: two replicas sharing one Postgres. Concurrent `start` for
// the SAME (tenant, sandbox) across replicas must create exactly one Daytona
// sandbox — the cross-replica race that the PgLockProvider closes.
//
// Gated on a real Postgres; skipped otherwise (pglite cannot model two
// independent connection pools to a shared DB).
//   PG_TEST_DATABASE_URL=postgres://... node --test test/pg-multi-replica.test.mjs

const realPgUrl = process.env.PG_TEST_DATABASE_URL?.trim();

if (!realPgUrl) {
  test('PgLockProvider multi-replica: skipped (set PG_TEST_DATABASE_URL)', { skip: true }, () => {});
} else {
  const { createPgPoolFromEnv } = await import('../dist/pg/pgPool.js');
  const { runMigrations } = await import('../dist/pg/migrations.js');
  const { PgSandboxStateStore } = await import('../dist/sandbox/pgStateStore.js');
  const { PgLockProvider } = await import('../dist/sandbox/pgLock.js');
  const { DaytonaSandboxProvider } = await import('../dist/sandbox/daytonaProvider.js');
  const { randomUUID } = await import('node:crypto');

  function makeSandbox(id) {
    return {
      id,
      fs: { async createFolder() {}, async uploadFile() {}, async downloadFile() { return Buffer.from(''); } },
      process: { async executeCommand() { return { exitCode: 0, result: '/workspace' }; } },
      async getPreviewLink() { return { url: `https://preview/${id}` }; },
    };
  }

  test('multi-replica: concurrent start across two replicas -> exactly one Daytona create', async () => {
    // Each replica owns its own pool to the SAME Postgres. The shared DB +
    // advisory lock serialize the lifecycle across processes/replicas.
    const poolA = createPgPoolFromEnv({ connectionString: realPgUrl, max: 4 });
    const poolB = createPgPoolFromEnv({ connectionString: realPgUrl, max: 4 });
    await runMigrations(poolA);

    let createCount = 0;
    // A single shared client factory simulating one Daytona account; both
    // replicas call into it. The lock must let only one create through.
    const clientFactory = async () => ({
      async create() {
        createCount += 1;
        await new Promise((r) => setTimeout(r, 10));
        return makeSandbox(`sbx-${createCount}`);
      },
      async get(id) { return makeSandbox(id); },
    });

    const replicaA = new DaytonaSandboxProvider({
      env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' },
      stateStore: new PgSandboxStateStore({ pool: poolA, autoMigrate: false }),
      lockProvider: new PgLockProvider({ pool: poolA }),
      clientFactory,
    });
    const replicaB = new DaytonaSandboxProvider({
      env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' },
      stateStore: new PgSandboxStateStore({ pool: poolB, autoMigrate: false }),
      lockProvider: new PgLockProvider({ pool: poolB }),
      clientFactory,
    });

    const ctx = { tenantId: `shared-${randomUUID()}`, sandboxName: 'default' };
    const results = await Promise.all([
      replicaA.start(ctx),
      replicaB.start(ctx),
      replicaA.start(ctx),
      replicaB.start(ctx),
    ]);

    assert.equal(createCount, 1, 'exactly one Daytona create across replicas');
    for (const status of results) {
      assert.equal(status.state, 'running');
      assert.equal(status.workspaceId, 'sbx-1');
    }

    // Both replicas see the same durable mapping (shared Postgres).
    assert.equal(await replicaA.getStatus(ctx).then((s) => s.workspaceId), 'sbx-1');
    assert.equal(await replicaB.getStatus(ctx).then((s) => s.workspaceId), 'sbx-1');

    await poolA.close();
    await poolB.close();
  });

  test('multi-replica: quota count is correct across replicas (shared Postgres)', async () => {
    const poolA = createPgPoolFromEnv({ connectionString: realPgUrl, max: 4 });
    const poolB = createPgPoolFromEnv({ connectionString: realPgUrl, max: 4 });
    await runMigrations(poolA);

    let n = 0;
    const clientFactory = async () => ({
      async create() { n += 1; return makeSandbox(`sbx-q-${n}`); },
      async get(id) { return makeSandbox(id); },
    });
    const replicaA = new DaytonaSandboxProvider({
      env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' },
      stateStore: new PgSandboxStateStore({ pool: poolA, autoMigrate: false }),
      lockProvider: new PgLockProvider({ pool: poolA }),
      clientFactory,
    });
    const replicaB = new DaytonaSandboxProvider({
      env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '1', DAYTONA_READY_DELAY_MS: '0' },
      stateStore: new PgSandboxStateStore({ pool: poolB, autoMigrate: false }),
      lockProvider: new PgLockProvider({ pool: poolB }),
      clientFactory,
    });

    const cap = { maxSandboxes: 2 };
    const tenant = `qrep-${randomUUID()}`;
    await replicaA.start({ tenantId: tenant, sandboxName: 'a', capabilities: cap });
    await replicaB.start({ tenantId: tenant, sandboxName: 'b', capabilities: cap });
    // Replica A creating a third distinct sandbox must be blocked even though
    // the prior two were created on different replicas — the count is a shared
    // SQL query, not an in-memory cache.
    await assert.rejects(
      replicaA.start({ tenantId: tenant, sandboxName: 'c', capabilities: cap }),
      /quota exceeded/,
    );

    await poolA.close();
    await poolB.close();
  });
}