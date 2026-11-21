import os from 'node:os';
import type { Db } from './db.js';
import type { ModelProvider, RunContext, RunRow, StepRow, ToolDef } from './types.js';
import { ExecutorCrash, HttpToolAdapter, McpToolAdapter, SqlToolAdapter, resolveStub, type McpServerConfig, type ToolAdapter, type ToolResult } from './tools.js';

export interface ExecutorOptions {
  db: Db;
  /** One provider for every model, or a function choosing one per run. */
  model: ModelProvider | ((ctx: RunContext) => ModelProvider);
  id?: string;
  concurrency?: number;
  leaseSeconds?: number;
  pollMs?: number;
  mcpServers?: Record<string, McpServerConfig>;
  adapters?: Partial<Record<'sql' | 'http' | 'mcp', ToolAdapter>>;
  /** Called on every notable event; useful for logging and demos. */
  onEvent?: (e: { type: string; run_id: string; [k: string]: unknown }) => void;
  /** Safety valve on model turns per claim, separate from the agent's max_steps. */
  maxTurnsPerClaim?: number;
}

/** Built-in tools offered to agents that have skills attached. */
export function skillBuiltins(skills: { name: string }[]): ToolDef[] {
  const names = skills.map((k) => k.name);
  const base = { version: 0, kind: 'builtin' as const, side_effect: 'read' as const, idempotency: 'natural' as const, timeout_ms: 10000, retry: {}, sandbox: {}, body: null, target: null };
  return [
    { ...base, name: 'load_skill', description: 'Load the full instructions of one of your skills. Do this before doing a task the skill covers; it may also unlock tools.',
      params_schema: { type: 'object', properties: { name: { type: 'string', enum: names } }, required: ['name'] } },
    { ...base, name: 'read_skill_file', description: 'Read a file bundled with a skill you have loaded (for example references/...).',
      params_schema: { type: 'object', properties: { name: { type: 'string', enum: names }, path: { type: 'string' } }, required: ['name', 'path'] } },
  ];
}

const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Stateless worker that runs the agent loop. All durable state lives in the database; an executor
 * can be killed at any time and another one resumes from the last committed step.
 */
export class Executor {
  readonly id: string;
  private db: Db;
  private adapters: Record<string, ToolAdapter>;
  private stopped = false;
  private loop?: Promise<void>;
  private mcp?: McpToolAdapter;

  constructor(private opts: ExecutorOptions) {
    this.db = opts.db;
    this.id = opts.id ?? `ex-${os.hostname()}-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
    this.mcp = opts.mcpServers ? new McpToolAdapter(opts.mcpServers) : undefined;
    this.adapters = {
      sql: opts.adapters?.sql ?? new SqlToolAdapter(),
      http: opts.adapters?.http ?? new HttpToolAdapter(),
      mcp: opts.adapters?.mcp ?? this.mcp ?? { execute: async () => ({ ok: false, error: { class: 'config', message: 'no MCP servers configured' } }) },
    };
  }

  private emit(type: string, run_id: string, extra: Record<string, unknown> = {}) {
    this.opts.onEvent?.({ type, run_id, ...extra });
  }

  /** Start polling for work in the background. */
  start() {
    this.stopped = false;
    this.loop = (async () => {
      let n = 0;
      while (!this.stopped) {
        if (n++ % 10 === 0) await this.reap();
        const did = await this.tick();
        if (!did) await sleep(this.opts.pollMs ?? 200);
      }
    })();
  }

  async stop() {
    this.stopped = true;
    await this.loop;
    await this.mcp?.close();
  }

  async reap() {
    const r = await this.db.query('SELECT agentsql.exec_reap() AS r');
    return r.rows[0].r;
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
      const did = await this.tick();
      if (did) continue;
      const busy = await this.db.query(`SELECT count(*)::int AS n FROM agentsql.runs WHERE status IN ('runnable','running','pending')`);
      if (busy.rows[0].n === 0) return;
      await sleep(20);
    }
    throw new Error('runUntilIdle timed out');
  }

  private async context(runId: string): Promise<RunContext> {
    const r = await this.db.query('SELECT agentsql.exec_context($1, $2) AS c', [runId, this.id]);
    const ctx = r.rows[0].c as RunContext;
    ctx.skills = ctx.skills ?? [];
    if (ctx.skills.length) ctx.tools.push(...skillBuiltins(ctx.skills));
    return ctx;
  }

  private model(ctx: RunContext): ModelProvider {
    return typeof this.opts.model === 'function' ? this.opts.model(ctx) : this.opts.model;
  }

  async processRun(run: RunRow): Promise<void> {
    const hb = setInterval(() => {
      this.db.query('SELECT agentsql.exec_heartbeat($1, $2::uuid[], $3)', [this.id, [run.run_id], this.opts.leaseSeconds ?? 60]).catch(() => {});
    }, Math.max(1000, ((this.opts.leaseSeconds ?? 60) * 1000) / 3));
    try {
      await this.loopRun(run.run_id);
    } catch (e) {
      if (e instanceof ExecutorCrash) { this.emit('crash', run.run_id); return; }
      const msg = e instanceof Error ? e.message : String(e);
      this.emit('error', run.run_id, { message: msg });
      if (msg.includes('AS500')) return;   // lease lost: another executor owns the run now
      await this.db.query('SELECT agentsql.exec_finish($1, $2, $3, $4)', [run.run_id, this.id, 'failed', `executor error: ${msg}`]).catch(() => {});
    } finally {
      clearInterval(hb);
    }
  }

  private async loopRun(runId: string): Promise<void> {
    let ctx = await this.context(runId);
    await this.lookupPlan(ctx);
    const maxTurns = this.opts.maxTurnsPerClaim ?? 50;
    for (let turn = 0; turn < maxTurns; turn++) {
      ctx = await this.context(runId);
      const steps = ctx.steps;

      if (steps.some((s) => s.status === 'awaiting_approval')) {
        // finish any allowed siblings first, then pause
        for (const s of steps.filter((x) => x.status === 'allowed' && x.kind !== 'output')) {
          if ((await this.executeStep(ctx, s)) === 'yield') return;
        }
        const st = await this.db.query('SELECT agentsql.exec_yield_wait($1, $2) AS s', [runId, this.id]);
        this.emit('waiting_approval', runId, { status: st.rows[0].s });
        return;
      }

      // resume work left by an approval or a crashed executor
      const pending = steps.filter((s) => s.status === 'allowed' || s.status === 'running');
      if (pending.length) {
        for (const s of pending) {
          if (s.kind === 'output') {
            await this.db.query('SELECT agentsql.exec_commit_output($1, $2)', [s.step_id, this.id]);
            this.emit('succeeded', runId, { output: s.args });
            return;
          }
          if ((await this.executeStep(ctx, s, s.status === 'running')) === 'yield') return;
        }
        continue;
      }

      if (ctx.run.step_count >= ctx.agent.max_steps) {
        await this.finish(runId, 'failed', `max_steps (${ctx.agent.max_steps}) reached`);
        return;
      }
      const spent = await this.db.query('SELECT coalesce(sum(cost_usd), 0) AS s FROM agentsql.runs WHERE root_run_id = $1', [ctx.run.root_run_id]);
      if (ctx.run.budget_usd !== null && num(spent.rows[0].s) >= num(ctx.run.budget_usd)) {
        await this.finish(runId, 'budget_exceeded', `run budget of $${ctx.run.budget_usd} reached`);
        return;
      }

      const t = await this.model(ctx).call(ctx);
      await this.db.query('SELECT agentsql.exec_record_model_call($1, $2, $3)', [runId, this.id, JSON.stringify(t.usage)]);
      this.emit('model_call', runId, { usage: t.usage, tools: (t.toolCalls ?? []).map((c) => c.name), final: !!t.final });

      if (t.final) {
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

      const decided = (await this.db.query('SELECT agentsql.exec_propose_steps($1, $2, $3, $4) AS s',
        [runId, this.id, JSON.stringify((t.toolCalls ?? []).map((c) => ({ tool: c.name, args: c.args }))), t.thought ?? null])).rows[0].s as StepRow[];
      for (const s of decided) {
        if (s.status === 'blocked') this.emit('blocked', runId, { tool: s.tool_name, policy_result: s.policy_result });
        if (s.status === 'awaiting_approval') this.emit('approval_requested', runId, { tool: s.tool_name, step_id: s.step_id });
      }
      if (decided.some((s) => s.status === 'blocked' && (s.policy_result ?? []).some((p: any) => p.policy === 'budget'))) {
        await this.finish(runId, 'budget_exceeded', 'run budget reached');
        return;
      }
      // allowed and awaiting steps are handled at the top of the next iteration
    }
    await this.db.query('SELECT agentsql.exec_yield($1, $2)', [runId, this.id]);
  }

  private async finish(runId: string, status: string, reason: string) {
    await this.db.query('SELECT agentsql.exec_finish($1, $2, $3, $4)', [runId, this.id, status, reason]);
    this.emit(status, runId, { reason });
  }

  private async lookupPlan(ctx: RunContext) {
    const run = ctx.run;
    if (run.step_count > 0 || run.plan_source || run.memory_mode === 'off' || !ctx.agent.memory_scope) return;
    const goal = typeof run.input === 'string' ? run.input : JSON.stringify(run.input);
    const m = await this.db.query(
      `SELECT * FROM memory.match_plan($1, $2, 'identical_then_closest', 0.6, 1, 0.6, $3)`, [goal, ctx.agent.memory_scope, run.run_id]);
    const hit = m.rows[0];
    await this.db.query('SELECT agentsql.exec_set_plan($1, $2, $3, $4)', [run.run_id, this.id, hit?.plan_id ?? null, hit ? hit.match_kind : 'generated']);
    if (hit) this.emit('plan_reused', run.run_id, { plan_id: hit.plan_id, kind: hit.match_kind, score: Number(hit.score) });
  }

  /** Execute one allowed (or in-flight) step. Returns 'yield' when the run now waits on subagents. */
  private async executeStep(ctx: RunContext, s: StepRow, recovering = false): Promise<'done' | 'yield'> {
    const run = ctx.run;
    const tool = ctx.tools.find((t) => t.name === s.tool_name);
    if (!tool) {
      await this.db.query('SELECT agentsql.exec_fail_step($1, $2, $3)', [s.step_id, this.id, JSON.stringify({ class: 'config', message: `tool ${s.tool_name} not found` })]);
      return 'done';
    }
    if (recovering && tool.kind !== 'agent' && tool.side_effect === 'write' && tool.idempotency === 'none' && run.sandbox_mode === 'live') {
      await this.db.query('SELECT agentsql.exec_fail_step($1, $2, $3)', [s.step_id, this.id,
        JSON.stringify({ class: 'uncertain_outcome', code: 'AS501', message: `${tool.name} may or may not have run before a crash; it is not idempotent, so it was not retried` })]);
      this.emit('uncertain_outcome', run.run_id, { tool: tool.name });
      return 'done';
    }

    const started = (await this.db.query('SELECT agentsql.exec_start_step($1, $2) AS r', [s.step_id, this.id])).rows[0].r;
    const key: string = started.idempotency_key;
    const t0 = Date.now();

    // built-in skill tools read from the database and are safe in every sandbox mode
    if (tool.kind === 'builtin') {
      const res = await this.builtin(tool.name, s.args ?? {});
      if (res.ok) await this.db.query('SELECT agentsql.exec_complete_step($1, $2, $3, 0, $4)', [s.step_id, this.id, JSON.stringify(res.result), Date.now() - t0]);
      else await this.db.query('SELECT agentsql.exec_fail_step($1, $2, $3)', [s.step_id, this.id, JSON.stringify(res.error)]);
      this.emit(tool.name, run.run_id, { skill: s.args?.name, path: s.args?.path, ok: res.ok });
      return 'done';
    }

    // sandbox handling
    let res: ToolResult | undefined;
    if (run.sandbox_mode === 'stub') {
      res = await resolveStub(this.db, run, tool.name, s.args);
      // Read-only SQL tools run against the local database when nothing is stubbed; anything
      // external or with side effects must come from a recording or a mock.
      const liveOk = tool.kind === 'agent' || (tool.kind === 'sql' && tool.side_effect === 'read');
      if (!res && !liveOk) res = { ok: false, error: { class: 'stub_miss', message: `AS700: no recording or mock for ${tool.name} ${JSON.stringify(s.args)}` } };
    } else if (run.sandbox_mode === 'shadow' && tool.side_effect === 'write') {
      res = { ok: true, result: tool.sandbox?.shadow_result ?? { shadow: true, intended: { tool: tool.name, args: s.args } } };
      this.emit('shadow_write', run.run_id, { tool: tool.name, args: s.args });
    }

    if (!res && tool.kind === 'agent') {
      const children = [{ agent: tool.target.agent, input: s.args }];
      await this.db.query('SELECT agentsql.exec_spawn_children($1, $2, $3)', [s.step_id, this.id, JSON.stringify(children)]);
      this.emit('subagent', run.run_id, { agent: tool.target.agent });
      return 'yield';
    }

    if (!res) res = await this.callWithRetry(tool, s, run, key);
    const latency = Date.now() - t0;
    if (res.ok) {
      await this.db.query('SELECT agentsql.exec_complete_step($1, $2, $3, 0, $4)', [s.step_id, this.id, JSON.stringify(res.result ?? null), latency]);
      this.emit('tool', run.run_id, { tool: tool.name, ok: true });
    } else {
      await this.db.query('SELECT agentsql.exec_fail_step($1, $2, $3)', [s.step_id, this.id, JSON.stringify(res.error)]);
      this.emit('tool', run.run_id, { tool: tool.name, ok: false, error: res.error });
    }
    return 'done';
  }

  private async builtin(name: string, args: Record<string, any>): Promise<ToolResult> {
    if (name === 'load_skill') {
      const r = await this.db.query('SELECT agentsql.get_skill($1) AS s', [args.name]);
      const sk = r.rows[0]?.s;
      if (!sk) return { ok: false, error: { class: 'not_found', message: `skill ${args.name} not found or not active` } };
      return { ok: true, result: { name: sk.name, version: sk.version, instructions: sk.instructions, files: sk.files, unlocks_tools: sk.unlocks_tools } };
    }
    if (name === 'read_skill_file') {
      const r = await this.db.query('SELECT agentsql.skill_file($1, $2) AS f', [args.name, args.path]);
      const f = r.rows[0]?.f;
      if (f === null || f === undefined) return { ok: false, error: { class: 'not_found', message: `file ${args.path} not found in skill ${args.name}` } };
      return { ok: true, result: { name: args.name, path: args.path, content: f } };
    }
    return { ok: false, error: { class: 'config', message: `unknown built-in ${name}` } };
  }

  private async callWithRetry(tool: ToolDef, s: StepRow, run: RunRow, key: string): Promise<ToolResult> {
    const adapter = this.adapters[tool.kind];
    const max = tool.retry?.max_attempts ?? 3;
    const base = tool.retry?.base_ms ?? 200;
    let last: ToolResult = { ok: false, error: { class: 'unknown', message: 'not executed' } };
    for (let attempt = 1; attempt <= max; attempt++) {
      last = await adapter.execute(tool, s.args ?? {}, { db: this.db, run, step: s, idempotencyKey: key });
      if (last.ok || !last.error?.retryable || attempt === max) break;
      if (tool.side_effect === 'write' && tool.idempotency === 'none') break;   // never blindly retry unsafe writes
      await sleep(base * 2 ** (attempt - 1));
    }
    return last;
  }
}
