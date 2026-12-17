/**
 * Background memory extraction with a cheap model.
 *
 * When a run in a memory scope finishes, the database writes a template plan right away
 * (events-first). If the scope sets an extractor_model, it also queues an extraction job. This
 * worker claims a job, asks that model to write Gherkin scenarios for each node of the plan,
 * turns any concrete values from the run into placeholders, and hands the result back to the
 * database, which validates it (every node covered, tools named, no personal data, no leaked
 * entity values) before it replaces the template wording.
 */
import { systemDb, type Db } from './db.js';
import type { ModelProvider, RunContext } from './types.js';
import { errorMessage } from './errors.js';

export type ExtractionOutcome = 'done' | 'rejected' | 'failed';

export interface MemoryWorkerOptions {
  db: Db;
  id: string;
  model: ModelProvider | ((ctx: RunContext) => ModelProvider);
  leaseSeconds?: number;
  onEvent?: (e: { type: string; run_id: string; [k: string]: unknown }) => void;
}

/** The text sent to the extractor model: the job as JSON (the purpose prompt says what to return). */
export function extractionInput(job: any): string {
  const body = {
    goal: job.goal,
    request: job.request,
    plan: { nodes: (job.plan?.nodes ?? []).map((n: any) => ({ id: n.id, kind: n.kind, tool: n.tool, group: n.group, args: n.args, fields: n.fields })) },
    trace: job.trace,
    final_answer: job.output,
    rules: job.policies,
  };
  return `The run to turn into memory (JSON). "group" is the turn; args say where each value came from.\n${JSON.stringify(body)}`;
}

/** Pull the JSON object out of a model reply (tolerates code fences and surrounding prose). */
export function parseExtraction(text: string): any {
  const t = text.replace(/```(?:json)?/g, '');
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('extractor reply has no JSON object');
  const v = JSON.parse(t.slice(start, end + 1));
  if (!Array.isArray(v.scenarios)) throw new Error('extractor reply has no scenarios array');
  return v;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Replace concrete values from the run with placeholders named after the argument that carried
 * them (A-1042 → <ORDER_ID>, 42 → <AMOUNT>), plus entity ids and emails in the request.
 */
export function placeholderize(result: any, job: any): any {
  const map = new Map<string, string>();
  for (const step of job.trace ?? []) {
    for (const [k, v] of Object.entries(step.args ?? {})) {
      if (typeof v === 'string' && v.length >= 2 && !/^[a-z][a-z_ -]*$/.test(v)) map.set(v, `<${k.toUpperCase()}>`);
      if (typeof v === 'number' && String(v).length >= 2) map.set(String(v), `<${k.toUpperCase()}>`);
    }
  }
  const req = typeof job.request === 'string' ? job.request : JSON.stringify(job.request ?? '');
  for (const id of req.match(/\b[A-Za-z]{1,4}-\d+\b/g) ?? []) if (!map.has(id)) map.set(id, '<ID>');
  const values = [...map.keys()].sort((a, b) => b.length - a.length);
  const fix = (s: unknown) => {
    if (typeof s !== 'string') return s;
    let out = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<EMAIL>');
    for (const v of values) {
      const re = /^\d+(\.\d+)?$/.test(v) ? new RegExp(`(?<![\\d.])\\$?${esc(v)}(?![\\d])`, 'g') : new RegExp(esc(v), 'gi');
      out = out.replace(re, map.get(v)!);
    }
    return out;
  };
  return {
    ...result,
    title: fix(result.title),
    scenarios: (result.scenarios ?? []).map((sc: any) => ({ ...sc, name: fix(sc.name), given: fix(sc.given), when: fix(sc.when), then: fix(sc.then) })),
  };
}

export class MemoryWorker {
  constructor(private opts: MemoryWorkerOptions) { this.opts = { ...opts, db: systemDb(opts.db) }; }

  private provider(ctx: RunContext): ModelProvider {
    return typeof this.opts.model === 'function' ? this.opts.model(ctx) : this.opts.model;
  }

  /** A minimal run context so any model provider (including ScriptedModel) can serve the request. */
  private context(job: any): RunContext {
    return {
      run: { run_id: job.run_id, input: job.request, tenant_id: undefined, summary: null, summary_upto_seq: 0 } as any,
      agent: { name: job.agent?.name ?? 'memory', version: job.agent?.version ?? 1, model: job.model?.name, instructions: job.agent?.instructions ?? '',
               tools: [], skills: [], output_schema: null, memory_scope: job.scope, memory_mode: 'off', max_steps: 1, budget_usd: null, options: {} },
      tools: [], steps: [], plan: null, skills: [],
      model: job.model ?? null,
    };
  }

  /** Claim and process one job. Returns null when there is nothing to do. */
  async runOnce(): Promise<ExtractionOutcome | null> {
    const r = await this.opts.db.query('SELECT memory.claim_extraction($1, $2) AS j', [this.opts.id, this.opts.leaseSeconds ?? 120]);
    const job = r.rows[0]?.j;
    if (!job) return null;
    let cost = 0;
    try {
      if (!job.model) throw new Error('extractor model not found in the catalog');
      const ctx = this.context(job);
      const m = this.provider(ctx);
      if (!m.complete) throw new Error('extractor model cannot do single-turn requests');
      const c = await m.complete(ctx, 'extract', extractionInput(job));
      cost = c.usage?.usd ?? 0;
      const result = placeholderize(parseExtraction(c.text), job);
      const a = await this.opts.db.query('SELECT memory.apply_extraction($1, $2, $3, $4) AS s',
        [job.job_id, this.opts.id, JSON.stringify(result), cost]);
      const outcome = a.rows[0].s as ExtractionOutcome;
      this.opts.onEvent?.({ type: `memory_${outcome === 'done' ? 'extracted' : 'extraction_rejected'}`, run_id: job.run_id, plan_id: job.plan_id });
      return outcome;
    } catch (e) {
      await this.opts.db.query('SELECT memory.fail_extraction($1, $2, $3, $4)', [job.job_id, this.opts.id, errorMessage(e), cost]);
      this.opts.onEvent?.({ type: 'memory_extraction_failed', run_id: job.run_id, error: errorMessage(e) });
      return 'failed';
    }
  }

  /** Process jobs until none are ready (or max). Returns the number processed. */
  async drain(max = 100): Promise<number> {
    let n = 0;
    while (n < max && (await this.runOnce()) !== null) n++;
    return n;
  }
}
