/**
 * Reviewing finished runs for reuse (agentsql.reuse_reviews). After a run succeeds, its agent's model is
 * shown the request, what the run did, earlier requests that look alike and what the feed already has,
 * and decides by itself whether to keep something for next time: a tool (build_tools), a skill
 * (write_skills) or an agent (create_agents), or nothing, which is the usual answer. A tool is run on the
 * reviewer's own test first and is made only if the test passes. What is made goes through the same
 * checks and grants as in a run and is posted to the feed (agentsql.apply_reuse_review).
 */
import type { Db } from './db.js';
import { errorMessage } from './errors.js';
import { askModel, drainJobs, jobContext, replyObject, type JobModel } from './model-job.js';
import type { RunContext, ToolDef } from './types.js';
import type { ToolAdapter } from './tools.js';

export interface ReuseWorkerOptions {
  db: Db; id: string; model: JobModel; code: ToolAdapter; leaseSeconds?: number;
  onEvent?: (e: { type: string; run_id: string; [k: string]: unknown }) => void;
}

export type ReuseOutcome = 'made' | 'nothing' | 'failed';

type Make = 'none' | 'tool' | 'skill' | 'agent';

/** A finished run to review, as agentsql.claim_reuse_review hands it out. */
export interface ReuseJob {
  run_id: string; tenant_id: string; model: RunContext['model'];
  agent?: { name: string; version: number; instructions?: string; tools?: string[]; skills?: string[] };
  may_make?: Make[];
  request: unknown; output: unknown;
  trace?: { tool: string; status: string; args: unknown; result: unknown }[];
  plan_reused?: { source: string; plan_uses: number } | null;
  similar_requests?: unknown[];
  feed?: { kind: string; name: string; what_it_does?: string; uses?: number }[];
}

/** The reviewer's decision: make nothing, or a tool, skill or agent from `args` (a tool's with its own test). */
export interface ReuseDecision { make: Make; args?: Record<string, any>; reason?: string; rejected?: string }

/** What the reviewer is shown. */
export function reuseInput(job: ReuseJob): string {
  const view = {
    request: job.request, answer: job.output, what_the_run_did: job.trace,
    you_may_make: job.may_make, your_tools: job.agent?.tools ?? [], your_skills: job.agent?.skills ?? [],
    learned_plan_reused: job.plan_reused ?? null, similar_earlier_requests: job.similar_requests ?? [],
    already_in_the_feed: (job.feed ?? []).map((f) => ({ kind: f.kind, name: f.name, what_it_does: f.what_it_does, uses: f.uses })),
  };
  return `The run to review:\n${JSON.stringify(view, null, 2)}`;
}

/** The first JSON object in the reply. */
export function parseDecision(text: string): ReuseDecision {
  const d = replyObject(text);
  if (!d) throw new Error('the reviewer did not reply with a JSON decision');
  if (!['none', 'tool', 'skill', 'agent'].includes(d.make)) throw new Error(`the reviewer's decision has no valid "make": ${JSON.stringify(d.make)}`);
  return d as ReuseDecision;
}

export class ReuseWorker {
  constructor(private opts: ReuseWorkerOptions) {}

  /** Run a tool the reviewer wants built on its own test; a reason it fails, or null. */
  private async test(job: ReuseJob, args: Record<string, any> | undefined): Promise<string | null> {
    const t = args?.test;
    if (!t || typeof t !== 'object' || typeof t.args !== 'object') return 'a tool needs a test: {"args": {...}, "expect": <result>}';
    const tool = { name: args!.name, kind: 'code', body: args!.code, sandbox: { language: args!.language ?? 'python' }, params_schema: {} } as unknown as ToolDef;
    // in the run's tenant: an enforced tenant's rules for code (Python off unless allowed) apply to the test too
    const r = await this.opts.code.execute(tool, t.args, { db: this.opts.db, run: { run_id: job.run_id, tenant_id: job.tenant_id } as any,
      step: { step_id: null } as any, idempotencyKey: `reuse-test-${job.run_id}` });
    if (!r.ok) return `its test failed: ${r.error?.message ?? 'error'}`;
    const got = (r.result as any)?.value ?? r.result;
    if ('expect' in t && JSON.stringify(got) !== JSON.stringify(t.expect)) return `its test gave ${JSON.stringify(got)}, not ${JSON.stringify(t.expect)}`;
    return null;
  }

  /** Claim and do one review. Null when there is nothing to review. */
  async runOnce(): Promise<ReuseOutcome | null> {
    const job: ReuseJob | undefined = (await this.opts.db.query('SELECT agentsql.claim_reuse_review($1, $2) AS j', [this.opts.id, this.opts.leaseSeconds ?? 120])).rows[0]?.j;
    if (!job) return null;
    let cost = 0;
    try {
      if (!job.model) throw new Error('the run\'s model is not in the catalog');
      const ctx = jobContext({ run_id: job.run_id, tenant_id: job.tenant_id, input: job.request, name: job.agent?.name ?? '', version: job.agent?.version,
        instructions: job.agent?.instructions ?? '', model: job.model });
      const c = await askModel(this.opts.model, ctx, 'reuse', reuseInput(job), 'the model provider cannot review runs');
      cost = c.usage.usd;
      let d = parseDecision(c.text);
      if (d.make !== 'none' && !(job.may_make ?? []).includes(d.make)) d = { ...d, make: 'none', rejected: `this agent may not make a ${d.make}` };
      if (d.make === 'tool') {
        const failed = await this.test(job, d.args);
        if (failed) d = { ...d, make: 'none', rejected: failed };
      }
      const { test: _t, ...args } = d.args ?? {};
      const r = (await this.opts.db.query('SELECT agentsql.apply_reuse_review($1, $2, $3, $4) AS r',
        [job.run_id, this.opts.id, JSON.stringify({ ...d, args }), cost])).rows[0].r;
      this.opts.onEvent?.({ type: r.status === 'made' ? 'reuse_made' : 'reuse_nothing', run_id: job.run_id, make: d.make, name: args?.name, error: r.error });
      return r.status;
    } catch (e) {
      await this.opts.db.query('SELECT agentsql.fail_reuse_review($1, $2, $3, $4)', [job.run_id, this.opts.id, errorMessage(e), cost]);
      this.opts.onEvent?.({ type: 'reuse_review_failed', run_id: job.run_id, error: errorMessage(e) });
      return 'failed';
    }
  }

  /** Review until none are waiting (or max). Returns the number reviewed. */
  drain(max = 100): Promise<number> {
    return drainJobs(() => this.runOnce(), max);
  }
}
