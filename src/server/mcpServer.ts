import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v3';

import type { SandboxTenantContext } from '../sandbox/types.js';
import { requireScopes } from './authorization.js';
import type { SandboxOperations } from './operations.js';
import { parseSandboxEnvHeadersFromRecord } from './validation.js';

export type McpServerOptions = {
  onToolResult?: (event: { tool: string; sandboxName: string; isError: boolean }) => void;
};

export function createMcpServer(
  operations: SandboxOperations,
  context: SandboxTenantContext = { tenantId: 'default', sandboxName: 'default' },
  grantedScopes: string[] = ['read', 'write', 'exec'],
  options: McpServerOptions = {},
) {
  const server = new McpServer({
    name: 'daytona-sandbox',
    version: '0.1.0',
  });

  server.tool(
    'sandbox_start',
    'Start or reuse the configured sandbox and return its status.',
    {
      sandbox: z.string().optional().describe('Optional sandbox name, defaults to default'),
      snapshot: z.string().optional().describe('Optional allowed Daytona snapshot/template to use when creating a new sandbox'),
    } as any,
    async (args: any) => withScope('write', 'sandbox_start', args?.sandbox, async () => textResult(await operations.start({ snapshot: args?.snapshot }, withSandbox(context, args?.sandbox)))),
  );

  server.tool(
    'sandbox_list_snapshots',
    'List allowed Daytona snapshots/templates that can be used when creating a sandbox.',
    {} as any,
    async (_args: any) => withScope('read', 'sandbox_list_snapshots', undefined, async () => textResult(await operations.listSnapshots(context))),
  );

  server.tool(
    'sandbox_create_checkpoint',
    'Create a tenant-owned checkpoint from a running sandbox. Returns a public checkpoint object.',
    {
      sandbox: z.string().optional().describe('Source sandbox name, defaults to default'),
      name: z.string().min(1).describe('Logical checkpoint name'),
      description: z.string().optional().describe('Optional checkpoint description'),
      timeoutSeconds: z.number().int().positive().optional().describe('Checkpoint creation timeout in seconds'),
    } as any,
    async (args: any) => withScope('write', 'sandbox_create_checkpoint', args?.sandbox, async () => textResult(await operations.createCheckpoint(args, withSandbox(context, args?.sandbox)))),
  );

  server.tool(
    'sandbox_list_checkpoints',
    'List tenant-owned checkpoints. Optionally filter by source sandbox name. Sorted newest-first.',
    { sandbox: z.string().optional().describe('Optional source sandbox filter') } as any,
    async (args: any) => withScope('read', 'sandbox_list_checkpoints', args?.sandbox, async () => textResult(await operations.listCheckpoints({ sandbox: args?.sandbox }, context))),
  );

  server.tool(
    'sandbox_resume_checkpoint',
    'Resume a ready checkpoint into a new named sandbox. In-place restore is not supported.',
    {
      checkpointId: z.string().min(1).describe('Checkpoint id returned by sandbox_create_checkpoint/list_checkpoints'),
      sandbox: z.string().min(1).describe('New target sandbox name'),
    } as any,
    async (args: any) => withScope('write', 'sandbox_resume_checkpoint', args?.sandbox, async () => textResult(await operations.resumeCheckpoint(args, withSandbox(context, args?.sandbox)))),
  );

  server.tool(
    'sandbox_status',
    'Get the current sandbox status.',
    { sandbox: z.string().optional().describe('Optional sandbox name, defaults to default') } as any,
    async (args: any) => withScope('read', 'sandbox_status', args?.sandbox, async () => textResult(await operations.status(withSandbox(context, args?.sandbox)))),
  );

  server.tool(
    'sandbox_reset',
    'Clear cached sandbox state so the next start creates or re-resolves a fresh sandbox. Does NOT delete the Daytona workspace; use sandbox_destroy to tear it down.',
    { sandbox: z.string().optional().describe('Optional sandbox name, defaults to default') } as any,
    async (args: any) => withScope('write', 'sandbox_reset', args?.sandbox, async () => textResult(await operations.reset(withSandbox(context, args?.sandbox)))),
  );

  server.tool(
    'sandbox_destroy',
    'Delete the Daytona sandbox for this tenant/sandbox and clear local state. Reclaims the remote workspace. Idempotent.',
    { sandbox: z.string().optional().describe('Optional sandbox name, defaults to default') } as any,
    async (args: any) => withScope('write', 'sandbox_destroy', args?.sandbox, async () => textResult(await operations.destroy(withSandbox(context, args?.sandbox)))),
  );

  server.tool(
    'sandbox_archive',
    'Archive the Daytona sandbox for this tenant/sandbox and clear local state. Lighter than destroy; the workspace stays recoverable on the Daytona side. Idempotent.',
    { sandbox: z.string().optional().describe('Optional sandbox name, defaults to default') } as any,
    async (args: any) => withScope('write', 'sandbox_archive', args?.sandbox, async () => textResult(await operations.archive(withSandbox(context, args?.sandbox)))),
  );

  server.tool(
    'sandbox_list_files',
    'List files in the sandbox at a path. Defaults to the workspace root.',
    {
      sandbox: z.string().optional().describe('Optional sandbox name, defaults to default'),
      path: z.string().optional().describe('Path to list, such as . or app'),
    } as any,
    async (args: any) => withScope('read', 'sandbox_list_files', args?.sandbox, async () => textResult(await operations.listFiles(args, withSandbox(context, args?.sandbox)))),
  );

  server.tool(
    'sandbox_read_file',
    'Read a file from the sandbox.',
    {
      sandbox: z.string().optional().describe('Optional sandbox name, defaults to default'),
      path: z.string().describe('Path to the file to read'),
    } as any,
    async (args: any) => withScope('read', 'sandbox_read_file', args?.sandbox, async () => textResult(await operations.readFile(args, withSandbox(context, args?.sandbox)))),
  );

  server.tool(
    'sandbox_write_file',
    'Write a file into the sandbox.',
    {
      sandbox: z.string().optional().describe('Optional sandbox name, defaults to default'),
      path: z.string().describe('Path to the file to write'),
      content: z.string().describe('Full file content to write'),
    } as any,
    async (args: any) => withScope('write', 'sandbox_write_file', args?.sandbox, async () => textResult(await operations.writeFile(args, withSandbox(context, args?.sandbox)))),
  );

  server.tool(
    'sandbox_pull_files',
    'Pull multiple files from the sandbox in one call. Returns base64 by default for safe asset transfer.',
    {
      sandbox: z.string().optional().describe('Optional sandbox name, defaults to default'),
      paths: z.array(z.string().min(1)).describe('File paths to pull from the sandbox'),
      encoding: z.enum(['utf8', 'base64']).optional().describe('Response content encoding, defaults to base64'),
    } as any,
    async (args: any) => withScope('read', 'sandbox_pull_files', args?.sandbox, async () => textResult(await operations.pullFiles(args, withSandbox(context, args?.sandbox)))),
  );

  server.tool(
    'sandbox_push_files',
    'Push multiple files into the sandbox in one call. Each file content may be utf8 text or base64.',
    {
      sandbox: z.string().optional().describe('Optional sandbox name, defaults to default'),
      files: z.array(z.object({
        path: z.string().min(1).describe('Destination path in the sandbox'),
        content: z.string().describe('File content'),
        encoding: z.enum(['utf8', 'base64']).optional().describe('Content encoding, defaults to utf8'),
      })).describe('Files to push into the sandbox'),
    } as any,
    async (args: any) => withScope('write', 'sandbox_push_files', args?.sandbox, async () => textResult(await operations.pushFiles(args, withSandbox(context, args?.sandbox)))),
  );

  server.tool(
    'sandbox_run_command',
    'Run a shell command inside the sandbox.',
    {
      sandbox: z.string().optional().describe('Optional sandbox name, defaults to default'),
      command: z.string().describe('Shell command to execute inside the sandbox'),
    } as any,
    async (args: any, extra: any) => withScope('exec', 'sandbox_run_command', args?.sandbox, async () => textResult(await operations.runCommand(args, withCommandEnv(withSandbox(context, args?.sandbox), extra)))),
  );

  server.tool(
    'sandbox_run_app',
    'Start the app in app/ and return sandbox status with preview URL if available.',
    { sandbox: z.string().optional().describe('Optional sandbox name, defaults to default') } as any,
    async (args: any, extra: any) => withScope('exec', 'sandbox_run_app', args?.sandbox, async () => textResult(await operations.runApp(withCommandEnv(withSandbox(context, args?.sandbox), extra)))),
  );

  server.tool(
    'sandbox_preview',
    'Return a preview URL for a running HTTP server on the given port without restarting the app.',
    {
      sandbox: z.string().optional().describe('Optional sandbox name, defaults to default'),
      port: z.number().int().positive().optional().describe('HTTP port to preview, defaults to 4646'),
    } as any,
    async (args: any) => withScope('read', 'sandbox_preview', args?.sandbox, async () => textResult(await operations.preview(args, withSandbox(context, args?.sandbox)))),
  );

  return server;

  async function withScope<T>(scope: 'read' | 'write' | 'exec', subject: string, sandboxName: string | undefined, action: () => Promise<T>): Promise<T> {
    try {
      requireScopes(grantedScopes, scope, subject);
      const result = await action();
      options.onToolResult?.({ tool: subject, sandboxName: sandboxName?.trim() || context.sandboxName || 'default', isError: false });
      return result;
    } catch (error) {
      options.onToolResult?.({ tool: subject, sandboxName: sandboxName?.trim() || context.sandboxName || 'default', isError: true });
      throw error;
    }
  }
}

function withSandbox(context: SandboxTenantContext, sandboxName?: string): SandboxTenantContext {
  return { ...context, sandboxName: sandboxName?.trim() || context.sandboxName || 'default' };
}

/**
 * Attach per-call env from `X-Sandbox-Env-*` headers on the MCP request. The
 * Streamable HTTP transport surfaces each call's headers to the tool handler
 * as `extra.requestInfo.headers`; the bearer token rides every MCP request, so
 * client-configured static headers arrive on every tool call too — giving
 * per-command scoping that matches the REST path. Throws BadRequestError on a
 * blocklisted/oversized name, which withScope turns into a tool error whose
 * message cites the name only (never the value). Values are secrets: never
 * logged (the MCP tool-call log records only tool/tenant/sandbox).
 */
/**
 * Minimal shape we rely on from the tool handler's `extra`. Typed (rather than
 * `any`) so that if a future SDK renames/moves `requestInfo.headers`, this
 * fails at compile time instead of silently dropping env injection.
 */
type ToolCallExtra = {
  requestInfo?: { headers?: Record<string, string | string[] | undefined> };
};

function withCommandEnv(context: SandboxTenantContext, extra: ToolCallExtra | undefined): SandboxTenantContext {
  const commandEnv = parseSandboxEnvHeadersFromRecord(extra?.requestInfo?.headers);
  return commandEnv ? { ...context, commandEnv } : context;
}

function textResult(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}
