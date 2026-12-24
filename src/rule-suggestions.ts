/**
 * Rules suggested from experience (docs/design/21-neurosymbolic-reasoning.md §12, phase 4): when an agent with the option
 * propose_rules keeps making or asking about the same kind of claim without a proof, a model is asked for a rule that
 * would settle it. The database tries it on past facts and a person decides. Background work, like reuse reviews.
 */
import type { EntityWorkerOptions } from './entities.js';
import type { RunContext } from './types.js';

export class RuleSuggestionWorker {
  constructor(private opts: EntityWorkerOptions) {}

  /** Look at one predicate whose claims keep going unproven. Null when there is none. */
  async runOnce(): Promise<'proposed' | 'nothing' | 'failed' | null> {
    const db = this.opts.db;
    const job = (await db.query('SELECT memory.claim_rule_suggestion() AS j')).rows[0]?.j;
    if (!job) return null;
    const finish = (error: string | null, cost: number) => db.query('UPDATE memory.rule_suggestions SET error = $4, cost_usd = cost_usd + $5 WHERE tenant_id = $1 AND scope = $2 AND predicate = $3',
      [job.tenant_id, job.scope, job.predicate, error, cost]);
    let cost = 0;
    try {
      if (!job.model) throw new Error('no model to ask: the runs that made these claims have no model in the catalog');
      const ctx = {
        run: { run_id: job.run_id, input: '', tenant_id: job.tenant_id, summary: null, summary_upto_seq: 0 },
        agent: { name: job.agent, model: job.model.name, instructions: 'You find the general rules behind repeated conclusions.', tools: [], skills: [], output_schema: null,
                 memory_scope: job.scope, memory_mode: 'off', max_steps: 1, budget_usd: null, options: {} },
        tools: [], skills: [], steps: [], plan: null, model: job.model,
      } as unknown as RunContext;
      const m = typeof this.opts.model === 'function' ? this.opts.model(ctx) : this.opts.model;
      if (!m.complete) throw new Error('the model provider cannot answer this');
      const c = await m.complete(ctx, 'suggest_rule', JSON.stringify({ unproven: job.predicate, claims: job.claims, predicates: job.predicates, rules: job.rules, facts: job.facts }));
      cost = c.usage.usd;
      const s = parseSuggestion(c.text);
      if (!s) { await finish(null, cost); return 'nothing'; }
      const r = (await db.query('SELECT memory.propose_rule($1, $2, $3, $4, $5, $6) AS r', [job.tenant_id, job.scope, s.name, s.rule, s.why, job.run_id])).rows[0].r;
      await finish(null, cost);
      this.opts.onEvent?.({ type: 'rule_proposed', run_id: job.run_id, scope: job.scope, rule: r.rule });
      return 'proposed';
    } catch (e) {
      const error = String((e as Error).message ?? e);
      await finish(error, cost);
      this.opts.onEvent?.({ type: 'rule_suggestion_failed', run_id: job.run_id, error });
      return 'failed';
    }
  }

  async drain(max = 100): Promise<number> {
    let n = 0;
    while (n < max && (await this.runOnce()) !== null) n++;
    return n;
  }
}

/** The model's suggestion, or null when it has none: {name, rule, why}, from the first JSON object in its answer. */
export function parseSuggestion(text: string): { name: string; rule: string; why: string } | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    return typeof j.name === 'string' && typeof j.rule === 'string' && j.rule.trim() ? { name: j.name, rule: j.rule, why: String(j.why ?? '') } : null;
  } catch { return null; }
}
