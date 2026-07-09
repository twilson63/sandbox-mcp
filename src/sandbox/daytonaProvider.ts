import { createHash, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

import { Daytona } from '@daytona/sdk';

import type { CommandResult } from './command.js';
import { FileSandboxStateStore } from './fileStateStore.js';
import { FileSandboxCheckpointStore } from './fileCheckpointStore.js';
import { LmdbSandboxStateStore } from './lmdbStateStore.js';
import { LmdbSandboxCheckpointStore } from './lmdbCheckpointStore.js';
import { PgSandboxStateStore } from './pgStateStore.js';
import { PgSandboxCheckpointStore } from './pgCheckpointStore.js';
import { PgLockProvider } from './pgLock.js';
import { InProcessLockProvider } from './inProcessLock.js';
import { getSharedPgPool } from '../pg/poolCache.js';
import { sortCheckpointsNewestFirst, toPublicCheckpoint, type SandboxCheckpointStore } from './checkpointStore.js';
import type { LockProvider } from './locking.js';
import type { SandboxStateStore } from './stateStore.js';
import { ForbiddenError } from '../server/authorization.js';
import { parseSnapshotConfig, type SnapshotConfig } from './snapshotConfig.js';
import type { CreateCheckpointInput, ListCheckpointsInput, ResumeCheckpointInput, SandboxCheckpointEntry, SandboxFileEncoding, SandboxFilePushEntry, SandboxProvider, SandboxPushedFile, SandboxPulledFile, SandboxStartOptions, SandboxSnapshotList, SandboxStatus, SandboxTenantContext } from './types.js';

type ExecuteResponse = {
  exitCode: number;
  result: string;
  artifacts?: {
    stdout?: string;
  };
};

type DaytonaSandbox = {
  id?: string;
  fs: {
    createFolder(path: string, mode: string): Promise<void>;
    uploadFile(file: Buffer, remotePath: string, timeout?: number): Promise<void>;
    uploadFiles?(files: Array<{ source: Buffer; destination: string }>, timeout?: number): Promise<void>;
    downloadFile(remotePath: string, timeout?: number): Promise<Buffer>;
    downloadFiles?(files: Array<{ source: string }>, timeout?: number): Promise<Array<{ source: string; result?: Buffer | string | Uint8Array; error?: string }>>;
  };
  process: {
    executeCommand(
      command: string,
      cwd?: string,
      env?: Record<string, string>,
      timeout?: number,
    ): Promise<ExecuteResponse>;
  };
  getPreviewLink(port: number): Promise<{ url: string }>;
  getSignedPreviewUrl?(port: number, expiresInSeconds?: number): Promise<{ url: string; token: string }>;
  /** Delete the sandbox on the Daytona side (teardown). */
  delete(timeout?: number): Promise<void>;
  /** Archive the sandbox on the Daytona side (lighter, recoverable). */
  archive(): Promise<void>;
  /** Experimental Daytona snapshot creation hook. */
  _experimental_createSnapshot?(name: string, timeout?: number): Promise<void>;
};

type DaytonaClient = {
  create(input: Record<string, unknown>): Promise<DaytonaSandbox>;
  get(sandboxIdOrName: string): Promise<DaytonaSandbox>;
};

export type DaytonaSandboxProviderOptions = {
  clientFactory?: () => Promise<DaytonaClient>;
  env?: Record<string, string | undefined>;
  stateStore?: SandboxStateStore;
  checkpointStore?: SandboxCheckpointStore;
  lockProvider?: LockProvider;
};

const DEFAULT_APP_PORT = 4646;
const DEFAULT_SANDBOX_NAME = 'default';
const DEFAULT_READY_ATTEMPTS = 5;
const DEFAULT_READY_DELAY_MS = 1000;

/**
 * Daytona-backed `SandboxProvider`.
 *
 * Durable `(tenant, sandbox) -> sandboxId` state lives behind the
 * `SandboxStateStore` port; lifecycle mutations are serialized per
 * `(tenant, sandbox)` via the `LockProvider` port. The live `DaytonaSandbox`
 * handle cache and the ephemeral (non-persistent) sandbox-id map stay
 * per-process and rehydrate from `sandboxId` via `client.get()`.
 */
function createDefaultStateStore(env: Record<string, string | undefined>): SandboxStateStore {
  if (env.STATE_BACKEND?.trim() === 'postgres') {
    return new PgSandboxStateStore({ pool: getSharedPgPool(env) });
  }
  if (env.STATE_BACKEND?.trim() === 'lmdb') {
    return new LmdbSandboxStateStore({ env });
  }
  return new FileSandboxStateStore({ env });
}

function createDefaultCheckpointStore(env: Record<string, string | undefined>): SandboxCheckpointStore {
  if (env.STATE_BACKEND?.trim() === 'postgres') {
    return new PgSandboxCheckpointStore({ pool: getSharedPgPool(env) });
  }
  if (env.STATE_BACKEND?.trim() === 'lmdb') {
    return new LmdbSandboxCheckpointStore({ env });
  }
  return new FileSandboxCheckpointStore({ env });
}

function createDefaultLockProvider(env: Record<string, string | undefined>): LockProvider {
  // Only Postgres gives us cross-replica serialization. LMDB/file remain
  // single-node, so the in-process mutex is sufficient there.
  if (env.STATE_BACKEND?.trim() === 'postgres') {
    return new PgLockProvider({ pool: getSharedPgPool(env) });
  }
  return new InProcessLockProvider();
}

/**
 * Run a command exec, and if it throws, redact any injected env VALUE from the
 * error message before it propagates. Defense-in-depth for the central
 * never-log-secrets invariant: the Daytona SDK does not put the request body
 * (which carries the env map) into thrown error text on the normal path, but
 * a remote toolbox that echoed the request payload in an error response would
 * otherwise reach the server log and the HTTP response. Scrubbing at this
 * boundary neutralizes that regardless of upstream behavior. Env-free calls
 * are returned untouched.
 */
async function runExecWithEnvScrub<T>(
  exec: () => Promise<T>,
  commandEnv: Record<string, string> | undefined,
): Promise<T> {
  try {
    return await exec();
  } catch (error) {
    const values = commandEnv ? Object.values(commandEnv).filter((v) => v.length > 0) : [];
    if (values.length === 0) throw error;
    const original = error instanceof Error ? error.message : String(error);
    let scrubbed = original;
    for (const value of values) {
      if (scrubbed.includes(value)) scrubbed = scrubbed.split(value).join('***');
    }
    if (scrubbed === original) throw error;
    // Deliberately no `cause`: the original error's message/stack still contain
    // the raw secret, so attaching it would re-leak exactly what we just
    // scrubbed. The scrubbed message carries the diagnostic content.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(scrubbed);
  }
}

export class DaytonaSandboxProvider implements SandboxProvider {
  private readonly sandboxes = new Map<string, DaytonaSandbox>();
  /**
   * Sandbox ids for non-persistent contexts (`persistenceAllowed !== true`).
   * These NEVER reach the durable store: no restart survival, no sharing
   * across replicas. Lives only for this process.
   */
  private readonly ephemeralSandboxIds = new Map<string, string>();
  private readonly clientFactory?: () => Promise<DaytonaClient>;
  private readonly env: Record<string, string | undefined>;
  private readonly stateStore: SandboxStateStore;
  private readonly checkpointStore: SandboxCheckpointStore;
  private readonly lockProvider: LockProvider;
  private readonly snapshotConfig: SnapshotConfig;

  constructor(options: DaytonaSandboxProviderOptions = {}) {
    this.clientFactory = options.clientFactory;
    this.env = options.env ?? process.env;
    this.stateStore = options.stateStore ?? createDefaultStateStore(this.env);
    this.checkpointStore = options.checkpointStore ?? createDefaultCheckpointStore(this.env);
    this.lockProvider = options.lockProvider ?? createDefaultLockProvider(this.env);
    this.snapshotConfig = parseSnapshotConfig(this.env);
  }

  async getStatus(context: SandboxTenantContext): Promise<SandboxStatus> {
    const sandboxId = await this.getSandboxId(context);
    return {
      workspaceId: sandboxId,
      state: sandboxId ? 'running' : 'not_started',
      previewUrl: null,
      provider: 'daytona',
    };
  }

  async start(context: SandboxTenantContext, options: SandboxStartOptions = {}): Promise<SandboxStatus> {
    return await this.lockProvider.withLock(this.contextKey(context), () => this.startLocked(context, options));
  }

  async listSnapshots(_context: SandboxTenantContext): Promise<SandboxSnapshotList> {
    return {
      snapshots: this.snapshotConfig.allowedSnapshots.map((name) => ({ name })),
      ...(this.snapshotConfig.defaultSnapshot ? { defaultSnapshot: this.snapshotConfig.defaultSnapshot } : {}),
    };
  }

  async createCheckpoint(context: SandboxTenantContext, input: CreateCheckpointInput): Promise<{ checkpoint: ReturnType<typeof toPublicCheckpoint> }> {
    return await this.lockProvider.withLock(this.contextKey(context), async () => {
      const sandboxName = this.sandboxName({ ...context, sandboxName: input.sandbox ?? context.sandboxName });
      const sourceContext = { ...context, sandboxName };
      const sourceSandboxId = await this.getSandboxId(sourceContext);
      if (!sourceSandboxId) throw new ForbiddenError(`Forbidden: sandbox ${sandboxName} is not started`);

      await this.enforceCheckpointCreationLimits(context);
      const logicalName = this.validateCheckpointName(input.name);
      const timeoutSeconds = this.resolveCheckpointTimeout(input.timeoutSeconds);
      const now = new Date().toISOString();
      const entry: SandboxCheckpointEntry = {
        tenantId: context.tenantId,
        id: randomUUID(),
        name: logicalName,
        ...(input.description?.trim() ? { description: input.description.trim().slice(0, 500) } : {}),
        sourceSandboxName: sandboxName,
        sourceSandboxId,
        daytonaSnapshotName: this.generateDaytonaCheckpointName(context.tenantId, logicalName),
        state: 'creating',
        createdAt: now,
        updatedAt: now,
      };

      await this.checkpointStore.create(entry);
      try {
        const sandbox = await this.requireSandbox(sourceContext);
        if (!sandbox._experimental_createSnapshot) {
          throw new Error('Daytona SDK does not support checkpoint creation');
        }
        await sandbox._experimental_createSnapshot(entry.daytonaSnapshotName, timeoutSeconds);
        const readyAt = new Date().toISOString();
        await this.checkpointStore.update(context.tenantId, entry.id, { state: 'ready', updatedAt: readyAt, error: undefined });
        return { checkpoint: toPublicCheckpoint({ ...entry, state: 'ready', updatedAt: readyAt }) };
      } catch (error) {
        const message = this.safeErrorMessage(error);
        const updatedAt = new Date().toISOString();
        await this.checkpointStore.update(context.tenantId, entry.id, { state: 'error', error: message, updatedAt });
        return { checkpoint: toPublicCheckpoint({ ...entry, state: 'error', error: message, updatedAt }) };
      }
    });
  }

  async listCheckpoints(context: SandboxTenantContext, input: ListCheckpointsInput = {}): Promise<{ checkpoints: ReturnType<typeof toPublicCheckpoint>[] }> {
    const sandboxName = input.sandbox?.trim();
    const entries = await this.checkpointStore.list(context.tenantId, sandboxName ? { sandboxName } : undefined);
    return { checkpoints: sortCheckpointsNewestFirst(entries).filter((entry) => entry.state !== 'deleted').map(toPublicCheckpoint) };
  }

  async resumeCheckpoint(context: SandboxTenantContext, input: ResumeCheckpointInput): Promise<SandboxStatus> {
    const targetSandboxName = this.validateTargetSandboxName(input.sandbox);
    const targetContext = { ...context, sandboxName: targetSandboxName };
    return await this.lockProvider.withLock(this.contextKey(targetContext), async () => {
      const checkpoint = await this.checkpointStore.get(context.tenantId, input.checkpointId);
      if (!checkpoint || checkpoint.state === 'deleted') throw new ForbiddenError('Forbidden: checkpoint not found');
      if (checkpoint.state !== 'ready') throw new ForbiddenError(`Forbidden: checkpoint ${input.checkpointId} is not ready`);
      if (await this.getSandboxId(targetContext)) throw new ForbiddenError(`Forbidden: sandbox ${targetSandboxName} already exists`);
      if (!this.env.DAYTONA_API_KEY) {
        return { workspaceId: null, state: 'error', previewUrl: null, provider: 'daytona', error: 'Missing DAYTONA_API_KEY' };
      }

      try {
        await this.enforceSandboxCreationLimits(targetContext);
        const client = await this.getClient();
        const sandbox = await client.create({ snapshot: checkpoint.daytonaSnapshotName });
        const createdSandboxId = sandbox.id ?? null;
        if (!createdSandboxId) {
          return { workspaceId: null, state: 'error', previewUrl: null, provider: 'daytona', error: 'Daytona sandbox creation did not return an id' };
        }
        this.sandboxes.set(this.contextKey(targetContext), sandbox);
        try {
          await this.waitUntilUsable(sandbox);
        } catch (readinessError) {
          this.sandboxes.delete(this.contextKey(targetContext));
          this.ephemeralSandboxIds.delete(this.contextKey(targetContext));
          await this.stateStore.clear(context.tenantId, targetSandboxName);
          return {
            workspaceId: null,
            state: 'error',
            previewUrl: null,
            provider: 'daytona',
            error: `Sandbox created but did not become usable: ${readinessError instanceof Error ? readinessError.message : String(readinessError)}`,
          };
        }
        if (this.isPersistenceAllowed(targetContext)) {
          await this.stateStore.setSandboxId(context.tenantId, targetSandboxName, createdSandboxId);
          this.ephemeralSandboxIds.delete(this.contextKey(targetContext));
        } else {
          this.ephemeralSandboxIds.set(this.contextKey(targetContext), createdSandboxId);
        }
        return await this.getStatus(targetContext);
      } catch (error) {
        if (error instanceof ForbiddenError) throw error;
        return { workspaceId: null, state: 'error', previewUrl: null, provider: 'daytona', error: error instanceof Error ? error.message : 'Unknown Daytona error' };
      }
    });
  }

  async reset(context: SandboxTenantContext): Promise<SandboxStatus> {
    return await this.lockProvider.withLock(this.contextKey(context), async () => {
      await this.clearSandboxState(context);
      return await this.getStatus(context);
    });
  }

  async destroy(context: SandboxTenantContext): Promise<SandboxStatus> {
    return await this.lockProvider.withLock(this.contextKey(context), () => this.teardownLocked(context, 'delete'));
  }

  async archive(context: SandboxTenantContext): Promise<SandboxStatus> {
    return await this.lockProvider.withLock(this.contextKey(context), () => this.teardownLocked(context, 'archive'));
  }

  async listFiles(context: SandboxTenantContext, path = '.'): Promise<string[]> {
    return await this.withSandboxRecovery(context, async () => {
      const sandbox = await this.requireSandbox(context);
      const result = await sandbox.process.executeCommand(
        `find ${this.escapeShellArg(path)} -type f | sort`,
        undefined,
        undefined,
        30,
      );

      if (result.exitCode !== 0) {
        throw new Error(result.result || `Failed to list files for ${path}`);
      }

      return result.result.split('\n').map((line) => line.trim()).filter(Boolean);
    });
  }

  async readFile(context: SandboxTenantContext, path: string): Promise<string> {
    return await this.withSandboxRecovery(context, async () => {
      const sandbox = await this.requireSandbox(context);
      const content = await sandbox.fs.downloadFile(path, 30);
      return content.toString('utf8');
    });
  }

  async writeFile(context: SandboxTenantContext, path: string, content: string): Promise<void> {
    await this.withSandboxRecovery(context, async () => {
      const sandbox = await this.requireSandbox(context);
      const parent = dirname(path);
      if (parent && parent !== '.') {
        await sandbox.fs.createFolder(parent, '755');
      }
      await sandbox.fs.uploadFile(Buffer.from(content, 'utf8'), path, 30);
    });
  }

  async pullFiles(context: SandboxTenantContext, paths: string[], encoding: SandboxFileEncoding = 'base64'): Promise<SandboxPulledFile[]> {
    return await this.withSandboxRecovery(context, async () => {
      const sandbox = await this.requireSandbox(context);
      const uniquePaths = [...new Set(paths)];

      if (sandbox.fs.downloadFiles) {
        const results = await sandbox.fs.downloadFiles(uniquePaths.map((source) => ({ source })), 30);
        return results.map((result) => {
          if (result.error || result.result == null) throw new Error(result.error || `Failed to download ${result.source}`);
          return this.formatPulledFile(result.source, Buffer.isBuffer(result.result) ? result.result : Buffer.from(result.result), encoding);
        });
      }

      return await Promise.all(uniquePaths.map(async (path) => this.formatPulledFile(path, await sandbox.fs.downloadFile(path, 30), encoding)));
    });
  }

  async pushFiles(context: SandboxTenantContext, files: SandboxFilePushEntry[]): Promise<SandboxPushedFile[]> {
    return await this.withSandboxRecovery(context, async () => {
      const sandbox = await this.requireSandbox(context);
      const payloads = files.map((file) => ({ path: file.path, buffer: this.decodePushedFile(file) }));
      const parents = [...new Set(payloads.map((file) => dirname(file.path)).filter((parent) => parent && parent !== '.'))];

      for (const parent of parents) {
        await sandbox.fs.createFolder(parent, '755');
      }

      if (sandbox.fs.uploadFiles) {
        await sandbox.fs.uploadFiles(payloads.map((file) => ({ source: file.buffer, destination: file.path })), 30);
      } else {
        for (const file of payloads) {
          await sandbox.fs.uploadFile(file.buffer, file.path, 30);
        }
      }

      return payloads.map((file) => ({ path: file.path, bytes: file.buffer.byteLength }));
    });
  }

  async runCommand(context: SandboxTenantContext, command: string): Promise<CommandResult> {
    return await this.withSandboxRecovery(context, async () => {
      const sandbox = await this.requireSandbox(context);
      // 3rd arg = per-request env from X-Sandbox-Env-* headers (secrets). Only
      // the user command receives it; internal probes stay env-free. Any error
      // thrown here is scrubbed of env values before it can be logged/returned.
      const result = await runExecWithEnvScrub(
        () => sandbox.process.executeCommand(command, undefined, context.commandEnv, 60),
        context.commandEnv,
      );
      return {
        exitCode: result.exitCode,
        stdout: result.artifacts?.stdout ?? result.result ?? '',
        stderr: result.exitCode === 0 ? '' : result.result ?? 'Command failed',
      };
    });
  }

  async runApp(context: SandboxTenantContext): Promise<SandboxStatus> {
    return await this.withSandboxRecovery(context, async () => {
      const sandbox = await this.requireSandbox(context);
      // Per-request env from X-Sandbox-Env-* headers (secrets). Inherited by
      // the backgrounded app process, so it outlives the request — intended,
      // since the app needs the token. Only run-command/run-app receive env.
      const startResult = await runExecWithEnvScrub(
        () => sandbox.process.executeCommand(
          `cd app && (nohup env PORT=${DEFAULT_APP_PORT} npm start > /tmp/app.log 2>&1 &) && echo started`,
          undefined,
          context.commandEnv,
          30,
        ),
        context.commandEnv,
      );

      if (startResult.exitCode !== 0) {
        return {
          workspaceId: await this.getSandboxId(context),
          state: 'error',
          previewUrl: null,
          provider: 'daytona',
          error: startResult.result || 'Failed to start app',
        };
      }

      await this.waitForHttpPort(sandbox, DEFAULT_APP_PORT, 60);
      return await this.getPreview(context, DEFAULT_APP_PORT);
    });
  }

  async getPreview(context: SandboxTenantContext, port = DEFAULT_APP_PORT): Promise<SandboxStatus> {
    return await this.withSandboxRecovery(context, async () => {
      const sandbox = await this.requireSandbox(context);
      const preview = sandbox.getSignedPreviewUrl
        ? await sandbox.getSignedPreviewUrl(port, 60 * 60)
        : await sandbox.getPreviewLink(port);

      return {
        workspaceId: await this.getSandboxId(context),
        state: 'running',
        previewUrl: preview.url,
        provider: 'daytona',
      };
    });
  }

  private async startLocked(context: SandboxTenantContext, options: SandboxStartOptions): Promise<SandboxStatus> {
    const key = this.contextKey(context);
    const requestedSnapshot = options.snapshot?.trim();
    const sandboxId = await this.getSandboxId(context);
    if (sandboxId) {
      if (requestedSnapshot) {
        throw new ForbiddenError('Forbidden: snapshot can only be selected when creating a new sandbox; use a new sandbox name or destroy/archive the existing sandbox first');
      }
      try {
        await this.ensureSandboxUsable(context);
        return await this.getStatus(context);
      } catch (error) {
        if (!this.isRecoverableSandboxError(error)) {
          return {
            workspaceId: sandboxId,
            state: 'error',
            previewUrl: null,
            provider: 'daytona',
            error: error instanceof Error ? error.message : 'Unknown Daytona error',
          };
        }

        await this.clearSandboxState(context);
      }
    }

    if (!this.env.DAYTONA_API_KEY) {
      return {
        workspaceId: null,
        state: 'error',
        previewUrl: null,
        provider: 'daytona',
        error: 'Missing DAYTONA_API_KEY',
      };
    }

    try {
      await this.enforceSandboxCreationLimits(context);
      const selectedSnapshot = this.resolveSnapshotForCreate(requestedSnapshot);
      const client = await this.getClient();
      const sandbox = await client.create(selectedSnapshot ? { snapshot: selectedSnapshot } : { language: 'typescript' });
      const createdSandboxId = sandbox.id ?? null;
      if (!createdSandboxId) {
        return {
          workspaceId: null,
          state: 'error',
          previewUrl: null,
          provider: 'daytona',
          error: 'Daytona sandbox creation did not return an id',
        };
      }

      this.sandboxes.set(key, sandbox);

      try {
        await this.waitUntilUsable(sandbox);
      } catch (readinessError) {
        this.sandboxes.delete(key);
        this.ephemeralSandboxIds.delete(key);
        await this.stateStore.clear(context.tenantId, this.sandboxName(context));
        return {
          workspaceId: null,
          state: 'error',
          previewUrl: null,
          provider: 'daytona',
          error: `Sandbox created but did not become usable: ${readinessError instanceof Error ? readinessError.message : String(readinessError)}`,
        };
      }

      const persistent = this.isPersistenceAllowed(context);
      if (persistent) {
        await this.stateStore.setSandboxId(context.tenantId, this.sandboxName(context), createdSandboxId);
        this.ephemeralSandboxIds.delete(key);
      } else {
        this.ephemeralSandboxIds.set(key, createdSandboxId);
      }
      return await this.getStatus(context);
    } catch (error) {
      if (error instanceof ForbiddenError) throw error;
      return {
        workspaceId: null,
        state: 'error',
        previewUrl: null,
        provider: 'daytona',
        error: error instanceof Error ? error.message : 'Unknown Daytona error',
      };
    }
  }

  private resolveSnapshotForCreate(requestedSnapshot: string | undefined): string | undefined {
    if (requestedSnapshot) {
      if (!this.snapshotConfig.allowedSnapshots.includes(requestedSnapshot)) {
        throw new ForbiddenError(`Forbidden: snapshot ${requestedSnapshot} is not allowed`);
      }
      return requestedSnapshot;
    }

    return this.snapshotConfig.defaultSnapshot;
  }

  private async requireSandbox(context: SandboxTenantContext): Promise<DaytonaSandbox> {
    const key = this.contextKey(context);
    const cached = this.sandboxes.get(key);
    if (cached) return cached;

    const sandboxId = await this.getSandboxId(context);
    if (!sandboxId) throw new Error('Sandbox not started');

    const client = await this.getClient();
    const sandbox = await client.get(sandboxId);
    this.sandboxes.set(key, sandbox);
    return sandbox;
  }

  private async getClient(): Promise<DaytonaClient> {
    return this.clientFactory ? await this.clientFactory() : await this.createClient();
  }

  private async createClient(): Promise<DaytonaClient> {
    const daytona = new Daytona({
      apiKey: this.env.DAYTONA_API_KEY,
      apiUrl: this.env.DAYTONA_API_URL,
      target: this.env.DAYTONA_TARGET,
    });
    return daytona as unknown as DaytonaClient;
  }

  private async ensureSandboxUsable(context: SandboxTenantContext): Promise<void> {
    const sandbox = await this.requireSandbox(context);
    const result = await sandbox.process.executeCommand('pwd', undefined, undefined, 10);
    if (result.exitCode !== 0) throw new Error(result.result || 'Sandbox is not usable');
  }

  private async waitUntilUsable(sandbox: DaytonaSandbox): Promise<void> {
    const attempts = Math.max(1, this.parseEnvInt('DAYTONA_READY_ATTEMPTS', DEFAULT_READY_ATTEMPTS));
    const delayMs = Math.max(0, this.parseEnvInt('DAYTONA_READY_DELAY_MS', DEFAULT_READY_DELAY_MS));
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const result = await sandbox.process.executeCommand('pwd', undefined, undefined, 10);
        if (result.exitCode === 0) return;
        lastError = new Error(result.result || 'Sandbox readiness probe failed');
      } catch (error) {
        lastError = error;
      }
      if (attempt < attempts && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    throw lastError instanceof Error ? lastError : new Error('Sandbox readiness probe failed');
  }

  private parseEnvInt(key: string, fallback: number): number {
    const raw = this.env[key];
    if (raw === undefined || raw === '') return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  private async withSandboxRecovery<T>(context: SandboxTenantContext, operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const currentId = await this.getSandboxId(context);
      if (!currentId || !this.isRecoverableSandboxError(error)) {
        throw error;
      }
      await this.clearSandboxState(context);
      const restarted = await this.start(context);
      if (restarted.state === 'error') {
        throw new Error(restarted.error || 'Failed to recover sandbox', { cause: error });
      }
      return await operation();
    }
  }

  private isRecoverableSandboxError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    const normalized = message.toLowerCase();
    return ['unauthorized', 'authentication failed', 'bearer token is invalid', 'not found', 'archived', 'does not exist', 'invalid workspace', 'sandbox not found']
      .some((fragment) => normalized.includes(fragment));
  }

  private async getSandboxId(context: SandboxTenantContext): Promise<string | null> {
    const key = this.contextKey(context);
    return this.ephemeralSandboxIds.get(key) ?? (await this.stateStore.getSandboxId(context.tenantId, this.sandboxName(context)));
  }

  private async clearSandboxState(context: SandboxTenantContext): Promise<void> {
    const key = this.contextKey(context);
    this.sandboxes.delete(key);
    this.ephemeralSandboxIds.delete(key);
    await this.stateStore.clear(context.tenantId, this.sandboxName(context));
  }

  /**
   * Shared teardown for destroy (delete) and archive. Deletes/archives the
   * remote Daytona workspace and clears local state. Idempotent: a missing
   * mapping returns not_started; an already-gone workspace (not found /
   * archived) is treated as success. Transient failures do NOT clear the
   * mapping, so a retry can still reach the workspace.
   */
  private async teardownLocked(context: SandboxTenantContext, mode: 'delete' | 'archive'): Promise<SandboxStatus> {
    const sandboxId = await this.getSandboxId(context);
    if (!sandboxId) {
      return await this.getStatus(context);
    }

    try {
      const client = await this.getClient();
      const sandbox = await client.get(sandboxId);
      if (mode === 'archive') {
        await sandbox.archive();
      } else {
        await sandbox.delete();
      }
    } catch (error) {
      // Already gone (not found / archived) -> treat as success and clear mapping.
      if (!this.isRecoverableSandboxError(error)) {
        return {
          workspaceId: sandboxId,
          state: 'error',
          previewUrl: null,
          provider: 'daytona',
          error: error instanceof Error ? error.message : 'Daytona teardown failed',
        };
      }
    }

    await this.clearSandboxState(context);
    return await this.getStatus(context);
  }

  private contextKey(context: SandboxTenantContext): string {
    return `${context.tenantId}:${this.sandboxName(context)}`;
  }

  private async enforceSandboxCreationLimits(context: SandboxTenantContext): Promise<void> {
    const maxSandboxes = context.capabilities?.maxSandboxes;
    if (!maxSandboxes) return;
    const currentCount = await this.countTenantSandboxes(context.tenantId);
    if (currentCount >= maxSandboxes) {
      throw new ForbiddenError(`Forbidden: sandbox quota exceeded for tenant ${context.tenantId} (maxSandboxes=${maxSandboxes})`);
    }
  }

  private async countTenantSandboxes(tenantId: string): Promise<number> {
    let count = 0;
    const prefix = `${tenantId}:`;
    for (const key of this.ephemeralSandboxIds.keys()) {
      if (key.startsWith(prefix)) count += 1;
    }
    count += await this.stateStore.countTenantSandboxes(tenantId);
    return count;
  }

  private isPersistenceAllowed(context: SandboxTenantContext): boolean {
    return context.capabilities?.persistenceAllowed !== false;
  }

  private async enforceCheckpointCreationLimits(context: SandboxTenantContext): Promise<void> {
    const maxCheckpoints = context.capabilities?.maxCheckpoints ?? this.parseOptionalEnvInt('SANDBOX_MAX_CHECKPOINTS_PER_TENANT');
    if (!maxCheckpoints) return;
    const currentCount = await this.checkpointStore.countTenantCheckpoints(context.tenantId);
    if (currentCount >= maxCheckpoints) {
      throw new ForbiddenError(`Forbidden: checkpoint quota exceeded for tenant ${context.tenantId} (maxCheckpoints=${maxCheckpoints})`);
    }
  }

  private validateCheckpointName(name: string | undefined): string {
    const value = name?.trim();
    if (!value) throw new ForbiddenError('Forbidden: checkpoint name is required');
    if (value.length > 80) throw new ForbiddenError('Forbidden: checkpoint name must be at most 80 characters');
    return value;
  }

  private validateTargetSandboxName(name: string | undefined): string {
    const value = name?.trim();
    if (!value) throw new ForbiddenError('Forbidden: target sandbox name is required');
    if (value.length > 120) throw new ForbiddenError('Forbidden: target sandbox name must be at most 120 characters');
    return value;
  }

  private resolveCheckpointTimeout(timeoutSeconds: number | undefined): number {
    const fallback = this.parseEnvInt('SANDBOX_CHECKPOINT_TIMEOUT_SECONDS', 300);
    if (timeoutSeconds === undefined) return Math.max(1, fallback);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 3600) {
      throw new ForbiddenError('Forbidden: timeoutSeconds must be a positive integer no greater than 3600');
    }
    return timeoutSeconds;
  }

  private parseOptionalEnvInt(key: string): number | undefined {
    const raw = this.env[key];
    if (raw === undefined || raw === '') return undefined;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }

  private generateDaytonaCheckpointName(tenantId: string, logicalName: string): string {
    const tenantHash = createHash('sha256').update(tenantId).digest('hex').slice(0, 12);
    const safeName = logicalName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'checkpoint';
    return `smcp-ckpt-${tenantHash}-${safeName}-${randomUUID()}`;
  }

  private safeErrorMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message.replace(/daytona[A-Za-z0-9_-]{12,}/gi, '[redacted]').slice(0, 500) || 'Checkpoint operation failed';
  }

  private formatPulledFile(path: string, buffer: Buffer, encoding: SandboxFileEncoding): SandboxPulledFile {
    return {
      path,
      content: encoding === 'base64' ? buffer.toString('base64') : buffer.toString('utf8'),
      encoding,
      bytes: buffer.byteLength,
    };
  }

  private decodePushedFile(file: SandboxFilePushEntry): Buffer {
    return Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8');
  }

  private sandboxName(context: SandboxTenantContext): string {
    return context.sandboxName?.trim() || DEFAULT_SANDBOX_NAME;
  }

  private async waitForHttpPort(sandbox: DaytonaSandbox, port: number, timeoutSeconds: number): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < timeoutSeconds * 1000) {
      const result = await sandbox.process.executeCommand(
        `node -e "const net=require('net');const s=net.connect(${port},'127.0.0.1',()=>{console.log('ok');s.end();process.exit(0)});s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),1000);"`,
        undefined,
        undefined,
        5,
      );
      if (result.exitCode === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(`App did not start listening on port ${port}`);
  }

  private escapeShellArg(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
  }
}