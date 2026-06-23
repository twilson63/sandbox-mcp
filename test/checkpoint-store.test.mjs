import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { FileSandboxCheckpointStore } from '../dist/sandbox/fileCheckpointStore.js';
import { assertCheckpointStoreConformance, makeEntry } from './conformance/checkpointStore.mjs';

function makeFileStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-checkpoints-'));
  const env = { SANDBOX_STATE_DIR: dir };
  return {
    store: new FileSandboxCheckpointStore({ env }),
    reopen: () => new FileSandboxCheckpointStore({ env }),
  };
}

assertCheckpointStoreConformance('FileSandboxCheckpointStore', makeFileStore);

test('FileSandboxCheckpointStore: corrupt/unknown checkpoint files fail safely', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-checkpoints-corrupt-'));
  const file = join(dir, 'sandbox-checkpoints.json');
  writeFileSync(file, '{not-json');
  const corrupt = new FileSandboxCheckpointStore({ env: { SANDBOX_STATE_DIR: dir } });
  assert.deepEqual(await corrupt.list('t1'), []);

  writeFileSync(file, JSON.stringify({ version: 99, checkpoints: [makeEntry()] }));
  const unknown = new FileSandboxCheckpointStore({ env: { SANDBOX_STATE_DIR: dir } });
  assert.deepEqual(await unknown.list('t1'), []);
});

test('FileSandboxCheckpointStore: persisted file stores internal Daytona snapshot name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-checkpoints-file-'));
  const file = join(dir, 'sandbox-checkpoints.json');
  const store = new FileSandboxCheckpointStore({ env: { SANDBOX_STATE_DIR: dir } });
  await store.create(makeEntry());
  assert.equal(existsSync(file), true);
  const persisted = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(persisted.checkpoints[0].daytonaSnapshotName, 'private-daytona-snapshot-t1-ckpt-1');
});
