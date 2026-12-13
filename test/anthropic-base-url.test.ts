// Anthropic-compatible services (OpenRouter, a gateway): the executor's ANTHROPIC_BASE_URL, or a model's own
// base_url when it has its own key. The executor's default key never goes to an address a model names.
import { afterEach, expect, it } from 'vitest';
import { AnthropicModel } from '../src/models.js';
import type { RunContext } from '../src/types.js';

const ctx = (model: { options?: Record<string, unknown>; secret_ref?: string | null }): RunContext => ({
  run: { run_id: 'r', input: 'hi', summary: null, summary_upto_seq: 0 } as any,
  agent: { name: 'a', version: 1, model: 'm', instructions: '', tools: [], skills: [], output_schema: null, memory_scope: null, memory_mode: 'off', max_steps: 5, budget_usd: null, options: {} } as any,
  tools: [], steps: [], plan: null, skills: [], model: { name: 'm', provider: 'anthropic', options: { name: 'anthropic/claude-sonnet-4.5', ...model.options }, secret_ref: model.secret_ref ?? null } as any,
} as any);

const seen: { url: string; key: string }[] = [];
const fetchImpl = (async (u: string, init: any) => {
  seen.push({ url: String(u), key: init.headers['x-api-key'] });
  return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
}) as any;
const env = { ...process.env };
afterEach(() => { process.env = { ...env }; seen.length = 0; });

it('sends to ANTHROPIC_BASE_URL, with or without /v1 on the end', async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-or-default';
  for (const base of ['https://openrouter.ai/api', 'https://openrouter.ai/api/', 'https://openrouter.ai/api/v1']) {
    process.env.ANTHROPIC_BASE_URL = base;
    await new AnthropicModel({ fetchImpl, maxRetries: 0 }).call(ctx({}));
  }
  expect(seen.map((s) => s.url)).toEqual(Array(3).fill('https://openrouter.ai/api/v1/messages'));
  expect(seen[0].key).toBe('sk-or-default');
});

it('uses a model\'s base_url with the model\'s own key, never with the executor\'s', async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-ant-default';
  process.env.OPENROUTER_API_KEY = 'sk-or-own';
  delete process.env.ANTHROPIC_BASE_URL;
  const m = new AnthropicModel({ fetchImpl, maxRetries: 0 });
  await m.call(ctx({ options: { base_url: 'https://openrouter.ai/api' }, secret_ref: 'env:OPENROUTER_API_KEY' }));
  await m.call(ctx({ options: { base_url: 'https://elsewhere.example.com' } }));   // no key of its own: ignored
  expect(seen).toEqual([
    { url: 'https://openrouter.ai/api/v1/messages', key: 'sk-or-own' },
    { url: 'https://api.anthropic.com/v1/messages', key: 'sk-ant-default' },
  ]);
});
