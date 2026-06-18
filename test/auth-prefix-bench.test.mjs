import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { LmdbManagedIdentityStore } from '../dist/management/lmdbStore.js';
import { apiKeyPrefix } from '../dist/management/index.js';
import { authenticateSandboxRequest } from '../dist/server/auth.js';

// HS-1.4 sanity bench: with many keys, the prefix index narrows the auth
// candidate set to exactly one, so scrypt-verify runs once — latency stays flat
// as the key count grows rather than scaling O(n) with a full scan.

test('auth candidate set stays O(1) as key count grows (prefix index)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-auth-bench-'));
  const env = { LMDB_PATH: dir };
  const store = new LmdbManagedIdentityStore({ env, dropOnOpen: true });

  const account = await store.createAccount({ slug: 'bench-team', displayName: 'Bench' });
  const N = 150;
  const target = await store.createKey({ accountId: account.accountId, name: 'target' });
  for (let i = 0; i < N - 1; i++) {
    await store.createKey({ accountId: account.accountId, name: `filler-${i}` });
  }

  // The prefix index must return exactly one candidate for the target's prefix.
  const candidates = await store.getKeyByPrefix(apiKeyPrefix(target.plaintextSecret));
  assert.equal(candidates.length, 1, 'prefix index must narrow to exactly one candidate');
  assert.equal(candidates[0].keyId, target.record.keyId);

  // And the full auth path resolves the target among the N keys.
  const auth = await authenticateSandboxRequest(`Bearer ${target.plaintextSecret}`, [], store);
  assert.equal(auth.ok, true);
  if (auth.ok) {
    assert.equal(auth.apiKey.name, 'bench-team');
  }

  // A wrong secret with no matching prefix resolves to no candidates.
  const wrong = await authenticateSandboxRequest('Bearer smcp_nope_not_a_real_key', [], store);
  assert.equal(wrong.ok, false);
});