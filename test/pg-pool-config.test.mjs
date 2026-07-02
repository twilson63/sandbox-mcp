import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { resolvePgPoolConfig, createPgPoolFromEnv } from '../dist/pg/pgPool.js';

test('resolvePgPoolConfig: applies default connection/idle/statement timeouts', () => {
  const config = resolvePgPoolConfig({ env: { DATABASE_URL: 'postgres://u@h/db' } });
  assert.equal(config.connectionTimeoutMillis, 10_000);
  assert.equal(config.idleTimeoutMillis, 30_000);
  assert.equal(config.statement_timeout, 30_000);
});

test('resolvePgPoolConfig: timeouts are env-overridable and reject garbage', () => {
  const config = resolvePgPoolConfig({
    env: {
      DATABASE_URL: 'postgres://u@h/db',
      PG_CONNECT_TIMEOUT_MS: '5000',
      PG_IDLE_TIMEOUT_MS: 'not-a-number',
      PG_STATEMENT_TIMEOUT_MS: '-1',
    },
  });
  assert.equal(config.connectionTimeoutMillis, 5_000);
  assert.equal(config.idleTimeoutMillis, 30_000);
  assert.equal(config.statement_timeout, 30_000);
});

test('resolvePgPoolConfig: timeouts also apply to discrete PG* config', () => {
  const config = resolvePgPoolConfig({ env: { PGHOST: 'h', PGDATABASE: 'db' } });
  assert.equal(config.connectionTimeoutMillis, 10_000);
});

test('createPgPoolFromEnv: idle pool errors invoke the handler instead of crashing', () => {
  const fakePool = new EventEmitter();
  const seen = [];
  createPgPoolFromEnv({
    env: { DATABASE_URL: 'postgres://u@h/db' },
    poolFactory: () => fakePool,
    onIdleError: (error) => seen.push(error.message),
  });
  fakePool.emit('error', new Error('idle client lost connection'));
  assert.deepEqual(seen, ['idle client lost connection']);
});

test('createPgPoolFromEnv: default idle-error handler is attached', () => {
  const fakePool = new EventEmitter();
  createPgPoolFromEnv({ env: { DATABASE_URL: 'postgres://u@h/db' }, poolFactory: () => fakePool });
  assert.equal(fakePool.listenerCount('error'), 1);
});
