import { migrate, openDb, type Db, type PoolOptions, type SessionSettings } from './db.js';
import type { FactField, PredicateDef } from './reasoning.js';

export interface ParamDef { name: string; type?: 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array'; required?: boolean; description?: string; enum?: unknown[];
  /** for an array: the schema of its items (default: strings) */ items?: Record<string, unknown> }

const j = (v: unknown) => JSON.stringify(v ?? null);
const TERMINAL = ['succeeded', 'failed', 'cancelled', 'budget_exceeded', 'timed_out'];

/** The answer to one question about a memory scope: what was asked, whether it follows, and why or why not. */
export interface Proof { claim: string; verdict: 'proven' | 'supported' | 'contradicted' | 'unknown'; trust: string | null; proof: string | null; missing: string | null; proof_id: string | null }

/** Thin TypeScript client over the AgentSQL SQL functions. Everything here can also be done in plain SQL. */
export class AgentSQL {
  constructor(readonly db: Db) {}

  /** `pglite` (in memory), `pglite:./dir`, or a postgres:// URL. Applies the schema unless migrate is false. */
  static async open(spec?: string, settings: SessionSettings = {}, opts: { migrate?: boolean; pool?: PoolOptions } = {}) {
    const db = await openDb(spec, settings, opts.pool);
    if (opts.migrate !== false) await migrate(db);
    return new AgentSQL(db);
  }

  sql<T = any>(text: string, params?: unknown[]) { return this.db.query<T>(text, params); }
  close() { return this.db.close(); }

  // ---------------------------------------------------------------- catalog
  createModel(name: string, provider: string, options: Record<string, unknown> = {}, secretRef?: string) {
    return this.sql('SELECT agentsql.create_model($1, $2, $3, $4)', [name, provider, j(options), secretRef ?? null]);
  }
  async createTool(def: { name: string; kind: 'sql' | 'mcp' | 'http' | 'agent' | 'code' | 'function'; description: string; params?: ParamDef[]; body?: string; target?: unknown;
                          side_effect?: 'read' | 'write'; idempotency?: 'none' | 'key' | 'natural'; timeout_ms?: number;
                          retry?: { max_attempts?: number; base_ms?: number; max_wait_ms?: number };
                          sandbox?: { language?: 'javascript' | 'python'; timeout_ms?: number; memory_mb?: number; shadow_result?: unknown;
                                       /** Python packages to load (approved for the tenant, fetched beforehand) */ packages?: string[];
                                       /** Python: SQL that lists the task's files ({path, content} rows) and saves one (:path, :content) */
                                       files?: { read: string; write: string; /** a file over 1 MB, its bytes in the file store: :path, :blob_key, :bytes, :sha256, :encoding, :preview */ write_ref?: string };
                                       /** Python packages loaded only when the code imports them (if approved and fetched) */ optional_packages?: string[];
                                       /** an argument naming a script to run instead of code: skill:<skill>/<path>, or a workspace path */ script_param?: string;
                                       /** an argument listing the packages a task needs: installed once into the run's Python environment */ requirements_param?: string };
                          /** Flat form of sandbox.language. */
                          language?: 'javascript' | 'python';
                          /** Results above this many JSON bytes are cut before the model sees them (default 32768, 0 = none). */
                          max_result_bytes?: number;
                          /** Keep only these fields of the result (http, mcp and function tools), e.g. ['tag_name', 'author.login']. */
                          select?: string[];
                          /** For a function tool with a command target: working directory, extra environment (values may be env:VAR), or the whole environment. */
                          cwd?: string; env?: Record<string, string>; inherit_env?: boolean }) {
    const { name, kind, description, params, body, target, ...options } = def;
    const r = await this.sql('SELECT agentsql.create_tool($1, $2, $3, $4, $5, $6, $7) AS v',
      [name, kind, j(params ?? []), description, body ?? null, target === undefined ? null : j(target), j(options)]);
    return r.rows[0].v as number;
  }
  async createAgent(def: { name: string; model: string; instructions: string; tools: string[]; output_schema?: unknown; skills?: string[];
                           memory_scope?: string; memory_mode?: 'off' | 'read' | 'read_write'; max_steps?: number; max_depth?: number;
                           max_fanout?: number; budget_usd?: number; timeout?: string;
                           /** Stop calling a tool after this many identical failures in a row (default 3, 0 = off). */
                           max_repeated_failures?: number;
                           /** map_agent: most items in one call (default 100, at most 1000), and how long the first item starts alone so the others can reuse its prompt cache (default 3000 ms; 0 to start together). */
                           max_map_items?: number; map_stagger_ms?: number;
                           /** Check the claims an answer lists against what is proven, in a memory scope that declares predicates; 'strict': only proven ones go out. */ check_claims?: boolean | 'strict';
                           /** Let the agent suggest rules, for a person to approve. */ propose_rules?: boolean;
                           /** false: don't offer the prove tool. */ prove?: boolean;
                           plan_first?: boolean; self_check?: boolean; max_checks?: number; compact_at_tokens?: number; history_window?: number;
                           /** On a conversation: messages shown word for word (default 30); older ones are folded into a rolling summary. */
                           thread_window?: number;
                           todo?: boolean; ask_user?: boolean; plan_approval?: boolean | 'new_only'; plan_approver_role?: string; plan_approval_ttl?: string; max_plan_revisions?: number;
                           review_every?: number; review_on_error?: boolean; max_progress_reviews?: number; reviewer_model?: string;
                           /** Tool search: auto (on with more than tool_search_threshold tools or skills, default 15), always, off. */
                           tool_search?: 'auto' | 'always' | 'off'; tool_search_threshold?: number; tool_search_core?: string[];
                           /** The agent may write sandboxed code tools (build_tool), posted to the feed for every agent. Limits: max_built_tools (20), max_built_tool_bytes (20000). */
                           build_tools?: boolean; max_built_tools?: number; max_built_tool_bytes?: number;
                           /** The agent may define entities and actions on them (define_entity, define_action): AgentSQL Apps. Limit: max_defined (50 of each). */
                           build_apps?: boolean; max_defined?: number;
                           /** The agent may write skills (write_skill), posted to the feed. Limits: max_written_skills (20), max_written_skill_bytes (20000). */
                           write_skills?: boolean; max_written_skills?: number; max_written_skill_bytes?: number;
                           /** use the shared feed (search_feed, and what other agents made). Default: only if the agent builds tools, writes skills or creates agents */ feed?: boolean;
                           /** SQL answering whether a plan step's output (:path) exists, with the run's parameters: a step marked done without it stays in progress */ plan_output_check?: string;
                           /** the context graph: what's known that bears on the task, found before the first turn and shown in it (with context_budget facts, default 12, and context_hops, default 2) */ context_graph?: boolean; context_budget?: number; context_hops?: number;
                           /** false: no map_agent, even with agent tools (default: offered when the agent has agent tools) */ map_agent?: boolean;
                           /** SQL returning path and text rows, with the run's parameters and :input: the text of the files attached to the message, shown in the first message */ attachments_sql?: string;
                           /** The most characters of attached text the first message shows, in all (default 60,000) */ attachments_chars?: number;
                           /** SQL returning rows with a line column, with the run's parameters (:tenant_id, :invoker, the person who started it): what they told the agent about themselves, shown at the start of each of their runs */ about_user_sql?: string;
                           /** after a run succeeds, a cheap model (the scope's extractor_model, else the agent's) reads it for the context graph: the entities it mentions and the relations it states */ graph_extraction?: boolean;
                           /** The agent may create agents (create_agent), posted to the feed and called like tools. Limits: max_created_agents (10), max_created_agent_bytes (20000). */
                           create_agents?: boolean | 'always'; max_created_agents?: number; max_created_agent_bytes?: number;
                           checks?: ({ name: string; message?: string } & ({ sql: string } | { code: string; timeout_ms?: number }))[]; max_revisions?: number;
                           require_eval?: { eval: string; op?: '>=' | '>'; threshold: number } }) {
    const { name, model, instructions, tools, output_schema, ...options } = def;
    const r = await this.sql('SELECT agentsql.create_agent($1, $2, $3, $4::text[], $5, $6) AS v',
      [name, model, instructions, tools, output_schema === undefined ? null : j(output_schema), j(options)]);
    return r.rows[0].v as number;
  }
  activateAgentVersion(name: string, version: number) {
    return this.sql('SELECT agentsql.activate_agent_version($1, $2)', [name, version]);
  }
  async createPolicy(def: { name: string; target: { kind: 'agent' | 'tool' | 'all_agents' | 'skill'; name?: string }; phase: 'on_run_start' | 'before_tool' | 'before_output';
                            check: string; on_fail?: 'deny' | 'require_approval' | 'warn'; phase_tool?: string; message?: string;
                            approver_role?: string; approval_ttl?: string; priority?: number; inherit?: boolean; rule_scope?: string }) {
    const { name, target, phase, check, on_fail, ...options } = def;
    const r = await this.sql('SELECT agentsql.create_policy($1, $2, $3, $4, $5, $6) AS v', [name, j(target), phase, check, on_fail ?? 'deny', j(options)]);
    return r.rows[0].v as number;
  }
  createPolicyTest(policy: string, context: unknown, expected: 'pass' | 'fail') {
    return this.sql('SELECT agentsql.create_policy_test($1, $2, $3)', [policy, j(context), expected]);
  }
  async testPolicies(policy?: string) {
    return (await this.sql('SELECT agentsql.test_policies($1) AS r', [policy ?? null])).rows[0].r;
  }
  createBudget(name: string, scopeKind: 'agent' | 'tenant', scopeValue: string | null, limitUsd: number, period: 'day' | 'week' | 'month', onExceed: 'deny' | 'warn' = 'deny') {
    return this.sql('SELECT agentsql.create_budget($1, $2, $3, $4, $5, $6)', [name, scopeKind, scopeValue, limitUsd, period, onExceed]);
  }
  createMock(tool: string, argsMatch: unknown, result: unknown, error?: unknown) {
    return this.sql('SELECT agentsql.create_mock($1, $2, $3, $4)', [tool, j(argsMatch), j(result), error === undefined ? null : j(error)]);
  }
  // ---------------------------------------------------------------- skills
  async createSkill(def: { name: string; description: string; body: string; files?: Record<string, string>; tools?: string[];
                           frontmatter?: Record<string, unknown>; status?: 'active' | 'draft'; source?: 'authored' | 'imported' | 'learned' }) {
    const { name, description, body, ...options } = def;
    const r = await this.sql('SELECT agentsql.create_skill($1, $2, $3, $4) AS v', [name, description, body, j(options)]);
    return r.rows[0].v as number;
  }
  attachSkill(agent: string, skill: string) { return this.sql('SELECT agentsql.attach_skill($1, $2)', [agent, skill]); }
  detachSkill(agent: string, skill: string) { return this.sql('SELECT agentsql.detach_skill($1, $2)', [agent, skill]); }
  publishSkill(name: string, version: number) { return this.sql('SELECT agentsql.publish_skill($1, $2)', [name, version]); }
  retireSkill(name: string) { return this.sql('SELECT agentsql.retire_skill($1)', [name]); }
  async getSkill(name: string, version?: number) {
    return (await this.sql('SELECT agentsql.get_skill($1, $2) AS s', [name, version ?? null])).rows[0]?.s ?? null;
  }
  async draftSkillFromPlan(planId: string, skillName: string) {
    return (await this.sql('SELECT memory.draft_skill_from_plan($1, $2) AS v', [planId, skillName])).rows[0].v as number;
  }

  createMemoryScope(name: string, options: Record<string, unknown> = {}) {
    return this.sql('SELECT memory.create_scope($1, $2)', [name, j(options)]);
  }

  // ---------------------------------------------------------------- runs
  async run(agent: string, input: unknown, options: { sandbox?: 'live' | 'shadow' | 'stub'; memory?: 'off' | 'read' | 'read_write'; mocks?: unknown[];
                                                   budget_usd?: number; priority?: 'interactive' | 'batch'; idempotency_key?: string; tags?: unknown;
                                                   agent_version?: number; model?: string } = {}) {
    const r = await this.sql('SELECT agentsql.run_agent($1, $2, $3) AS id', [agent, j(input), j(options)]);
    return r.rows[0].id as string;
  }
  async getRun(runId: string) { return (await this.sql('SELECT agentsql.get_run($1) AS r', [runId])).rows[0].r; }
  async status(runId: string) { return (await this.sql('SELECT agentsql.run_status($1) AS status', [runId])).rows[0]?.status as string; }

  /** Poll until the run is terminal (or waiting, if stopOnWaiting). Something else must be executing runs. */
  async waitFor(runId: string, opts: { timeoutMs?: number; stopOnWaiting?: boolean } = {}) {
    const deadline = Date.now() + (opts.timeoutMs ?? 30000);
    while (Date.now() < deadline) {
      const s = await this.status(runId);
      if (TERMINAL.includes(s) || (opts.stopOnWaiting && s === 'waiting')) return this.getRun(runId);
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for run ${runId}`);
  }
  async pendingApprovals(runId?: string) {
    // the ones the caller may decide or whose run they may see (all of them in an open tenant)
    return (await this.sql(`SELECT * FROM agentsql.my_approvals($1::uuid)`, [runId ?? null])).rows;
  }
  decideApproval(approvalId: string, decision: 'approve' | 'deny', reason?: string, decidedBy?: string) {
    return this.sql('SELECT agentsql.decide_approval($1, $2, $3, $4)', [approvalId, decision, reason ?? null, decidedBy ?? null]);
  }
  cancel(runId: string, reason?: string) { return this.sql('SELECT agentsql.cancel_run($1, true, $2)', [runId, reason ?? null]); }
  async replay(runId: string, overrides: Record<string, unknown> = {}) {
    return (await this.sql('SELECT agentsql.replay_run($1, $2) AS id', [runId, j(overrides)])).rows[0].id as string;
  }
  async replayDiff(replayRunId: string) { return (await this.sql('SELECT agentsql.replay_diff($1) AS d', [replayRunId])).rows[0].d; }
  /** Feedback on a run. `success` true/false scores the plans it used; leave it out for a comment only. */
  recordOutcome(runId: string, success?: boolean | null, score?: number, feedback?: string) {
    return this.sql('SELECT agentsql.record_outcome($1, $2, $3, $4)', [runId, success ?? null, score ?? null, feedback ?? null]);
  }
  async memoryStats(scope: string) { return (await this.sql('SELECT memory.stats($1) AS s', [scope])).rows[0].s; }
  // ---------------------------------------------------------------- conversations
  async startThread(agent: string, title?: string, options: Record<string, unknown> = {}) {
    return (await this.sql('SELECT agentsql.start_thread($1, $2, $3) AS id', [agent, title ?? null, j(options)])).rows[0].id as string;
  }
  /** The model a conversation's next runs use instead of the agent's own; null goes back to the agent's. */
  async setThreadModel(threadId: string, model: string | null) {
    await this.sql('SELECT agentsql.set_thread_model($1, $2)', [threadId, model]);
  }
  /** Delivered as the answer to an open question, queued for the run in progress, or as a new run. */
  async sendMessage(threadId: string, text: string, options: Record<string, unknown> = {}) {
    return (await this.sql('SELECT agentsql.send_message($1, $2, $3) AS r', [threadId, text, j(options)])).rows[0].r as
      { message_id: string; delivered: 'answer' | 'queued' | 'new_run'; run_id: string };
  }
  async threadMessages(threadId: string, afterSeq = 0) {
    return (await this.sql('SELECT * FROM agentsql.thread_messages($1, $2)', [threadId, afterSeq])).rows as
      { seq: number; role: 'user' | 'agent' | 'system'; content: string; run_id: string | null; meta: any; created_at: string; message_id: string }[];
  }
  /** Answer a run's ask_user question directly (runs not on a thread). */
  async answerQuestion(runId: string, text: string) {
    return (await this.sql('SELECT agentsql.answer_question($1, $2) AS ok', [runId, text])).rows[0].ok as boolean;
  }
  closeThread(threadId: string) { return this.sql('SELECT agentsql.close_thread($1)', [threadId]); }
  /**
   * Live events (message, step, run, delta) for one thread, or for every thread with null.
   * Returns an unsubscribe function.
   */
  async subscribe(threadId: string | null, onEvent: (e: any) => void) {
    if (!this.db.listen) throw new Error('this database connection cannot LISTEN');
    // a thread's events go to whoever may read it; all events, to an ADMIN (checked once, here: the
    // gateway also rechecks at each heartbeat)
    await this.sql('SELECT agentsql.require_events_access($1::uuid)', [threadId]);
    const channel = threadId ? `agentsql_thread_${threadId.replace(/-/g, '')}`
      : (await this.sql('SELECT agentsql.events_channel(agentsql.tenant()) AS c')).rows[0].c as string;
    return this.db.listen(channel, (p) => { try { onEvent(JSON.parse(p)); } catch { /* ignore malformed */ } });
  }

  /** Modes: identical | closest | structural | identical_then_closest | auto. */
  async matchPlan(goal: string, scope: string, mode = 'identical_then_closest', opts: { minSuccess?: number; k?: number; minSimilarity?: number } = {}) {
    return (await this.sql('SELECT plan_id, match_kind, similarity, score, uses, gherkin, graph, structure_sig FROM memory.match_plan($1, $2, $3, $4, $5, $6)',
      [goal, scope, mode, opts.minSuccess ?? 0.6, opts.k ?? 3, opts.minSimilarity ?? 0.6])).rows;
  }
  /** Reuse rate, success rate, model calls and cost per success, per batch of finished runs. */
  async memoryStatsSeries(scope: string, batch = 10) {
    return (await this.sql('SELECT * FROM memory.stats_series($1, $2)', [scope, batch])).rows;
  }
  async getPlan(planId: string) { return (await this.sql('SELECT memory.get_plan($1) AS p', [planId])).rows[0].p; }
  /** How a tool was used successfully in contexts like this one: where each argument came from. */
  async matchProcedure(tool: string, context: string, scope: string, k = 3) {
    return (await this.sql('SELECT * FROM memory.match_procedure($1, $2, $3, $4)', [tool, context, scope, k])).rows;
  }
  async queryFacts(scope: string, subject: string, predicate?: string, asOf?: string) {
    return (await this.sql('SELECT * FROM memory.query_facts($1, $2, $3, $4)', [scope, subject, predicate ?? null, asOf ?? null])).rows;
  }
  async upsertFact(scope: string, subject: string, predicate: string, object: unknown, confidence = 1) {
    return (await this.sql(`SELECT memory.upsert_fact($1, $2, $3, $4, $5, 'manual') AS id`, [scope, subject, predicate, j(object), confidence])).rows[0].id as string;
  }

  // ---- reasoning over facts (docs/design/21-neurosymbolic-reasoning.md)
  /** Declare a predicate that a memory scope's rules can use. */
  createPredicate(scope: string, name: string, def: PredicateDef) { return this.sql('SELECT memory.create_predicate($1, $2, $3)', [scope, name, j(def)]); }
  /** A rule, like `at_risk(X) :- needs(X, Y), status(Y, 'down')`. Returns its version. */
  async createRule(scope: string, name: string, rule: string) { return (await this.sql('SELECT memory.create_rule($1, $2, $3) AS v', [scope, name, rule])).rows[0].v as number; }
  /** What must (and, with not, must not) follow from some facts, for a rule's next versions to be accepted. */
  addRuleTest(scope: string, rule: string, given: string, expect: string) { return this.sql('SELECT memory.add_rule_test($1, $2, $3, $4)', [scope, rule, given, expect]); }
  /** Make a tool's results facts. `subject` is one of its parameters (`:name`) or a path into the result. */
  mapTool(scope: string, tool: string, subject: string, fields: FactField[]) { return this.sql('SELECT memory.map_tool($1, $2, $3, $4)', [scope, tool, subject, j(fields)]); }
  /** Whether something follows from the scope's facts and rules, with its proof or what is missing. Without `object`, every value. */
  async prove(scope: string, predicate: string, subject: string, object?: string, trust: 'verified' | 'stated' | 'inferred' = 'verified') {
    return (await this.sql('SELECT * FROM memory.prove($1, $2, $3, $4, $5)', [scope, predicate, subject, object ?? null, trust])).rows as Proof[];
  }
  /** Remove what memory learned from a run (provenance, facts, and plans left with no evidence). */
  async forgetRun(runId: string) { return (await this.sql('SELECT memory.forget_run($1) AS r', [runId])).rows[0].r; }
  promotePlan(planId: string) { return this.sql('SELECT memory.promote_plan($1)', [planId]); }
  retirePlan(planId: string) { return this.sql('SELECT memory.retire_plan($1)', [planId]); }

  // ---- access: owners and grants (docs/design/16-grants.md)
  /** 'open' records owners and grants but refuses nothing; 'enforced' checks every call. Switching to enforced makes the caller ADMIN. */
  async setSecurityMode(mode: 'open' | 'enforced') { return (await this.sql('SELECT agentsql.set_security_mode($1) AS r', [mode])).rows[0].r; }
  async securityMode() { return (await this.sql('SELECT agentsql.security_mode() AS m')).rows[0].m as 'open' | 'enforced'; }
  /** Who calls run as: the mapped principal of the connection's role, or the one this session asserts (only an ADMIN may, when enforced). */
  async whoami() { return (await this.sql('SELECT agentsql.principal() AS p')).rows[0].p as string; }
  actAs(principal: string | null) { return this.sql(`SELECT set_config('agentsql.principal', $1, false)`, [principal ?? '']); }
  /** A user or service; `pgRole` makes connections with that database role act as it. */
  createPrincipal(name: string, opts: { kind?: 'user' | 'service'; pgRole?: string } = {}) {
    return this.sql('SELECT agentsql.create_principal($1, $2, $3)', [name, opts.kind ?? 'user', opts.pgRole ?? null]);
  }
  /** GRANT privileges ON kind name TO grantee [WITH GRANT OPTION] [WITH TOOLS]. Returns the number of grants made. */
  async grant(privileges: string | string[], on: { kind: string; name: string }, to: string, opts: { grantOption?: boolean; withTools?: boolean } = {}) {
    const p = Array.isArray(privileges) ? privileges : [privileges];
    return (await this.sql('SELECT agentsql.grant_privilege($1, $2, $3, $4, $5, $6) AS n', [p, on.kind, on.name, to, opts.grantOption ?? false, opts.withTools ?? false])).rows[0].n as number;
  }
  /** REVOKE privileges ON kind name FROM grantee [CASCADE] [WITH TOOLS]. Without cascade, a grant others depend on is refused (AS451). */
  async revoke(privileges: string | string[], on: { kind: string; name: string }, from: string, opts: { cascade?: boolean; withTools?: boolean } = {}) {
    const p = Array.isArray(privileges) ? privileges : [privileges];
    return (await this.sql('SELECT agentsql.revoke_privilege($1, $2, $3, $4, $5, $6) AS n', [p, on.kind, on.name, from, opts.cascade ?? false, opts.withTools ?? false])).rows[0].n as number;
  }
  alterOwner(kind: string, name: string, newOwner: string) { return this.sql('SELECT agentsql.alter_owner($1, $2, $3)', [kind, name, newOwner]); }
  /** 'caller' (default): runs check the caller's grants too. 'owner': only the agent's own (needs RUN AS OWNER). */
  setRunAs(agent: string, mode: 'caller' | 'owner') { return this.sql('SELECT agentsql.set_run_as($1, $2)', [agent, mode]); }
  async showGrantsFor(principal: string) { return (await this.sql('SELECT * FROM agentsql.show_grants_for($1)', [principal])).rows; }
  /** Grants made WITH TOOLS that their agent outgrew (missing) or that give more than it now uses (extra). */
  async staleBundles(agent?: string) { return (await this.sql('SELECT * FROM agentsql.stale_bundles($1)', [agent ?? null])).rows; }
  async showGrantsOn(kind: string, name: string) { return (await this.sql('SELECT * FROM agentsql.show_grants_on($1, $2)', [kind, name])).rows; }
}
