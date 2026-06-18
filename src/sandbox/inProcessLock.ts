import type { LockProvider } from './locking.js';

/**
 * Default `LockProvider`: a per-process serializing mutex keyed by `key`.
 *
 * Each key owns a promise chain; concurrent `withLock` calls for the same key
 * run strictly one-after-the-other, while different keys run concurrently.
 *
 * Single-process only. A Postgres advisory-lock adapter replaces this to
 * serialize lifecycle ops across replicas (closes the cross-replica race).
 */
export class InProcessLockProvider implements LockProvider {
  private readonly chains = new Map<string, Promise<unknown>>();

  async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.then(() => fn(), () => fn());
    this.chains.set(key, next as Promise<unknown>);

    try {
      return await (next as Promise<T>);
    } finally {
      // Drop the chain reference if this was the tail, to avoid unbounded
      // growth. A new call for the same key will simply start a fresh chain.
      if (this.chains.get(key) === next as Promise<unknown>) {
        this.chains.delete(key);
      }
    }
  }
}