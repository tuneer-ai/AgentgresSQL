/**
 * Attacks from a ninth independent review of grants (each used to work); every one must now fail.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

let c: AgentSQL;
let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const tenant = async (t: string | null) => { await c.sql(`SELECT set_config('agentsql.tenant_id', $1, false)`, [t ?? '']); };

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({
    bot: () => ({ final: { answer: 'ok' } }),
    mem2: (st: any) => st.done('lookup2') ? { final: { answer: 'ok' } } : { toolCalls: [{ name: 'lookup2', args: { q: 'x' } }] },
  }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['alice', 'mal', 'leaver']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.createAgent({ name: 'bot', model: 'scripted', tools: [], instructions: 'x' });
  for (const p of ['alice', 'mal']) await c.grant('INVOKE', { kind: 'agent', name: 'bot' }, p);
  await c.grant(['INVOKE', 'OPERATE', 'VIEW TRACE'], { kind: 'agent', name: 'bot' }, 'leaver');
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await tenant(null); await as(null); });

describe('ninth review: a thread that can\'t continue doesn\'t stall the runtime', () => {
  it('F1, F4: a thread\'s options are checked when they are given', async () => {
    await as('mal');
    await expect(c.startThread('bot', 't', { sandbox: 'bogus' })).rejects.toThrow(/sandbox mode "bogus"/);
    await expect(c.startThread('bot', 't', { priority: 'nope' })).rejects.toThrow(/priority "nope"/);
    await as(null);
  });

  it('F1b: a waiting message that can no longer start a run leaves the run\'s end, and the reaper, alone', async () => {
    // someone else's run whose lease has expired: the reaper must still hand it back
    await as('alice');
    const victim = await c.run('bot', 'alice work');
    await as(null);
    await c.sql(`UPDATE agentsql.runs SET status = 'running', lease_owner = 'dead', lease_expires_at = now() - interval '1 minute' WHERE run_id = $1`, [victim]);
    // a message waits in a thread for its writer, who then loses INVOKE
    await as('alice');
    const th = await c.startThread('bot', 'shared');
    const first = await c.sendMessage(th, 'one');
    await as(null);
    await c.grant('VIEW TRACE', { kind: 'agent', name: 'bot' }, 'leaver');
    await c.sql(`UPDATE agentsql.threads SET created_by = 'leaver' WHERE thread_id = $1`, [th]);   // a shared thread
    await c.sql(`SELECT set_config('agentsql.internal', '1', false)`);
    await c.sql(`SELECT agentsql.post_message($1, 'user', 'two', NULL, '{}', 'leaver')`, [th]);
    await c.sql(`SELECT set_config('agentsql.internal', '', false)`);
    await c.revoke('INVOKE', { kind: 'agent', name: 'bot' }, 'leaver');
    // alice ends her run while leaver's message waits: the next run can't start for leaver, and that
    // must not undo the cancellation
    await as('alice');
    await c.sql(`SELECT agentsql.cancel_run($1)`, [first.run_id]);
    await as(null);
    expect((await c.getRun(first.run_id)).status).toBe('cancelled');
    const msgs = (await c.sql(`SELECT role, content, consumed_at FROM agentsql.messages WHERE thread_id = $1 ORDER BY seq`, [th])).rows;
    expect(msgs.some((m: any) => m.role === 'system' && /Could not start the next run/.test(m.content))).toBe(true);
    expect(msgs.find((m: any) => m.content === 'two').consumed_at).toBeNull();   // still waiting
    await ex.runUntilIdle();
    expect((await c.getRun(victim)).status).not.toBe('running');
  });
});

describe('ninth review: memory and the grant log', () => {
  it('F2: another tenant\'s plan isn\'t recomputed from here', async () => {
    await tenant('t2');
    await c.createModel('scripted', 'scripted');
    await c.sql(`SELECT memory.create_scope('m2', '{"promote_after": 5}'::jsonb)`);
    await c.createTool({ name: 'lookup2', kind: 'sql', description: 'x', params: [{ name: 'q', type: 'string' }], body: `SELECT 'v-' || :q AS v` });
    await c.createAgent({ name: 'mem2', model: 'scripted', tools: ['lookup2'], instructions: 'x', memory_scope: 'm2' });
    await c.run('mem2', 'refund order 42');
    await tenant(null);
    await ex.runUntilIdle();
    const p = (await c.sql(`SELECT plan_id, status FROM memory.plans WHERE tenant_id = 't2'`)).rows[0];
    expect(p.status).toBe('candidate');
    await as('mal');
    await c.sql(`SELECT memory.recompute_plan($1)`, [p.plan_id]);
    await as(null);
    expect((await c.sql(`SELECT status FROM memory.plans WHERE plan_id = $1`, [p.plan_id])).rows[0].status).toBe('candidate');
  });

  it('F3: set_run_as needs ALTER even when nothing changes, and logs nothing otherwise', async () => {
    await c.sql(`SELECT agentsql.set_run_as('bot', 'caller')`);
    const before = (await c.sql(`SELECT count(*)::int n FROM agentsql.grant_log WHERE actor = 'mal'`)).rows[0].n;
    await as('mal');
    await expect(c.sql(`SELECT agentsql.set_run_as('bot', 'caller')`)).rejects.toThrow(/mal needs ALTER/);
    await as(null);
    expect((await c.sql(`SELECT count(*)::int n FROM agentsql.grant_log WHERE actor = 'mal'`)).rows[0].n).toBe(before);
  });
});
