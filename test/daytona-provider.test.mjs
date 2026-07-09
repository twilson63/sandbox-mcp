import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { DaytonaSandboxProvider } from '../dist/sandbox/daytonaProvider.js';

const DEFAULT_CONTEXT = { tenantId: 'default', sandboxName: 'default' };
const BILL_CONTEXT = { tenantId: 'bill', sandboxName: 'default' };
const CRM_CONTEXT = { tenantId: 'default', sandboxName: 'crm-prototype' };
const LIMITED_DEFAULT_CONTEXT = { tenantId: 'limited', sandboxName: 'default', capabilities: { maxSandboxes: 1 } };
const LIMITED_CRM_CONTEXT = { tenantId: 'limited', sandboxName: 'crm-prototype', capabilities: { maxSandboxes: 1 } };
const EPHEMERAL_CONTEXT = { tenantId: 'ephemeral', sandboxName: 'default', capabilities: { persistenceAllowed: false } };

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
      async uploadFiles(files) {
        calls.push(['uploadFiles', files.map((file) => file.destination)]);
        for (const file of files) uploads.push({ remotePath: file.destination, content: file.source.toString('utf8') });
      },
      async downloadFile(remotePath) {
        calls.push(['downloadFile', remotePath]);
        return Buffer.from(`content:${remotePath}`);
      },
      async downloadFiles(files) {
        calls.push(['downloadFiles', files.map((file) => file.source)]);
        return files.map((file) => ({ source: file.source, result: Buffer.from(`content:${file.source}`) }));
      },
    },
    process: {
      async executeCommand(command, cwd, env) {
        // Capture the 3rd arg (env) so tests can assert per-request env is
        // threaded into run-command/run-app but never into internal probes.
        calls.push(['executeCommand', command, env]);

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

  assert.deepEqual(await provider.getStatus(DEFAULT_CONTEXT), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'daytona',
  });
});

test('start returns error when DAYTONA_API_KEY is missing', async () => {
  const { provider } = createProvider({ env: {} });

  assert.deepEqual(await provider.start(DEFAULT_CONTEXT), {
    workspaceId: null,
    state: 'error',
    previewUrl: null,
    provider: 'daytona',
    error: 'Missing DAYTONA_API_KEY',
  });
});

test('start retries readiness probe and succeeds once sandbox becomes usable', async () => {
  let pwdAttempts = 0;
  const flakySandbox = {
    id: 'sbx-flaky',
    fs: { async createFolder() {}, async uploadFile() {}, async downloadFile() { return Buffer.from(''); } },
    process: {
      async executeCommand(command) {
        if (command === 'pwd') {
          pwdAttempts += 1;
          if (pwdAttempts < 3) {
            throw new Error('bad request: failed to resolve container IP after 3 attempts: no IP address found');
          }
          return { exitCode: 0, result: '/home/daytona' };
        }
        return { exitCode: 1, result: 'unexpected command' };
      },
    },
    async getPreviewLink(port) { return { url: `https://preview/${port}` }; },
  };

  const provider = new DaytonaSandboxProvider({
    env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '5', DAYTONA_READY_DELAY_MS: '0' },
    clientFactory: async () => ({
      async create() { return flakySandbox; },
      async get() { return flakySandbox; },
    }),
  });

  const status = await provider.start(DEFAULT_CONTEXT);
  assert.deepEqual(status, { workspaceId: 'sbx-flaky', state: 'running', previewUrl: null, provider: 'daytona' });
  assert.equal(pwdAttempts, 3, 'should have retried pwd until it succeeded');
});

test('start returns error when readiness probe never recovers and clears local state', async () => {
  let pwdAttempts = 0;
  const brokenSandbox = {
    id: 'sbx-broken',
    fs: { async createFolder() {}, async uploadFile() {}, async downloadFile() { return Buffer.from(''); } },
    process: {
      async executeCommand() {
        pwdAttempts += 1;
        throw new Error('bad request: failed to resolve container IP after 3 attempts: no IP address found');
      },
    },
    async getPreviewLink(port) { return { url: `https://preview/${port}` }; },
  };

  const provider = new DaytonaSandboxProvider({
    env: { DAYTONA_API_KEY: 'k', DAYTONA_READY_ATTEMPTS: '3', DAYTONA_READY_DELAY_MS: '0' },
    clientFactory: async () => ({
      async create() { return brokenSandbox; },
      async get() { return brokenSandbox; },
    }),
  });

  const status = await provider.start(DEFAULT_CONTEXT);
  assert.equal(status.state, 'error');
  assert.equal(status.workspaceId, null, 'failed start should not advertise a workspace id');
  assert.match(status.error, /did not become usable/);
  assert.match(status.error, /failed to resolve container IP/);
  assert.equal(pwdAttempts, 3, 'should have used all configured attempts');

  // Local state must be cleared so subsequent /sandbox/status reports not_started
  assert.deepEqual(await provider.getStatus(DEFAULT_CONTEXT), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'daytona',
  });
});

test('start creates sandbox once and reports running status', async () => {
  const { provider } = createProvider();

  const first = await provider.start(DEFAULT_CONTEXT);
  const second = await provider.start(DEFAULT_CONTEXT);

  assert.deepEqual(first, {
    workspaceId: 'sbx-123',
    state: 'running',
    previewUrl: null,
    provider: 'daytona',
  });

  assert.deepEqual(second, first);
});

test('listSnapshots returns configured allowed snapshots and default', async () => {
  const { provider } = createProvider({
    env: {
      DAYTONA_API_KEY: 'daytona-key',
      SANDBOX_ALLOWED_SNAPSHOTS: 'daytona-small,browser,node',
      SANDBOX_DEFAULT_SNAPSHOT: 'browser',
    },
  });

  assert.deepEqual(await provider.listSnapshots(DEFAULT_CONTEXT), {
    snapshots: [{ name: 'daytona-small' }, { name: 'browser' }, { name: 'node' }],
    defaultSnapshot: 'browser',
  });
});

test('start passes selected allowed snapshot to Daytona create', async () => {
  const createInputs = [];
  const { provider } = createProvider({
    env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_ALLOWED_SNAPSHOTS: 'browser,node' },
    createImpl: async (input, sandbox) => {
      createInputs.push(input);
      return sandbox;
    },
  });

  const status = await provider.start(DEFAULT_CONTEXT, { snapshot: 'browser' });
  assert.equal(status.state, 'running');
  assert.deepEqual(createInputs, [{ snapshot: 'browser' }]);
});

test('start uses configured default snapshot when none is requested', async () => {
  const createInputs = [];
  const { provider } = createProvider({
    env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_ALLOWED_SNAPSHOTS: 'daytona-small,browser', SANDBOX_DEFAULT_SNAPSHOT: 'daytona-small' },
    createImpl: async (input, sandbox) => {
      createInputs.push(input);
      return sandbox;
    },
  });

  const status = await provider.start(DEFAULT_CONTEXT);
  assert.equal(status.state, 'running');
  assert.deepEqual(createInputs, [{ snapshot: 'daytona-small' }]);
});

test('start rejects disallowed snapshot without creating a Daytona sandbox', async () => {
  let createCalls = 0;
  const { provider } = createProvider({
    env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_ALLOWED_SNAPSHOTS: 'browser' },
    createImpl: async (_input, sandbox) => {
      createCalls += 1;
      return sandbox;
    },
  });

  await assert.rejects(
    provider.start(DEFAULT_CONTEXT, { snapshot: 'node' }),
    /Forbidden: snapshot node is not allowed/,
  );
  assert.equal(createCalls, 0);
});

test('start rejects snapshot selection when sandbox already exists', async () => {
  let createCalls = 0;
  const { provider } = createProvider({
    env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_ALLOWED_SNAPSHOTS: 'browser,node' },
    createImpl: async (_input, sandbox) => {
      createCalls += 1;
      return sandbox;
    },
  });

  await provider.start(DEFAULT_CONTEXT, { snapshot: 'browser' });
  await assert.rejects(
    provider.start(DEFAULT_CONTEXT, { snapshot: 'browser' }),
    /snapshot can only be selected when creating a new sandbox/,
  );
  assert.equal(createCalls, 1, 'existing sandbox should not be recreated');
});

test('phase 2 groundwork stores different sandbox ids per tenant in memory and on disk', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  let counter = 0;
  const { provider } = createProvider({
    env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_STATE_DIR: stateDir },
    createImpl: async (_input, sandbox) => ({ ...sandbox, id: `sbx-${++counter}` }),
  });

  const tom = await provider.start(DEFAULT_CONTEXT);
  const bill = await provider.start(BILL_CONTEXT);

  assert.equal(tom.workspaceId, 'sbx-1');
  assert.equal(bill.workspaceId, 'sbx-2');
  assert.notEqual(tom.workspaceId, bill.workspaceId);
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'sandbox-state.json'), 'utf8')), {
    version: 2,
    tenants: {
      default: { sandboxes: { default: { sandboxId: 'sbx-1' } } },
      bill: { sandboxes: { default: { sandboxId: 'sbx-2' } } },
    },
  });
});

test('one tenant can manage multiple named sandboxes in provider state', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  let counter = 0;
  const { provider } = createProvider({
    env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_STATE_DIR: stateDir },
    createImpl: async (_input, sandbox) => ({ ...sandbox, id: `sbx-${++counter}` }),
  });

  const defaultStatus = await provider.start(DEFAULT_CONTEXT);
  const crmStatus = await provider.start(CRM_CONTEXT);

  assert.equal(defaultStatus.workspaceId, 'sbx-1');
  assert.equal(crmStatus.workspaceId, 'sbx-2');
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'sandbox-state.json'), 'utf8')), {
    version: 2,
    tenants: {
      default: {
        sandboxes: {
          default: { sandboxId: 'sbx-1' },
          'crm-prototype': { sandboxId: 'sbx-2' },
        },
      },
    },
  });
});

test('provider enforces maxSandboxes limit per tenant', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  let counter = 0;
  const { provider } = createProvider({
    env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_STATE_DIR: stateDir },
    createImpl: async (_input, sandbox) => ({ ...sandbox, id: `sbx-${++counter}` }),
  });

  const first = await provider.start(LIMITED_DEFAULT_CONTEXT);
  assert.equal(first.workspaceId, 'sbx-1');

  await assert.rejects(
    provider.start(LIMITED_CRM_CONTEXT),
    /sandbox quota exceeded.*maxSandboxes=1/i,
  );

  assert.deepEqual(await provider.start(LIMITED_DEFAULT_CONTEXT), {
    workspaceId: 'sbx-1',
    state: 'running',
    previewUrl: null,
    provider: 'daytona',
  });
});

test('provider skips persistence when persistenceAllowed is false', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  const stateFile = join(stateDir, 'sandbox-state.json');
  const { provider } = createProvider({ env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_STATE_DIR: stateDir } });

  const started = await provider.start(EPHEMERAL_CONTEXT);
  assert.equal(started.workspaceId, 'sbx-123');
  assert.equal(existsSync(stateFile), false);
  assert.deepEqual(await provider.getStatus(EPHEMERAL_CONTEXT), {
    workspaceId: 'sbx-123',
    state: 'running',
    previewUrl: null,
    provider: 'daytona',
  });
});

test('provider persists sandbox id when SANDBOX_STATE_DIR is configured', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  const stateFile = join(stateDir, 'sandbox-state.json');
  const { provider } = createProvider({ env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_STATE_DIR: stateDir } });

  await provider.start(DEFAULT_CONTEXT);

  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), {
    version: 2,
    tenants: {
      default: { sandboxes: { default: { sandboxId: 'sbx-123' } } },
    },
  });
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

  assert.deepEqual(await provider.getStatus(DEFAULT_CONTEXT), {
    workspaceId: 'sbx-restored',
    state: 'running',
    previewUrl: null,
    provider: 'daytona',
  });

  assert.deepEqual(await provider.listFiles(DEFAULT_CONTEXT, 'app'), ['app/index.js', 'app/package.json']);
});

test('reset clears only the targeted tenant state', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sandbox-mcp-state-'));
  let counter = 0;
  const { provider } = createProvider({
    env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_STATE_DIR: stateDir },
    createImpl: async (_input, sandbox) => ({ ...sandbox, id: `sbx-${++counter}` }),
  });

  await provider.start(DEFAULT_CONTEXT);
  await provider.start(BILL_CONTEXT);

  assert.deepEqual(await provider.reset(DEFAULT_CONTEXT), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'daytona',
  });

  assert.deepEqual(await provider.getStatus(BILL_CONTEXT), {
    workspaceId: 'sbx-2',
    state: 'running',
    previewUrl: null,
    provider: 'daytona',
  });
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'sandbox-state.json'), 'utf8')), {
    version: 2,
    tenants: {
      bill: { sandboxes: { default: { sandboxId: 'sbx-2' } } },
    },
  });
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

  assert.deepEqual(await provider.listFiles(DEFAULT_CONTEXT, 'app'), ['app/index.js', 'app/package.json']);
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), {
    version: 2,
    tenants: {
      default: { sandboxes: { default: { sandboxId: 'sbx-123' } } },
    },
  });
  assert.deepEqual(await provider.getStatus(DEFAULT_CONTEXT), {
    workspaceId: 'sbx-123',
    state: 'running',
    previewUrl: null,
    provider: 'daytona',
  });
});

test('file and command helpers use the sandbox', async () => {
  const { provider, calls, uploads, folders } = createProvider();
  await provider.start(DEFAULT_CONTEXT);

  assert.deepEqual(await provider.listFiles(DEFAULT_CONTEXT, 'app'), ['app/index.js', 'app/package.json']);
  assert.equal(await provider.readFile(DEFAULT_CONTEXT, 'app/index.js'), 'content:app/index.js');

  await provider.writeFile(DEFAULT_CONTEXT, 'app/index.js', 'console.log(1)');
  assert.deepEqual(await provider.runCommand(DEFAULT_CONTEXT, 'echo hi'), {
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

test('commandEnv reaches run-command and run-app executeCommand but not internal probes', async () => {
  const { provider, calls } = createProvider();
  const ctx = { ...DEFAULT_CONTEXT, commandEnv: { GITHUB_TOKEN: 'ghp_x', ELEVENLABS_API_KEY: 'el_y' } };
  await provider.start(ctx);

  // run-command: the user command's executeCommand gets the env map.
  await provider.runCommand(ctx, 'echo hi');
  const runCmd = calls.find((e) => e[0] === 'executeCommand' && e[1] === 'echo hi');
  assert.deepEqual(runCmd[2], { GITHUB_TOKEN: 'ghp_x', ELEVENLABS_API_KEY: 'el_y' });

  // run-app: the npm-start exec gets the env map (inherited by the app).
  await provider.runApp(ctx);
  const runApp = calls.find((e) => e[0] === 'executeCommand' && e[1].includes('nohup env PORT=4646 npm start'));
  assert.deepEqual(runApp[2], { GITHUB_TOKEN: 'ghp_x', ELEVENLABS_API_KEY: 'el_y' });

  // Internal probes must NEVER receive client env — exercise the find probe
  // under an env-bearing context too (via listFiles), not only pwd/port.
  await provider.listFiles(ctx, 'app');
  const probes = calls.filter((e) =>
    e[0] === 'executeCommand' && (e[1] === 'pwd' || e[1].includes('find') || e[1].includes("const net=require('net')")),
  );
  assert.ok(probes.some((e) => e[1].includes('find')), 'expected the find probe to have run under an env-bearing context');
  assert.ok(probes.length > 0, 'expected at least one internal probe call');
  for (const probe of probes) {
    assert.equal(probe[2], undefined, `probe must not receive client env: ${probe[1].slice(0, 30)}`);
  }

  // A request with no env headers threads undefined, not an empty object.
  const { provider: p2, calls: c2 } = createProvider();
  await p2.start(DEFAULT_CONTEXT);
  await p2.runCommand(DEFAULT_CONTEXT, 'echo hi');
  const noEnv = c2.find((e) => e[0] === 'executeCommand' && e[1] === 'echo hi');
  assert.equal(noEnv[2], undefined);
});

test('SECURITY: a provider error carrying an injected secret is scrubbed before it propagates', async () => {
  const SECRET = 'ghp_super_secret_value_123';
  // executeCommand throws an error whose message echoes the env value
  // (simulating a remote toolbox that reflected the request body). pwd stays
  // healthy so readiness/recovery don't interfere; the message avoids the
  // recoverable-error fragments so it rethrows rather than retrying.
  const { provider } = createProvider({
    sandboxOverrides: {
      process: {
        async executeCommand(command) {
          if (command === 'pwd') return { exitCode: 0, result: '/workspace' };
          throw new Error(`Daytona toolbox rejected the request {"envs":{"GITHUB_TOKEN":"${SECRET}"}}`);
        },
      },
    },
  });
  await provider.start(DEFAULT_CONTEXT);

  const ctx = { ...DEFAULT_CONTEXT, commandEnv: { GITHUB_TOKEN: SECRET } };
  await assert.rejects(
    provider.runCommand(ctx, 'do something'),
    (err) => {
      assert.ok(!err.message.includes(SECRET), 'secret must be scrubbed from the error message');
      assert.ok(err.message.includes('***'), 'redaction marker expected');
      return true;
    },
  );
});

test('bulk file sync helpers pull and push multiple sandbox files', async () => {
  const { provider, calls, uploads, folders } = createProvider();
  await provider.start(DEFAULT_CONTEXT);

  assert.deepEqual(await provider.pullFiles(DEFAULT_CONTEXT, ['app/logo.png', 'app/data.json']), [
    { path: 'app/logo.png', content: Buffer.from('content:app/logo.png').toString('base64'), encoding: 'base64', bytes: Buffer.byteLength('content:app/logo.png') },
    { path: 'app/data.json', content: Buffer.from('content:app/data.json').toString('base64'), encoding: 'base64', bytes: Buffer.byteLength('content:app/data.json') },
  ]);

  assert.deepEqual(await provider.pullFiles(DEFAULT_CONTEXT, ['app/data.json'], 'utf8'), [
    { path: 'app/data.json', content: 'content:app/data.json', encoding: 'utf8', bytes: Buffer.byteLength('content:app/data.json') },
  ]);

  assert.deepEqual(await provider.pushFiles(DEFAULT_CONTEXT, [
    { path: 'app/out.txt', content: 'hello' },
    { path: 'assets/logo.bin', content: Buffer.from('png').toString('base64'), encoding: 'base64' },
  ]), [
    { path: 'app/out.txt', bytes: 5 },
    { path: 'assets/logo.bin', bytes: 3 },
  ]);

  assert.deepEqual(folders.slice(-2), [{ path: 'app', mode: '755' }, { path: 'assets', mode: '755' }]);
  assert.deepEqual(uploads.slice(-2), [{ remotePath: 'app/out.txt', content: 'hello' }, { remotePath: 'assets/logo.bin', content: 'png' }]);
  assert.ok(calls.some((entry) => entry[0] === 'downloadFiles' && entry[1][0] === 'app/logo.png'));
  assert.ok(calls.some((entry) => entry[0] === 'uploadFiles' && entry[1][0] === 'app/out.txt'));
});

test('runApp waits for port and returns signed preview when available', async () => {
  const { provider, calls } = createProvider();
  await provider.start(DEFAULT_CONTEXT);

  assert.deepEqual(await provider.runApp(DEFAULT_CONTEXT), {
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
  await provider.start(DEFAULT_CONTEXT);

  assert.deepEqual(await provider.getPreview(DEFAULT_CONTEXT, 8080), {
    workspaceId: 'sbx-123',
    state: 'running',
    previewUrl: 'https://preview/8080',
    provider: 'daytona',
  });

  assert.ok(calls.some((entry) => entry[0] === 'getPreviewLink' && entry[1] === 8080));
});

test('checkpoint creation requires an existing sandbox and validates names', async () => {
  const { provider } = createProvider();
  await assert.rejects(
    provider.createCheckpoint(DEFAULT_CONTEXT, { name: 'first' }),
    /sandbox default is not started/,
  );

  await provider.start(DEFAULT_CONTEXT);
  await assert.rejects(
    provider.createCheckpoint(DEFAULT_CONTEXT, { name: '   ' }),
    /checkpoint name is required/,
  );
});

test('checkpoint creation uses generated Daytona snapshot name and returns public ready checkpoint', async () => {
  const snapshotCalls = [];
  const { provider } = createProvider({
    env: { DAYTONA_API_KEY: 'daytona-key', SANDBOX_CHECKPOINT_TIMEOUT_SECONDS: '123' },
    sandboxOverrides: {
      _experimental_createSnapshot: async (name, timeout) => snapshotCalls.push({ name, timeout }),
    },
  });

  await provider.start(DEFAULT_CONTEXT);
  const result = await provider.createCheckpoint(DEFAULT_CONTEXT, { name: 'My Checkpoint!', description: 'release candidate' });

  assert.equal(result.checkpoint.name, 'My Checkpoint!');
  assert.equal(result.checkpoint.description, 'release candidate');
  assert.equal(result.checkpoint.sourceSandboxName, 'default');
  assert.equal(result.checkpoint.sourceSandboxId, 'sbx-123');
  assert.equal(result.checkpoint.state, 'ready');
  assert.equal('daytonaSnapshotName' in result.checkpoint, false);
  assert.equal(snapshotCalls.length, 1);
  assert.match(snapshotCalls[0].name, /^smcp-ckpt-[a-f0-9]{12}-my-checkpoint-[0-9a-f-]{36}$/);
  assert.notEqual(snapshotCalls[0].name, 'My Checkpoint!');
  assert.equal(snapshotCalls[0].timeout, 123);
});

test('checkpoint creation records error state on Daytona snapshot failure', async () => {
  const { provider } = createProvider({
    sandboxOverrides: {
      _experimental_createSnapshot: async () => { throw new Error('snapshot failed with token secret'); },
    },
  });

  await provider.start(DEFAULT_CONTEXT);
  const result = await provider.createCheckpoint(DEFAULT_CONTEXT, { name: 'broken' });
  assert.equal(result.checkpoint.state, 'error');
  assert.match(result.checkpoint.error, /snapshot failed/);

  const listed = await provider.listCheckpoints(DEFAULT_CONTEXT);
  assert.equal(listed.checkpoints.length, 1);
  assert.equal(listed.checkpoints[0].state, 'error');
  assert.equal('daytonaSnapshotName' in listed.checkpoints[0], false);
});

test('checkpoint listing is tenant scoped, filterable, newest-first, and hides physical snapshots', async () => {
  const { provider } = createProvider({
    sandboxOverrides: {
      _experimental_createSnapshot: async () => {},
    },
  });

  await provider.start(DEFAULT_CONTEXT);
  await provider.createCheckpoint(DEFAULT_CONTEXT, { name: 'older' });
  await new Promise((resolve) => setTimeout(resolve, 2));
  await provider.createCheckpoint(DEFAULT_CONTEXT, { name: 'newer' });
  await provider.start(BILL_CONTEXT);
  await provider.createCheckpoint(BILL_CONTEXT, { name: 'bill' });

  const listed = await provider.listCheckpoints(DEFAULT_CONTEXT);
  assert.deepEqual(listed.checkpoints.map((checkpoint) => checkpoint.name), ['newer', 'older']);
  assert.equal(listed.checkpoints.every((checkpoint) => !('daytonaSnapshotName' in checkpoint)), true);

  const filtered = await provider.listCheckpoints(DEFAULT_CONTEXT, { sandbox: 'default' });
  assert.equal(filtered.checkpoints.length, 2);
  assert.deepEqual((await provider.listCheckpoints(BILL_CONTEXT)).checkpoints.map((checkpoint) => checkpoint.name), ['bill']);
});

test('checkpoint resume uses stored Daytona snapshot and persists target sandbox mapping', async () => {
  const createInputs = [];
  const snapshotCalls = [];
  let createCount = 0;
  const { provider } = createProvider({
    sandboxOverrides: {
      _experimental_createSnapshot: async (name) => snapshotCalls.push(name),
    },
    createImpl: async (input, sandbox) => {
      createInputs.push(input);
      createCount += 1;
      return { ...sandbox, id: createCount === 1 ? 'sbx-source' : 'sbx-resumed' };
    },
  });

  await provider.start(DEFAULT_CONTEXT);
  const { checkpoint } = await provider.createCheckpoint(DEFAULT_CONTEXT, { name: 'resume me' });
  const resumed = await provider.resumeCheckpoint(DEFAULT_CONTEXT, { checkpointId: checkpoint.id, sandbox: 'resumed-sandbox' });

  assert.deepEqual(createInputs[1], { snapshot: snapshotCalls[0] });
  assert.equal(resumed.workspaceId, 'sbx-resumed');
  assert.deepEqual(await provider.getStatus({ ...DEFAULT_CONTEXT, sandboxName: 'resumed-sandbox' }), {
    workspaceId: 'sbx-resumed',
    state: 'running',
    previewUrl: null,
    provider: 'daytona',
  });
});

test('checkpoint resume rejects cross-tenant, non-ready, and target collisions', async () => {
  const { provider } = createProvider({
    sandboxOverrides: {
      _experimental_createSnapshot: async () => { throw new Error('cannot create physical snapshot'); },
    },
  });

  await provider.start(DEFAULT_CONTEXT);
  const { checkpoint } = await provider.createCheckpoint(DEFAULT_CONTEXT, { name: 'bad state' });
  assert.equal(checkpoint.state, 'error');

  await assert.rejects(
    provider.resumeCheckpoint(BILL_CONTEXT, { checkpointId: checkpoint.id, sandbox: 'new-sandbox' }),
    /checkpoint not found/,
  );
  await assert.rejects(
    provider.resumeCheckpoint(DEFAULT_CONTEXT, { checkpointId: checkpoint.id, sandbox: 'new-sandbox' }),
    /is not ready/,
  );

  await assert.rejects(
    provider.resumeCheckpoint(DEFAULT_CONTEXT, { checkpointId: 'missing', sandbox: 'new-sandbox' }),
    /checkpoint not found/,
  );
});

test('checkpoint quota and timeout validation happen before Daytona snapshot creation', async () => {
  let snapshotCalls = 0;
  const { provider } = createProvider({
    sandboxOverrides: {
      _experimental_createSnapshot: async () => { snapshotCalls += 1; },
    },
  });
  const limited = { ...DEFAULT_CONTEXT, capabilities: { maxCheckpoints: 1 } };

  await provider.start(limited);
  await provider.createCheckpoint(limited, { name: 'one' });
  await assert.rejects(provider.createCheckpoint(limited, { name: 'two' }), /checkpoint quota exceeded/);
  assert.equal(snapshotCalls, 1);

  await assert.rejects(provider.createCheckpoint(DEFAULT_CONTEXT, { name: 'bad timeout', timeoutSeconds: 0 }), /timeoutSeconds/);
});

test('checkpoint resume rejects an existing target sandbox', async () => {
  const { provider } = createProvider({
    sandboxOverrides: {
      _experimental_createSnapshot: async () => {},
    },
  });

  await provider.start(DEFAULT_CONTEXT);
  const { checkpoint } = await provider.createCheckpoint(DEFAULT_CONTEXT, { name: 'ready' });
  await provider.start({ ...DEFAULT_CONTEXT, sandboxName: 'occupied' });
  await assert.rejects(
    provider.resumeCheckpoint(DEFAULT_CONTEXT, { checkpointId: checkpoint.id, sandbox: 'occupied' }),
    /already exists/,
  );
});
