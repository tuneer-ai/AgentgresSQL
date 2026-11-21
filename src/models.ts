import type { Completion, CompletionPurpose, ModelProvider, ModelTurn, RunContext, StepRow, ToolCall } from './types.js';

export const FINAL_TOOL = 'final_answer';
const REASONING_KINDS = new Set(['note', 'plan', 'check', 'compaction']);

/** What a scripted model sees: a compact view of the run so far. */
export interface ScriptContext {
  agent: string;
  input: any;
  steps: { tool: string | null; kind: string; args: any; status: string; result: any; error: any; message: string | null; thought: string | null }[];
  plan: RunContext['plan'];
  skills: RunContext['skills'];
  /** The agent's own plan for this run (a 'plan' step), if planning ran. */
  ownPlan: string | null;
  /** Feedback from the latest self-check that asked for a revision. */
  revision: string | null;
  done(tool: string): { args: any; result: any } | undefined;
  last(tool: string): { status: string; message: string | null; result: any } | undefined;
}
export type ScriptTurn = { thought?: string; toolCalls?: ToolCall[]; final?: Record<string, unknown> };
export type Script = (c: ScriptContext) => ScriptTurn;
/** A script can also answer planning, review and summarizing requests. */
export interface ScriptSet {
  act: Script;
  plan?: (c: ScriptContext) => string;
  review?: (c: ScriptContext, output: any) => { verdict: 'approve' | 'revise'; reason: string };
  summarize?: (c: ScriptContext, text: string) => string;
}

function policyMessage(s: StepRow): string | null {
  const bad = (s.policy_result ?? []).filter((p: any) => p.outcome !== 'pass' && p.outcome !== 'warn');
  if (bad.length) return bad.map((p: any) => `${p.policy}: ${p.message ?? p.outcome}`).join('; ');
  if (s.error) return typeof s.error === 'string' ? s.error : JSON.stringify(s.error);
  return null;
}

export function scriptContext(ctx: RunContext): ScriptContext {
  const steps = ctx.steps.map((s) => ({
    tool: s.tool_name, kind: s.kind, args: s.args, status: s.status, result: s.result, error: s.error, message: policyMessage(s), thought: s.thought,
  }));
  const planStep = ctx.steps.filter((s) => s.kind === 'plan').at(-1);
  const lastCheck = ctx.steps.filter((s) => s.kind === 'check').at(-1);
  const lastOutput = ctx.steps.filter((s) => s.kind === 'output').at(-1);
  const revision = lastCheck && lastCheck.args?.verdict === 'revise' && (!lastOutput || lastOutput.seq < lastCheck.seq) ? lastCheck.args.reason : null;
  return {
    agent: ctx.agent.name,
    input: ctx.run.input,
    steps,
    plan: ctx.plan,
    skills: ctx.skills ?? [],
    ownPlan: planStep?.thought ?? null,
    revision,
    done: (tool) => steps.filter((s) => s.tool === tool && s.status === 'committed').at(-1),
    last: (tool) => steps.filter((s) => s.tool === tool).at(-1),
  };
}

const estTokens = (v: unknown) => Math.ceil(JSON.stringify(v ?? '').length / 4);

/** Rough size of what a model call would send: system prompt, tools and messages. */
export function estimateContextTokens(ctx: RunContext): number {
  return estTokens({ s: systemPrompt(ctx), t: toolSchemas(ctx), m: buildMessages(ctx) });
}

/**
 * Deterministic model for tests, demos and evals. Scripts are keyed by agent name.
 * Usage is estimated from the size of what a real model would be sent (about 4 characters per
 * token) and priced per million tokens, so costs show relative effort, not real spend.
 */
export class ScriptedModel implements ModelProvider {
  constructor(
    private scripts: Record<string, Script | ScriptSet>,
    private price = { in_per_mtok: 3, out_per_mtok: 15 },
  ) {}
  private set(ctx: RunContext): ScriptSet {
    const s = this.scripts[ctx.agent.name];
    if (!s) throw new Error(`no script for agent ${ctx.agent.name}`);
    return typeof s === 'function' ? { act: s } : s;
  }
  private usage(ctx: RunContext, out: unknown) {
    const tokens_in = estimateContextTokens(ctx);
    const tokens_out = estTokens(out) + 40;
    return { tokens_in, tokens_out, usd: (tokens_in * this.price.in_per_mtok + tokens_out * this.price.out_per_mtok) / 1e6 };
  }
  async call(ctx: RunContext): Promise<ModelTurn> {
    const turn = this.set(ctx).act(scriptContext(ctx));
    return { ...turn, usage: this.usage(ctx, turn) };
  }
  async complete(ctx: RunContext, purpose: CompletionPurpose, input: string): Promise<Completion> {
    const set = this.set(ctx);
    const c = scriptContext(ctx);
    let text: string;
    if (purpose === 'plan') {
      text = set.plan?.(c) ?? `Plan: use ${ctx.tools.filter((t) => t.kind !== 'builtin').map((t) => t.name).join(', ')} as needed, then answer.`;
    } else if (purpose === 'review') {
      text = JSON.stringify(set.review?.(c, JSON.parse(input)) ?? { verdict: 'approve', reason: 'The answer follows from the results.' });
    } else {
      text = set.summarize?.(c, input) ?? `Summary of earlier steps: ${input.slice(0, 600)}`;
    }
    return { text, usage: this.usage(ctx, text) };
  }
}

// ---------------------------------------------------------------- message building

/** Agent instructions, the agent's own plan, and attached skills (first level of progressive disclosure). */
export function systemPrompt(ctx: RunContext): string {
  let s = ctx.agent.instructions;
  const skills = ctx.skills ?? [];
  if (skills.length) {
    const list = skills.map((k) => `- ${k.name}${k.loaded ? ' (loaded)' : ''}: ${k.description}`).join('\n');
    s += `\n\nSkills you can load with load_skill when a task matches:\n${list}`;
  }
  return s;
}

function stepText(s: StepRow) {
  if (s.status === 'committed') return s.kind === 'output' ? 'accepted' : JSON.stringify(s.result);
  return `${s.status}: ${policyMessage(s) ?? 'not executed'}`;
}

/** A remembered plan as a short checklist (identical matches) — cheaper to carry than full Gherkin. */
export function planChecklist(plan: any): string {
  const steps: any[] = plan?.steps ?? [];
  if (!steps.length) return '';
  return steps.map((s, i) => `${i + 1}. ${s.tool}(${(s.args ?? []).join(', ')})`).join('\n');
}

/**
 * Turn the run into a Messages-style conversation. Steps up to run.summary_upto_seq are replaced
 * by the compaction summary; the agent's plan and any remembered plan are pinned in the first message.
 */
export function buildMessages(ctx: RunContext): any[] {
  const input = typeof ctx.run.input === 'string' ? ctx.run.input : JSON.stringify(ctx.run.input);
  const upto = ctx.run.summary_upto_seq ?? 0;
  let first = `Task input:\n${input}`;
  if (ctx.plan) {
    first += ctx.plan.source === 'identical'
      ? `\n\nA plan that worked for this kind of request before (follow it unless a condition fails):\n${planChecklist(ctx.plan.plan) || ctx.plan.gherkin}`
      : `\n\nA similar plan that worked before (use as an example):\n${ctx.plan.gherkin}`;
  }
  const ownPlan = ctx.steps.filter((s) => s.kind === 'plan').at(-1);
  if (ownPlan?.thought && ownPlan.args?.source !== 'memory') first += `\n\nYour plan for this task:\n${ownPlan.thought}`;
  if (ctx.run.summary && upto > 0) first += `\n\nSummary of earlier work (older steps were compacted):\n${ctx.run.summary}`;
  const msgs: any[] = [{ role: 'user', content: [{ type: 'text', text: first }] }];

  const bySeq = new Map<number, StepRow[]>();
  for (const s of ctx.steps) {
    if (s.seq <= upto) continue;
    if (s.status === 'awaiting_approval' || s.status === 'allowed' || s.status === 'running') continue;
    if (s.kind === 'plan' || s.kind === 'compaction') continue;
    (bySeq.get(s.seq) ?? bySeq.set(s.seq, []).get(s.seq)!).push(s);
  }
  const addUserText = (text: string) => {
    const last = msgs[msgs.length - 1];
    if (last.role === 'user') last.content.push({ type: 'text', text });
    else msgs.push({ role: 'user', content: [{ type: 'text', text }] });
  };
  for (const [, group] of [...bySeq.entries()].sort((a, b) => a[0] - b[0])) {
    if (group[0].kind === 'check') {
      const v = group[0].args ?? {};
      if (v.verdict === 'revise') addUserText(`Self-check before answering: revise. ${v.reason ?? ''}`.trim());
      continue;
    }
    const assistant: any[] = [];
    const results: any[] = [];
    if (group[0].thought && !REASONING_KINDS.has(group[0].kind)) assistant.push({ type: 'text', text: group[0].thought });
    if (group[0].kind === 'note' && group[0].thought) assistant.push({ type: 'text', text: group[0].thought });
    for (const s of group) {
      if (REASONING_KINDS.has(s.kind)) continue;
      const id = `toolu_${s.step_id.replace(/-/g, '')}`;
      assistant.push({ type: 'tool_use', id, name: s.kind === 'output' ? FINAL_TOOL : s.tool_name, input: s.args ?? {} });
      results.push({ type: 'tool_result', tool_use_id: id, content: stepText(s), is_error: s.status !== 'committed' });
    }
    if (!assistant.length) continue;
    msgs.push({ role: 'assistant', content: assistant });
    msgs.push({ role: 'user', content: results.length ? results : [{ type: 'text', text: 'Continue.' }] });
  }
  return msgs;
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

/** Plain-text rendering of steps, used when asking a model to summarize history. */
export function renderSteps(steps: StepRow[]): string {
  return steps.filter((s) => s.kind !== 'compaction').map((s) => {
    if (s.kind === 'plan') return `[plan] ${s.thought}`;
    if (s.kind === 'note') return `[thought] ${s.thought}`;
    if (s.kind === 'check') return `[self-check] ${JSON.stringify(s.args)}`;
    return `[${s.seq}] ${s.kind === 'output' ? FINAL_TOOL : s.tool_name}(${JSON.stringify(s.args)}) -> ${stepText(s).slice(0, 800)}`;
  }).join('\n');
}

const PURPOSE_PROMPTS: Record<CompletionPurpose, string> = {
  plan: 'Before acting, write a short numbered plan (3-7 steps) for this task using the available tools. Do not call tools. Reply with the plan only.',
  review: 'You are checking a proposed final answer before it is returned. Compare it with the task, the plan and the tool results. Reply with JSON only: {"verdict":"approve"|"revise","reason":"one sentence"}. Choose revise only if the answer is wrong, unsupported by the results, or incomplete.',
  summarize: 'Summarize the earlier steps of this task for your own future reference: what was done, key results and values, decisions, and anything still open. Be concise but keep every fact needed to finish the task.',
};

// ---------------------------------------------------------------- Anthropic

/** Anthropic Messages API provider. Reads the API key from the model's secret_ref (`env:VAR`) or ANTHROPIC_API_KEY. */
export class AnthropicModel implements ModelProvider {
  constructor(private opts: { apiKey?: string; baseUrl?: string; fetchImpl?: typeof fetch; maxRetries?: number } = {}) {}

  private key(ctx: RunContext) {
    const m = ctx.model;
    const key = this.opts.apiKey
      ?? (m?.secret_ref?.startsWith('env:') ? process.env[m.secret_ref.slice(4)] : undefined)
      ?? process.env.ANTHROPIC_API_KEY;
    if (!key) throw new Error('Anthropic API key not set (secret_ref env:VAR or ANTHROPIC_API_KEY)');
    return key;
  }

  private async post(ctx: RunContext, body: any): Promise<any> {
    const max = this.opts.maxRetries ?? 4;
    for (let attempt = 0; ; attempt++) {
      const res = await (this.opts.fetchImpl ?? fetch)(`${this.opts.baseUrl ?? 'https://api.anthropic.com'}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': this.key(ctx), 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(body),
      });
      if (res.ok) return res.json();
      const retryable = res.status === 429 || res.status === 529 || res.status >= 500;
      if (!retryable || attempt >= max) throw new Error(`Anthropic API ${res.status}: ${await res.text()}`);
      const after = Number(res.headers.get('retry-after'));
      await new Promise((r) => setTimeout(r, Number.isFinite(after) && after > 0 ? after * 1000 : 500 * 2 ** attempt));
    }
  }

  private usage(ctx: RunContext, data: any) {
    const o = ctx.model?.options ?? {};
    const tokens_in = data.usage?.input_tokens ?? 0;
    const tokens_out = data.usage?.output_tokens ?? 0;
    return { tokens_in, tokens_out, usd: (tokens_in * (o.price_in_per_mtok ?? 3) + tokens_out * (o.price_out_per_mtok ?? 15)) / 1e6 };
  }

  async call(ctx: RunContext): Promise<ModelTurn> {
    const o = ctx.model?.options ?? {};
    const data = await this.post(ctx, {
      model: o.name ?? 'claude-sonnet-5-5',
      max_tokens: o.max_tokens ?? 4096,
      ...(o.temperature !== undefined ? { temperature: o.temperature } : {}),
      system: systemPrompt(ctx),
      tools: toolSchemas(ctx),
      tool_choice: { type: 'any' },
      messages: buildMessages(ctx),
    });
    const text = (data.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n') || undefined;
    const uses = (data.content ?? []).filter((c: any) => c.type === 'tool_use');
    const final = uses.find((u: any) => u.name === FINAL_TOOL);
    return {
      thought: text,
      final: final ? final.input : undefined,
      toolCalls: final ? [] : uses.map((u: any) => ({ name: u.name, args: u.input ?? {} })),
      usage: this.usage(ctx, data),
    };
  }

  async complete(ctx: RunContext, purpose: CompletionPurpose, input: string): Promise<Completion> {
    const o = ctx.model?.options ?? {};
    const task = typeof ctx.run.input === 'string' ? ctx.run.input : JSON.stringify(ctx.run.input);
    const tools = ctx.tools.filter((t) => t.kind !== 'builtin').map((t) => `- ${t.name}: ${t.description}`).join('\n');
    const content = purpose === 'plan'
      ? `Task:\n${task}\n\nAvailable tools:\n${tools}${ctx.plan ? `\n\nA plan that worked before:\n${ctx.plan.gherkin}` : ''}`
      : purpose === 'review'
        ? `Task:\n${task}\n\nPlan:\n${ctx.steps.filter((s) => s.kind === 'plan').at(-1)?.thought ?? '(none)'}\n\nSteps and results:\n${renderSteps(ctx.steps)}\n\nProposed final answer:\n${input}`
        : `Task:\n${task}\n\n${ctx.run.summary ? `Earlier summary:\n${ctx.run.summary}\n\n` : ''}Steps to summarize:\n${input}`;
    const data = await this.post(ctx, {
      model: o.summary_model && purpose === 'summarize' ? o.summary_model : (o.name ?? 'claude-sonnet-5-5'),
      max_tokens: purpose === 'review' ? 300 : 1200,
      system: `${ctx.agent.instructions}\n\n${PURPOSE_PROMPTS[purpose]}`,
      messages: [{ role: 'user', content }],
    });
    const text = (data.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n').trim();
    return { text, usage: this.usage(ctx, data) };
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

/** Parse a review completion: JSON {verdict, reason}, tolerating surrounding text. */
export function parseReview(text: string): { verdict: 'approve' | 'revise'; reason: string } {
  const m = text.match(/\{[\s\S]*\}/);
  try {
    const j = JSON.parse(m ? m[0] : text);
    return { verdict: j.verdict === 'revise' ? 'revise' : 'approve', reason: String(j.reason ?? '') };
  } catch {
    return { verdict: /revise/i.test(text) ? 'revise' : 'approve', reason: text.slice(0, 300) };
  }
}
