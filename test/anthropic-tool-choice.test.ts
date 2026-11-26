// A model that doesn't take a required tool choice (tool_choice "any") is called again with "auto", and
// remembered; a plain-text reply is then the answer when the agent has no output schema.
import { expect, it } from 'vitest';
import { AnthropicModel } from '../src/models.js';
import type { RunContext } from '../src/types.js';

const ctx = (schema: unknown = null): RunContext => ({
  run: { run_id: 'r', input: 'hi', summary: null, summary_upto_seq: 0 } as any,
  agent: { name: 'a', version: 1, model: 'm', instructions: 'be nice', tools: [], skills: [], output_schema: schema, memory_scope: null, memory_mode: 'off', max_steps: 5, budget_usd: null, options: {} } as any,
  tools: [], steps: [], plan: null, skills: [], model: { name: 'm', provider: 'anthropic', options: { name: 'picky-model' }, secret_ref: null } as any,
} as any);

it('falls back to tool_choice auto when the model rejects a required one, once per model', async () => {
  const sent: any[] = [];
  const fetchImpl = (async (_u: string, init: any) => {
    const body = JSON.parse(init.body); sent.push(body.tool_choice);
    if (body.tool_choice.type !== 'auto') {
      return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'tool_choice: type "tool" and "any" are not supported for this model.' } }), { status: 400 });
    }
    return new Response(JSON.stringify({ content: [{ type: 'text', text: 'Hello!' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 2 } }), { status: 200 });
  }) as any;
  const m = new AnthropicModel({ apiKey: 'k', fetchImpl, maxRetries: 0 });
  const t = await m.call(ctx());
  expect(t.final).toEqual({ answer: 'Hello!' });
  expect(sent).toEqual([{ type: 'any' }, { type: 'auto' }]);
  await m.call(ctx());
  expect(sent.slice(2)).toEqual([{ type: 'auto' }]);                     // remembered for this model
  // with an output schema a plain-text reply isn't taken as the answer
  expect((await m.call(ctx({ type: 'object' }))).final).toBeUndefined();
});
