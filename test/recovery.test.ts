/**
 * Recovery paths found by live testing with a real model: a tool that keeps failing, running out of
 * steps, answers cut off by max_tokens, final_answer sent with other tool calls, passing model errors,
 * and tool adapters that throw.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { AnthropicModel, ModelCallError, ScriptedModel, buildMessages, isTransientModelError, type Script } from '../src/models.js';
import type { ModelProvider, ModelTurn, RunContext } from '../src/types.js';
import { openTestDb } from './helpers.js';

let client: AgentSQL;
let calls = 0;

beforeAll(async () => {
  client = await openTestDb();
  await client.createModel('scripted', 'scripted');
  // code tools that fail the same way every time, or until something else has run
  await client.createTool({ name: 'status_api', kind: 'code', description: 'x', params: [], body: 'throw new Error("HTTP 503: upstream unavailable")' });
  await client.createTool({ name: 'ok_tool', kind: 'code', description: 'x', params: [], body: '({ ok: true })' });
  await client.createTool({ name: 'echo', kind: 'code', description: 'x', params: [{ name: 'x', type: 'number' }], body: 'input.x' });
}, 60000);
afterAll(async () => { await client.close(); });

async function run(name: string, tools: string[], script: Script, opts: { max_steps?: number; max_repeated_failures?: number } = {}, exOpts: any = {}) {
  await client.createAgent({ name, model: 'scripted', tools, instructions: 'x', max_steps: opts.max_steps ?? 12,
    ...(opts.max_repeated_failures !== undefined ? { max_repeated_failures: opts.max_repeated_failures } : {}) });
  const ex = new Executor({ db: client.db, model: new ScriptedModel({ [name]: script }), ...exOpts });
  const id = await client.run(name, 'go');
  await ex.runUntilIdle(60000);
  await ex.stop();
  return client.getRun(id);
}

describe('a tool that keeps failing', () => {
  it('is blocked after three identical failures in a row, and the model is told to finish', async () => {
    const r = await run('outage_agent', ['status_api'], (c) => {
      const blocked = c.steps.find((s) => s.status === 'blocked');
      return blocked ? { final: { answer: `status_api is failing: ${blocked.message}` } } : { toolCalls: [{ name: 'status_api', args: {} }] };
    });
    const st = r.steps.filter((s: any) => s.tool_name === 'status_api').map((s: any) => s.status);
    expect(st).toEqual(['failed', 'failed', 'failed', 'blocked']);
    const block = r.steps.find((s: any) => s.status === 'blocked');
    expect(block.policy_result[0]).toMatchObject({ policy: 'repeated_failure', outcome: 'deny' });
    expect(block.policy_result[0].message).toMatch(/status_api failed 3 times in a row with the same error/);
    expect(r.status).toBe('succeeded');
  });

  it('starts counting again after a successful call (a fixing step), and can be turned off', async () => {
    const r = await run('fixing_agent', ['status_api', 'ok_tool'], (c) => {
      const n = c.steps.filter((s) => s.tool === 'status_api').length;
      if (n === 2 && !c.done('ok_tool')) return { toolCalls: [{ name: 'ok_tool', args: {} }] };
      return n < 4 ? { toolCalls: [{ name: 'status_api', args: {} }] } : { final: { answer: 'done' } };
    });
    expect(r.steps.filter((s: any) => s.tool_name === 'status_api').map((s: any) => s.status)).toEqual(['failed', 'failed', 'failed', 'failed']);
    const off = await run('nobreaker_agent', ['status_api'], (c) =>
      c.steps.length < 5 ? { toolCalls: [{ name: 'status_api', args: {} }] } : { final: { answer: 'done' } }, { max_repeated_failures: 0 });
    expect(off.steps.filter((s: any) => s.status === 'blocked')).toHaveLength(0);
  });
});

describe('running out of steps', () => {
  it('gives the model one last turn to answer instead of failing silently', async () => {
    const seen: boolean[] = [];
    const r = await run('long_agent', ['ok_tool'], (c) => {
      seen.push(c.finalOnly);
      return c.finalOnly ? { final: { answer: 'partial: ran out of steps' } } : { toolCalls: [{ name: 'ok_tool', args: {} }] };
    }, { max_steps: 4 });
    expect(r.status).toBe('succeeded');
    expect(r.output).toEqual({ answer: 'partial: ran out of steps' });
    expect(seen).toEqual([false, false, false, true]);
  });

  it('still fails at max_steps if the model does not answer on its last turn', async () => {
    const r = await run('stubborn_agent', ['ok_tool'], () => ({ toolCalls: [{ name: 'ok_tool', args: {} }] }), { max_steps: 3 });
    expect(r.status).toBe('failed');
    expect(r.status_reason).toMatch(/max_steps \(3\) reached/);
  });
});

/** A provider that plays back a list of turns or errors. */
class Playback implements ModelProvider {
  calls: RunContext[] = [];
  constructor(private plays: (ModelTurn | Error | ((ctx: RunContext) => ModelTurn))[]) {}
  async call(ctx: RunContext): Promise<ModelTurn> {
    this.calls.push(ctx);
    const p = this.plays.shift() ?? { final: { answer: 'fallback' }, usage: u };
    if (p instanceof Error) throw p;
    return typeof p === 'function' ? p(ctx) : p;
  }
}
const u = { tokens_in: 10, tokens_out: 5, usd: 0.0001 };

async function playRun(name: string, plays: ConstructorParameters<typeof Playback>[0], exOpts: any = {}) {
  await client.createAgent({ name, model: 'scripted', tools: ['ok_tool', 'echo'], instructions: 'x', max_steps: 10 });
  const model = new Playback(plays);
  const ex = new Executor({ db: client.db, model, modelRetryBaseMs: 10, ...exOpts });
  const id = await client.run(name, 'go');
  await ex.runUntilIdle(60000);
  await ex.stop();
  return { run: await client.getRun(id), model };
}

describe('answers cut off by max_tokens', () => {
  it('tells the model its response was cut off and lets it try again', async () => {
    const { run: r, model } = await playRun('cutoff_agent', [
      { toolCalls: [], usage: u, truncated: true },
      { final: { answer: 'short answer' }, usage: u },
    ]);
    expect(r.status).toBe('succeeded');
    const note = r.steps.find((s: any) => s.kind === 'note');
    expect(note.thought).toMatch(/cut off by the output limit/);
    // the second call shows the note to the model as an instruction (user text), not as its own words
    const msgs = buildMessages(model.calls[1]);
    expect(JSON.stringify(msgs.at(-1))).toMatch(/cut off by the output limit/);
    expect(msgs.at(-1).role).toBe('user');
  });

  it('Anthropic: retries a cut-off response with more room before giving up', async () => {
    const bodies: any[] = [];
    const resp = (stop: string, input: any) => ({ content: [{ type: 'tool_use', id: 't', name: 'final_answer', input }], stop_reason: stop, usage: { input_tokens: 5, output_tokens: 5 } });
    const replies = [resp('max_tokens', {}), resp('end_turn', { answer: 'complete' })];
    const fetchImpl = (async (_u: any, init: any) => { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify(replies.shift())); }) as any;
    const ctx = await contextFor();
    ctx.model = { name: 'm', provider: 'anthropic', options: { max_tokens: 100 }, secret_ref: null };
    const turn = await new AnthropicModel({ apiKey: 'k', fetchImpl }).call(ctx);
    expect(bodies.map((b) => b.max_tokens)).toEqual([100, 400]);
    expect(turn.final).toEqual({ answer: 'complete' });
    expect(turn.usage.tokens_out).toBe(10);
  });
});

describe('final_answer sent together with other tool calls', () => {
  it('runs the tools first; the answer comes in a later turn', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 5 }, content: [
      { type: 'tool_use', id: 'a', name: 'echo', input: { x: 7 } },
      { type: 'tool_use', id: 'b', name: 'final_answer', input: { answer: 'echoed 7' } },
    ] }))) as any;
    const turn = await new AnthropicModel({ apiKey: 'k', fetchImpl }).call(await contextFor());
    expect(turn.final).toBeUndefined();
    expect(turn.toolCalls).toEqual([{ name: 'echo', args: { x: 7 } }]);
  });

  it('forces final_answer on the last turn', async () => {
    let body: any;
    const fetchImpl = (async (_u: any, init: any) => { body = JSON.parse(init.body); return new Response(JSON.stringify({ stop_reason: 'tool_use', usage: {}, content: [{ type: 'tool_use', id: 'b', name: 'final_answer', input: { answer: 'x' } }] })); }) as any;
    const ctx = await contextFor();
    ctx.finalOnly = true;
    await new AnthropicModel({ apiKey: 'k', fetchImpl }).call(ctx);
    expect(body.tool_choice).toEqual({ type: 'tool', name: 'final_answer' });
    expect(JSON.stringify(body.messages.at(-1))).toMatch(/reached the step limit/);
  });
});

describe('passing model errors', () => {
  it('hands the run back and resumes it, instead of failing', async () => {
    const overloaded = new ModelCallError('Anthropic API 529: overloaded', true);
    const { run: r, model } = await playRun('blip_agent', [overloaded, overloaded, { final: { answer: 'made it' }, usage: u }]);
    expect(r.status).toBe('succeeded');
    expect(r.output).toEqual({ answer: 'made it' });
    expect(model.calls).toHaveLength(3);
    const row = (await client.sql('SELECT model_errors, not_before FROM agentsql.runs WHERE run_id = $1', [r.run_id])).rows[0];
    expect(row).toEqual({ model_errors: 0, not_before: null });   // reset by the successful call
  });

  it('fails after modelErrorLimit errors in a row, and at once for errors that will not pass', async () => {
    const e = () => new ModelCallError('Anthropic API 529: overloaded', true);
    const { run: r } = await playRun('down_agent', [e(), e(), e()], { modelErrorLimit: 3 });
    expect(r.status).toBe('failed');
    expect(r.status_reason).toMatch(/model unavailable after 3 attempts/);
    const { run: bad, model } = await playRun('badreq_agent', [new ModelCallError('Anthropic API 400: invalid_request_error', false)]);
    expect(bad.status).toBe('failed');
    expect(bad.status_reason).toMatch(/400/);
    expect(model.calls).toHaveLength(1);
  });

  it('does not pick a deferred run before its time', async () => {
    await client.createAgent({ name: 'later_agent', model: 'scripted', tools: [], instructions: 'x' });
    const id = await client.run('later_agent', 'go');
    await client.sql(`UPDATE agentsql.runs SET status = 'runnable', not_before = now() + interval '1 hour' WHERE run_id = $1`, [id]);
    const claimed = await client.sql(`SELECT * FROM agentsql.exec_claim_runs('x', 100, 60) WHERE run_id = $1`, [id]);
    expect(claimed.rows).toHaveLength(0);
    await client.sql(`UPDATE agentsql.runs SET status = 'cancelled' WHERE run_id = $1`, [id]);
  });

  it('tells passing errors from permanent ones', async () => {
    for (const m of ['Anthropic API 529: {"type":"overloaded_error"}', 'Anthropic API 500: oops', 'Anthropic API 429: rate_limit_error', 'fetch failed',
      'read ECONNRESET', 'Bedrock ThrottlingException: Too many requests', 'Bedrock ServiceUnavailableException: x', 'Bedrock ModelNotReadyException: x']) {
      expect(isTransientModelError(new Error(m)), m).toBe(true);
    }
    for (const m of ['Anthropic API 400: invalid_request_error', 'Anthropic API 401: authentication_error', 'Bedrock ValidationException: bad input',
      'Bedrock AccessDeniedException: no', 'Anthropic API key not set (secret_ref env:VAR or ANTHROPIC_API_KEY)', 'no script for agent x']) {
      expect(isTransientModelError(new Error(m)), m).toBe(false);
    }
  });

  it('Anthropic: a stream error event says whether it will pass', async () => {
    const sse = (type: string) => `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type, message: type } })}\n\n`;
    for (const [type, transient] of [['overloaded_error', true], ['invalid_request_error', false]] as const) {
      const fetchImpl = (async () => new Response(sse(type), { status: 200 })) as any;
      const err = await new AnthropicModel({ apiKey: 'k', fetchImpl }).call(await contextFor(), () => {}).catch((e) => e);
      expect(err).toBeInstanceOf(ModelCallError);
      expect(err.transient).toBe(transient);
    }
  });
});

describe('a tool adapter that throws', () => {
  it('fails the step, not the run', async () => {
    const r = await run('crashy_agent', ['ok_tool'], (c) => {
      const s = c.last('ok_tool');
      return s ? { final: { answer: `ok_tool failed: ${s.error?.message}` } } : { toolCalls: [{ name: 'ok_tool', args: {} }] };
    }, {}, { adapters: { code: { execute: async () => { calls++; throw new Error('sandbox host crashed'); } } } });
    expect(r.status).toBe('succeeded');
    const st = r.steps.find((s: any) => s.tool_name === 'ok_tool');
    expect(st).toMatchObject({ status: 'failed', error: { class: 'adapter_error', message: 'sandbox host crashed' } });
    expect(calls).toBe(3);   // retried like other retryable errors
  });
});

async function contextFor(): Promise<RunContext> {
  await client.createAgent({ name: 'ctx_agent', model: 'scripted', tools: ['echo'], instructions: 'x' });
  const id = await client.run('ctx_agent', 'go');
  await client.sql(`UPDATE agentsql.runs SET status = 'running', lease_owner = 'ctx' WHERE run_id = $1`, [id]);
  const ctx = (await client.sql(`SELECT agentsql.exec_context($1, 'ctx') AS c`, [id])).rows[0].c as RunContext;
  await client.sql(`UPDATE agentsql.runs SET status = 'cancelled' WHERE run_id = $1`, [id]);
  return ctx;
}

