import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod/v3';

import { loadEnv } from '../env.js';
import { getSandboxProvider } from '../sandbox/index.js';

loadEnv();

const sandbox = getSandboxProvider();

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

async function main() {
  const server = new McpServer({
    name: 'daytona-sandbox',
    version: '0.1.0',
  });

  server.tool('sandbox_start', 'Start or reuse the configured sandbox and return its status.', async () =>
    textResult(await sandbox.start()),
  );

  server.tool('sandbox_status', 'Get the current sandbox status.', async () =>
    textResult(await sandbox.getStatus()),
  );

  server.tool(
    'sandbox_list_files',
    'List files in the sandbox at a path. Defaults to the workspace root.',
    { path: z.string().optional().describe('Path to list, such as . or app') } as any,
    async (args: any) => textResult({ path: args.path ?? '.', files: await sandbox.listFiles(args.path ?? '.') }),
  );

  server.tool(
    'sandbox_read_file',
    'Read a file from the sandbox.',
    { path: z.string().describe('Path to the file to read') } as any,
    async (args: any) => textResult({ path: args.path, content: await sandbox.readFile(args.path) }),
  );

  server.tool(
    'sandbox_write_file',
    'Write a file into the sandbox.',
    {
      path: z.string().describe('Path to the file to write'),
      content: z.string().describe('Full file content to write'),
    } as any,
    async (args: any) => {
      await sandbox.writeFile(args.path, args.content);
      return textResult({ ok: true, path: args.path, bytes: Buffer.byteLength(args.content, 'utf8') });
    },
  );

  server.tool(
    'sandbox_run_command',
    'Run a shell command inside the sandbox.',
    { command: z.string().describe('Shell command to execute inside the sandbox') } as any,
    async (args: any) => textResult({ command: args.command, ...(await sandbox.runCommand(args.command)) }),
  );

  server.tool('sandbox_run_app', 'Start the app in app/ and return sandbox status with preview URL if available.', async () =>
    textResult(await sandbox.runApp()),
  );

  server.tool(
    'sandbox_preview',
    'Return a preview URL for a running HTTP server on the given port without restarting the app.',
    { port: z.number().int().positive().optional().describe('HTTP port to preview, defaults to 3000') } as any,
    async (args: any) => textResult(await sandbox.getPreview(args.port ?? 3000)),
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error('daytona-mcp error:', error);
  process.exit(1);
});
