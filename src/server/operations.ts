import type { SandboxProvider } from '../sandbox/types.js';

export function createSandboxOperations(sandbox: SandboxProvider) {
  return {
    async start() {
      return await sandbox.start();
    },

    async status() {
      return await sandbox.getStatus();
    },

    async reset() {
      return await sandbox.reset();
    },

    async listFiles(input: { path?: string } = {}) {
      const path = input.path ?? '.';
      return {
        path,
        files: await sandbox.listFiles(path),
      };
    },

    async readFile(input: { path: string }) {
      return {
        path: input.path,
        content: await sandbox.readFile(input.path),
      };
    },

    async writeFile(input: { path: string; content: string }) {
      await sandbox.writeFile(input.path, input.content);
      return {
        ok: true,
        path: input.path,
        bytes: Buffer.byteLength(input.content, 'utf8'),
      };
    },

    async runCommand(input: { command: string }) {
      return {
        command: input.command,
        ...(await sandbox.runCommand(input.command)),
      };
    },

    async runApp() {
      return await sandbox.runApp();
    },

    async preview(input: { port?: number } = {}) {
      return await sandbox.getPreview(input.port ?? 4646);
    },
  };
}

export type SandboxOperations = ReturnType<typeof createSandboxOperations>;
