export type SandboxState = 'not_started' | 'starting' | 'running' | 'error';

export interface SandboxStatus {
  workspaceId: string | null;
  state: SandboxState;
  previewUrl: string | null;
  provider: string;
  error?: string;
}

import type { CommandResult } from './command.js';

export interface SandboxProvider {
  getStatus(): Promise<SandboxStatus>;
  start(): Promise<SandboxStatus>;
  reset(): Promise<SandboxStatus>;
  listFiles(path?: string): Promise<string[]>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  runCommand(command: string): Promise<CommandResult>;
  runApp(): Promise<SandboxStatus>;
  getPreview(port?: number): Promise<SandboxStatus>;
}
