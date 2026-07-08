import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PGlite } from '@electric-sql/pglite';

import { FileManagedIdentityStore } from '../dist/management/index.js';
import { PgAuditEventStore } from '../dist/pg/auditStore.js';
import { runMigrations } from '../dist/pg/migrations.js';
import { createHttpServer } from '../dist/server/httpServer.js';
import { InMemoryTelemetry } from '../dist/server/telemetry.js';

// End-to-end: a management mutation emits an audit event, and the http-server
// wiring persists it to Postgres via PgAuditEventStore (fire-and-forget). The
// audited request must still succeed even if persistence is slow.

function createOperations() {
  return {
    async status() { return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' }; },
    async start() { return { workspaceId: 'ws', state: 'running', previewUrl: null, provider: 'test' }; },
    async reset() { return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' }; },
  };
}

function createPglitePool(db) {
  return {
    async query(text, params) { return db.query(text, params); },
    async connect() {
      return { async query(text, params) { return db.query(text, params); }, release() {} };
    },
    async close() { await db.close(); },
  };
}

async function startServerWithPgAudit() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-audit-http-'));
  const db = new PGlite(dir);
  const pool = createPglitePool(db);
  await runMigrations(pool);
  const auditStore = new PgAuditEventStore({ pool });

  const managedStore = new FileManagedIdentityStore({
    filePath: join(mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-audit-mgmt-')), 'managed.json'),
  });
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'tenant-1', key: 'tenant-secret', scopes: ['read', 'write', 'exec'] }],
    managementKey: 'manage-secret',
    managedIdentityStore: managedStore,
    onAuditEvent: (event) => {
      void auditStore.record(event).catch(() => undefined);
    },
    telemetry: new InMemoryTelemetry(),
    logger: () => {},
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  return { server, baseUrl: `http://127.0.0.1:${port}`, auditStore, db };
}

const tick = () => new Promise((r) => setTimeout(r, 50));

test('http-server wiring persists management audit events to Postgres', async (t) => {
  const { server, baseUrl, auditStore, db } = await startServerWithPgAudit();
  t.after(() => server.close());
  t.after(() => db.close());

  const res = await fetch(`${baseUrl}/management/accounts`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer manage-secret',
      'Content-Type': 'application/json',
      'X-Request-Id': 'req-persist-1',
    },
    body: JSON.stringify({ slug: 'team-audit', displayName: 'Team Audit' }),
  });
  assert.equal(res.status, 201);
  const account = await res.json();

  // Fire-and-forget: give the insert a moment to flush.
  await tick();

  const events = await auditStore.list(10);
  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'account.create');
  assert.equal(events[0].targetType, 'account');
  assert.equal(events[0].targetId, account.accountId);
  assert.equal(events[0].requestId, 'req-persist-1');
  assert.equal(events[0].actorType, 'management');
});

test('audited request still succeeds when persistence would fail (fire-and-forget)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-audit-fail-'));
  const db = new PGlite(dir);
  const pool = createPglitePool(db);
  await runMigrations(pool);
  // Make inserts fail by dropping the audit table, while keeping the DB open
  // (so cleanup can close it cleanly). The onAuditEvent .catch must swallow this.
  await db.query(`DROP TABLE audit_events`);
  const brokenStore = new PgAuditEventStore({ pool });

  const managedStore = new FileManagedIdentityStore({
    filePath: join(mkdtempSync(join(tmpdir(), 'sandbox-mcp-pg-audit-fail-mgmt-')), 'managed.json'),
  });
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'tenant-1', key: 'tenant-secret', scopes: ['read', 'write', 'exec'] }],
    managementKey: 'manage-secret',
    managedIdentityStore: managedStore,
    onAuditEvent: (event) => {
      void brokenStore.record(event).catch(() => undefined);
    },
    telemetry: new InMemoryTelemetry(),
    logger: () => {},
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  t.after(() => server.close());
  t.after(() => db.close().catch(() => undefined));

  const res = await fetch(`${baseUrl}/management/accounts`, {
    method: 'POST',
    headers: { Authorization: 'Bearer manage-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug: 'team-fireforget', displayName: 'Team FF' }),
  });
  assert.equal(res.status, 201, 'request must succeed despite audit persist failure');
});
test('invite audit actions persist to Postgres with targetType invite', async (t) => {
  const { server, baseUrl, auditStore, db } = await startServerWithPgAudit();
  t.after(() => server.close());
  t.after(() => db.close());

  const created = await fetch(`${baseUrl}/admin/invites`, {
    method: 'POST',
    headers: { Authorization: 'Bearer manage-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: 'audited invite' }),
  });
  assert.equal(created.status, 201);
  const invite = await created.json();

  const revoked = await fetch(`${baseUrl}/admin/invites/${invite.inviteId}/revoke`, {
    method: 'POST',
    headers: { Authorization: 'Bearer manage-secret' },
  });
  assert.equal(revoked.status, 200);

  await tick();

  const events = await auditStore.list(10);
  const actions = events.map((event) => event.action);
  assert.ok(actions.includes('invite.create'));
  assert.ok(actions.includes('invite.revoke'));
  const inviteEvents = events.filter((event) => event.targetType === 'invite');
  assert.ok(inviteEvents.every((event) => event.targetId === invite.inviteId));
  assert.ok(!JSON.stringify(events).includes(invite.plaintextCode), 'persisted audit rows must never carry the code');
});
