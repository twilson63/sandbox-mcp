import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const loaderPath = new URL('../dist/env.js', import.meta.url).pathname;

function runLoadEnv({ cwd, env }) {
  const script = `
    import { loadEnv } from ${JSON.stringify(loaderPath)};
    loadEnv();
    process.stdout.write(JSON.stringify({
      FOO: process.env.FOO ?? null,
      PARENT_ONLY: process.env.PARENT_ONLY ?? null,
    }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    env: { ...env, PATH: process.env.PATH },
  });
  return JSON.parse(out.toString());
}

test('loadEnv: real environment variables win over .env values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'env-test-'));
  try {
    writeFileSync(join(dir, '.env'), 'FOO=file\n');
    const result = runLoadEnv({ cwd: dir, env: { FOO: 'real' } });
    assert.equal(result.FOO, 'real');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadEnv: .env values apply when the variable is unset', () => {
  const dir = mkdtempSync(join(tmpdir(), 'env-test-'));
  try {
    writeFileSync(join(dir, '.env'), 'FOO=file\n');
    const result = runLoadEnv({ cwd: dir, env: {} });
    assert.equal(result.FOO, 'file');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadEnv: does not walk parent directories for .env files', () => {
  const parent = mkdtempSync(join(tmpdir(), 'env-test-parent-'));
  try {
    writeFileSync(join(parent, '.env'), 'PARENT_ONLY=leaked\n');
    const child = join(parent, 'child');
    execFileSync('mkdir', ['-p', child]);
    const result = runLoadEnv({ cwd: child, env: {} });
    assert.equal(result.PARENT_ONLY, null);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
