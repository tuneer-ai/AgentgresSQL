/**
 * Live tests against the real Anthropic API. Skipped unless ANTHROPIC_API_KEY is set.
 *   ANTHROPIC_API_KEY=... npm run test:live
 * Optional: AGENTSQL_LIVE_MODEL (default claude-haiku-5-5) to pick the model.
 * These cost a few cents per run.
 */
import http from 'node:http';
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

/** Recovery with a real model: tools that fail the way real services do. */
describe.skipIf(!live)('live recovery', () => {
  let client: AgentSQL;
  let ex: Executor;
  let server: http.Server;
  const refreshed = new Set<string>();
  beforeAll(async () => {
    client = await openTestDb();
    server = http.createServer((req, res) => {
      let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
        const r = JSON.parse(b || '{}');
        const send = (v: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
        if (req.url === '/refresh') { refreshed.add(r.run_id); return send({ result: { session: 'renewed' } }); }
        if (req.url === '/invoice') return send(refreshed.has(r.run_id)
          ? { result: { invoice_id: r.args.invoice_id, status: 'overdue', total: 1840 } }
          : { error: { message: '401 session expired. Call refresh_session, then retry the request.', retryable: false } });
        if (req.url === '/status') { res.writeHead(503); return res.end('upstream unavailable'); }
        res.writeHead(404); res.end();
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    await client.createModel('claude', 'anthropic', { name: MODEL });
    await client.createModel('claude_short', 'anthropic', { name: MODEL, max_tokens: 120 });
    await client.createTool({ name: 'refresh_session', kind: 'function', description: 'Renew the billing API session', params: [], target: { http: { url: `${base}/refresh` } } });
    await client.createTool({ name: 'get_invoice', kind: 'function', description: 'Fetch an invoice', params: [{ name: 'invoice_id', type: 'string' }], target: { http: { url: `${base}/invoice` } } });
    await client.createTool({ name: 'payments_status', kind: 'function', description: 'Health of the payments API', params: [], target: { http: { url: `${base}/status` } }, retry: { max_attempts: 2, base_ms: 50 } });
    const answer = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
    const instructions = 'Use the tools. When a tool fails, read the error and fix the call or take the missing step; do not make up results.';
    await client.createAgent({ name: 'ops_live', model: 'claude', tools: ['refresh_session', 'get_invoice', 'payments_status'], instructions, output_schema: answer, max_steps: 12 });
    await client.createAgent({ name: 'short_live', model: 'claude_short', tools: [], instructions: 'Answer the question.', output_schema: answer, max_steps: 6 });
    ex = new Executor({ db: client.db, model: new AnthropicModel(), pollMs: 20 });
  }, 60000);
  afterAll(async () => { server?.close(); await client?.close(); });

  it('takes the step an error asks for, then retries', async () => {
    const id = await client.run('ops_live', 'What is the status of invoice INV-2207?');
    await ex.runUntilIdle(180000);
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output.answer).toMatch(/overdue/i);
    const tools = run.steps.filter((s: any) => s.tool_name).map((s: any) => `${s.tool_name}:${s.status}`);
    expect(tools).toContain('refresh_session:committed');
    expect(tools).toContain('get_invoice:committed');
  }, 240000);

  it('stops calling a service that keeps failing and reports it', async () => {
    const id = await client.run('ops_live', 'Is the payments API healthy right now?');
    await ex.runUntilIdle(180000);
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.steps.filter((s: any) => s.tool_name === 'payments_status').length).toBeLessThanOrEqual(4);
    expect(run.model_calls).toBeLessThanOrEqual(6);
  }, 240000);

  it('recovers from an answer cut off by max_tokens', async () => {
    const id = await client.run('short_live', 'Explain in about 300 words how TCP congestion control works.');
    await ex.runUntilIdle(180000);
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output.answer.length).toBeGreaterThan(400);
  }, 240000);
});
