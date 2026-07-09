import test from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { createHttpServer } from '../dist/server/httpServer.js';

// Real MCP client → StreamableHTTP transport → server → tool handler, proving
// X-Sandbox-Env-* headers on the MCP connection reach the command execution.
// requestInit.headers are sent on every request (like the bearer token), which
// is what makes per-command env injection work over MCP.

function createCapturingOperations() {
  const captured = { runCommand: [], runApp: [] };
  const operations = {
    async status() {
      return { workspaceId: null, state: 'not_started', previewUrl: null, provider: 'test' };
    },
    async runCommand(input, context) {
      captured.runCommand.push(context);
      return { command: input.command, exitCode: 0, stdout: 'ok', stderr: '' };
    },
    async runApp(context) {
      captured.runApp.push(context);
      return { workspaceId: 'ws-1', state: 'running', previewUrl: 'https://preview', provider: 'test' };
    },
  };
  return { operations, captured };
}

async function connect(t, port, headers) {
  const client = new Client({ name: 'mcp-env-test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: 'Bearer secret', ...headers } },
  });
  t.after(async () => { await transport.close(); });
  await client.connect(transport);
  return client;
}

async function startServer(t, operations, logs = []) {
  const server = createHttpServer({
    operations,
    apiKeys: [{ name: 'test-client', key: 'secret', scopes: ['read', 'write', 'exec'] }],
    logger: (event) => logs.push(event),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return server.address().port;
}

test('MCP run_command receives per-request env from X-Sandbox-Env-* headers', async (t) => {
  const { operations, captured } = createCapturingOperations();
  const port = await startServer(t, operations);
  const client = await connect(t, port, {
    'X-Sandbox-Env-GITHUB_TOKEN': 'ghp_mcp_abc',
    'X-Sandbox-Env-elevenlabs_api_key': 'el_mcp_xyz',
  });

  const res = await client.callTool({ name: 'sandbox_run_command', arguments: { command: 'echo hi' } });
  assert.equal(JSON.parse(res.content[0].text).stdout, 'ok');
  assert.equal(captured.runCommand.length, 1);
  assert.deepEqual(captured.runCommand[0].commandEnv, {
    GITHUB_TOKEN: 'ghp_mcp_abc',
    ELEVENLABS_API_KEY: 'el_mcp_xyz',
  });
});

test('MCP run_app receives per-request env', async (t) => {
  const { operations, captured } = createCapturingOperations();
  const port = await startServer(t, operations);
  const client = await connect(t, port, { 'X-Sandbox-Env-GITHUB_TOKEN': 'ghp_app' });

  await client.callTool({ name: 'sandbox_run_app', arguments: {} });
  assert.equal(captured.runApp.length, 1);
  assert.deepEqual(captured.runApp[0].commandEnv, { GITHUB_TOKEN: 'ghp_app' });
});

test('MCP with no env headers → commandEnv undefined (unchanged behavior)', async (t) => {
  const { operations, captured } = createCapturingOperations();
  const port = await startServer(t, operations);
  const client = await connect(t, port, {});

  await client.callTool({ name: 'sandbox_run_command', arguments: { command: 'echo hi' } });
  assert.equal(captured.runCommand[0].commandEnv, undefined);
});

test('MCP blocklisted env name → tool error citing the name only, no propagation', async (t) => {
  const { operations, captured } = createCapturingOperations();
  const port = await startServer(t, operations);
  const client = await connect(t, port, { 'X-Sandbox-Env-PATH': '/evil-path-value' });

  let message = '';
  try {
    const res = await client.callTool({ name: 'sandbox_run_command', arguments: { command: 'echo hi' } });
    // MCP may surface a handler throw as an isError result rather than a reject.
    if (res.isError) message = res.content.map((c) => c.text).join(' ');
    else assert.fail('expected a blocklist error');
  } catch (err) {
    message = err.message ?? String(err);
  }
  assert.match(message, /PATH is not allowed/);
  assert.ok(!message.includes('/evil-path-value'), 'error must not echo the value');
  assert.equal(captured.runCommand.length, 0, 'blocked call must not reach the command');
});

test('SECURITY: an MCP-supplied secret never appears in server logs', async (t) => {
  const { operations } = createCapturingOperations();
  const logs = [];
  const port = await startServer(t, operations, logs);
  const SENTINEL = 'SENTINEL-MCP-SECRET-a1b2c3d4';
  const client = await connect(t, port, { 'X-Sandbox-Env-GITHUB_TOKEN': SENTINEL });

  const res = await client.callTool({ name: 'sandbox_run_command', arguments: { command: 'echo hi' } });
  assert.ok(!JSON.stringify(res).includes(SENTINEL), 'tool result must not contain the secret');
  assert.ok(!JSON.stringify(logs).includes(SENTINEL), 'no server log event may contain the secret');
});
