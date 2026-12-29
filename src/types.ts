export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

export interface ToolDef {
  name: string;
  version: number;
  kind: 'sql' | 'mcp' | 'http' | 'agent' | 'code' | 'function' | 'entity' | 'builtin';
  description: string;
  params_schema: any;
  body?: string | null;
  target?: any;
  side_effect: 'read' | 'write';
  idempotency: 'none' | 'key' | 'natural';
  timeout_ms: number;
  retry: { max_attempts?: number; base_ms?: number; max_wait_ms?: number };
  sandbox: any;
  /** Results larger than this (JSON bytes) are cut before they are stored and shown to the model; 0 = no limit. */
  max_result_bytes?: number;
  /** Another agent's built tool, from the feed: sent to the model once the run finds it with search_feed. */
  from_feed?: boolean;
  /** AgentSQL Apps: the entity this tool works on (sql and entity tools), run as agentsql_app for the caller. */
  entity?: string | null;
  /** A sql tool bound to an entity: a condition that must hold after it runs, in the same transaction. */
  ensures?: string | null;
  /** The entity's table and columns, from the run context. */
  entity_def?: { name: string; version: number; schema: string; table: string; columns: any[]; writable: boolean } | null;
  /** An MCP tool's interface (MCP Apps): its server's ui:// resource, and who may call it. */
  ui?: { resourceUri: string; visibility?: ('model' | 'app')[] } | null;
}

export interface StepRow {
  step_id: string;
  run_id: string;
  seq: number;
  group_seq: number;
  kind: 'tool' | 'subagent' | 'output' | 'note' | 'plan' | 'check' | 'compaction' | 'message';
  thought: string | null;
  /** The tool version the gate checked (tool and subagent steps). */
  tool_version?: number | null;
  tool_name: string | null;
  args: any;
  result: any;
  error: any;
  status: string;
  policy_result: any[];
  idempotency_key: string | null;
  attempt: number;
  /** For one item of a map_agent call: that call's step. */
  map_step_id?: string | null;
}

export interface RunRow {
  run_id: string;
  tenant_id: string;
  root_run_id: string;
  parent_run_id: string | null;
  depth: number;
  agent_name: string;
  agent_version: number;
  model_name: string;
  input: any;
  output: any;
  status: string;
  status_reason: string | null;
  sandbox_mode: 'live' | 'shadow' | 'stub';
  memory_mode: string;
  mocks: any;
  replay_of: string | null;
  plan_id: string | null;
  plan_source: string | null;
  step_count: number;
  model_calls: number;
  cost_usd: number | string;
  budget_usd: number | string | null;
  summary: string | null;
  summary_upto_seq: number;
  /** Conversation thread this run belongs to (children inherit it). */
  thread_id?: string | null;
  invoker: string;
  /** Whose rights the run acts with: its invoker, or its agent's owner for RUN AS OWNER agents. */
  acting_as?: string | null;
  tags: any;
}

export interface AgentRow {
  name: string;
  version: number;
  model: string;
  instructions: string;
  tools: string[];
  skills: string[];
  output_schema: any;
  memory_scope: string | null;
  memory_mode: string;
  max_steps: number;
  max_depth?: number;
  budget_usd: number | string | null;
  options: any;
}

/** An argument in a remembered plan: a value seen, or where it came from (the request, or a field of an earlier result). */
export type PlanArg = { value: unknown } | { from: 'input' } | { tool?: string; path?: string; from?: string };

/** One call in a remembered plan (version 2): a tool, or the answer and the fields it gave. */
export interface PlanNode {
  id: string;
  kind: string;
  tool?: string;
  group: number;
  args?: Record<string, PlanArg>;
  fields?: Record<string, unknown>;
}

/** A remembered plan: version 2 lists its calls as nodes, in groups that ran together; older ones list steps. */
export interface Plan { version?: number; nodes?: PlanNode[]; steps?: { tool: string; args?: string[]; kind?: string }[] }

/** A goal's merged plans: each node holds the calls made there, and edges carry the condition runs saw at a branch. */
export interface PlanGraph {
  nodes?: { id: string; calls?: PlanNode[] }[];
  edges?: { from?: string | null; to: string; when?: string; seen?: number }[];
}

export interface PlanHint {
  plan_id: string;
  source: 'identical' | 'closest' | 'structural';
  plan: Plan;
  gherkin: string;
  score: number;
  /** The goal's merged graph (all remembered paths with branch conditions), for identical matches with more than one path. */
  graph?: PlanGraph;
}

export interface RunContext {
  /** Whether the run's tenant enforces grants (set by the executor). */
  enforced?: boolean;
  /** Whether the run's answer is checked before it is accepted (then it isn't streamed); cached per run. */
  outputChecked?: boolean;
  run: RunRow;
  agent: AgentRow;
  tools: ToolDef[];
  steps: StepRow[];
  plan: (PlanHint & { source: string }) | null;
  /** Skills the run may load: attached ones, its agent's written ones, and ones found in the feed (from_feed). */
  skills: { name: string; description: string; loaded: boolean; from_feed?: boolean }[];
  model: { name: string; provider: string; options: any; secret_ref: string | null } | null;
  /** For runs on a conversation thread: the messages before this run (oldest first). */
  thread?: { thread_id: string; history: { role: 'user' | 'agent'; content: string }[];
            /** A summary of the conversation before `history`, when it has grown long. */ summary?: string | null } | null;
  /** The run's last allowed turn: the model must answer now (providers force final_answer). */
  finalOnly?: boolean;
  /** Model turns left before the run's max_steps (set by the executor each turn). */
  turnsLeft?: number;
  /** Model turns since the plan last changed: how long the current step has taken (set by the executor). */
  stepTurns?: number;
  /**
   * Tool search (agent option tool_search): the tools whose descriptions the model is sent this turn,
   * and how many more it can find with search_tools. Without it every tool in `tools` is sent.
   */
  toolSearch?: { offered: ToolDef[]; hidden: number; hiddenSkills: number };
  /** What the agent can ask prove about: the predicates its memory scope declares. */
  vocabulary?: { name: string; form: string; description?: string }[] | null;
  /** Whether the tenant's feed of agent-made tools has anything in it (the run is offered search_feed). */
  feed?: boolean;
}

/**
 * Text the model produces while it writes, for live display: 'reply' is the user-facing answer
 * (the reply/answer/message field of final_answer) as it is generated; 'text' is any other prose.
 */
export interface Delta { kind: 'reply' | 'text' | 'reset'; text: string }
export type DeltaHandler = (d: Delta) => void;

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface ModelTurn {
  thought?: string;
  toolCalls?: ToolCall[];
  final?: Record<string, unknown>;
  usage: { tokens_in: number; tokens_out: number; usd: number };
  /** The response was cut off by the output limit even after retrying with more room; nothing in it is acted on. */
  truncated?: boolean;
}

/** Side calls the executor makes besides acting: planning, self-review and summarizing history. */
export type CompletionPurpose = 'plan' | 'review' | 'progress' | 'summarize' | 'summarize_thread' | 'extract' | 'reuse' | 'same_entity' | 'extract_graph' | 'suggest_rule';
export interface Completion { text: string; usage: { tokens_in: number; tokens_out: number; usd: number } }

export interface ModelProvider {
  /** With onDelta, providers that can stream report text as it is generated; the result is the same. */
  call(ctx: RunContext, onDelta?: DeltaHandler): Promise<ModelTurn>;
  complete?(ctx: RunContext, purpose: CompletionPurpose, input: string): Promise<Completion>;
}
