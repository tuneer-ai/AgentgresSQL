/**
 * The reuse benchmark's data for Claude Code, over MCP (stdio): the same two read tools the AgentSQL
 * analyst has. sales_data(month) and invoices(vendor) return the same rows, as JSON.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { INVOICES, SALES } from './reuse-data.js';

const server = new McpServer({ name: 'bench', version: '1.0.0' });
const json = (rows: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(rows) }] });

server.tool('sales_data', 'Order amounts for a month (YYYY-MM): one row per order, with region and amount.', { month: z.string().describe('YYYY-MM') },
  async ({ month }) => json(SALES.filter((s) => s.month === month).map(({ region, amount }) => ({ region, amount })).sort((a, b) => a.region.localeCompare(b.region))));
server.tool('invoices', "A vendor's invoices: invoice_no, amount and the PO amount it should match.", { vendor: z.string() },
  async ({ vendor }) => json(INVOICES.filter((i) => i.vendor === vendor).map(({ invoice_no, amount, po_amount }) => ({ invoice_no, amount, po_amount }))));

await server.connect(new StdioServerTransport());
