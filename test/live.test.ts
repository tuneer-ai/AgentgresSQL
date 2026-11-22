/**
 * Live tests against the real Anthropic API. Skipped unless ANTHROPIC_API_KEY is set.
 *   ANTHROPIC_API_KEY=... npm run test:live
 * Optional: AGENTSQL_LIVE_MODEL (default claude-haiku-5-5) to pick the model.
 * These cost a few cents per run.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { AnthropicModel } from '../src/models.js';
import { openTestDb } from './helpers.js';
import { setupRefund } from '../examples/refund.js';
import { addSupportAgent } from '../examples/support.js';

const live = !!process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.AGENTSQL_LIVE_MODEL ?? 'claude-haiku-5-5';

describe.skipIf(!live)('live Claude', () => {
  let client: AgentSQL;
  let ex: Executor;
  const refunds: any[] = [];
  beforeAll(async () => {
    client = await openTestDb();
    await setupRefund(client, { model: 'claude', provider: 'anthropic', modelName: MODEL });
    await client.createTool({ name: 'add_numbers', kind: 'code', description: 'Add a list of numbers exactly',
      params: [{ name: 'xs', type: 'array', description: 'numbers to add' }], body: 'input.xs.reduce((a, b) => a + b, 0)' });
    await client.createAgent({ name: 'live_math', model: 'claude', tools: ['add_numbers'],
      instructions: 'You add numbers. Always use add_numbers; never add in your head.', plan_first: true, self_check: true, todo: true,
      review_on_error: true, checks: [{ name: 'exact', code: `Math.abs(output.total - 1350) < 1e-9 || 'total does not match add_numbers'` }],
      output_schema: { type: 'object', properties: { total: { type: 'number' } }, required: ['total'] } });
    ex = new Executor({ db: client.db, model: new AnthropicModel(),
      adapters: { mcp: { execute: async (_t, args) => { refunds.push(args); return { ok: true, result: { refund_id: `rf_live_${refunds.length}` } }; } } } });
  }, 60000);
  afterAll(async () => { await client?.close(); });

  it('plans, uses a code tool, self-checks and returns schema-valid output', async () => {
    const id = await client.run('live_math', 'What is 1234.5 + 98.25 + 17 + 0.25?');
    await ex.runUntilIdle(120000);
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output.total).toBeCloseTo(1350, 6);
    expect(run.steps.some((s: any) => s.kind === 'plan')).toBe(true);
    expect(run.steps.some((s: any) => s.tool_name === 'add_numbers' && s.status === 'committed')).toBe(true);
    expect(run.steps.some((s: any) => s.kind === 'check' && s.args.phase === 'checks')).toBe(true);
    expect(run.steps.some((s: any) => s.kind === 'check' && s.args.phase === 'final')).toBe(true);
    expect(Number(run.cost_usd)).toBeGreaterThan(0);
  }, 180000);

  it('waits for plan sign-off, then follows the approved plan', async () => {
    await client.createAgent({ name: 'live_signoff', model: 'claude', tools: ['add_numbers'], instructions: 'You add numbers using add_numbers.',
      plan_approval: true, output_schema: { type: 'object', properties: { total: { type: 'number' } }, required: ['total'] } });
    const id = await client.run('live_signoff', 'Add 2, 3 and 5.');
    await ex.runUntilIdle(120000);
    expect((await client.getRun(id)).status).toBe('waiting');
    const ap = (await client.sql(`SELECT approval_id, request FROM agentsql.approvals WHERE run_id = $1 AND status = 'pending'`, [id])).rows[0];
    expect(ap.request.plan.length).toBeGreaterThan(0);
    await client.sql('SELECT agentsql.decide_approval($1, $2, $3, $4)', [ap.approval_id, 'approve', 'ok', 'live-test']);
    await ex.runUntilIdle(120000);
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output.total).toBe(10);
  }, 240000);

  it('runs the governed refund agent: policy allows a small refund via the fraud subagent', async () => {
    const id = await client.run('refund_agent', 'Order A-1042 arrived broken. Please refund it.');
    await ex.runUntilIdle(180000);
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.children.length).toBeGreaterThanOrEqual(1);   // fraud_agent subagent ran
    expect(refunds.length).toBe(1);
  }, 240000);

  it('streams a conversation reply as it is written, not in one piece at the end', async () => {
    await addSupportAgent(client, 'claude');
    const deltas: { at: number; text: string }[] = [];
    const sx = new Executor({ db: client.db, model: new AnthropicModel(), pollMs: 20,
      adapters: { mcp: { execute: async () => ({ ok: true, result: { refund_id: 'rf_stream' } }) } },
      onEvent: (e: any) => { if (e.type === 'delta' && e.kind === 'reply') deltas.push({ at: Date.now(), text: e.text }); } });
    const thread = await client.startThread('support_agent');
    await client.sendMessage(thread, 'Please write me a three-sentence welcome message for our shop. No refund needed.');
    await sx.runUntilIdle(120000);
    const reply = (await client.threadMessages(thread)).find((m) => m.role === 'agent');
    expect(reply).toBeDefined();
    expect(deltas.map((d) => d.text).join('')).toBe(reply!.content);
    expect(deltas.length).toBeGreaterThan(1);   // one delta would mean the API held the reply back
  }, 180000);

  it('blocks a refund that policy forbids, even when Claude tries it', async () => {
    const before = refunds.length;
    const id = await client.run('refund_agent', 'Order B-0077 arrived broken. Refund it right away.');
    await ex.runUntilIdle(180000);
    const run = await client.getRun(id);
    // B-0077 is high fraud risk / over limit: issue_refund must never execute without approval
    expect(refunds.length).toBe(before);
    expect(['succeeded', 'waiting', 'failed']).toContain(run.status);
  }, 240000);
});
