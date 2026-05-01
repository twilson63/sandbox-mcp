import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v3';

import type { SandboxOperations } from './operations.js';

export function createMcpServer(operations: SandboxOperations) {
  const server = new McpServer({
    name: 'daytona-sandbox',
    version: '0.1.0',
  });

  server.tool('sandbox_start', 'Start or reuse the configured sandbox and return its status.', async () =>
    textResult(await operations.start()),
  );

  server.tool('sandbox_status', 'Get the current sandbox status.', async () =>
    textResult(await operations.status()),
  );

  server.tool('sandbox_reset', 'Clear cached sandbox state so the next start creates or re-resolves a fresh sandbox.', async () =>
    textResult(await operations.reset()),
  );

  server.tool(
    'sandbox_list_files',
    'List files in the sandbox at a path. Defaults to the workspace root.',
    { path: z.string().optional().describe('Path to list, such as . or app') } as any,
    async (args: any) => textResult(await operations.listFiles(args)),
  );

  server.tool(
    'sandbox_read_file',
    'Read a file from the sandbox.',
    { path: z.string().describe('Path to the file to read') } as any,
    async (args: any) => textResult(await operations.readFile(args)),
  );

  server.tool(
    'sandbox_write_file',
    'Write a file into the sandbox.',
    {
      path: z.string().describe('Path to the file to write'),
      content: z.string().describe('Full file content to write'),
    } as any,
    async (args: any) => textResult(await operations.writeFile(args)),
  );

  server.tool(
    'sandbox_run_command',
    'Run a shell command inside the sandbox.',
    { command: z.string().describe('Shell command to execute inside the sandbox') } as any,
    async (args: any) => textResult(await operations.runCommand(args)),
  );

  server.tool('sandbox_run_app', 'Start the app in app/ and return sandbox status with preview URL if available.', async () =>
    textResult(await operations.runApp()),
  );

  server.tool(
    'sandbox_preview',
    'Return a preview URL for a running HTTP server on the given port without restarting the app.',
    { port: z.number().int().positive().optional().describe('HTTP port to preview, defaults to 4646') } as any,
    async (args: any) => textResult(await operations.preview(args)),
  );

  return server;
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
