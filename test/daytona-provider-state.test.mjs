import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { DaytonaSandboxProvider } from '../dist/sandbox/daytonaProvider.js';

const DEFAULT_CONTEXT = { tenantId: 'default', sandboxName: 'default' };

function createProviderWithState(stateDir) {
  const sandbox = {
    id: 'sbx-123',
    fs: {
      async createFolder() {},
      async uploadFile() {},
      async downloadFile() {
        return Buffer.from('ok');
      },
    },
    process: {
      async executeCommand(command) {
        if (command === 'pwd') return { exitCode: 0, result: '/workspace' };
        if (command.includes('find')) return { exitCode: 0, result: 'a.txt\n' };
        return { exitCode: 0, result: 'ok' };
      },
    },
    async getPreviewLink(port) {
      return { url: `https://preview/${port}` };
    },
  };

  return new DaytonaSandboxProvider({
    env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_STATE_DIR: stateDir },
    clientFactory: async () => ({
      async create() {
        return sandbox;
      },
      async get() {
        return sandbox;
      },
    }),
  });
}

test('phase 1 state format migrates legacy singleton file on write', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  const stateFile = join(stateDir, 'sandbox-state.json');
  writeFileSync(stateFile, JSON.stringify({ sandboxId: 'legacy-sbx' }));

  const provider = createProviderWithState(stateDir);
  await provider.start(DEFAULT_CONTEXT);

  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), {
    version: 2,
    tenants: {
      default: { sandboxes: { default: { sandboxId: 'legacy-sbx' } } },
    },
  });
});

test('phase 1 state format tolerates multi-tenant file and uses default tenant entry', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  const stateFile = join(stateDir, 'sandbox-state.json');
  writeFileSync(
    stateFile,
    JSON.stringify({
      version: 2,
      tenants: {
        default: { sandboxes: { default: { sandboxId: 'default-sbx' } } },
        bill: { sandboxes: { default: { sandboxId: 'bill-sbx' } } },
      },
    }),
  );

  const provider = createProviderWithState(stateDir);
  assert.deepEqual(await provider.getStatus(DEFAULT_CONTEXT), {
    workspaceId: 'default-sbx',
    state: 'running',
    previewUrl: null,
    provider: 'daytona',
  });
});
