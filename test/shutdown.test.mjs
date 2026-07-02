import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const serverPath = new URL('../dist/scripts/http-server.js', import.meta.url).pathname;

async function startServer() {
  const stateDir = mkdtempSync(join(tmpdir(), 'shutdown-test-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [serverPath], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      HOST: '127.0.0.1',
      SANDBOX_API_KEYS: 'shutdown-test-key',
      SANDBOX_STATE_DIR: stateDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk.toString()));
  child.stderr.on('data', (chunk) => (output += chunk.toString()));

  await new Promise((resolveStart, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${output}`)), 15_000);
    child.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('listening on')) {
        clearTimeout(timer);
        resolveStart();
      }
    });
    child.on('exit', () => {
      clearTimeout(timer);
      reject(new Error(`server exited early:\n${output}`));
    });
  });

  return {
    child,
    port,
    getOutput: () => output,
    cleanup: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

function waitForExit(child) {
  return new Promise((resolveExit) => child.on('exit', (code, signal) => resolveExit({ code, signal })));
}

test('SIGTERM: server exits 0 within the deadline and logs server.shutdown', async () => {
  const server = await startServer();
  try {
    // Prove the server is actually serving before we shut it down.
    const health = await fetch(`http://127.0.0.1:${server.port}/health`);
    assert.equal(health.status, 200);

    server.child.kill('SIGTERM');
    const { code, signal } = await waitForExit(server.child);
    assert.equal(signal, null, 'process must exit itself, not be killed');
    assert.equal(code, 0);
    assert.match(server.getOutput(), /"event":"server\.shutdown"/);
    assert.match(server.getOutput(), /"signal":"SIGTERM"/);
  } finally {
    server.cleanup();
  }
});

test('SIGINT: server exits 0 and logs server.shutdown', async () => {
  const server = await startServer();
  try {
    server.child.kill('SIGINT');
    const { code, signal } = await waitForExit(server.child);
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.match(server.getOutput(), /"event":"server\.shutdown"/);
  } finally {
    server.cleanup();
  }
});
