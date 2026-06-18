/**
 * Port: lifecycle locking.
 *
 * Wraps a critical section keyed by `key`. The convention is
 * `${tenantId}:${sandboxName}` so that concurrent `start`/`reset` for one
 * (tenant, sandbox) pair serialize, while different pairs run concurrently.
 *
 * The default in-process implementation serializes within one process. A
 * future Postgres advisory-lock implementation serializes across replicas,
 * which is what closes the cross-replica lifecycle race.
 */
export interface LockProvider {
  withLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
}