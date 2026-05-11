import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { Daytona } from '@daytona/sdk';

import type { CommandResult } from './command.js';
import { ForbiddenError } from '../server/authorization.js';
import type { SandboxFileEncoding, SandboxFilePushEntry, SandboxProvider, SandboxPushedFile, SandboxPulledFile, SandboxStatus, SandboxTenantContext } from './types.js';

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
};

type DaytonaClient = {
  create(input: Record<string, unknown>): Promise<DaytonaSandbox>;
  get(sandboxIdOrName: string): Promise<DaytonaSandbox>;
};

type DaytonaSandboxProviderOptions = {
  clientFactory?: () => Promise<DaytonaClient>;
  env?: Record<string, string | undefined>;
};

type PersistedStateV2 = {
  version: 2;
  tenants: Record<string, { sandboxes: Record<string, { sandboxId: string }> }>;
};

type PersistedStateV1 = {
  version: 1;
  tenants: Record<string, { sandboxId: string }>;
};

type PersistedState = PersistedStateV2;

const DEFAULT_APP_PORT = 4646;
const DEFAULT_STATE_FILENAME = 'sandbox-state.json';
const DEFAULT_SANDBOX_NAME = 'default';
const LEGACY_DEFAULT_TENANT = 'default';
const DEFAULT_READY_ATTEMPTS = 5;
const DEFAULT_READY_DELAY_MS = 1000;

export class DaytonaSandboxProvider implements SandboxProvider {
  private readonly sandboxIds = new Map<string, string>();
  private readonly sandboxes = new Map<string, DaytonaSandbox>();
  private readonly nonPersistentSandboxKeys = new Set<string>();
  private readonly clientFactory?: () => Promise<DaytonaClient>;
  private readonly env: Record<string, string | undefined>;
  private readonly stateFilePath: string | null;

  constructor(options: DaytonaSandboxProviderOptions = {}) {
    this.clientFactory = options.clientFactory;
    this.env = options.env ?? process.env;
    this.stateFilePath = this.resolveStateFilePath();
    this.loadPersistedStateIntoMemory();
  }

  async getStatus(context: SandboxTenantContext): Promise<SandboxStatus> {
    const sandboxId = this.sandboxIds.get(this.contextKey(context)) ?? null;
    return {
      workspaceId: sandboxId,
      state: sandboxId ? 'running' : 'not_started',
      previewUrl: null,
      provider: 'daytona',
    };
  }

  async start(context: SandboxTenantContext): Promise<SandboxStatus> {
    const key = this.contextKey(context);
    const sandboxId = this.sandboxIds.get(key);
    if (sandboxId) {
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

        this.clearSandboxState(context);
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
      this.enforceSandboxCreationLimits(context);
      const client = await this.getClient();
      const sandbox = await client.create({ language: 'typescript' });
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
      this.sandboxIds.set(key, createdSandboxId);

      try {
        await this.waitUntilUsable(sandbox);
      } catch (readinessError) {
        this.clearSandboxState(context);
        return {
          workspaceId: null,
          state: 'error',
          previewUrl: null,
          provider: 'daytona',
          error: `Sandbox created but did not become usable: ${readinessError instanceof Error ? readinessError.message : String(readinessError)}`,
        };
      }

      if (this.isPersistenceAllowed(context)) this.nonPersistentSandboxKeys.delete(key);
      else this.nonPersistentSandboxKeys.add(key);
      this.persistSandboxState();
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

  async reset(context: SandboxTenantContext): Promise<SandboxStatus> {
    this.clearSandboxState(context);
    return await this.getStatus(context);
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
      const result = await sandbox.process.executeCommand(command, undefined, undefined, 60);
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
      const startResult = await sandbox.process.executeCommand(
        `cd app && (nohup env PORT=${DEFAULT_APP_PORT} npm start > /tmp/app.log 2>&1 &) && echo started`,
        undefined,
        undefined,
        30,
      );

      if (startResult.exitCode !== 0) {
        return {
          workspaceId: this.sandboxIds.get(this.contextKey(context)) ?? null,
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
        workspaceId: this.sandboxIds.get(this.contextKey(context)) ?? null,
        state: 'running',
        previewUrl: preview.url,
        provider: 'daytona',
      };
    });
  }

  private async requireSandbox(context: SandboxTenantContext): Promise<DaytonaSandbox> {
    const key = this.contextKey(context);
    const cached = this.sandboxes.get(key);
    if (cached) return cached;

    const sandboxId = this.sandboxIds.get(key);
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
      if (!this.sandboxIds.get(this.contextKey(context)) || !this.isRecoverableSandboxError(error)) {
        throw error;
      }
      this.clearSandboxState(context);
      const restarted = await this.start(context);
      if (restarted.state === 'error') throw new Error(restarted.error || 'Failed to recover sandbox');
      return await operation();
    }
  }

  private isRecoverableSandboxError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    const normalized = message.toLowerCase();
    return ['unauthorized', 'authentication failed', 'bearer token is invalid', 'not found', 'archived', 'does not exist', 'invalid workspace', 'sandbox not found']
      .some((fragment) => normalized.includes(fragment));
  }

  private clearSandboxState(context: SandboxTenantContext): void {
    const key = this.contextKey(context);
    this.sandboxes.delete(key);
    this.sandboxIds.delete(key);
    this.nonPersistentSandboxKeys.delete(key);
    this.persistSandboxState();
  }

  private contextKey(context: SandboxTenantContext): string {
    return `${context.tenantId}:${this.sandboxName(context)}`;
  }

  private enforceSandboxCreationLimits(context: SandboxTenantContext): void {
    const maxSandboxes = context.capabilities?.maxSandboxes;
    if (!maxSandboxes) return;
    const currentCount = this.countTenantSandboxes(context.tenantId);
    if (currentCount >= maxSandboxes) {
      throw new ForbiddenError(`Forbidden: sandbox quota exceeded for tenant ${context.tenantId} (maxSandboxes=${maxSandboxes})`);
    }
  }

  private countTenantSandboxes(tenantId: string): number {
    let count = 0;
    for (const key of this.sandboxIds.keys()) {
      if (key.startsWith(`${tenantId}:`)) count += 1;
    }
    return count;
  }

  private isPersistenceAllowed(context: SandboxTenantContext): boolean {
    return context.capabilities?.persistenceAllowed !== false;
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

  private resolveStateFilePath(): string | null {
    const explicitFile = this.env.SANDBOX_STATE_FILE?.trim();
    if (explicitFile) return resolve(explicitFile);
    const stateDir = this.env.SANDBOX_STATE_DIR?.trim();
    return stateDir ? resolve(stateDir, DEFAULT_STATE_FILENAME) : null;
  }

  private loadPersistedStateIntoMemory(): void {
    const state = this.readPersistedState();
    if (!state) return;

    for (const [tenantId, tenantState] of Object.entries(state.tenants)) {
      for (const [sandboxName, entry] of Object.entries(tenantState.sandboxes)) {
        this.sandboxIds.set(`${tenantId}:${sandboxName}`, entry.sandboxId);
      }
    }

    this.writePersistedState(state);
  }

  private readPersistedState(): PersistedState | null {
    if (!this.stateFilePath || !existsSync(this.stateFilePath)) return null;

    try {
      const raw = readFileSync(this.stateFilePath, 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown; tenants?: unknown; sandboxId?: unknown };

      if (typeof parsed.sandboxId === 'string' && parsed.sandboxId) {
        return {
          version: 2,
          tenants: {
            [LEGACY_DEFAULT_TENANT]: {
              sandboxes: {
                [DEFAULT_SANDBOX_NAME]: { sandboxId: parsed.sandboxId },
              },
            },
          },
        };
      }

      if (parsed.version === 1 && parsed.tenants && typeof parsed.tenants === 'object') {
        const legacyTenants = parsed.tenants as PersistedStateV1['tenants'];
        return {
          version: 2,
          tenants: Object.fromEntries(
            Object.entries(legacyTenants)
              .filter(([, value]) => typeof value?.sandboxId === 'string' && !!value.sandboxId)
              .map(([tenantId, value]) => [tenantId, { sandboxes: { [DEFAULT_SANDBOX_NAME]: { sandboxId: value.sandboxId } } }]),
          ),
        };
      }

      if (parsed.version === 2 && parsed.tenants && typeof parsed.tenants === 'object') {
        const tenants = Object.fromEntries(
          Object.entries(parsed.tenants as Record<string, unknown>).map(([tenantId, tenantValue]) => {
            const sandboxes = Object.fromEntries(
              Object.entries(((tenantValue as { sandboxes?: unknown })?.sandboxes as Record<string, unknown>) ?? {})
                .map(([sandboxName, sandboxValue]) => {
                  const sandboxId = typeof (sandboxValue as { sandboxId?: unknown })?.sandboxId === 'string'
                    ? (sandboxValue as { sandboxId: string }).sandboxId
                    : null;
                  return sandboxId ? [sandboxName, { sandboxId }] : [sandboxName, null];
                })
                .filter((entry): entry is [string, { sandboxId: string }] => entry[1] !== null),
            );
            return [tenantId, { sandboxes }];
          }),
        );
        return { version: 2, tenants };
      }

      return null;
    } catch {
      return null;
    }
  }

  private persistSandboxState(): void {
    if (!this.stateFilePath) return;

    const tenants: PersistedState['tenants'] = {};
    for (const [key, sandboxId] of this.sandboxIds.entries()) {
      if (this.nonPersistentSandboxKeys.has(key)) continue;
      const [tenantId, sandboxName] = key.split(':', 2);
      tenants[tenantId] ??= { sandboxes: {} };
      tenants[tenantId].sandboxes[sandboxName] = { sandboxId };
    }

    if (Object.keys(tenants).length === 0) {
      if (existsSync(this.stateFilePath)) rmSync(this.stateFilePath, { force: true });
      return;
    }

    this.writePersistedState({ version: 2, tenants });
  }

  private writePersistedState(state: PersistedState): void {
    if (!this.stateFilePath) return;
    mkdirSync(dirname(this.stateFilePath), { recursive: true });
    writeFileSync(this.stateFilePath, JSON.stringify(state, null, 2));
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
