import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * Port-conformance suite for `LockProvider`. Parameterized over the in-process
 * mutex and the future Postgres advisory-lock adapter.
 */
export function assertLockProviderConformance(label, makeLock) {
  test(`${label}: serializes concurrent sections for the same key (mutual exclusion)`, async () => {
    const lock = makeLock();
    const events = [];
    let inFlight = false;
    let overlap = false;
    let completed = 0;

    const task = async (id) =>
      lock.withLock('k', async () => {
        if (inFlight) overlap = true;
        inFlight = true;
        events.push(`start-${id}`);
        await new Promise((r) => setTimeout(r, 10));
        events.push(`end-${id}`);
        inFlight = false;
        completed += 1;
      });

    await Promise.all([task(1), task(2), task(3)]);

    // The lock contract is mutual exclusion, not FIFO ordering: a multi-
    // connection adapter (Postgres advisory locks) does not guarantee the
    // acquisition order among waiters. We assert no overlap and that every
    // task completed, with each start paired by an end.
    assert.equal(overlap, false, 'critical sections overlapped');
    assert.equal(completed, 3, 'all tasks completed');
    assert.equal(events.length, 6, 'start/end event count mismatch');
    const started = new Set(events.filter((e) => e.startsWith('start')));
    assert.deepEqual([...started].sort(), ['start-1', 'start-2', 'start-3']);
    const ended = new Set(events.filter((e) => e.startsWith('end')));
    assert.deepEqual([...ended].sort(), ['end-1', 'end-2', 'end-3']);
  });

  test(`${label}: runs different keys concurrently`, async () => {
    const lock = makeLock();
    let aRunning = false;
    let bRunning = false;
    let overlapped = false;

    const a = lock.withLock('a', async () => {
      aRunning = true;
      await new Promise((r) => setTimeout(r, 15));
      if (bRunning) overlapped = true;
      aRunning = false;
    });
    const b = lock.withLock('b', async () => {
      bRunning = true;
      await new Promise((r) => setTimeout(r, 5));
      if (aRunning) overlapped = true;
      bRunning = false;
    });

    await Promise.all([a, b]);
    assert.equal(overlapped, true, 'different keys must run concurrently');
  });

  test(`${label}: propagates fn errors and releases the lock`, async () => {
    const lock = makeLock();
    await assert.rejects(
      lock.withLock('k', async () => {
        throw new Error('boom');
      }),
      /boom/,
    );

    let ran = false;
    await lock.withLock('k', async () => {
      ran = true;
    });
    assert.equal(ran, true);
  });
}