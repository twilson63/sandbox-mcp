import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseSandboxEnvHeaders,
  MAX_ENV_VARS,
  MAX_ENV_NAME_LENGTH,
  MAX_ENV_VALUE_BYTES,
  MAX_ENV_TOTAL_BYTES,
} from '../dist/server/validation.js';

// Build a rawHeaders-shaped flat array [name, value, name, value, …] as Node's
// http parser produces it (original case preserved, each occurrence kept).
function raw(...pairs) {
  return pairs.flat();
}

test('returns undefined when no X-Sandbox-Env-* header is present', () => {
  assert.equal(parseSandboxEnvHeaders([]), undefined);
  assert.equal(parseSandboxEnvHeaders(['Authorization', 'Bearer x', 'Content-Type', 'application/json']), undefined);
});

test('happy path: uppercases the suffix, keeps values verbatim', () => {
  const env = parseSandboxEnvHeaders(raw(
    ['X-Sandbox-Env-github_token', 'ghp_abc123'],
    ['X-Sandbox-Env-ELEVENLABS_API_KEY', 'el_secret with spaces'],
    ['Authorization', 'Bearer tok'],
  ));
  assert.deepEqual(env, {
    GITHUB_TOKEN: 'ghp_abc123',
    ELEVENLABS_API_KEY: 'el_secret with spaces',
  });
});

test('legitimate secret names are allowed (blocklist targets infra/hijack only)', () => {
  const env = parseSandboxEnvHeaders(raw(
    ['X-Sandbox-Env-AWS_ACCESS_KEY_ID', 'AKIA...'],
    ['X-Sandbox-Env-OPENAI_API_KEY', 'sk-...'],
    ['X-Sandbox-Env-GIT_SSH_COMMAND', 'ssh -i /tmp/key'],
  ));
  assert.deepEqual(Object.keys(env).sort(), ['AWS_ACCESS_KEY_ID', 'GIT_SSH_COMMAND', 'OPENAI_API_KEY']);
});

test('blocklist: exact names rejected', () => {
  for (const name of ['PATH', 'HOME', 'LD', 'IFS', 'NODE_OPTIONS', 'PYTHONPATH', 'BASH_ENV', 'PROMPT_COMMAND']) {
    // LD is not exact-blocked (LD_ is a prefix), so skip that one here.
    if (name === 'LD') continue;
    assert.throws(
      () => parseSandboxEnvHeaders(raw([`X-Sandbox-Env-${name}`, 'x'])),
      (e) => e.message.includes(name) && /not allowed/.test(e.message),
      `${name} must be blocked`,
    );
  }
});

test('blocklist: prefix families rejected (LD_, DYLD_, DAYTONA_, SANDBOX_, SMCP_)', () => {
  for (const name of ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DAYTONA_API_KEY', 'SANDBOX_STATE_DIR', 'SMCP_ANYTHING']) {
    assert.throws(
      () => parseSandboxEnvHeaders(raw([`X-Sandbox-Env-${name}`, 'x'])),
      /not allowed/,
      `${name} must be blocked`,
    );
  }
});

test('blocklist matches on the normalized (uppercased) name — no case bypass', () => {
  assert.throws(() => parseSandboxEnvHeaders(raw([`X-Sandbox-Env-path`, '/evil'])), /PATH is not allowed/);
  assert.throws(() => parseSandboxEnvHeaders(raw([`X-Sandbox-Env-Ld_Preload`, 'x'])), /not allowed/);
});

test('empty suffix (X-Sandbox-Env-) is rejected', () => {
  assert.throws(() => parseSandboxEnvHeaders(raw(['X-Sandbox-Env-', 'x'])), /name is empty/);
});

test('invalid charset rejected (digit-leading, hyphen, dot, non-ascii)', () => {
  for (const suffix of ['1FOO', 'FOO-BAR', 'FOO.BAR', 'FÖO']) {
    assert.throws(
      () => parseSandboxEnvHeaders(raw([`X-Sandbox-Env-${suffix}`, 'x'])),
      /is invalid/,
      `${suffix} must be rejected`,
    );
  }
});

test('duplicate name (same header sent twice) is rejected', () => {
  assert.throws(
    () => parseSandboxEnvHeaders(raw(['X-Sandbox-Env-FOO', 'a'], ['X-Sandbox-Env-FOO', 'b'])),
    /FOO is set more than once/,
  );
});

test('case-variant collision (Foo + FOO → FOO) is rejected', () => {
  assert.throws(
    () => parseSandboxEnvHeaders(raw(['X-Sandbox-Env-Foo', 'a'], ['X-Sandbox-Env-FOO', 'b'])),
    /FOO is set more than once/,
  );
});

test('name length boundary', () => {
  const okName = 'A'.repeat(MAX_ENV_NAME_LENGTH);
  const env = parseSandboxEnvHeaders(raw([`X-Sandbox-Env-${okName}`, 'v']));
  assert.equal(env[okName], 'v');
  const tooLong = 'A'.repeat(MAX_ENV_NAME_LENGTH + 1);
  assert.throws(() => parseSandboxEnvHeaders(raw([`X-Sandbox-Env-${tooLong}`, 'v'])), /name exceeds/);
});

test('value size boundary (8 KiB)', () => {
  const ok = 'x'.repeat(MAX_ENV_VALUE_BYTES);
  assert.equal(parseSandboxEnvHeaders(raw(['X-Sandbox-Env-TOK', ok]))['TOK'].length, MAX_ENV_VALUE_BYTES);
  const over = 'x'.repeat(MAX_ENV_VALUE_BYTES + 1);
  assert.throws(() => parseSandboxEnvHeaders(raw(['X-Sandbox-Env-TOK', over])), /value exceeds/);
});

test('count boundary (max env vars)', () => {
  const okPairs = Array.from({ length: MAX_ENV_VARS }, (_, i) => [`X-Sandbox-Env-VAR_${i}`, 'v']);
  assert.equal(Object.keys(parseSandboxEnvHeaders(raw(...okPairs))).length, MAX_ENV_VARS);
  const overPairs = Array.from({ length: MAX_ENV_VARS + 1 }, (_, i) => [`X-Sandbox-Env-VAR_${i}`, 'v']);
  assert.throws(() => parseSandboxEnvHeaders(raw(...overPairs)), /Too many env vars/);
});

test('total size boundary (24 KiB)', () => {
  // 4 × 7 KiB = 28 KiB > 24 KiB total, each value under the 8 KiB per-value cap.
  const chunk = 'x'.repeat(7 * 1024);
  const pairs = Array.from({ length: 4 }, (_, i) => [`X-Sandbox-Env-BIG_${i}`, chunk]);
  assert.throws(() => parseSandboxEnvHeaders(raw(...pairs)), /total limit/);
  assert.ok(MAX_ENV_TOTAL_BYTES < 4 * 7 * 1024);
});
