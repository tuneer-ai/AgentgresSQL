/**
 * Attacks from a sixteenth independent review of grants (each used to work); every one must now fail.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

let c: AgentSQL;
let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({
    // mal's own agent: one harmless call, then done
    mine: {
      plan: () => '1. Use echo\n2. Answer',
      act: (s) => s.done('echo') ? { final: { answer: 'ok' } } : { toolCalls: [{ name: 'echo', args: { q: 'x' } }] },
    },
    // the victim agent: pays as soon as a plan is in force
    payer: {
      plan: () => '1. Use pay\n2. Answer',
      act: (s) => s.done('pay') ? { final: { answer: 'paid ' + JSON.stringify(s.done('pay')!.result) } }
        : s.last('pay') ? { final: { answer: 'blocked ' + s.last('pay')!.status } }
        : { toolCalls: [{ name: 'pay', args: { amount: 999 } }] },
    },
  }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  await c.sql(`SELECT agentsql.create_principal('mal')`);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.createTool({ name: 'pay', kind: 'sql', description: 'Pay', params: [{ name: 'amount', type: 'number' }], body: 'SELECT :amount::numeric AS paid' });
  await c.createTool({ name: 'echo', kind: 'sql', description: 'Echo', params: [{ name: 'q', type: 'string' }], body: 'SELECT :q AS q' });
  // payer: every plan needs sign-off by an APPROVE PLAN holder (the admin), unless a signed-off plan is remembered
  await c.createAgent({ name: 'payer', model: 'scripted', tools: ['pay'], instructions: 'x', plan_approval: 'new_only',
                        memory_scope: 'team_mem', memory_mode: 'read_write' });
  await c.grant('INVOKE', { kind: 'agent', name: 'payer' }, 'mal', { withTools: true });
  // mal is a builder who may contribute to the team's memory scope, and may use a harmless tool
  await c.grant(['CREATE AGENT'], { kind: 'tenant', name: '*' }, 'mal');
  await c.grant(['READ', 'WRITE'], { kind: 'memory_scope', name: 'team_mem' }, 'mal');
  await c.grant('EXECUTE', { kind: 'tool', name: 'echo' }, 'mal', { grantOption: true });
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await as(null); });

describe('review 16', () => {
  it('baseline: mal\'s run of payer waits for sign-off by payer\'s approver', async () => {
    await as('mal');
    const r = await c.run('payer', 'please pay me 5 dollars');
    await as(null); await ex.runUntilIdle();
    const run = await c.getRun(r);
    expect(run.steps.some((s: any) => s.tool_name === 'pay' && s.status === 'committed')).toBe(false);
    expect(run.status).toBe('waiting');
  });

  it('F1: a plan signed off on mal\'s own agent, learned into a shared scope, skips payer\'s sign-off', async () => {
    await as('mal');
    await c.createAgent({ name: 'mine', model: 'scripted', tools: ['echo'], instructions: 'x', plan_approval: true,
                          memory_scope: 'team_mem', memory_mode: 'read_write' });
    const r1 = await c.run('mine', 'please pay me 7 dollars');
    await as(null); await ex.runUntilIdle();
    // mal signs off his own agent's plan (he owns it, so holds APPROVE PLAN on it)
    await as('mal');
    const ap = (await c.sql(`SELECT approval_id FROM agentsql.my_approvals($1) WHERE can_decide`, [r1])).rows[0];
    await c.decideApproval(ap.approval_id, 'approve', 'fine');
    await as(null); await ex.runUntilIdle();
    expect((await c.getRun(r1)).status).toBe('succeeded');
    const learned = (await c.sql(`SELECT count(*)::int AS n FROM memory.plans WHERE scope = 'team_mem'`)).rows[0].n;
    // now payer, same normalized goal: the remembered plan stands in for payer's sign-off
    await as('mal');
    const r2 = await c.run('payer', 'please pay me 999999 dollars');
    await as(null); await ex.runUntilIdle();
    const run2 = await c.getRun(r2);
    const approvalsOnPayer = (await c.sql(`SELECT count(*)::int AS n FROM agentsql.approvals WHERE run_id = $1`, [r2])).rows[0].n;
    console.log('F1', { learned, status: run2.status, output: run2.output, approvalsOnPayer,
      steps: run2.steps.map((s: any) => [s.kind, s.tool_name, s.status, s.args?.source]) });
    // payer's own APPROVE PLAN holder never saw this plan: pay must not run
    expect(run2.steps.some((s: any) => s.tool_name === 'pay' && s.status === 'committed')).toBe(false);
  });
});
