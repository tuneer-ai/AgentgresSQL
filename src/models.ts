import type { ModelProvider, ModelTurn, RunContext, StepRow, ToolCall } from './types.js';

export const FINAL_TOOL = 'final_answer';

/** What a scripted model sees: a compact view of the run so far. */
export interface ScriptContext {
  agent: string;
  input: any;
  steps: { tool: string | null; kind: string; args: any; status: string; result: any; error: any; message: string | null }[];
  plan: RunContext['plan'];
  skills: RunContext['skills'];
  done(tool: string): { args: any; result: any } | undefined;
  last(tool: string): { status: string; message: string | null; result: any } | undefined;
}
export type ScriptTurn = { thought?: string; toolCalls?: ToolCall[]; final?: Record<string, unknown> };
export type Script = (c: ScriptContext) => ScriptTurn;

function policyMessage(s: StepRow): string | null {
  const bad = (s.policy_result ?? []).filter((p: any) => p.outcome !== 'pass' && p.outcome !== 'warn');
  if (bad.length) return bad.map((p: any) => `${p.policy}: ${p.message ?? p.outcome}`).join('; ');
  if (s.error) return typeof s.error === 'string' ? s.error : JSON.stringify(s.error);
  return null;
}

export function scriptContext(ctx: RunContext): ScriptContext {
  const steps = ctx.steps.map((s) => ({
    tool: s.tool_name, kind: s.kind, args: s.args, status: s.status, result: s.result, error: s.error, message: policyMessage(s),
  }));
  return {
    agent: ctx.agent.name,
    input: ctx.run.input,
    steps,
    plan: ctx.plan,
    skills: ctx.skills ?? [],
    done: (tool) => steps.filter((s) => s.tool === tool && s.status === 'committed').at(-1),
    last: (tool) => steps.filter((s) => s.tool === tool).at(-1),
  };
}

const estTokens = (v: unknown) => Math.ceil(JSON.stringify(v ?? '').length / 4);

/**
 * Deterministic model for tests, demos and evals. Scripts are keyed by agent name.
 * Usage is estimated from the size of the request and response (about 4 characters per token)
 * and priced per million tokens, so cost comparisons show relative effort, not real spend.
 */
export class ScriptedModel implements ModelProvider {
  constructor(
    private scripts: Record<string, Script>,
    private price = { in_per_mtok: 3, out_per_mtok: 15 },
  ) {}
  async call(ctx: RunContext): Promise<ModelTurn> {
    const script = this.scripts[ctx.agent.name];
    if (!script) throw new Error(`no script for agent ${ctx.agent.name}`);
    const turn = script(scriptContext(ctx));
    const tokens_in = estTokens({ i: ctx.agent.instructions, t: ctx.tools.map((t) => [t.name, t.description, t.params_schema]), s: ctx.steps, p: ctx.plan?.gherkin, input: ctx.run.input }) + 400;
    const tokens_out = estTokens(turn) + 40;
    const usd = (tokens_in * this.price.in_per_mtok + tokens_out * this.price.out_per_mtok) / 1e6;
    return { ...turn, usage: { tokens_in, tokens_out, usd } };
  }
}

// ---------------------------------------------------------------- real providers

/** Turn the run's steps into a Messages-style conversation with tool_use / tool_result blocks. */
export function buildMessages(ctx: RunContext): any[] {
  const input = typeof ctx.run.input === 'string' ? ctx.run.input : JSON.stringify(ctx.run.input);
  let first = `Task input:\n${input}`;
  if (ctx.plan) {
    first += ctx.plan.source === 'identical'
      ? `\n\nA plan that worked for this kind of request before (follow it unless a condition fails):\n${ctx.plan.gherkin}`
      : `\n\nA similar plan that worked before (use as an example):\n${ctx.plan.gherkin}`;
  }
  const msgs: any[] = [{ role: 'user', content: [{ type: 'text', text: first }] }];
  const bySeq = new Map<number, StepRow[]>();
  for (const s of ctx.steps) {
    if (s.status === 'awaiting_approval' || s.status === 'allowed' || s.status === 'running') continue;
    (bySeq.get(s.seq) ?? bySeq.set(s.seq, []).get(s.seq)!).push(s);
  }
  for (const [, group] of [...bySeq.entries()].sort((a, b) => a[0] - b[0])) {
    const assistant: any[] = [];
    const results: any[] = [];
    if (group[0].thought) assistant.push({ type: 'text', text: group[0].thought });
    for (const s of group) {
      if (s.kind === 'note') continue;
      const name = s.kind === 'output' ? FINAL_TOOL : s.tool_name;
      assistant.push({ type: 'tool_use', id: `toolu_${s.step_id.replace(/-/g, '')}`, name, input: s.args ?? {} });
      const msg = policyMessage(s);
      let content: string;
      let is_error = false;
      if (s.status === 'committed') content = s.kind === 'output' ? 'accepted' : JSON.stringify(s.result);
      else { content = `${s.status}: ${msg ?? 'not executed'}`; is_error = true; }
      results.push({ type: 'tool_result', tool_use_id: `toolu_${s.step_id.replace(/-/g, '')}`, content, is_error });
    }
    if (assistant.length === 0) continue;
    msgs.push({ role: 'assistant', content: assistant });
    msgs.push({ role: 'user', content: results.length ? results : [{ type: 'text', text: 'Continue.' }] });
  }
  return msgs;
}

/** Agent instructions plus the names and descriptions of attached skills (the first level of progressive disclosure). */
export function systemPrompt(ctx: RunContext): string {
  const skills = ctx.skills ?? [];
  if (!skills.length) return ctx.agent.instructions;
  const list = skills.map((k) => `- ${k.name}${k.loaded ? ' (loaded)' : ''}: ${k.description}`).join('\n');
  return `${ctx.agent.instructions}\n\nSkills you can load with load_skill when a task matches:\n${list}`;
}

export function toolSchemas(ctx: RunContext) {
  const tools = ctx.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.params_schema }));
  tools.push({
    name: FINAL_TOOL,
    description: 'Return the final answer for this task. Call this once, when you are done.',
    input_schema: ctx.agent.output_schema ?? { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] },
  });
  return tools;
}

/** Anthropic Messages API provider. Reads the API key from the model's secret_ref (`env:VAR`) or ANTHROPIC_API_KEY. */
export class AnthropicModel implements ModelProvider {
  constructor(private opts: { apiKey?: string; baseUrl?: string; fetchImpl?: typeof fetch } = {}) {}
  async call(ctx: RunContext): Promise<ModelTurn> {
    const m = ctx.model;
    const o = m?.options ?? {};
    const key = this.opts.apiKey
      ?? (m?.secret_ref?.startsWith('env:') ? process.env[m.secret_ref.slice(4)] : undefined)
      ?? process.env.ANTHROPIC_API_KEY;
    if (!key) throw new Error('Anthropic API key not set (secret_ref env:VAR or ANTHROPIC_API_KEY)');
    const body = {
      model: o.name ?? 'claude-sonnet-5-5',
      max_tokens: o.max_tokens ?? 2048,
      temperature: o.temperature ?? 0.2,
      system: systemPrompt(ctx),
      tools: toolSchemas(ctx),
      tool_choice: { type: 'any' },
      messages: buildMessages(ctx),
    };
    const res = await (this.opts.fetchImpl ?? fetch)(`${this.opts.baseUrl ?? 'https://api.anthropic.com'}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${await res.text()}`);
    const data: any = await res.json();
    const text = (data.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n') || undefined;
    const uses = (data.content ?? []).filter((c: any) => c.type === 'tool_use');
    const final = uses.find((u: any) => u.name === FINAL_TOOL);
    const tokens_in = data.usage?.input_tokens ?? 0;
    const tokens_out = data.usage?.output_tokens ?? 0;
    const usd = (tokens_in * (o.price_in_per_mtok ?? 3) + tokens_out * (o.price_out_per_mtok ?? 15)) / 1e6;
    return {
      thought: text,
      final: final ? final.input : undefined,
      toolCalls: final ? [] : uses.map((u: any) => ({ name: u.name, args: u.input ?? {} })),
      usage: { tokens_in, tokens_out, usd },
    };
  }
}

/** Pick a provider by the model row's provider name. */
export function providerRegistry(map: Record<string, ModelProvider>): (ctx: RunContext) => ModelProvider {
  return (ctx) => {
    const p = ctx.model?.provider ?? 'scripted';
    const prov = map[p];
    if (!prov) throw new Error(`no model provider registered for "${p}"`);
    return prov;
  };
}
