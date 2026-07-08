import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { FileManagedIdentityStore } from '../dist/management/index.js';
import { createHttpServer } from '../dist/server/httpServer.js';
import { InMemoryTelemetry } from '../dist/server/telemetry.js';

function createOperations() {
  return {
    async status() {
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' };
    },
  };
}

async function startServer() {
  const auditEvents = [];
  const telemetry = new InMemoryTelemetry();
  const store = new FileManagedIdentityStore({ filePath: join(mkdtempSync(join(tmpdir(), 'sandbox-mcp-invites-')), 'managed.json') });
  const server = createHttpServer({
    operations: createOperations(),
    apiKeys: [{ name: 'tenant-1', key: 'tenant-secret', scopes: ['read', 'write', 'exec'] }],
    managementKey: 'manage-secret',
    managedIdentityStore: store,
    onAuditEvent: (event) => auditEvents.push(event),
    telemetry,
    logger: () => {},
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  assert.ok(port);
  return { server, baseUrl: `http://127.0.0.1:${port}`, auditEvents, store };
}

const AUTH = { Authorization: 'Bearer manage-secret', 'Content-Type': 'application/json' };

test('invite admin routes require the management bearer', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  for (const [method, path] of [
    ['POST', '/admin/invites'],
    ['GET', '/admin/invites'],
    ['POST', '/admin/invites/x/revoke'],
    ['DELETE', '/admin/invites/x'],
  ]) {
    const response = await fetch(`${baseUrl}${path}`, { method });
    assert.equal(response.status, 401, `${method} ${path} must be auth-walled`);
  }

  const tenantKey = await fetch(`${baseUrl}/admin/invites`, { headers: { Authorization: 'Bearer tenant-secret' } });
  assert.equal(tenantKey.status, 401, 'tenant data-plane keys must not unlock invite admin');
});

test('invite create returns plaintext exactly once; list exposes prefix only', async (t) => {
  const { server, baseUrl, auditEvents } = await startServer();
  t.after(() => server.close());

  const created = await fetch(`${baseUrl}/admin/invites`, {
    method: 'POST',
    headers: AUTH,
    body: JSON.stringify({ note: 'beta wave 1', maxRedemptions: 5, expiresAt: '2099-01-01T00:00:00Z' }),
  });
  assert.equal(created.status, 201);
  const invite = await created.json();
  assert.match(invite.plaintextCode, /^inv_[0-9a-f]{32}$/);
  assert.equal(invite.codePrefix, invite.plaintextCode.slice(0, 12));
  assert.equal(invite.codeHash, undefined, 'scrypt hash must never appear in responses');
  assert.equal(invite.maxRedemptions, 5);
  assert.equal(invite.note, 'beta wave 1');

  const listed = await fetch(`${baseUrl}/admin/invites`, { headers: AUTH });
  assert.equal(listed.status, 200);
  const { invites } = await listed.json();
  assert.equal(invites.length, 1);
  assert.equal(invites[0].plaintextCode, undefined, 'plaintext appears exactly once, at creation');
  assert.equal(invites[0].codeHash, undefined);
  assert.equal(invites[0].codePrefix, invite.codePrefix);

  assert.ok(auditEvents.some((event) => event.action === 'invite.create' && event.targetType === 'invite' && event.targetId === invite.inviteId));
  assert.ok(!JSON.stringify(auditEvents).includes(invite.plaintextCode), 'audit events must never carry the code');
});

test('invite revoke blocks redemption and delete removes the record', async (t) => {
  const { server, baseUrl, auditEvents, store } = await startServer();
  t.after(() => server.close());

  const created = await (await fetch(`${baseUrl}/admin/invites`, { method: 'POST', headers: AUTH, body: JSON.stringify({ note: 'to revoke' }) })).json();

  const revoked = await fetch(`${baseUrl}/admin/invites/${created.inviteId}/revoke`, { method: 'POST', headers: AUTH });
  assert.equal(revoked.status, 200);
  assert.equal((await revoked.json()).status, 'revoked');
  assert.deepEqual(await store.redeemInvite(created.inviteId), { redeemed: false, reason: 'revoked' });
  assert.ok(auditEvents.some((event) => event.action === 'invite.revoke' && event.targetId === created.inviteId));

  const deleted = await fetch(`${baseUrl}/admin/invites/${created.inviteId}`, { method: 'DELETE', headers: AUTH });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { ok: true, inviteId: created.inviteId });
  assert.equal(await store.getInvite(created.inviteId), null);
  assert.ok(auditEvents.some((event) => event.action === 'invite.delete' && event.targetId === created.inviteId));

  const missingRevoke = await fetch(`${baseUrl}/admin/invites/${created.inviteId}/revoke`, { method: 'POST', headers: AUTH });
  assert.equal(missingRevoke.status, 404);
  const missingDelete = await fetch(`${baseUrl}/admin/invites/${created.inviteId}`, { method: 'DELETE', headers: AUTH });
  assert.equal(missingDelete.status, 404);
});

test('invite create validates note, maxRedemptions, expiresAt, capabilities', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  const cases = [
    { body: { maxRedemptions: 0 }, match: /between 1 and/ },
    { body: { maxRedemptions: 2.5 }, match: /between 1 and/ },
    { body: { maxRedemptions: 100000 }, match: /between 1 and/ },
    { body: { expiresAt: 'not-a-date' }, match: /ISO-8601/ },
    { body: { note: '' }, match: /non-empty string/ },
    { body: { note: 'x'.repeat(300) }, match: /character limit/ },
    { body: { capabilities: { maxSandboxes: -1 } }, match: /capability object/ },
  ];
  for (const { body, match } of cases) {
    const response = await fetch(`${baseUrl}/admin/invites`, { method: 'POST', headers: AUTH, body: JSON.stringify(body) });
    assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(body)}`);
    assert.match((await response.json()).error, match);
  }

  // Defaults: bare create is a single-use, never-expiring invite.
  const bare = await fetch(`${baseUrl}/admin/invites`, { method: 'POST', headers: AUTH, body: JSON.stringify({}) });
  assert.equal(bare.status, 201);
  const invite = await bare.json();
  assert.equal(invite.maxRedemptions, 1);
  assert.equal(invite.expiresAt, null);
});
