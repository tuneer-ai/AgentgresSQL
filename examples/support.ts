/**
 * Example: support_agent, a conversational refund assistant. It reuses the refund example's tools
 * and policies, replies in plain language ({reply}), and asks the user for anything it needs
 * (ask_user) — for example the order number when the first message doesn't include one.
 *
 *   agentsql chat support_agent --demo
 */
import type { AgentSQL } from '../src/client.js';
import type { Script } from '../src/models.js';
import { setupRefund } from './refund.js';

export async function setupSupport(client: AgentSQL, opts: { model?: string; provider?: string; modelName?: string } = {}) {
  await setupRefund(client, opts);
  await addSupportAgent(client, opts.model);
}

/** Only the agent (the refund example's tools and policies must exist). */
export async function addSupportAgent(client: AgentSQL, model = 'scripted') {
  await client.createAgent({
    name: 'support_agent', model, tools: ['get_order', 'fraud_check', 'issue_refund'],
    instructions: 'You are a friendly support assistant for an online shop. Help customers with refunds: find the order, '
      + 'check fraud risk, and refund it if policy allows; otherwise explain what happens next. If you need something only '
      + 'the customer knows (like the order number), ask with ask_user. Keep replies to one or two sentences.',
    output_schema: { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'] },
    max_steps: 12, budget_usd: 0.5,
  });
}

const ORDER = /\b[A-Z]-\d{3,}\b/i;

/** Scripted behaviour for support_agent (stands in for a real model in demos and tests). */
export function supportScripts(): Record<string, Script> {
  return {
    support_agent: (c) => {
      const said = c.userSaid.join('\n');
      const id = (said.match(ORDER)?.[0] ?? c.history.map((m) => m.content).join('\n').match(ORDER)?.[0])?.toUpperCase();
      const lastSaid = c.userSaid.at(-1) ?? '';
      if (/^(thanks|thank you|ok|great)\b/i.test(lastSaid.trim()) && c.history.length) {
        return { final: { reply: 'You are welcome! Anything else I can help with?' } };
      }
      if (!/refund|broken|damaged|cracked|never arrived|return/i.test(said + c.history.map((m) => m.content).join(' '))) {
        return { final: { reply: 'I can help with refunds and order problems. What happened with your order?' } };
      }
      if (!id) {
        const asked = c.steps.filter((s) => s.tool === 'ask_user').length;
        if (asked >= 2) return { final: { reply: 'I could not find an order number, so I cannot look this up yet.' } };
        return { thought: 'I need the order number.', toolCalls: [{ name: 'ask_user', args: { question: 'Sorry to hear that! What is your order number? It looks like A-1042.' } }] };
      }
      const order = c.done('get_order');
      if (!order || order.args?.order_id !== id) return { toolCalls: [{ name: 'get_order', args: { order_id: id } }] };
      const row = (order.result ?? [])[0];
      if (!row) return { final: { reply: `I could not find order ${id}. Could you double-check the number?` } };
      const fraud = c.done('fraud_check');
      if (!fraud) return { toolCalls: [{ name: 'fraud_check', args: { order_id: id } }] };
      if (Number(fraud.result?.risk) >= 0.3) {
        return { final: { reply: `I have passed order ${id} to our team for a manual review; they will email you within a day.` } };
      }
      const refund = c.last('issue_refund');
      if (refund?.status === 'blocked') return { final: { reply: `I could not refund order ${id} automatically (${refund.message}). A colleague will follow up.` } };
      if (!c.done('issue_refund')) return { toolCalls: [{ name: 'issue_refund', args: { order_id: id, amount: Number(row.amount) } }] };
      return { final: { reply: `Done — I refunded $${Number(row.amount).toFixed(2)} for order ${id}. It should reach your card in 3–5 days.` } };
    },
  };
}
