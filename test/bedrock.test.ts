import { Readable } from 'node:stream';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { BedrockModel, ScriptedModel, providerRegistry, toConverseMessages } from '../src/models.js';
import { openTestDb } from './helpers.js';

/** A fake BedrockRuntimeClient: records each Converse request and answers from a function. */
function fakeBedrock(reply: (input: any, n: number) => any) {
  const requests: any[] = [];
  return {
    requests,
    client: {
      async send(cmd: any) {
        requests.push(cmd.input);
        const r = reply(cmd.input, requests.length);
        if (r instanceof Error) throw r;
        return r;
      },
    },
  };
}
const msg = (content: any[], usage = { inputTokens: 1000, outputTokens: 100 }, stopReason = 'tool_use') =>
  ({ output: { message: { role: 'assistant', content } }, usage, stopReason });

let client: AgentSQL;
beforeAll(async () => {
  client = await openTestDb();
  await client.createModel('nova', 'bedrock', { model_id: 'us.amazon.nova-pro-v1:0', region: 'us-east-1', price_in_per_mtok: 0.8, price_out_per_mtok: 3.2 });
  await client.createTool({ name: 'lookup', kind: 'sql', description: 'Look a value up', params: [{ name: 'q', type: 'string' }], body: `SELECT :q AS q, 42 AS value` });
  await client.createTool({ name: 'broken', kind: 'sql', description: 'Fails', params: [{ name: 'q', type: 'string' }], body: `SELECT 1 / 0 AS x, :q AS q` });
}, 60000);
afterAll(async () => { await client.close(); });

const tools = (req: any) => req.toolConfig?.tools.map((t: any) => t.toolSpec.name);

/** Every request must be a valid Converse conversation: starts with user, alternates, no empty content. */
function expectValidConversation(req: any) {
  expect(req.messages[0].role).toBe('user');
  req.messages.forEach((m: any, i: number) => {
    expect(m.content.length).toBeGreaterThan(0);
    if (i > 0) expect(m.role).not.toBe(req.messages[i - 1].role);
  });
}

describe('Bedrock provider (Converse API)', () => {
  it('runs an agent with planning, tool calls, a failed tool and self-check', async () => {
    await client.createAgent({ name: 'bedrock_agent', model: 'nova', tools: ['lookup', 'broken'], instructions: 'Find the value.',
      plan_first: true, self_check: true, output_schema: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] } });
    const fake = fakeBedrock((req) => {
      if (!req.toolConfig) {
        const sys = req.system[0].text as string;
        if (sys.includes('numbered plan')) return msg([{ text: '1. Try broken\n2. Use lookup\n3. Answer' }], undefined, 'end_turn');
        return msg([{ text: '{"verdict":"approve","reason":"matches lookup"}' }], undefined, 'end_turn');
      }
      const results = req.messages.flatMap((m: any) => m.content.filter((c: any) => c.toolResult));
      if (results.length === 0) return msg([{ text: 'Trying broken first.' }, { toolUse: { toolUseId: 'b1', name: 'broken', input: { q: 'x' } } }]);
      if (results.length === 1) return msg([{ toolUse: { toolUseId: 'l1', name: 'lookup', input: { q: 'x' } } }]);
      return msg([{ toolUse: { toolUseId: 'f1', name: 'final_answer', input: { value: 42 } } }]);
    });
    const ex = new Executor({ db: client.db, model: new BedrockModel({ client: fake.client }) });
    const id = await client.run('bedrock_agent', 'What is the value?');
    await ex.runUntilIdle();
    const run = await client.getRun(id);

    expect(run.status).toBe('succeeded');
    expect(run.output).toEqual({ value: 42 });
    expect(run.steps.map((s: any) => s.kind)).toEqual(['plan', 'tool', 'tool', 'check', 'output']);

    const acts = fake.requests.filter((r) => r.toolConfig);
    expect(acts).toHaveLength(3);
    for (const r of fake.requests) {
      expect(r.modelId).toBe('us.amazon.nova-pro-v1:0');
      expectValidConversation(r);
    }
    // tools, forced tool use, inference settings
    expect([...tools(acts[0])].sort()).toEqual(['broken', 'final_answer', 'lookup', 'update_plan']);
    expect(acts[0].toolConfig.toolChoice).toEqual({ any: {} });
    expect(acts[0].toolConfig.tools.at(-1).toolSpec.inputSchema.json.required).toEqual(['value']);
    expect(acts[0].inferenceConfig).toEqual({ maxTokens: 4096 });
    // the plan is pinned in the first message; the failed tool comes back as an error result
    expect(JSON.stringify(acts[1].messages[0])).toContain('Your to-do list');
    const lastResults = acts[2].messages.flatMap((m: any) => m.content.filter((c: any) => c.toolResult).map((c: any) => c.toolResult));
    expect(lastResults.map((r: any) => r.status)).toEqual(['error', 'success']);
    expect(lastResults[0].content[0].text).toMatch(/division by zero/);
    expect(acts[1].messages[1].content[0]).toEqual({ text: 'Trying broken first.' });
    // planning and review requests are tool-less
    expect(fake.requests.filter((r) => !r.toolConfig).map((r) => r.inferenceConfig.maxTokens)).toEqual([1200, 400]);
    // usage priced from the model row: 5 calls × (1000 in × $0.8 + 100 out × $3.2) per million
    expect(run.model_calls).toBe(5);
    expect(Number(run.cost_usd)).toBeCloseTo(5 * (1000 * 0.8 + 100 * 3.2) / 1e6, 9);
  });

  it("accepts a plain-text answer with tool_choice 'auto' when the agent has no output schema", async () => {
    await client.createModel('llama', 'bedrock', { model_id: 'us.meta.llama4-maverick-17b-instruct-v1:0', region: 'us-west-2', tool_choice: 'auto' });
    await client.createAgent({ name: 'chatty', model: 'llama', tools: ['lookup'], instructions: 'Answer.' });
    const fake = fakeBedrock(() => msg([{ text: 'The answer is 42.' }], undefined, 'end_turn'));
    const ex = new Executor({ db: client.db, model: new BedrockModel({ client: fake.client }) });
    const id = await client.run('chatty', 'What is the answer?');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output).toEqual({ answer: 'The answer is 42.' });
    expect(fake.requests[0].toolConfig.toolChoice).toEqual({ auto: {} });
  });

  it('reports Bedrock errors on the run', async () => {
    await client.createAgent({ name: 'bad_model', model: 'nova', tools: [], instructions: 'x' });
    const err = Object.assign(new Error('The provided model identifier is invalid.'), { name: 'ValidationException' });
    const ex = new Executor({ db: client.db, model: new BedrockModel({ client: fakeBedrock(() => err).client }) });
    const id = await client.run('bad_model', 'go');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('failed');
    expect(run.status_reason).toContain('Bedrock ValidationException: The provided model identifier is invalid.');
  });

  it('works alongside other providers through the registry', async () => {
    await client.createModel('scripted', 'scripted');
    await client.createAgent({ name: 'reviewed_by_bedrock', model: 'scripted', tools: [], instructions: 'x', self_check: true, reviewer_model: 'nova' });
    const fake = fakeBedrock(() => msg([{ text: '{"verdict":"approve","reason":"ok"}' }], undefined, 'end_turn'));
    const ex = new Executor({ db: client.db, model: providerRegistry({
      scripted: new ScriptedModel({ reviewed_by_bedrock: () => ({ final: { answer: 'ok' } }) }),
      bedrock: new BedrockModel({ client: fake.client }),
    }) });
    const id = await client.run('reviewed_by_bedrock', 'go');
    await ex.runUntilIdle();
    expect((await client.getRun(id)).status).toBe('succeeded');
    expect(fake.requests).toHaveLength(1);   // only the review went to Bedrock
    expect(fake.requests[0].modelId).toBe('us.amazon.nova-pro-v1:0');
  });

  it('works with the real AWS SDK client (HTTP stubbed): request wire format and response parsing', async () => {
    await client.createAgent({ name: 'sdk_agent', model: 'nova', tools: ['lookup'], instructions: 'Find the value.' });
    const http: { path: string; body: any }[] = [];
    const reply = (body: any) => {
      const used = body.messages.some((m: any) => m.content.some((c: any) => c.toolResult));
      const content = used
        ? [{ toolUse: { toolUseId: 'f', name: 'final_answer', input: { answer: 'value is 42' } } }]
        : [{ toolUse: { toolUseId: 'l', name: 'lookup', input: { q: 'v' } } }];
      return { output: { message: { role: 'assistant', content } }, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, stopReason: 'tool_use', metrics: { latencyMs: 1 } };
    };
    const sdk = new BedrockRuntimeClient({
      region: 'us-east-1', credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
      requestHandler: { handle: async (req: any) => {
        const body = JSON.parse(req.body);
        http.push({ path: req.path, body });
        return { response: { statusCode: 200, headers: { 'content-type': 'application/json' }, body: Readable.from([Buffer.from(JSON.stringify(reply(body)))]) } };
      } } as any,
    });
    const ex = new Executor({ db: client.db, model: new BedrockModel({ client: sdk }) });
    const id = await client.run('sdk_agent', 'What is the value?');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output).toEqual({ answer: 'value is 42' });
    expect(http[0].path).toBe('/model/us.amazon.nova-pro-v1%3A0/converse');
    expect(http[0].body.toolConfig.toolChoice).toEqual({ any: {} });
    expect(http[0].body.toolConfig.tools[0].toolSpec.inputSchema.json.properties.q).toEqual({ type: 'string' });
    expect(http[1].body.messages[2].content[0].toolResult.status).toBe('success');
    expect(run.tokens_in).toBe(20);
  });

  it('converts Anthropic-style messages to Converse blocks', () => {
    expect(toConverseMessages([
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: '' }, { type: 'tool_use', id: 't1', name: 'x', input: { a: 1 } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '', is_error: false }] },
    ])).toEqual([
      { role: 'user', content: [{ text: 'hi' }] },
      { role: 'assistant', content: [{ toolUse: { toolUseId: 't1', name: 'x', input: { a: 1 } } }] },
      { role: 'user', content: [{ toolResult: { toolUseId: 't1', content: [{ text: '(empty)' }], status: 'success' } }] },
    ]);
  });
});
