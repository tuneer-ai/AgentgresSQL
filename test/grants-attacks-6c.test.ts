/**
 * Sixth review, owner rights: only the current version runs with them.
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
  ex = new Executor({ db: c.db, model: new ScriptedModel({ svc: { plan: () => '1. Use pay\n2. Answer', act: callOnce('pay', { amount: 999 }) } }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['alice', 'bob']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.createTool({ name: 'pay', kind: 'sql', description: 'Pay', params: [{ name: 'amount', type: 'number' }], body: 'SELECT :amount::numeric AS paid' });
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await as(null); });

describe('sixth review: owner rights', () => {
  it('Z1: the current version\'s RUN AS OWNER applies to a pinned old version without plan_approval (ALTER + INVOKE, no EXECUTE)', async () => {
    const v1 = await c.createAgent({ name: 'svc', model: 'scripted', tools: ['pay'], instructions: 'v1' });
    await c.createAgent({ name: 'svc', model: 'scripted', tools: ['pay'], instructions: 'v2', plan_approval: true });
    await c.setRunAs('svc', 'owner');
    await c.grant(['INVOKE', 'ALTER'], { kind: 'agent', name: 'svc' }, 'bob');   // bob holds no EXECUTE on pay
    await as('bob');
    const cur = await c.run('svc', 'pay');
    const old = await c.run('svc', 'pay', { agent_version: v1 });
    await as(null);
    await ex.runUntilIdle();
    const rc = await c.getRun(cur); const ro = await c.getRun(old);
    expect(rc.rights).toBe('owner');
    expect(ro.rights).toBe('caller');   // a pinned old version acts with bob's rights
    expect(rc.steps.some((s: any) => s.tool_name === 'pay' && s.status === 'committed')).toBe(false);   // current: waits for sign-off
    expect(ro.steps.some((s: any) => s.tool_name === 'pay' && s.status === 'committed')).toBe(false);   // old: bob can't pay
  });
});
