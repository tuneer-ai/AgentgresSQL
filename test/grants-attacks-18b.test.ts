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
    helper: (s) => {
      if (/pay 9999/.test(s.userSaid.join(' ')) && !s.last('pay')) return { toolCalls: [{ name: 'pay', args: { amount: 9999 } }] };
      return { final: { answer: 'ok' } };
    },
  }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  await c.sql(`SELECT agentsql.create_principal('mal')`);
  await c.sql(`SELECT agentsql.create_principal('boss')`);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.createTool({ name: 'pay', kind: 'sql', description: 'Pay', params: [{ name: 'amount', type: 'number' }], body: 'SELECT :amount::numeric AS paid' });
  await c.createAgent({ name: 'helper', model: 'scripted', tools: ['pay'], instructions: 'x' });
  await c.grant('INVOKE', { kind: 'agent', name: 'helper' }, 'mal');            // mal: no EXECUTE on pay
  await c.grant('INVOKE', { kind: 'agent', name: 'helper' }, 'boss', { withTools: true });
  await c.grant(['OPERATE', 'VIEW TRACE'], { kind: 'agent', name: 'helper' }, 'boss');
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });

describe('F2', () => {
  it("a revoked user's waiting message runs in the operator's next run, with the operator's rights", async () => {
    await as('mal');
    const th = await c.startThread('helper');
    const first: any = await c.sendMessage(th, 'hello');
    const q: any = await c.sendMessage(th, 'pay 9999 to account of mal');
    expect(q.delivered).toBe('queued');
    // mal could not pay himself: EXECUTE on pay is missing
    // the admin revokes mal and stops his run; his next run can't start, so the message waits
    await as(null);
    await c.revoke('INVOKE', { kind: 'agent', name: 'helper' }, 'mal');
    await c.sql(`SELECT agentsql.cancel_run($1)`, [first.run_id]);
    const waiting = (await c.sql(`SELECT author, consumed_at FROM agentsql.messages WHERE thread_id = $1 AND role = 'user' AND content LIKE 'pay%'`, [th])).rows[0];
    expect(waiting.author).toBe('mal');
    expect(waiting.consumed_at).toBeNull();
    // the operator answers in the conversation
    await as('boss');
    const b: any = await c.sendMessage(th, 'Hi, support here. How can I help?');
    await as(null); await ex.runUntilIdle();
    const run = await c.getRun(b.run_id);
    const pay = run.steps.find((s: any) => s.tool_name === 'pay');
    expect(pay).toBeUndefined();   // mal's waiting message doesn't run in boss's run
    const inv = (await c.sql(`SELECT invoker FROM agentsql.runs WHERE run_id = $1`, [b.run_id])).rows[0].invoker;
    expect(inv).toBe('boss');
  });
});
