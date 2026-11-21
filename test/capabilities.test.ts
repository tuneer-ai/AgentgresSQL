import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { AnthropicModel, ScriptedModel, providerRegistry, type ScriptSet } from '../src/models.js';
import { openTestDb } from './helpers.js';
import { refundScripts, setupRefund } from '../examples/refund.js';

let client: AgentSQL;
let server: http.Server;
let port = 0;
beforeAll(async () => {
  server = http.createServer((req, res) => setTimeout(() => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ path: req.url })); }, 300));
  await new Promise<void>((r) => server.listen(0, () => r()));
  port = (server.address() as any).port;
  client = await openTestDb();
  await setupRefund(client);   // tables, fraud_agent, fraud_check tool
  await client.createModel('scripted', 'scripted');
  await client.createTool({ name: 'lookup', kind: 'sql', description: 'Look something up', params: [{ name: 'q', type: 'string' }],
    body: `SELECT :q AS q, repeat('detail ', 60) AS detail` });
}, 60000);
afterAll(async () => { server.close(); await client.close(); });

const kinds = (run: any) => run.steps.map((s: any) => s.kind);

describe('context compaction', () => {
  it('summarizes older steps once the context passes the budget, and keeps going', async () => {
    await client.createAgent({ name: 'long_agent', model: 'scripted', tools: ['lookup'], instructions: 'Look up eight things.',
      compact_at_tokens: 1500, history_window: 2, max_steps: 30 });
    const n = (c: any) => c.steps.filter((s: any) => s.tool === 'lookup' && s.status === 'committed').length;
    const ex = new Executor({ db: client.db, model: new ScriptedModel({
      long_agent: {
        act: (c) => n(c) < 8 ? { toolCalls: [{ name: 'lookup', args: { q: `item ${n(c) + 1}` } }] } : { final: { answer: `looked up ${n(c)} items` } },
        summarize: (_c, text) => `Done so far: ${(text.match(/lookup\(/g) ?? []).length} lookups.`,
      },
    }) });
    const id = await client.run('long_agent', 'Look up eight things');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output.answer).toBe('looked up 8 items');
    const compactions = run.steps.filter((s: any) => s.kind === 'compaction');
    expect(compactions.length).toBeGreaterThanOrEqual(1);
    expect(run.summary_upto_seq).toBeGreaterThan(0);
    expect(run.summary).toMatch(/Done so far/);
    // full history is still recorded
    expect(run.steps.filter((s: any) => s.tool_name === 'lookup')).toHaveLength(8);
  });
});

describe('planning and self-check', () => {
  it('plans first, catches a wrong answer in self-check, and revises', async () => {
    await client.createAgent({ name: 'checked_agent', model: 'scripted', tools: ['lookup'], instructions: 'Answer using lookup.',
      plan_first: true, self_check: true, max_checks: 2, output_schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] } });
    const script: ScriptSet = {
      plan: () => '1. look up the value 2. answer with it',
      act: (c) => {
        if (!c.done('lookup')) return { toolCalls: [{ name: 'lookup', args: { q: 'the value' } }] };
        return { final: { answer: c.revision ? 'the value' : 'a guess' } };
      },
      review: (_c, out) => out.answer === 'the value'
        ? { verdict: 'approve', reason: 'Matches the lookup result.' }
        : { verdict: 'revise', reason: 'The answer does not use the lookup result.' },
    };
    const ex = new Executor({ db: client.db, model: new ScriptedModel({ checked_agent: script }) });
    const id = await client.run('checked_agent', 'What is the value?');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output.answer).toBe('the value');
    expect(kinds(run)).toEqual(['plan', 'tool', 'check', 'check', 'output']);
    expect(run.steps[0].thought).toContain('look up the value');
    expect(run.steps[2].args.verdict).toBe('revise');
    expect(run.steps[3].args.verdict).toBe('approve');
    expect(run.model_calls).toBe(6);   // plan, lookup, wrong final, review, right final, review
  });

  it('skips the planning call when memory has an identical plan', async () => {
    const ex = new Executor({ db: client.db, model: new ScriptedModel(refundScripts()),
      adapters: { mcp: { execute: async () => ({ ok: true, result: { refund_id: 'rf_test' } }) } } });
    const a = await client.run('refund_agent', 'Order A-1042 arrived broken');
    await ex.runUntilIdle();
    const b = await client.run('refund_agent', 'Order A-1043 arrived broken');
    await ex.runUntilIdle();
    const ra = await client.getRun(a); const rb = await client.getRun(b);
    expect(ra.steps[0].args.source).toBe('model');
    expect(rb.plan_source).toBe('identical');
    expect(rb.steps[0].kind).toBe('plan');
    expect(rb.steps[0].args.source).toBe('memory');
    expect(rb.steps[0].thought).toBe('[ ] get_order(order_id ← request)\n[ ] fraud_check(order_id ← request)\n'
      + '[ ] issue_refund(amount ← get_order 0.amount, order_id ← request)\n[ ] answer with decision = "approve"');
    expect(rb.model_calls).toBe(ra.model_calls - 1);
  });
});

describe('code tools (QuickJS sandbox)', () => {
  it('runs fixed and model-written JavaScript in isolation, with time limits', async () => {
    await client.createTool({ name: 'calc', kind: 'code', description: 'Multiply a by b', params: [{ name: 'a', type: 'number' }, { name: 'b', type: 'number' }],
      body: 'console.log("multiplying"); input.a * input.b', sandbox: { language: 'javascript', timeout_ms: 500 } });
    await client.createTool({ name: 'run_js', kind: 'code', description: 'Run JavaScript; `input` holds the input; the last expression is the result',
      params: [{ name: 'code', type: 'string' }, { name: 'input', type: 'object', required: false }], sandbox: { timeout_ms: 300, memory_mb: 16 } });
    await client.createAgent({ name: 'coder', model: 'scripted', tools: ['calc', 'run_js'], instructions: 'Compute.' });
    const ex = new Executor({ db: client.db, model: new ScriptedModel({
      coder: (c) => c.steps.some((s) => s.kind === 'tool') ? { final: { answer: 'done' } } : { toolCalls: [
        { name: 'calc', args: { a: 6, b: 7 } },
        { name: 'run_js', args: { code: 'input.xs.map(x => x * 2).reduce((a, b) => a + b, 0)', input: { xs: [1, 2, 3] } } },
        { name: 'run_js', args: { code: '[typeof require, typeof process, typeof fetch, typeof XMLHttpRequest].join(",")' } },
        { name: 'run_js', args: { code: 'while (true) {}' } },
      ] },
    }) });
    const id = await client.run('coder', 'compute');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    const byArgs = run.steps.filter((s: any) => s.kind === 'tool');
    expect(byArgs[0].result).toEqual({ value: 42, logs: ['"multiplying"'] });
    expect(byArgs[1].result.value).toBe(12);
    expect(byArgs[2].result.value).toBe('undefined,undefined,undefined,undefined');
    expect(byArgs[3].status).toBe('failed');
    expect(byArgs[3].error.class).toBe('timeout');
    expect(run.status).toBe('succeeded');
  });
});

describe('parallel tool calls and subagents', () => {
  it('runs the tool calls of one turn concurrently', async () => {
    await client.createTool({ name: 'slow_api', kind: 'http', description: 'Slow API', params: [{ name: 'n', type: 'string' }],
      target: { method: 'GET', url: `http://127.0.0.1:${port}/slow/{{n}}` } });
    await client.createAgent({ name: 'fanout_agent', model: 'scripted', tools: ['slow_api'], instructions: 'Call three APIs.' });
    const ex = new Executor({ db: client.db, model: new ScriptedModel({
      fanout_agent: (c) => c.done('slow_api') ? { final: { answer: 'ok' } }
        : { toolCalls: ['a', 'b', 'c'].map((n) => ({ name: 'slow_api', args: { n } })) },
    }) });
    const id = await client.run('fanout_agent', 'go');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    const calls = run.steps.filter((s: any) => s.tool_name === 'slow_api');
    expect(calls).toHaveLength(3);
    const starts = calls.map((s: any) => Date.parse(s.started_at));
    const ends = calls.map((s: any) => Date.parse(s.ended_at));
    expect(Math.max(...starts)).toBeLessThan(Math.min(...ends));   // all three were in flight at once
    expect(Math.max(...ends) - Math.min(...starts)).toBeLessThan(800);
  });

  it('starts several subagents in one turn and resumes when all finish', async () => {
    await client.createAgent({ name: 'multi_fraud', model: 'scripted', tools: ['fraud_check'], instructions: 'Check two orders.' });
    const scripts = refundScripts() as any;
    const ex = new Executor({ db: client.db, model: new ScriptedModel({
      fraud_agent: scripts.fraud_agent,
      multi_fraud: (c) => c.steps.some((s) => s.tool === 'fraud_check' && s.status === 'committed')
        ? { final: { answer: c.steps.filter((s) => s.tool === 'fraud_check').map((s) => s.result.risk).join(',') } }
        : { toolCalls: [{ name: 'fraud_check', args: { order_id: 'A-1042' } }, { name: 'fraud_check', args: { order_id: 'B-0077' } }] },
    }) });
    const id = await client.run('multi_fraud', 'check both');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.children).toHaveLength(2);
    expect(run.steps.filter((s: any) => s.tool_name === 'fraud_check' && s.status === 'committed')).toHaveLength(2);
    expect(run.output.answer).toBe('0.05,1');
  });
});

describe('Anthropic provider: planning, self-check and compaction requests', () => {
  it('sends separate plan, review and summary requests and parses their replies', async () => {
    const reqs: any[] = [];
    let lookups = 0;
    const fakeFetch = (async (_u: string, init: any) => {
      const body = JSON.parse(init.body);
      reqs.push(body);
      let reply: any;
      if (!body.tools) {
        const sys = body.system as string;
        if (sys.includes('numbered plan')) reply = { content: [{ type: 'text', text: '1. lookup 2. answer' }] };
        else if (sys.includes('checking a proposed final answer')) reply = { content: [{ type: 'text', text: 'Sure. {"verdict":"approve","reason":"fine"}' }] };
        else reply = { content: [{ type: 'text', text: 'Summary: several lookups done.' }] };
      } else if (lookups < 5) {
        lookups++;
        reply = { content: [{ type: 'tool_use', id: `t${lookups}`, name: 'lookup', input: { q: `x${lookups}` } }] };
      } else {
        reply = { content: [{ type: 'tool_use', id: 'f', name: 'final_answer', input: { answer: 'all done' } }] };
      }
      return new Response(JSON.stringify({ ...reply, usage: { input_tokens: 100, output_tokens: 10 } }), { status: 200 });
    }) as any;
    await client.createModel('claude-fake', 'anthropic', { name: 'claude-sonnet-5-5' }, 'env:FAKE_KEY');
    process.env.FAKE_KEY = 'k';
    await client.createAgent({ name: 'claude_long', model: 'claude-fake', tools: ['lookup'], instructions: 'Be thorough.',
      plan_first: true, self_check: true, compact_at_tokens: 700, history_window: 2,
      output_schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] } });
    const ex = new Executor({ db: client.db, model: providerRegistry({ anthropic: new AnthropicModel({ fetchImpl: fakeFetch }), scripted: new ScriptedModel({}) }) });
    const id = await client.run('claude_long', 'Do five lookups');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    const plain = reqs.filter((r) => !r.tools);
    expect(plain.some((r) => r.system.includes('numbered plan'))).toBe(true);
    expect(plain.some((r) => r.system.includes('Summarize the earlier steps'))).toBe(true);
    expect(plain.some((r) => r.system.includes('checking a proposed final answer'))).toBe(true);
    const acts = reqs.filter((r) => r.tools);
    const lastAct = acts.at(-1);
    expect(JSON.stringify(lastAct.messages[0])).toContain('Summary of earlier work');
    expect(JSON.stringify(lastAct.messages[0])).toContain('Your to-do list');
    expect(lastAct.messages.length).toBeLessThan(1 + 2 * 5);   // older turns were compacted away
    expect(kinds(run)).toContain('compaction');
    expect(run.steps.find((s: any) => s.kind === 'check').args.verdict).toBe('approve');
  });
});
