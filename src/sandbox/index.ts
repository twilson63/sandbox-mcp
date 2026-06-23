import { DaytonaSandboxProvider } from './daytonaProvider.js';
import type { SandboxProvider } from './types.js';

let provider: SandboxProvider | null = null;

export function getSandboxProvider(): SandboxProvider {
  if (provider) return provider;
  provider = new DaytonaSandboxProvider();
  return provider;
}

export type { SandboxStateStore, SandboxStateEntry } from './stateStore.js';
export type { SandboxCheckpointStore } from './checkpointStore.js';
export type { LockProvider } from './locking.js';
export { FileSandboxStateStore } from './fileStateStore.js';
export { FileSandboxCheckpointStore } from './fileCheckpointStore.js';
export { InProcessLockProvider } from './inProcessLock.js';
export { openLmdbEnv, resolveLmdbPath } from './lmdbEnv.js';
export { LmdbSandboxStateStore } from './lmdbStateStore.js';
export { LmdbSandboxCheckpointStore } from './lmdbCheckpointStore.js';
export { PgSandboxStateStore } from './pgStateStore.js';
export { PgSandboxCheckpointStore } from './pgCheckpointStore.js';
export { PgLockProvider } from './pgLock.js';