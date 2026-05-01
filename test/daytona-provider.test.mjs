import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { DaytonaSandboxProvider } from '../dist/sandbox/daytonaProvider.js';

function createFakeSandbox() {
  const calls = [];
  const uploads = [];
  const folders = [];
  const sandbox = {
    id: 'sbx-123',
    fs: {
      async createFolder(path, mode) {
        folders.push({ path, mode });
      },
      async uploadFile(file, remotePath) {
        uploads.push({ remotePath, content: file.toString('utf8') });
      },
      async downloadFile(remotePath) {
        calls.push(['downloadFile', remotePath]);
        return Buffer.from(`content:${remotePath}`);
      },
    },
    process: {
      async executeCommand(command) {
        calls.push(['executeCommand', command]);

        if (command.includes('find')) {
          return { exitCode: 0, result: 'app/index.js\napp/package.json\n' };
        }

        if (command.includes('nohup env PORT=4646 npm start')) {
          return { exitCode: 0, result: 'started' };
        }

        if (command.includes("const net=require('net')")) {
          return { exitCode: 0, result: 'ok' };
        }

        if (command === 'echo hi') {
          return { exitCode: 0, result: 'ok', artifacts: { stdout: 'hi\n' } };
        }

        if (command === 'pwd') {
          return { exitCode: 0, result: '/workspace' };
        }

        return { exitCode: 1, result: 'unexpected command' };
      },
    },
    async getPreviewLink(port) {
      calls.push(['getPreviewLink', port]);
      return { url: `https://preview/${port}` };
    },
    async getSignedPreviewUrl(port) {
      calls.push(['getSignedPreviewUrl', port]);
      return { url: `https://signed-preview/${port}`, token: 'signed' };
    },
  };

  return { sandbox, calls, uploads, folders };
}

function createProvider({ env, sandboxOverrides, createImpl, getImpl } = {}) {
  const base = createFakeSandbox();
  const sandbox = sandboxOverrides ? { ...base.sandbox, ...sandboxOverrides } : base.sandbox;

  const client = {
    async create(input) {
      if (createImpl) return await createImpl(input, sandbox);
      return sandbox;
    },
    async get(id) {
      if (getImpl) return await getImpl(id, sandbox);
      return sandbox;
    },
  };

  const provider = new DaytonaSandboxProvider({
    env: env ?? { DAYTONA_API_KEY: 'daytona-key' },
    clientFactory: async () => client,
  });

  return { provider, sandbox, ...base };
}

test('getStatus reports not_started before start', async () => {
  const { provider } = createProvider();

  assert.deepEqual(await provider.getStatus(), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'daytona',
  });
});

test('start returns error when DAYTONA_API_KEY is missing', async () => {
  const { provider } = createProvider({ env: {} });

  assert.deepEqual(await provider.start(), {
    workspaceId: null,
    state: 'error',
    previewUrl: null,
    provider: 'daytona',
    error: 'Missing DAYTONA_API_KEY',
  });
});

test('start creates sandbox once and reports running status', async () => {
  const { provider } = createProvider();

  const first = await provider.start();
  const second = await provider.start();

  assert.deepEqual(first, {
    workspaceId: 'sbx-123',
    state: 'running',
    previewUrl: null,
    provider: 'daytona',
  });

  assert.deepEqual(second, first);
});

test('provider persists sandbox id when SANDBOX_STATE_DIR is configured', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  const stateFile = join(stateDir, 'sandbox-state.json');
  const { provider } = createProvider({ env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_STATE_DIR: stateDir } });

  await provider.start();

  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), { sandboxId: 'sbx-123' });
});

test('provider restores sandbox id from persisted state file', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  const stateFile = join(stateDir, 'sandbox-state.json');
  writeFileSync(stateFile, JSON.stringify({ sandboxId: 'sbx-restored' }));

  const { provider } = createProvider({
    env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_STATE_DIR: stateDir },
    getImpl: async (id, sandbox) => {
      assert.equal(id, 'sbx-restored');
      return sandbox;
    },
  });

  assert.deepEqual(await provider.getStatus(), {
    workspaceId: 'sbx-restored',
    state: 'running',
    previewUrl: null,
    provider: 'daytona',
  });

  assert.deepEqual(await provider.listFiles('app'), ['app/index.js', 'app/package.json']);
});

test('reset clears cached and persisted sandbox state', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  const stateFile = join(stateDir, 'sandbox-state.json');
  const { provider } = createProvider({ env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_STATE_DIR: stateDir } });

  await provider.start();
  assert.equal(await provider.readFile('app/index.js'), 'content:app/index.js');
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), { sandboxId: 'sbx-123' });

  assert.deepEqual(await provider.reset(), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'daytona',
  });

  assert.equal(provider['sandboxId'], null);
  assert.equal(existsSync(stateFile), false);
});

test('provider auto-recovers from stale persisted sandbox auth failures', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  const stateFile = join(stateDir, 'sandbox-state.json');
  writeFileSync(stateFile, JSON.stringify({ sandboxId: 'sbx-stale' }));

  const { provider } = createProvider({
    env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_STATE_DIR: stateDir },
    getImpl: async (id, sandbox) => {
      if (id === 'sbx-stale') {
        return {
          ...sandbox,
          process: {
            async executeCommand() {
              return { exitCode: 1, result: 'unauthorized: authentication failed: Bearer token is invalid' };
            },
          },
        };
      }
      return sandbox;
    },
  });

  assert.deepEqual(await provider.listFiles('app'), ['app/index.js', 'app/package.json']);
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), { sandboxId: 'sbx-123' });
  assert.deepEqual(await provider.getStatus(), {
    workspaceId: 'sbx-123',
    state: 'running',
    previewUrl: null,
    provider: 'daytona',
  });
});

test('file and command helpers use the sandbox', async () => {
  const { provider, calls, uploads, folders } = createProvider();
  await provider.start();

  assert.deepEqual(await provider.listFiles('app'), ['app/index.js', 'app/package.json']);
  assert.equal(await provider.readFile('app/index.js'), 'content:app/index.js');

  await provider.writeFile('app/index.js', 'console.log(1)');
  assert.deepEqual(await provider.runCommand('echo hi'), {
    exitCode: 0,
    stdout: 'hi\n',
    stderr: '',
  });

  assert.deepEqual(folders, [{ path: 'app', mode: '755' }]);
  assert.deepEqual(uploads, [{ remotePath: 'app/index.js', content: 'console.log(1)' }]);
  assert.ok(calls.some((entry) => entry[0] === 'executeCommand' && entry[1].includes("find 'app' -type f | sort")));
  assert.ok(calls.some((entry) => entry[0] === 'downloadFile' && entry[1] === 'app/index.js'));
  assert.ok(calls.some((entry) => entry[0] === 'executeCommand' && entry[1] === 'echo hi'));
});

test('runApp waits for port and returns signed preview when available', async () => {
  const { provider, calls } = createProvider();
  await provider.start();

  assert.deepEqual(await provider.runApp(), {
    workspaceId: 'sbx-123',
    state: 'running',
    previewUrl: 'https://signed-preview/4646',
    provider: 'daytona',
  });

  assert.ok(calls.some((entry) => entry[0] === 'executeCommand' && entry[1].includes('nohup env PORT=4646 npm start')));
  assert.ok(calls.some((entry) => entry[0] === 'executeCommand' && entry[1].includes("const net=require('net')")));
  assert.ok(calls.some((entry) => entry[0] === 'getSignedPreviewUrl' && entry[1] === 4646));
});

test('getPreview falls back to unsigned preview when signed preview is unavailable', async () => {
  const { provider, calls, sandbox } = createProvider();
  delete sandbox.getSignedPreviewUrl;
  await provider.start();

  assert.deepEqual(await provider.getPreview(8080), {
    workspaceId: 'sbx-123',
    state: 'running',
    previewUrl: 'https://preview/8080',
    provider: 'daytona',
  });

  assert.ok(calls.some((entry) => entry[0] === 'getPreviewLink' && entry[1] === 8080));
});
