/**
 * A mock payments API exposed as an MCP server over stdio. Refunds are written to a JSON ledger
 * (PAYMENTS_LEDGER) and de-duplicated by idempotency key, so retries after a crash refund once.
 */
import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const ledgerPath = process.env.PAYMENTS_LEDGER ?? '/tmp/agentsql-payments-ledger.json';
type Refund = { refund_id: string; order_id: string; amount: number; idempotency_key: string | null; at: string };
const load = (): Refund[] => (fs.existsSync(ledgerPath) ? JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) : []);
const save = (l: Refund[]) => fs.writeFileSync(ledgerPath, JSON.stringify(l, null, 2));

const server = new McpServer({ name: 'payments', version: '1.0.0' });

server.registerTool('refund', {
  description: 'Refund an order',
  inputSchema: { order_id: z.string(), amount: z.number(), idempotency_key: z.string().optional() },
}, async ({ order_id, amount, idempotency_key }) => {
  const ledger = load();
  const existing = idempotency_key ? ledger.find((r) => r.idempotency_key === idempotency_key) : undefined;
  if (existing) return { content: [{ type: 'text', text: JSON.stringify({ ...existing, duplicate: true }) }] };
  const refund: Refund = { refund_id: `rf_${ledger.length + 1}`, order_id, amount, idempotency_key: idempotency_key ?? null, at: new Date().toISOString() };
  ledger.push(refund);
  save(ledger);
  return { content: [{ type: 'text', text: JSON.stringify(refund) }] };
});

server.registerTool('list_refunds', { description: 'List refunds', inputSchema: {} }, async () => ({
  content: [{ type: 'text', text: JSON.stringify(load()) }],
}));

await server.connect(new StdioServerTransport());
