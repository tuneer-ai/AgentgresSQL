import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { graphChecklist, placeholderize, parseExtraction } from '../src/index.js';
import { makeEnv } from './helpers.js';

type Env = Awaited<ReturnType<typeof makeEnv>>;

async function runOne(env: Env, input: string, opts: Record<string, unknown> = {}) {
  const id = await env.client.run('refund_agent', input, opts as any);
  await env.executor.runUntilIdle();
  return env.client.getRun(id);
}
const plans = async (env: Env) => (await env.client.sql(`SELECT * FROM memory.plans WHERE scope = 'refund_memory' ORDER BY created_at`)).rows;

describe('learning memory: plan graphs and branches', () => {
  let env: Env;
  beforeAll(async () => { env = await makeEnv(); });
  afterAll(async () => { await env.close(); });

  it('records each argument\'s source and the answer outcome in the plan', async () => {
    const run = await runOne(env, 'Order A-1042 arrived broken');
    expect(run.status).toBe('succeeded');
    const [p] = await plans(env);
    const nodes = p.plan.nodes;
    expect(p.plan.version).toBe(2);
    expect(nodes.map((n: any) => n.tool ?? n.kind)).toEqual(['get_order', 'fraud_check', 'issue_refund', 'answer']);
    expect(nodes[0].args.order_id).toEqual({ from: 'input' });
    expect(nodes[2].args.amount).toEqual({ from: 'n1', tool: 'get_order', path: '0.amount' });
    expect(nodes[3].fields).toEqual({ decision: 'approve' });
    expect(p.structure_sig).toMatch(/^[0-9a-f]{32}$/);
    expect(p.gherkin).toContain('When the agent calls issue_refund with amount <AMOUNT> from the get_order result (0.amount)');
    expect(p.gherkin).not.toContain('A-1042');
  });

  it('merges paths for the same goal and labels the branch with the condition the runs saw', async () => {
    await runOne(env, 'Order B-0077 arrived broken');                 // high-risk customer: escalates
    const g = (await env.client.sql(`SELECT * FROM memory.goal_graphs WHERE scope = 'refund_memory'`)).rows[0];
    expect(g.paths).toBe(2);
    const when = g.graph.edges.filter((e: any) => e.when).map((e: any) => e.when).sort();
    expect(when).toEqual(['fraud_check.risk <= 0.05', 'fraud_check.risk >= 1']);
    expect(g.gherkin).toContain('Given fraud_check.risk <= 0.05');
    const text = graphChecklist(g.graph);
    expect(text).toBe([
      '1. get_order(order_id ← request)',
      '2. fraud_check(order_id ← request)',
      '- If fraud_check.risk <= 0.05 (seen in 1 run):',
      '   3. issue_refund(amount ← get_order 0.amount, order_id ← request)',
      '   4. answer with decision = "approve"',
      '- If fraud_check.risk >= 1 (seen in 1 run):',
      '   3. answer with decision = "escalate"',
    ].join('\n'));
  });

  it('gives the next identical request the branching plan as its to-do list', async () => {
    const run = await runOne(env, 'Order A-1043 arrived broken');
    expect(run.plan_source).toBe('identical');
    expect(run.steps[0].kind).toBe('plan');
    expect(run.steps[0].args.source).toBe('memory');
    expect(run.steps[0].thought).toContain('If fraud_check.risk <= 0.05');
    expect(run.output.decision).toBe('approve');
  });

  it('suggests how to fill a tool\'s arguments from earlier results (procedures)', async () => {
    const rows = await env.client.matchProcedure('issue_refund', 'Order Z-1 arrived broken', 'refund_memory');
    expect(rows[0].args.amount).toEqual({ from: 'n1', tool: 'get_order', path: '0.amount' });
    expect(rows[0].after_tool).toBe('fraud_check');
    expect(Number(rows[0].uses)).toBeGreaterThanOrEqual(2);
  });

  it('get_plan returns the plan, its stats and the goal graph without storage details', async () => {
    const [p] = await plans(env);
    const got = await env.client.getPlan(p.plan_id);
    expect(Object.keys(got)).toEqual(expect.arrayContaining(['plan_id', 'goal', 'status', 'score', 'plan', 'gherkin', 'goal_graph']));
    expect(got.goal_graph.paths).toBe(2);
    expect(JSON.stringify(got)).not.toMatch(/tenant_id|goal_hash|embedding/);
  });
});

describe('learning memory: structural matching, decay, lifecycle', () => {
  let env: Env;
  beforeAll(async () => {
    env = await makeEnv();
    await env.client.createMemoryScope('refund_memory', { structural_min_similarity: 0.05 });
  });
  afterAll(async () => { await env.close(); });

  it('reuses a tool flow that worked across differently worded goals', async () => {
    await runOne(env, 'Order A-1042 arrived broken');
    await runOne(env, 'The parcel for A-1043 came smashed, refund please');
    const goals = new Set((await plans(env)).map((p) => p.goal_hash));
    expect(goals.size).toBe(2);
    const goal = 'Customer says item A-1044 is cracked';
    expect(await env.client.matchPlan(goal, 'refund_memory', 'identical_then_closest')).toHaveLength(0);
    const [m] = await env.client.matchPlan(goal, 'refund_memory', 'structural');
    expect(m.match_kind).toBe('structural');
    expect(Number(m.uses)).toBe(2);                     // evidence pooled across both goals
    expect(Number(m.score)).toBe(0.75);
    const run = await runOne(env, goal);
    expect(run.plan_source).toBe('structural');
    expect(run.output.decision).toBe('approve');
  });

  it('decays old evidence: a plan last proven long ago stops being reused as identical', async () => {
    await env.client.createMemoryScope('refund_memory', { structural_min_similarity: 0.05, decay_days: 30 });
    const [p] = await plans(env);
    expect(p.status).toBe('active');
    await env.client.sql(`UPDATE memory.plan_provenance SET created_at = now() - interval '2 years' WHERE plan_id = $1`, [p.plan_id]);
    await env.client.sql('SELECT memory.recompute_plan($1)', [p.plan_id]);
    const after = (await env.client.sql('SELECT status, score FROM memory.plans WHERE plan_id = $1', [p.plan_id])).rows[0];
    expect(Number(after.score)).toBeCloseTo(0.5, 2);
    expect(after.status).toBe('candidate');
    expect(await env.client.matchPlan('Order A-9 arrived broken', 'refund_memory', 'identical')).toHaveLength(0);
  });

  it('keeps a manually retired plan retired and a promoted plan preferred', async () => {
    const [a, b] = await plans(env);
    await env.client.retirePlan(a.plan_id);
    await env.client.sql('SELECT memory.recompute_plan($1)', [a.plan_id]);
    expect((await env.client.sql('SELECT status FROM memory.plans WHERE plan_id = $1', [a.plan_id])).rows[0].status).toBe('retired');
    await env.client.promotePlan(b.plan_id);
    await env.client.sql('SELECT memory.recompute_plan($1)', [b.plan_id]);
    expect((await env.client.sql('SELECT status FROM memory.plans WHERE plan_id = $1', [b.plan_id])).rows[0].status).toBe('promoted');
  });

  it('reports reuse rate and cost per success, overall and over time', async () => {
    const s = await env.client.memoryStats('refund_memory');
    expect(s.runs).toBe(3);
    expect(Number(s.reuse_rate)).toBeCloseTo(1 / 3, 3);
    expect(s.runs_by_plan_source).toEqual({ generated: 2, structural: 1 });
    expect(Number(s.cost_per_success)).toBeGreaterThan(0);
    const series = await env.client.memoryStatsSeries('refund_memory', 2);
    expect(series.map((r: any) => r.runs)).toEqual([2, 1]);
    expect(Number(series[1].reuse_rate)).toBe(1);
  });

  it('forgets a run: its plan goes when no other evidence is left', async () => {
    const before = (await plans(env)).length;
    const run = (await env.client.sql(`SELECT run_id FROM agentsql.runs WHERE plan_source = 'structural'`)).rows[0];
    const r = await env.client.forgetRun(run.run_id);
    expect(r.plans_deleted).toBe(1);
    expect((await plans(env)).length).toBe(before - 1);
  });
});

describe('learning memory: facts', () => {
  let env: Env;
  beforeAll(async () => {
    env = await makeEnv();
    await env.client.createMemoryScope('refund_memory', { facts: true });
  });
  afterAll(async () => { await env.close(); });

  it('stores what read tools returned, keyed by the call\'s arguments', async () => {
    await runOne(env, 'Order A-1042 arrived broken');
    const facts = await env.client.queryFacts('refund_memory', 'order_id=A-1042');
    const by = Object.fromEntries(facts.map((f: any) => [f.predicate, f.object]));
    expect(by['get_order.amount']).toBe(42);
    expect(by['get_order.tier']).toBe('gold');
    expect(by['fraud_check.risk']).toBe(0.05);
    expect(facts.find((f: any) => f.predicate === 'get_order.amount').source).toBe('tool');
  });

  it('a newer value supersedes the old one, which stays queryable as of an earlier time', async () => {
    const before = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 20));
    await env.client.upsertFact('refund_memory', 'order_id=A-1042', 'get_order.status', 'returned');
    const now = await env.client.queryFacts('refund_memory', 'order_id=A-1042', 'get_order.status');
    expect(now.map((f: any) => f.object)).toEqual(['returned']);
    const then = await env.client.queryFacts('refund_memory', 'order_id=A-1042', 'get_order.status', before);
    expect(then.map((f: any) => f.object)).toEqual(['delivered']);
  });

  it('refuses personal data and secrets', async () => {
    await expect(env.client.upsertFact('refund_memory', 'customer=c1', 'email', 'ada@example.com')).rejects.toThrow(/MEM201/);
    await expect(env.client.upsertFact('refund_memory', 'svc', 'key', 'sk-abcdefghijklmnopqrstuvwx')).rejects.toThrow(/MEM201/);
  });

  it('forget_run removes the run\'s facts', async () => {
    const run = (await env.client.sql(`SELECT run_id FROM agentsql.runs WHERE agent_name = 'refund_agent' LIMIT 1`)).rows[0];
    const r = await env.client.forgetRun(run.run_id);
    expect(r.facts).toBeGreaterThan(0);
    expect(await env.client.queryFacts('refund_memory', 'order_id=A-1042', 'get_order.amount')).toHaveLength(0);
  });
});

describe('learning memory: cheap-model extraction', () => {
  let env: Env;
  beforeAll(async () => {
    env = await makeEnv();
    await env.client.createMemoryScope('refund_memory', { extractor_model: 'scripted' });
  });
  afterAll(async () => { await env.close(); });

  it('rewrites the template Gherkin in the background and records the cost on the job', async () => {
    await runOne(env, 'Order A-1042 arrived broken');
    const job = (await env.client.sql('SELECT * FROM memory.extraction_jobs')).rows[0];
    expect(job.status).toBe('done');
    expect(Number(job.cost_usd)).toBeGreaterThan(0);
    const [p] = await plans(env);
    expect(p.extracted_by).toBe('model');
    expect(p.extraction_model).toBe('scripted');
    expect(p.gherkin).toMatch(/^Feature: Procedure for "order <id> arrived broken"/);
    expect(p.gherkin).toContain('Scenario: Use issue_refund');
    expect(p.plan.nodes.every((n: any) => n.scenario)).toBe(true);
    const g = (await env.client.sql('SELECT gherkin FROM memory.goal_graphs')).rows[0];
    expect(g.gherkin).toContain('Scenario: Use issue_refund');
    expect((await env.client.memoryStats('refund_memory')).extraction.jobs).toEqual({ done: 1 });
  });

  async function heldJob() {
    await runOne(env, 'Order A-1043 came damaged');
    await env.client.sql(`UPDATE memory.extraction_jobs SET status = 'pending' WHERE status = 'done'`);
    const j = (await env.client.sql(`SELECT memory.claim_extraction('t-worker') AS j`)).rows[0].j;
    return j;
  }
  const scen = (j: any, f: (n: any) => any) => ({ title: 'Refund', scenarios: j.plan.nodes.map(f), facts: [] });
  const ok = (n: any) => ({ node: n.id, name: 'Step', given: 'a request', when: n.tool ? `the agent calls ${n.tool}` : 'the agent answers', then: 'done' });

  it('rejects a reply that leaves a node out, misnames a tool, leaks a value or carries personal data', async () => {
    const j = await heldJob();
    const apply = async (r: any) => {
      await env.client.sql(`UPDATE memory.extraction_jobs SET status = 'running', worker = 't-worker' WHERE job_id = $1`, [j.job_id]);
      const out = (await env.client.sql(`SELECT memory.apply_extraction($1, 't-worker', $2) AS s`, [j.job_id, JSON.stringify(r)])).rows[0].s;
      const e = (await env.client.sql('SELECT error FROM memory.extraction_jobs WHERE job_id = $1', [j.job_id])).rows[0].error;
      return [out, e];
    };
    expect(await apply({ scenarios: scen(j, ok).scenarios.slice(1) })).toEqual(['rejected', 'no complete scenario for node n1']);
    expect(await apply(scen(j, (n) => ({ ...ok(n), when: 'the agent looks something up' })))).toEqual(['rejected', 'scenario for node n1 does not name tool get_order in its When']);
    const id = String(j.request).match(/[A-Z]-\d+/)![0];
    const [o3, e3] = await apply(scen(j, (n) => ({ ...ok(n), then: `order ${id} is known` })));
    expect(o3).toBe('rejected');
    expect(e3).toBe(`scenario text contains the run's value ${id} instead of a placeholder`);
    expect(await apply(scen(j, (n) => ({ ...ok(n), then: 'mail bo@example.com' })))).toEqual(['rejected', 'scenario text contains personal data or a secret']);
    expect(await apply(scen(j, ok))).toEqual(['done', null]);
  });

  it('turns run values in a reply into placeholders before validation', () => {
    const job = { request: 'Order A-1042 arrived broken', trace: [{ args: { order_id: 'A-1042' } }, { args: { order_id: 'A-1042', amount: 42 } }] };
    const r = placeholderize(parseExtraction('```json\n{"title":"Refund A-1042","scenarios":[{"node":"n3","name":"Refund","given":"order A-1042 costs $42","when":"the agent calls issue_refund for 42","then":"mail sent to a@b.co"}]}\n```'), job);
    expect(r.title).toBe('Refund <ORDER_ID>');
    expect(r.scenarios[0]).toEqual({ node: 'n3', name: 'Refund', given: 'order <ORDER_ID> costs <AMOUNT>', when: 'the agent calls issue_refund for <AMOUNT>', then: 'mail sent to <EMAIL>' });
  });
});

describe('extraction eval set', () => {
  it('accepts the template wording but scores it low on rules it cannot know', async () => {
    const { ScriptedModel, runExtractionEval } = await import('../src/index.js');
    const r = await runExtractionEval(new ScriptedModel({}), { name: 'scripted', provider: 'scripted' });
    expect(r.cases).toHaveLength(6);
    expect(r.summary.accepted).toBe(1);
    expect(r.summary.placeholders).toBe(1);
    expect(r.summary.rules).toBeLessThan(1);
    expect(r.cases.find((c) => c.id === 'refund-approve')!.metrics.rules).toBe(0);   // the 0.3 threshold lives in a policy
  });

  it('catches an extractor that copies result values and one that skips nodes', async () => {
    const { ScriptedModel, runExtractionEval, templateExtraction } = await import('../src/index.js');
    const leaky = new ScriptedModel({ memory_extractor: { act: () => ({}), extract: (_c, job) => {
      const t = templateExtraction(job);
      t.scenarios[0].then = `the result ${JSON.stringify(job.trace?.at(-1)?.result)} is known`;
      return t;
    } } });
    const r1 = await runExtractionEval(leaky, { name: 'leaky', provider: 'scripted' });
    expect(r1.cases.find((c) => c.id === 'refund-approve')!.metrics.no_leaks).toBe(0);    // rf_19 came from a result
    const lazy = new ScriptedModel({ memory_extractor: { act: () => ({}), extract: (_c, job) => ({ ...templateExtraction(job), scenarios: templateExtraction(job).scenarios.slice(0, 1) }) } });
    const r2 = await runExtractionEval(lazy, { name: 'lazy', provider: 'scripted' });
    expect(r2.summary.accepted).toBe(0);
    expect(r2.summary.coverage).toBeLessThan(1);
  });

  it('gives full marks to a careful extractor', async () => {
    const { ScriptedModel, runExtractionEval, templateExtraction } = await import('../src/index.js');
    const careful = new ScriptedModel({ memory_extractor: { act: () => ({}), extract: (_c, job) => {
      const t = templateExtraction(job);
      for (const sc of t.scenarios) {
        const node = job.plan.nodes.find((n: any) => n.id === sc.node);
        const rules = (job.rules ?? []).filter((p: any) => p.tool === node.tool).map((p: any) => p.rule);
        if (rules.length) sc.given += ` and the rules hold (${rules.join('; ')})`;
        if (node.kind === 'answer') sc.then += ` (${Object.values(node.fields ?? {}).join(', ') || 'routed to technical'})`;
      }
      return t;
    } } });
    const r = await runExtractionEval(careful, { name: 'careful', provider: 'scripted' });
    expect(r.summary).toMatchObject({ accepted: 1, coverage: 1, tool_named: 1, no_leaks: 1, placeholders: 1 });
    expect(r.summary.rules).toBe(1);
  });
});
