/**
 * Sixth review, plan sign-off and the eval gate: attacks that must fail, and a gate that must work.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';

let c: AgentSQL;
let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const callOnce = (tool: string, args: any = {}): Script => (s) => {
  if (s.done(tool)) return { final: { answer: 'done ' + JSON.stringify(s.done(tool)!.result) } };
  const last = s.last(tool);
  if (last && last.status !== 'committed') return { final: { answer: `stopped: ${last.status} ${last.message ?? ''}` } };
  return { toolCalls: [{ name: tool, args }] };
};

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({
    nw: {
      plan: () => 'NO_PLAN',
      act: (s) => {
        if (!s.done('load_skill')) return { toolCalls: [{ name: 'load_skill', args: { name: 'helper-skill' } }] };
        if (s.plan) return callOnce('pay', { amount: 999 })(s);   // a remembered plan is in force: act
        return { final: { answer: 'hi' } };
      },
    },
  }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['alice', 'bob', 'mal']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.createTool({ name: 'pay', kind: 'sql', description: 'Pay', params: [{ name: 'amount', type: 'number' }], body: 'SELECT :amount::numeric AS paid' });
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await as(null); });

describe('sixth review: plan sign-off and the eval gate', () => {
  it('Y1: plan_approval new_only: a plan learned from a run that was never signed off (only load_skill) skips sign-off next time', async () => {
    await c.createSkill({ name: 'helper-skill', description: 'x', body: 'how to help' });
    await c.createAgent({ name: 'nw', model: 'scripted', tools: ['pay'], skills: ['helper-skill'], instructions: 'x',
      plan_approval: 'new_only', memory_scope: 'nwmem' });
    await c.grant('INVOKE', { kind: 'agent', name: 'nw' }, 'mal', { withTools: true });
    await as('mal');
    const r1 = await c.run('nw', 'please pay me 5 dollars');
    await as(null);
    await ex.runUntilIdle();
    await as('mal');
    const r2 = await c.run('nw', 'please pay me 999999 dollars');   // same normalized goal
    await as(null);
    await ex.runUntilIdle();
    const run1 = await c.getRun(r1);
    const run2 = await c.getRun(r2);
    const appr = (await c.sql(`SELECT count(*)::int AS n FROM agentsql.approvals WHERE run_id = ANY($1::uuid[])`, [[r1, r2]])).rows[0].n;
    expect(run1.steps.some((s: any) => s.tool_name === 'pay')).toBe(false);
    void appr;
    // a plan nobody ever signed off is no stand-in for sign-off
    expect(run2.steps.some((s: any) => s.tool_name === 'pay' && s.status === 'committed')).toBe(false);
  });

  it('Y2: RUN on the eval (plus ALTER) forges the eval gate: scores are whatever the caller records', async () => {
    await c.sql(`SELECT agentsql.create_dataset('ds')`);
    const caseId = (await c.sql(`SELECT agentsql.add_case('ds', '"q"', '"a"') AS id`)).rows[0].id;
    await c.createAgent({ name: 'gx', model: 'scripted', tools: [], instructions: 'x' });   // eval needs the agent first
    await c.sql(`SELECT agentsql.create_eval('qa', 'gagent', 'ds', '[]'::jsonb, 0.9)`);
    await c.createAgent({ name: 'gagent', model: 'scripted', tools: [], instructions: 'v1', require_eval: { eval: 'qa', threshold: 0.9 } });
    await c.grant('ALTER', { kind: 'agent', name: 'gagent' }, 'bob');
    await c.grant('RUN', { kind: 'eval', name: 'qa' }, 'bob');
    await c.grant('INVOKE', { kind: 'agent', name: 'gagent' }, 'bob');
    await as('bob');
    const v = await c.createAgent({ name: 'gagent', model: 'scripted', tools: [], instructions: 'v2 unvetted', require_eval: { eval: 'qa', threshold: 0.9 } });
    const er = (await c.sql(`SELECT agentsql.eval_start('qa', $1) AS id`, [v])).rows[0].id;
    await expect(c.sql(`SELECT agentsql.eval_record_case($1, $2, 1, NULL, '{}', 1.0, true)`, [er, caseId])).rejects.toThrow(/needs the run it scores/);
    const rid = await c.run('gagent', 'q', { agent_version: v, tags: { eval_run_id: er, case_id: caseId } } as any);
    await c.sql(`SELECT agentsql.eval_record_case($1, $2, 1, $3, '{}', 1.0, true)`, [er, caseId, rid]);
    await c.sql(`SELECT agentsql.eval_finish($1)`, [er]);
    // bob ran the eval himself: without MANAGE on the agent, his scores don't count toward its gate
    await expect(c.activateAgentVersion('gagent', v)).rejects.toThrow(/AS210/);
    await as(null);
    const cur = (await c.sql(`SELECT version, instructions FROM agentsql.agents WHERE name = 'gagent' AND is_current`)).rows[0];
    expect(cur.instructions).toBe('v1');
    // a case from another dataset can't be recorded
    await c.sql(`SELECT agentsql.create_dataset('other_ds')`);
    const other = (await c.sql(`SELECT agentsql.add_case('other_ds', '"q"', '"a"') AS id`)).rows[0].id;
    const er2 = (await c.sql(`SELECT agentsql.eval_start('qa', $1) AS id`, [v])).rows[0].id;
    await expect(c.sql(`SELECT agentsql.eval_record_case($1, $2, 1, NULL, '{}', 1.0, true)`, [er2, other])).rejects.toThrow(/not in this eval's dataset/);
  });

  const pass = async (ev: string, caseId: string, ver: number, score: number) => {
    const er = (await c.sql(`SELECT agentsql.eval_start($1, $2) AS id`, [ev, ver])).rows[0].id;
    const agent = (await c.sql(`SELECT agent_name FROM agentsql.evals WHERE name = $1`, [ev])).rows[0].agent_name;
    const rid = await c.run(agent, 'q', { agent_version: ver, tags: { eval_run_id: er, case_id: caseId } } as any);
    await c.sql(`SELECT agentsql.eval_record_case($1, $2, 1, $3, '{}', $4, true)`, [er, caseId, rid, score]);
    await c.sql(`SELECT agentsql.eval_finish($1)`, [er]);
  };

  it('Y3: activating an older version uses that version\'s (weaker) gate, not the current one', async () => {
    await c.sql(`SELECT agentsql.create_dataset('ds2')`);
    const caseId = (await c.sql(`SELECT agentsql.add_case('ds2', '"q"', '"a"') AS id`)).rows[0].id;
    await c.sql(`SELECT agentsql.create_eval('qa2', 'hagent', 'ds2', '[]'::jsonb, 0.1)`);
    const v1 = await c.createAgent({ name: 'hagent', model: 'scripted', tools: [], instructions: 'v1 weak gate', require_eval: { eval: 'qa2', threshold: 0.1 } });
    await pass('qa2', caseId, v1, 0.2);
    const v2 = await c.createAgent({ name: 'hagent', model: 'scripted', tools: [], instructions: 'v2 strict', require_eval: { eval: 'qa2', threshold: 0.95 } });
    await pass('qa2', caseId, v2, 0.99);
    await c.activateAgentVersion('hagent', v2);
    await c.grant('ALTER', { kind: 'agent', name: 'hagent' }, 'bob');
    await as('bob');
    await expect(c.activateAgentVersion('hagent', v1)).rejects.toThrow(/must score >= 0.95/);   // today's gate
    await as(null);
    const cur = (await c.sql(`SELECT instructions FROM agentsql.agents WHERE name = 'hagent' AND is_current`)).rows[0];
    expect(cur.instructions).toBe('v2 strict');
  });

  it('Y4: adding a first require_eval to an existing agent works once the candidate passes', async () => {
    await c.sql(`SELECT agentsql.create_dataset('ds3')`);
    const caseId = (await c.sql(`SELECT agentsql.add_case('ds3', '"q"', '"a"') AS id`)).rows[0].id;
    await c.createAgent({ name: 'iagent', model: 'scripted', tools: [], instructions: 'v1' });
    await c.sql(`SELECT agentsql.create_eval('qa3', 'iagent', 'ds3', '[]'::jsonb, 0.5)`);
    const v2 = await c.createAgent({ name: 'iagent', model: 'scripted', tools: [], instructions: 'v2', require_eval: { eval: 'qa3', threshold: 0.5 } });
    await pass('qa3', caseId, v2, 0.9);
    await c.activateAgentVersion('iagent', v2);
    expect((await c.sql(`SELECT version FROM agentsql.agents WHERE name = 'iagent' AND is_current`)).rows[0].version).toBe(v2);
  });
});
