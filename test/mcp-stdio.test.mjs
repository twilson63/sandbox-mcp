import test from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

function createClientTransport() {
  return new StdioClientTransport({
    command: 'node',
    args: ['dist/scripts/daytona-mcp.js'],
    cwd: process.cwd(),
    env: {
      ...process.env,
      DAYTONA_API_KEY: process.env.DAYTONA_API_KEY ?? 'test-daytona-key',
    },
    stderr: 'pipe',
  });
}

test('stdio MCP server initializes, lists tools, and handles sandbox_status', async (t) => {
  const client = new Client(
    { name: 'sandbox-mcp-test-client', version: '1.0.0' },
    { capabilities: {} },
  );
  const transport = createClientTransport();

  let stderr = '';
  transport.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  t.after(async () => {
    await transport.close();
  });

  await client.connect(transport);

  const toolsResult = await client.listTools();
  const toolNames = toolsResult.tools.map((tool) => tool.name).sort();

  assert.deepEqual(toolNames, [
    'sandbox_archive',
    'sandbox_create_checkpoint',
    'sandbox_destroy',
    'sandbox_list_checkpoints',
    'sandbox_list_files',
    'sandbox_list_snapshots',
    'sandbox_preview',
    'sandbox_pull_files',
    'sandbox_push_files',
    'sandbox_read_file',
    'sandbox_reset',
    'sandbox_resume_checkpoint',
    'sandbox_run_app',
    'sandbox_run_command',
    'sandbox_start',
    'sandbox_status',
    'sandbox_write_file',
  ]);

  const statusResult = await client.callTool({ name: 'sandbox_status', arguments: {} });
  assert.equal(statusResult.isError, undefined);
  assert.equal(statusResult.content.length, 1);
  assert.equal(statusResult.content[0].type, 'text');

  const status = JSON.parse(statusResult.content[0].text);
  assert.deepEqual(status, {
    workspaceId: null,
    state: 'not_started',
    previewUrl: null,
    provider: 'daytona',
  });

  assert.equal(stderr.trim(), '');
});
