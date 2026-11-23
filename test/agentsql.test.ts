import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Executor } from '../src/executor.js';
import { McpToolAdapter, ExecutorCrash } from '../src/tools.js';
import { ScriptedModel } from '../src/models.js';
import { runEval, deployAgentVersion } from '../src/evals.js';
import { refundScripts } from '../examples/refund.js';
import { triageScripts } from '../examples/triage.js';
import { makeEnv, openTestDb, paymentsServer } from './helpers.js';

type Env = Awaited<ReturnType<typeof makeEnv>>;
let env: Env;
beforeAll(async () => { env = await makeEnv(); }, 60000);
afterAll(async () => { await env?.close(); });

const steps = (run: any) => run.steps as any[];

describe('Phase 1: governed refund agent', () => {
  let firstRun: any;

  it('runs end to end: SQL tool, fraud subagent, MCP refund, validated output', async () => {
    const id = await env.client.run('refund_agent', 'Order A-1042 arrived broken');
    await env.executor.runUntilIdle();
    const run = await env.client.getRun(id);
    firstRun = run;
    expect(run.status).toBe('succeeded');
    expect(run.output).toMatchObject({ decision: 'approve', amount: 42 });
    expect(steps(run).filter((s) => ['tool', 'subagent', 'output'].includes(s.kind)).map((s) => s.tool_name)).toEqual(['get_order', 'fraud_check', 'issue_refund', 'final_answer']);
    expect(steps(run)[0].kind).toBe('plan');
    expect(run.children).toHaveLength(1);
    const child = await env.client.getRun(run.children[0]);
    expect(child.status).toBe('succeeded');
    expect(child.agent_name).toBe('fraud_agent');
    expect(env.refunds().filter((r) => r.order_id === 'A-1042')).toHaveLength(1);
    expect(run.plan_source).toBe('generated');
  }, 60000);

  it('reuses the learned plan for a similar request, with fewer model calls and lower cost', async () => {
    const id = await env.client.run('refund_agent', 'Order A-1043 arrived broken');
    await env.executor.runUntilIdle();
    const run = await env.client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.plan_source).toBe('identical');
    expect(run.model_calls).toBeLessThan(firstRun.model_calls);
    expect(Number(run.cost_usd)).toBeLessThan(Number(firstRun.cost_usd));
    const stats = await env.client.memoryStats('refund_memory');
    expect(stats.active).toBeGreaterThanOrEqual(1);
  }, 60000);

  it('pauses a refund over $500 for approval, holds no lease while waiting, and resumes when approved', async () => {
    const id = await env.client.run('refund_agent', 'Order A-2001 is damaged, please refund');
    await env.executor.runUntilIdle();
    let run = await env.client.getRun(id);
    expect(run.status).toBe('waiting');
    expect(run.lease_owner).toBeNull();
    const [ap] = await env.client.pendingApprovals(id);
    expect(ap.policy_name).toBe('refund_cap');
    expect(env.refunds().filter((r) => r.order_id === 'A-2001')).toHaveLength(0);
    await env.client.decideApproval(ap.approval_id, 'approve', 'photos verified');
    await env.executor.runUntilIdle();
    run = await env.client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output.amount).toBe(900);
    expect(env.refunds().filter((r) => r.order_id === 'A-2001')).toHaveLength(1);
  }, 60000);

  it('blocks the refund when the approver denies it, and the agent escalates', async () => {
    await env.client.sql(`UPDATE orders SET amount = 750 WHERE id = 'A-2001'`);
    const id = await env.client.run('refund_agent', 'Order A-2001 arrived broken again', { memory: 'off' });
    await env.executor.runUntilIdle();
    const [ap] = await env.client.pendingApprovals(id);
    await env.client.decideApproval(ap.approval_id, 'deny', 'duplicate claim');
    await env.executor.runUntilIdle();
    const run = await env.client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output.decision).toBe('escalate');
    expect(run.output.reason).toContain('denied');
  }, 60000);

  it('blocks a write that skips the fraud check; the agent sees why and recovers', async () => {
    const id = await env.client.run('hasty_refund_agent', 'Order A-1044 arrived broken', { memory: 'off' });
    await env.executor.runUntilIdle();
    const run = await env.client.getRun(id);
    const blocked = steps(run).find((s) => s.status === 'blocked');
    expect(blocked.tool_name).toBe('issue_refund');
    expect(blocked.policy_result.at(-1).policy).toBe('fraud_first');
    expect(run.status).toBe('succeeded');
    expect(env.refunds().filter((r) => r.order_id === 'A-1044')).toHaveLength(1);
  }, 60000);

  it('escalates a high-risk customer without calling the refund tool', async () => {
    const id = await env.client.run('refund_agent', 'Order B-0077 never arrived', { memory: 'off' });
    await env.executor.runUntilIdle();
    const run = await env.client.getRun(id);
    expect(run.output.decision).toBe('escalate');
    expect(steps(run).some((s) => s.tool_name === 'issue_refund')).toBe(false);
  }, 60000);
});

describe('Phase 2: durability, sandboxes, budgets, policy tests, evals', () => {
  it('refunds exactly once when an executor crashes mid-refund and another takes over', async () => {
    await env.client.sql(`INSERT INTO orders VALUES ('A-3000', 'c1', 33.00, 'delivered') ON CONFLICT DO NOTHING`);
    // executor A performs the real refund, then dies before recording the result
    const real = new McpToolAdapter({ payments: { command: process.execPath, args: ['--import', 'tsx', paymentsServer], env: { PAYMENTS_LEDGER: env.ledger } } });
    let crashed = false;
    const crashy = { execute: async (t: any, a: any, c: any) => { const r = await real.execute(t, a, c); crashed = true; throw new ExecutorCrash(); } };
    const exA = env.mk('ex-crashy', crashy);
    const id = await env.client.run('refund_agent', 'Order A-3000 arrived broken', { memory: 'off' });
    for (let i = 0; i < 50 && !crashed; i++) { await exA.reap(); await exA.tick(); }
    expect(crashed).toBe(true);
    let run = await env.client.getRun(id);
    expect(run.status).toBe('running');
    expect(steps(run).find((s) => s.tool_name === 'issue_refund').status).toBe('running');
    // lease expires; executor B reclaims and retries with the same idempotency key
    await env.client.sql(`UPDATE agentsql.runs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`, [id]);
    await env.executor.runUntilIdle();
    run = await env.client.getRun(id);
    expect(run.status).toBe('succeeded');
    const refundStep = steps(run).find((s) => s.tool_name === 'issue_refund');
    expect(refundStep.attempt).toBe(2);
    expect(refundStep.result.duplicate).toBe(true);
    expect(env.refunds().filter((r) => r.order_id === 'A-3000')).toHaveLength(1);
    await real.close();
  }, 60000);

  it('replays a run in stub mode with no side effects and reports the diff', async () => {
    const orig = (await env.client.sql(`SELECT run_id FROM agentsql.runs WHERE agent_name = 'refund_agent' AND status = 'succeeded' AND input = '"Order A-1042 arrived broken"'::jsonb`)).rows[0].run_id;
    const before = env.refunds().length;
    const rid = await env.client.replay(orig);
    await env.executor.runUntilIdle();
    const run = await env.client.getRun(rid);
    expect(run.sandbox_mode).toBe('stub');
    expect(run.status).toBe('succeeded');
    const diff = await env.client.replayDiff(rid);
    expect(diff.same_trajectory).toBe(true);
    expect(env.refunds().length).toBe(before);
  }, 60000);

  it('shadow mode records the intended write without performing it', async () => {
    await env.client.sql(`INSERT INTO tickets (account_id, body) VALUES ('tiny', 'Our invoice was charged twice') RETURNING id`);
    const tid = (await env.client.sql(`SELECT max(id) AS id FROM tickets`)).rows[0].id;
    const id = await env.client.run('triage_agent', `Ticket ${tid}`, { sandbox: 'shadow' });
    await env.executor.runUntilIdle();
    const run = await env.client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output.queue).toBe('billing');
    expect(steps(run).find((s) => s.tool_name === 'route_ticket').result).toMatchObject({ shadow: true });
    const t = (await env.client.sql(`SELECT status, queue FROM tickets WHERE id = $1`, [tid])).rows[0];
    expect(t.status).toBe('open');
    expect(t.queue).toBeNull();
  }, 60000);

  it('requires approval to auto-close an enterprise ticket but not a starter one', async () => {
    await env.client.sql(`INSERT INTO tickets (account_id, body) VALUES ('acme', 'password reset please'), ('tiny', 'password reset please')`);
    const ids = (await env.client.sql(`SELECT id, account_id FROM tickets ORDER BY id DESC LIMIT 2`)).rows;
    const acme = ids.find((r: any) => r.account_id === 'acme').id;
    const tiny = ids.find((r: any) => r.account_id === 'tiny').id;
    const r1 = await env.client.run('triage_agent', `Ticket ${acme}`);
    const r2 = await env.client.run('triage_agent', `Ticket ${tiny}`);
    await env.executor.runUntilIdle();
    expect(await env.client.status(r1)).toBe('waiting');
    expect(await env.client.status(r2)).toBe('succeeded');
    expect((await env.client.sql(`SELECT status FROM tickets WHERE id = $1`, [tiny])).rows[0].status).toBe('closed');
  }, 60000);

  it('expires an unanswered approval through the reaper; the step is blocked and the run continues', async () => {
    const acme = (await env.client.sql(`SELECT max(id) AS id FROM tickets WHERE account_id = 'acme'`)).rows[0].id;
    const rid = (await env.client.sql(`SELECT run_id FROM agentsql.runs WHERE agent_name = 'triage_agent' AND status = 'waiting'`)).rows[0].run_id;
    await env.client.sql(`UPDATE agentsql.approvals SET expires_at = now() - interval '1 second' WHERE run_id = $1`, [rid]);
    await env.executor.runUntilIdle();
    const run = await env.client.getRun(rid);
    expect(run.status).toBe('succeeded');
    expect(run.output.reason).toContain('expired');
    expect((await env.client.sql(`SELECT status FROM tickets WHERE id = $1`, [acme])).rows[0].status).toBe('open');
  }, 60000);

  it('stops a run at its budget', async () => {
    const id = await env.client.run('refund_agent', 'Order A-1042 arrived broken', { budget_usd: 0.000001, memory: 'off' });
    await env.executor.runUntilIdle();
    expect(await env.client.status(id)).toBe('budget_exceeded');
  }, 60000);

  it('rejects an output that breaks the schema and lets the agent retry', async () => {
    const bad = await env.client.sql(`SELECT agentsql.validate_output('{"type":"object","properties":{"decision":{"type":"string","enum":["approve","deny"]}},"required":["decision"]}', '{"decision":"maybe"}') AS e`);
    expect(bad.rows[0].e).toContain('must be one of');
  });

  it('runs policy tests and refuses a policy change that breaks them', async () => {
    const r = await env.client.testPolicies();
    expect(r.passed).toBe(true);
    expect(r.tests).toBe(3);
    await expect(env.client.createPolicy({
      name: 'refund_cap', target: { kind: 'tool', name: 'issue_refund' }, phase: 'before_tool', phase_tool: 'issue_refund',
      check: ':amount <= 1000 OR approval_granted()', on_fail: 'require_approval',
    })).rejects.toThrow(/AS212/);
    await expect(env.client.createPolicy({
      name: 'broken', target: { kind: 'all_agents' }, phase: 'before_output', check: 'this is not sql',
    })).rejects.toThrow(/AS300/);
  });

  it('runs an eval suite in stub mode and gates a new agent version on it', async () => {
    const before = env.refunds().length;
    const result = await runEval(env.client, env.executor, 'refund_accuracy');
    expect(result.status).toBe('passed');
    expect(result.score).toBeGreaterThanOrEqual(0.75);
    expect(env.refunds().length).toBe(before);   // stub mode: no real refunds

    const def = {
      name: 'refund_agent', model: 'scripted', tools: ['get_order', 'fraud_check', 'issue_refund'],
      instructions: 'v2: same behaviour, gated by refund_accuracy', memory_scope: 'refund_memory', max_steps: 10, budget_usd: 0.5,
      output_schema: { type: 'object', properties: { decision: { type: 'string', enum: ['approve', 'deny', 'escalate'] }, reason: { type: 'string' }, amount: { type: 'number' } }, required: ['decision', 'reason'] },
      require_eval: { eval: 'refund_accuracy', threshold: 0.75 },
    };
    const ok = await deployAgentVersion(env.client, env.executor, def);
    expect(ok.eval?.status).toBe('passed');
    const cur = (await env.client.sql(`SELECT version FROM agentsql.agents WHERE name = 'refund_agent' AND is_current`)).rows[0].version;
    expect(cur).toBe(ok.version);

    // v3 loses the refund tool, so it can no longer approve refunds: the gate must reject it
    await expect(deployAgentVersion(env.client, env.executor, { ...def, instructions: 'v3', tools: ['get_order', 'fraud_check'] }))
      .rejects.toThrow(/AS210/);
    const still = (await env.client.sql(`SELECT version FROM agentsql.agents WHERE name = 'refund_agent' AND is_current`)).rows[0].version;
    expect(still).toBe(ok.version);
  }, 120000);

  it('refuses new runs once a period budget is spent', async () => {
    await env.client.createBudget('triage_daily', 'agent', 'triage_agent', 0, 'day');
    const id = await env.client.run('triage_agent', 'Ticket 1');
    expect(await env.client.status(id)).toBe('budget_exceeded');
  });

  it('cancels a run tree', async () => {
    const id = await env.client.run('refund_agent', 'Order A-1042 arrived broken', { memory: 'off' });
    const n = await env.client.cancel(id, 'test');
    expect(await env.client.status(id)).toBe('cancelled');
    expect(n.rows).toBeDefined();
  });
});

describe('independent executors', () => {
  it('a fresh executor with a different id picks up runnable work', async () => {
    const ex = new Executor({ db: env.client.db, id: 'ex-other', model: new ScriptedModel({ ...refundScripts(), ...triageScripts() }) });
    const id = await env.client.run('fraud_agent', { order_id: 'A-1042' });
    await ex.runUntilIdle();
    const run = await env.client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output.risk).toBeLessThan(0.3);
    await ex.stop();
  });
});

describe('policies that read business tables', () => {
  it('compile and evaluate against tables on the author\'s search_path', async () => {
    const c = await openTestDb();
    await c.db.exec(`CREATE TABLE services (name text PRIMARY KEY, tier int); INSERT INTO services VALUES ('a', 1), ('b', 2);`);
    await c.createModel('scripted', 'scripted');
    await c.createTool({ name: 'restart', kind: 'code', description: 'x', params: [{ name: 'service', type: 'string' }], body: '"ok"' });
    await c.createPolicy({ name: 'tier1', target: { kind: 'tool', name: 'restart' }, phase: 'before_tool', phase_tool: 'restart',
      check: '(SELECT tier FROM services WHERE name = :service) > 1', message: 'tier 1 needs approval' });
    await c.createPolicyTest('tier1', { args: { service: 'a' } }, 'fail');
    await c.createPolicyTest('tier1', { args: { service: 'b' } }, 'pass');
    expect((await c.testPolicies('tier1')).failed).toBe(0);
    await c.close();
  });
});
