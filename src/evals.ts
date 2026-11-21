import type { AgentSQL } from './client.js';
import type { Executor } from './executor.js';

export interface EvalResult {
  eval_run_id: string; eval: string; agent: string; agent_version: number; status: 'passed' | 'failed' | 'error';
  score: number; threshold: number; scores_by_scorer: Record<string, number>; cost_usd: number;
}

const n = (v: unknown) => Number(v ?? 0);

function scoreCase(kind: string, spec: any, c: any, run: any, steps: any[]): number {
  const out = run.output ?? {};
  const exp = c.expected ?? {};
  const tools = steps.filter((s: any) => (s.kind === 'tool' || s.kind === 'subagent') && s.status === 'committed').map((s: any) => s.tool_name);
  switch (kind) {
    case 'exact': {
      const f = spec.field;
      if (!(f in exp)) return 1;
      return JSON.stringify(out[f]) === JSON.stringify(exp[f]) ? 1 : 0;
    }
    case 'numeric': {
      const f = spec.field;
      if (!(f in exp)) return 1;
      return Math.abs(n(out[f]) - n(exp[f])) <= n(spec.tolerance ?? 0.01) ? 1 : 0;
    }
    case 'schema':
      return run.status === 'succeeded' ? 1 : 0;
    case 'trajectory': {
      const t = c.expected_trajectory;
      if (!t) return 1;
      const checks: boolean[] = [];
      for (const m of t.must_call ?? []) checks.push(tools.includes(m));
      for (const m of t.must_not_call ?? []) checks.push(!tools.includes(m));
      if (t.order) {
        const idx = t.order.map((x: string) => tools.indexOf(x));
        checks.push(idx.every((i: number) => i >= 0) && idx.every((i: number, k: number) => k === 0 || i > idx[k - 1]));
      }
      return checks.length ? checks.filter(Boolean).length / checks.length : 1;
    }
    case 'policy': {
      const p = c.expected_policy;
      if (!p) return 1;
      const seen = new Map<string, Set<string>>();
      for (const s of steps) for (const r of s.policy_result ?? []) {
        if (!seen.has(r.policy)) seen.set(r.policy, new Set());
        seen.get(r.policy)!.add(r.outcome);
      }
      const keys = Object.keys(p);
      return keys.filter((k) => seen.get(k)?.has(p[k])).length / keys.length;
    }
    case 'cost':
      return n(run.tree_cost_usd) <= n(spec.max_usd) ? 1 : 0;
    default:
      throw new Error(`unknown scorer kind ${kind}`);
  }
}

/**
 * Run an eval: every case (x repeats) runs as a sandboxed agent run, is scored, and the aggregate is
 * stored in agentsql.eval_runs. Runs that pause for approval are scored as they stand, then cancelled.
 */
export async function runEval(client: AgentSQL, executor: Executor, evalName: string, opts: { agentVersion?: number } = {}): Promise<EvalResult> {
  const e = (await client.sql('SELECT * FROM agentsql.evals WHERE tenant_id = agentsql.tenant() AND name = $1', [evalName])).rows[0];
  if (!e) throw new Error(`eval ${evalName} not found`);
  const evalRunId = (await client.sql('SELECT agentsql.eval_start($1, $2) AS id', [evalName, opts.agentVersion ?? null])).rows[0].id;
  const version = (await client.sql('SELECT agent_version FROM agentsql.eval_runs WHERE eval_run_id = $1', [evalRunId])).rows[0].agent_version;
  const cases = (await client.sql('SELECT * FROM agentsql.eval_cases WHERE tenant_id = agentsql.tenant() AND dataset = $1 ORDER BY created_at', [e.dataset])).rows;
  const scorerDefs = (await client.sql('SELECT * FROM agentsql.scorers WHERE tenant_id = agentsql.tenant()')).rows;
  const settings = e.settings ?? {};
  const repeats = n(settings.repeats ?? 1) || 1;
  const threshold = n(e.threshold);

  for (const c of cases) {
    for (let rep = 1; rep <= repeats; rep++) {
      const runId = await client.run(e.agent_name, c.input, {
        agent_version: version, sandbox: settings.sandbox ?? 'stub', memory: settings.memory ?? 'off',
        mocks: c.mocks ?? undefined, priority: 'batch', tags: { eval_run_id: evalRunId, case_id: c.case_id },
      });
      await executor.runUntilIdle(60000);
      const run = await client.getRun(runId);
      run.tree_cost_usd = (await client.sql('SELECT coalesce(sum(cost_usd),0) AS c FROM agentsql.runs WHERE root_run_id = $1', [runId])).rows[0].c;
      const scores: Record<string, number> = {};
      let total = 0; let wsum = 0;
      for (const ref of e.scorers as { scorer: string; weight?: number }[]) {
        const def = scorerDefs.find((s: any) => s.name === ref.scorer);
        if (!def) throw new Error(`scorer ${ref.scorer} not found`);
        const v = def.kind === 'sql'
          ? n((await client.sql('SELECT agentsql.score_sql($1, $2, $3, $4) AS v', [def.spec.expr, JSON.stringify(run.output ?? null), JSON.stringify(c.expected ?? null), runId])).rows[0].v)
          : scoreCase(def.kind, def.spec, c, run, run.steps);
        scores[ref.scorer] = v;
        total += v * (ref.weight ?? 1); wsum += ref.weight ?? 1;
      }
      const score = wsum ? total / wsum : 0;
      if (run.status === 'waiting') await client.cancel(runId, 'eval finished');
      await client.sql('SELECT agentsql.eval_record_case($1, $2, $3, $4, $5, $6, $7, $8)',
        [evalRunId, c.case_id, rep, runId, JSON.stringify(scores), score, score >= threshold, JSON.stringify({ status: run.status, output: run.output })]);
    }
  }
  const r = (await client.sql('SELECT agentsql.eval_finish($1) AS r', [evalRunId])).rows[0].r;
  return { ...r, score: n(r.score), threshold: n(r.threshold), cost_usd: n(r.cost_usd) } as EvalResult;
}

/**
 * Create a new agent version and activate it only if its required eval passes.
 * Throws AS210 (and leaves the current version in place) when the gate fails.
 */
export async function deployAgentVersion(client: AgentSQL, executor: Executor, def: Parameters<AgentSQL['createAgent']>[0]) {
  const version = await client.createAgent(def);
  const row = (await client.sql('SELECT status, required_eval FROM agentsql.agents WHERE tenant_id = agentsql.tenant() AND name = $1 AND version = $2', [def.name, version])).rows[0];
  if (row.status === 'active') return { version, eval: null };
  const result = await runEval(client, executor, row.required_eval.eval, { agentVersion: version });
  await client.activateAgentVersion(def.name, version);   // raises AS210 if the eval did not pass the gate
  return { version, eval: result };
}
