import test from 'node:test';
import assert from 'node:assert/strict';

import { createSandboxOperations } from '../dist/server/operations.js';

const DEFAULT_CONTEXT = { tenantId: 'default' };
const BILL_CONTEXT = { tenantId: 'bill' };

function createSandboxStub() {
  const calls = [];
  const sandbox = {
    async start(context, options = {}) {
      calls.push(['start', context.tenantId, options.snapshot]);
      return { workspaceId: `ws-${context.tenantId}`, state: 'running', previewUrl: null, provider: 'stub' };
    },
    async listSnapshots(context) {
      calls.push(['listSnapshots', context.tenantId]);
      return { snapshots: [{ name: 'browser' }], defaultSnapshot: 'browser' };
    },
    async getStatus(context) {
      calls.push(['getStatus', context.tenantId]);
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'stub' };
    },
    async createCheckpoint(context, input) {
      calls.push(['createCheckpoint', context.tenantId, context.sandboxName, input]);
      return { checkpoint: { id: 'ckpt-1', name: input.name, sourceSandboxName: input.sandbox ?? context.sandboxName ?? 'default', sourceSandboxId: 'sbx-1', state: 'ready', createdAt: 'now', updatedAt: 'now' } };
    },
    async listCheckpoints(context, input = {}) {
      calls.push(['listCheckpoints', context.tenantId, input.sandbox]);
      return { checkpoints: [{ id: 'ckpt-1', name: 'first', sourceSandboxName: 'default', sourceSandboxId: 'sbx-1', state: 'ready', createdAt: 'now', updatedAt: 'now' }] };
    },
    async resumeCheckpoint(context, input) {
      calls.push(['resumeCheckpoint', context.tenantId, context.sandboxName, input.checkpointId, input.sandbox]);
      return { workspaceId: `ws-${input.sandbox}`, state: 'running', previewUrl: null, provider: 'stub' };
    },
    async reset(context) {
      calls.push(['reset', context.tenantId]);
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'stub' };
    },
    async listFiles(context, path = '.') {
      calls.push(['listFiles', context.tenantId, path]);
      return ['a.txt', 'b.txt'];
    },
    async readFile(context, path) {
      calls.push(['readFile', context.tenantId, path]);
      return 'file-body';
    },
    async writeFile(context, path, content) {
      calls.push(['writeFile', context.tenantId, path, content]);
    },
    async pullFiles(context, paths, encoding = 'base64') {
      calls.push(['pullFiles', context.tenantId, paths, encoding]);
      return paths.map((path) => ({ path, content: 'aGVsbG8=', encoding, bytes: 5 }));
    },
    async pushFiles(context, files) {
      calls.push(['pushFiles', context.tenantId, files]);
      return files.map((file) => ({ path: file.path, bytes: Buffer.byteLength(file.content, file.encoding === 'base64' ? 'base64' : 'utf8') }));
    },
    async runCommand(context, command) {
      calls.push(['runCommand', context.tenantId, command]);
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
    async runApp(context) {
      calls.push(['runApp', context.tenantId]);
      return { workspaceId: `ws-${context.tenantId}`, state: 'running', previewUrl: 'https://preview', provider: 'stub' };
    },
    async getPreview(context, port = 4646) {
      calls.push(['getPreview', context.tenantId, port]);
      return { workspaceId: `ws-${context.tenantId}`, state: 'running', previewUrl: `https://preview/${port}`, provider: 'stub' };
    },
  };

  return { sandbox, calls };
}

test('operations delegate start, snapshots, status, and reset with tenant context', async () => {
  const { sandbox, calls } = createSandboxStub();
  const operations = createSandboxOperations(sandbox);

  assert.deepEqual(await operations.start({ snapshot: 'browser' }, BILL_CONTEXT), {
    workspaceId: 'ws-bill',
    state: 'running',
    previewUrl: null,
    provider: 'stub',
  });

  assert.deepEqual(await operations.listSnapshots(BILL_CONTEXT), {
    snapshots: [{ name: 'browser' }],
    defaultSnapshot: 'browser',
  });

  assert.deepEqual(await operations.status(BILL_CONTEXT), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'stub',
  });

  assert.deepEqual(await operations.reset(BILL_CONTEXT), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'stub',
  });

  assert.deepEqual(calls, [['start', 'bill', 'browser'], ['listSnapshots', 'bill'], ['getStatus', 'bill'], ['reset', 'bill']]);
});

test('operations delegate checkpoint calls with tenant context and public responses', async () => {
  const { sandbox, calls } = createSandboxStub();
  const operations = createSandboxOperations(sandbox);

  assert.deepEqual(await operations.createCheckpoint({ sandbox: 'default', name: 'first', timeoutSeconds: 10 }, BILL_CONTEXT), {
    checkpoint: { id: 'ckpt-1', name: 'first', sourceSandboxName: 'default', sourceSandboxId: 'sbx-1', state: 'ready', createdAt: 'now', updatedAt: 'now' },
  });
  assert.deepEqual(await operations.listCheckpoints({ sandbox: 'default' }, BILL_CONTEXT), {
    checkpoints: [{ id: 'ckpt-1', name: 'first', sourceSandboxName: 'default', sourceSandboxId: 'sbx-1', state: 'ready', createdAt: 'now', updatedAt: 'now' }],
  });
  assert.deepEqual(await operations.resumeCheckpoint({ checkpointId: 'ckpt-1', sandbox: 'resumed' }, BILL_CONTEXT), {
    workspaceId: 'ws-resumed',
    state: 'running',
    previewUrl: null,
    provider: 'stub',
  });

  assert.deepEqual(calls, [
    ['createCheckpoint', 'bill', undefined, { sandbox: 'default', name: 'first', timeoutSeconds: 10 }],
    ['listCheckpoints', 'bill', 'default'],
    ['resumeCheckpoint', 'bill', 'resumed', 'ckpt-1', 'resumed'],
  ]);
});

test('operations normalize listFiles/readFile/writeFile payloads', async () => {
  const { sandbox, calls } = createSandboxStub();
  const operations = createSandboxOperations(sandbox);

  assert.deepEqual(await operations.listFiles({}, BILL_CONTEXT), {
    path: '.',
    files: ['a.txt', 'b.txt'],
  });

  assert.deepEqual(await operations.readFile({ path: 'app/index.js' }, BILL_CONTEXT), {
    path: 'app/index.js',
    content: 'file-body',
  });

  assert.deepEqual(await operations.writeFile({ path: 'app/index.js', content: 'héllo' }, BILL_CONTEXT), {
    ok: true,
    path: 'app/index.js',
    bytes: Buffer.byteLength('héllo', 'utf8'),
  });

  assert.deepEqual(calls, [
    ['listFiles', 'bill', '.'],
    ['readFile', 'bill', 'app/index.js'],
    ['writeFile', 'bill', 'app/index.js', 'héllo'],
  ]);
});

test('operations normalize pullFiles/pushFiles payloads', async () => {
  const { sandbox, calls } = createSandboxStub();
  const operations = createSandboxOperations(sandbox);

  assert.deepEqual(await operations.pullFiles({ paths: ['app/a.png'] }, BILL_CONTEXT), {
    files: [{ path: 'app/a.png', content: 'aGVsbG8=', encoding: 'base64', bytes: 5 }],
  });

  assert.deepEqual(await operations.pushFiles({ files: [{ path: 'app/a.txt', content: 'hello' }] }, BILL_CONTEXT), {
    ok: true,
    files: [{ path: 'app/a.txt', bytes: 5 }],
    bytes: 5,
  });

  assert.deepEqual(calls, [
    ['pullFiles', 'bill', ['app/a.png'], 'base64'],
    ['pushFiles', 'bill', [{ path: 'app/a.txt', content: 'hello' }]],
  ]);
});

test('operations normalize runCommand/runApp/preview responses', async () => {
  const { sandbox, calls } = createSandboxStub();
  const operations = createSandboxOperations(sandbox);

  assert.deepEqual(await operations.runCommand({ command: 'echo hi' }, DEFAULT_CONTEXT), {
    command: 'echo hi',
    exitCode: 0,
    stdout: 'ok',
    stderr: '',
  });

  assert.deepEqual(await operations.runApp(DEFAULT_CONTEXT), {
    workspaceId: 'ws-default',
    state: 'running',
    previewUrl: 'https://preview',
    provider: 'stub',
  });

  assert.deepEqual(await operations.preview({}, DEFAULT_CONTEXT), {
    workspaceId: 'ws-default',
    state: 'running',
    previewUrl: 'https://preview/4646',
    provider: 'stub',
  });

  assert.deepEqual(await operations.preview({ port: 9999 }, DEFAULT_CONTEXT), {
    workspaceId: 'ws-default',
    state: 'running',
    previewUrl: 'https://preview/9999',
    provider: 'stub',
  });

  assert.deepEqual(calls, [
    ['runCommand', 'default', 'echo hi'],
    ['runApp', 'default'],
    ['getPreview', 'default', 4646],
    ['getPreview', 'default', 9999],
  ]);
});
