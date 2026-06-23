import type { SandboxFileEncoding, SandboxFilePushEntry, SandboxProvider, SandboxTenantContext } from '../sandbox/types.js';

const DEFAULT_CONTEXT: SandboxTenantContext = { tenantId: 'default', sandboxName: 'default' };

export function createSandboxOperations(sandbox: SandboxProvider) {
  return {
    async start(input: { snapshot?: string } = {}, context: SandboxTenantContext = DEFAULT_CONTEXT) {
      return await sandbox.start(context, { snapshot: input.snapshot });
    },

    async listSnapshots(context: SandboxTenantContext = DEFAULT_CONTEXT) {
      return await sandbox.listSnapshots(context);
    },

    async createCheckpoint(input: { sandbox?: string; name?: string; description?: string; timeoutSeconds?: number }, context: SandboxTenantContext = DEFAULT_CONTEXT) {
      return await sandbox.createCheckpoint(context, input);
    },

    async listCheckpoints(input: { sandbox?: string } = {}, context: SandboxTenantContext = DEFAULT_CONTEXT) {
      return await sandbox.listCheckpoints(context, input.sandbox ? { sandbox: input.sandbox } : undefined);
    },

    async resumeCheckpoint(input: { checkpointId: string; sandbox: string }, context: SandboxTenantContext = DEFAULT_CONTEXT) {
      return await sandbox.resumeCheckpoint({ ...context, sandboxName: input.sandbox }, input);
    },

    async status(context: SandboxTenantContext = DEFAULT_CONTEXT) {
      return await sandbox.getStatus(context);
    },

    async reset(context: SandboxTenantContext = DEFAULT_CONTEXT) {
      return await sandbox.reset(context);
    },

    async destroy(context: SandboxTenantContext = DEFAULT_CONTEXT) {
      return await sandbox.destroy(context);
    },

    async archive(context: SandboxTenantContext = DEFAULT_CONTEXT) {
      return await sandbox.archive(context);
    },

    async listFiles(input: { path?: string } = {}, context: SandboxTenantContext = DEFAULT_CONTEXT) {
      const path = input.path ?? '.';
      return {
        path,
        files: await sandbox.listFiles(context, path),
      };
    },

    async readFile(input: { path: string }, context: SandboxTenantContext = DEFAULT_CONTEXT) {
      return {
        path: input.path,
        content: await sandbox.readFile(context, input.path),
      };
    },

    async writeFile(input: { path: string; content: string }, context: SandboxTenantContext = DEFAULT_CONTEXT) {
      await sandbox.writeFile(context, input.path, input.content);
      return {
        ok: true,
        path: input.path,
        bytes: Buffer.byteLength(input.content, 'utf8'),
      };
    },

    async pullFiles(input: { paths: string[]; encoding?: SandboxFileEncoding }, context: SandboxTenantContext = DEFAULT_CONTEXT) {
      const encoding = input.encoding ?? 'base64';
      return {
        files: await sandbox.pullFiles(context, input.paths, encoding),
      };
    },

    async pushFiles(input: { files: SandboxFilePushEntry[] }, context: SandboxTenantContext = DEFAULT_CONTEXT) {
      const files = await sandbox.pushFiles(context, input.files);
      return {
        ok: true,
        files,
        bytes: files.reduce((total, file) => total + file.bytes, 0),
      };
    },

    async runCommand(input: { command: string }, context: SandboxTenantContext = DEFAULT_CONTEXT) {
      return {
        command: input.command,
        ...(await sandbox.runCommand(context, input.command)),
      };
    },

    async runApp(context: SandboxTenantContext = DEFAULT_CONTEXT) {
      return await sandbox.runApp(context);
    },

    async preview(input: { port?: number } = {}, context: SandboxTenantContext = DEFAULT_CONTEXT) {
      return await sandbox.getPreview(context, input.port ?? 4646);
    },
  };
}

export type SandboxOperations = ReturnType<typeof createSandboxOperations>;
