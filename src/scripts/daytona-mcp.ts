import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { loadEnv } from '../env.js';
import { getSandboxProvider } from '../sandbox/index.js';
import { createMcpServer } from '../server/mcpServer.js';
import { createSandboxOperations } from '../server/operations.js';

loadEnv();

const sandbox = getSandboxProvider();
const operations = createSandboxOperations(sandbox);

async function main() {
  const server = createMcpServer(operations, { tenantId: 'default', sandboxName: 'default' });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error('daytona-mcp error:', error);
  process.exit(1);
});
