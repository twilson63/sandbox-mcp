import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PGlite } from '@electric-sql/pglite';

import { PgAuditEventStore } from '../dist/pg/auditStore.js';
import { runMigrations } from '../dist/pg/migrations.js';

function createPglitePool(db) {
  return {
    async query(text, params) { return db.query(text, params); },
    async connect() {
      return { async query(text, params) { return db.query(text, params); }, release() {} };
    },
    async close() { await db.close(); },
  };
}

async function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-audit-'));
  const db = new PGlite(dir);
  const pool = createPglitePool(db);
  await runMigrations(pool);
  return { store: new PgAuditEventStore({ pool }), db, pool };
}

function makeEvent(over = {}) {
  return {
    requestId: 'req-1',
    actorType: 'management',
    action: 'account.create',
    targetType: 'account',
    targetId: 'acct-1',
    timestamp: '2026-06-18T21:00:00.000Z',
    ...over,
  };
}

test('PgAuditEventStore: record then list round-trips an event', async () => {
  const { store, db } = await makeStore();
  try {
    await store.record(makeEvent({ action: 'account.create', targetId: 'a1' }));
    await store.record(makeEvent({ requestId: 'req-2', action: 'key.rotate', targetType: 'api_key', targetId: 'k1', timestamp: '2026-06-18T21:01:00.000Z' }));

    const events = await store.list(10);
    assert.equal(events.length, 2);
    // newest first (ts DESC)
    assert.equal(events[0].action, 'key.rotate');
    assert.equal(events[0].targetType, 'api_key');
    assert.equal(events[0].targetId, 'k1');
    assert.equal(events[0].requestId, 'req-2');
    assert.equal(events[1].action, 'account.create');
    assert.equal(events[1].targetType, 'account');

    // timestamp round-trips as ISO string
    assert.equal(events[0].timestamp, '2026-06-18T21:01:00.000Z');
  } finally {
    await db.close();
  }
});

test('PgAuditEventStore: list respects the limit', async () => {
  const { store, db } = await makeStore();
  try {
    for (let i = 0; i < 5; i++) {
      await store.record(makeEvent({ requestId: `r${i}`, action: `act.${i}`, targetId: `t${i}`, timestamp: `2026-06-18T21:0${i}:00.000Z` }));
    }
    const all = await store.list();
    assert.equal(all.length, 5);
    const top2 = await store.list(2);
    assert.equal(top2.length, 2);
    assert.equal(top2[0].action, 'act.4');
    assert.equal(top2[1].action, 'act.3');
  } finally {
    await db.close();
  }
});

test('PgAuditEventStore: targetType is preserved via the meta JSONB column', async () => {
  const { store, db } = await makeStore();
  try {
    await store.record(makeEvent({ action: 'key.disable', targetType: 'api_key', targetId: 'k9' }));
    const [event] = await store.list(1);
    assert.equal(event.targetType, 'api_key');
    assert.equal(event.targetId, 'k9');
    assert.equal(event.actorType, 'management');
  } finally {
    await db.close();
  }
});

test('PgAuditEventStore: list on empty store returns []', async () => {
  const { store, db } = await makeStore();
  try {
    assert.deepEqual(await store.list(), []);
  } finally {
    await db.close();
  }
});