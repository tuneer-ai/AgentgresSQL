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
import { errorMessage } from './errors.js';
import { askModel, drainJobs, jobContext, replyObject, type JobModel } from './model-job.js';
import type { Plan, RunContext } from './types.js';

export type ExtractionOutcome = 'done' | 'rejected' | 'failed';

/** What a run gives the extractor: its goal and request, the plan, what each call did, the answer and the rules. */
export interface ExtractionMaterial {
  goal?: string; request: unknown; plan?: Plan; output?: unknown;
  /** The run's calls in plan order: the node each was, and what it was called with and returned. */
  trace?: { node?: string; tool?: string; args?: Record<string, unknown>; result?: unknown }[];
  policies?: { tool?: string; rule?: string }[];
}

/** An extraction job, as memory.claim_extraction hands it out. */
interface ExtractionJob extends ExtractionMaterial {
  job_id: string; run_id: string; plan_id: string; scope: string;
  model: RunContext['model']; agent?: { name?: string; version?: number; instructions?: string };
}

/** One Gherkin scenario the extractor writes, for one node of the plan. */
interface Scenario { node: string; name?: string; given?: string; when?: string; then?: string }

/** What the extractor writes: a title, and a scenario per plan node (and facts, which the database reads). */
export interface Extraction { title?: string; scenarios: Scenario[]; facts?: unknown[] }

interface MemoryWorkerOptions {
  db: Db;
  id: string;
  model: JobModel;
  leaseSeconds?: number;
  onEvent?: (e: { type: string; run_id: string; [k: string]: unknown }) => void;
}

/** The text sent to the extractor model: the job as JSON (the purpose prompt says what to return). */
export function extractionInput(job: ExtractionMaterial): string {
  const body = {
    goal: job.goal,
    request: job.request,
    plan: { nodes: (job.plan?.nodes ?? []).map((n) => ({ id: n.id, kind: n.kind, tool: n.tool, group: n.group, args: n.args, fields: n.fields })) },
    trace: job.trace,
    final_answer: job.output,
    rules: job.policies,
  };
  return `The run to turn into memory (JSON). "group" is the turn; args say where each value came from.\n${JSON.stringify(body)}`;
}

/** Pull the JSON object out of a model reply (tolerates code fences and surrounding prose). */
export function parseExtraction(text: string): Extraction {
  const v = replyObject(text);
  if (!v) throw new Error('extractor reply has no JSON object');
  if (!Array.isArray(v.scenarios)) throw new Error('extractor reply has no scenarios array');
  return v as Extraction;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Replace concrete values from the run with placeholders named after the argument that carried
 * them (A-1042 → <ORDER_ID>, 42 → <AMOUNT>), plus entity ids and emails in the request.
 */
export function placeholderize(result: Extraction, job: ExtractionMaterial): Extraction {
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
  const fix = <T,>(s: T): T => {
    if (typeof s !== 'string') return s;
    let out = s.replace(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<EMAIL>');
    for (const v of values) {
      const re = /^\d+(\.\d+)?$/.test(v) ? new RegExp(`(?<![\\d.])\\$?${esc(v)}(?![\\d])`, 'g') : new RegExp(esc(v), 'gi');
      out = out.replace(re, map.get(v)!);
    }
    return out as T;
  };
  return {
    ...result,
    title: fix(result.title),
    scenarios: (result.scenarios ?? []).map((sc) => ({ ...sc, name: fix(sc.name), given: fix(sc.given), when: fix(sc.when), then: fix(sc.then) })),
  };
}

export class MemoryWorker {
  constructor(private opts: MemoryWorkerOptions) { this.opts = { ...opts, db: systemDb(opts.db) }; }

  /** Claim and process one job. Returns null when there is nothing to do. */
  async runOnce(): Promise<ExtractionOutcome | null> {
    const r = await this.opts.db.query('SELECT memory.claim_extraction($1, $2) AS j', [this.opts.id, this.opts.leaseSeconds ?? 120]);
    const job: ExtractionJob | undefined = r.rows[0]?.j;
    if (!job) return null;
    let cost = 0;
    try {
      if (!job.model) throw new Error('extractor model not found in the catalog');
      const ctx = jobContext({ run_id: job.run_id, input: job.request, name: job.agent?.name ?? 'memory', version: job.agent?.version ?? 1,
        instructions: job.agent?.instructions ?? '', memory_scope: job.scope, model: job.model });
      const c = await askModel(this.opts.model, ctx, 'extract', extractionInput(job), 'extractor model cannot do single-turn requests');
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
  drain(max = 100): Promise<number> {
    return drainJobs(() => this.runOnce(), max);
  }
}
