import test from 'node:test';
import assert from 'node:assert/strict';

import { createSandboxOperations } from '../dist/server/operations.js';

function createSandboxStub() {
  const calls = [];
  const sandbox = {
    async start() {
      calls.push(['start']);
      return { workspaceId: 'ws-1', state: 'running', previewUrl: null, provider: 'stub' };
    },
    async getStatus() {
      calls.push(['getStatus']);
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'stub' };
    },
    async reset() {
      calls.push(['reset']);
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'stub' };
    },
    async listFiles(path = '.') {
      calls.push(['listFiles', path]);
      return ['a.txt', 'b.txt'];
    },
    async readFile(path) {
      calls.push(['readFile', path]);
      return 'file-body';
    },
    async writeFile(path, content) {
      calls.push(['writeFile', path, content]);
    },
    async runCommand(command) {
      calls.push(['runCommand', command]);
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
    async runApp() {
      calls.push(['runApp']);
      return { workspaceId: 'ws-1', state: 'running', previewUrl: 'https://preview', provider: 'stub' };
    },
    async getPreview(port = 4646) {
      calls.push(['getPreview', port]);
      return { workspaceId: 'ws-1', state: 'running', previewUrl: `https://preview/${port}`, provider: 'stub' };
    },
  };

  return { sandbox, calls };
}

test('operations delegate start, status, and reset', async () => {
  const { sandbox, calls } = createSandboxStub();
  const operations = createSandboxOperations(sandbox);

  assert.deepEqual(await operations.start(), {
    workspaceId: 'ws-1',
    state: 'running',
    previewUrl: null,
    provider: 'stub',
  });

  assert.deepEqual(await operations.status(), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'stub',
  });

  assert.deepEqual(await operations.reset(), {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'stub',
  });

  assert.deepEqual(calls, [['start'], ['getStatus'], ['reset']]);
});

test('operations normalize listFiles/readFile/writeFile payloads', async () => {
  const { sandbox, calls } = createSandboxStub();
  const operations = createSandboxOperations(sandbox);

  assert.deepEqual(await operations.listFiles(), {
    path: '.',
    files: ['a.txt', 'b.txt'],
  });

  assert.deepEqual(await operations.readFile({ path: 'app/index.js' }), {
    path: 'app/index.js',
    content: 'file-body',
  });

  assert.deepEqual(await operations.writeFile({ path: 'app/index.js', content: 'héllo' }), {
    ok: true,
    path: 'app/index.js',
    bytes: Buffer.byteLength('héllo', 'utf8'),
  });

  assert.deepEqual(calls, [
    ['listFiles', '.'],
    ['readFile', 'app/index.js'],
    ['writeFile', 'app/index.js', 'héllo'],
  ]);
});

test('operations normalize runCommand/runApp/preview responses', async () => {
  const { sandbox, calls } = createSandboxStub();
  const operations = createSandboxOperations(sandbox);

  assert.deepEqual(await operations.runCommand({ command: 'echo hi' }), {
    command: 'echo hi',
    exitCode: 0,
    stdout: 'ok',
    stderr: '',
  });

  assert.deepEqual(await operations.runApp(), {
    workspaceId: 'ws-1',
    state: 'running',
    previewUrl: 'https://preview',
    provider: 'stub',
  });

  assert.deepEqual(await operations.preview(), {
    workspaceId: 'ws-1',
    state: 'running',
    previewUrl: 'https://preview/4646',
    provider: 'stub',
  });

  assert.deepEqual(await operations.preview({ port: 9999 }), {
    workspaceId: 'ws-1',
    state: 'running',
    previewUrl: 'https://preview/9999',
    provider: 'stub',
  });

  assert.deepEqual(calls, [
    ['runCommand', 'echo hi'],
    ['runApp'],
    ['getPreview', 4646],
    ['getPreview', 9999],
  ]);
});
