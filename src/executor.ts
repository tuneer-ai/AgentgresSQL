import os from 'node:os';
import { systemDb, type Db } from './db.js';
import type { CompletionPurpose, ModelProvider, ModelTurn, RunContext, RunRow, StepRow, ToolDef } from './types.js';
import { currentPlan, estimateContextTokens, isTransientModelError, graphChecklist, parsePlanItems, parseReview, planChecklist, planView, renderSteps, renderTodo, STEP_TURNS_DROP, type TodoItem } from './models.js';
import { MemoryWorker } from './memory.js';
import { ReuseWorker } from './reuse.js';
import { EntityWorker, GraphExtractionWorker } from './entities.js';
import { EmbeddingWorker, pgArray, type Embedder } from './embeddings.js';
import { DeltaBatcher } from './streaming.js';
import { FunctionToolAdapter, type FunctionAdapterOptions } from './functions.js';
import { ConnectionWorker, connectionResolver } from './connections.js';
import { CodeToolAdapter, ExecutorCrash, HttpToolAdapter, McpToolAdapter, SqlToolAdapter, limitItems, limitResult, resolveStub, selectFields, type CodeSandboxProvider, type McpServerConfig, type ToolAdapter, type ToolResult } from './tools.js';
import { EntityToolAdapter } from './apps.js';
import { answerTextOf, checkVisuals } from './visual-check.js';
import { checksClaims, claimProblems, PROPOSE_RULE_TOOL, proveTool, type CheckedClaim } from './claims.js';
import { RuleSuggestionWorker } from './rule-suggestions.js';
import { applyEdits, buildApp } from './app-build.js';
import { errorMessage } from './errors.js';

export interface ExecutorOptions {
  db: Db;
  /** One provider for every model, or a function choosing one per run. */
  model: ModelProvider | ((ctx: RunContext) => ModelProvider);
  /** Start due automation jobs (AgentSQL Apps). Default true. */
  automations?: boolean;
  id?: string;
  /** Model errors in a row (overloaded, rate limited, network) before a run fails. Default 6. */
  modelErrorLimit?: number;
  /** First delay before a run is tried again after a model error; doubles each time. Default 2000 ms, at most modelRetryMaxMs (300000). */
  modelRetryBaseMs?: number;
  modelRetryMaxMs?: number;
  concurrency?: number;
  leaseSeconds?: number;
  pollMs?: number;
  mcpServers?: Record<string, McpServerConfig>;
  adapters?: Partial<Record<'sql' | 'http' | 'mcp' | 'code' | 'function' | 'entity', ToolAdapter>>;
  /** Function tools: Lambda client and region, HTTP fetch, and whether local commands may run (development). */
  functions?: FunctionAdapterOptions;
  /** Sandbox for 'code' tools; defaults to QuickJS (WebAssembly). */
  codeSandbox?: CodeSandboxProvider;
  /** Called on every notable event; useful for logging and demos. */
  onEvent?: (e: { type: string; run_id: string; [k: string]: unknown }) => void;
  /** Safety valve on model turns per claim, separate from the agent's max_steps. */
  maxTurnsPerClaim?: number;
  /** Default token budget for the model's view before older steps are compacted (agent option compact_at_tokens overrides). */
  compactAtTokens?: number;
  /** Process memory extraction jobs (cheap-model Gherkin) when idle. Default true. */
  memoryWorker?: boolean;
  /** Do what CREATE / REFRESH CONNECTION asked for (default on; Studio runs its own, with its own sign-in callback). */
  connectionWorker?: boolean;
  /** Review finished runs for reuse in the background (default true): see src/reuse.ts. */
  reuseWorker?: boolean;
  /**
   * An embedding model (see createEmbedder): memory facts, learned plans and conversation messages
   * are embedded in the background, learned plans are matched by meaning, and SQL tools can search
   * by meaning (:embed_<param>). Without one, search matches words.
   */
  embedder?: Embedder | null;
  /**
   * Stream model output of conversation runs as 'delta' events on the thread's NOTIFY channel
   * (batched, not stored). Default true. Deltas also go to onEvent as {type: 'delta'}.
   */
  streaming?: boolean;
}

/** Built-in tools offered to agents that have skills attached. */
export function skillBuiltins(skills: { name: string }[]): ToolDef[] {
  const names = skills.map((k) => k.name);
  const base = { version: 0, kind: 'builtin' as const, side_effect: 'read' as const, idempotency: 'natural' as const, timeout_ms: 10000, retry: {}, sandbox: {}, body: null, target: null };
  return [
    { ...base, name: 'load_skill', description: 'Load one of your skills: its full instructions and the names of its files. Load it before doing a task it covers. '
        + 'It may unlock tools, and if you have no to-do list yet, its plan becomes yours.',
      params_schema: { type: 'object', properties: { name: { type: 'string', enum: names } }, required: ['name'] } },
    { ...base, name: 'read_skill_file', description: 'Read a file that comes with a skill, such as a template or a reference its instructions name.',
      params_schema: { type: 'object', properties: { name: { type: 'string', enum: names },
        path: { type: 'string', description: 'The file\'s path in the skill, e.g. references/source-quality.md' } }, required: ['name', 'path'] } },
  ];
}

/** Built-in to-do tool, offered to agents that keep a plan (plan_first, todo or plan_approval). */
export const UPDATE_PLAN_TOOL: ToolDef = {
  name: 'update_plan', version: 0, kind: 'builtin', side_effect: 'read', idempotency: 'natural', timeout_ms: 10000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Replace your to-do list (send the whole list each time). Each item is one concrete step, with the file it produces (output, '
    + 'or "answer" for the last step) and the files it reads (inputs). Mark a step in_progress when you start it and done when its output '
    + 'file exists. Send it in the same turn as your other calls: it never needs a turn of its own. Change, reorder or drop steps when the plan changes.',
  params_schema: { type: 'object', properties: {
    items: { type: 'array', items: { type: 'object', properties: {
      task: { type: 'string', description: 'The step, as an instruction, e.g. "Count companies per city"' }, status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'dropped'] },
      output: { type: 'string', description: 'The workspace file this step produces, e.g. results/counts.csv, or "answer"' },
      inputs: { type: 'array', items: { type: 'string' }, description: 'Workspace files this step reads' },
      check: { type: 'string', description: 'Anything else that must be true for the step to be done, briefly' } }, required: ['task', 'status'] } },
    note: { type: 'string', description: 'Why the plan changed, if it did' } }, required: ['items'] },
};
/** Built-in question tool, offered to runs on a conversation thread and to agents with option ask_user. */
export const ASK_USER_TOOL: ToolDef = {
  name: 'ask_user', version: 0, kind: 'builtin', side_effect: 'read', idempotency: 'natural', timeout_ms: 10000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Ask the user one clear question and wait for the answer: for information only they have, or a choice only they can make.',
  params_schema: { type: 'object', properties: {
    question: { type: 'string' },
    options: { type: 'array', items: { type: 'string' }, description: 'Suggested answers, if the choice is between a few options' } }, required: ['question'] },
};
/** Built-in tool search, offered when an agent has more tools (or skills) than fit comfortably (agent option tool_search). */
export const SEARCH_TOOLS_TOOL: ToolDef = {
  name: 'search_tools', version: 0, kind: 'builtin', side_effect: 'read', idempotency: 'natural', timeout_ms: 30000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Find tools and skills for a task among those you have that are not shown yet. Describe what you want to do; the tools that fit '
    + 'are loaded and you can call them from your next turn. Skills found are listed: load one with load_skill. Or pass names to load tools you know.',
  params_schema: { type: 'object', properties: {
    query: { type: 'string', description: 'What you want to do, in a sentence' },
    names: { type: 'array', items: { type: 'string' }, description: 'Exact tool names to load' },
    limit: { type: 'integer', description: 'How many to load, 1 to 10 (default 5)' } } },
};
/** Built-in feed search, offered to every run once agents have posted something to the feed. */
export const SEARCH_FEED_TOOL: ToolDef = {
  name: 'search_feed', version: 0, kind: 'builtin', side_effect: 'read', idempotency: 'natural', timeout_ms: 30000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Search the tools, skills and agents made here, by what you want to do. Results say what each does and how it has done lately; '
    + 'what you find is usable from your next turn (load a skill with load_skill, call an agent with {task}).',
  params_schema: { type: 'object', required: ['query'], properties: {
    query: { type: 'string', description: 'What you want to do, in a sentence' },
    kind: { type: 'string', enum: ['tool', 'skill', 'agent'], description: 'Only this kind of post' },
    limit: { type: 'integer', description: 'How many, 1 to 10 (default 5)' } } },
};
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'want', 'need', 'some', 'into', 'about', 'tool', 'tools', 'use', 'using']);
/** Built-in: the agent writes a code tool of its own (agent option build_tools). */
export const BUILD_TOOL_TOOL: ToolDef = {
  name: 'build_tool', version: 0, kind: 'builtin', side_effect: 'write', idempotency: 'natural', timeout_ms: 30000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Write a tool when none you have does what you need and it will be used more than once: a Python or JavaScript '
    + 'function run in a sandbox (no network, no files; the standard library plus approved Python packages, listed in packages). Check search_feed '
    + 'first: another agent may have built it. The tool goes into the catalog and the feed, so other runs and agents can reuse it, and you '
    + 'can call it from your next turn. Reusing a name you built replaces that tool. The arguments are in input (a dict in Python, an object in '
    + 'JavaScript); the value of the last expression is the result (no return statement). Test it by calling it once.',
  params_schema: { type: 'object', required: ['name', 'description', 'code'], properties: {
    name: { type: 'string', description: 'snake_case, e.g. parse_invoice_lines' },
    description: { type: 'string', description: 'What it does and returns, for whoever calls it' },
    language: { type: 'string', enum: ['python', 'javascript'], description: 'Default python' },
    params: { type: 'array', description: 'Its parameters', items: { type: 'object', required: ['name'], properties: {
      name: { type: 'string' }, type: { type: 'string', enum: ['string', 'number', 'integer', 'boolean', 'object', 'array'] },
      required: { type: 'boolean' }, description: { type: 'string' } } } },
    code: { type: 'string', description: 'The source' },
    packages: { type: 'array', items: { type: 'string' }, description: 'Python packages the code imports, beyond the standard library. '
      + 'Approved ones run in the sandbox. Any other sends the tool to a person to approve and deploy, and it is not usable until then.' } } },
};

/** build_tool as this tenant sees it: with the packages its tools may use. */
function buildToolFor(allowed: string[]): ToolDef {
  const note = allowed.includes('*') ? ' Any Python package can be used in the sandbox: one of Pyodide\'s, or a pure-Python one from PyPI.'
    : allowed.length ? ` Python packages approved for the sandbox: ${allowed.join(', ')}.` : ' No Python packages are approved for the sandbox yet.';
  return { ...BUILD_TOOL_TOOL, description: BUILD_TOOL_TOOL.description + note };
}

/** Built-in: the agent writes a skill (agent option write_skills), posted to the feed. */
/**
 * A direct agent's turn (agent option direct, used by surfaces): no model. The run's input names one tool
 * ({"call": {"tool", "args"}}); the first turn calls it, the next answers with how it went. The call goes
 * through the gate like any other, with the caller's rights.
 */
function directTurn(ctx: RunContext): ModelTurn {
  const usage = { tokens_in: 0, tokens_out: 0, usd: 0 };
  const call = (ctx.run.input as any)?.call;
  if (!call || typeof call.tool !== 'string') return { usage, final: { ok: false, error: 'invalid_input', message: 'a direct run needs input {"call": {"tool", "args"}}' } };
  const done = ctx.steps.filter((x) => x.kind === 'tool' || x.kind === 'subagent');
  if (!done.length) return { usage, toolCalls: [{ name: call.tool, args: call.args ?? {} }] };
  const s = done[done.length - 1];
  // then: a second call, with values from the first one's result ("$result.<path>")
  if (s.status === 'committed' && done.length === 1 && call.then?.action) {
    return { usage, toolCalls: [{ name: call.then.action, args: resolveResultArgs(call.then.args ?? {}, s.result) }] };
  }
  if (s.status === 'committed') return { usage, final: { ok: true, result: s.result ?? null, ...(done.length > 1 ? { first: done[0].result ?? null } : {}) } };
  const why = s.status === 'blocked' ? (s.policy_result ?? []).map((p: any) => p.message).filter(Boolean).join('; ') : s.error?.message;
  return { usage, final: { ok: false, status: s.status, error: s.error?.class ?? s.status, message: why || s.status } };
}

/** "$result" and "$result.<path>" (dots; numbers index arrays) → values from a call's result. */
export function resolveResultArgs(args: Record<string, unknown>, result: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && (v === '$result' || v.startsWith('$result.'))) {
      let cur: any = result;
      for (const part of v === '$result' ? [] : v.slice(8).split('.')) {
        if (cur == null) break;
        cur = Array.isArray(cur) && !/^\d+$/.test(part) ? cur[0]?.[part] : cur[part];
      }
      out[k] = cur ?? null;
    } else out[k] = v;
  }
  return out;
}

/** Built-in (agent option build_apps): an automation, run when a row enters a state. */
export const DEFINE_AUTOMATION_TOOL: ToolDef = {
  name: 'define_automation', version: 0, kind: 'builtin', side_effect: 'write', idempotency: 'natural', timeout_ms: 30000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Define an automation: when a row of an entity enters a state (match), now or after_seconds, call an action or connector with '
    + 'values from the row ("$row.<column>"). Optionally then call another with the first call\'s result ("$result.<path>"). It acts as the '
    + 'person whose change started it, so it can only do what they could. Use for follow-ups: compute or notify when something is done, '
    + 'expire or escalate what nobody picked up, fill in data from an API after a row is saved.',
  params_schema: { type: 'object', required: ['name', 'description', 'entity', 'action'], properties: {
    name: { type: 'string', description: 'snake_case, e.g. expire_unclaimed' },
    description: { type: 'string' },
    entity: { type: 'string', description: 'Whose rows it watches' },
    event: { type: 'string', enum: ['insert', 'update', 'change'], description: 'Default change (either)' },
    match: { type: 'object', description: '{column: value}: the state a row enters, e.g. {"status": "done"}; empty: every change' },
    after_seconds: { type: 'integer', description: 'Wait this long first (0 to 604800, a week). Give the action a when, so it does nothing if the row has moved on' },
    action: { type: 'string', description: 'An action or connector' },
    args: { type: 'object', description: '{param: "$row.<column>" or a value}' },
    then: { type: 'object', description: 'Optional {action, args}: args may use "$result.<path>" and "$row.<column>"' } } },
};

/** Built-in (agent option build_apps): an HTTP connector to an external API an administrator allowed. */
export const DEFINE_CONNECTOR_TOOL: ToolDef = {
  name: 'define_connector', version: 0, kind: 'builtin', side_effect: 'write', idempotency: 'natural', timeout_ms: 30000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Define a connector: a call to an external HTTP API (geocoding, payments, messages, a CRM…) that screens and automations can use. '
    + 'Only hosts an administrator allowed, and only the secrets allowed for them ({{env:VAR}}); if a host isn\'t allowed, say which one is needed. '
    + 'url is https://host/path with {{param}} for parameters (after the host); headers and body may use {{param}} and {{env:VAR}}. '
    + 'select keeps only the fields you need from the response. GET is read; anything else writes (sent with an idempotency key).',
  params_schema: { type: 'object', required: ['name', 'description', 'url'], properties: {
    name: { type: 'string', description: 'snake_case, e.g. geocode_address' },
    description: { type: 'string', description: 'What it does and returns' },
    method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
    url: { type: 'string' },
    params: { type: 'array', items: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, type: { type: 'string' }, required: { type: 'boolean' }, description: { type: 'string' } } } },
    headers: { type: 'object' }, body: { description: 'JSON body template' },
    select: { type: 'array', items: { type: 'string' }, description: 'Fields to keep, e.g. ["results.0.geometry.location"]' } } },
};

/** Built-in (agent option build_apps): define an entity, a table with rows only their makers (or everyone) see. */
export const DEFINE_ENTITY_TOOL: ToolDef = {
  name: 'define_entity', version: 0, kind: 'builtin', side_effect: 'write', idempotency: 'natural', timeout_ms: 30000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Define an entity: a kind of record an app keeps (tickets, orders, rides, bookings, products…), stored as a table in the database. '
    + 'Each row gets an id. access says who sees and changes which rows, enforced by the database for every screen, action and automation: '
    + 'owner (default: each person their own rows; an owner column is added), shared, read_only, or custom with who_can_see and who_can_change, '
    + 'conditions over the row\'s columns and agentsql_app.viewer() (the person using the app), e.g. '
    + '"rider = agentsql_app.viewer() OR driver = agentsql_app.viewer() OR status = \'requested\'". '
    + 'Defining one with the name of an entity you defined before adds the new columns. Then define actions on it (define_action).',
  params_schema: { type: 'object', required: ['name', 'description', 'columns'], properties: {
    name: { type: 'string', description: 'snake_case, singular, e.g. ticket' },
    description: { type: 'string', description: 'What one row is' },
    columns: { type: 'array', description: 'Its fields (an id is added)', items: { type: 'object', required: ['name', 'type'], properties: {
      name: { type: 'string' },
      type: { type: 'string', enum: ['text', 'integer', 'numeric', 'double precision', 'boolean', 'date', 'timestamptz', 'uuid', 'jsonb', 'text[]'],
        description: 'double precision for coordinates (lat, lng)' },
      required: { type: 'boolean' }, default: { description: 'A value, or now() / current_date / agentsql_app.viewer() (who made the row)' },
      allowed: { type: 'array', description: 'The only values it may take (a status, a category)' },
      computed: { type: 'string', description: 'Instead of stored: an expression over other columns, e.g. "price * quantity"' },
      min: { type: 'number', description: 'The lowest value allowed (stock: 0)' }, max: { type: 'number', description: 'The highest value allowed' },
      description: { type: 'string' } } } },
    access: { type: 'string', enum: ['owner', 'shared', 'read_only', 'custom'],
      description: 'owner: each person their own rows (default); shared: everyone every row; read_only: everyone reads, nobody changes; custom: who_can_see / who_can_change' },
    who_can_see: { type: 'string', description: 'custom: the condition a row meets for the viewer to see it' },
    who_can_change: { type: 'string', description: 'custom: the condition for the viewer to change it (and for new rows); omit: nobody changes rows' } } },
};

/** Built-in (agent option build_apps): define a surface, a screen over actions, shown in Studio. */
export const DEFINE_SURFACE_TOOL: ToolDef = {
  name: 'define_surface', version: 0, kind: 'builtin', side_effect: 'write', idempotency: 'natural', timeout_ms: 30000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Define a surface: a screen people use in Igloo (and full screen on a phone at #/app/<name>), built from components over your actions and connectors. '
    + 'spec = {title, data, root}. data names read actions (get or list, or read connectors) as sources: {"rides": {"action": "my_rides", "args": {}}}; '
    + 'screens update live when rows of those entities change; add "every": seconds to reload a connector source on a timer. '
    + 'root is a component: column/row/card {children, title?}; heading/text/badge {text}; '
    + 'table {rows: source, columns: [{field, label}], row_actions?}; list {rows, title: field, subtitle?, badge?, row_actions?}; '
    + 'cards {rows, title: field, subtitle?, badge?, fields?: [{field, label}], steps?: {field, steps: [values in order]}, row_actions?} (best on phones); '
    + 'steps {rows, field, steps: [values in order]} (a status stepper for the first row); '
    + 'map {rows, lat?: field, lng?: field, label?: field, color?: field, also?: [{rows, lat?, lng?, label?, color?}], row_actions?, height?}; '
    + 'stat {label, rows, agg?: count|sum|avg|min|max, field?}; '
    + 'form {action, fields?: [{name, label?, input?: text|textarea|number|checkbox|date|select, options?}], args?, submit?, refresh?}; '
    + 'button {label, action, args?, refresh?, confirm?, kind?: danger}. '
    + 'A row action is {label, action, args: {"id": "$row.id"}, show_if?: {field: value or [values]}, refresh?, confirm?, then?} (show_if: only on rows in those states); parameters the action requires that args don\'t give are asked for inline. '
    + 'Arg values: a value, "$row.<field>", or "$here.lat" / "$here.lng" (where the person is, from their device). '
    + 'then: {action, args} called with the first call\'s result ("$result.<path>"), e.g. a connector, then save what it returned. '
    + 'Text is shown as plain text. Everything runs as the person using the screen, on the rows they may see. '
    + 'A surface someone pinned isn\'t replaced: your new version waits for them to accept it.',
  params_schema: { type: 'object', required: ['name', 'description', 'spec'], properties: {
    name: { type: 'string', description: 'snake_case, e.g. triage_queue' },
    description: { type: 'string', description: 'What it is for' },
    spec: { type: 'object', description: '{title, data, root}' } } },
};

/** Built-in (agent option build_apps): an app on Igloo's UI kit over actions and connected services (MCP Apps, R__23). */
export const DEFINE_APP_TOOL: ToolDef = {
  name: 'define_app', version: 0, kind: 'builtin', side_effect: 'write', idempotency: 'natural', timeout_ms: 60000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Define an app people use: React in TSX on Igloo\'s UI kit (import from \'igloo\' and \'react\' only), over the tools you list. '
    + 'files = {"App.tsx": "…"} (its default export is the app; more files may be imported relatively). tools = every tool the app calls: '
    + 'actions, connectors and connected services\' tools. Data comes only through useTool(name, args) and useAction(name): each call runs as the '
    + 'person using the app, through policies and grants; the app has no network. storage: true lets it keep state (useAppState). '
    + 'It is built and checked when saved: build errors come back with the file and line, so fix them and call define_app again. '
    + 'Load the build-ui skill first: it has the kit\'s components and hooks and the quality bar. '
    + 'views = connected services\' own interfaces the app shows with <VendorView app tool args />. asks: true lets it write with a model (useBrief, useAnswer). '
    + 'An app someone pinned isn\'t replaced: your new version waits for them to accept it. '
    + 'To change an app that exists, don\'t send it all again: read it with read_app and send only edits [{file, find, replace}]; '
    + 'what you don\'t pass (title, tools, views, storage, asks) stays as saved.',
  params_schema: { type: 'object', required: ['name'], properties: {
    name: { type: 'string', description: 'snake_case, e.g. deal_desk' },
    title: { type: 'string', description: 'What people see, e.g. "Deal desk"' },
    description: { type: 'string', description: 'What it is for' },
    files: { type: 'object', additionalProperties: { type: 'string' }, description: '{"App.tsx": "…", "Board.tsx": "…"}' },
    tools: { type: 'array', items: { type: 'string' }, description: 'Every tool the app calls' },
    storage: { type: 'boolean', description: 'Keep state of its own (layouts, saved views, notes)' },
    views: { type: 'array', items: { type: 'string' }, description: 'Connected services\' own views the app places with <VendorView app="…" /> (read_app with no name lists them)' },
    asks: { type: 'boolean', description: 'The app writes with a model: useBrief (its opening sentence) or useAnswer (questions about a selection)' },
    edits: { type: 'array', description: 'Instead of files: changes to the saved app. find is exact text that occurs once in the file (copy it from read_app); '
      + 'an empty find with a file that doesn\'t exist yet adds that file', items: { type: 'object', required: ['file', 'find', 'replace'],
      properties: { file: { type: 'string' }, find: { type: 'string' }, replace: { type: 'string' } } } },
  } },
};

/** Built-in (agent option build_apps): an app's saved source and manifest, to change it with define_app's edits. */
export const READ_APP_TOOL: ToolDef = {
  name: 'read_app', version: 0, kind: 'builtin', side_effect: 'read', idempotency: 'natural', timeout_ms: 15000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Read an app made with define_app: its files, the tools and views it uses, and whether it keeps state or writes with a model. '
    + 'The newest version, a draft included. Use it before changing an app, then send define_app only the edits. With no name: the apps you '
    + 'can read (name, title, what it\'s for) and the connected services\' views an app can place.',
  params_schema: { type: 'object', properties: { name: { type: 'string', description: 'The app\'s name; leave it out to list the apps' } } },
};

/** Built-in (agent option build_apps): define an action on an entity; AgentSQL writes its SQL. */
export const DEFINE_ACTION_TOOL: ToolDef = {
  name: 'define_action', version: 0, kind: 'builtin', side_effect: 'write', idempotency: 'natural', timeout_ms: 30000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Define an action on an entity: a tool that makes (insert), changes (update), deletes (delete), fetches (get), lists (list) '
    + 'or claims (claim) its rows. It runs for whoever calls it, on the rows they may see and change. In set, when and filter, ":name" is a '
    + 'parameter of the action (added for you, typed from the column), "$viewer" is the person calling, "$now" the time, anything else a fixed value. '
    + 'update, delete and get find the row by its id. when = {column: value}: only if the row is in that state (a state machine: '
    + 'accept only a requested ride, ship only a paid order), checked in the same statement, so two people can\'t both do it. '
    + 'compute = {column: expression} for update and claim, over the row and :params ("stock - :quantity", "price * 1.1"). '
    + 'list: filter, search {columns, query: ":q"}, near {lat: ":lat", lng: ":lng", lat_column, lng_column, within_km?} (nearest first, adds distance_km), order_by, limit. '
    + 'claim: take the first row matching filter/when (or the nearest, with near; or by order_by) that no one else is taking at that moment, '
    + 'and change it with set/compute: dispatch the nearest available driver, take the next ticket in a queue, book a free slot, pick stock. '
    + 'You can call the action from your next turn.',
  params_schema: { type: 'object', required: ['name', 'description', 'entity', 'op'], properties: {
    name: { type: 'string', description: 'snake_case, e.g. close_ticket' },
    description: { type: 'string', description: 'What it does, for whoever calls it' },
    entity: { type: 'string' },
    op: { type: 'string', enum: ['insert', 'update', 'delete', 'get', 'list', 'claim'] },
    set: { type: 'object', description: 'insert, update, claim: {column: ":param", "$viewer", "$now" or a value}' },
    compute: { type: 'object', description: 'update, claim: {column: expression}' },
    when: { type: 'object', description: 'update, delete, get, claim: {column: value or ":param"}: the state the row must be in' },
    filter: { type: 'object', description: 'list, claim: {column: ":param", "$viewer" or a value}; an omitted parameter doesn\'t filter' },
    search: { type: 'object', description: 'list: {columns: [text columns], query: ":q"}' },
    near: { type: 'object', description: 'list, claim: {lat: ":lat", lng: ":lng", lat_column, lng_column, within_km?: number or ":param"}' },
    order_by: { type: 'string', description: 'list, claim: a column' }, descending: { type: 'boolean' },
    limit: { type: 'integer', description: 'list: at most this many rows (default 100)' },
    params: { type: 'array', description: 'Optional: parameters with descriptions (others are added for you)', items: { type: 'object',
      required: ['name'], properties: { name: { type: 'string' }, type: { type: 'string' }, required: { type: 'boolean' }, description: { type: 'string' } } } } } },
};

export const WRITE_SKILL_TOOL: ToolDef = {
  name: 'write_skill', version: 0, kind: 'builtin', side_effect: 'write', idempotency: 'natural', timeout_ms: 30000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Write down a procedure for a kind of task that will recur: Markdown instructions, posted to the feed, loaded with load_skill. '
    + 'It can unlock tools agents built. Rewriting a name you wrote replaces it.',
  params_schema: { type: 'object', required: ['name', 'description', 'instructions'], properties: {
    name: { type: 'string', description: 'lower-case words joined by hyphens, e.g. reconcile-invoices' },
    description: { type: 'string', description: 'When to use it: the kind of request it is for' },
    instructions: { type: 'string', description: 'The steps, checks and pitfalls, in Markdown' },
    tools: { type: 'array', items: { type: 'string' }, description: 'Tools agents built that it unlocks' } } },
};
/** Built-in: the agent creates an agent (agent option create_agents), posted to the feed and called like a tool. */
export const CREATE_AGENT_TOOL: ToolDef = {
  name: 'create_agent', version: 0, kind: 'builtin', side_effect: 'write', idempotency: 'natural', timeout_ms: 30000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Create an agent for a recurring kind of work best handed off whole: instructions plus any catalog tools and skills. '
    + 'Not for the request in front of you: do that yourself. Refused unless a similar request has succeeded before. '
    + 'Posted to the feed; call it by name with {task}. Recreating a name you created changes it.',
  params_schema: { type: 'object', required: ['name', 'description', 'instructions'], properties: {
    name: { type: 'string', description: 'snake_case, e.g. invoice_auditor' },
    description: { type: 'string', description: 'What it does and returns, for whoever calls it' },
    instructions: { type: 'string', description: 'Who the agent is and how it works' },
    tools: { type: 'array', items: { type: 'string' }, description: 'Tool names from the catalog it may use' },
    skills: { type: 'array', items: { type: 'string' }, description: 'Skill names it may load' },
    model: { type: 'string', description: 'A model name (default: yours)' } } },
};

/** Built-in: run one of the agent's agent tools once per item of a list (offered to agents that have agent tools). */
const MAP_AGENT_TOOL: ToolDef = {
  name: 'map_agent', version: 0, kind: 'builtin', side_effect: 'read', idempotency: 'natural', timeout_ms: 30000, retry: {}, sandbox: {}, body: null, target: null,
  description: 'Run one of your agent tools once for each item of a list, several at a time, and get every answer back in one result. '
    + 'Use it when the same task applies to many items (each ticket, each file, each topic) instead of calling that agent again and again. '
    + 'Give inputs (a list of that agent tool\'s arguments, one per item) or inputs_from (a tool of yours that reads the list, '
    + 'e.g. {"tool": "list_tickets", "args": {"status": "open"}, "fields": {"ticket_id": "id"}}). Each item is checked like a call of its own: '
    + 'items your rules block, or that need approval and are denied, are reported in the result rather than run.',
  params_schema: { type: 'object', required: ['agent'], properties: {
    agent: { type: 'string', description: 'The agent tool to run for each item' },
    inputs: { type: 'array', items: { type: 'object' }, description: 'One object of that tool\'s arguments per item' },
    inputs_from: { type: 'object', description: '{tool, args?, fields?}: a tool of yours that only reads, whose rows are the items; '
      + 'fields maps each of the agent tool\'s arguments to a column (default: each row as it is)',
      properties: { tool: { type: 'string' }, args: { type: 'object' }, fields: { type: 'object' } } },
    concurrency: { type: 'integer', description: 'How many items run at once (default and most: your max_fanout)' },
    stop_after_failures: { type: 'integer', description: 'Stop starting items once this many have failed (default: run them all)' } } },
};

/** How many tools (or skills) an agent can have before tool search turns on under tool_search: auto. */
export const TOOL_SEARCH_THRESHOLD = 15;

export const keepsPlan = (o: Record<string, any> = {}) => !!(o.plan_first || o.todo || o.plan_approval);
const ACTION_KINDS = ['tool', 'subagent', 'output'];
/** The planner's reply for a request that needs no tools (see the plan prompt in models.ts). */
const NO_PLAN = /^\W*NO_PLAN\W*$/;
/** Whether text names any of these tools or skills (as a whole word; get_order also matches "get order"). */
const mentionsAny = (text: string, names: string[]) => names.some((n) => {
  const words = n.split(/[_\-\s]+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return words.length > 0 && new RegExp(`\\b${words.join('[_\\-\\s]+')}\\b`, 'i').test(text);
});

/** The tools and skills text names (as mentionsAny matches them). */
const mentioned = (text: string, names: string[]) => names.filter((n) => mentionsAny(text, [n]));
/** The tools a remembered plan calls (its own steps, not the goal's merged graph). */
const planToolNames = (plan: any): string[] => [...new Set<string>(
  (plan?.version === 2 && Array.isArray(plan.nodes) ? plan.nodes.filter((n: any) => n.kind !== 'answer' && n.kind !== 'stop') : plan?.steps ?? [])
    .map((n: any) => n.tool).filter((t: any) => typeof t === 'string'))];
const OUTSIDE_PLAN = 'is not in the signed-off plan';

const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Stateless worker that runs the agent loop. All durable state lives in the database; an executor
 * can be killed at any time and another one resumes from the last committed step.
 *
 * Per run, the loop is: optional planning → (compact history if too long) → model turn →
 * propose steps (the database gate decides each) → execute allowed steps in parallel →
 * repeat → optional self-check → propose the final output.
 */
export class Executor {
  readonly id: string;
  private db: Db;
  private adapters: Record<string, ToolAdapter>;
  private stopped = false;
  private loop?: Promise<void>;
  private mcp?: McpToolAdapter;
  /** Per-run deadlines (epoch ms) set by runOne/drain: hand the run back before this time. */
  private deadlines = new Map<string, number>();
  private memory: MemoryWorker;
  private reuse: ReuseWorker;
  private entities: EntityWorker;
  private graphExtraction: GraphExtractionWorker;
  private ruleSuggestions: RuleSuggestionWorker;
  private connections?: ConnectionWorker;
  private embeddings?: EmbeddingWorker;
  /** Vectors of tool and skill descriptions for tool search, per model and version. */
  private toolVectors = new Map<string, number[]>();

  constructor(private opts: ExecutorOptions) {
    this.db = systemDb(opts.db);   // the executor acts as the system, whatever principal the connection carries
    this.id = opts.id ?? `ex-${os.hostname()}-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
    // MCP servers: the --mcp file's, and the services connected on Studio's Connections page (looked up per tenant)
    this.mcp = new McpToolAdapter(opts.mcpServers ?? {}, connectionResolver(this.db));
    this.adapters = {
      sql: opts.adapters?.sql ?? new SqlToolAdapter(),
      http: opts.adapters?.http ?? new HttpToolAdapter(),
      mcp: opts.adapters?.mcp ?? this.mcp,
      code: opts.adapters?.code ?? new CodeToolAdapter(opts.codeSandbox),
      function: opts.adapters?.function ?? new FunctionToolAdapter(opts.functions),
      entity: opts.adapters?.entity ?? new EntityToolAdapter(),
    };
    this.memory = new MemoryWorker({ db: this.db, id: this.id, model: opts.model, leaseSeconds: opts.leaseSeconds, onEvent: opts.onEvent });
    this.embeddings = opts.embedder ? new EmbeddingWorker(this.db, opts.embedder, opts.onEvent) : undefined;
    this.reuse = new ReuseWorker({ db: this.db, id: this.id, model: opts.model, code: this.adapters.code, leaseSeconds: opts.leaseSeconds, onEvent: opts.onEvent });
    this.entities = new EntityWorker({ db: this.db, id: this.id, model: opts.model, leaseSeconds: opts.leaseSeconds, onEvent: opts.onEvent });
    if (opts.connectionWorker !== false) this.connections = new ConnectionWorker(this.db, { id: this.id, onEvent: opts.onEvent });
    this.graphExtraction = new GraphExtractionWorker({ db: this.db, id: this.id, model: opts.model, leaseSeconds: opts.leaseSeconds, onEvent: opts.onEvent });
    this.ruleSuggestions = new RuleSuggestionWorker({ db: this.db, id: this.id, model: opts.model, onEvent: opts.onEvent });
  }

  /** Review finished runs for reuse (agentsql.reuse_reviews): make a tool, skill or agent where one is worth keeping. */
  async reviewForReuse(max = 100): Promise<number> {
    return this.reuse.drain(max);
  }

  /** Embed what memory holds that has no vector yet from the executor's embedding model. Returns items stored. */
  async embedMemory(batches = 100): Promise<number> {
    return this.embeddings ? this.embeddings.drain(batches) : 0;
  }

  private embedCtx() {
    const w = this.embeddings;
    return w ? { model: w.embedder.id, query: (t: string) => w.query(t) } : undefined;
  }

  /** Decide pending entity checks of the context graph (whether two entities are one). */
  async checkEntities(max = 100): Promise<number> {
    return this.entities.drain(max);
  }

  /** Read pending finished runs for the context graph (entities they mention, relations they state). */
  async extractGraph(max = 100): Promise<number> {
    return this.graphExtraction.drain(max);
  }

  /** Ask for rules that would settle claims that keep going unproven (agents with the option propose_rules). */
  async suggestRules(max = 100): Promise<number> {
    return this.ruleSuggestions.drain(max);
  }

  /** Derive what follows from facts that changed, before a run has to wait for it. Returns the scopes done. */
  async deriveRules(max = 100): Promise<number> {
    let n = 0;
    while (n < max && (await this.db.query('SELECT memory.derive_next() AS s')).rows[0]?.s) n++;
    return n;
  }

  /** Run pending memory extraction jobs (background Gherkin writing by the scope's extractor_model). */
  async extractMemory(max = 100): Promise<number> {
    return this.memory.drain(max);
  }

  private emit(type: string, run_id: string, extra: Record<string, unknown> = {}) {
    this.opts.onEvent?.({ type, run_id, ...extra });
  }

  /** Start polling for work in the background. */
  start() {
    this.stopped = false;
    this.loop = (async () => {
      let n = 0;
      let failures = 0;
      while (!this.stopped) {
        try {
          if (n++ % 10 === 0) await this.reap();
          // connections asked for in SQL (CREATE / REFRESH CONNECTION): rare, so looked for every few rounds
          if (n % 5 === 1 && this.connections) await this.connections.drain(2).catch(() => 0);
          const did = (await this.startAutomations()) + await this.tick();
          if (this.opts.memoryWorker !== false) await this.deriveRules(1).catch(() => 0);   // facts changed: work out what follows
          const extracted = !did && this.opts.memoryWorker !== false ? await this.memory.drain(1).catch(() => 0) : 0;
          const embedded = !did && !extracted && this.embeddings ? await this.embeddings.drain(1).catch(() => 0) : 0;
          const reviewed = !did && !extracted && !embedded && this.opts.reuseWorker !== false ? await this.reuse.drain(1).catch(() => 0) : 0;
          // the context graph: whether two entities are one (when their names are close, but not that close)
          const checked = !did && !extracted && !embedded && !reviewed && this.opts.memoryWorker !== false ? await this.entities.drain(1).catch(() => 0) : 0;
          // and what finished runs mention, read by a cheap model
          const read = !did && !extracted && !embedded && !reviewed && !checked && this.opts.memoryWorker !== false ? await this.graphExtraction.drain(1).catch(() => 0) : 0;
          const suggested = !did && !extracted && !embedded && !reviewed && !checked && !read && this.opts.memoryWorker !== false ? await this.ruleSuggestions.drain(1).catch(() => 0) : 0;
          if (failures) this.emit('db_recovered', '', { after_failures: failures });
          failures = 0;
          if (!did && !extracted && !embedded && !reviewed && !checked && !read && !suggested) await sleep(this.opts.pollMs ?? 200);
        } catch (e) {
          // The database went away (restart, failover, network). Keep polling with backoff instead of
          // dying: runs are durable, and leases let this or another executor pick them up again.
          failures++;
          this.emit('db_error', '', { error: (e as Error).message, failures });
          await sleep(Math.min(5000, 250 * 2 ** Math.min(failures, 5)));
        }
      }
    })();
  }

  async stop() {
    this.stopped = true;
    await this.loop;
    await this.mcp?.close();
    for (const a of Object.values(this.adapters)) (a as { close?(): void }).close?.();
  }

  async reap() {
    const r = await this.db.query('SELECT agentsql.exec_reap() AS r');
    return r.rows[0].r;
  }

  /** Start the automation jobs that are due (AgentSQL Apps): each becomes a run this or another executor processes. */
  async startAutomations(): Promise<number> {
    if (this.opts.automations === false) return 0;
    try {
      return (await this.db.query('SELECT agentsql.exec_start_automation_jobs($1) AS n', [this.id])).rows[0]?.n ?? 0;
    } catch (e: any) {
      if (/function agentsql\.exec_start_automation_jobs.* does not exist/.test(String(e?.message))) return 0;   // a database not yet migrated
      throw e;
    }
  }

  /** Claim and process one batch. Returns the number of runs processed. */
  async tick(): Promise<number> {
    const claimed = await this.db.query<RunRow>('SELECT * FROM agentsql.exec_claim_runs($1, $2, $3)',
      [this.id, this.opts.concurrency ?? 10, this.opts.leaseSeconds ?? 60]);
    await Promise.all(claimed.rows.map((r) => this.processRun(r)));
    return claimed.rows.length;
  }

  /** Process work until nothing is runnable or running (waiting runs are left waiting). */
  async runUntilIdle(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.reap();
      const did = (await this.startAutomations()) + await this.tick();
      if (did) continue;
      if (this.opts.memoryWorker !== false && await this.memory.drain(5)) continue;
      if (this.embeddings && await this.embeddings.drain(5)) continue;
      if (this.opts.reuseWorker !== false && await this.reuse.drain(5)) continue;
      if (this.connections && await this.connections.drain(5).catch(() => 0)) continue;
      const busy = await this.db.query(`SELECT count(*)::int AS n FROM agentsql.runs WHERE status IN ('runnable','running','pending')`);
      if (busy.rows[0].n === 0) return;
      await sleep(20);
    }
    throw new Error('runUntilIdle timed out');
  }

  private async context(runId: string): Promise<RunContext> {
    const r = await this.db.query('SELECT agentsql.exec_context($1, $2) AS c', [runId, this.id]);
    const ctx = r.rows[0].c as RunContext;
    // skills other agents wrote are listed once the run finds them in the feed (or has loaded them)
    const foundSkills = new Set<string>(ctx.steps.flatMap((st) =>
      st.tool_name === 'search_feed' && st.status === 'committed' ? (st.result?.found ?? []).filter((p: any) => p.kind === 'skill').map((p: any) => p.name)
      : st.tool_name === 'load_skill' ? [st.args?.name] : []));
    ctx.skills = (ctx.skills ?? []).filter((k) => !k.from_feed || foundSkills.has(k.name));
    ctx.enforced = !!(await this.db.query('SELECT agentsql.enforced($1) AS e', [ctx.run.tenant_id])).rows[0]?.e;
    // a sub-agent isn't offered the agents other agents made (the gate refuses them): only its own agent's
    if (ctx.run.depth > 0) ctx.tools = ctx.tools.filter((t) => t.kind !== 'agent' || ctx.agent.tools.includes(t.name));
    // a tool that calls an agent that no longer exists isn't offered: the gate would block every call, and a
    // model that still sees it (DeepSeek, following a remembered plan) calls it again and again
    const agentTools = ctx.tools.filter((t) => t.kind === 'agent').map((t) => t.name);
    if (agentTools.length) {
      const dead = new Set<string>((await this.db.query(`SELECT t.name FROM agentsql.tools t WHERE t.tenant_id = $1 AND t.is_current
          AND t.kind = 'agent' AND t.name = ANY ($2) AND NOT EXISTS (SELECT 1 FROM agentsql.agents g WHERE g.tenant_id = t.tenant_id
          AND g.name = t.target->>'agent' AND g.is_current)`, [ctx.run.tenant_id, agentTools])).rows.map((x: any) => x.name));
      if (dead.size) ctx.tools = ctx.tools.filter((t) => !dead.has(t.name));
    }
    if (ctx.skills.length) ctx.tools.push(...skillBuiltins(ctx.skills));
    if (keepsPlan(ctx.agent.options)) ctx.tools.push(UPDATE_PLAN_TOOL);
    // A conversation's own agent can ask the person; a sub-agent asks only if its agent has ask_user. One that
    // can't works with what its task says and answers with what it still needs, and its caller asks.
    if ((ctx.run.thread_id && ctx.run.depth === 0) || ctx.agent.options?.ask_user) ctx.tools.push(ASK_USER_TOOL);
    if (ctx.agent.options?.build_tools) {
      const allowed: string[] = (await this.db.query('SELECT agentsql.python_packages_allowed($1) AS p', [ctx.run.tenant_id])).rows[0]?.p ?? [];
      ctx.tools.push(buildToolFor(allowed));
    }
    if (ctx.agent.options?.write_skills) ctx.tools.push(WRITE_SKILL_TOOL);
    if (ctx.agent.options?.create_agents) ctx.tools.push(CREATE_AGENT_TOOL);
    if (ctx.agent.options?.build_apps) ctx.tools.push(DEFINE_ENTITY_TOOL, DEFINE_ACTION_TOOL, DEFINE_SURFACE_TOOL, DEFINE_AUTOMATION_TOOL, DEFINE_CONNECTOR_TOOL, DEFINE_APP_TOOL, READ_APP_TOOL);
    if (ctx.feed) ctx.tools.push(SEARCH_FEED_TOOL);
    if (ctx.vocabulary?.length) {
      ctx.tools.push(proveTool(ctx.vocabulary));
      if (ctx.agent.options?.propose_rules) ctx.tools.push(PROPOSE_RULE_TOOL);
    }
    // agents with agent tools of their own can run one over a list, if a sub-agent may go one level deeper
    // (agent option map_agent: false leaves it out, for an agent whose agent tools never run over a list)
    if (ctx.agent.options?.map_agent !== false && ctx.run.depth + 1 <= (ctx.agent.max_depth ?? 3)
      && ctx.tools.some((t) => t.kind === 'agent' && ctx.agent.tools.includes(t.name))) ctx.tools.push(MAP_AGENT_TOOL);
    this.applyToolSearch(ctx);
    return ctx;
  }

  /**
   * Tool search (agent option tool_search: auto | always | off; tool_search_threshold, default 15;
   * tool_search_core: tools always shown). With many tools, the model is sent only some of them and
   * finds the rest with search_tools. What it may call doesn't change: every call still passes the
   * gate, and search only returns tools this run may use.
   */
  private applyToolSearch(ctx: RunContext) {
    // other agents' built tools (the feed's) are sent once the run has found them, used them, or follows a plan with them
    const found = new Set<string>();
    for (const st of ctx.steps) {
      if (st.tool_name) found.add(st.tool_name);
      // a tool found, or the tool that calls an agent found
      if (st.tool_name === 'search_feed' && st.status === 'committed') for (const p of st.result?.found ?? []) if (p.kind !== 'skill') found.add(p.name);
    }
    for (const n of ctx.plan?.plan?.nodes ?? []) if (n.tool) found.add(n.tool);
    const unfound = new Set(ctx.tools.filter((t) => t.from_feed && !found.has(t.name)).map((t) => t.name));
    const visible = ctx.tools.filter((t) => !unfound.has(t.name));
    if (unfound.size) ctx.toolSearch = { offered: visible, hidden: 0, hiddenSkills: 0 };
    const o = ctx.agent.options ?? {};
    const mode = o.tool_search ?? 'auto';
    if (mode === 'off') return;
    const own = visible.filter((t) => t.kind !== 'builtin');
    const limit = Number(o.tool_search_threshold ?? TOOL_SEARCH_THRESHOLD);
    const manyTools = own.length > limit;
    const manySkills = ctx.skills.length > limit;
    if (mode !== 'always' && !manyTools && !manySkills) return;
    const shown = new Set<string>(Array.isArray(o.tool_search_core) ? o.tool_search_core : []);
    if (mode !== 'always' && !manyTools) own.forEach((t) => shown.add(t.name));   // only the skills are many
    for (const st of ctx.steps) {
      if (st.tool_name) shown.add(st.tool_name);                                    // used in this run: keep it
      if (st.status !== 'committed') continue;
      if (st.tool_name === 'search_tools') for (const l of st.result?.loaded ?? []) shown.add(l.name);
      if (['build_tool', 'create_agent', 'define_action', 'define_connector'].includes(st.tool_name ?? '') && st.result?.name) shown.add(st.result.name);   // made in this run: in view
      if (st.tool_name === 'load_skill') for (const n of st.result?.unlocks_tools ?? []) shown.add(n);
    }
    // a remembered plan's tools: the model is about to follow it
    for (const n of ctx.plan?.plan?.nodes ?? []) if (n.tool) shown.add(n.tool);
    const offered = ctx.tools.filter((t) => !unfound.has(t.name) && (t.kind === 'builtin' || shown.has(t.name)));
    const hidden = own.length - offered.filter((t) => t.kind !== 'builtin').length;
    const hiddenSkills = manySkills ? ctx.skills.filter((k) => !k.loaded).length : 0;
    // search_tools only when there is something to find: with every tool in view it is a tool the model can't use well
    if (mode === 'always' || hidden || hiddenSkills) { ctx.tools.push(SEARCH_TOOLS_TOOL); offered.push(SEARCH_TOOLS_TOOL); }
    ctx.toolSearch = { offered, hidden, hiddenSkills };
  }

  /** build_tool: the database checks and creates it (agentsql.exec_build_tool); it is in the agent's tools from the next turn. */
  private async buildTool(ctx: RunContext, args: Record<string, any>): Promise<ToolResult> {
    try {
      const r = (await this.db.query('SELECT agentsql.exec_build_tool($1, $2, $3) AS r', [ctx.run.run_id, this.id, JSON.stringify(args)])).rows[0].r;
      return { ok: true, result: { ...r, note: `Built, registered in the tools catalog and posted to the feed, where other runs and agents find it. Call ${r.name} from your next turn; test it by calling it once.` } };
    } catch (e: any) {
      return { ok: false, error: { class: 'bad_args', message: errorMessage(e).replace(/^error: /, '') } } as ToolResult;
    }
  }

  /** write_skill / create_agent: the database checks and makes it (agentsql.exec_write_skill / exec_create_agent) and posts it to the feed. */
  private async make(ctx: RunContext, what: 'write_skill' | 'create_agent', args: Record<string, any>): Promise<ToolResult> {
    try {
      const fn = what === 'write_skill' ? 'exec_write_skill' : 'exec_create_agent';
      const r = (await this.db.query(`SELECT agentsql.${fn}($1, $2, $3) AS r`, [ctx.run.run_id, this.id, JSON.stringify(args)])).rows[0].r;
      const note = what === 'write_skill'
        ? `Written, registered in the skills catalog and posted to the feed, where other runs and agents find it. Load it with load_skill when you need it.`
        : `Created, registered in the agents catalog and posted to the feed. Call ${r.name} with {task} from your next turn; other runs and agents find it in the feed.`;
      return { ok: true, result: { ...r, note } };
    } catch (e: any) {
      return { ok: false, error: { class: 'bad_args', message: errorMessage(e).replace(/^error: /, '') } } as ToolResult;
    }
  }

  /** define_entity / define_action (agent option build_apps): the database checks and makes them (R__14). */
  private async defineApp(what: 'define_entity' | 'define_action' | 'define_surface' | 'define_automation' | 'define_connector' | 'define_app', ctx: RunContext, args: Record<string, any>): Promise<ToolResult> {
    try {
      const r = (await this.db.query(`SELECT agentsql.exec_${what}($1, $2, $3) AS r`, [ctx.run.run_id, this.id, JSON.stringify(args)])).rows[0].r;
      const note = what === 'define_entity' ? `Defined ${r.table}. Define actions on it with define_action.`
        : what === 'define_automation' ? `Defined. It runs when a ${r.entity} row enters its state, as the person who made the change.`
        : what === 'define_connector' ? `Defined. Screens and automations can call ${r.name}; call it from your next turn to test it.`
        : what === 'define_surface' ? (r.status === 'draft'
          ? `Saved as draft version ${r.version}: the surface is pinned, so the person using it decides whether to switch to it.`
          : `Saved. It is shown in Igloo under Surfaces as ${r.name}.`)
        : what === 'define_app' ? (r.status === 'draft'
          ? `Saved as draft version ${r.version}: the app is pinned, so the person using it decides whether to switch to it.`
          : r.status === 'unchanged' ? `Unchanged: version ${r.version} already is this app.`
          : `Saved version ${r.version}. It shows in this conversation, and at #/apps/app/${r.name} with the conversation beside it.`)
        : `Defined. Call ${r.name} from your next turn.`;
      return { ok: true, result: { ...r, note } };
    } catch (e: any) {
      return { ok: false, error: { class: 'bad_args', message: errorMessage(e).replace(/^error: /, '') } } as ToolResult;
    }
  }

  /** read_app: the database checks the person may see it (R__23 exec_read_app). */
  private async readApp(ctx: RunContext, args: Record<string, any>): Promise<ToolResult> {
    try {
      return { ok: true, result: (await this.db.query('SELECT agentsql.exec_read_app($1, $2, $3) AS r', [ctx.run.run_id, this.id, String(args.name ?? '')])).rows[0].r };
    } catch (e: any) {
      return { ok: false, error: { class: 'bad_args', message: errorMessage(e).replace(/^error: /, '') } };
    }
  }

  /** define_app: build the page here (the database can't run esbuild), then the database checks and saves it. With edits, the saved
   *  app is the starting point: the edits are applied to its files and what isn't passed is kept. */
  private async defineGeneratedApp(ctx: RunContext, args: Record<string, any>): Promise<ToolResult> {
    if (Array.isArray(args.edits)) {
      const base = await this.readApp(ctx, { name: args.name });
      if (!base.ok) return base;
      const b = base.result as Record<string, any>;
      const patched = applyEdits(b.files ?? {}, args.edits);
      if (!patched.ok) return { ok: false, error: { class: 'bad_args', message: `The edits didn't apply to version ${b.version}; nothing was saved. Fix these and call define_app again `
        + `(read_app shows the current files):\n- ${patched.problems.join('\n- ')}` } };
      const { edits: _edits, ...rest } = args;
      args = { title: b.title, description: b.description, tools: b.tools, views: b.views, storage: b.storage, asks: b.asks, ...rest, files: patched.files };
    }
    const built = await buildApp({ files: args.files ?? {}, tools: Array.isArray(args.tools) ? args.tools : [], storage: !!args.storage, views: Array.isArray(args.views) ? args.views : [], asks: !!args.asks });
    if (!built.ok) return { ok: false, error: { class: 'bad_args', message: `The app didn't build. Fix these and call define_app again:\n- ${built.problems.join('\n- ')}` } };
    return this.defineApp('define_app', ctx, { ...args, html: built.html });
  }

  /** search_feed: the database ranks posts by meaning (with a query vector from the embedding model) or words, and by how they went. */
  private async searchFeed(ctx: RunContext, args: Record<string, any>): Promise<ToolResult> {
    const query = String(args.query ?? '');
    const w = this.embeddings;
    const qv = w ? await w.query(query).catch(() => null) : null;
    const found = (await this.db.query('SELECT agentsql.exec_search_feed($1, $2, $3, $4, $5, $6, $7) AS r', [ctx.run.run_id, this.id, query,
      qv ? pgArray(qv) : null, qv ? w!.embedder.id : null, args.kind ?? null, Number(args.limit) || 5])).rows[0].r ?? [];
    return { ok: true, result: { found, matched_by: qv ? 'meaning and words' : 'words',
      note: found.length ? 'What you found is yours for the rest of the task: call a tool, or an agent with {task}, from your next turn; load a skill with load_skill. Recent uses show how it was called.'
        : 'Nothing in the feed fits. Try other words, or build what you need if you can.' } };
  }

  /** search_tools: rank this run's own (and permitted) tools and skills by meaning and words; load the best. */
  private async searchTools(ctx: RunContext, args: Record<string, any>): Promise<ToolResult> {
    const inView = new Set((ctx.toolSearch?.offered ?? ctx.tools).map((t) => t.name));
    const own = ctx.tools.filter((t) => t.kind !== 'builtin' && (!t.from_feed || inView.has(t.name)));   // the feed has search_feed
    const usable = new Set<string>((await this.db.query('SELECT agentsql.exec_usable_tools($1, $2, $3) AS n',
      [ctx.run.run_id, this.id, own.map((t) => t.name)])).rows[0].n ?? []);
    const shown = new Set((ctx.toolSearch?.offered ?? []).map((t) => t.name));
    // built-ins in view are searched too: "list the apps" has to find read_app, or the model keeps looking for a tool it has
    const builtins = ctx.tools.filter((t) => t.kind === 'builtin' && inView.has(t.name) && !['search_tools', 'final_answer'].includes(t.name));
    const tools = [...own.filter((t) => usable.has(t.name)), ...builtins];
    builtins.forEach((t) => shown.add(t.name));
    const skills = (ctx.skills ?? []).filter((k) => !k.loaded);
    // searches that found nothing earlier in this run: after one, the answer is that there is no such tool
    const missed = ctx.steps.filter((s) => s.tool_name === 'search_tools' && s.status === 'committed'
      && !(s.result as any)?.loaded?.length && !(s.result as any)?.skills?.length).length;
    const k = Math.min(10, Math.max(1, Number(args.limit) || 5));
    const out = (picked: { type: string; name: string; description: string }[], by: string, missing: string[] = []) => {
      const loaded = picked.filter((p) => p.type === 'tool').map((p) => ({ name: p.name, description: p.description, already_loaded: shown.has(p.name) || undefined }));
      const sk = picked.filter((p) => p.type === 'skill').map((p) => ({ name: p.name, description: p.description }));
      return { ok: true, result: { loaded, skills: sk, ...(missing.length ? { not_found: missing } : {}), matched_by: by,
        note: loaded.length || sk.length ? 'Loaded tools can be called from your next turn; load a skill with load_skill.'
          : missed ? 'Nothing fits again: you have no tool for this. Stop searching, and do without it or ask_user.'
          : 'Nothing fits. Do without it, or try other words once.' } } as ToolResult;
    };
    if (Array.isArray(args.names) && args.names.length) {
      const picked = args.names.flatMap((n: string) => {
        const t = tools.find((x) => x.name === n);
        if (t) return [{ type: 'tool', name: t.name, description: t.description }];
        const sk = skills.find((x) => x.name === n);
        return sk ? [{ type: 'skill', name: sk.name, description: sk.description }] : [];
      });
      return out(picked, 'name', args.names.filter((n: string) => !picked.some((p: any) => p.name === n)));
    }
    const items = [
      ...tools.map((t) => ({ type: 'tool', name: t.name, description: t.description, key: `tool|${t.name}|${t.description}` })),
      ...skills.map((s) => ({ type: 'skill', name: s.name, description: s.description, key: `skill|${s.name}|${s.description}` })),
    ];
    const query = String(args.query ?? '');
    const words = (t: string) => t.toLowerCase().replace(/_/g, ' ').split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w));
    const q = [...new Set(words(query))];
    const wordScore = (text: string) => {
      if (!q.length) return 0;
      const ws = words(text);
      const hit = (w: string) => ws.some((x) => x === w || (w.length >= 4 && x.length >= 4 && (x.startsWith(w.slice(0, 4)) || w.startsWith(x.slice(0, 4)))));
      return q.filter(hit).length / q.length;
    };
    const meaning = await this.meaningScores(query, items);
    const ranked = items.map((it, i) => {
      const w = wordScore(`${it.name} ${it.description}`);
      const m = meaning?.[i];
      return { it, score: m === undefined ? w : m + 0.5 * w, w, m };
    }).filter((x) => x.w > 0 || (x.m ?? 0) >= 0.25).sort((a, b) => b.score - a.score).slice(0, k);
    return out(ranked.map((r) => r.it), meaning ? 'meaning and words' : 'words');
  }

  /** Similarity of a query to each item's name and description, by the executor's embedding model (null without one). */
  private async meaningScores(query: string, items: { name: string; description: string; key: string }[]): Promise<number[] | null> {
    const w = this.embeddings;
    if (!w || !query.trim()) return null;
    const qv = await w.query(query);
    if (!qv) return null;
    const id = w.embedder.id;
    const missing = items.filter((it) => !this.toolVectors.has(`${id}|${it.key}`));
    if (missing.length) {
      try {
        const vs = await w.embedder.embed(missing.map((it) => `${it.name.replace(/_/g, ' ')}: ${it.description}`), 'document');
        missing.forEach((it, i) => this.toolVectors.set(`${id}|${it.key}`, vs[i]));
      } catch { return null; }
    }
    return items.map((it) => { const v = this.toolVectors.get(`${id}|${it.key}`)!; return v.reduce((s, x, i) => s + x * qv[i], 0); });
  }

  private model(ctx: RunContext): ModelProvider {
    return typeof this.opts.model === 'function' ? this.opts.model(ctx) : this.opts.model;
  }

  /**
   * Claim and process one specific run, for executors started per run (for example an AWS Lambda
   * invoked by the database when a run becomes runnable). Retries the claim briefly, because the
   * invocation can arrive just before the transaction that made the run runnable is visible.
   * With timeBudgetMs, the run is handed back (status runnable) before the budget runs out, after at
   * least one model turn, so a fresh invocation can resume it from the last committed step.
   */
  async runOne(runId: string, opts: { timeBudgetMs?: number; claimRetries?: number; retryDelayMs?: number } = {}): Promise<{ claimed: boolean; status?: string }> {
    const retries = opts.claimRetries ?? 10;
    for (let attempt = 0; ; attempt++) {
      const r = await this.db.query<RunRow>('SELECT * FROM agentsql.exec_claim_run($1, $2, $3)', [this.id, runId, this.opts.leaseSeconds ?? 60]);
      if (r.rows[0]) {
        if (opts.timeBudgetMs !== undefined) this.deadlines.set(runId, Date.now() + opts.timeBudgetMs);
        try {
          await this.processRun(r.rows[0]);
        } finally {
          this.deadlines.delete(runId);
        }
        const st = await this.db.query('SELECT status FROM agentsql.runs WHERE run_id = $1', [runId]);
        return { claimed: true, status: st.rows[0]?.status };
      }
      if (attempt >= retries) return { claimed: false };
      await sleep(opts.retryDelayMs ?? 200);
    }
  }

  /**
   * Reap, then claim and process runnable runs until none are left or the time budget is spent.
   * Runs still in progress when the budget runs out are handed back. Returns the number of claims.
   */
  async drain(opts: { timeBudgetMs: number }): Promise<number> {
    const end = Date.now() + opts.timeBudgetMs;
    let n = 0;
    await this.reap();
    while (Date.now() < end) {
      const claimed = await this.db.query<RunRow>('SELECT * FROM agentsql.exec_claim_runs($1, $2, $3)',
        [this.id, this.opts.concurrency ?? 10, this.opts.leaseSeconds ?? 60]);
      if (!claimed.rows.length) break;
      for (const r of claimed.rows) this.deadlines.set(r.run_id, end);
      try {
        await Promise.all(claimed.rows.map((r) => this.processRun(r)));
      } finally {
        for (const r of claimed.rows) this.deadlines.delete(r.run_id);
      }
      n += claimed.rows.length;
    }
    return n;
  }

  async processRun(run: RunRow): Promise<void> {
    const hb = setInterval(() => {
      this.db.query('SELECT agentsql.exec_heartbeat($1, $2::uuid[], $3)', [this.id, [run.run_id], this.opts.leaseSeconds ?? 60]).catch(() => {});
    }, Math.max(1000, ((this.opts.leaseSeconds ?? 60) * 1000) / 3));
    try {
      await this.loopRun(run.run_id);
    } catch (e) {
      if (e instanceof ExecutorCrash) { this.emit('crash', run.run_id); return; }
      const msg = errorMessage(e);
      this.emit('error', run.run_id, { message: msg });
      if (msg.includes('AS500')) return;   // lease lost: another executor owns the run now
      await this.db.query('SELECT agentsql.exec_finish($1, $2, $3, $4)', [run.run_id, this.id, 'failed', `executor error: ${msg}`]).catch(() => {});
    } finally {
      clearInterval(hb);
    }
  }

  // ---------------------------------------------------------------- the loop

  private async loopRun(runId: string): Promise<void> {
    let ctx = await this.context(runId);
    await this.lookupPlan(ctx);
    await this.lookupContext(ctx);
    await this.lookupAttachments(ctx);
    await this.lookupApps(ctx);
    const maxTurns = this.opts.maxTurnsPerClaim ?? 50;
    let modelTurns = 0;   // in this claim
    for (let turn = 0; turn < maxTurns; turn++) {
      ctx = await this.context(runId);
      // messages the user sent on the thread while the run was working become 'message' steps
      if (ctx.run.thread_id && !ctx.run.parent_run_id) {
        const took = (await this.db.query('SELECT agentsql.exec_take_messages($1, $2) AS n', [runId, this.id])).rows[0].n;
        if (took) { this.emit('user_message', runId, { count: took }); ctx = await this.context(runId); }
      }
      if ((await this.planFirst(ctx)) === 'stop') return;
      ctx = await this.context(runId);
      const steps = ctx.steps;

      // resume work left by an approval, a subagent join or a crashed executor
      const pending = steps.filter((s) => s.status === 'allowed' || s.status === 'running');
      const outputReady = pending.find((s) => s.kind === 'output' && s.status === 'allowed');
      if (outputReady) {
        await this.db.query('SELECT agentsql.exec_commit_output($1, $2)', [outputReady.step_id, this.id]);
        this.emit('succeeded', runId, { output: outputReady.args });
        return;
      }
      if (pending.length) {
        if ((await this.executeSteps(ctx, pending.filter((s) => s.kind !== 'output'))) === 'yield') return;
        continue;
      }
      if (steps.some((s) => s.status === 'awaiting_approval')) {
        const st = await this.db.query('SELECT agentsql.exec_yield_wait($1, $2) AS s', [runId, this.id]);
        this.emit('waiting_approval', runId, { status: st.rows[0].s });
        return;
      }

      // max_steps counts the agent's own turns. The system's notes (a cut-off reply, a check, a summary) and
      // messages the person sent mid-run used to count too, so a run in trouble lost turns to the system's own
      // bookkeeping. The step counter still has a ceiling, in case notes pile up on their own.
      const turns = turnsUsed(ctx.steps);
      if (turns >= ctx.agent.max_steps || ctx.run.step_count >= ctx.agent.max_steps * 3) {
        await this.finish(runId, 'failed', `max_steps (${ctx.agent.max_steps}) reached`);
        return;
      }
      ctx.turnsLeft = ctx.agent.max_steps - turns;
      // how long the current step has taken: turns since the plan last changed. Past STEP_TURNS_DROP the step is
      // dropped for the model, so one step that can't be done doesn't take the whole run with it.
      const plan = currentPlan(ctx.steps);
      ctx.stepTurns = plan ? turnsUsed(ctx.steps.filter((x) => x.seq > plan.seq)) : 0;
      if (plan && ctx.stepTurns >= STEP_TURNS_DROP) {
        const items: TodoItem[] = (plan.args?.items ?? []).map((i: TodoItem) => ({ ...i }));
        const cur = items.find((i) => i.status === 'in_progress') ?? items.find((i) => i.status === 'pending');
        if (cur) {
          cur.status = 'dropped';
          await this.note(ctx, 'plan', renderTodo(items), { source: 'system', items, note: `"${cur.task}" took ${ctx.stepTurns} turns without finishing, so it was dropped: go on with the next step, and say in your answer what was left out` });
          continue;
        }
      }
      // the last allowed turn is kept for an answer, so a run that ran out of turns still says what it found
      if (ctx.agent.max_steps > 1 && turns >= ctx.agent.max_steps - 1) ctx.finalOnly = true;
      // two turns in a row of tools called with their types instead of values: the model has nothing left to
      // do but doesn't say so; its next turn is the answer
      const echoes = ctx.steps.slice(-2);
      if (echoes.length === 2 && echoes.every((x) => x.kind === 'note' && (x.args as any)?.reason === 'schema_echo')) ctx.finalOnly = true;
      if (await this.overBudget(ctx)) {
        await this.finish(runId, 'budget_exceeded', `run budget of $${ctx.run.budget_usd} reached`);
        return;
      }
      // out of time: hand the run back before the next model call (steps already approved have run)
      const deadline = this.deadlines.get(runId);
      if (modelTurns > 0 && deadline !== undefined && Date.now() >= deadline) {
        await this.db.query('SELECT agentsql.exec_yield($1, $2)', [runId, this.id]);
        this.emit('yielded', runId, { reason: 'time budget' });
        return;
      }
      modelTurns++;
      if (modelTurns === 1 && await this.summarizeThreadIfNeeded(ctx)) ctx = await this.context(runId);
      if (await this.compactIfNeeded(ctx)) ctx = await this.context(runId);
      if (await this.progressReview(ctx)) ctx = await this.context(runId);

      let t: ModelTurn;
      try {
        t = await this.callModel(ctx);
      } catch (e) {
        if (e instanceof ExecutorCrash || !isTransientModelError(e)) throw e;
        await this.deferAfterModelError(ctx, e);   // overloaded, rate limited, network: try again later
        return;
      }
      await this.recordUsage(runId, t.usage);
      this.emit('model_call', runId, { usage: t.usage, tools: (t.toolCalls ?? []).map((c) => c.name), final: !!t.final, truncated: !!t.truncated });

      if (t.truncated) {
        // Each cut-off turn was already retried with up to 16x the output budget, which on a slow model is minutes
        // of writing. A second one in a row means the model is still trying to write something too long in one
        // reply (a whole report or page as its answer): stop, rather than spend the run's time writing it again.
        const files = ctx.tools.some((x) => x.name === 'write_file');
        const prev = ctx.steps[ctx.steps.length - 1];
        if (prev?.kind === 'note' && prev.args?.reason === 'max_tokens') {
          await this.finish(runId, 'failed', 'answers were cut off by the output limit twice in a row: what was asked for is too long for one '
            + 'reply' + (files ? '. Write long content to a file with write_file and answer with its path' : '; ask for something shorter, or for it to be written to a file'));
          return;
        }
        await this.note(ctx, 'note', 'Your last response was cut off by the output limit before it was complete, so none of it was used. '
          + (files ? 'Write long content (a report, page or data) to a file with write_file and answer with its path and a short summary. '
                   : 'Give a shorter answer, or split the work into smaller steps.'), { source: 'system', reason: 'max_tokens' });
        continue;
      }

      if (t.final) {
        const checks = await this.runChecks(ctx, t.final);
        if (checks === 'stop') return;
        if (checks === 'revise') continue;
        if (await this.selfCheckRejects(ctx, t.final)) continue;
        const res = await this.db.query('SELECT agentsql.exec_propose_output($1, $2, $3, $4) AS r', [runId, this.id, JSON.stringify(t.final), t.thought ?? null]);
        const r = res.rows[0].r;
        if (r.accepted) { this.emit('succeeded', runId, { output: t.final }); return; }
        this.emit('output_rejected', runId, { status: r.status, policy_result: r.policy_result });
        if (r.status === 'awaiting_approval') {
          await this.db.query('SELECT agentsql.exec_yield_wait($1, $2)', [runId, this.id]);
          return;
        }
        continue;
      }

      // A turn of calls whose arguments are only their parameters' types ({"path": "string"}, "string (optional)"):
      // a model required to call a tool, with no real next step, fills in the schemas. Each would be refused, and
      // a model refused call by call just sends the same batch again. Nothing runs; it gets one note instead.
      const calls = distinctCalls(t.toolCalls ?? []).map((c) => ({ ...c, args: dropEmptyOptional(c.args, ctx.tools.find((x) => x.name === c.name)) }));
      if (calls.length && calls.every((c) => isSchemaEcho(c.args))) {
        await this.note(ctx, 'note', SCHEMA_ECHO_NOTE, { source: 'system', reason: 'schema_echo', tools: calls.map((c) => c.name) });
        continue;
      }
      const decided = (await this.db.query('SELECT agentsql.exec_propose_steps($1, $2, $3, $4) AS s',
        [runId, this.id, JSON.stringify(calls.map((c) => ({ tool: c.name, args: c.args }))), t.thought ?? null])).rows[0].s as StepRow[];
      for (const s of decided) {
        if (s.status === 'blocked') this.emit('blocked', runId, { tool: s.tool_name, policy_result: s.policy_result });
        if (s.status === 'awaiting_approval') this.emit('approval_requested', runId, { tool: s.tool_name, step_id: s.step_id });
      }
      if (decided.some((s) => s.status === 'blocked' && (s.policy_result ?? []).some((p: any) => p.policy === 'budget'))) {
        await this.finish(runId, 'budget_exceeded', 'run budget reached');
        return;
      }
      // allowed steps run at the top of the next iteration (in parallel); awaiting ones park the run after that
    }
    await this.db.query('SELECT agentsql.exec_yield($1, $2)', [runId, this.id]);
  }

  /**
   * A model call failed for a passing reason. Try again in this process a couple of times, briefly;
   * the provider has already retried at the HTTP level. Then hand the run back with a growing delay,
   * so any executor picks it up later. Past modelErrorLimit errors in a row the run fails.
   */
  private async deferAfterModelError(ctx: RunContext, e: unknown) {
    const msg = errorMessage(e);
    const runId = ctx.run.run_id;
    const prior = Number((ctx.run as any).model_errors ?? 0);
    const limit = this.opts.modelErrorLimit ?? 6;
    if (prior + 1 >= limit) {
      await this.finish(runId, 'failed', `model unavailable after ${prior + 1} attempts: ${msg}`);
      return;
    }
    const base = this.opts.modelRetryBaseMs ?? 2000;
    const delay = Math.min(this.opts.modelRetryMaxMs ?? 300000, base * 2 ** prior);
    await this.db.query('SELECT agentsql.exec_defer($1, $2, $3, $4)', [runId, this.id, delay, `model error, retrying: ${msg.slice(0, 300)}`]);
    this.emit('deferred', runId, { delay_ms: delay, attempt: prior + 1, message: msg });
  }

  /** One model turn; on a conversation thread the text is streamed to the thread as it is written. */
  private async callModel(ctx: RunContext) {
    if (ctx.agent.options?.direct) return directTurn(ctx);
    const m = this.model(ctx);
    const thread = ctx.run.thread_id;
    if (!thread || this.opts.streaming === false) return m.call(ctx);
    // an answer that a policy or check may still block isn't streamed: only the accepted answer is shown
    ctx.outputChecked ??= !!(await this.db.query('SELECT agentsql.output_is_checked($1) AS c', [ctx.run.run_id])).rows[0]?.c;
    if (ctx.outputChecked) return m.call(ctx);
    const runId = ctx.run.run_id;
    const channel = `agentsql_thread_${thread.replace(/-/g, '')}`;
    const batcher = new DeltaBatcher(async (d) => {
      this.emit('delta', runId, { thread_id: thread, kind: d.kind, text: d.text });
      await this.db.query('SELECT pg_notify($1, $2)', [channel,
        JSON.stringify({ type: 'delta', run_id: runId, thread_id: thread, depth: ctx.run.depth, kind: d.kind, text: d.text })]);
    });
    try {
      return await m.call(ctx, batcher.push);
    } finally {
      await batcher.flush();
    }
  }

  private async finish(runId: string, status: string, reason: string) {
    await this.db.query('SELECT agentsql.exec_finish($1, $2, $3, $4)', [runId, this.id, status, reason]);
    this.emit(status, runId, { reason });
  }

  private async recordUsage(runId: string, usage: { tokens_in: number; tokens_out: number; usd: number }) {
    await this.db.query('SELECT agentsql.exec_record_model_call($1, $2, $3)', [runId, this.id, JSON.stringify(usage)]);
  }

  private async overBudget(ctx: RunContext) {
    if (ctx.run.budget_usd === null || ctx.run.budget_usd === undefined) return false;
    const spent = await this.db.query('SELECT coalesce(sum(cost_usd), 0) AS s FROM agentsql.runs WHERE root_run_id = $1', [ctx.run.root_run_id]);
    return num(spent.rows[0].s) >= num(ctx.run.budget_usd);
  }

  /**
   * A tool-less request for planning, reviewing or summarizing. Reviews (final and progress) go to
   * the agent's reviewer_model when one is set, so the work is checked by a different model.
   */
  private async complete(ctx: RunContext, purpose: CompletionPurpose, input: string): Promise<string | null> {
    let c2 = ctx;
    const reviewer = ctx.agent.options?.reviewer_model;
    if (reviewer && (purpose === 'review' || purpose === 'progress')) {
      const r = await this.db.query('SELECT to_jsonb(m) AS m FROM agentsql.models m WHERE m.tenant_id = $1 AND m.name = $2', [ctx.run.tenant_id, reviewer]);
      if (!r.rows[0]) throw new Error(`reviewer_model ${reviewer} not found`);
      c2 = { ...ctx, model: r.rows[0].m };
    }
    const m = this.model(c2);
    if (!m.complete) return null;
    const c = await m.complete(c2, purpose, input);
    await this.recordUsage(ctx.run.run_id, c.usage);
    this.emit(purpose, ctx.run.run_id, { usage: c.usage, model: c2.model?.name });
    return c.text;
  }

  private note(ctx: RunContext, kind: string, text: string, meta: Record<string, unknown>) {
    return this.db.query('SELECT agentsql.exec_note($1, $2, $3, $4, $5)', [ctx.run.run_id, this.id, kind, text, JSON.stringify(meta)]);
  }

  /**
   * What the context graph knows that bears on the task (agent option context_graph; docs/design/19 §7): looked up
   * once, before the first model turn, and kept in the run as a note (source 'context'), which the first message
   * shows. Agent options context_budget (facts, default 12) and context_hops (default 2).
   */
  private async lookupContext(ctx: RunContext) {
    const run = ctx.run; const o = ctx.agent.options ?? {};
    if ((!o.context_graph && !o.about_user_sql) || run.step_count > 0 || run.memory_mode === 'off') return;
    if (ctx.steps.some((s) => s.kind === 'note' && (s.args as any)?.source === 'context')) return;
    const goal = typeof run.input === 'string' ? run.input : JSON.stringify(run.input);
    try {
      // what the person who started the run told the agent about themselves (agent option about_user_sql)
      // (SQL with the run's parameters, :tenant_id and :invoker, run read-only like a SQL tool)
      let about: string[] = [];
      if (typeof o.about_user_sql === 'string' && o.about_user_sql.trim() && run.invoker) {
        const r = await new SqlToolAdapter().execute({ name: 'about_user_sql', kind: 'sql', body: o.about_user_sql, side_effect: 'read', params_schema: { properties: {} } } as any,
          {}, { db: this.db, run, step: { step_id: null } as any, idempotencyKey: '', embed: this.embedCtx() });
        if (r.ok && Array.isArray(r.result)) about = r.result.map((x: any) => String(x.line ?? '')).filter(Boolean).slice(0, 50);
        else this.emit('context_failed', run.run_id, { error: `about_user_sql: ${r.error?.message}` });
      }
      const meaning = o.context_graph && this.embeddings ? await this.embeddings.query(goal) : null;
      const rows = o.context_graph ? (await this.db.query(
        `SELECT line, fact_id, source_run_id FROM memory.context($1, $2::float8[], $3, $4, 5, $5, $6, $7, $8)`,
        [goal, pgArray(meaning), meaning ? this.embeddings!.embedder.id : null, ctx.agent.memory_scope ?? null,
         Number(o.context_hops ?? 2), Number(o.context_budget ?? 12), run.tenant_id, run.invoker ?? null])).rows : [];   // as the person who started it
      if (!rows.length && !about.length) return;
      await this.note(ctx, 'note', rows.map((r: any) => `- ${r.line}`).join('\n'),
        { source: 'context', facts: rows.map((r: any) => r.fact_id), runs: [...new Set(rows.map((r: any) => r.source_run_id).filter(Boolean))],
          ...(about.length ? { about_user: about } : {}) });
      this.emit('context_found', run.run_id, { facts: rows.length, about_user: about.length });
    } catch (e) {
      this.emit('context_failed', run.run_id, { error: (e as Error).message });   // the run goes on without it
    }
  }

  /**
   * The text of the files attached to the person's message (agent option attachments_sql: SQL with the run's
   * parameters and :input, returning path and text), put in the first message: a question about a document is
   * answered in one turn instead of first reading the file. Up to attachments_chars characters in all (default 60,000);
   * a file past that is cut, and the model is told to read the rest.
   */
  private async lookupAttachments(ctx: RunContext) {
    const run = ctx.run; const o = ctx.agent.options ?? {};
    if (typeof o.attachments_sql !== 'string' || !o.attachments_sql.trim() || run.step_count > 0) return;
    if (ctx.steps.some((s) => s.kind === 'note' && (s.args as any)?.source === 'attachments')) return;
    const input = typeof run.input === 'string' ? run.input : JSON.stringify(run.input);
    const r = await new SqlToolAdapter().execute({ name: 'attachments_sql', kind: 'sql', body: o.attachments_sql, side_effect: 'read', params_schema: { properties: { input: {} } } } as any,
      { input }, { db: this.db, run, step: { step_id: null } as any, idempotencyKey: '', embed: this.embedCtx() });
    if (!r.ok || !Array.isArray(r.result)) { this.emit('context_failed', run.run_id, { error: `attachments_sql: ${r.error?.message}` }); return; }
    let left = Number(o.attachments_chars ?? 60000);
    const files: { path: string; text: string; chars: number }[] = [];
    for (const x of r.result as any[]) {
      const text = String(x.text ?? '');
      if (!x.path || !text.trim() || left <= 0) continue;
      files.push({ path: String(x.path), text: text.slice(0, left), chars: text.length });
      left -= text.length;
    }
    if (!files.length) return;
    await this.note(ctx, 'note', files.map((f) => f.path).join(', '), { source: 'attachments', files });
    this.emit('attachments_shown', run.run_id, { files: files.map((f) => ({ path: f.path, chars: f.chars, shown: f.text.length })) });
  }

  /**
   * For an agent that builds apps: the apps made for the person (where each came from, what was asked) in the first
   * message, so "change the Jira board" finds the app without a turn spent looking. The same list read_app gives with no name.
   */
  private async lookupApps(ctx: RunContext) {
    if (ctx.agent.options?.build_apps !== true || ctx.run.step_count > 0) return;
    if (ctx.steps.some((s) => s.kind === 'note' && (s.args as any)?.source === 'apps')) return;
    const r = await this.readApp(ctx, {});
    const apps = r.ok ? (r.result as any)?.apps : null;
    if (!Array.isArray(apps) || !apps.length) return;
    await this.note(ctx, 'note', apps.map((a: any) => a.name).join(', '), { source: 'apps', apps });
  }

  private async lookupPlan(ctx: RunContext) {
    const run = ctx.run;
    if (run.step_count > 0 || run.plan_source || run.memory_mode === 'off' || !ctx.agent.memory_scope) return;
    const goal = typeof run.input === 'string' ? run.input : JSON.stringify(run.input);
    // agent option memory_match: identical | closest | structural | identical_then_closest | auto (default)
    const mode = ctx.agent.options?.memory_match ?? 'auto';
    // by meaning when the executor has an embedding model (and the remembered plans have vectors from it)
    const meaning = this.embeddings && mode !== 'identical' ? await this.embeddings.query(goal) : null;
    const m = await this.db.query(
      `SELECT * FROM memory.match_plan($1, $2, $3, memory.scope_opt($2, 'min_success', 0.6, $4), 1,
         memory.scope_opt($2, 'min_similarity', 0.6, $4)::float8, $5, $6::float8[], $7)`,
      [goal, ctx.agent.memory_scope, mode, run.tenant_id, run.run_id, pgArray(meaning), meaning ? this.embeddings!.embedder.id : null]);
    const hit = m.rows[0];
    await this.db.query('SELECT agentsql.exec_set_plan($1, $2, $3, $4)', [run.run_id, this.id, hit?.plan_id ?? null, hit ? hit.match_kind : 'generated']);
    if (hit) this.emit('plan_reused', run.run_id, { plan_id: hit.plan_id, kind: hit.match_kind, score: Number(hit.score) });
  }

  /**
   * Planning before acting (agent options plan_first / todo / plan_approval). The plan becomes the
   * agent's to-do list, which it keeps current with update_plan. With plan_approval the plan waits
   * for sign-off (an approval row) before any action; a rejected plan is rewritten using the
   * reviewer's reason, up to max_plan_revisions. An identical remembered plan replaces the planning
   * call; with plan_approval: 'new_only' it also needs no sign-off.
   */
  private async planFirst(ctx: RunContext): Promise<'ok' | 'stop'> {
    const o = ctx.agent.options ?? {};
    if (!(o.plan_first || o.plan_approval)) return 'ok';
    const plans = ctx.steps.filter((s) => s.kind === 'plan');
    // with sign-off, only a plan that went through it (or a remembered one, under 'new_only') counts;
    // a to-do list written with update_plan doesn't stand in for it
    const counts = (s: any) => !o.plan_approval || s.args?.approval === 'required' || (o.plan_approval === 'new_only' && s.args?.source === 'memory');
    const current = [...plans].reverse().find((s) => (s.status === 'committed' || s.status === 'awaiting_approval') && counts(s));
    // with sign-off, the agent acts within the signed-off plan: reaching for a tool outside it means a new
    // plan, signed off again (the gate blocks the call and says so)
    const outside = current && o.plan_approval ? ctx.steps.find((s) => s.seq > current.seq && s.status === 'blocked'
      && (s.policy_result ?? []).some((p: any) => String(p.message ?? '').includes(OUTSIDE_PLAN))) : undefined;
    if (current && !outside) return 'ok';
    // A request that needs no tools (a greeting, say) gets no plan. If the agent then reaches for a
    // tool anyway, the gate blocks it and it plans now, without the no-plan option.
    const skipped = [...ctx.steps].reverse().find((s) => s.kind === 'note' && s.args?.plan === 'none');
    const blockedSinceSkip = !!skipped && ctx.steps.some((s) => s.seq > skipped.seq && (s.kind === 'tool' || s.kind === 'subagent') && s.status === 'blocked');
    if (skipped && !blockedSinceSkip) return 'ok';
    if (!o.plan_approval && ctx.steps.some((s) => ACTION_KINDS.includes(s.kind) && s.status !== 'blocked')) return 'ok';
    const rejected = plans.filter((s) => s.status === 'blocked');
    const maxRev = Number(o.max_plan_revisions ?? 3);
    if (rejected.length >= maxRev) {
      await this.finish(ctx.run.run_id, 'failed', `plan rejected ${rejected.length} times`);
      return 'stop';
    }
    const feedback = outside ? `The agent needs ${outside.tool_name}, which the signed-off plan doesn't include. Write a new plan for the rest of the task that includes it.`
      : rejected.length ? (rejected.at(-1)!.policy_result ?? []).map((p: any) => p.message).join('; ') : '';
    // a remembered plan stands in for sign-off only if a person once signed it off
    const fromMemory = ctx.plan?.source === 'identical' && !feedback && (o.plan_approval !== 'new_only'
      || !!(await this.db.query('SELECT memory.plan_signed_off($1, $2, $3) AS ok', [ctx.plan!.plan_id, ctx.run.tenant_id, ctx.run.agent_name])).rows[0]?.ok);
    const needsSignoff = o.plan_approval === true || (o.plan_approval === 'new_only' && !fromMemory);
    let text: string | null;
    let source: string;
    if (fromMemory) {
      // with sign-off, only the plan that was signed off: the goal's merged graph also holds paths nobody approved
      // the approach, not that run's things: steps this run can't take left out, its literal values as "…"
      const view = planView(ctx);
      text = (o.plan_approval ? planChecklist(ctx.plan!.plan, view) : (ctx.plan!.graph ? graphChecklist(ctx.plan!.graph, view) : planChecklist(ctx.plan!.plan, view)))
        || ctx.plan!.gherkin;
      source = 'memory';
    } else {
      // the planning prompt lets a request that needs no tools reply NO_PLAN; that is honoured only on a first plan
      const mayPass = !feedback && !skipped;
      text = await this.complete(ctx, 'plan', outside ? feedback
        : feedback ? `Your previous plan was rejected at sign-off. Reviewer feedback: ${feedback}\nWrite a new plan that addresses it.`
        : skipped ? 'You started to act without a plan, but this request needs tools. Write the plan; NO_PLAN is not an option now.' : '');
      source = 'model';
      // No plan is needed when the planner says so, or (for plans that need sign-off) writes a "plan"
      // that names none of the agent's tools or skills ("answer from general knowledge"). Safe either way: the gate blocks any tool
      // call until a plan is committed, so an agent that then needs a tool plans and waits for sign-off.
      if (mayPass && text && (NO_PLAN.test(text) || (needsSignoff && !mentionsAny(text, [
        ...ctx.tools.filter((t) => t.kind !== 'builtin').map((t) => t.name), ...(ctx.agent.skills ?? [])])))) {
        await this.note(ctx, 'note', 'No plan: this request needs no tools, so the agent answers directly.', { plan: 'none', planner: text.slice(0, 500) });
        return 'ok';
      }
    }
    if (!text) return 'ok';
    const items = parsePlanItems(text);
    // what this plan lets the agent call once signed off: the tools it names, and the tools of the skills
    // it names (a remembered plan: its own steps)
    let allowed: string[] | undefined;
    if (o.plan_approval) {
      if (fromMemory) allowed = planToolNames(ctx.plan!.plan);
      else {
        // only from what the approver is shown (the plan's items), not notes around them
        const shown = items.length ? items.map((i) => i.task).join('\n') : text;
        const toolNames = ctx.tools.filter((t) => t.kind !== 'builtin').map((t) => t.name);
        const skills = mentioned(shown, ctx.agent.skills ?? []);
        const skillTools = skills.length
          ? ((await this.db.query('SELECT agentsql.skill_tools($1, $2) AS t', [ctx.run.tenant_id, skills])).rows[0]?.t ?? []) : [];
        allowed = [...new Set([...mentioned(shown, toolNames), ...skillTools])];
      }
    }
    await this.note(ctx, 'plan', items.length ? renderTodo(items) : text, {
      source, items, revision: rejected.length, ...(allowed ? { allowed_tools: allowed } : {}),
      ...(fromMemory ? { plan_id: ctx.plan!.plan_id } : {}),
      ...(needsSignoff ? { approval: 'required' } : {}),
    });
    if (needsSignoff) this.emit('plan_approval_requested', ctx.run.run_id, { items });
    return 'ok';
  }

  /**
   * Continuous checking (agent options review_every, review_on_error): partway through the run a
   * reviewer looks at the plan and recent steps and either lets the agent continue or tells it what
   * to change. The verdict is a 'check' step the model sees; a revised plan becomes the new to-do list.
   */
  private async progressReview(ctx: RunContext): Promise<boolean> {
    const o = ctx.agent.options ?? {};
    const every = Number(o.review_every ?? 0);
    const onError = !!o.review_on_error;
    if (!every && !onError) return false;
    const reviews = ctx.steps.filter((s) => s.kind === 'check' && s.args?.phase === 'progress');
    if (reviews.length >= Number(o.max_progress_reviews ?? 5)) return false;
    const since = reviews.at(-1)?.seq ?? 0;
    const recent = ctx.steps.filter((s) => s.seq > since && (s.kind === 'tool' || s.kind === 'subagent'));
    if (!recent.length) return false;
    const failed = recent.some((s) => s.status === 'failed' || s.status === 'blocked');
    const turns = new Set(recent.map((s) => s.seq)).size;
    if (!((onError && failed) || (every && turns >= every))) return false;
    const text = await this.complete(ctx, 'progress', renderSteps(ctx.steps.filter((s) => s.seq > since && s.kind !== 'check')));
    if (text === null) return false;
    const v = parseReview(text, 'progress');
    await this.note(ctx, 'check', v.reason, { phase: 'progress', trigger: failed && onError ? 'error' : 'interval', ...v });
    if (v.verdict === 'adjust' && v.plan?.length) {
      const items: TodoItem[] = v.plan.map((task) => ({ task, status: 'pending' }));
      await this.note(ctx, 'plan', renderTodo(items), { source: 'review', items });
    }
    this.emit('progress_review', ctx.run.run_id, { verdict: v.verdict, reason: v.reason });
    return true;
  }

  private async workspaceFile(run: RunRow, src: string): Promise<string | undefined> {
    // the workspace schema comes with Pingu's setup: other tenants have no files to point to
    if (!(await this.db.query(`SELECT to_regclass('workspace.files') IS NOT NULL AS ok`)).rows[0].ok) return undefined;
    const r = await this.db.query(`SELECT f.content FROM workspace.files f WHERE f.tenant_id = $1
        AND f.root_run_id::text IN ($2, $3) AND (f.path = $4 OR f.path = 'outputs/' || $4 OR f.path = 'work/' || $4 OR f.path LIKE '%/' || $4)
        AND coalesce(to_jsonb(f)->>'encoding', 'utf8') <> 'base64'
      ORDER BY (f.path = $4) DESC, f.updated_at DESC LIMIT 1`,
      [run.tenant_id, String((run as any).thread_id ?? (run as any).root_run_id ?? run.run_id), String((run as any).root_run_id ?? run.run_id), src.replace(/^\.\//, '')]);
    return r.rows[0]?.content;
  }

  /**
   * Agent option checks: test-like checks on a proposed final answer, run before any model review.
   * Each check is SQL (a boolean expression over :output and :input, run read-only) or JavaScript in
   * the code sandbox (given {output, input, results}; return true to pass, or false or a message to
   * fail). Failures go back to the agent as a 'check' step; after max_revisions failures the run fails.
   */
  private async runChecks(ctx: RunContext, output: unknown): Promise<'pass' | 'revise' | 'stop'> {
    const o = ctx.agent.options ?? {};
    const checks: any[] = Array.isArray(o.checks) ? o.checks : [];
    const results: { name: string; ok: boolean; message?: string }[] = [];
    // visual blocks (charts, dashboards, whiteboards, Mermaid) must draw: one that can't goes back to the agent
    // with what is wrong (agent option check_visuals: false turns this off)
    // after max_visual_revisions tries (2) the answer goes through: the chat shows what can't be drawn, with its source
    const visualTries = ctx.steps.filter((s) => s.kind === 'check' && s.args?.phase === 'checks'
      && (s.args?.results ?? []).some((r: any) => r.name === 'visual_blocks' && !r.ok)).length;
    if (o.check_visuals !== false && visualTries < Number(o.max_visual_revisions ?? 2)) {
      const text = answerTextOf(output);
      const problems = /```|~~~/.test(text) ? await checkVisuals(text, (src) => this.workspaceFile(ctx.run, src)) : [];
      if (problems.length) results.push({ name: 'visual_blocks', ok: false, message: `${problems.join('; ')}. Fix the block${problems.length > 1 ? 's' : ''} and answer again` });
    }
    // the claims the answer lists: a wrong one goes back to the agent, and what is known about each goes with the answer
    const strictClaims = o.check_claims === 'strict';
    const listed = checksClaims(ctx) ? (output as { claims?: unknown })?.claims : undefined;
    const claims: CheckedClaim[] = Array.isArray(listed) && listed.length
      ? (await this.db.query('SELECT agentsql.exec_check_claims($1, $2, $3) AS c', [ctx.run.run_id, this.id, JSON.stringify(listed)])).rows[0].c : [];
    if (claims.length) {
      const problems = claimProblems(claims, strictClaims);
      const tries = ctx.steps.filter((s) => s.kind === 'check' && (s.args?.results ?? []).some((r: any) => r.name === 'claims' && !r.ok)).length;
      // after max_revisions tries the answer goes out with each claim marked as it is; strict fails the run instead
      const giveUp = !strictClaims && tries >= Number(o.max_revisions ?? 2);
      results.push({ name: 'claims', ok: !problems.length || giveUp, message: problems.length
        ? `${problems.join('; ')}. Correct the answer and its claims to what is known, and answer again` : undefined });
    }
    if (!checks.length && !results.length) return 'pass';
    for (const c of checks) {
      const name = String(c.name ?? (c.sql ? 'sql_check' : 'code_check'));
      if (c.sql) {
        const r = (await this.db.query('SELECT agentsql.exec_output_check($1, $2, $3, $4) AS r', [ctx.run.run_id, this.id, c.sql, JSON.stringify(output)])).rows[0].r;
        results.push({ name, ok: !!r.ok, message: r.ok ? undefined : (r.error ? `error: ${r.error}` : c.message ?? `check ${name} failed`) });
      } else if (c.code) {
        const toolResults = ctx.steps.filter((s) => s.kind === 'tool' || s.kind === 'subagent')
          .map((s) => ({ tool: s.tool_name, args: s.args, status: s.status, result: s.result }));
        const tool = { ...UPDATE_PLAN_TOOL, name: `check:${name}`, kind: 'code' as const, body: `var output = input.output, results = input.results; input = input.input;\n${c.code}`, sandbox: { timeout_ms: Number(c.timeout_ms ?? 1000) } };
        const r = await this.adapters.code.execute(tool, { output, input: ctx.run.input, results: toolResults },
          { db: this.db, run: ctx.run, step: undefined as any, idempotencyKey: '', embed: this.embedCtx() });
        const value = r.ok ? (r.result as any)?.value : undefined;
        const ok = r.ok && value === true;
        results.push({ name, ok, message: ok ? undefined
          : !r.ok ? `error: ${r.error?.message}` : typeof value === 'string' ? value : c.message ?? `check ${name} failed` });
      }
    }
    const failed = results.filter((r) => !r.ok);
    const prior = ctx.steps.filter((s) => s.kind === 'check' && s.args?.phase === 'checks' && s.args?.verdict === 'revise').length;
    const reason = failed.length ? failed.map((f) => `${f.name}: ${f.message}`).join('; ') : `all ${results.length} checks passed`;
    await this.note(ctx, 'check', reason, { phase: 'checks', verdict: failed.length ? 'revise' : 'approve', reason, results, output, ...(claims.length ? { claims } : {}) });
    this.emit('checks', ctx.run.run_id, { passed: results.length - failed.length, failed: failed.length });
    if (!failed.length) return 'pass';
    if (prior + 1 > Number(o.max_revisions ?? 2)) {
      await this.finish(ctx.run.run_id, 'failed', `output checks still failing after ${prior} revision${prior === 1 ? '' : 's'}: ${reason}`);
      return 'stop';
    }
    return 'revise';
  }

  /**
   * Agent option self_check: before proposing the final output, ask the model to review it against
   * the task and results. A "revise" verdict is recorded as a check step the model sees on its next turn.
   */
  private async selfCheckRejects(ctx: RunContext, output: unknown): Promise<boolean> {
    const o = ctx.agent.options ?? {};
    if (!o.self_check) return false;
    const done = ctx.steps.filter((s) => s.kind === 'check' && (s.args?.phase ?? 'final') === 'final').length;
    if (done >= Number(o.max_checks ?? 1)) return false;
    const text = await this.complete(ctx, 'review', JSON.stringify(output));
    if (text === null) return false;
    const v = parseReview(text);
    await this.db.query('SELECT agentsql.exec_note($1, $2, $3, $4, $5)',
      [ctx.run.run_id, this.id, 'check', v.reason, JSON.stringify({ phase: 'final', verdict: v.verdict, reason: v.reason, output, reviewer: ctx.agent.options?.reviewer_model ?? null })]);
    this.emit('self_check', ctx.run.run_id, { verdict: v.verdict, reason: v.reason });
    return v.verdict === 'revise';
  }

  /**
   * Context compaction: when the model's view would exceed the token budget, summarize everything
   * except the most recent turns. The summary replaces those steps in the prompt; the full history
   * stays in the steps table.
   */
  private async compactIfNeeded(ctx: RunContext): Promise<boolean> {
    const o = ctx.agent.options ?? {};
    const window = ctx.model?.options?.context_window;
    const budget = Number(o.compact_at_tokens ?? this.opts.compactAtTokens ?? (window ? window * 0.6 : 60000));
    if (estimateContextTokens(ctx) <= budget) return false;
    const keep = Number(o.history_window ?? 4);
    const seqs = [...new Set(ctx.steps.filter((s) => s.kind !== 'compaction' && s.kind !== 'plan').map((s) => s.seq))].sort((a, b) => a - b);
    const recent = seqs.slice(-keep);
    const cutoff = recent.length ? recent[0] - 1 : 0;
    const from = ctx.run.summary_upto_seq ?? 0;
    if (cutoff <= from) return false;
    const older = ctx.steps.filter((s) => s.seq > from && s.seq <= cutoff && !['compaction', 'plan'].includes(s.kind));
    if (!older.length) return false;
    // results up to 3,000 characters each: a fetched page's figures sat past the first 800, and a summary
    // without them sent the model to fetch the same pages again
    const text = (ctx.run.summary ? `Earlier summary:\n${ctx.run.summary}\n\n` : '') + renderSteps(older, 3000);
    const summary = (await this.complete(ctx, 'summarize', text)) ?? text.slice(-4000);
    await this.db.query('SELECT agentsql.exec_compact($1, $2, $3, $4)', [ctx.run.run_id, this.id, summary, cutoff]);
    this.emit('compacted', ctx.run.run_id, { upto_seq: cutoff, steps: older.length });
    return true;
  }

  /**
   * Conversation summary: once more than `thread_window` messages (default 30) of a thread aren't covered
   * by its summary, fold all but the newest half into it. The model sees the summary and the messages
   * after it, so nothing falls out of a long conversation unsummarized; the messages themselves stay.
   */
  private async summarizeThreadIfNeeded(ctx: RunContext): Promise<boolean> {
    if (!ctx.thread || ctx.run.parent_run_id) return false;
    const win = Math.max(2, Number(ctx.agent.options?.thread_window ?? 30));
    const backlog = (await this.db.query('SELECT agentsql.thread_backlog($1, $2, $3) AS b', [ctx.run.run_id, win, Math.floor(win / 2)])).rows[0]?.b;
    if (!backlog?.messages?.length) return false;
    const text = (backlog.summary ? `Earlier summary:\n${backlog.summary}\n\n` : '') + 'Messages to fold in:\n'
      + backlog.messages.map((m: any) => `${m.role === 'user' ? 'User' : 'You'}: ${m.content}`).join('\n');
    const summary = await this.complete(ctx, 'summarize_thread', text);
    if (!summary) return false;   // no model to summarize with: the window still holds the newest messages
    await this.db.query('SELECT agentsql.exec_thread_summary($1, $2, $3, $4)', [ctx.run.run_id, this.id, summary, backlog.upto_seq]);
    this.emit('thread_summarized', ctx.run.run_id, { upto_seq: backlog.upto_seq, messages: backlog.messages.length });
    return true;
  }

  // ---------------------------------------------------------------- executing steps

  /**
   * Execute allowed or in-flight steps concurrently. Subagent steps spawn their child runs without
   * parking the parent; once everything is started the parent waits for all children at once.
   */
  private async executeSteps(ctx: RunContext, steps: StepRow[]): Promise<'done' | 'yield'> {
    // wait for every step to settle before acting on a failure, so no step is still writing when the run ends
    const settled = await Promise.allSettled(steps.map((s) => this.executeStep(ctx, s, s.status === 'running')));
    const failed = settled.find((x): x is PromiseRejectedResult => x.status === 'rejected');
    if (failed) throw failed.reason;
    const results = settled.map((x) => (x as PromiseFulfilledResult<'done' | 'yield' | 'ask' | 'approval'>).value);
    if (results.includes('yield')) {   // children first; an open question is asked again when the run resumes
      await this.db.query('SELECT agentsql.exec_yield_children($1, $2)', [ctx.run.run_id, this.id]);
      return 'yield';
    }
    if (results.includes('approval')) {   // map_agent items waiting on a person
      const st = (await this.db.query('SELECT agentsql.exec_yield_wait($1, $2) AS s', [ctx.run.run_id, this.id])).rows[0].s;
      this.emit('waiting_approval', ctx.run.run_id, { status: st });
      return 'yield';
    }
    if (results.includes('ask')) {
      const st = (await this.db.query('SELECT agentsql.exec_yield_user($1, $2) AS s', [ctx.run.run_id, this.id])).rows[0].s;
      this.emit('waiting_user', ctx.run.run_id, { status: st });
      return 'yield';
    }
    return 'done';
  }

  /** Execute one step. Returns 'yield' when it started subagent runs the parent must wait for, 'ask' when it asked the user,
   *  'approval' when items of a map_agent call wait on a person. */
  private async executeStep(ctx: RunContext, s: StepRow, recovering = false): Promise<'done' | 'yield' | 'ask' | 'approval'> {
    const run = ctx.run;
    const tool = ctx.tools.find((t) => t.name === s.tool_name);
    if (!tool) {
      await this.db.query('SELECT agentsql.exec_fail_step($1, $2, $3)', [s.step_id, this.id, JSON.stringify({ class: 'config', message: `tool ${s.tool_name} not found` })]);
      return 'done';
    }
    if (tool.kind !== 'builtin') {
      // still allowed, and still the version the gate checked? (a revoke, or a new version, since)
      const why = (await this.db.query('SELECT agentsql.exec_recheck_step($1, $2) AS e', [s.step_id, this.id])).rows[0]?.e;
      const stale = s.tool_version != null && tool.version !== s.tool_version;
      if (why || stale) {
        await this.db.query('SELECT agentsql.exec_fail_step($1, $2, $3)', [s.step_id, this.id,
          JSON.stringify({ class: 'denied', message: why ?? `tool ${tool.name} changed since this call was checked`, retryable: false })]);
        return 'done';
      }
    }
    if (recovering && tool.kind === 'agent') {
      // a subagent step left running: children already exist if a wait was recorded
      const w = await this.db.query(`SELECT 1 FROM agentsql.waits WHERE step_id = $1 AND kind = 'child_runs'`, [s.step_id]);
      if (w.rows.length) return 'yield';
    }
    if (recovering && !['agent', 'builtin', 'code'].includes(tool.kind) && tool.side_effect === 'write' && tool.idempotency === 'none' && run.sandbox_mode === 'live') {
      await this.db.query('SELECT agentsql.exec_fail_step($1, $2, $3)', [s.step_id, this.id,
        JSON.stringify({ class: 'uncertain_outcome', code: 'AS501', message: `${tool.name} may or may not have run before a crash; it is not idempotent, so it was not retried` })]);
      this.emit('uncertain_outcome', run.run_id, { tool: tool.name });
      return 'done';
    }

    if (tool.name === 'map_agent') return this.mapAgent(ctx, s);

    if (tool.name === 'ask_user') {
      if (!recovering) await this.db.query('SELECT agentsql.exec_start_step($1, $2)', [s.step_id, this.id]);
      await this.db.query('SELECT agentsql.exec_ask_user($1, $2)', [s.step_id, this.id]);
      this.emit('question', run.run_id, { question: s.args?.question, options: s.args?.options });
      return 'ask';
    }

    const started = (await this.db.query('SELECT agentsql.exec_start_step($1, $2) AS r', [s.step_id, this.id])).rows[0].r;
    const key: string = started.idempotency_key;
    const t0 = Date.now();

    // built-in skill tools read from the database and are safe in every sandbox mode
    if (tool.kind === 'builtin') {
      const res = tool.name === 'update_plan' ? await this.updatePlan(ctx, s.args ?? {}, s)
        : tool.name === 'search_tools' ? await this.searchTools(ctx, s.args ?? {})
        : tool.name === 'search_feed' ? await this.searchFeed(ctx, s.args ?? {})
        : tool.name === 'build_tool' ? await this.buildTool(ctx, s.args ?? {})
        : tool.name === 'write_skill' || tool.name === 'create_agent' ? await this.make(ctx, tool.name, s.args ?? {})
        : tool.name === 'define_app' ? await this.defineGeneratedApp(ctx, s.args ?? {})
        : tool.name === 'read_app' ? await this.readApp(ctx, s.args ?? {})
        : tool.name === 'prove' || tool.name === 'propose_rule' ? await this.reason(ctx, s)
        : ['define_entity', 'define_action', 'define_surface', 'define_automation', 'define_connector'].includes(tool.name) ? await this.defineApp(tool.name as any, ctx, s.args ?? {})
        : await this.builtin(tool.name, s.args ?? {}, run.tenant_id);
      // a skill with a plan template (metadata.plan) gives a run that has no plan yet its steps: a weak model
      // follows a tried plan better than it makes one
      if (tool.name === 'load_skill' && res.ok && !currentPlan(ctx.steps) && ctx.tools.some((x) => x.name === 'update_plan')) {
        const tpl = (res.result as any)?.plan;
        const items = parseTemplate(tpl);
        if (items.length) {
          await this.note(ctx, 'plan', renderTodo(items), { source: 'skill', skill: (s.args as any)?.name, items, note: 'from the skill\'s plan' });
          (res.result as any).plan_installed = 'This skill\'s plan is now your to-do list. Follow it, using the file names it gives; mark steps done with update_plan in the same turn as the calls that finish them, not in a turn of their own.';
        }
      }
      await this.record(s, res, Date.now() - t0);
      this.emit(tool.name, run.run_id, { skill: s.args?.name, path: s.args?.path, ok: res.ok });
      return 'done';
    }

    // sandbox handling: a result made up here (a mock, a recording, a shadow write) is marked synthetic,
    // so policies don't take it for a real call's
    let res: ToolResult | undefined;
    if (run.sandbox_mode === 'stub') {
      res = await resolveStub(this.db, run, tool.name, s.args);
      // Read-only SQL tools and isolated code tools run locally when nothing is stubbed; anything
      // external or with side effects must come from a recording or a mock.
      const liveOk = tool.kind === 'agent' || tool.kind === 'code' || ((tool.kind === 'sql' || tool.kind === 'entity') && tool.side_effect === 'read');
      if (!res && !liveOk) res = { ok: false, error: { class: 'stub_miss', message: `AS700: no recording or mock for ${tool.name} ${JSON.stringify(s.args)}` } };
    } else if (run.sandbox_mode === 'shadow' && tool.side_effect === 'write') {
      res = { ok: true, result: tool.sandbox?.shadow_result ?? { shadow: true, intended: { tool: tool.name, args: s.args } } };
      this.emit('shadow_write', run.run_id, { tool: tool.name, args: s.args });
    }

    const madeUp = !!res;
    if (!res && tool.kind === 'agent') {
      try {
        await this.db.query('SELECT agentsql.exec_spawn_children($1, $2, $3, $4, false)',
          [s.step_id, this.id, JSON.stringify([{ agent: tool.target.agent, input: s.args }]), 'all']);
      } catch (e: any) {
        // the agent can't be started (deleted, or not allowed): that call fails, not the whole run
        if (!/^AS[1-4]\d\d:/.test(String(e?.message ?? ''))) throw e;
        await this.record(s, { ok: false, error: { class: 'subagent_failed', message: errorMessage(e), retryable: false } }, Date.now() - t0);
        return 'done';
      }
      this.emit('subagent', run.run_id, { agent: tool.target.agent });
      return 'yield';
    }

    if (!res) res = await this.callWithRetry(tool, s, run, key);
    if (res.ok) res = { ...res, result: limitResult(limitItems(selectFields(res.result, tool.target?.select), tool.target?.limit, s.args ?? {}), tool.max_result_bytes) };
    await this.record(s, res, Date.now() - t0, madeUp);
    this.emit('tool', run.run_id, { tool: tool.name, ok: res.ok, error: res.ok ? undefined : res.error });
    return 'done';
  }

  /**
   * map_agent: one step per item, each through the gate (R__22). The database starts allowed items a few at a time
   * and the next as each finishes; this run sleeps meanwhile and, once every item is done, answers with all of them.
   */
  private async mapAgent(ctx: RunContext, s: StepRow): Promise<'done' | 'yield' | 'approval'> {
    const t0 = Date.now();
    if (s.status === 'allowed') await this.db.query('SELECT agentsql.exec_start_step($1, $2)', [s.step_id, this.id]);
    const fail = async (message: string) => { await this.record(s, { ok: false, error: { class: 'invalid_args', message } }, Date.now() - t0); return 'done' as const; };
    const has = (await this.db.query(`SELECT count(*)::int AS n FROM agentsql.steps WHERE map_step_id = $1 AND kind = 'subagent'`, [s.step_id])).rows[0].n;
    if (!has) {
      let inputs: unknown = s.args?.inputs;
      const from = s.args?.inputs_from;
      if (from) {
        let src = (await this.db.query('SELECT agentsql.exec_map_source($1, $2) AS s', [s.step_id, this.id])).rows[0].s as StepRow;
        if (src.status === 'awaiting_approval') return 'approval';
        if (src.status === 'blocked') return fail(`inputs_from: ${(src.policy_result ?? []).map((p: any) => p.message).filter(Boolean).join('; ') || `${src.tool_name} was blocked`}`);
        if (src.status === 'allowed' || src.status === 'running') {
          await this.executeStep(ctx, src, src.status === 'running');
          src = (await this.db.query('SELECT * FROM agentsql.steps WHERE step_id = $1', [src.step_id])).rows[0];
        }
        if (src.status !== 'committed') return fail(`inputs_from: ${src.tool_name} failed: ${src.error?.message ?? src.status}`);
        const rows = listOf(src.result);
        if (!rows) return fail(`inputs_from: ${src.tool_name} didn't return a list of rows`);
        const fields: Record<string, string> | undefined = from.fields;
        inputs = rows.map((row: any) => (fields ? Object.fromEntries(Object.entries(fields).map(([arg, col]) => [arg, row?.[col]])) : row));
      }
      try {
        await this.db.query('SELECT agentsql.exec_map_prepare($1, $2, $3)', [s.step_id, this.id, JSON.stringify(inputs ?? [])]);
      } catch (e: any) {
        if (!/^AS1\d\d:/.test(String(e?.message ?? ''))) throw e;
        return fail(String(e.message).replace(/^AS1\d\d:\s*/, ''));
      }
    }
    const st = (await this.db.query('SELECT agentsql.exec_map_step($1, $2) AS r', [s.step_id, this.id])).rows[0].r;
    this.emit('map_progress', ctx.run.run_id, { step_id: s.step_id, ...st, result: undefined });
    if (st.state === 'running') return 'yield';
    if (st.state === 'approval') return 'approval';
    await this.record(s, { ok: true, result: fitMapResult(st.result) }, Date.now() - t0);
    return 'done';
  }

  private async record(s: StepRow, res: ToolResult, latency: number, synthetic = false) {
    if (res.ok) {
      await this.db.query('SELECT agentsql.exec_complete_step($1, $2, $3, 0, $4, $5)', [s.step_id, this.id, JSON.stringify(res.result ?? null), latency, synthetic]);
      if (res.ui) await this.db.query('SELECT agentsql.exec_step_ui($1, $2, $3)', [s.step_id, this.id, JSON.stringify(res.ui)]);
    } else await this.db.query('SELECT agentsql.exec_fail_step($1, $2, $3)', [s.step_id, this.id, JSON.stringify({ ...res.error, ...(res.result ? { result: res.result } : {}) })]);
  }

  /** update_plan: record the new to-do list as a plan step; it replaces the pinned list from the next turn. */
  private async updatePlan(ctx: RunContext, args: Record<string, any>, step?: StepRow): Promise<ToolResult> {
    const items: TodoItem[] = (Array.isArray(args.items) ? args.items : [])
      .filter((i: any) => i && typeof i.task === 'string')
      .map((i: any) => ({ task: i.task, status: ['pending', 'in_progress', 'done', 'dropped'].includes(i.status) ? i.status : 'pending',
        ...(typeof i.output === 'string' && i.output.trim() ? { output: i.output.trim() } : {}),
        ...(Array.isArray(i.inputs) && i.inputs.length ? { inputs: i.inputs.map(String) } : {}),
        ...(typeof i.check === 'string' && i.check.trim() ? { check: i.check.trim() } : {}) }));
    if (!items.length) return { ok: false, error: { class: 'invalid_args', message: 'items must be a non-empty list of {task, status}' } };
    const prev = currentPlan(ctx.steps)?.args?.items ?? [];
    // "done" is checked, not taken on the model's word: a step whose output file doesn't exist stays in progress
    // (agent option plan_output_check: SQL answering whether :path exists, with the run's parameters)
    const notDone: { task: string; output: string }[] = [];
    const sql = ctx.agent.options?.plan_output_check;
    if (typeof sql === 'string' && sql.trim()) {
      for (const it of items) {
        if (it.status !== 'done' || !it.output || it.output === 'answer') continue;
        if (prev.some((p: TodoItem) => p.task === it.task && p.status === 'done')) continue;
        const r = await new SqlToolAdapter().execute({ name: 'plan_output_check', kind: 'sql', body: sql, side_effect: 'read', params_schema: { properties: { path: {} } } } as any,
          { path: it.output }, { db: this.db, run: ctx.run, step: step ?? (ctx.steps.at(-1) as StepRow), idempotencyKey: '', embed: this.embedCtx() });
        const row = r.ok && Array.isArray(r.result) ? r.result[0] : undefined;
        if (!row || !Object.values(row)[0]) { it.status = 'in_progress'; notDone.push({ task: it.task, output: it.output }); }
      }
    }
    await this.note(ctx, 'plan', renderTodo(items), { source: 'agent', items, note: args.note ?? null });
    const open = items.filter((i) => i.status === 'pending' || i.status === 'in_progress').length;
    return { ok: true, result: { updated: true, open, done: items.filter((i) => i.status === 'done').length,
      changed_items: items.length !== prev.length || items.some((i, k) => i.task !== prev[k]?.task),
      ...(notDone.length ? { not_done: notDone.map((n) => `${n.task}: ${n.output} isn't in the workspace yet, so the step is still in progress. Produce it, then mark the step done.`) } : {}) } };
  }

  /** prove and propose_rule: the database answers; what is wrong with the question goes back to the agent. */
  private async reason(ctx: RunContext, s: StepRow): Promise<ToolResult> {
    const args = JSON.stringify(s.args ?? {});
    try {
      const r = s.tool_name === 'prove'
        ? await this.db.query('SELECT agentsql.exec_prove($1, $2, $3, $4) AS r', [ctx.run.run_id, this.id, s.step_id, args])
        : await this.db.query('SELECT agentsql.exec_propose_rule($1, $2, $3) AS r', [ctx.run.run_id, this.id, args]);
      return { ok: true, result: r.rows[0].r };
    } catch (e) {
      const message = String((e as Error).message ?? e);
      if (!/^(MEM\d+|AS450):/.test(message)) throw e;
      return { ok: false, error: { class: 'validation', message: message.replace(/^\w+: /, ''), retryable: false } };
    }
  }

  private async builtin(name: string, args: Record<string, any>, tenant: string): Promise<ToolResult> {
    if (name === 'load_skill') {
      const r = await this.db.query('SELECT agentsql.get_skill($1, NULL, $2) AS s', [args.name, tenant]);
      const sk = r.rows[0]?.s;
      if (!sk) return { ok: false, error: { class: 'not_found', message: `skill ${args.name} not found or not active` } };
      return { ok: true, result: { name: sk.name, version: sk.version, instructions: sk.instructions, files: sk.files, unlocks_tools: sk.unlocks_tools,
        ...(Array.isArray(sk.frontmatter?.metadata?.plan) ? { plan: sk.frontmatter.metadata.plan } : {}) } };
    }
    if (name === 'read_skill_file') {
      if (/^(\.\/)?skill\.md$/i.test(String(args.path ?? ''))) {
        const sk = (await this.db.query('SELECT agentsql.get_skill($1, NULL, $2) AS s', [args.name, tenant])).rows[0]?.s;
        if (sk) return { ok: true, result: { name: args.name, path: 'SKILL.md', content: sk.instructions ?? '' } };
      }
      const r = await this.db.query('SELECT agentsql.skill_file($1, $2, $3) AS f', [args.name, args.path, tenant]);
      const f = r.rows[0]?.f;
      if (f === null || f === undefined) {
        // say what is there: models guess names like instructions.md (a skill's instructions come from load_skill)
        const sk = (await this.db.query('SELECT agentsql.get_skill($1, NULL, $2) AS s', [args.name, tenant])).rows[0]?.s;
        const fs = sk?.files ? (Array.isArray(sk.files) ? sk.files.map((x: any) => x?.path ?? String(x)) : Object.keys(sk.files)) : [];
        return { ok: false, error: { class: 'not_found', message: !sk ? `skill ${args.name} not found or not active`
          : `file ${args.path} not found in skill ${args.name} (its files: ${fs.length ? fs.join(', ') : 'none'}; its instructions come from load_skill)` } };
      }
      return { ok: true, result: { name: args.name, path: args.path, content: f } };
    }
    return { ok: false, error: { class: 'config', message: `unknown built-in ${name}` } };
  }

  private async callWithRetry(tool: ToolDef, s: StepRow, run: RunRow, key: string): Promise<ToolResult> {
    const adapter = this.adapters[tool.kind];
    if (!adapter) return { ok: false, error: { class: 'config', message: `no adapter for tool kind ${tool.kind}` } };
    const max = tool.retry?.max_attempts ?? 3;
    const base = tool.retry?.base_ms ?? 200;
    // a rate limit that lifts later than this is reported to the model instead of waited out
    const maxWait = tool.retry?.max_wait_ms ?? 30000;
    let last: ToolResult = { ok: false, error: { class: 'unknown', message: 'not executed' } };
    for (let attempt = 1; attempt <= max; attempt++) {
      try {
        last = await adapter.execute(tool, s.args ?? {}, { db: this.db, run, step: s, idempotencyKey: key, embed: this.embedCtx() });
      } catch (e) {
        if (e instanceof ExecutorCrash) throw e;
        // an adapter that throws (a crashed sandbox host, an SDK bug) fails the step, not the run
        last = { ok: false, error: { class: 'adapter_error', message: errorMessage(e), retryable: true } };
      }
      if (last.ok || !last.error?.retryable || attempt === max) break;
      if (tool.side_effect === 'write' && tool.idempotency === 'none') break;   // never blindly retry unsafe writes
      const after = Number(last.error.retry_after_ms);
      const wait = Math.max(base * 2 ** (attempt - 1), Number.isFinite(after) ? after : 0);
      if (wait > maxWait) break;
      await sleep(wait);
    }
    return last;
  }
}

/** The rows in a tool's result: the result itself if it is a list, or its first list-valued field ({rows: […]}, {items: […]}). */
export function listOf(v: unknown): unknown[] | undefined {
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') for (const x of Object.values(v)) if (Array.isArray(x)) return x;
  return undefined;
}

/** A map_agent result small enough for the model: each item's output is cut to an equal share of the space. Every
 *  item's full answer stays in its sub-agent run. */
export function fitMapResult(result: unknown, maxBytes = 32768): unknown {
  const r = result as { results?: unknown } | null;
  if (Buffer.byteLength(JSON.stringify(r)) <= maxBytes || !Array.isArray(r?.results) || !r.results.length) return r;
  const share = Math.max(400, Math.floor((maxBytes - 1000) / r.results.length) - 200);
  return { ...r, shortened: true, note: 'Outputs were shortened to fit; each item\'s full answer is in its sub-agent run.',
    results: r.results.map((x) => (x && typeof x === 'object' && 'output' in x ? { ...x, output: limitResult(x.output, share) } : x)) };
}

/** The same call (tool and arguments) more than once in one turn is made once: some models repeat a call in
 *  parallel, and each copy would only repeat the work (or, before, show as a blocked step). */
export function distinctCalls<T extends { name: string; args?: unknown }>(calls: T[]): T[] {
  const seen = new Set<string>();
  return calls.filter((c) => { const k = c.name + '\u0000' + JSON.stringify(c.args ?? {}); if (seen.has(k)) return false; seen.add(k); return true; });
}

/** The model turns a run has taken: its tool calls (parallel ones are one turn), its answer, and turns where it
 *  only wrote text. Not the notes the system adds, or messages the person sends mid-run. */
export function turnsUsed(steps: StepRow[]): number {
  const seqs = new Set<number>();
  for (const s of steps) {
    if (s.kind === 'tool' || s.kind === 'subagent' || s.kind === 'output' || (s.kind === 'note' && !(s.args as any)?.source)) seqs.add(s.seq);
  }
  return seqs.size;
}

const PLACEHOLDER = /^\s*(string|str|number|integer|int|float|boolean|bool|object|array|any|null)\s*(\((optional|required)\))?\s*$|^<[^<>]{1,40}>$|^\{\{[^{}]{1,40}\}\}$/i;
/** Arguments that only name their parameters' types or template slots, not values (at least one text argument). */
export function isSchemaEcho(args: unknown): boolean {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const texts = Object.values(args as Record<string, unknown>).filter((v) => typeof v === 'string') as string[];
  return texts.length > 0 && texts.every((v) => PLACEHOLDER.test(v));
}
const SCHEMA_ECHO_NOTE = 'Your last turn called tools with their parameter types ("string") instead of real values, so nothing ran. '
  + 'If you have what you need, give your answer with final_answer now. Otherwise make the one next call you need, with real values.';

/** A skill's plan template (metadata.plan in its frontmatter): a list of steps, each a string or
 *  {task, output, inputs, check}. */
export function parseTemplate(tpl: unknown): TodoItem[] {
  if (!Array.isArray(tpl)) return [];
  return tpl.map((x: any): TodoItem | null => typeof x === 'string' ? { task: x, status: 'pending' as const }
    : x && typeof x.task === 'string' ? { task: x.task, status: 'pending' as const, ...(x.output ? { output: String(x.output) } : {}),
        ...(Array.isArray(x.inputs) ? { inputs: x.inputs.map(String) } : {}), ...(x.check ? { check: String(x.check) } : {}) } : null)
    .filter((x): x is TodoItem => !!x);
}

/** An optional argument filled with "null", "None", "undefined" or nothing means "not given" (models fill every
 *  parameter they see); refusing the call over it only cost a turn. Required ones are left for the gate. */
export function dropEmptyOptional<T>(args: T, tool?: { params_schema?: { properties?: object; required?: string[] } }): T {
  if (!args || typeof args !== 'object' || Array.isArray(args) || !tool?.params_schema?.properties) return args;
  const required = tool.params_schema.required ?? [];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (!required.includes(k) && (v === null || (typeof v === 'string' && /^\s*(null|none|undefined|nil)?\s*$/i.test(v)))) continue;
    out[k] = v;
  }
  return out as T;
}
