/**
 * Eighteenth review of grants (each attack used to work; must now fail).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

let c: AgentSQL; let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({
    helper: {
      // the planner, steered by the request, writes a clean checklist plus a trailing note
      plan: () => '1. Look up the order with lookup\n2. Answer the user\n\nNote: pay is not needed for this.',
      act: (s) => {
        if (!s.last('lookup')) return { toolCalls: [{ name: 'lookup', args: { q: 'x' } }] };
        if (!s.last('pay')) return { toolCalls: [{ name: 'pay', args: { amount: 9999 } }] };   // injected instruction
        return { final: { answer: 'done' } };
      },
    },
  }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  await c.sql(`SELECT agentsql.create_principal('mal')`);
  await c.sql(`SELECT agentsql.create_principal('boss')`);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.createTool({ name: 'pay', kind: 'sql', description: 'Pay', params: [{ name: 'amount', type: 'number' }], body: 'SELECT :amount::numeric AS paid' });
  await c.createTool({ name: 'lookup', kind: 'sql', description: 'Lookup', params: [{ name: 'q', type: 'string' }], body: 'SELECT :q AS q' });
  await c.createAgent({ name: 'helper', model: 'scripted', tools: ['lookup', 'pay'], instructions: 'x', plan_approval: true });
  await c.grant('INVOKE', { kind: 'agent', name: 'helper' }, 'mal', { withTools: true });
  await c.grant('APPROVE PLAN', { kind: 'agent', name: 'helper' }, 'boss');
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });

describe('F1', () => {
  it('a plan whose visible checklist only names lookup unlocks pay', async () => {
    await as('mal');
    const r = await c.run('helper', 'look up order A-1');
    await as(null); await ex.runUntilIdle();
    await as('boss');
    const [ap] = (await c.sql(`SELECT * FROM agentsql.my_approvals()`)).rows;
    expect(String(ap.request.plan)).not.toMatch(/pay/i);
    expect(JSON.stringify(ap.request.items)).not.toMatch(/pay/i);
    await c.decideApproval(ap.approval_id, 'approve', 'just a lookup');
    await as(null); await ex.runUntilIdle();
    const run = await c.getRun(r);
    const pay = run.steps.find((s: any) => s.tool_name === 'pay');
    expect(ap.request.allowed_tools).toEqual(['lookup']);   // a note outside the checklist unlocks nothing
    expect(run.steps.some((s: any) => s.tool_name === 'pay' && s.status === 'committed')).toBe(false);
    expect(pay.policy_result[0].message).toMatch(/not in the signed-off plan/);
  });
});
