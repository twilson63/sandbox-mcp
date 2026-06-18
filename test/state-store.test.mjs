import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { FileSandboxStateStore } from '../dist/sandbox/fileStateStore.js';
import { assertStateStoreConformance } from './conformance/stateStore.mjs';

// --- FileSandboxStateStore specifics ---

test('FileSandboxStateStore: empty state dir yields no file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  const store = new FileSandboxStateStore({ env: { SANDBOX_STATE_DIR: dir } });
  assert.equal(await store.getSandboxId('t1', 'default'), null);
  assert.equal(existsSync(join(dir, 'sandbox-state.json')), false);
});

test('FileSandboxStateStore: writes byte-compatible v2 multi-tenant format', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  const file = join(dir, 'sandbox-state.json');
  const store = new FileSandboxStateStore({ env: { SANDBOX_STATE_DIR: dir } });

  await store.setSandboxId('default', 'default', 'sbx-1');
  await store.setSandboxId('bill', 'default', 'sbx-2');
  await store.setSandboxId('default', 'crm-prototype', 'sbx-3');

  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    version: 2,
    tenants: {
      default: { sandboxes: { default: { sandboxId: 'sbx-1' }, 'crm-prototype': { sandboxId: 'sbx-3' } } },
      bill: { sandboxes: { default: { sandboxId: 'sbx-2' } } },
    },
  });
});

test('FileSandboxStateStore: migrates legacy singleton file on load', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  const file = join(dir, 'sandbox-state.json');
  writeFileSync(file, JSON.stringify({ sandboxId: 'legacy-sbx' }));

  const store = new FileSandboxStateStore({ env: { SANDBOX_STATE_DIR: dir } });
  assert.equal(await store.getSandboxId('default', 'default'), 'legacy-sbx');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    version: 2,
    tenants: { default: { sandboxes: { default: { sandboxId: 'legacy-sbx' } } } },
  });
});

test('FileSandboxStateStore: migrates v1 multi-tenant file on load', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  const file = join(dir, 'sandbox-state.json');
  writeFileSync(file, JSON.stringify({ version: 1, tenants: { bill: { sandboxId: 'bill-sbx' } } }));

  const store = new FileSandboxStateStore({ env: { SANDBOX_STATE_DIR: dir } });
  assert.equal(await store.getSandboxId('bill', 'default'), 'bill-sbx');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    version: 2,
    tenants: { bill: { sandboxes: { default: { sandboxId: 'bill-sbx' } } } },
  });
});

test('FileSandboxStateStore: removing the last mapping deletes the file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  const file = join(dir, 'sandbox-state.json');
  const store = new FileSandboxStateStore({ env: { SANDBOX_STATE_DIR: dir } });

  await store.setSandboxId('t1', 'default', 'sbx-1');
  assert.equal(existsSync(file), true);
  await store.clear('t1', 'default');
  assert.equal(existsSync(file), false);
});

// Register the shared conformance suite for the File adapter.
function makeFileStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-conf-'));
  const env = { SANDBOX_STATE_DIR: dir };
  return {
    store: new FileSandboxStateStore({ env }),
    reopen: () => new FileSandboxStateStore({ env }),
  };
}

assertStateStoreConformance('FileSandboxStateStore', makeFileStore);