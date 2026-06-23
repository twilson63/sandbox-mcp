import test from 'node:test';
import assert from 'node:assert/strict';

import { toPublicCheckpoint } from '../../dist/sandbox/checkpointStore.js';

export function makeEntry(overrides = {}) {
  const entry = {
    tenantId: 't1',
    id: 'ckpt-1',
    name: 'first checkpoint',
    description: 'desc',
    sourceSandboxName: 'default',
    sourceSandboxId: 'sbx-1',
    state: 'creating',
    createdAt: '2026-06-23T00:00:00.000Z',
    updatedAt: '2026-06-23T00:00:00.000Z',
    ...overrides,
  };
  return {
    ...entry,
    daytonaSnapshotName: overrides.daytonaSnapshotName ?? `private-daytona-snapshot-${entry.tenantId}-${entry.id}`,
  };
}

export function assertCheckpointStoreConformance(label, makeStore) {
  test(`${label}: create/get round-trips an entry`, async () => {
    const { store } = makeStore();
    const entry = makeEntry();
    await store.create(entry);
    assert.deepEqual(await store.get('t1', 'ckpt-1'), entry);
  });

  test(`${label}: update patches an entry`, async () => {
    const { store } = makeStore();
    await store.create(makeEntry());
    await store.update('t1', 'ckpt-1', { state: 'ready', updatedAt: '2026-06-23T00:01:00.000Z' });
    assert.deepEqual(await store.get('t1', 'ckpt-1'), makeEntry({ state: 'ready', updatedAt: '2026-06-23T00:01:00.000Z' }));
  });

  test(`${label}: list filters by tenant and sandbox`, async () => {
    const { store } = makeStore();
    await store.create(makeEntry({ tenantId: 't1', id: 'a', sourceSandboxName: 'default', createdAt: '2026-06-23T00:00:00.000Z' }));
    await store.create(makeEntry({ tenantId: 't1', id: 'b', sourceSandboxName: 'crm', createdAt: '2026-06-23T00:01:00.000Z' }));
    await store.create(makeEntry({ tenantId: 't2', id: 'c', sourceSandboxName: 'default', createdAt: '2026-06-23T00:02:00.000Z' }));

    assert.deepEqual((await store.list('t1')).map((entry) => entry.id), ['b', 'a']);
    assert.deepEqual((await store.list('t1', { sandboxName: 'default' })).map((entry) => entry.id), ['a']);
    assert.deepEqual(await store.list('t2', { sandboxName: 'crm' }), []);
  });

  test(`${label}: delete and count are tenant scoped`, async () => {
    const { store } = makeStore();
    await store.create(makeEntry({ tenantId: 't1', id: 'a' }));
    await store.create(makeEntry({ tenantId: 't1', id: 'b', state: 'deleted' }));
    await store.create(makeEntry({ tenantId: 't2', id: 'a' }));
    assert.equal(await store.countTenantCheckpoints('t1'), 1);
    assert.equal(await store.countTenantCheckpoints('t2'), 1);
    await store.delete('t1', 'a');
    assert.equal(await store.get('t1', 'a'), null);
    assert.notEqual(await store.get('t2', 'a'), null);
  });

  test(`${label}: survives restart`, async () => {
    const { store, reopen } = makeStore();
    await store.create(makeEntry());
    assert.deepEqual(await reopen().get('t1', 'ckpt-1'), makeEntry());
  });

  test(`${label}: public mapping strips daytonaSnapshotName`, async () => {
    const publicCheckpoint = toPublicCheckpoint(makeEntry());
    assert.equal('daytonaSnapshotName' in publicCheckpoint, false);
    assert.deepEqual(publicCheckpoint, {
      id: 'ckpt-1',
      name: 'first checkpoint',
      description: 'desc',
      sourceSandboxName: 'default',
      sourceSandboxId: 'sbx-1',
      state: 'creating',
      createdAt: '2026-06-23T00:00:00.000Z',
      updatedAt: '2026-06-23T00:00:00.000Z',
    });
  });
}
