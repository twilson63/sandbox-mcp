export type SandboxState = 'not_started' | 'starting' | 'running' | 'error';

export interface SandboxStatus {
  workspaceId: string | null;
  state: SandboxState;
  previewUrl: string | null;
  provider: string;
  error?: string;
}

export interface SandboxStartOptions {
  snapshot?: string;
}

export interface SandboxSnapshotList {
  snapshots: Array<{ name: string }>;
  defaultSnapshot?: string;
}

export type SandboxCheckpointState = 'creating' | 'ready' | 'error' | 'deleted';

export type SandboxCheckpoint = {
  id: string;
  name: string;
  description?: string;
  sourceSandboxName: string;
  sourceSandboxId: string;
  state: SandboxCheckpointState;
  error?: string;
  createdAt: string;
  updatedAt: string;
};

export type SandboxCheckpointEntry = SandboxCheckpoint & {
  tenantId: string;
  daytonaSnapshotName: string;
};

export interface CreateCheckpointInput {
  sandbox?: string;
  name?: string;
  description?: string;
  timeoutSeconds?: number;
}

export interface ListCheckpointsInput {
  sandbox?: string;
}

export interface ResumeCheckpointInput {
  checkpointId: string;
  sandbox: string;
}

import type { CapabilitySet } from '../management/types.js';

export interface SandboxTenantContext {
  tenantId: string;
  sandboxName?: string;
  capabilities?: CapabilitySet;
  /**
   * Per-request environment variables for command execution, parsed from
   * `X-Sandbox-Env-*` headers. Applied only to the user command in
   * `runCommand`/`runApp`, never to internal probes, and NEVER persisted.
   *
   * SECURITY: these are client secrets. Never log this field, never write it
   * to state/checkpoints, never echo it in a response or error. Do not spread
   * the whole context into a LogEvent.
   */
  commandEnv?: Record<string, string>;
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
  start(context: SandboxTenantContext, options?: SandboxStartOptions): Promise<SandboxStatus>;
  listSnapshots(context: SandboxTenantContext): Promise<SandboxSnapshotList>;
  createCheckpoint(context: SandboxTenantContext, input: CreateCheckpointInput): Promise<{ checkpoint: SandboxCheckpoint }>;
  listCheckpoints(context: SandboxTenantContext, input?: ListCheckpointsInput): Promise<{ checkpoints: SandboxCheckpoint[] }>;
  resumeCheckpoint(context: SandboxTenantContext, input: ResumeCheckpointInput): Promise<SandboxStatus>;
  reset(context: SandboxTenantContext): Promise<SandboxStatus>;
  /**
   * Tear down the Daytona sandbox for this (tenant, sandbox): delete the remote
   * workspace and clear local state. Idempotent: if no sandbox is mapped,
   * returns not_started. Use this (not reset) to actually reclaim the Daytona
   * resource.
   */
  destroy(context: SandboxTenantContext): Promise<SandboxStatus>;
  /**
   * Archive the Daytona sandbox for this (tenant, sandbox) and clear local
   * state. Lighter than destroy: the workspace stays recoverable on the
   * Daytona side. Idempotent.
   */
  archive(context: SandboxTenantContext): Promise<SandboxStatus>;
  listFiles(context: SandboxTenantContext, path?: string): Promise<string[]>;
  readFile(context: SandboxTenantContext, path: string): Promise<string>;
  writeFile(context: SandboxTenantContext, path: string, content: string): Promise<void>;
  pullFiles(context: SandboxTenantContext, paths: string[], encoding?: SandboxFileEncoding): Promise<SandboxPulledFile[]>;
  pushFiles(context: SandboxTenantContext, files: SandboxFilePushEntry[]): Promise<SandboxPushedFile[]>;
  runCommand(context: SandboxTenantContext, command: string): Promise<CommandResult>;
  runApp(context: SandboxTenantContext): Promise<SandboxStatus>;
  getPreview(context: SandboxTenantContext, port?: number): Promise<SandboxStatus>;
}
