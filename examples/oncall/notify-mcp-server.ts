/**
 * An MCP server (stdio) for team notifications, used by the on-call example in docs/user-guide.md.
 * Messages are appended to a JSON file (NOTIFY_LOG) and de-duplicated by idempotency key, so a
 * retried post is sent once.
 *
 * The executor starts it from mcp.json: { "notify": { "command": "npx", "args": ["tsx", "examples/oncall/notify-mcp-server.ts"], … } }
 */
import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const logPath = process.env.NOTIFY_LOG ?? '/tmp/agentsql-notify.json';
type Post = { id: string; channel: string; message: string; idempotency_key: string | null; at: string };
const load = (): Post[] => (fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : []);

const server = new McpServer({ name: 'notify', version: '1.0.0' });

server.registerTool('post_message', {
  description: 'Post a message to a team channel',
  inputSchema: { channel: z.string(), message: z.string(), idempotency_key: z.string().optional() },
}, async ({ channel, message, idempotency_key }) => {
  if (!/^#[a-z0-9-]+$/.test(channel)) {
    return { isError: true, content: [{ type: 'text', text: `unknown channel "${channel}": use a channel like #team-payments` }] };
  }
  const posts = load();
  const existing = idempotency_key ? posts.find((p) => p.idempotency_key === idempotency_key) : undefined;
  if (existing) return { content: [{ type: 'text', text: JSON.stringify({ ...existing, duplicate: true }) }] };
  const post: Post = { id: `msg_${posts.length + 1}`, channel, message, idempotency_key: idempotency_key ?? null, at: new Date().toISOString() };
  fs.writeFileSync(logPath, JSON.stringify([...posts, post], null, 2));
  return { content: [{ type: 'text', text: JSON.stringify(post) }] };
});

await server.connect(new StdioServerTransport());
