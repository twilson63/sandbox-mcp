import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * Port-conformance suite for `SandboxStateStore`. Parameterized over File,
 * LMDB, and Postgres adapters so every swap is guaranteed parity.
 *
 * `makeStore()` returns a fresh isolated store plus a `reopen()` that produces
 * a new instance on the SAME backing location (for restart-survival checks).
 */
export function assertStateStoreConformance(label, makeStore) {
  test(`${label}: getSandboxId returns null when absent`, async () => {
    const { store } = makeStore();
    assert.equal(await store.getSandboxId('t1', 'default'), null);
  });

  test(`${label}: setSandboxId then getSandboxId round-trips`, async () => {
    const { store } = makeStore();
    await store.setSandboxId('t1', 'default', 'sbx-a');
    assert.equal(await store.getSandboxId('t1', 'default'), 'sbx-a');
  });

  test(`${label}: clear removes a mapping`, async () => {
    const { store } = makeStore();
    await store.setSandboxId('t1', 'default', 'sbx-a');
    await store.clear('t1', 'default');
    assert.equal(await store.getSandboxId('t1', 'default'), null);
  });

  test(`${label}: countTenantSandboxes counts distinct sandbox names per tenant`, async () => {
    const { store } = makeStore();
    await store.setSandboxId('t1', 'default', 'sbx-1');
    await store.setSandboxId('t1', 'crm', 'sbx-2');
    await store.setSandboxId('t2', 'default', 'sbx-3');
    assert.equal(await store.countTenantSandboxes('t1'), 2);
    assert.equal(await store.countTenantSandboxes('t2'), 1);
    assert.equal(await store.countTenantSandboxes('t3'), 0);
  });

  test(`${label}: listAll returns every mapping`, async () => {
    const { store } = makeStore();
    await store.setSandboxId('t1', 'default', 'sbx-1');
    await store.setSandboxId('t1', 'crm', 'sbx-2');
    await store.setSandboxId('t2', 'default', 'sbx-3');
    const all = await store.listAll();
    assert.deepEqual(
      all.sort((a, b) => (a.tenantId + a.sandboxName).localeCompare(b.tenantId + b.sandboxName)),
      [
        { tenantId: 't1', sandboxName: 'crm', sandboxId: 'sbx-2' },
        { tenantId: 't1', sandboxName: 'default', sandboxId: 'sbx-1' },
        { tenantId: 't2', sandboxName: 'default', sandboxId: 'sbx-3' },
      ],
    );
  });

  test(`${label}: clearing one mapping does not affect siblings`, async () => {
    const { store } = makeStore();
    await store.setSandboxId('t1', 'default', 'sbx-1');
    await store.setSandboxId('t1', 'crm', 'sbx-2');
    await store.clear('t1', 'default');
    assert.equal(await store.getSandboxId('t1', 'default'), null);
    assert.equal(await store.getSandboxId('t1', 'crm'), 'sbx-2');
    assert.equal(await store.countTenantSandboxes('t1'), 1);
  });

  test(`${label}: survives restart (reopened instance reads prior writes)`, async () => {
    const { store, reopen } = makeStore();
    await store.setSandboxId('t1', 'default', 'sbx-persistent');
    const reopened = reopen();
    assert.equal(await reopened.getSandboxId('t1', 'default'), 'sbx-persistent');
  });
}