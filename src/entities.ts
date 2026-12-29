/**
 * Entity checks for the context graph (docs/design/19-context-graph.md §6). When two entities' names are close in
 * meaning but not close enough to link on that alone, a model decides whether they are one thing: the model of the
 * run that last said something about either, asked with the names and what is known about each. "Same" links them
 * (same_as, confidence 0.9); "different" keeps them apart for good. Background work, like reuse reviews.
 */
import type { Db } from './db.js';
import { errorMessage } from './errors.js';
import { askModel, drainJobs, jobContext, replyObject, type JobModel } from './model-job.js';

const GRAPH_KEEPER = 'You keep the knowledge graph of an organization\'s agents accurate.';

export interface EntityWorkerOptions {
  db: Db; id: string; model: JobModel; leaseSeconds?: number;
  onEvent?: (e: { type: string; run_id: string; [k: string]: unknown }) => void;
}

export class EntityWorker {
  constructor(private opts: EntityWorkerOptions) {}

  /** Claim and decide one check. Null when none are waiting. */
  async runOnce(): Promise<'same' | 'different' | 'failed' | null> {
    const job = (await this.opts.db.query('SELECT memory.claim_entity_check($1, $2) AS j', [this.opts.id, this.opts.leaseSeconds ?? 120])).rows[0]?.j;
    if (!job) return null;
    let cost = 0;
    try {
      if (!job.model) throw new Error('no model to ask: the runs that mention these entities have no model in the catalog');
      const ctx = jobContext({ run_id: job.run_id, tenant_id: job.tenant_id, input: '', name: job.agent?.name ?? 'context_graph',
        version: job.agent?.version, instructions: GRAPH_KEEPER, model: job.model });
      const c = await askModel(this.opts.model, ctx, 'same_entity',
        `Are these the same thing?\n${JSON.stringify({ a: job.a, b: job.b, similarity: Number(job.similarity.toFixed(3)) })}`, 'the model provider cannot answer this');
      cost = c.usage.usd;
      const d = parseVerdict(c.text);
      const r = (await this.opts.db.query('SELECT memory.apply_entity_check($1, $2, $3, $4, $5) AS r',
        [job.check_id, this.opts.id, d.same, d.reason, cost])).rows[0].r;
      this.opts.onEvent?.({ type: 'entity_checked', run_id: job.run_id ?? '', a: job.a.name, b: job.b.name, verdict: r });
      return r === 'same' ? 'same' : 'different';
    } catch (e) {
      await this.opts.db.query('SELECT memory.fail_entity_check($1, $2, $3, $4)', [job.check_id, this.opts.id, errorMessage(e), cost]);
      this.opts.onEvent?.({ type: 'entity_check_failed', run_id: job.run_id ?? '', error: errorMessage(e) });
      return 'failed';
    }
  }

  drain(max = 100): Promise<number> {
    return drainJobs(() => this.runOnce(), max);
  }
}

/** The model's answer: {same, reason}, from JSON or, failing that, its first word. Unsure means different. */
export function parseVerdict(text: string): { same: boolean; reason: string } {
  const j = replyObject(text);
  if (j) return { same: j.same === true || j.same === 'true', reason: String(j.reason ?? '') };
  return { same: /^\s*(yes|same|true)\b/i.test(text), reason: text.slice(0, 300) };
}

/**
 * Background extraction for the context graph (docs/design/19-context-graph.md §9): after a run of an agent with the
 * option graph_extraction succeeds, a cheap model (the memory scope's extractor_model, else the run's) reads what the
 * run saw and made and proposes the entities it mentions and the relations between them. The database keeps them as
 * mentions and relation edges below full confidence, with the passage each came from, and skips personal data.
 */
export class GraphExtractionWorker {
  constructor(private opts: EntityWorkerOptions) {}

  /** Claim and read one finished run. Null when none are waiting. */
  async runOnce(): Promise<'done' | 'failed' | null> {
    const db = this.opts.db;
    const job = (await db.query('SELECT memory.claim_graph_extraction($1, $2) AS j', [this.opts.id, this.opts.leaseSeconds ?? 180])).rows[0]?.j;
    if (!job) return null;
    let cost = 0;
    try {
      if (!job.model) throw new Error('no model to read the run with: set the memory scope\'s extractor_model');
      const ctx = jobContext({ run_id: job.run_id, tenant_id: job.tenant_id, input: '', name: job.agent?.name ?? 'context_graph',
        version: job.agent?.version, instructions: GRAPH_KEEPER, memory_scope: job.scope, model: job.model });
      const c = await askModel(this.opts.model, ctx, 'extract_graph', `Labels: ${(job.labels ?? []).join(', ')}${vocabularyNote(job.predicates)}\n\n${job.material}`,
        'the model provider cannot answer this');
      cost = c.usage.usd;
      const found = (await db.query('SELECT memory.apply_graph_extraction($1, $2, $3, $4) AS f',
        [job.extraction_id, this.opts.id, JSON.stringify(parseProposals(c.text)), cost])).rows[0].f;
      this.opts.onEvent?.({ type: 'graph_extracted', run_id: job.run_id, found });
      return 'done';
    } catch (e) {
      await db.query('SELECT memory.fail_graph_extraction($1, $2, $3, $4)', [job.extraction_id, this.opts.id, errorMessage(e), cost]);
      this.opts.onEvent?.({ type: 'graph_extraction_failed', run_id: job.run_id, error: errorMessage(e) });
      return 'failed';
    }
  }

  drain(max = 100): Promise<number> {
    return drainJobs(() => this.runOnce(), max);
  }
}

/** The relations this memory has a name for, so that extraction uses them; others stay in the model's own words. */
const vocabularyNote = (predicates: { form: string; description?: string }[] | null) => predicates?.length
  ? `\nFor relations and facts, use these predicates where they fit (the subject comes first): ${predicates.map((p) => p.form + (p.description ? ` (${p.description})` : '')).join('; ')}` : '';

/** The model's proposals, from the first JSON object in its answer; nothing when there is none. */
export function parseProposals(text: string): { entities: unknown[]; relations: unknown[]; facts: unknown[] } {
  const j = replyObject(text);
  const list = (v: unknown) => (Array.isArray(v) ? v : []);
  return { entities: list(j?.entities), relations: list(j?.relations), facts: list(j?.facts) };
}
