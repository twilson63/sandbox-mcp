import test from 'node:test';
import assert from 'node:assert/strict';

import { resolvePgPoolConfig } from '../dist/pg/pgPool.js';

// Render's managed Postgres requires SSL; the pool must honor PGSSL/PGSSLMODE
// (and not clobber an ssl/sslmode query param already on the URL). These are
// pure config-resolution checks — no real connection is opened.

test('resolvePgPoolConfig: no SSL by default (local/CI/pglite unchanged)', () => {
  const cfg = resolvePgPoolConfig({ connectionString: 'postgres://u:p@127.0.0.1:5432/db', env: {} });
  assert.equal(cfg.ssl, undefined);
});

test('resolvePgPoolConfig: PGSSL=true enables ssl with rejectUnauthorized false (Render setup)', () => {
  const cfg = resolvePgPoolConfig({
    connectionString: 'postgres://u:p@host.render.com:5432/db',
    env: { PGSSL: 'true' },
  });
  assert.deepEqual(cfg.ssl, { rejectUnauthorized: false });
});

test('resolvePgPoolConfig: PGSSL=1 and PGSSL=yes also enable ssl', () => {
  for (const v of ['1', 'yes', 'TRUE']) {
    const cfg = resolvePgPoolConfig({ connectionString: 'postgres://h/db', env: { PGSSL: v } });
    assert.deepEqual(cfg.ssl, { rejectUnauthorized: false }, `PGSSL=${v}`);
  }
});

test('resolvePgPoolConfig: PGSSL=false disables ssl explicitly', () => {
  const cfg = resolvePgPoolConfig({ connectionString: 'postgres://h/db', env: { PGSSL: 'false' } });
  assert.equal(cfg.ssl, false);
});

test('resolvePgPoolConfig: PGSSLMODE=require -> ssl rejectUnauthorized false', () => {
  const cfg = resolvePgPoolConfig({ connectionString: 'postgres://h/db', env: { PGSSLMODE: 'require' } });
  assert.deepEqual(cfg.ssl, { rejectUnauthorized: false });
});

test('resolvePgPoolConfig: PGSSLMODE=verify-full -> ssl rejectUnauthorized true', () => {
  const cfg = resolvePgPoolConfig({ connectionString: 'postgres://h/db', env: { PGSSLMODE: 'verify-full' } });
  assert.deepEqual(cfg.ssl, { rejectUnauthorized: true });
});

test('resolvePgPoolConfig: PGSSLMODE=disable -> ssl false', () => {
  const cfg = resolvePgPoolConfig({ connectionString: 'postgres://h/db', env: { PGSSLMODE: 'disable' } });
  assert.equal(cfg.ssl, false);
});

test('resolvePgPoolConfig: ssl/sslmode query param in URL is left to pg (no override)', () => {
  const cfg = resolvePgPoolConfig({
    connectionString: 'postgres://u:p@h/db?ssl=true',
    env: { PGSSL: 'true' },
  });
  assert.equal(cfg.ssl, undefined, 'URL param wins; we do not double-set ssl');
});

test('resolvePgPoolConfig: sslmode= in URL is left to pg', () => {
  const cfg = resolvePgPoolConfig({
    connectionString: 'postgres://u:p@h/db?sslmode=require',
    env: {},
  });
  assert.equal(cfg.ssl, undefined);
});

test('resolvePgPoolConfig: DATABASE_URL env path also resolves SSL', () => {
  const cfg = resolvePgPoolConfig({ env: { DATABASE_URL: 'postgres://u:p@h/db', PGSSL: 'true' } });
  assert.deepEqual(cfg.ssl, { rejectUnauthorized: false });
});

test('resolvePgPoolConfig: individual PG* vars path resolves SSL', () => {
  const cfg = resolvePgPoolConfig({ env: { PGHOST: 'h', PGSSLMODE: 'require' } });
  assert.deepEqual(cfg.ssl, { rejectUnauthorized: false });
});