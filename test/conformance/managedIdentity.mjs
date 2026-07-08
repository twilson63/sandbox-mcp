import test from 'node:test';
import assert from 'node:assert/strict';

import { verifyApiKeySecret } from '../../dist/management/index.js';

const TEST_PUBLIC_JWK = {
  kty: 'EC',
  crv: 'P-256',
  x: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  y: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
  alg: 'ES256',
};

/**
 * Port-conformance suite for `ManagedIdentityStore`. Parameterized over File,
 * LMDB, and Postgres so every swap is guaranteed parity.
 *
 * `makeStore()` returns a fresh isolated store. Behavioral contract only;
 * adapter-specific persistence checks (e.g. file contents) live in the
 * adapter's own test file.
 */
export function assertManagedIdentityStoreConformance(label, makeStore) {
  test(`${label}: account and key CRUD end-to-end`, async () => {
    const store = makeStore();

    const account = await store.createAccount({
      slug: 'team-one',
      displayName: 'Team One',
      capabilities: { maxSandboxes: 2, persistenceAllowed: true },
    });

    assert.equal((await store.getAccount(account.accountId))?.slug, 'team-one');
    assert.equal((await store.getAccountBySlug('team-one'))?.accountId, account.accountId);
    assert.equal((await store.listAccounts()).length, 1);

    const updatedAccount = await store.updateAccount(account.accountId, {
      displayName: 'Team One Renamed',
      capabilities: { maxSandboxes: 5, persistenceAllowed: false },
    });
    assert.equal(updatedAccount?.displayName, 'Team One Renamed');
    assert.equal(updatedAccount?.capabilities.maxSandboxes, 5);

    const createdKey = await store.createKey({
      accountId: account.accountId,
      name: 'primary',
      scopes: ['read', 'write'],
      capabilityOverrides: { customImagesAllowed: false },
    });

    assert.equal(createdKey.record.accountId, account.accountId);
    assert.deepEqual((await store.listKeys(account.accountId)).map((key) => key.keyId), [createdKey.record.keyId]);
    assert.equal((await store.getKey(createdKey.record.keyId))?.name, 'primary');
    assert.equal((await store.getKeyBySecret(createdKey.plaintextSecret))?.keyId, createdKey.record.keyId);

    const updatedKey = await store.updateKey(createdKey.record.keyId, {
      status: 'disabled',
      scopes: ['read'],
      lastUsedAt: '2026-05-02T00:00:00.000Z',
    });
    assert.equal(updatedKey?.status, 'disabled');
    assert.deepEqual(updatedKey?.scopes, ['read']);

    const rotated = await store.rotateKey(createdKey.record.keyId);
    assert.ok(rotated);
    assert.notEqual(rotated?.plaintextSecret, createdKey.plaintextSecret);
    assert.equal((await store.getKeyBySecret(createdKey.plaintextSecret))?.keyId ?? null, null);
    assert.equal((await store.getKeyBySecret(rotated.plaintextSecret))?.keyId, createdKey.record.keyId);

    assert.equal(await store.deleteKey(createdKey.record.keyId), true);
    assert.equal(await store.deleteKey(createdKey.record.keyId), false);
    assert.deepEqual(await store.listKeys(account.accountId), []);
  });

  test(`${label}: deleteAccount removes account and cascades its keys`, async () => {
    const store = makeStore();

    const empty = await store.createAccount({ slug: 'empty', displayName: 'Empty' });
    assert.deepEqual(await store.deleteAccount(empty.accountId), { deleted: true, cascadedKeys: 0 });
    assert.equal(await store.getAccount(empty.accountId), null);
    assert.deepEqual(await store.deleteAccount(empty.accountId), { deleted: false, cascadedKeys: 0 });
    assert.deepEqual(await store.deleteAccount('does-not-exist'), { deleted: false, cascadedKeys: 0 });

    const withKeys = await store.createAccount({ slug: 'with-keys', displayName: 'With Keys' });
    const k1 = await store.createKey({ accountId: withKeys.accountId, name: 'one' });
    const k2 = await store.createKey({ accountId: withKeys.accountId, name: 'two' });
    const jk = await store.createJwtKey({ accountId: withKeys.accountId, name: 'jwt', publicKey: TEST_PUBLIC_JWK });

    const sibling = await store.createAccount({ slug: 'sibling', displayName: 'Sibling' });
    const sk = await store.createKey({ accountId: sibling.accountId, name: 'sib' });
    const sjk = await store.createJwtKey({ accountId: sibling.accountId, name: 'sib-jwt', publicKey: TEST_PUBLIC_JWK });

    const cascadeResult = await store.deleteAccount(withKeys.accountId);
    assert.deepEqual(cascadeResult, { deleted: true, cascadedKeys: 2, cascadedJwtKeys: 1 });
    assert.equal(await store.getAccount(withKeys.accountId), null);
    assert.equal(await store.getKey(k1.record.keyId), null);
    assert.equal(await store.getKey(k2.record.keyId), null);
    assert.equal(await store.getJwtKey(jk.record.keyId), null);
    assert.deepEqual(await store.listJwtKeys(withKeys.accountId), []);
    assert.equal(await store.getKeyBySecret(k1.plaintextSecret), null);

    // Sibling intact.
    assert.equal((await store.getAccount(sibling.accountId))?.slug, 'sibling');
    assert.equal((await store.getKey(sk.record.keyId))?.name, 'sib');
    assert.equal((await store.getJwtKey(sjk.record.keyId))?.name, 'sib-jwt');
  });

  test(`${label}: createKey rejects unknown account`, async () => {
    const store = makeStore();
    await assert.rejects(
      store.createKey({ accountId: 'nope', name: 'x' }),
      /Unknown account/,
    );
  });

  test(`${label}: createAccount rejects duplicate slug`, async () => {
    const store = makeStore();
    await store.createAccount({ slug: 'dup', displayName: 'First' });
    await assert.rejects(
      store.createAccount({ slug: 'dup', displayName: 'Second' }),
      /Account slug already exists/,
    );
  });

  test(`${label}: getKeyByPrefix returns only candidates whose keyPrefix matches`, async () => {
    const store = makeStore();
    const account = await store.createAccount({ slug: 'prefix-team', displayName: 'Prefix' });
    const a = await store.createKey({ accountId: account.accountId, name: 'a' });
    const b = await store.createKey({ accountId: account.accountId, name: 'b' });

    const prefix = a.record.keyPrefix;
    const candidates = await store.getKeyByPrefix(prefix);
    // At least the key with that prefix; b's prefix may or may not match (both
    // start with 'smcp_' so the first 5 chars collide, but full 12-char prefix
    // is unique with overwhelming probability).
    assert.ok(candidates.some((key) => key.keyId === a.record.keyId));
    assert.ok(candidates.every((key) => key.keyPrefix.startsWith(prefix.slice(0, 5))));
    // No cross-talk: every candidate belongs to a known key.
    assert.ok(candidates.every((key) => [a.record.keyId, b.record.keyId].includes(key.keyId)));
  });

  test(`${label}: secrets are stored hashed and verify against plaintext`, async () => {
    const store = makeStore();
    const account = await store.createAccount({ slug: 'secret-team', displayName: 'Secret' });
    const createdKey = await store.createKey({
      accountId: account.accountId,
      name: 'primary',
      secret: 'smcp_super_secret_value',
    });

    assert.equal(await verifyApiKeySecret(createdKey.plaintextSecret, createdKey.record.secretHash), true);
    assert.equal((await store.getKeyBySecret('smcp_super_secret_value'))?.keyId, createdKey.record.keyId);
    assert.notEqual(createdKey.record.secretHash, createdKey.plaintextSecret);
  });

  // ─── Invite codes (self-serve signup) ──────────────────────────────────────

  test(`${label}: invite CRUD — hashed at rest, plaintext once, prefix lookup`, async () => {
    const store = makeStore();

    const created = await store.createInvite({ note: 'beta wave 1', maxRedemptions: 3 });
    assert.match(created.plaintextCode, /^inv_[0-9a-f]{32}$/);
    assert.equal(created.record.codePrefix, created.plaintextCode.slice(0, 12));
    assert.notEqual(created.record.codeHash, created.plaintextCode);
    assert.equal(await verifyApiKeySecret(created.plaintextCode, created.record.codeHash), true);
    assert.equal(created.record.status, 'active');
    assert.equal(created.record.maxRedemptions, 3);
    assert.equal(created.record.redemptions, 0);
    assert.equal(created.record.expiresAt, null);

    const fetched = await store.getInvite(created.record.inviteId);
    assert.equal(fetched?.note, 'beta wave 1');

    const listed = await store.listInvites();
    assert.deepEqual(listed.map((invite) => invite.inviteId), [created.record.inviteId]);

    const byPrefix = await store.getInviteByCodePrefix(created.record.codePrefix);
    assert.ok(byPrefix.some((invite) => invite.inviteId === created.record.inviteId));
    assert.deepEqual(await store.getInviteByCodePrefix('inv_00000000'), []);

    const renamed = await store.updateInvite(created.record.inviteId, { note: 'beta wave 1 (closed)' });
    assert.equal(renamed?.note, 'beta wave 1 (closed)');

    assert.equal(await store.deleteInvite(created.record.inviteId), true);
    assert.equal(await store.deleteInvite(created.record.inviteId), false);
    assert.equal(await store.getInvite(created.record.inviteId), null);
  });

  test(`${label}: redeemInvite consumes exactly once and reports reasons`, async () => {
    const store = makeStore();

    assert.deepEqual(await store.redeemInvite('missing'), { redeemed: false, reason: 'not_found' });

    const single = await store.createInvite({ note: 'single-use' });
    const first = await store.redeemInvite(single.record.inviteId);
    assert.equal(first.redeemed, true);
    assert.equal(first.record.redemptions, 1);
    assert.ok(first.record.lastRedeemedAt);
    const second = await store.redeemInvite(single.record.inviteId);
    assert.deepEqual(second, { redeemed: false, reason: 'exhausted' });

    const revoked = await store.createInvite({ note: 'revoked' });
    await store.updateInvite(revoked.record.inviteId, { status: 'revoked' });
    assert.deepEqual(await store.redeemInvite(revoked.record.inviteId), { redeemed: false, reason: 'revoked' });

    const expired = await store.createInvite({ note: 'expired', expiresAt: '2020-01-01T00:00:00.000Z' });
    assert.deepEqual(await store.redeemInvite(expired.record.inviteId), { redeemed: false, reason: 'expired' });

    const future = await store.createInvite({ note: 'future', expiresAt: '2099-01-01T00:00:00.000Z' });
    assert.equal((await store.redeemInvite(future.record.inviteId)).redeemed, true);
  });

  test(`${label}: concurrent redeems never exceed maxRedemptions`, async () => {
    const store = makeStore();
    const invite = await store.createInvite({ note: 'race', maxRedemptions: 2 });

    const results = await Promise.all(
      Array.from({ length: 8 }, () => store.redeemInvite(invite.record.inviteId)),
    );
    const wins = results.filter((result) => result.redeemed);
    const losses = results.filter((result) => !result.redeemed);
    assert.equal(wins.length, 2);
    assert.equal(losses.length, 6);
    assert.ok(losses.every((result) => result.reason === 'exhausted'));
    assert.equal((await store.getInvite(invite.record.inviteId))?.redemptions, 2);
  });

  test(`${label}: account signup provenance round-trips and is immutable via update`, async () => {
    const store = makeStore();
    const account = await store.createAccount({
      slug: 'self-served',
      displayName: 'Self Served',
      status: 'disabled',
      signup: { inviteId: 'invite-123', redeemedAt: '2026-07-08T00:00:00.000Z' },
    });
    assert.equal(account.status, 'disabled');
    assert.deepEqual(account.signup, { inviteId: 'invite-123', redeemedAt: '2026-07-08T00:00:00.000Z' });

    const activated = await store.updateAccount(account.accountId, { status: 'active' });
    assert.equal(activated?.status, 'active');
    assert.deepEqual(activated?.signup, { inviteId: 'invite-123', redeemedAt: '2026-07-08T00:00:00.000Z' });

    const fetched = await store.getAccountBySlug('self-served');
    assert.deepEqual(fetched?.signup, { inviteId: 'invite-123', redeemedAt: '2026-07-08T00:00:00.000Z' });

    // Operator-provisioned accounts carry no provenance.
    const operator = await store.createAccount({ slug: 'operator-made', displayName: 'Operator Made' });
    assert.equal(operator.signup, undefined);
  });
}