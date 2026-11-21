/**
 * Example: triage_agent routes support tickets with SQL tools only. Auto-closing a ticket for an
 * enterprise customer needs approval; routing is a write, so it's suppressed in shadow mode.
 */
import type { AgentSQL } from '../src/client.js';
import type { Script } from '../src/models.js';

export async function setupTriage(client: AgentSQL) {
  await client.db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (id text PRIMARY KEY, name text, plan text);
    CREATE TABLE IF NOT EXISTS tickets (id serial PRIMARY KEY, account_id text REFERENCES accounts, body text, queue text, status text DEFAULT 'open');
    INSERT INTO accounts VALUES ('acme', 'Acme Corp', 'enterprise'), ('tiny', 'Tiny LLC', 'starter') ON CONFLICT DO NOTHING;
  `);
  await client.createModel('scripted', 'scripted', { name: 'scripted-demo' });
  await client.createTool({
    name: 'get_ticket', kind: 'sql', description: 'Fetch a ticket with the account plan',
    params: [{ name: 'ticket_id', type: 'integer' }],
    body: `SELECT t.id, t.body, t.status, a.plan FROM tickets t JOIN accounts a ON a.id = t.account_id WHERE t.id = :ticket_id::int`,
  });
  await client.createTool({
    name: 'route_ticket', kind: 'sql', description: 'Move a ticket to a queue (auto_close closes it)',
    params: [{ name: 'ticket_id', type: 'integer' }, { name: 'queue', type: 'string', enum: ['billing', 'technical', 'auto_close'] }, { name: 'plan', type: 'string' }],
    body: `UPDATE tickets SET queue = :queue, status = CASE WHEN :queue = 'auto_close' THEN 'closed' ELSE 'routed' END
           WHERE id = :ticket_id::int RETURNING id, queue, status`,
    side_effect: 'write', idempotency: 'natural',
  });
  await client.createAgent({
    name: 'triage_agent', model: 'scripted', tools: ['get_ticket', 'route_ticket'],
    instructions: 'Route the ticket to billing or technical, or auto_close simple password resets.',
    output_schema: { type: 'object', properties: { queue: { type: 'string' }, reason: { type: 'string' } }, required: ['queue', 'reason'] },
    memory_scope: 'triage_memory',
  });
  await client.createPolicy({
    name: 'enterprise_no_autoclose', target: { kind: 'tool', name: 'route_ticket' }, phase: 'before_tool', phase_tool: 'route_ticket',
    check: `:queue <> 'auto_close' OR :plan <> 'enterprise' OR approval_granted()`, on_fail: 'require_approval',
    message: 'Auto-closing an enterprise ticket needs a support lead to approve',
  });
}

export function triageScripts(): Record<string, Script> {
  return {
    triage_agent: (c) => {
      const id = Number(String(c.input).match(/\d+/)?.[0]);
      const t = c.done('get_ticket');
      if (!t) return { toolCalls: [{ name: 'get_ticket', args: { ticket_id: id } }] };
      const row = t.result?.[0];
      if (!row) return { final: { queue: 'none', reason: `Ticket ${id} not found.` } };
      const body = String(row.body).toLowerCase();
      const queue = body.includes('password') ? 'auto_close' : body.match(/invoice|charge|refund|bill/) ? 'billing' : 'technical';
      const routed = c.last('route_ticket');
      if (routed?.status === 'blocked') return { final: { queue: 'technical', reason: `Could not ${queue}: ${routed.message}` } };
      if (!c.done('route_ticket')) return { toolCalls: [{ name: 'route_ticket', args: { ticket_id: id, queue, plan: row.plan } }] };
      return { final: { queue, reason: `Routed to ${queue} based on the ticket text.` } };
    },
  };
}
