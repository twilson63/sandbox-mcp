import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSnapshotConfig } from '../dist/sandbox/snapshotConfig.js';

test('parseSnapshotConfig parses and trims allowlist and default', () => {
  assert.deepEqual(parseSnapshotConfig({
    SANDBOX_ALLOWED_SNAPSHOTS: ' daytona-small,browser,node ',
    SANDBOX_DEFAULT_SNAPSHOT: ' browser ',
  }), {
    allowedSnapshots: ['daytona-small', 'browser', 'node'],
    defaultSnapshot: 'browser',
  });
});

test('parseSnapshotConfig rejects duplicate allowed snapshots', () => {
  assert.throws(
    () => parseSnapshotConfig({ SANDBOX_ALLOWED_SNAPSHOTS: 'browser,node,browser' }),
    /duplicate snapshot: browser/,
  );
});

test('parseSnapshotConfig rejects empty allowlist entries', () => {
  assert.throws(
    () => parseSnapshotConfig({ SANDBOX_ALLOWED_SNAPSHOTS: 'browser, ,node' }),
    /non-empty snapshot names/,
  );
});

test('parseSnapshotConfig handles empty config conservatively', () => {
  assert.deepEqual(parseSnapshotConfig({}), { allowedSnapshots: [] });
});

test('parseSnapshotConfig uses default-only config as one allowed snapshot', () => {
  assert.deepEqual(parseSnapshotConfig({ SANDBOX_DEFAULT_SNAPSHOT: 'daytona-small' }), {
    allowedSnapshots: ['daytona-small'],
    defaultSnapshot: 'daytona-small',
  });
});

test('parseSnapshotConfig rejects default outside explicit allowlist', () => {
  assert.throws(
    () => parseSnapshotConfig({ SANDBOX_ALLOWED_SNAPSHOTS: 'browser,node', SANDBOX_DEFAULT_SNAPSHOT: 'python' }),
    /must be included/,
  );
});

test('parseSnapshotConfig rejects whitespace inside snapshot names', () => {
  assert.throws(
    () => parseSnapshotConfig({ SANDBOX_DEFAULT_SNAPSHOT: 'bad snapshot' }),
    /must not contain whitespace/,
  );
});
