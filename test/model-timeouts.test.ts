// A model provider that accepts a request and then never answers, or stops mid-stream, used to hold the run
// forever (its executor kept renewing the lease; a parent waiting on it only found out at its deadline).
// Requests now have time limits, and a timed-out request is a transient error, retried like a 529.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { AnthropicModel, BedrockModel, ModelCallError, isTransientModelError, modelTimeouts } from '../src/models.js';
import type { RunContext } from '../src/types.js';

const ctx = (options: Record<string, any>): RunContext => ({
  run: { run_id: 'r', input: 'hi', summary: null, summary_upto_seq: 0 } as any,
  agent: { name: 'a', version: 1, model: 'm', instructions: 'x', tools: [], skills: [], output_schema: null, memory_scope: null, memory_mode: 'off', max_steps: 5, budget_usd: null, options: {} } as any,
  tools: [], steps: [], plan: null, skills: [], model: { name: 'deepseek', provider: 'anthropic', options: { name: 'm', tool_choice: 'auto', ...options }, secret_ref: null } as any,
} as any);
/** A fetch that never answers, until the request is aborted. */
const silent = (calls: { n: number }) => ((_u: string, init: any) => { calls.n++; return new Promise((_, rej) => init.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))); }) as any;
const reply = { content: [{ type: 'text', text: 'Hello!' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };

describe('model requests have time limits', () => {
  it('defaults: 5 min a request, 2 min to start a stream, 2 min of silence in one', () => {
    expect(modelTimeouts()).toEqual({ request: 300000, connect: 120000, idle: 120000 });
    expect(modelTimeouts({ request_timeout_ms: 1000, stream_idle_timeout_ms: '2000', connect_timeout_ms: -1 })).toEqual({ request: 1000, connect: 120000, idle: 2000 });
  });

  it('a request that never answers fails as transient after request_timeout_ms, and is retried', async () => {
    const calls = { n: 0 };
    const m = new AnthropicModel({ apiKey: 'k', fetchImpl: silent(calls), maxRetries: 1 });
    const t0 = Date.now();
    const err = await m.call(ctx({ request_timeout_ms: 60 })).catch((e) => e);
    expect(err).toBeInstanceOf(ModelCallError);
    expect(err.message).toBe('model deepseek: no response within 0 s');
    expect(isTransientModelError(err)).toBe(true);
    expect(calls.n).toBe(2);                      // tried, and retried once
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('a stream that never starts, or goes quiet partway, fails as transient', async () => {
    const calls = { n: 0 };
    const neverStarts = new AnthropicModel({ apiKey: 'k', fetchImpl: silent(calls), maxRetries: 0 });
    const e1 = await neverStarts.call(ctx({ connect_timeout_ms: 60 }), () => {}).catch((e) => e);
    expect(e1).toMatchObject({ name: 'ModelCallError', transient: true, message: 'model deepseek: no response within 0 s' });

    const enc = new TextEncoder();
    const goesQuiet = (async () => new Response(new ReadableStream({ start(c) {
      c.enqueue(enc.encode('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3}}}\n\n'));
      c.enqueue(enc.encode('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'));
      // ... and then nothing, with the connection left open
    } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as any;
    const quiet = new AnthropicModel({ apiKey: 'k', fetchImpl: goesQuiet, maxRetries: 0 });
    const t0 = Date.now();
    const e2 = await quiet.call(ctx({ stream_idle_timeout_ms: 80 }), () => {}).catch((e) => e);
    expect(e2).toMatchObject({ name: 'ModelCallError', transient: true, message: 'model deepseek: the stream sent nothing for 0 s (stream_idle_timeout_ms)' });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('an answer within the limits is unaffected', async () => {
    const m = new AnthropicModel({ apiKey: 'k', fetchImpl: (async () => new Response(JSON.stringify(reply), { status: 200 })) as any, maxRetries: 0 });
    expect((await m.call(ctx({ request_timeout_ms: 5000 }))).final).toEqual({ answer: 'Hello!' });
  });

  it('Bedrock requests are aborted at request_timeout_ms too', async () => {
    let signal: AbortSignal | undefined;
    const client = { send: (_c: any, o?: { abortSignal?: AbortSignal }) => { signal = o?.abortSignal; return new Promise((_, rej) => o?.abortSignal?.addEventListener('abort', () => rej(new Error('Request aborted')))); } };
    const m = new BedrockModel({ client });
    const c = ctx({ request_timeout_ms: 60 }); (c as any).model = { ...c.model, provider: 'bedrock', options: { model_id: 'deepseek.r1', request_timeout_ms: 60, tool_choice: 'auto' } };
    const err = await m.call(c).catch((e) => e);
    expect(signal?.aborted).toBe(true);
    expect(err).toMatchObject({ name: 'ModelCallError', transient: true, message: 'Bedrock: no response within 0 s' });
  });
});

describe('a subagent ends before its parent', () => {
  it("a child's deadline is at least 2 minutes before its parent's, so the parent gets a turn to answer", async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await c.createAgent({ name: 'parent', model: 'scripted', instructions: 'x', tools: [], timeout: '30 minutes' } as any);
    await c.createAgent({ name: 'slow_child', model: 'scripted', instructions: 'x', tools: [], timeout: '2 hours' } as any);
    await c.createAgent({ name: 'quick_child', model: 'scripted', instructions: 'x', tools: [], timeout: '5 minutes' } as any);
    const p = await c.run('parent', 'go');
    const start = async (agent: string) => (await c.sql(`SELECT agentsql.start_run($1::text, '"x"'::jsonb, jsonb_build_object('parent_run_id', $2::text), 'tester') AS id`, [agent, p])).rows[0].id;
    const dl = async (id: string) => (await c.sql(`SELECT extract(epoch FROM deadline_at)::float8 AS d FROM agentsql.runs WHERE run_id = $1`, [id])).rows[0].d as number;
    const parent = await dl(p);
    expect(parent - await dl(await start('slow_child'))).toBeCloseTo(120, -1);       // capped: 2 minutes before the parent
    const quick = await dl(await start('quick_child'));
    expect(parent - quick).toBeGreaterThan(20 * 60);                                   // its own 5 minutes, well inside
    // a run with no parent keeps its own timeout
    expect((await dl(await c.run('slow_child', 'alone'))) - Date.now() / 1000).toBeGreaterThan(110 * 60);
    await c.close();
  }, 60000);
});
