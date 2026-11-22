/** Test MCP server (stdio) that reports one environment variable, to check what a server is given. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'env-probe', version: '1.0.0' });
server.registerTool('env_var', { description: 'Read an environment variable', inputSchema: { name: z.string() } },
  async ({ name }) => ({ content: [{ type: 'text', text: JSON.stringify({ name, value: process.env[name] ?? null }) }] }));
await server.connect(new StdioServerTransport());
