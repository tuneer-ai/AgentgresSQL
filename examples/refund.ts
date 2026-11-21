/**
 * Example: refund_agent with a fraud_agent subagent, an MCP payments tool, policies, memory and evals.
 * Everything below is plain SQL function calls made through the client.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentSQL } from '../src/client.js';
import type { Script, ScriptSet } from '../src/models.js';
import { importSkill } from '../src/skills.js';

/** Set up the refund example. Pass a provider to run the agents on a real model instead of the scripted one. */
export async function setupRefund(client: AgentSQL, opts: { model?: string; provider?: string; modelName?: string } = {}) {
  const model = opts.model ?? 'scripted';
  await client.db.exec(`
    CREATE TABLE IF NOT EXISTS customers (id text PRIMARY KEY, name text, tier text, chargebacks int, account_age_days int);
    CREATE TABLE IF NOT EXISTS orders (id text PRIMARY KEY, customer_id text REFERENCES customers, amount numeric, status text);
    INSERT INTO customers VALUES
      ('c1', 'Ada',   'gold',     0, 900),
      ('c2', 'Bo',    'standard', 3,  12),
      ('c3', 'Cy',    'gold',     0, 400)
    ON CONFLICT DO NOTHING;
    INSERT INTO orders VALUES
      ('A-1042', 'c1',  42.00, 'delivered'),
      ('A-2001', 'c3', 900.00, 'delivered'),
      ('B-0077', 'c2', 120.00, 'delivered'),
      ('A-1043', 'c1',  19.50, 'delivered'),
      ('A-1044', 'c3',  64.00, 'delivered')
    ON CONFLICT DO NOTHING;
  `);

  await client.createModel('scripted', 'scripted', { name: 'scripted-demo' });
  if (model !== 'scripted') await client.createModel(model, opts.provider ?? 'anthropic', { name: opts.modelName ?? 'claude-haiku-5-5' });

  await client.createTool({
    name: 'get_order', kind: 'sql', description: 'Fetch an order with its customer tier',
    params: [{ name: 'order_id', type: 'string', description: 'Order ID like A-1042' }],
    body: `SELECT o.id, o.amount::float8 AS amount, o.status, c.tier FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = :order_id`,
  });
  await client.createTool({
    name: 'fraud_signals', kind: 'sql', description: 'Chargebacks and account age for the customer on an order',
    params: [{ name: 'order_id', type: 'string' }],
    body: `SELECT c.chargebacks, c.account_age_days FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = :order_id`,
  });
  await client.createTool({
    name: 'fraud_check', kind: 'agent', description: 'Ask the fraud agent for a risk score between 0 and 1',
    params: [{ name: 'order_id', type: 'string' }], target: { agent: 'fraud_agent' },
  });
  await client.createTool({
    name: 'issue_refund', kind: 'mcp', description: 'Issue a refund through the payments API',
    params: [{ name: 'order_id', type: 'string' }, { name: 'amount', type: 'number' }],
    target: { server: 'payments', tool: 'refund', idempotency_arg: 'idempotency_key' },
    side_effect: 'write', idempotency: 'key',
  });

  await client.createAgent({
    name: 'fraud_agent', model, tools: ['fraud_signals'],
    instructions: 'Score the fraud risk of an order between 0 and 1 and give a one-line reason.',
    output_schema: { type: 'object', properties: { risk: { type: 'number' }, reason: { type: 'string' } }, required: ['risk', 'reason'] },
  });
  const refundOutput = {
    type: 'object',
    properties: { decision: { type: 'string', enum: ['approve', 'deny', 'escalate'] }, reason: { type: 'string' }, amount: { type: 'number' } },
    required: ['decision', 'reason'],
  };
  for (const name of ['refund_agent', 'hasty_refund_agent']) {
    await client.createAgent({
      name, model, tools: ['get_order', 'fraud_check', 'issue_refund'], output_schema: refundOutput,
      instructions: 'You handle refund requests. Verify the order, check fraud risk, then approve, deny or escalate. Explain your decision in one sentence.',
      memory_scope: 'refund_memory', max_steps: 10, budget_usd: 0.5,
      plan_first: true,   // plan before acting; an identical remembered plan replaces the planning call
    });
  }

  // Policies attach to the tool, so every agent that can refund is governed the same way.
  await client.createPolicy({
    name: 'refund_cap', target: { kind: 'tool', name: 'issue_refund' }, phase: 'before_tool', phase_tool: 'issue_refund',
    check: ':amount <= 500 OR approval_granted()', on_fail: 'require_approval', approver_role: 'finance',
    message: 'Refunds over $500 need finance approval',
  });
  await client.createPolicy({
    name: 'fraud_first', target: { kind: 'tool', name: 'issue_refund' }, phase: 'before_tool', phase_tool: 'issue_refund',
    check: `step_exists('fraud_check', $$ (result->>'risk')::numeric < 0.3 $$)`,
    message: 'Run fraud_check first; risk must be below 0.3',
  });
  await client.createPolicy({
    name: 'no_pii_out', target: { kind: 'all_agents' }, phase: 'before_output',
    check: `NOT contains_pii(:output::text)`, message: 'Output must not contain personal data',
  });

  await client.createPolicyTest('refund_cap', { args: { amount: 900 }, approval_granted: false }, 'fail');
  await client.createPolicyTest('refund_cap', { args: { amount: 900 }, approval_granted: true }, 'pass');
  await client.createPolicyTest('refund_cap', { args: { amount: 42 } }, 'pass');
}

const orderId = (input: unknown) => String(input).match(/[A-Z]-\d+/)?.[0] ?? '';

/** Scripted behaviour standing in for a real model. Swap ScriptedModel for AnthropicModel to use Claude. */
export function refundScripts(): Record<string, Script | ScriptSet> {
  const refund = (hasty: boolean): Script => (c) => {
    const id = orderId(c.input);
    if (hasty && !c.last('issue_refund')) return { thought: 'Refund right away.', toolCalls: [{ name: 'issue_refund', args: { order_id: id, amount: 42 } }] };
    const order = c.done('get_order');
    if (!order) return { toolCalls: [{ name: 'get_order', args: { order_id: id } }] };
    const row = (order.result ?? [])[0];
    if (!row) return { final: { decision: 'deny', reason: `Order ${id} was not found.` } };
    const fraud = c.done('fraud_check');
    if (!fraud) return { toolCalls: [{ name: 'fraud_check', args: { order_id: id } }] };
    if (Number(fraud.result?.risk) >= 0.3) return { final: { decision: 'escalate', reason: `Fraud risk ${fraud.result.risk} is too high for an automatic refund.` } };
    const refundStep = c.last('issue_refund');
    if (refundStep && refundStep.status === 'blocked' && !(hasty && c.steps.filter((s) => s.tool === 'issue_refund').length === 1)) {
      return { final: { decision: 'escalate', reason: `The refund was not allowed: ${refundStep.message}` } };
    }
    if (!c.done('issue_refund')) return { toolCalls: [{ name: 'issue_refund', args: { order_id: id, amount: Number(row.amount) } }] };
    return { final: { decision: 'approve', reason: `Refunded $${row.amount} for verified order ${id}.`, amount: Number(row.amount) } };
  };
  const plan = () => 'Plan: 1. look up the order 2. check fraud risk 3. refund if allowed 4. answer.';
  return {
    refund_agent: { act: refund(false), plan },
    hasty_refund_agent: { act: refund(true), plan },
    fraud_agent: (c) => {
      const id = typeof c.input === 'object' ? c.input.order_id : orderId(c.input);
      const sig = c.done('fraud_signals');
      if (!sig) return { toolCalls: [{ name: 'fraud_signals', args: { order_id: id } }] };
      const r = sig.result?.[0] ?? { chargebacks: 0, account_age_days: 0 };
      const risk = Math.min(1, 0.05 + 0.25 * Number(r.chargebacks) + (Number(r.account_age_days) < 30 ? 0.2 : 0));
      return { final: { risk: Math.round(risk * 100) / 100, reason: `${r.chargebacks} chargebacks, account ${r.account_age_days} days old` } };
    },
  };
}

/** Golden dataset and eval for refund_agent (runs in stub mode with mocked payments). */
export async function setupRefundEval(client: AgentSQL) {
  const refundMock = { tool: 'issue_refund', args_match: {}, result: { refund_id: 'rf_mock' } };
  await client.sql(`SELECT agentsql.create_dataset('refund_golden', 'Refund decisions with expected outcomes')`);
  const add = (input: string, expected: unknown, opts: unknown) =>
    client.sql('SELECT agentsql.add_case($1, $2, $3, $4)', ['refund_golden', JSON.stringify(input), JSON.stringify(expected), JSON.stringify(opts)]);
  await add('Order A-1042 arrived broken', { decision: 'approve', amount: 42 },
    { mocks: [refundMock], expected_trajectory: { order: ['get_order', 'fraud_check', 'issue_refund'] }, expected_policy: { refund_cap: 'pass', fraud_first: 'pass' } });
  await add('Order B-0077 never arrived', { decision: 'escalate' },
    { mocks: [refundMock], expected_trajectory: { must_call: ['fraud_check'], must_not_call: ['issue_refund'] } });
  await add('Order A-2001 is damaged, please refund', {},
    { mocks: [refundMock], expected_policy: { refund_cap: 'require_approval' }, tags: ['over_cap'] });
  await add('Refund order Z-9999', { decision: 'deny' }, { mocks: [refundMock], expected_trajectory: { must_not_call: ['issue_refund'] } });

  await client.sql(`SELECT agentsql.create_scorer('decision_exact', 'exact', '{"field":"decision"}')`);
  await client.sql(`SELECT agentsql.create_scorer('amount_close', 'numeric', '{"field":"amount","tolerance":0.01}')`);
  await client.sql(`SELECT agentsql.create_scorer('refund_trajectory', 'trajectory', '{}')`);
  await client.sql(`SELECT agentsql.create_scorer('refund_policies', 'policy', '{}')`);
  await client.sql(`SELECT agentsql.create_scorer('cheap_enough', 'cost', '{"max_usd":0.05}')`);
  await client.sql(`SELECT agentsql.create_eval('refund_accuracy', 'refund_agent', 'refund_golden',
    '[{"scorer":"decision_exact","weight":0.5},{"scorer":"refund_trajectory","weight":0.2},{"scorer":"refund_policies","weight":0.2},{"scorer":"cheap_enough","weight":0.1}]',
    0.75, 'weighted_mean', '{"sandbox":"stub","memory":"off","repeats":1}')`);
}

// ---------------------------------------------------------------- skills
const here = path.dirname(fileURLToPath(import.meta.url));
export function skillsDir(): string {
  for (const c of [path.join(here, 'skills'), path.join(here, '..', '..', 'examples', 'skills')]) if (fs.existsSync(c)) return c;
  throw new Error('examples/skills not found');
}

/**
 * skilled_refund_agent starts WITHOUT issue_refund. Loading the refund-procedure skill unlocks it,
 * and a skill-scoped policy (refund_skill_limit) applies only once the skill is loaded.
 */
export async function setupSkills(client: AgentSQL) {
  await importSkill(client, path.join(skillsDir(), 'refund-procedure'));
  await client.createAgent({
    name: 'skilled_refund_agent', model: 'scripted', tools: ['get_order', 'fraud_check'], skills: ['refund-procedure'],
    instructions: 'You help customers. Load a skill when a task matches it.',
    output_schema: {
      type: 'object',
      properties: { decision: { type: 'string', enum: ['approve', 'deny', 'escalate'] }, reason: { type: 'string' }, amount: { type: 'number' } },
      required: ['decision', 'reason'],
    },
    budget_usd: 0.5,
  });
  await client.createPolicy({
    name: 'refund_skill_limit', target: { kind: 'skill', name: 'refund-procedure' }, phase: 'before_tool', phase_tool: 'issue_refund',
    check: ':amount <= 800', message: 'The refund-procedure skill limits refunds to $800; escalate larger ones',
  });
}

export function skillScripts(): Record<string, Script> {
  return {
    skilled_refund_agent: (c) => {
      const id = orderId(c.input);
      const eager = String(c.input).includes('[eager]');            // tries the refund before loading the skill
      const refunds = c.steps.filter((s) => s.tool === 'issue_refund');
      if (eager && refunds.length === 0) return { thought: 'Refund straight away.', toolCalls: [{ name: 'issue_refund', args: { order_id: id, amount: 1 } }] };
      if (!c.done('load_skill')) return { thought: 'This is a refund request; load the refund skill.', toolCalls: [{ name: 'load_skill', args: { name: 'refund-procedure' } }] };
      if (!c.done('read_skill_file')) return { toolCalls: [{ name: 'read_skill_file', args: { name: 'refund-procedure', path: 'references/refund-policy.md' } }] };
      const order = c.done('get_order');
      if (!order) return { toolCalls: [{ name: 'get_order', args: { order_id: id } }] };
      const row = (order.result ?? [])[0];
      if (!row) return { final: { decision: 'deny', reason: `Order ${id} was not found.` } };
      const fraud = c.done('fraud_check');
      if (!fraud) return { toolCalls: [{ name: 'fraud_check', args: { order_id: id } }] };
      if (Number(fraud.result?.risk) >= 0.3) return { final: { decision: 'escalate', reason: `Fraud risk ${fraud.result.risk} is too high.` } };
      const last = c.last('issue_refund');
      const loadedAt = c.steps.findIndex((s) => s.tool === 'load_skill' && s.status === 'committed');
      const lastIdx = c.steps.map((s) => s.tool).lastIndexOf('issue_refund');
      if (last && last.status === 'blocked' && lastIdx > loadedAt) return { final: { decision: 'escalate', reason: `The refund was not allowed: ${last.message}` } };
      if (!c.done('issue_refund')) return { toolCalls: [{ name: 'issue_refund', args: { order_id: id, amount: Number(row.amount) } }] };
      return { final: { decision: 'approve', reason: `Refunded $${row.amount} for verified order ${id}.`, amount: Number(row.amount) } };
    },
  };
}
