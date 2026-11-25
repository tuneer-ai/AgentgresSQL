import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type ScriptSet } from '../src/models.js';
import { openTestDb } from './helpers.js';

let client: AgentSQL;
beforeAll(async () => {
  client = await openTestDb();
  await client.createModel('scripted', 'scripted');
  await client.createModel('reviewer', 'scripted', { name: 'reviewer-model' });
  await client.createTool({ name: 'lookup', kind: 'sql', description: 'Look a value up', params: [{ name: 'q', type: 'string' }], body: `SELECT :q AS q, 42 AS value` });
  await client.createTool({ name: 'flaky', kind: 'sql', description: 'An API that is down', params: [{ name: 'q', type: 'string' }], body: `SELECT 1 / 0 AS boom, :q AS q` });
}, 60000);
afterAll(async () => { await client.close(); });

const answer = { type: 'object', properties: { answer: { type: 'string' }, total: { type: 'number' } }, required: ['answer'] };
const pendingApproval = async (run: string) =>
  (await client.sql(`SELECT approval_id, request FROM agentsql.approvals WHERE run_id = $1 AND status = 'pending'`, [run])).rows[0];
const decide = (id: string, d: 'approve' | 'deny', reason: string) =>
  client.sql('SELECT agentsql.decide_approval($1, $2, $3, $4)', [id, d, reason, 'lead@acme']);
const plansOf = (run: any) => run.steps.filter((s: any) => s.kind === 'plan');

describe('living to-do list', () => {
  it('starts from a plan, then the agent updates its to-do list as work changes', async () => {
    await client.createAgent({ name: 'todo_agent', model: 'scripted', tools: ['lookup'], instructions: 'Work through your list.',
      plan_first: true, output_schema: answer });
    const seen: string[][] = [];
    const script: ScriptSet = {
      plan: () => '1. Look up A\n2. Look up B\n3. Answer',
      act: (c) => {
        seen.push(c.todo.map((t) => `${t.status}:${t.task}`));
        if (!c.done('lookup')) return { toolCalls: [
          { name: 'update_plan', args: { items: [{ task: 'Look up A', status: 'in_progress' }, { task: 'Look up B', status: 'pending' }, { task: 'Answer', status: 'pending' }] } },
          { name: 'lookup', args: { q: 'A' } }] };
        if (c.steps.filter((s) => s.tool === 'lookup').length === 1) return { toolCalls: [
          // A's result shows B is not needed but C is: the plan changes
          { name: 'update_plan', args: { note: 'A made B unnecessary; C is needed', items: [
            { task: 'Look up A', status: 'done' }, { task: 'Look up B', status: 'dropped' }, { task: 'Look up C', status: 'in_progress' }, { task: 'Answer', status: 'pending' }] } },
          { name: 'lookup', args: { q: 'C' } }] };
        return { final: { answer: 'A and C' } };
      },
    };
    const ex = new Executor({ db: client.db, model: new ScriptedModel({ todo_agent: script }) });
    const id = await client.run('todo_agent', 'Find the answer');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    const plans = plansOf(run);
    expect(plans.map((p: any) => p.args.source)).toEqual(['model', 'agent', 'agent']);
    expect(plans.at(-1).args.note).toBe('A made B unnecessary; C is needed');
    expect(plans.at(-1).thought).toBe('[x] Look up A\n[-] Look up B\n[~] Look up C\n[ ] Answer');
    expect(seen[0]).toEqual(['pending:Look up A', 'pending:Look up B', 'pending:Answer']);
    expect(seen.at(-1)).toEqual(['done:Look up A', 'dropped:Look up B', 'in_progress:Look up C', 'pending:Answer']);
    expect(run.steps.filter((s: any) => s.tool_name === 'update_plan' && s.status === 'committed')).toHaveLength(2);
  });

  it('only agents that keep a plan can call update_plan', async () => {
    await client.createAgent({ name: 'no_plan_agent', model: 'scripted', tools: ['lookup'], instructions: 'x' });
    const ex = new Executor({ db: client.db, model: new ScriptedModel({
      no_plan_agent: (c) => c.steps.some((s) => s.tool === 'update_plan') ? { final: { answer: 'ok' } }
        : { toolCalls: [{ name: 'update_plan', args: { items: [{ task: 'x', status: 'pending' }] } }] },
    }) });
    const id = await client.run('no_plan_agent', 'go');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    const s = run.steps.find((x: any) => x.tool_name === 'update_plan');
    expect(s.status).toBe('blocked');
    expect(s.policy_result[0].message).toMatch(/does not keep a plan/);
  });
});

describe('plan sign-off', () => {
  it('waits for approval before acting, rewrites a rejected plan, then runs the approved one', async () => {
    await client.createAgent({ name: 'signoff_agent', model: 'scripted', tools: ['lookup'], instructions: 'Do the task.',
      plan_approval: true, plan_approver_role: 'ops', output_schema: answer });
    const script: ScriptSet = {
      plan: (_c, feedback) => feedback ? '1. Use lookup for the staging value\n2. Answer' : '1. Use lookup for the production value\n2. Answer',
      act: (c) => c.done('lookup') ? { final: { answer: `used ${c.done('lookup')!.args.q}` } } : { toolCalls: [{ name: 'lookup', args: { q: c.ownPlan!.includes('staging') ? 'staging' : 'production' } }] },
    };
    const ex = new Executor({ db: client.db, model: new ScriptedModel({ signoff_agent: script }) });
    const id = await client.run('signoff_agent', 'Check the value');
    await ex.runUntilIdle();

    let run = await client.getRun(id);
    expect(run.status).toBe('waiting');
    expect(run.steps.some((s: any) => s.kind === 'tool')).toBe(false);   // nothing ran before sign-off
    let ap = await pendingApproval(id);
    expect(ap.request.plan).toContain('production');
    await decide(ap.approval_id, 'deny', 'Use staging, not production');

    await ex.runUntilIdle();
    run = await client.getRun(id);
    expect(run.status).toBe('waiting');
    ap = await pendingApproval(id);
    expect(ap.request.plan).toContain('staging');
    await decide(ap.approval_id, 'approve', 'Looks right');

    await ex.runUntilIdle();
    run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output.answer).toBe('used staging');
    const plans = plansOf(run);
    expect(plans.map((p: any) => p.status)).toEqual(['blocked', 'committed']);
    expect(plans[0].policy_result[0].message).toBe('Plan rejected: Use staging, not production');
    expect(plans[1].args.revision).toBe(1);
    expect(plans[1].policy_result[0].message).toBe('Approved by lead@acme: Looks right');
  });

  it('fails the run after too many rejected plans', async () => {
    await client.createAgent({ name: 'rejected_agent', model: 'scripted', tools: ['lookup'], instructions: 'x', plan_approval: true, max_plan_revisions: 2 });
    const ex = new Executor({ db: client.db, model: new ScriptedModel({ rejected_agent: { plan: () => '1. Do it with lookup', act: () => ({ final: { answer: 'x' } }) } }) });
    const id = await client.run('rejected_agent', 'go');
    for (let i = 0; i < 2; i++) {
      await ex.runUntilIdle();
      await decide((await pendingApproval(id)).approval_id, 'deny', 'no');
    }
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('failed');
    expect(run.status_reason).toBe('plan rejected 2 times');
  });
});

describe('plan sign-off for requests that need no tools', () => {
  it('answers a greeting directly, with no plan and no sign-off', async () => {
    await client.createAgent({ name: 'chatty_signoff', model: 'scripted', tools: ['lookup'], instructions: 'Help with lookups.', plan_approval: true, output_schema: answer });
    const asked: (string | undefined)[] = [];
    const ex = new Executor({ db: client.db, model: new ScriptedModel({ chatty_signoff: {
      plan: (_c, input) => { asked.push(input); return 'NO_PLAN'; },
      act: () => ({ final: { answer: 'Hi! What should I look up?' } }),
    } }) });
    const id = await client.run('chatty_signoff', 'how are you');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(asked[0]).toBeUndefined();   // no feedback on a first plan
    expect(plansOf(run)).toHaveLength(0);
    expect(run.steps.find((s: any) => s.kind === 'note')?.args.plan).toBe('none');
    expect(await pendingApproval(id)).toBeUndefined();
  });

  it('treats a sign-off plan that uses no tools as no plan, and answers', async () => {
    await client.createAgent({ name: 'offtopic_signoff', model: 'scripted', tools: ['lookup'], instructions: 'Help with lookups.', plan_approval: true, output_schema: answer });
    const ex = new Executor({ db: client.db, model: new ScriptedModel({ offtopic_signoff: {
      plan: () => '1. Recognize this is a general knowledge question\n2. Answer it directly',
      act: () => ({ final: { answer: 'I only help with lookups.' } }),
    } }) });
    const id = await client.run('offtopic_signoff', 'Who is the president of the United States?');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(await pendingApproval(id)).toBeUndefined();
    expect(run.steps.find((s: any) => s.kind === 'note')?.args).toMatchObject({ plan: 'none', planner: expect.stringContaining('general knowledge') });
  });

  it('makes an agent that skipped planning write a plan and wait for sign-off before it uses a tool', async () => {
    await client.createAgent({ name: 'sneaky_signoff', model: 'scripted', tools: ['lookup'], instructions: 'x', plan_approval: true, output_schema: answer });
    const asked: (string | undefined)[] = [];
    const ex = new Executor({ db: client.db, model: new ScriptedModel({ sneaky_signoff: {
      plan: (_c, input) => { asked.push(input); return asked.length === 1 ? 'NO_PLAN' : '1. Call lookup for the value\n2. Answer'; },
      act: (c) => c.done('lookup') ? { final: { answer: 'done' } } : { toolCalls: [{ name: 'lookup', args: { q: 'x' } }] },
    } }) });
    const id = await client.run('sneaky_signoff', 'Look up x');
    await ex.runUntilIdle();
    let run = await client.getRun(id);
    expect(run.status).toBe('waiting');
    const blocked = run.steps.find((s: any) => s.tool_name === 'lookup' && s.status === 'blocked');
    expect(blocked.policy_result[0].message).toMatch(/needs a signed-off plan/);
    expect(asked[1]).toMatch(/needs tools/);   // the second time, skipping is not offered
    await decide((await pendingApproval(id)).approval_id, 'approve', 'ok');
    await ex.runUntilIdle();
    run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.steps.some((s: any) => s.tool_name === 'lookup' && s.status === 'committed')).toBe(true);
  });
});

describe('checking throughout the run', () => {
  it('reviews progress after a failure and steers the agent to a new approach', async () => {
    await client.createAgent({ name: 'steered_agent', model: 'scripted', tools: ['lookup', 'flaky'], instructions: 'Find the value.',
      plan_first: true, review_on_error: true, reviewer_model: 'reviewer', output_schema: answer });
    const reviewers: (string | null)[] = [];
    const script: ScriptSet = {
      plan: () => '1. Call flaky\n2. Answer',
      act: (c) => {
        if (!c.last('flaky')) return { toolCalls: [{ name: 'flaky', args: { q: 'v' } }] };
        if (c.revision && !c.done('lookup')) return { toolCalls: [{ name: 'lookup', args: { q: 'v' } }] };
        if (c.done('lookup')) return { final: { answer: `value ${c.done('lookup')!.result[0].value}` } };
        return { toolCalls: [{ name: 'flaky', args: { q: 'v' } }] };   // without the review it would retry forever
      },
      progress: (c) => {
        reviewers.push(c.model);
        return c.last('flaky')?.status === 'failed'
          ? { verdict: 'adjust', reason: 'flaky is failing; use lookup instead.', plan: ['Call lookup', 'Answer'] }
          : { verdict: 'continue', reason: 'ok' };
      },
    };
    const ex = new Executor({ db: client.db, model: new ScriptedModel({ steered_agent: script }) });
    const id = await client.run('steered_agent', 'What is the value?');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output.answer).toBe('value 42');
    const review = run.steps.find((s: any) => s.kind === 'check' && s.args.phase === 'progress');
    expect(review.args).toMatchObject({ verdict: 'adjust', trigger: 'error' });
    expect(reviewers).toEqual(['reviewer']);   // a different model reviewed the work
    expect(plansOf(run).at(-1)).toMatchObject({ thought: '[ ] Call lookup\n[ ] Answer' });
    expect(plansOf(run).at(-1).args.source).toBe('review');
    expect(run.steps.filter((s: any) => s.tool_name === 'flaky')).toHaveLength(1);
  });

  it('reviews progress every N turns', async () => {
    await client.createAgent({ name: 'interval_agent', model: 'scripted', tools: ['lookup'], instructions: 'x', review_every: 2 });
    const ex = new Executor({ db: client.db, model: new ScriptedModel({ interval_agent: {
      act: (c) => c.steps.filter((s) => s.tool === 'lookup').length < 5 ? { toolCalls: [{ name: 'lookup', args: { q: 'x' } }] } : { final: { answer: 'done' } },
    } }) });
    const id = await client.run('interval_agent', 'go');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    const reviews = run.steps.filter((s: any) => s.kind === 'check' && s.args.phase === 'progress');
    expect(reviews).toHaveLength(2);   // after turns 2 and 4
    expect(reviews.every((r: any) => r.args.verdict === 'continue' && r.args.trigger === 'interval')).toBe(true);
  });

  it('runs test-like checks on the answer and sends failures back to the agent', async () => {
    await client.createAgent({ name: 'tested_agent', model: 'scripted', tools: ['lookup'], instructions: 'Report the total.',
      output_schema: answer, checks: [
        { name: 'total_matches_lookup', sql: `(:output->>'total')::numeric = 42`, message: 'total must equal the looked-up value (42)' },
        { name: 'mentions_source', code: `output.answer.includes('lookup') || 'say where the number came from'` },
      ] });
    const ex = new Executor({ db: client.db, model: new ScriptedModel({ tested_agent: (c) => {
      if (!c.done('lookup')) return { toolCalls: [{ name: 'lookup', args: { q: 'total' } }] };
      return c.revision ? { final: { answer: 'From lookup: 42', total: 42 } } : { final: { answer: 'About 40', total: 40 } };
    } }) });
    const id = await client.run('tested_agent', 'What is the total?');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status, JSON.stringify([run.status_reason, run.steps.map((s: any) => [s.kind, s.thought, s.error])])).toBe('succeeded');
    expect(run.output.total).toBe(42);
    const checks = run.steps.filter((s: any) => s.kind === 'check');
    expect(checks.map((c: any) => c.args.verdict)).toEqual(['revise', 'approve']);
    expect(checks[0].thought).toBe('total_matches_lookup: total must equal the looked-up value (42); mentions_source: say where the number came from');
  });

  it('fails the run when checks keep failing, and checks cannot write', async () => {
    await client.createAgent({ name: 'stubborn_agent', model: 'scripted', tools: [], instructions: 'x', max_revisions: 1, checks: [
      { name: 'writes', sql: `(SELECT agentsql.create_budget('w', 'tenant', NULL, 1, 'day')) IS NULL` },
    ] });
    const ex = new Executor({ db: client.db, model: new ScriptedModel({ stubborn_agent: () => ({ final: { answer: 'same' } }) }) });
    const id = await client.run('stubborn_agent', 'go');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('failed');
    expect(run.status_reason).toMatch(/output checks still failing after 1 revision: writes: error: .*read-only/);
  });

  it('uses a separate reviewer model for the final self-check', async () => {
    await client.createAgent({ name: 'reviewed_agent', model: 'scripted', tools: [], instructions: 'x', self_check: true, reviewer_model: 'reviewer' });
    let reviewer: string | null = null;
    const ex = new Executor({ db: client.db, model: new ScriptedModel({ reviewed_agent: {
      act: () => ({ final: { answer: 'ok' } }),
      review: (c) => { reviewer = c.model; return { verdict: 'approve', reason: 'fine' }; },
    } }) });
    const id = await client.run('reviewed_agent', 'go');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(reviewer).toBe('reviewer');
    expect(run.steps.find((s: any) => s.kind === 'check').args.reviewer).toBe('reviewer');
  });
});
