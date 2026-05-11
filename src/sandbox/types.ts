export type SandboxState = 'not_started' | 'starting' | 'running' | 'error';

export interface SandboxStatus {
  workspaceId: string | null;
  state: SandboxState;
  previewUrl: string | null;
  provider: string;
  error?: string;
}

import type { CapabilitySet } from '../management/types.js';

export interface SandboxTenantContext {
  tenantId: string;
  sandboxName?: string;
  capabilities?: CapabilitySet;
}

import type { CommandResult } from './command.js';

export type SandboxFileEncoding = 'utf8' | 'base64';

export interface SandboxPulledFile {
  path: string;
  content: string;
  encoding: SandboxFileEncoding;
  bytes: number;
}

export interface SandboxFilePushEntry {
  path: string;
  content: string;
  encoding?: SandboxFileEncoding;
}

export interface SandboxPushedFile {
  path: string;
  bytes: number;
}

export interface SandboxProvider {
  getStatus(context: SandboxTenantContext): Promise<SandboxStatus>;
  start(context: SandboxTenantContext): Promise<SandboxStatus>;
  reset(context: SandboxTenantContext): Promise<SandboxStatus>;
  listFiles(context: SandboxTenantContext, path?: string): Promise<string[]>;
  readFile(context: SandboxTenantContext, path: string): Promise<string>;
  writeFile(context: SandboxTenantContext, path: string, content: string): Promise<void>;
  pullFiles(context: SandboxTenantContext, paths: string[], encoding?: SandboxFileEncoding): Promise<SandboxPulledFile[]>;
  pushFiles(context: SandboxTenantContext, files: SandboxFilePushEntry[]): Promise<SandboxPushedFile[]>;
  runCommand(context: SandboxTenantContext, command: string): Promise<CommandResult>;
  runApp(context: SandboxTenantContext): Promise<SandboxStatus>;
  getPreview(context: SandboxTenantContext, port?: number): Promise<SandboxStatus>;
}
