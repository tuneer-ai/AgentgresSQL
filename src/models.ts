import { checksClaims, withClaims } from './claims.js';
import { secretAllowed } from './tools.js';
import { REPLY_FIELDS, ReplyStreamer, StreamIdleError, sseEvents } from './streaming.js';
import type { Completion, CompletionPurpose, DeltaHandler, ModelProvider, ModelTurn, Plan, PlanGraph, PlanNode, RunContext, StepRow, ToolCall } from './types.js';
import { errorMessage } from './errors.js';
import { replyObject } from './model-job.js';
import type { Extraction, ExtractionMaterial } from './memory.js';

export const FINAL_TOOL = 'final_answer';
/** Streams tool input as it is written (see AnthropicModel streamBetas). */
const STREAM_BETA = 'fine-grained-tool-streaming-2025-05-14';
const REASONING_KINDS = new Set(['note', 'plan', 'check', 'compaction', 'message']);

/** What a scripted model sees: a compact view of the run so far. */
export interface ScriptContext {
  agent: string;
  input: any;
  steps: { tool: string | null; kind: string; args: any; status: string; result: any; error: any; message: string | null; thought: string | null }[];
  plan: RunContext['plan'];
  skills: RunContext['skills'];
  /** Name of the model this request is for (the reviewer model on review requests). */
  model: string | null;
  /** The agent's current plan (latest committed 'plan' step), if it keeps one. */
  ownPlan: string | null;
  /** The current to-do items, if the agent keeps a to-do list. */
  todo: TodoItem[];
  /** Feedback from the latest check (self-check, output checks or progress review) asking for a change. */
  revision: string | null;
  /** On a conversation thread: earlier messages (oldest first), after the summary if there is one. */
  history: { role: 'user' | 'agent'; content: string }[];
  /** On a long conversation thread: the summary of what came before `history`. */
  threadSummary: string | null;
  /** The run's last allowed turn: answer now (real providers force final_answer). */
  finalOnly: boolean;
  /** Everything the user has said in this run, in order: the input, messages sent during the run, answers to ask_user. */
  userSaid: string[];
  done(tool: string): { args: any; result: any } | undefined;
  last(tool: string): { status: string; message: string | null; result: any } | undefined;
}
/** A step of the plan. output: the workspace file it produces (or "answer"); inputs: files it reads; check: what
 *  else must hold. With them a step is a contract the runtime checks, not just a line to tick. */
export interface TodoItem { task: string; status: 'pending' | 'in_progress' | 'done' | 'dropped'; output?: string; inputs?: string[]; check?: string }
export interface Review { verdict: 'approve' | 'revise' | 'continue' | 'adjust'; reason: string; plan?: string[] }
type ScriptTurn = { thought?: string; toolCalls?: ToolCall[]; final?: Record<string, unknown> };
export type Script = (c: ScriptContext) => ScriptTurn;
/** A script can also answer planning, review and summarizing requests. */
export interface ScriptSet {
  act: Script;
  /** `feedback` is set when a previous plan was rejected at sign-off. */
  plan?: (c: ScriptContext, feedback?: string) => string;
  review?: (c: ScriptContext, output: any) => { verdict: 'approve' | 'revise'; reason: string };
  /** Mid-run progress review. */
  progress?: (c: ScriptContext, recent: string) => Review;
  summarize?: (c: ScriptContext, text: string) => string;
  /** Summary of the earlier conversation (default: its first 600 characters). */
  summarize_thread?: (c: ScriptContext, text: string) => string;
  /** Memory extraction (the cheap model's job): receives the extraction input, returns {title, scenarios, facts}. */
  extract?: (c: ScriptContext, job: any) => any;
  /** Reviewing a finished run for reuse: receives what the reviewer is shown, returns {make, reason, args}. */
  reuse?: (c: ScriptContext, view: any) => any;
  /** Deciding whether two entities of the context graph are one: receives {a, b, similarity}, returns {same, reason}. */
  same_entity?: (c: ScriptContext, view: any) => any;
  /** Reading a finished run for the context graph: receives the labeled material, returns {entities, relations}. */
  extract_graph?: (c: ScriptContext, material: string) => any;
  /** Suggesting a rule for claims that keep going unproven: receives {unproven, claims, predicates, rules, facts}, returns {name, rule, why}. */
  suggest_rule?: (c: ScriptContext, view: any) => any;
}

/** What a scripted extractor writes when no extract script is given: one plain scenario per plan node. */
export function templateExtraction(job: ExtractionMaterial): Extraction {
  const nodes = job.plan?.nodes ?? [];
  return {
    title: `Procedure for "${job?.goal ?? 'this request'}"`,
    scenarios: nodes.map((n) => n.kind === 'answer' || n.kind === 'stop'
      ? { node: n.id, name: 'Answer', given: 'the earlier steps are done', when: 'the agent answers',
          then: Object.entries(n.fields ?? {}).map(([k, v]) => `${k} is ${JSON.stringify(v)}`).join(' and ') || 'the answer is returned' }
      : { node: n.id, name: `Use ${n.tool}`, given: n.group <= 1 ? 'a request is received' : 'the earlier results are known',
          when: `the agent calls ${n.tool} with ${Object.entries(n.args ?? {}).map(([k, v]) =>
            (v && typeof v === 'object' && 'value' in v ? `${k} ${JSON.stringify(v.value)}` : `<${k.toUpperCase()}>`)).join(', ') || 'no arguments'}`,
          then: `the ${n.tool} result is known` }),
    facts: [],
  };
}

function policyMessage(s: StepRow): string | null {
  const bad = (s.policy_result ?? []).filter((p: any) => p.outcome !== 'pass' && p.outcome !== 'warn');
  if (bad.length) return bad.map((p: any) => `${p.policy}: ${p.message ?? p.outcome}`).join('; ');
  if (s.error) return typeof s.error === 'string' ? s.error : JSON.stringify(s.error);
  return null;
}

function scriptContext(ctx: RunContext): ScriptContext {
  const steps = ctx.steps.map((s) => ({
    tool: s.tool_name, kind: s.kind, args: s.args, status: s.status, result: s.result, error: s.error, message: policyMessage(s), thought: s.thought,
  }));
  const planStep = currentPlan(ctx.steps);
  const lastCheck = ctx.steps.filter((s) => s.kind === 'check').at(-1);
  const acted = ctx.steps.filter((s) => ['tool', 'subagent', 'output'].includes(s.kind)).at(-1);
  const revision = lastCheck && ['revise', 'adjust'].includes(lastCheck.args?.verdict) && (!acted || acted.seq < lastCheck.seq) ? lastCheck.args.reason : null;
  return {
    agent: ctx.agent.name,
    input: ctx.run.input,
    steps,
    plan: ctx.plan,
    skills: ctx.skills ?? [],
    model: ctx.model?.name ?? null,
    ownPlan: planStep?.thought ?? null,
    todo: planStep?.args?.items ?? [],
    revision,
    history: ctx.thread?.history ?? [],
    threadSummary: ctx.thread?.summary ?? null,
    finalOnly: !!ctx.finalOnly,
    userSaid: [
      typeof ctx.run.input === 'string' ? ctx.run.input : JSON.stringify(ctx.run.input),
      ...ctx.steps.flatMap((s) => (s.kind === 'message' && s.thought ? [s.thought]
        : s.tool_name === 'ask_user' && s.status === 'committed' && s.result?.answer ? [String(s.result.answer)] : [])),
    ],
    done: (tool) => steps.filter((s) => s.tool === tool && s.status === 'committed').at(-1),
    last: (tool) => steps.filter((s) => s.tool === tool).at(-1),
  };
}

/** The plan in force: the latest plan step that was committed (not rejected or awaiting sign-off). */
export function currentPlan(steps: StepRow[]): StepRow | undefined {
  return steps.filter((s) => s.kind === 'plan' && s.status === 'committed').at(-1);
}

const MARK: Record<string, string> = { pending: '[ ]', in_progress: '[~]', done: '[x]', dropped: '[-]' };
/** Render to-do items as a checklist. */
export function renderTodo(items: TodoItem[]): string {
  return items.map((i) => `${MARK[i.status] ?? '[ ]'} ${i.task}${i.output ? ` → ${i.output}` : ''}`).join('\n');
}

/** Turns on one step before the model is told to change approach, and before the runtime drops it. */
export const STEP_TURNS_WARN = 8, STEP_TURNS_DROP = 16;

/**
 * The step to work on now, said at the end of every turn while the plan has one open: what it reads, what it
 * produces, when it's done. A concrete step keeps a weak model from wandering, but "this step only" made every
 * step (and every tick of the list) a round trip, so later steps that don't depend on it may share the turn.
 * One that has spent too long on a step is told to change approach (and the runtime drops it later).
 */
export function currentStepNote(ctx: { steps: StepRow[]; finalOnly?: boolean; stepTurns?: number }): string | null {
  if (ctx.finalOnly) return null;
  const items: TodoItem[] = currentPlan(ctx.steps)?.args?.items ?? [];
  const cur = items.find((i) => i.status === 'in_progress') ?? items.find((i) => i.status === 'pending');
  if (!cur) return null;
  const n = items.indexOf(cur) + 1;
  let t = `Current step (${n} of ${items.length}): ${cur.task}.`;
  if (cur.inputs?.length) t += ` It reads ${cur.inputs.join(', ')}.`;
  if (cur.output === 'answer') t += ' It ends with your answer.';
  else if (cur.output) t += ` It produces ${cur.output}: it is done when that file exists${cur.check ? ` and ${cur.check}` : ''}.`;
  else if (cur.check) t += ` It is done when ${cur.check}.`;
  t += ' Work on this step; calls for later steps that don\'t need its results can go in the same turn. Mark steps done with update_plan in the same turn as the calls that finish them.';
  if ((ctx.stepTurns ?? 0) >= STEP_TURNS_WARN) {
    t += ` This step has taken ${ctx.stepTurns} turns: change your approach (rewrite the step with update_plan) or mark it dropped and go on; `
      + `after ${STEP_TURNS_DROP} it is dropped for you.`;
  }
  return t;
}
/** Turn a plan written as a numbered or bulleted list into to-do items. */
export function parsePlanItems(text: string): TodoItem[] {
  return text.split('\n')
    .map((l) => l.match(/^\s*(?:\d+[.)]|[-*•]|\[[ x~-]\])\s+(.*\S)/i)?.[1])
    .filter((t): t is string => !!t)
    .map((task) => ({ task: task.replace(/^\[[ x~-]\]\s*/i, ''), status: 'pending' as const }));
}

// an image's base64 isn't read as text: a model charges about (width × height) / 750 tokens, at most ~1,600 per image
const estTokens = (v: unknown) => Math.ceil(JSON.stringify(v ?? '', (k, x) => (k === 'source' && x?.type === 'base64' ? 'x'.repeat(6400) : x)).length / 4);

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
  async call(ctx: RunContext, onDelta?: DeltaHandler): Promise<ModelTurn> {
    const turn = this.set(ctx).act(scriptContext(ctx));
    if (onDelta) {   // stream like a real model would: prose first, then the reply as it is "written"
      const chunks = async (kind: 'text' | 'reply', text: string) => {
        for (let i = 0; i < text.length; i += 8) { onDelta({ kind, text: text.slice(i, i + 8) }); await new Promise((r) => setImmediate(r)); }
      };
      if (turn.thought) await chunks('text', turn.thought);
      const key = turn.final ? REPLY_FIELDS.find((k) => typeof (turn.final as any)[k] === 'string') : undefined;
      if (key) await chunks('reply', (turn.final as any)[key]);
    }
    return { ...turn, usage: this.usage(ctx, turn) };
  }
  async complete(ctx: RunContext, purpose: CompletionPurpose, input: string): Promise<Completion> {
    // extraction works without a script for the agent (falls back to the template wording)
    const set = (purpose === 'extract' || purpose === 'reuse' || purpose === 'same_entity' || purpose === 'extract_graph' || purpose === 'suggest_rule') && !this.scripts[ctx.agent.name] ? { act: () => ({}) } as ScriptSet : this.set(ctx);
    const c = scriptContext(ctx);
    let text: string;
    if (purpose === 'plan') {
      text = set.plan?.(c, input || undefined) ?? `1. Use ${ctx.tools.filter((t) => t.kind !== 'builtin').map((t) => t.name).join(', ')} as needed\n2. Answer`;
    } else if (purpose === 'progress') {
      text = JSON.stringify(set.progress?.(c, input) ?? { verdict: 'continue', reason: 'On track.' });
    } else if (purpose === 'review') {
      text = JSON.stringify(set.review?.(c, JSON.parse(input)) ?? { verdict: 'approve', reason: 'The answer follows from the results.' });
    } else if (purpose === 'suggest_rule') {
      text = JSON.stringify(set.suggest_rule?.(c, JSON.parse(input)) ?? {});
    } else if (purpose === 'extract_graph') {
      text = JSON.stringify(set.extract_graph?.(c, input) ?? { entities: [], relations: [] });
    } else if (purpose === 'same_entity') {
      text = JSON.stringify(set.same_entity?.(c, JSON.parse(input.slice(input.indexOf('{')))) ?? { same: false, reason: 'scripted: not sure' });
    } else if (purpose === 'reuse') {
      text = JSON.stringify(set.reuse?.(c, JSON.parse(input.slice(input.indexOf('{')))) ?? { make: 'none', reason: 'scripted: nothing to keep' });
    } else if (purpose === 'extract') {
      text = JSON.stringify(set.extract?.(c, JSON.parse(input.slice(input.indexOf('{')))) ?? templateExtraction(JSON.parse(input.slice(input.indexOf('{')))));
    } else if (purpose === 'summarize_thread') {
      text = set.summarize_thread?.(c, input) ?? `Summary of the earlier conversation: ${input.slice(0, 600)}`;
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
  // every agent is Pingu to the person using it (Studio shows the penguin on every answer); without this, an agent whose
  // instructions don't say who it is answers "who are you?" as its model ("I'm <model>, made by <vendor>")
  if (ctx.agent.name) s += `\n\nWho you are: you are Pingu, the assistant in Agentgres, working here as the "${ctx.agent.name}" agent. If asked who you are, say you are Pingu and what you can do here. Never introduce yourself as the underlying AI model or its maker; if asked which model runs you, you may say.`;
  // services connected on the Connections page: say which, so a request about one of them reaches for its tools
  const services = [...new Set((ctx.tools ?? []).filter((t) => t.kind === 'mcp' && /^[a-z][a-z0-9_]*__/.test(t.name) && (t as any).target?.server)
    .map((t) => String((t as any).target.server)))].sort();
  if (services.length) s += `\n\nConnected services: ${services.join(', ')}. Their tools are named <service>__<tool> (e.g. ${services[0]}__…)${ctx.toolSearch ? '; if one you need isn\'t listed, find it with search_tools' : ''}. Use them for anything kept in these services.`;
  const ts = ctx.toolSearch;
  // with tool search and many skills, only the loaded ones are listed; search_tools finds the rest
  const skills = (ctx.skills ?? []).filter((k) => !ts?.hiddenSkills || k.loaded);
  if (skills.length) {
    const list = skills.map((k) => `- ${k.name}${k.loaded ? ' (loaded)' : ''}: ${k.description}`).join('\n');
    s += `\n\nSkills you can load with load_skill when a task matches:\n${list}`;
  }
  if (ts && (ts.hidden || ts.hiddenSkills)) {
    const more = [ts.hidden ? `${ts.hidden} more tool${ts.hidden === 1 ? '' : 's'}` : '', ts.hiddenSkills ? `${ts.hiddenSkills} more skill${ts.hiddenSkills === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ');
    s += `\n\nYou have ${more} than shown. Before saying you can't do something, use search_tools: describe what you want to do, and the tools that fit are loaded for the rest of the task.`;
  }
  if (ctx.feed && ctx.tools.some((t) => t.name === 'search_feed')) {
    s += `\n\nAgents here share the tools, skills and agents they make in a feed: check search_feed before writing code or working out a procedure.`;
  }
  if (ctx.vocabulary?.length) {
    s += '\n\nWhat follows from the facts is worked out by the database, not by you: for anything prove knows about, ask prove and explain its answer. Never say '
      + 'something is proven, safe or certain because it seems likely. When prove says unknown, say what is missing, or get it and ask again.';
  }
  const o = ctx.agent.options ?? {};
  const can = [o.build_tools && 'build_tool', o.write_skills && 'write_skill', o.create_agents && 'create_agent',
    o.build_apps && 'define_entity, define_action, define_surface, define_automation, define_connector, define_app'].filter(Boolean) as string[];
  if (can.length) {
    s += `\n\nKeep what you make for next time (${can.join(', ')}) only when the request will clearly recur (it says so, or you `
      + 'followed a remembered plan) or you are about to repeat the same code or procedure. Keep it general; skip one-offs.';
  }
  return s;
}

/**
 * An image a tool returned for the model to look at (Pingu's view_image): a result, or its one row, with
 * media_type image/png|jpeg|gif|webp and image_base64. Any tool can return one this way.
 */
export function stepImage(s: Pick<StepRow, 'status' | 'result'>): { media_type: string; data: string } | null {
  if (s.status !== 'committed') return null;
  const r: any = Array.isArray(s.result) && s.result.length === 1 ? s.result[0] : s.result;
  if (!r || typeof r !== 'object' || typeof r.image_base64 !== 'string' || !r.image_base64) return null;
  return /^image\/(png|jpeg|gif|webp)$/.test(r.media_type ?? '') ? { media_type: r.media_type, data: r.image_base64 } : null;
}
/** How many of a run's newest images the model is shown (each costs about a thousand tokens on every turn). */
export const IMAGES_SHOWN = 3;

function stepText(s: StepRow, shown?: boolean) {
  if (s.status === 'committed') {
    if (s.kind === 'output') return 'accepted';
    if (stepImage(s)) {   // the bytes go to the model as a picture, never as text
      const strip = (r: any) => ({ ...r, image_base64: shown === false ? '(looked at earlier: view it again to see it)' : '(the image, attached)' });
      return JSON.stringify(Array.isArray(s.result) ? (s.result as any[]).map(strip) : strip(s.result));
    }
    return JSON.stringify(s.result);
  }
  return `${s.status}: ${policyMessage(s) ?? 'not executed'}`;
}

/**
 * How a remembered plan is shown to a run: the approach, not the earlier run's things. Steps whose tools this
 * run doesn't have (an agent since deleted, a built tool with a bad record, another agent's made agent) are
 * left out, and the literal values a step wrote or carried (file paths and contents, code, a task handed to an
 * agent, anything long) are shown as "…" for this run to fill in: they named files and results of that run,
 * which aren't here. Short values for reading tools (a search query, a URL) stay, as hints.
 */
interface PlanView { has(tool: string): boolean; writes(tool: string): boolean }
export function planView(ctx: RunContext): PlanView {
  const names = new Set(toolSchemas(ctx).map((t) => t.name));
  const writes = new Set(ctx.tools.filter((t) => t.side_effect !== 'read' || t.kind === 'agent').map((t) => t.name));
  return { has: (t) => names.has(t), writes: (t) => writes.has(t) };
}

/** Said with every remembered plan: it carries the approach, not that run's files, agents or results. */
const REMEMBERED_NOTE = 'The remembered plan is from an earlier run: its files, agents and results are not here. Make what you need in this run '
  + '(write a file before you edit it) and fill in each "…" for this task.';

/** One remembered argument: where its value came from (the request, an earlier result, or a literal). */
/** A value that named something of the earlier run: a file in its workspace (outputs/docs/document-2.md) or an id. A
 *  remembered read_file(path = "outputs/…") sent a new conversation looking for a file that was never in it. */
const RUN_SPECIFIC = /^(?:[\w.-]+\/)+[\w .-]+\.\w{1,5}$|^[\w .-]+\.(?:md|txt|csv|tsv|json|xlsx?|docx?|pptx?|pdf|html?|png|jpe?g|gif|svg|ipynb)$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function argText(name: string, src: any, tool?: string, view?: PlanView): string {
  if (!src || typeof src !== 'object') return name;
  if ('value' in src && view && tool && (view.writes(tool) || JSON.stringify(src.value).length > 60
    || (typeof src.value === 'string' && !/^https?:/i.test(src.value) && RUN_SPECIFIC.test(src.value.trim())))) return `${name} = …`;
  if ('value' in src) return `${name} = ${JSON.stringify(src.value)}`;
  if (src.from === 'input') return `${name} ← request`;
  if (src.path) return `${name} ← ${src.tool} ${src.path}`;
  return `${name} = ?`;
}

/** One call in a remembered plan or graph: tool(args) or the answer's outcome fields. */
export function callText(n: PlanNode, view?: PlanView): string {
  if (n.kind === 'answer' || n.kind === 'stop') {
    const f = Object.entries(n.fields ?? {}).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ');
    return n.kind === 'stop' ? `stop (${f || 'no answer'})` : `answer${f ? ` with ${f}` : ''}`;
  }
  return `${n.tool}(${Object.entries(n.args ?? {}).map(([k, v]) => argText(k, v, n.tool, view)).join(', ')})`;
}

/** A remembered plan as a short checklist (identical matches) — cheaper to carry than full Gherkin. */
const usable = (n: { kind?: string; tool?: string }, view?: PlanView) => !view || n.kind === 'answer' || n.kind === 'stop' || !n.tool || view.has(n.tool);

export function planChecklist(plan: Plan | null | undefined, view?: PlanView): string {
  if (plan?.version === 2 && Array.isArray(plan.nodes)) {
    const groups = new Map<number, PlanNode[]>();
    for (const n of plan.nodes) if (usable(n, view)) (groups.get(n.group) ?? groups.set(n.group, []).get(n.group)!).push(n);
    return [...groups.entries()].sort((a, b) => a[0] - b[0])
      .map(([, ns], i) => `${i + 1}. ${ns.map((n) => callText(n, view)).join(' and ')}${ns.length > 1 ? ' (in parallel)' : ''}`).join('\n');
  }
  const steps = (plan?.steps ?? []).filter((s) => usable(s, view));
  if (!steps.length) return '';
  return steps.map((s, i) => `${i + 1}. ${s.tool}(${(s.args ?? []).join(', ')})`).join('\n');
}

/**
 * A goal's merged graph as a branching checklist: shared steps once, then one indented block per
 * branch with the condition the remembered runs saw at the branch point.
 */
export function graphChecklist(graph: PlanGraph | null | undefined, view?: PlanView): string {
  const nodes = new Map((graph?.nodes ?? []).map((n) => [n.id, n]));
  const edges = graph?.edges ?? [];
  const order = new Map((graph?.nodes ?? []).map((n, i) => [n.id, i]));
  // branches in the order they were first remembered
  const kids = (id: string | null) => edges.filter((e) => (e.from ?? null) === id).sort((a, b) => (order.get(a.to) ?? 0) - (order.get(b.to) ?? 0));
  const lines: string[] = [];
  const walk = (id: string, indent: string, n: number): void => {
    const node = nodes.get(id);
    if (!node) return;
    const calls = (node.calls ?? []).filter((c) => usable(c, view));
    if (!calls.length) return branch(kids(id), indent, n);   // nothing this run can do there: on to what follows
    lines.push(`${indent}${n}. ${calls.map((c) => callText(c, view)).join(' and ')}${calls.length > 1 ? ' (in parallel)' : ''}`);
    branch(kids(id), indent, n + 1);
  };
  const branch = (out: typeof edges, indent: string, n: number): void => {
    if (out.length === 1) return walk(out[0].to, indent, n);
    for (const e of out) {
      const seen = e.seen ? ` (seen in ${e.seen} run${e.seen === 1 ? '' : 's'})` : '';
      lines.push(`${indent}- If ${e.when ?? 'the other branches do not apply'}${seen}:`);
      walk(e.to, `${indent}   `, n);
    }
  };
  branch(kids(null), '', 1);
  return lines.join('\n');
}

/**
 * Turn the run into a Messages-style conversation. Steps up to run.summary_upto_seq are replaced
 * by the compaction summary; the agent's plan and any remembered plan are pinned in the first message.
 */
/** A Messages-API content block: text, an image, a tool call, or a tool's result (text, or text and images). */
type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; is_error: boolean; content: string | ContentBlock[] };

/** A turn of the conversation sent to a model, as the Messages API takes it. */
export interface ApiMessage { role: 'user' | 'assistant'; content: ContentBlock[] }

/** Add text to the last user message (or a new one), as Messages-API content. */
function appendUserText(msgs: ApiMessage[], text: string) {
  const last = msgs[msgs.length - 1];
  if (last?.role === 'user') last.content.push({ type: 'text', text });
  else msgs.push({ role: 'user', content: [{ type: 'text', text }] });
}

/** The messages for a model turn: the conversation, then this turn's notes (the current plan step, turns left,
 *  or that this is the last turn). */
export function turnMessages(ctx: RunContext): ApiMessage[] {
  const messages = buildMessages(ctx);
  if (ctx.finalOnly) appendUserText(messages, LAST_TURN_NOTE);
  else {
    const step = currentStepNote(ctx); if (step) appendUserText(messages, step);
    const low = lowTurnsNote(ctx); if (low) appendUserText(messages, low);
  }
  return messages;
}

/** The attached files' text the executor found at the start (agent option attachments_sql), for the first message. */
function attachedText(steps: StepRow[]): string {
  const files = steps.find((s) => s.kind === 'note' && s.args?.source === 'attachments')?.args?.files as { path: string; text: string; chars: number }[] | undefined;
  if (!files?.length) return '';
  return `\n\nThe text of the attached files is below: work from it, without reading them again.`
    + files.map((f) => `\n\n--- ${f.path}${f.text.length < f.chars ? ` (the first ${f.text.length.toLocaleString('en-US')} of ${f.chars.toLocaleString('en-US')} characters: read_file or run_python for the rest)` : ''}\n${f.text}`).join('');
}

/** The apps made for the person, found at the start for an agent that builds apps (build_apps), for the first message. */
function knownApps(steps: StepRow[]): string {
  const apps = steps.find((s) => s.kind === 'note' && s.args?.source === 'apps')?.args?.apps as any[] | undefined;
  if (!apps?.length) return '';
  const line = (a: any) => `- ${a.name}: ${a.title ?? a.name}${a.description ? `, ${a.description}` : ''} (${[
    a.in_this_conversation ? 'made in this conversation' : a.conversation ? `made in the conversation "${a.conversation}"` : null,
    a.made_for_you === undefined && !a.in_this_conversation ? 'made for someone else' : null,
    a.changed ? `last changed ${a.changed}` : null,
    a.asked ? `asked: "${a.asked}"` : null].filter(Boolean).join('; ')})`;
  return `\n\nApps made for the person, this conversation's first, then newest first (read_app reads one by its name):\n${apps.map(line).join('\n')}`;
}

export function buildMessages(ctx: RunContext): ApiMessage[] {
  const input = typeof ctx.run.input === 'string' ? ctx.run.input : JSON.stringify(ctx.run.input);
  const upto = ctx.run.summary_upto_seq ?? 0;
  const history = ctx.thread?.history ?? [];
  const earlier = ctx.thread?.summary ? `Summary of the earlier conversation:\n${ctx.thread.summary}\n\n` : '';
  let first = history.length || earlier
    ? `${earlier}Conversation so far${earlier ? ' (since that summary)' : ''}:\n${history.map((m) => `${m.role === 'user' ? 'User' : 'You'}: ${m.content}`).join('\n') || '(nothing yet)'}\n\nThe user's new message:\n${input}`
    : `Task input:\n${input}`;
  const ownPlan = currentPlan(ctx.steps);
  if (ctx.plan && ownPlan?.args?.source !== 'memory') {   // a remembered plan already in use is the to-do list
    const view = planView(ctx);
    const steps = (ctx.plan.source === 'identical' && ctx.plan.graph ? graphChecklist(ctx.plan.graph, view) : planChecklist(ctx.plan.plan, view))
      || ctx.plan.gherkin;
    first += ctx.plan.source === 'identical'
      ? (ctx.plan.graph
        ? `\n\nWhat worked for this kind of request before (follow the branch whose condition holds; conditions are what earlier runs saw, not rules):\n${steps}`
        : `\n\nA plan that worked for this kind of request before (follow its approach unless a condition fails):\n${steps}`)
      : ctx.plan.source === 'structural'
        ? `\n\nA procedure that worked for related requests (same tools in the same order; adapt the arguments to this task):\n${steps}`
        : `\n\nA similar plan that worked before (use as an example):\n${steps}`;
  }
  if (ctx.plan) first += `\n\n${REMEMBERED_NOTE}`;   // also when the remembered plan became the to-do list
  if (ownPlan?.args?.items?.length) {
    first += `\n\nYour to-do list ([ ] pending, [~] in progress, [x] done, [-] dropped).`
      + `${ctx.tools.some((t) => t.name === 'update_plan') ? ' Keep it current with update_plan as you work or when the plan changes.' : ''}\n${renderTodo(ownPlan.args.items)}`;
  } else if (ownPlan?.thought && ownPlan.args?.source !== 'memory') first += `\n\nYour plan for this task:\n${ownPlan.thought}`;
  // what the context graph knows that bears on the task (the executor looked it up at the start: a note step)
  const known = ctx.steps.find((s) => s.kind === 'note' && s.args?.source === 'context');
  const about = known?.args?.about_user as string[] | undefined;
  if (about?.length) first += `\n\nAbout the person you're working with (what they told you earlier):\n${about.map((l) => `- ${l}`).join('\n')}`;
  if (known?.thought) first += `\n\nWhat's known from earlier work (remembered facts, newest first where they conflict; check anything that matters before relying on it):\n${known.thought}`;
  first += attachedText(ctx.steps) + knownApps(ctx.steps);
  if (ctx.run.summary && upto > 0) first += `\n\nSummary of earlier work (older steps were compacted):\n${ctx.run.summary}`;
  const msgs: ApiMessage[] = [{ role: 'user', content: [{ type: 'text', text: first }] }];

  const bySeq = new Map<number, StepRow[]>();
  for (const s of ctx.steps) {
    if (s.seq <= upto) continue;
    if (s.status === 'awaiting_approval' || s.status === 'allowed' || s.status === 'running') continue;
    if (s.kind === 'plan' || s.kind === 'compaction') continue;
    (bySeq.get(s.seq) ?? bySeq.set(s.seq, []).get(s.seq)!).push(s);
  }
  const addUserText = (text: string) => appendUserText(msgs, text);
  // the newest few images are sent as pictures; older ones are named, so the model can view one again
  const shownImages = new Set(ctx.steps.filter((s) => s.seq > upto && stepImage(s)).slice(-IMAGES_SHOWN).map((s) => s.step_id));
  for (const [, group] of [...bySeq.entries()].sort((a, b) => a[0] - b[0])) {
    if (group[0].kind === 'message') {   // the user wrote while the agent was working
      addUserText(`New message from the user: ${group[0].thought ?? ''}`);
      continue;
    }
    if (group[0].kind === 'note' && ['context', 'attachments', 'apps'].includes(group[0].args?.source)) continue;   // shown in the first message
    if (group[0].kind === 'note' && group[0].args?.source === 'system') {   // the executor speaking, not the model
      addUserText(group[0].thought ?? '');
      continue;
    }
    if (group[0].kind === 'check') {
      const v = group[0].args ?? {};
      const label = v.phase === 'progress' ? 'Progress review' : v.phase === 'checks' ? 'Automatic checks on your answer' : 'Self-check before answering';
      if (v.verdict === 'revise' || v.verdict === 'adjust') addUserText(`${label}: ${v.verdict}. ${v.reason ?? ''}`.trim());
      continue;
    }
    const assistant: ContentBlock[] = [];
    const results: ContentBlock[] = [];
    if (group[0].thought && !REASONING_KINDS.has(group[0].kind)) assistant.push({ type: 'text', text: group[0].thought });
    if (group[0].kind === 'note' && group[0].thought) assistant.push({ type: 'text', text: group[0].thought });
    for (const s of group) {
      if (REASONING_KINDS.has(s.kind)) continue;
      const id = `toolu_${s.step_id.replace(/-/g, '')}`;
      assistant.push({ type: 'tool_use', id, name: s.kind === 'output' ? FINAL_TOOL : s.tool_name as string, input: s.args ?? {} });
      const img = stepImage(s);
      if (img) {
        const shown = shownImages.has(s.step_id);
        results.push({ type: 'tool_result', tool_use_id: id, is_error: false, content: [{ type: 'text', text: stepText(s, shown) },
          ...(shown ? [{ type: 'image' as const, source: { type: 'base64' as const, media_type: img.media_type, data: img.data } }] : [])] });
        continue;
      }
      results.push({ type: 'tool_result', tool_use_id: id, content: stepText(s), is_error: s.status !== 'committed' });
    }
    if (!assistant.length) continue;
    msgs.push({ role: 'assistant', content: assistant });
    msgs.push({ role: 'user', content: results.length ? results : [{ type: 'text', text: 'Continue.' }] });
  }
  return msgs;
}

export function toolSchemas(ctx: RunContext) {
  const tools = (ctx.toolSearch?.offered ?? ctx.tools).map((t) => ({ name: t.name, description: t.description, input_schema: t.params_schema }));
  tools.push({
    name: FINAL_TOOL,
    description: 'Give your final answer and end the task. Call it once, when the work is done (or when you can do no more: then say what is missing).',
    input_schema: finalSchema(ctx),
  });
  return tools;
}

function finalSchema(ctx: RunContext) {
  const schema = ctx.agent.output_schema ?? { type: 'object', properties: { answer: { type: 'string',
      description: 'Your reply to the person who asked (Markdown): the answer first, then the details, and the paths of files you made' } }, required: ['answer'] };
  return checksClaims(ctx) ? withClaims(schema) : schema;
}

/** Plain-text rendering of steps, used when asking a model to summarize history. */
export function renderSteps(steps: StepRow[], maxChars = 800): string {
  return steps.filter((s) => s.kind !== 'compaction').map((s) => {
    if (s.kind === 'plan') return `[plan${s.status === 'committed' ? '' : ` ${s.status}`}] ${s.thought}`;
    if (s.kind === 'note') return `[thought] ${s.thought}`;
    if (s.kind === 'check') return `[${s.args?.phase ?? 'self'}-check] ${s.args?.verdict}: ${s.args?.reason ?? ''}`;
    return `[${s.seq}] ${s.kind === 'output' ? FINAL_TOOL : s.tool_name}(${JSON.stringify(s.args)}) -> ${stepText(s).slice(0, maxChars)}`;
  }).join('\n');
}

const PURPOSE_PROMPTS: Record<CompletionPurpose, string> = {
  plan: 'First decide whether this task needs any of the available tools. If it does not (a greeting, small talk, a general question, '
    + 'or a request outside your job that you will decline or answer briefly), reply with exactly NO_PLAN and nothing else. '
    + 'Otherwise write a numbered plan in as few steps as the task needs (at most 7), naming every tool you will use by its exact name (a plan that needs sign-off lets only the tools it names run). Reply with the plan only.',
  progress: 'You are a second pair of eyes partway through this task. Compare the plan with what has happened. Reply with JSON only: {"verdict":"continue"|"adjust","reason":"one or two sentences","plan":["optional revised to-do items"]}. Choose adjust if a step failed and the approach should change, results contradict the plan, the agent is repeating itself or drifting from the task; say what to do differently.',
  review: 'You are checking a proposed final answer before it is returned. Compare it with the task, the plan and the tool results. Reply with JSON only: {"verdict":"approve"|"revise","reason":"one sentence"}. Choose revise only if the answer is wrong, unsupported by the results, or incomplete.',
  extract: 'You turn one successful agent run into reusable procedure memory. For every node of the plan write one Gherkin scenario: name (a short imperative title), given (the situation, including any condition that led to this step), when (must name the tool the node calls and describe its arguments by role), then (what becomes known or done). For answer nodes, when is "the agent answers". Replace every concrete value from this run (IDs, names, amounts, dates, emails) with a placeholder in angle brackets named after its role, like <ORDER_ID> or <AMOUNT>; keep thresholds that come from rules or policies literal. Give the plan a short title. Optionally list durable facts learned as {subject, predicate, object}; never personal data. Reply with JSON only: {"title":"...","scenarios":[{"node":"n1","name":"...","given":"...","when":"...","then":"..."}],"facts":[]}',
  extract_graph: 'You keep an organization\'s memory from the work its agents do. Below is what one task saw and made, as labeled passages: '
    + '[goal] (the person\'s message), [S<n>] for a step, [F<n>] for a file, [answer]. Reply with JSON only: '
    + '{"entities": [{"name": "...", "type": "service", "sources": ["S3"]}], '
    + '"relations": [{"subject": "...", "relation": "depends on", "object": "...", "source": "S3", "confidence": 0.7}], '
    + '"facts": [{"subject": "me", "predicate": "role", "value": "...", "source": "goal"}]}.\n'
    + 'entities: the things worth knowing next time (systems, services, products, projects, teams, companies, places, documents, datasets), '
    + 'each with the labels of the passages that mention it. relations: what the passages state plainly between them (owns, depends on, '
    + 'located in, part of, replaces, supplies, uses), with the label it comes from and your confidence (0.3 to 0.9). For both, leave out private '
    + 'individuals, anything personal, secrets, guesses and generic words (data, report, task), and never use a file\'s path or name '
    + '(outputs/…, report.pdf): name what the file is about.\n'
    + 'facts: only what the person said themselves, in [goal] or a step where "the person wrote" or "answered", that will still be true '
    + 'next time. About themselves, subject "me" (name, role, team, employer, location, current projects, how they like answers); about their '
    + 'work, the thing\'s name (who owns a service, what a term means here). Leave out what tools found or the agent wrote, one-off details of '
    + 'this request, anything they asked to forget, and never health, money, family, contact details, passwords or ID numbers.\n'
    + 'Empty lists are a fine answer.',
  suggest_rule: 'An agent keeps making or asking about the same kind of claim, and the database can\'t prove it. Below are the claims, the predicates it knows, '
    + 'the rules it has or a person turned down, and some facts. If one general rule would settle such claims, write it: conclusion(X) :- premise(X, Y), other(Y, \'value\'). '
    + 'Capitalized names stand for anything; values are in quotes; use only the listed predicates, each with the arguments its form shows; every variable of the conclusion must '
    + 'be in a premise, and premises must share variables. It must hold every time, not usually: a rule about particular names, or one that only fits these facts, is worse than none. '
    + 'Reply with JSON only: {"name": "snake_case", "rule": "…", "why": "one or two sentences for the person who decides, with when it might not hold"}, or {} when there is no such rule.',
  same_entity: 'You are keeping a knowledge graph tidy. Two names were recorded separately, and their meanings are close. Decide whether they '
    + 'name the same thing (one entity, as with "billing" and "Billing Service", or an abbreviation and its full name), using the names and what '
    + 'is known about each. Different things that are merely related (a team and its lead, a service and its database) are not the same. '
    + 'When unsure, say not the same. Answer with JSON only: {"same": true or false, "reason": "<one short sentence>"}.',
  reuse: 'You are looking back at a task you just finished, to decide whether something in it is worth keeping for you and other agents '
    + 'next time. Most tasks are one-offs: make nothing unless a kind of request will clearly come up '
    + 'again (similar earlier requests, a learned plan that was reused, or the request itself says regularly, every month, again) or the work is '
    + 'plainly general. Never make something the feed already has, and never for a single fact lookup or small talk. Choose at most one, from you_may_make:\n'
    + '- tool: the run wrote or ran code for a calculation or transformation that takes different inputs each time. Write a general, parameterized '
    + 'function: args {name (snake_case), description, language (python or javascript), params [{name, type, description}], code (arguments are in '
    + 'input; the value of the last expression is the result; no return, standard library only, no network or files), test {args, expect}} where '
    + 'the test is a small example with the exact result it must give.\n'
    + '- skill: the run worked out a procedure (steps, checks, order, pitfalls) for a kind of request that will recur and no skill of yours covers '
    + 'it. args {name (lower-case words joined by hyphens), description (when to use it), instructions (Markdown steps, general: no values from this '
    + 'run), tools (only tools agents built, may be empty)}.\n'
    + '- agent: a distinct, recurring kind of work best handed off whole, with its own instructions and tools. Be most sparing with this. '
    + 'args {name (snake_case), description (what it does and returns), instructions, tools (catalog tool names), skills}.\n'
    + 'Reply with JSON only: {"make":"none"|"tool"|"skill"|"agent","reason":"one sentence on why, citing the evidence","args":{...}}',
  summarize: 'Summarize the earlier steps of this task for your own use: what was done, decisions, and what is still open. '
    + 'Keep the exact figures you will need (numbers, dates, names), source URLs and the paths of files written: you won\'t see these steps again, '
    + 'and fetching or computing them again wastes turns. Be concise but keep every fact needed to finish.',
  summarize_thread: 'Summarize the earlier part of this conversation for your own use. Keep what the user asked for and why, '
    + 'facts, names, numbers and preferences they gave, what was decided or answered and what you committed to, and anything still open. '
    + 'Fold in the earlier summary, if there is one. Write plain notes, not a transcript. Be concise but drop nothing a later reply could need.',
};

/** The single-turn, tool-less request used for planning, reviews and summaries (shared by providers). */
export function completionPrompt(ctx: RunContext, purpose: CompletionPurpose, input: string) {
  const task = typeof ctx.run.input === 'string' ? ctx.run.input : JSON.stringify(ctx.run.input);
  const tools = ctx.tools.filter((t) => t.kind !== 'builtin').map((t) => `- ${t.name}: ${t.description}`).join('\n');
  const plan = currentPlan(ctx.steps)?.thought ?? '(none)';
  const content = purpose === 'extract' || purpose === 'reuse' || purpose === 'summarize_thread' || purpose === 'suggest_rule' ? input : purpose === 'plan'
    ? `Task:\n${task}\n\nAvailable tools:\n${tools}${ctx.plan ? `\n\nA plan that worked before:\n${ctx.plan.gherkin}` : ''}${input ? `\n\n${input}` : ''}`
    : purpose === 'review'
      ? `Task:\n${task}\n\nPlan:\n${plan}\n\nSteps and results:\n${renderSteps(ctx.steps)}\n\nProposed final answer:\n${input}`
      : purpose === 'progress'
        ? `Task:\n${task}\n\nPlan:\n${plan}\n\n${ctx.run.summary ? `Earlier summary:\n${ctx.run.summary}\n\n` : ''}Recent steps:\n${input}`
        : `Task:\n${task}\n\n${ctx.run.summary ? `Earlier summary:\n${ctx.run.summary}\n\n` : ''}Steps to summarize:\n${input}`;
  return {
    system: `${ctx.agent.instructions}\n\n${PURPOSE_PROMPTS[purpose]}`,
    content,
    maxTokens: purpose === 'review' || purpose === 'progress' ? 400 : purpose === 'extract' || purpose === 'summarize_thread' || purpose === 'extract_graph' ? 2000 : purpose === 'reuse' ? 4000 : 1200,
  };
}

/** Token prices from the model row's options (per million tokens); defaults are placeholders, set real prices for budgets. */
/** A review for reuse on the model option review_model is priced with review_price_in_per_mtok / review_price_out_per_mtok. */
function reviewPriced(ctx: RunContext, purpose: CompletionPurpose): RunContext {
  const o = ctx.model?.options ?? {};
  if (purpose !== 'reuse' || !o.review_model) return ctx;
  return { ...ctx, model: { ...ctx.model!, options: { ...o, price_in_per_mtok: o.review_price_in_per_mtok ?? o.price_in_per_mtok,
                                                        price_out_per_mtok: o.review_price_out_per_mtok ?? o.price_out_per_mtok } } };
}

function priced(ctx: RunContext, tokens_in: number, tokens_out: number) {
  const o = ctx.model?.options ?? {};
  return { tokens_in, tokens_out, usd: (tokens_in * (o.price_in_per_mtok ?? 3) + tokens_out * (o.price_out_per_mtok ?? 15)) / 1e6 };
}

// ---------------------------------------------------------------- shared turn handling

/** A failed model call. transient: worth trying again later (overloaded, rate limited, network). */
export class ModelCallError extends Error {
  constructor(message: string, readonly transient: boolean) { super(message); this.name = 'ModelCallError'; }
}

/** Is this model-call failure likely to pass if the call is made again later? */
export function isTransientModelError(e: unknown): boolean {
  if (e instanceof ModelCallError) return e.transient;
  const m = errorMessage(e);
  if (/\b(400|401|403|404|413|422)\b|invalid_request|authentication|permission|not found|ValidationException|AccessDenied/i.test(m)) return false;
  return /\b(408|409|429|5\d\d)\b|overloaded|rate.?limit|throttl|ServiceUnavailable|InternalServer|ModelNotReady|ModelTimeout|ModelStreamError|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|fetch failed|socket hang up|network error|other side closed/i.test(m);
}

const TRANSIENT_STREAM_ERRORS = new Set(['overloaded_error', 'api_error', 'rate_limit_error', 'timeout_error']);

/** Output budgets to try when a turn is cut off by max_tokens: the configured one, then 4x, then 16x (capped). */
function outputBudgets(o: any): number[] {
  const first = Number(o.max_tokens ?? 4096);
  const cap = Number(o.max_tokens_cap ?? 32000);
  return [...new Set([first, Math.min(cap, first * 4), Math.min(cap, first * 16)])].filter((n) => n >= first);
}

const addUsage = (a: ModelTurn['usage'], b: ModelTurn['usage']) =>
  ({ tokens_in: a.tokens_in + b.tokens_in, tokens_out: a.tokens_out + b.tokens_out, usd: a.usd + b.usd });

/**
 * A tool call's arguments as an object. Some models (DeepSeek and Qwen behind compatible APIs, among others)
 * send them as a JSON string ("{\"path\": \"a.md\"}"), sometimes encoded twice; read as they came, every
 * field looked missing and the call was refused.
 */
export function toolArgs(input: unknown): unknown {
  let v = input;
  for (let i = 0; i < 2 && typeof v === 'string'; i++) {
    const t = v.trim();
    if (!t.startsWith('{') && !t.startsWith('"')) break;
    try { v = JSON.parse(t); } catch { break; }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? v : input ?? {};
}

/**
 * Turn the tool calls of one model response into a ModelTurn.
 * - A response cut off by max_tokens is not acted on: its last tool call may be incomplete.
 * - final_answer sent together with other tool calls is set aside: the tools run first, and the
 *   model answers again once it has seen their results (otherwise it could claim results it never got).
 */
function toTurn(uses: { name: string; input: any }[], text: string | undefined, usage: ModelTurn['usage'], truncated: boolean): ModelTurn {
  if (truncated) return { thought: text, toolCalls: [], usage, truncated: true };
  uses = uses.map((u) => ({ ...u, input: toolArgs(u.input) }));
  const final = uses.find((u) => u.name === FINAL_TOOL);
  const others = uses.filter((u) => u.name !== FINAL_TOOL);
  if (final && !others.length) return { thought: text, final: final.input ?? {}, toolCalls: [], usage };
  return { thought: text, toolCalls: others.map((u) => ({ name: u.name, args: u.input ?? {} })), usage };
}

/** Said to the model on its last allowed turn. */
const LAST_TURN_NOTE = 'You have reached the step limit for this task. Answer now with final_answer, using what you have; say what is unfinished or failed.';

/** Said once a run is near its turn limit, so it wraps up while it can still do so properly (until now it learned
 *  of the limit on its last turn, mid-research). Not on runs with a large allowance left. */
export function lowTurnsNote(ctx: { turnsLeft?: number; finalOnly?: boolean; agent: { max_steps: number } }): string | null {
  const left = ctx.turnsLeft;
  if (left === undefined || ctx.finalOnly || left > Math.max(3, Math.ceil(ctx.agent.max_steps * 0.2))) return null;
  return `You have ${left} turns left for this task. Stop gathering: use what you have to finish the work (write the file, `
    + `give the answer), and say what is still missing. Make calls you still need in parallel, in one turn.`;
}

// ---------------------------------------------------------------- Anthropic

/**
 * Time limits for a model request, from the model's options. A provider that accepts a request and then never
 * answers (or stops mid-stream) would otherwise hold the run forever: its executor keeps renewing the lease, so
 * no one takes over, and a parent waiting on it only learns at its deadline.
 *   request_timeout_ms       a whole non-streamed request (default 300000)
 *   connect_timeout_ms       until a streamed response starts (default 120000)
 *   stream_idle_timeout_ms   between parts of a streamed response (default 120000)
 * A request cut off by these is a transient error, so it's retried like a 529.
 */
export function modelTimeouts(o: Record<string, any> = {}) {
  const ms = (v: unknown, d: number) => (Number(v) > 0 ? Number(v) : d);
  return { request: ms(o.request_timeout_ms, 300_000), connect: ms(o.connect_timeout_ms, 120_000), idle: ms(o.stream_idle_timeout_ms, 120_000) };
}
/** fetch with a time limit; a timeout becomes a transient ModelCallError naming what timed out. */
async function fetchWithin(f: typeof fetch, url: string, init: RequestInit, ms: number, what: string): Promise<Response> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try { return await f(url, { ...init, signal: ac.signal }); }
  catch (e) {
    if (ac.signal.aborted) throw new ModelCallError(`${what}: no response within ${Math.round(ms / 1000)} s`, true);
    throw e;
  } finally { clearTimeout(t); }
}

/** Anthropic Messages API provider. Reads the API key from the model's secret_ref (`env:VAR`) or ANTHROPIC_API_KEY.
 *  Any service with an Anthropic-compatible Messages API works too (OpenRouter, a gateway): the model's base_url
 *  option, or ANTHROPIC_BASE_URL, is where requests go (https://openrouter.ai/api for OpenRouter). */
export class AnthropicModel implements ModelProvider {
  constructor(private opts: {
    apiKey?: string; baseUrl?: string; fetchImpl?: typeof fetch; maxRetries?: number;
    /**
     * anthropic-beta values sent with streamed requests. Default: fine-grained tool streaming. Without it
     * the API holds back a tool's input until the whole value is written, so a reply carried in
     * final_answer arrives in one piece at the end instead of as it is written. Pass [] to turn it off.
     */
    streamBetas?: string[];
  } = {}) {}

  private base(ctx: RunContext): string {
    // a model's own base_url only goes with its own key (secret_ref): the executor's ANTHROPIC_API_KEY is only ever
    // sent where the executor says (ANTHROPIC_BASE_URL)
    const own = ctx.model?.secret_ref?.startsWith('env:') ? ctx.model?.options?.base_url : undefined;
    const b = this.opts.baseUrl ?? own ?? process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com';
    return String(b).replace(/\/+$/, '').replace(/\/v1$/, '');   // https://openrouter.ai/api/v1 means the same
  }

  private key(ctx: RunContext) {
    const m = ctx.model;
    // in an enforced tenant a model's key comes from the executor's list too, like a tool's secrets
    if (ctx.enforced && m?.secret_ref?.startsWith('env:') && !secretAllowed(m.secret_ref.slice(4), this.base(ctx), true)) {
      throw new Error(`model ${m.name}: secret ${m.secret_ref} may not be used: list it in the executor's AGENTSQL_SECRET_ENV`);
    }
    const key = this.opts.apiKey
      ?? (m?.secret_ref?.startsWith('env:') ? process.env[m.secret_ref.slice(4)] : undefined)
      ?? process.env.ANTHROPIC_API_KEY;
    if (!key) throw new Error('Anthropic API key not set (secret_ref env:VAR or ANTHROPIC_API_KEY)');
    return key;
  }

  private async post(ctx: RunContext, body: any): Promise<any> {
    const max = this.opts.maxRetries ?? 4;
    for (let attempt = 0; ; attempt++) {
      // the whole request, body included, within request_timeout_ms
      const lim = modelTimeouts(ctx.model?.options).request;
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), lim);
      let res: Response;
      try {
        res = await (this.opts.fetchImpl ?? fetch)(`${this.base(ctx)}/v1/messages`, {
          method: 'POST', signal: ac.signal,
          headers: { 'content-type': 'application/json', 'x-api-key': this.key(ctx), 'anthropic-version': '2023-06-01' },
          body: JSON.stringify(body),
        });
        if (res.ok) return await res.json();
      } catch (e) {
        if (!ac.signal.aborted) throw e;
        const err = new ModelCallError(`model ${ctx.model?.name ?? ''}: no response within ${Math.round(lim / 1000)} s`, true);
        if (attempt >= max) throw err;
        continue;   // a timed-out request is retried straight away
      } finally { clearTimeout(t); }
      const retryable = res.status === 429 || res.status === 529 || res.status >= 500;
      if (!retryable || attempt >= max) throw new ModelCallError(`Anthropic API ${res.status}: ${await res.text()}`, retryable);
      const after = Number(res.headers.get('retry-after'));
      await new Promise((r) => setTimeout(r, Number.isFinite(after) && after > 0 ? after * 1000 : 500 * 2 ** attempt));
    }
  }

  /** Prompt caching: writes cost cache_write_multiplier (1.25) times the input price, reads cache_read_multiplier (0.1). */
  private usage(ctx: RunContext, data: any) {
    const u = data.usage ?? {};
    const write = u.cache_creation_input_tokens ?? 0, read = u.cache_read_input_tokens ?? 0, fresh = u.input_tokens ?? 0;
    const o = ctx.model?.options ?? {};
    const pin = o.price_in_per_mtok ?? 3, pout = o.price_out_per_mtok ?? 15;
    const out = u.output_tokens ?? 0;
    const wm = o.cache_write_multiplier ?? 1.25, rm = o.cache_read_multiplier ?? 0.1;
    return { tokens_in: fresh + write + read, tokens_out: out, usd: ((fresh + write * wm + read * rm) * pin + out * pout) / 1e6 };
  }

  /**
   * Prompt caching (on unless the model option prompt_cache is false): the system prompt, the tool
   * definitions and the conversation so far are the same from one call of a run to the next, so they
   * are marked to be cached and read back at a tenth of the price.
   */
  private cached(ctx: RunContext, body: any) {
    if (ctx.model?.options?.prompt_cache === false) return body;
    const mark = { type: 'ephemeral' };
    const tools = body.tools?.length ? body.tools.map((t: any, i: number) => (i === body.tools.length - 1 ? { ...t, cache_control: mark } : t)) : body.tools;
    const messages = body.messages.map((m: any, i: number) => {
      if (i !== body.messages.length - 1) return m;
      const content = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
      return { ...m, content: content.map((c: any, j: number) => (j === content.length - 1 ? { ...c, cache_control: mark } : c)) };
    });
    return { ...body, system: [{ type: 'text', text: body.system, cache_control: mark }], tools, messages };
  }

  private betaHeader(ctx: RunContext): Record<string, string> {
    const betas = ctx.model?.options?.stream_betas ?? this.opts.streamBetas ?? [STREAM_BETA];
    return betas.length ? { 'anthropic-beta': betas.join(',') } : {};
  }

  /**
   * The same request with stream: true. Text and the final_answer's reply field are reported as
   * they arrive; the content blocks are rebuilt so the result matches a non-streaming call.
   */
  private async postStream(ctx: RunContext, body: any, onDelta: DeltaHandler): Promise<any> {
    const max = this.opts.maxRetries ?? 4;
    const limits = modelTimeouts(ctx.model?.options);
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetchWithin(this.opts.fetchImpl ?? fetch, `${this.base(ctx)}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': this.key(ctx), 'anthropic-version': '2023-06-01', ...this.betaHeader(ctx) },
          body: JSON.stringify({ ...body, stream: true }),
        }, limits.connect, `model ${ctx.model?.name ?? ''}`);
      } catch (e) {
        if (e instanceof ModelCallError && e.transient && attempt < max) continue;
        throw e;
      }
      if (res.ok) break;
      const retryable = res.status === 429 || res.status === 529 || res.status >= 500;
      if (!retryable || attempt >= max) throw new ModelCallError(`Anthropic API ${res.status}: ${await res.text()}`, retryable);
      const after = Number(res.headers.get('retry-after'));
      await new Promise((r) => setTimeout(r, Number.isFinite(after) && after > 0 ? after * 1000 : 500 * 2 ** attempt));
    }
    const blocks: any[] = [];
    const json: string[] = [];
    const replies = new Map<number, ReplyStreamer>();
    const usage = { input_tokens: 0, output_tokens: 0 };
    let stop_reason: string | undefined;
    let incomplete = false;
    // the fetch's own time limit ended when the response started; from here, the stream may not go quiet for long
    const events = (async function* () {
      try { yield* sseEvents(res!.body!, limits.idle); }
      catch (e) { if (e instanceof StreamIdleError) throw new ModelCallError(`model ${ctx.model?.name ?? ''}: ${e.message} (stream_idle_timeout_ms)`, true); throw e; }
    })();
    for await (const ev of events) {
      const d = JSON.parse(ev.data);
      if (d.type === 'message_start') Object.assign(usage, d.message?.usage ?? {});
      else if (d.type === 'content_block_start') {
        blocks[d.index] = { ...d.content_block };
        if (blocks[d.index].type === 'tool_use') blocks[d.index].input = undefined;
        json[d.index] = '';
        if (d.content_block?.type === 'tool_use' && d.content_block.name === FINAL_TOOL) {
          replies.set(d.index, new ReplyStreamer((t) => onDelta({ kind: 'reply', text: t })));
        }
      } else if (d.type === 'content_block_delta') {
        if (d.delta?.type === 'text_delta') {
          blocks[d.index].text = (blocks[d.index].text ?? '') + d.delta.text;
          onDelta({ kind: 'text', text: d.delta.text });
        } else if (d.delta?.type === 'input_json_delta') {
          json[d.index] += d.delta.partial_json;
          replies.get(d.index)?.feed(d.delta.partial_json);
        }
      } else if (d.type === 'content_block_stop') {
        if (blocks[d.index]?.type === 'tool_use') {
          // With fine-grained tool streaming the API does not validate the JSON; a turn cut off by
          // max_tokens can leave it incomplete.
          try { blocks[d.index].input = json[d.index] ? JSON.parse(json[d.index]) : {}; } catch { incomplete = true; }
        }
      } else if (d.type === 'message_delta') {
        if (d.usage?.output_tokens !== undefined) usage.output_tokens = d.usage.output_tokens;
        if (d.delta?.stop_reason) stop_reason = d.delta.stop_reason;
      } else if (d.type === 'error') {
        throw new ModelCallError(`Anthropic API stream error: ${d.error?.message ?? ev.data}`, TRANSIENT_STREAM_ERRORS.has(d.error?.type));
      }
    }
    // a tool block that never closed (or did not parse) means the response was cut off
    if (blocks.some((b) => b?.type === 'tool_use' && b.input === undefined)) incomplete = true;
    return { content: blocks.filter(Boolean), usage, stop_reason: incomplete ? 'max_tokens' : stop_reason };
  }

  async call(ctx: RunContext, onDelta?: DeltaHandler): Promise<ModelTurn> {
    const o = ctx.model?.options ?? {};
    const send = (body: any) => (onDelta ? this.postStream(ctx, body, onDelta) : this.post(ctx, body));
    const messages = turnMessages(ctx);
    let usage = { tokens_in: 0, tokens_out: 0, usd: 0 };
    const budgets = outputBudgets(o);
    const name = o.name ?? 'claude-sonnet-5-5';
    for (let i = 0; ; i++) {
      if (i > 0) onDelta?.({ kind: 'reset', text: '' });   // what was streamed is replaced by the retry
      // Tool use is required ('any', or final_answer on the last turn) unless the model option tool_choice
      // is 'auto', or the model doesn't take a required tool choice (found on the first call, remembered).
      const auto = o.tool_choice === 'auto' || AnthropicModel.autoOnly.has(name);
      let data: any;
      try {
        data = await send(this.cached(ctx, {
          model: name,
          max_tokens: budgets[i],
          ...(o.temperature !== undefined ? { temperature: o.temperature } : {}),
          system: systemPrompt(ctx),
          tools: toolSchemas(ctx),
          tool_choice: auto ? { type: 'auto' } : ctx.finalOnly ? { type: 'tool', name: FINAL_TOOL } : { type: 'any' },
          messages,
        }));
      } catch (e) {
        if (!auto && /tool_choice[^]*not supported/i.test(String((e as Error).message))) { AnthropicModel.autoOnly.add(name); i--; continue; }
        throw e;
      }
      usage = addUsage(usage, this.usage(ctx, data));
      const truncated = data.stop_reason === 'max_tokens';
      if (truncated && i + 1 < budgets.length) continue;   // cut off: try again with more room
      const text = (data.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n') || undefined;
      const uses = (data.content ?? []).filter((c: any) => c.type === 'tool_use').map((u: any) => ({ name: u.name, input: u.input }));
      // with tool_choice 'auto' the model may answer in plain text: that is the answer when there is no output schema
      if (auto && !uses.length && text && !ctx.agent.output_schema && data.stop_reason === 'end_turn') {
        return { thought: undefined, final: { answer: text }, toolCalls: [], usage };
      }
      return toTurn(uses, text, usage, truncated);
    }
  }

  /** Models that rejected a required tool choice; called with tool_choice 'auto' from then on. */
  static autoOnly = new Set<string>();

  async complete(ctx: RunContext, purpose: CompletionPurpose, input: string): Promise<Completion> {
    const o = ctx.model?.options ?? {};
    const { system, content, maxTokens } = completionPrompt(ctx, purpose, input);
    const data = await this.post(ctx, {
      model: o.summary_model && (purpose === 'summarize' || purpose === 'summarize_thread') ? o.summary_model : o.review_model && purpose === 'reuse' ? o.review_model : (o.name ?? 'claude-sonnet-5-5'),
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content }],
    });
    const text = (data.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n').trim();
    return { text, usage: this.usage(reviewPriced(ctx, purpose), data) };
  }
}

// ---------------------------------------------------------------- Amazon Bedrock

/** Minimal client interface: a BedrockRuntimeClient, or a fake in tests. */
export interface BedrockClientLike { send(command: any, options?: { abortSignal?: AbortSignal }): Promise<any> }

/** Anthropic-style message content (from buildMessages) → Bedrock Converse content blocks. */
export function toConverseMessages(msgs: ApiMessage[]): { role: string; content: Record<string, unknown>[] }[] {
  return msgs
    .map((m) => ({
      role: m.role,
      content: m.content.flatMap((c): Record<string, unknown>[] => {
        if (c.type === 'text') return c.text ? [{ text: c.text }] : [];
        if (c.type === 'tool_use') return [{ toolUse: { toolUseId: c.id, name: c.name, input: c.input ?? {} } }];
        if (c.type === 'tool_result') {
          // content is text, or blocks: text and images (Converse: image bytes, format png|jpeg|gif|webp)
          const parts = Array.isArray(c.content)
            ? c.content.map((p) => (p.type === 'image'
              ? { image: { format: String(p.source.media_type).replace('image/', ''), source: { bytes: Buffer.from(p.source.data, 'base64') } } }
              : { text: (p.type === 'text' ? p.text : '') || '(empty)' }))
            : [{ text: String(c.content ?? '') || '(empty)' }];
          return [{ toolResult: { toolUseId: c.tool_use_id, content: parts, status: c.is_error ? 'error' : 'success' } }];
        }
        return [];
      }),
    }))
    .filter((m) => m.content.length > 0);
}

/**
 * Amazon Bedrock through the Converse API, so one provider covers every Bedrock model that supports
 * tool use (Anthropic Claude, Amazon Nova, Meta Llama, Mistral, …).
 *
 * Model row options: model_id (a model ID, inference profile ID or ARN; `name` is used if absent),
 * region (else AWS_REGION), max_tokens, temperature, tool_choice ('any' default, or 'auto' for models
 * that don't support forcing a tool), summary_model, price_in_per_mtok / price_out_per_mtok.
 * AWS credentials come from the default chain (environment, profile, IAM role); none are stored.
 */
export class BedrockModel implements ModelProvider {
  private clients = new Map<string, Promise<BedrockClientLike>>();
  constructor(private opts: { client?: BedrockClientLike; region?: string; maxAttempts?: number } = {}) {}

  private client(ctx: RunContext): Promise<BedrockClientLike> {
    if (this.opts.client) return Promise.resolve(this.opts.client);
    const region = ctx.model?.options?.region ?? this.opts.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
    if (!region) throw new Error('Bedrock region not set (model option region, or AWS_REGION)');
    if (!this.clients.has(region)) {
      this.clients.set(region, import('@aws-sdk/client-bedrock-runtime').then(
        (m) => new m.BedrockRuntimeClient({ region, maxAttempts: this.opts.maxAttempts ?? 5 }) as BedrockClientLike));
    }
    return this.clients.get(region)!;
  }

  private async converse(ctx: RunContext, input: any): Promise<any> {
    const { ConverseCommand } = await import('@aws-sdk/client-bedrock-runtime');
    const client = await this.client(ctx);
    // a request that never answers would hold the run forever (see modelTimeouts)
    const lim = modelTimeouts(ctx.model?.options).request;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), lim);
    try {
      return await client.send(new ConverseCommand(input), { abortSignal: ac.signal });
    } catch (e: any) {
      if (ac.signal.aborted) throw new ModelCallError(`Bedrock: no response within ${Math.round(lim / 1000)} s`, true);
      throw new ModelCallError(`Bedrock ${e?.name ?? 'error'}: ${e?.message ?? String(e)}`, isTransientModelError(`${e?.name} ${e?.message} ${e?.$metadata?.httpStatusCode ?? ''}`));
    } finally { clearTimeout(t); }
  }

  private modelId(ctx: RunContext, purpose?: CompletionPurpose) {
    const o = ctx.model?.options ?? {};
    if (purpose === 'summarize' && o.summary_model) return o.summary_model;
    if (purpose === 'reuse' && o.review_model) return o.review_model;
    const id = o.model_id ?? o.name;
    if (!id) throw new Error(`Bedrock model "${ctx.model?.name}" needs a model_id option`);
    return id;
  }

  private inference(ctx: RunContext, maxTokens?: number) {
    const o = ctx.model?.options ?? {};
    return { maxTokens: maxTokens ?? o.max_tokens ?? 4096, ...(o.temperature !== undefined ? { temperature: o.temperature } : {}) };
  }

  /** ConverseStream, rebuilt into the shape of a Converse response. */
  private async converseStream(ctx: RunContext, input: any, onDelta: DeltaHandler): Promise<any> {
    const { ConverseStreamCommand } = await import('@aws-sdk/client-bedrock-runtime');
    const client = await this.client(ctx);
    let res: any;
    try {
      res = await client.send(new ConverseStreamCommand(input));
    } catch (e: any) {
      throw new ModelCallError(`Bedrock ${e?.name ?? 'error'}: ${e?.message ?? String(e)}`, isTransientModelError(`${e?.name} ${e?.message} ${e?.$metadata?.httpStatusCode ?? ''}`));
    }
    const blocks: any[] = [];
    const json: string[] = [];
    const replies = new Map<number, ReplyStreamer>();
    let usage: any = {};
    let stopReason: string | undefined;
    for await (const ev of res.stream ?? []) {
      if (ev.contentBlockStart) {
        const i = ev.contentBlockStart.contentBlockIndex;
        const tu = ev.contentBlockStart.start?.toolUse;
        if (tu) {
          blocks[i] = { toolUse: { toolUseId: tu.toolUseId, name: tu.name, input: {} } };
          json[i] = '';
          if (tu.name === FINAL_TOOL) replies.set(i, new ReplyStreamer((t) => onDelta({ kind: 'reply', text: t })));
        }
      } else if (ev.contentBlockDelta) {
        const i = ev.contentBlockDelta.contentBlockIndex;
        const d = ev.contentBlockDelta.delta ?? {};
        if (typeof d.text === 'string') {
          blocks[i] = blocks[i] ?? { text: '' };
          blocks[i].text += d.text;
          onDelta({ kind: 'text', text: d.text });
        } else if (d.toolUse?.input !== undefined) {
          json[i] = (json[i] ?? '') + d.toolUse.input;
          replies.get(i)?.feed(d.toolUse.input);
        }
      } else if (ev.contentBlockStop) {
        const i = ev.contentBlockStop.contentBlockIndex;
        if (blocks[i]?.toolUse) { try { blocks[i].toolUse.input = json[i] ? JSON.parse(json[i]) : {}; } catch { stopReason = 'max_tokens'; } }
      } else if (ev.messageStop) stopReason = ev.messageStop.stopReason;
      else if (ev.metadata) usage = ev.metadata.usage ?? usage;
      else {
        const err = ev.internalServerException ?? ev.modelStreamErrorException ?? ev.validationException ?? ev.throttlingException ?? ev.serviceUnavailableException;
        if (err) throw new ModelCallError(`Bedrock stream error: ${err.message ?? JSON.stringify(err)}`, !ev.validationException);
      }
    }
    return { output: { message: { content: blocks.filter(Boolean) } }, usage, stopReason };
  }

  async call(ctx: RunContext, onDelta?: DeltaHandler): Promise<ModelTurn> {
    const o = ctx.model?.options ?? {};
    const choice = ctx.finalOnly ? { tool: { name: FINAL_TOOL } } : o.tool_choice === 'auto' ? { auto: {} } : { any: {} };
    const messages = turnMessages(ctx);
    let usage = { tokens_in: 0, tokens_out: 0, usd: 0 };
    const budgets = outputBudgets(o);
    for (let i = 0; ; i++) {
      if (i > 0) onDelta?.({ kind: 'reset', text: '' });
      const input = {
        modelId: this.modelId(ctx),
        system: [{ text: systemPrompt(ctx) }],
        messages: toConverseMessages(messages),
        toolConfig: {
          tools: toolSchemas(ctx).map((t) => ({ toolSpec: { name: t.name, description: t.description || t.name, inputSchema: { json: t.input_schema } } })),
          toolChoice: choice,
        },
        inferenceConfig: this.inference(ctx, budgets[i]),
      };
      const data = await (onDelta ? this.converseStream(ctx, input, onDelta) : this.converse(ctx, input));
      usage = addUsage(usage, priced(ctx, data.usage?.inputTokens ?? 0, data.usage?.outputTokens ?? 0));
      const truncated = data.stopReason === 'max_tokens';
      if (truncated && i + 1 < budgets.length) continue;
      const content: any[] = data.output?.message?.content ?? [];
      const text = content.filter((c) => typeof c.text === 'string').map((c) => c.text).join('\n') || undefined;
      const uses = content.filter((c) => c.toolUse).map((c) => c.toolUse);
      // With tool_choice 'auto' a model may answer in plain text; accept that as the answer when the
      // agent has no output schema (otherwise the text is kept as a thought and the loop continues).
      if (!uses.length && text && !ctx.agent.output_schema && data.stopReason === 'end_turn') {
        return { final: { answer: text }, toolCalls: [], usage };
      }
      return toTurn(uses.map((u) => ({ name: u.name, input: u.input })), text, usage, truncated);
    }
  }

  async complete(ctx: RunContext, purpose: CompletionPurpose, input: string): Promise<Completion> {
    const { system, content, maxTokens } = completionPrompt(ctx, purpose, input);
    const data = await this.converse(ctx, {
      modelId: this.modelId(ctx, purpose),
      system: [{ text: system }],
      messages: [{ role: 'user', content: [{ text: content }] }],
      inferenceConfig: this.inference(ctx, maxTokens),
    });
    const text = (data.output?.message?.content ?? []).filter((c: any) => typeof c.text === 'string').map((c: any) => c.text).join('\n').trim();
    return { text, usage: priced(reviewPriced(ctx, purpose), data.usage?.inputTokens ?? 0, data.usage?.outputTokens ?? 0) };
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

/**
 * Parse a review completion: JSON {verdict, reason, plan?}, tolerating surrounding text.
 * Final reviews answer approve/revise; progress reviews answer continue/adjust.
 */
export function parseReview(text: string, kind: 'final' | 'progress' = 'final'): Review {
  const [ok, change] = kind === 'final' ? ['approve', 'revise'] as const : ['continue', 'adjust'] as const;
  const j = replyObject(text);
  if (!j) return { verdict: new RegExp(change, 'i').test(text) ? change : ok, reason: text.slice(0, 300) };
  const plan = Array.isArray(j.plan) && j.plan.length ? j.plan.map(String) : undefined;
  return { verdict: j.verdict === change ? change : ok, reason: String(j.reason ?? ''), ...(plan ? { plan } : {}) };
}
