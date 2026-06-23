import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { LmdbSandboxCheckpointStore } from '../dist/sandbox/lmdbCheckpointStore.js';
import { assertCheckpointStoreConformance } from './conformance/checkpointStore.mjs';

function makeLmdbStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-lmdb-checkpoints-'));
  const env = { LMDB_PATH: dir };
  return {
    store: new LmdbSandboxCheckpointStore({ env, dropOnOpen: true }),
    reopen: () => new LmdbSandboxCheckpointStore({ env }),
  };
}

assertCheckpointStoreConformance('LmdbSandboxCheckpointStore', makeLmdbStore);
