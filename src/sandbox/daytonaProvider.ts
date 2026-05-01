import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { Daytona } from '@daytona/sdk';

import type { CommandResult } from './command.js';
import type { SandboxProvider, SandboxStatus } from './types.js';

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
    downloadFile(remotePath: string, timeout?: number): Promise<Buffer>;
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

const DEFAULT_APP_PORT = 4646;
const DEFAULT_STATE_FILENAME = 'sandbox-state.json';

export class DaytonaSandboxProvider implements SandboxProvider {
  private sandboxId: string | null = null;
  private sandbox: DaytonaSandbox | null = null;
  private readonly clientFactory?: () => Promise<DaytonaClient>;
  private readonly env: Record<string, string | undefined>;
  private readonly stateFilePath: string | null;

  constructor(options: DaytonaSandboxProviderOptions = {}) {
    this.clientFactory = options.clientFactory;
    this.env = options.env ?? process.env;
    this.stateFilePath = this.resolveStateFilePath();
    this.sandboxId = this.loadPersistedSandboxId();
  }

  async getStatus(): Promise<SandboxStatus> {
    return {
      workspaceId: this.sandboxId,
      state: this.sandboxId ? 'running' : 'not_started',
      previewUrl: null,
      provider: 'daytona',
    };
  }

  async start(): Promise<SandboxStatus> {
    if (this.sandboxId) {
      return this.getStatus();
    }

    const apiKey = this.env.DAYTONA_API_KEY;
    if (!apiKey) {
      return {
        workspaceId: null,
        state: 'error',
        previewUrl: null,
        provider: 'daytona',
        error: 'Missing DAYTONA_API_KEY',
      };
    }

    try {
      const client = await this.getClient();
      const sandbox = await client.create({ language: 'typescript' });
      this.sandbox = sandbox;
      this.sandboxId = sandbox.id ?? null;
      this.persistSandboxState();

      if (!this.sandboxId) {
        return {
          workspaceId: null,
          state: 'error',
          previewUrl: null,
          provider: 'daytona',
          error: 'Daytona sandbox creation did not return an id',
        };
      }

      return this.getStatus();
    } catch (error) {
      return {
        workspaceId: null,
        state: 'error',
        previewUrl: null,
        provider: 'daytona',
        error: error instanceof Error ? error.message : 'Unknown Daytona error',
      };
    }
  }

  async listFiles(path = '.'): Promise<string[]> {
    const sandbox = await this.requireSandbox();
    const result = await sandbox.process.executeCommand(
      `find ${this.escapeShellArg(path)} -type f | sort`,
      undefined,
      undefined,
      30,
    );

    if (result.exitCode !== 0) {
      throw new Error(result.result || `Failed to list files for ${path}`);
    }

    return result.result
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }

  async readFile(path: string): Promise<string> {
    const sandbox = await this.requireSandbox();
    const content = await sandbox.fs.downloadFile(path, 30);
    return content.toString('utf8');
  }

  async writeFile(path: string, content: string): Promise<void> {
    const sandbox = await this.requireSandbox();
    const parent = dirname(path);
    if (parent && parent !== '.') {
      await sandbox.fs.createFolder(parent, '755');
    }
    await sandbox.fs.uploadFile(Buffer.from(content, 'utf8'), path, 30);
  }

  async runCommand(command: string): Promise<CommandResult> {
    const sandbox = await this.requireSandbox();
    const result = await sandbox.process.executeCommand(command, undefined, undefined, 60);

    return {
      exitCode: result.exitCode,
      stdout: result.artifacts?.stdout ?? result.result ?? '',
      stderr: result.exitCode === 0 ? '' : result.result ?? 'Command failed',
    };
  }

  async runApp(): Promise<SandboxStatus> {
    const sandbox = await this.requireSandbox();

    const startResult = await sandbox.process.executeCommand(
      `cd app && (nohup env PORT=${DEFAULT_APP_PORT} npm start > /tmp/app.log 2>&1 &) && echo started`,
      undefined,
      undefined,
      30,
    );

    if (startResult.exitCode !== 0) {
      return {
        workspaceId: this.sandboxId,
        state: 'error',
        previewUrl: null,
        provider: 'daytona',
        error: startResult.result || 'Failed to start app',
      };
    }

    await this.waitForHttpPort(sandbox, DEFAULT_APP_PORT, 60);
    return this.getPreview(DEFAULT_APP_PORT);
  }

  async getPreview(port = DEFAULT_APP_PORT): Promise<SandboxStatus> {
    const sandbox = await this.requireSandbox();
    const preview = sandbox.getSignedPreviewUrl
      ? await sandbox.getSignedPreviewUrl(port, 60 * 60)
      : await sandbox.getPreviewLink(port);

    return {
      workspaceId: this.sandboxId,
      state: 'running',
      previewUrl: preview.url,
      provider: 'daytona',
    };
  }

  private async requireSandbox(): Promise<DaytonaSandbox> {
    if (this.sandbox) return this.sandbox;
    if (!this.sandboxId) {
      throw new Error('Sandbox not started');
    }

    const client = await this.getClient();
    this.sandbox = await client.get(this.sandboxId);
    return this.sandbox;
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

  private resolveStateFilePath(): string | null {
    const explicitFile = this.env.SANDBOX_STATE_FILE?.trim();
    if (explicitFile) {
      return resolve(explicitFile);
    }

    const stateDir = this.env.SANDBOX_STATE_DIR?.trim();
    if (stateDir) {
      return resolve(stateDir, DEFAULT_STATE_FILENAME);
    }

    return null;
  }

  private loadPersistedSandboxId(): string | null {
    if (!this.stateFilePath || !existsSync(this.stateFilePath)) return null;

    try {
      const raw = readFileSync(this.stateFilePath, 'utf8');
      const parsed = JSON.parse(raw) as { sandboxId?: unknown };
      return typeof parsed.sandboxId === 'string' && parsed.sandboxId ? parsed.sandboxId : null;
    } catch {
      return null;
    }
  }

  private persistSandboxState(): void {
    if (!this.stateFilePath || !this.sandboxId) return;

    mkdirSync(dirname(this.stateFilePath), { recursive: true });
    writeFileSync(this.stateFilePath, JSON.stringify({ sandboxId: this.sandboxId }, null, 2));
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
