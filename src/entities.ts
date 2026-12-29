/**
 * Entity checks for the context graph (docs/design/19-context-graph.md §6). When two entities' names are close in
 * meaning but not close enough to link on that alone, a model decides whether they are one thing: the model of the
 * run that last said something about either, asked with the names and what is known about each. "Same" links them
 * (same_as, confidence 0.9); "different" keeps them apart for good. Background work, like reuse reviews.
 */
import type { Db } from './db.js';
import type { ModelProvider, RunContext } from './types.js';

export interface EntityWorkerOptions {
  db: Db; id: string; model: ModelProvider | ((ctx: RunContext) => ModelProvider); leaseSeconds?: number;
  onEvent?: (e: { type: string; run_id: string; [k: string]: unknown }) => void;
}

export class EntityWorker {
  constructor(private opts: EntityWorkerOptions) {}

  private context(job: any): RunContext {
    return {
      run: { run_id: job.run_id, input: '', tenant_id: job.tenant_id, summary: null, summary_upto_seq: 0 } as any,
      agent: { name: job.agent?.name ?? 'context_graph', version: job.agent?.version, model: job.model?.name,
               instructions: 'You keep the knowledge graph of an organization\'s agents accurate.',
               tools: [], skills: [], output_schema: null, memory_scope: null, memory_mode: 'off', max_steps: 1, budget_usd: null, options: {} } as any,
      tools: [], skills: [], steps: [], plan: null, model: job.model ?? null,
    } as any;
  }

  /** Claim and decide one check. Null when none are waiting. */
  async runOnce(): Promise<'same' | 'different' | 'failed' | null> {
    const job = (await this.opts.db.query('SELECT memory.claim_entity_check($1, $2) AS j', [this.opts.id, this.opts.leaseSeconds ?? 120])).rows[0]?.j;
    if (!job) return null;
    let cost = 0;
    try {
      if (!job.model) throw new Error('no model to ask: the runs that mention these entities have no model in the catalog');
      const ctx = this.context(job);
      const m = typeof this.opts.model === 'function' ? this.opts.model(ctx) : this.opts.model;
      if (!m.complete) throw new Error('the model provider cannot answer this');
      const c = await m.complete(ctx, 'same_entity', `Are these the same thing?\n${JSON.stringify({ a: job.a, b: job.b, similarity: Number(job.similarity.toFixed(3)) })}`);
      cost = c.usage.usd;
      const d = parseVerdict(c.text);
      const r = (await this.opts.db.query('SELECT memory.apply_entity_check($1, $2, $3, $4, $5) AS r',
        [job.check_id, this.opts.id, d.same, d.reason, cost])).rows[0].r;
      this.opts.onEvent?.({ type: 'entity_checked', run_id: job.run_id ?? '', a: job.a.name, b: job.b.name, verdict: r });
      return r === 'same' ? 'same' : 'different';
    } catch (e) {
      await this.opts.db.query('SELECT memory.fail_entity_check($1, $2, $3, $4)', [job.check_id, this.opts.id, String((e as Error).message ?? e), cost]);
      this.opts.onEvent?.({ type: 'entity_check_failed', run_id: job.run_id ?? '', error: String((e as Error).message ?? e) });
      return 'failed';
    }
  }

  async drain(max = 100): Promise<number> {
    let n = 0;
    while (n < max && (await this.runOnce()) !== null) n++;
    return n;
  }
}

/** The model's answer: {same, reason}, from JSON or, failing that, its first word. Unsure means different. */
export function parseVerdict(text: string): { same: boolean; reason: string } {
  const m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try { const j = JSON.parse(m[0]); return { same: j.same === true || j.same === 'true', reason: String(j.reason ?? '') }; } catch { /* below */ }
  }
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
      const ctx = {
        run: { run_id: job.run_id, input: '', tenant_id: job.tenant_id, summary: null, summary_upto_seq: 0 } as any,
        agent: { name: job.agent?.name ?? 'context_graph', version: job.agent?.version, model: job.model.name,
                 instructions: 'You keep the knowledge graph of an organization\'s agents accurate.', tools: [], skills: [], output_schema: null,
                 memory_scope: job.scope, memory_mode: 'off', max_steps: 1, budget_usd: null, options: {} } as any,
        tools: [], skills: [], steps: [], plan: null, model: job.model,
      } as any as RunContext;
      const m = typeof this.opts.model === 'function' ? this.opts.model(ctx) : this.opts.model;
      if (!m.complete) throw new Error('the model provider cannot answer this');
      const c = await m.complete(ctx, 'extract_graph', `Labels: ${(job.labels ?? []).join(', ')}${vocabularyNote(job.predicates)}\n\n${job.material}`);
      cost = c.usage.usd;
      const found = (await db.query('SELECT memory.apply_graph_extraction($1, $2, $3, $4) AS f',
        [job.extraction_id, this.opts.id, JSON.stringify(parseProposals(c.text)), cost])).rows[0].f;
      this.opts.onEvent?.({ type: 'graph_extracted', run_id: job.run_id, found });
      return 'done';
    } catch (e) {
      await db.query('SELECT memory.fail_graph_extraction($1, $2, $3, $4)', [job.extraction_id, this.opts.id, String((e as Error).message ?? e), cost]);
      this.opts.onEvent?.({ type: 'graph_extraction_failed', run_id: job.run_id, error: String((e as Error).message ?? e) });
      return 'failed';
    }
  }

  async drain(max = 100): Promise<number> {
    let n = 0;
    while (n < max && (await this.runOnce()) !== null) n++;
    return n;
  }
}

/** The relations this memory has a name for, so that extraction uses them; others stay in the model's own words. */
const vocabularyNote = (predicates: { form: string; description?: string }[] | null) => predicates?.length
  ? `\nFor relations and facts, use these predicates where they fit (the subject comes first): ${predicates.map((p) => p.form + (p.description ? ` (${p.description})` : '')).join('; ')}` : '';

/** The model's proposals, from the first JSON object in its answer; nothing when there is none. */
export function parseProposals(text: string): { entities: unknown[]; relations: unknown[]; facts: unknown[] } {
  const m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const j = JSON.parse(m[0]);
      return { entities: Array.isArray(j.entities) ? j.entities : [], relations: Array.isArray(j.relations) ? j.relations : [],
               facts: Array.isArray(j.facts) ? j.facts : [] };
    } catch { /* below */ }
  }
  return { entities: [], relations: [], facts: [] };
}
