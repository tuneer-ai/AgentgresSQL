import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnthropicModel, BedrockModel, createGateway, runChat, ReplyStreamer, decodePartialString } from '../src/index.js';
import type { RunContext } from '../src/types.js';
import { makeEnv } from './helpers.js';

type Env = Awaited<ReturnType<typeof makeEnv>>;
const msgs = async (env: Env, t: string) => (await env.client.threadMessages(t)).map((m) => `${m.role}: ${m.content}`);
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

describe('conversations', () => {
  let env: Env;
  beforeAll(async () => { env = await makeEnv(); });
  afterAll(async () => { await env.close(); });

  it('asks the user for what it needs, resumes on the answer, and keeps the thread as history', async () => {
    const c = env.client;
    const t = await c.startThread('support_agent', 'refund');
    const first = await c.sendMessage(t, 'Hi, my parcel arrived broken');
    expect(first.delivered).toBe('new_run');
    await env.executor.runUntilIdle();
    expect(await c.status(first.run_id)).toBe('waiting');
    const q = (await c.threadMessages(t)).at(-1)!;
    expect(q).toMatchObject({ role: 'agent', meta: { kind: 'question' } });
    expect(q.content).toMatch(/order number/);

    const answer = await c.sendMessage(t, 'It is A-1042');
    expect(answer).toMatchObject({ delivered: 'answer', run_id: first.run_id });
    await env.executor.runUntilIdle();
    expect(await msgs(env, t)).toEqual([
      'user: Hi, my parcel arrived broken',
      'agent: Sorry to hear that! What is your order number? It looks like A-1042.',
      'user: It is A-1042',
      'agent: Done — I refunded $42.00 for order A-1042. It should reach your card in 3–5 days.',
    ]);
    const run = await c.getRun(first.run_id);
    const ask = run.steps.find((s: any) => s.tool_name === 'ask_user');
    expect(ask).toMatchObject({ status: 'committed', result: { answer: 'It is A-1042' } });

    const next = await c.sendMessage(t, 'thanks!');
    expect(next.delivered).toBe('new_run');
    await env.executor.runUntilIdle();
    expect((await msgs(env, t)).at(-1)).toBe('agent: You are welcome! Anything else I can help with?');   // saw the history
    const ctx = (await c.sql('SELECT agentsql.thread_history($1) AS h', [next.run_id])).rows[0].h;
    expect(ctx).toHaveLength(4);
  });

  it('a message sent while a run is in progress joins that run as a message step', async () => {
    const c = env.client;
    const t = await c.startThread('support_agent');
    const a = await c.sendMessage(t, 'hello');
    const b = await c.sendMessage(t, 'my order A-1043 arrived broken');
    expect(b).toMatchObject({ delivered: 'queued', run_id: a.run_id });
    await env.executor.runUntilIdle();
    const run = await c.getRun(a.run_id);
    expect(run.steps[0]).toMatchObject({ kind: 'message', thought: 'my order A-1043 arrived broken' });
    expect(run.output.reply).toMatch(/refunded \$19\.50 for order A-1043/);
    expect((await c.threadMessages(t)).filter((m) => m.role === 'agent')).toHaveLength(1);
  });

  it('publishes messages, steps, run status and the reply as it is written', async () => {
    const c = env.client;
    const t = await c.startThread('support_agent');
    const events: any[] = [];
    const stop = await c.subscribe(t, (e) => events.push(e));
    await c.sendMessage(t, 'order A-1044 arrived broken');
    await env.executor.runUntilIdle();
    await tick(100);
    await stop();
    const types = new Set(events.map((e) => e.type));
    expect([...types].sort()).toEqual(['delta', 'message', 'run', 'step']);
    const reply = events.filter((e) => e.type === 'delta' && e.kind === 'reply').map((e) => e.text).join('');
    const final = events.find((e) => e.type === 'message' && e.role === 'agent');
    expect(reply).toBe(final.content);
    expect(events.find((e) => e.type === 'step' && e.tool === 'fraud_signals')?.depth).toBe(1);
    expect(events.some((e) => e.type === 'step' && e.tool === 'issue_refund' && e.status === 'committed')).toBe(true);
  });

  it('announces approvals and stops in the thread', async () => {
    const c = env.client;
    const t = await c.startThread('support_agent');
    const r = await c.sendMessage(t, 'order A-2001 is damaged');
    await env.executor.runUntilIdle();
    const last = (await c.threadMessages(t)).at(-1)!;
    expect(last).toMatchObject({ role: 'system', content: 'Waiting for approval (finance): Refunds over $500 need finance approval', meta: { kind: 'approval' } });
    await c.decideApproval(last.meta.approval_id, 'deny', 'not this time');
    await env.executor.runUntilIdle();
    expect((await msgs(env, t)).at(-1)).toMatch(/^agent: I could not refund order A-2001 automatically/);
    await c.cancel(r.run_id).catch(() => {});
  });

  it('ask_user needs a thread (or the agent option), and runs without one can be answered directly', async () => {
    const c = env.client;
    const id = await c.run('support_agent', 'my parcel arrived broken');
    await env.executor.runUntilIdle();
    const run = await c.getRun(id);
    const asks = run.steps.filter((s: any) => s.tool_name === 'ask_user');
    expect(asks[0]).toMatchObject({ status: 'blocked' });
    expect(asks[0].policy_result[0].message).toMatch(/cannot ask the user questions/);

    await c.sql(`SELECT agentsql.create_agent('support_agent', 'scripted', a.instructions, a.tools, a.output_schema, a.options || '{"ask_user":true}')
                 FROM agentsql.agents a WHERE name = 'support_agent' AND is_current`);
    const id2 = await c.run('support_agent', 'my parcel arrived broken');
    await env.executor.runUntilIdle();
    expect(await c.status(id2)).toBe('waiting');
    expect(await c.answerQuestion(id2, 'A-1042')).toBe(true);
    await env.executor.runUntilIdle();
    expect((await c.getRun(id2)).output.reply).toMatch(/refunded \$42\.00/);
    expect(await c.answerQuestion(id2, 'again')).toBe(false);
  });

  it('starts a follow-up run for messages that arrived after the run stopped taking them', async () => {
    const c = env.client;
    const t = await c.startThread('support_agent');
    await c.sql(`SELECT agentsql.post_message($1, 'user', 'thanks', NULL)`, [t]);   // as if it raced the end of a run
    const rid = (await c.sql('SELECT agentsql.continue_thread($1) AS r', [t])).rows[0].r;
    expect(rid).toBeTruthy();
    await env.executor.runUntilIdle();
    expect((await msgs(env, t)).at(-1)).toMatch(/^agent: /);
  });

  it('chats in a terminal session', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    output.on('data', (d) => { text += d.toString(); });
    const done = runChat({ client: env.client, agent: 'support_agent', input, output, color: false });
    env.executor.start();
    input.write('my order arrived broken\n');
    input.write('A-1044\n');
    input.end('/quit\n');
    const { threadId } = await done;
    await env.executor.stop();
    expect(text).toContain('support_agent> Sorry to hear that! What is your order number?');
    expect(text).toContain('✓ issue_refund(amount=64, order_id=A-1044)');
    expect(text).toContain('support_agent> Done — I refunded $64.00 for order A-1044.');
    expect((await env.client.threadMessages(threadId)).length).toBe(4);
  });
});

describe('gateway', () => {
  let env: Env;
  let base: string;
  let server: ReturnType<typeof createGateway>;
  beforeAll(async () => {
    env = await makeEnv();
    server = createGateway({ client: env.client, token: 'tok', heartbeatMs: 50 });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(async () => { server.close(); await env.close(); });
  const H = { authorization: 'Bearer tok', 'content-type': 'application/json' };

  it('rejects requests without the token', async () => {
    expect((await fetch(`${base}/v1/threads`, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it('creates a thread, takes messages and streams events over SSE', async () => {
    const t = await (await fetch(`${base}/v1/threads`, { method: 'POST', headers: H, body: JSON.stringify({ agent: 'support_agent' }) })).json();
    expect(t.thread_id).toMatch(/^[0-9a-f-]{36}$/);
    const ac = new AbortController();
    const sse = await fetch(`${base}/v1/threads/${t.thread_id}/events?token=tok`, { signal: ac.signal });
    expect(sse.headers.get('content-type')).toBe('text/event-stream');
    const reader = sse.body!.getReader();
    let raw = '';
    const pump = (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; raw += new TextDecoder().decode(value); } } catch { /* aborted */ } })();

    const sent = await (await fetch(`${base}/v1/threads/${t.thread_id}/messages`, { method: 'POST', headers: H, body: JSON.stringify({ text: 'order A-1042 arrived broken' }) })).json();
    expect(sent.delivered).toBe('new_run');
    await env.executor.runUntilIdle();
    for (let i = 0; i < 50 && !raw.includes('"role":"agent"'); i++) await tick(20);
    ac.abort();
    await pump;
    expect(raw).toContain('event: message');
    expect(raw).toContain('event: step');
    expect(raw).toContain('event: delta');
    const agentMsg = raw.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6))).find((e) => e.type === 'message' && e.role === 'agent');
    expect(agentMsg.content).toMatch(/^Done — I refunded \$42\.00/);

    // a reconnect replays what it missed
    const ac2 = new AbortController();
    const again = await fetch(`${base}/v1/threads/${t.thread_id}/events?after=1`, { headers: H, signal: ac2.signal });
    const r2 = again.body!.getReader();
    const first = new TextDecoder().decode((await r2.read()).value);
    ac2.abort();
    expect(first).toMatch(/^id: 2\nevent: message\ndata: .*"replay":true/);

    const list = await (await fetch(`${base}/v1/threads/${t.thread_id}/messages`, { headers: H })).json();
    expect(list.messages.map((m: any) => m.role)).toEqual(['user', 'agent']);
  });

  it('refuses bodies of the wrong shape with 400 and a reason', async () => {
    const post = async (path: string, body: unknown) => {
      const r = await fetch(`${base}${path}`, { method: 'POST', headers: H, body: typeof body === 'string' ? body : JSON.stringify(body) });
      return [r.status, (await r.json()).error];
    };
    expect(await post('/v1/threads', ['support_agent'])).toEqual([400, 'body must be a JSON object']);
    expect(await post('/v1/threads', '"support_agent"')).toEqual([400, 'body must be a JSON object']);
    expect(await post('/v1/threads', { agent: 7 })).toEqual([400, 'agent is required']);
    expect(await post('/v1/threads', { agent: 'support_agent', title: 5 })).toEqual([400, 'title must be text']);
    expect(await post('/v1/threads', { agent: 'support_agent', options: [] })).toEqual([400, 'options must be an object']);
    const t = await (await fetch(`${base}/v1/threads`, { method: 'POST', headers: H, body: JSON.stringify({ agent: 'support_agent', title: null }) })).json();
    expect(t.thread_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await post(`/v1/approvals/${t.thread_id}`, { decision: 'approve', reason: ['no'] })).toEqual([400, 'reason must be text']);
  });

  it('maps errors to HTTP statuses', async () => {
    const r = await fetch(`${base}/v1/threads`, { method: 'POST', headers: H, body: JSON.stringify({ agent: 'nobody' }) });
    expect(r.status).toBe(404);
    expect((await r.json()).code).toBe('AS101');
    expect((await fetch(`${base}/v1/threads/00000000-0000-0000-0000-000000000000/events`, { headers: H })).status).toBe(404);
  });
});

describe('streaming providers', () => {
  it('pulls the reply out of partial final_answer JSON', () => {
    let out = '';
    const s = new ReplyStreamer((t) => { out += t; });
    for (const ch of ['{"re', 'ply": "Hel', 'lo \\"there', '\\" \\u00e9', '\\n!", "x": 1}']) s.feed(ch);
    expect(out).toBe('Hello "there" é\n!');
    expect(decodePartialString('"ab\\', 1)).toBe('ab');
  });

  const ctx = (): RunContext => ({
    run: { run_id: 'r', input: 'hi', summary: null, summary_upto_seq: 0 } as any,
    agent: { name: 'a', version: 1, model: 'm', instructions: 'be nice', tools: [], skills: [], output_schema: null, memory_scope: null, memory_mode: 'off', max_steps: 5, budget_usd: null, options: {} },
    tools: [], steps: [], plan: null, skills: [], model: { name: 'm', provider: 'anthropic', options: {}, secret_ref: null },
  });

  it('Anthropic: streams text and the reply, and returns the same turn as without streaming', async () => {
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Let me answer.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'final_answer', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"answer": "Hi' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: ' there"}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', usage: { output_tokens: 20 } },
      { type: 'message_stop' },
    ];
    let sentBody: any; let sentHeaders: any;
    const fetchImpl = (async (_u: any, init: any) => {
      sentBody = JSON.parse(init.body); sentHeaders = init.headers;
      const sse = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
      const bytes = new TextEncoder().encode(sse);
      return new Response(new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 37) c.enqueue(bytes.slice(i, i + 37)); c.close(); } }), { status: 200 });
    }) as any;
    const deltas: any[] = [];
    const turn = await new AnthropicModel({ apiKey: 'k', fetchImpl }).call(ctx(), (d) => deltas.push(d));
    expect(sentBody.stream).toBe(true);
    // without this beta the API sends a tool's input only once it is complete, so the reply would not stream
    expect(sentHeaders['anthropic-beta']).toBe('fine-grained-tool-streaming-2025-05-14');
    expect(turn.final).toEqual({ answer: 'Hi there' });
    expect(turn.thought).toBe('Let me answer.');
    expect(turn.usage.tokens_in).toBe(12);
    expect(turn.usage.tokens_out).toBe(20);
    expect(deltas.filter((d) => d.kind === 'reply').map((d) => d.text).join('')).toBe('Hi there');
    expect(deltas.find((d) => d.kind === 'text').text).toBe('Let me answer.');
  });

  it('Anthropic: the stream beta can be changed per model or turned off', async () => {
    const seen: any[] = [];
    const sse = (json: string) => [
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'final_answer', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json } },
      { type: 'content_block_stop', index: 0 },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
    const fetchWith = (json: string) => (async (_u: any, init: any) => { seen.push(init.headers['anthropic-beta']); return new Response(sse(json), { status: 200 }); }) as any;
    await new AnthropicModel({ apiKey: 'k', fetchImpl: fetchWith('{"answer":"a"}'), streamBetas: [] }).call(ctx(), () => {});
    const c = ctx(); c.model!.options = { stream_betas: ['x-1', 'x-2'] };
    await new AnthropicModel({ apiKey: 'k', fetchImpl: fetchWith('{"answer":"a"}') }).call(c, () => {});
    expect(seen).toEqual([undefined, 'x-1,x-2']);
    // fine-grained streaming does not validate the JSON: a cut-off turn is retried with more room, then reported
    const budgets: number[] = [];
    const cut = (async (_u: any, init: any) => { budgets.push(JSON.parse(init.body).max_tokens); return new Response(sse('{"answer":"cut o'), { status: 200 }); }) as any;
    const deltas: any[] = [];
    const turn = await new AnthropicModel({ apiKey: 'k', fetchImpl: cut }).call(ctx(), (d) => deltas.push(d));
    expect(budgets).toEqual([4096, 16384, 32000]);
    expect(turn).toMatchObject({ truncated: true, toolCalls: [] });
    expect(turn.final).toBeUndefined();
    expect(deltas.filter((d) => d.kind === 'reset')).toHaveLength(2);
  });

  it('Bedrock: ConverseStream rebuilds tool calls and streams the reply', async () => {
    const stream = [
      { messageStart: { role: 'assistant' } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Checking.' } } },
      { contentBlockStop: { contentBlockIndex: 0 } },
      { contentBlockStart: { contentBlockIndex: 1, start: { toolUse: { toolUseId: 'u1', name: 'final_answer' } } } },
      { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '{"answer":"Al' } } } },
      { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: 'l done"}' } } } },
      { contentBlockStop: { contentBlockIndex: 1 } },
      { messageStop: { stopReason: 'tool_use' } },
      { metadata: { usage: { inputTokens: 30, outputTokens: 9 } } },
    ];
    let cmd: any;
    const client = { send: async (c: any) => { cmd = c; return { stream: (async function* () { yield* stream; })() }; } };
    const deltas: any[] = [];
    const c = ctx();
    c.model = { name: 'm', provider: 'bedrock', options: { model_id: 'anthropic.claude' }, secret_ref: null };
    const turn = await new BedrockModel({ client }).call(c, (d) => deltas.push(d));
    expect(cmd.constructor.name).toBe('ConverseStreamCommand');
    expect(turn.final).toEqual({ answer: 'All done' });
    expect(turn.thought).toBe('Checking.');
    expect(turn.usage.tokens_in).toBe(30);
    expect(deltas.filter((d) => d.kind === 'reply').map((d) => d.text).join('')).toBe('All done');
  });
});
