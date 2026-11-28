// Waiting for a person isn't a run's working time. A subagent asked a question; the user's answer came after
// the parent's deadline, so the run had already timed out and the answer started a new run, whose subagent asked
// the same question again. Now a run isn't timed out while it, or a subagent under it, waits on a person, and
// the waiting time is given back to it and the runs above it when the answer or decision arrives.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

const model = new ScriptedModel({
  boss: (c: any) => { const d = c.done('ask_researcher');
    return d ? { final: { answer: `researcher says: ${d.result?.answer ?? JSON.stringify(d.result)}` } } : { toolCalls: [{ name: 'ask_researcher', args: { task: 'housing prices' } }] }; },
  researcher: (c: any) => { const d = c.done('ask_user');
    return d ? { final: { answer: `ok, ${d.result.answer}` } } : { toolCalls: [{ name: 'ask_user', args: { question: 'Sales orders or housing prices?' } }] }; },
  plain: () => ({ toolCalls: [{ name: 'noop', args: {} }] }),
} as any);

async function setup() {
  const c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.createAgent({ name: 'researcher', model: 'scripted', instructions: 'x', tools: [], timeout: '10 minutes', ask_user: true } as any);
  await c.createTool({ name: 'ask_researcher', kind: 'agent', side_effect: 'read', idempotency: 'natural', description: 'ask the researcher',
    params: [{ name: 'task', type: 'string' }], target: { agent: 'researcher' } } as any);
  await c.createAgent({ name: 'boss', model: 'scripted', instructions: 'x', tools: ['ask_researcher'], timeout: '30 minutes' } as any);
  const ex = new Executor({ db: c.db, id: 'x', model });
  return { c, ex };
}
const runs = async (c: AgentSQL) => (await c.sql(`SELECT agent_name, status, extract(epoch FROM deadline_at - now())::int AS left_s FROM agentsql.runs ORDER BY depth`)).rows;

describe('time spent waiting on a person', () => {
  it("doesn't time out a run whose subagent is waiting for an answer, and gives the waiting time back", async () => {
    const { c, ex } = await setup();
    const th = await c.startThread('boss', 'housing');
    await c.sendMessage(th, 'Make a housing dashboard');
    await ex.runUntilIdle();
    expect((await runs(c)).map((r: any) => [r.agent_name, r.status])).toEqual([['boss', 'waiting'], ['researcher', 'waiting']]);

    // both deadlines pass while the question is open: as if the user answered an hour later
    await c.sql(`UPDATE agentsql.runs SET deadline_at = now() - interval '5 minutes'`);
    await c.sql(`UPDATE agentsql.waits SET created_at = created_at - interval '1 hour' WHERE kind = 'user_reply'`);
    await c.sql(`SELECT agentsql.exec_reap()`);
    expect((await runs(c)).map((r: any) => r.status)).toEqual(['waiting', 'waiting']);   // not timed out

    const sent = await c.sendMessage(th, 'housing prices');
    expect(sent).toMatchObject({ delivered: 'answer' });
    // an hour back: the runs have the minutes they had left when the question was asked
    for (const r of await runs(c)) expect(r.left_s).toBeGreaterThan(50 * 60);
    await ex.runUntilIdle();
    expect((await runs(c)).map((r: any) => [r.agent_name, r.status])).toEqual([['boss', 'succeeded'], ['researcher', 'succeeded']]);
    const answer = (await c.sql(`SELECT output FROM agentsql.runs WHERE agent_name = 'boss'`)).rows[0].output;
    expect(answer).toEqual({ answer: 'researcher says: ok, housing prices' });
    await c.close();
  }, 60000);

  it('still times out a run past its deadline when nobody is being waited on', async () => {
    const { c, ex } = await setup();
    const id = await c.run('researcher', 'x');   // not started by an executor: runnable, waiting on nobody
    await c.sql(`UPDATE agentsql.runs SET deadline_at = now() - interval '1 minute' WHERE run_id = $1`, [id]);
    expect(await c.sql(`SELECT agentsql.awaiting_person($1) AS w`, [id]).then((r) => r.rows[0].w)).toBe(false);
    await c.sql(`SELECT agentsql.exec_reap()`);
    expect((await c.sql(`SELECT status, status_reason FROM agentsql.runs WHERE run_id = $1`, [id])).rows[0]).toEqual({ status: 'timed_out', status_reason: 'deadline passed' });
    void ex; await c.close();
  }, 60000);
});
