// Atlas asked the same sub-agent the same task a dozen times in a row, each call succeeding. Refusing such a
// call made things worse: after compaction the model no longer had the result and kept asking. Now a call
// identical to one that already succeeded, with nothing changed since, isn't made again: the earlier result is
// handed back. After a call that writes, the same read runs again.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

describe('the same call again, with nothing changed', () => {
  it('gets the earlier result back without running again (a sub-agent here)', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await c.createAgent({ name: 'writer', model: 'scripted', instructions: 'x', tools: [] } as any);
    await c.createTool({ name: 'writer', kind: 'agent', description: 'writes', params: [{ name: 'task', type: 'string' }], target: { agent: 'writer' } } as any);
    await c.createAgent({ name: 'boss', model: 'scripted', instructions: 'x', tools: ['writer'] } as any);
    const calls = () => ({ toolCalls: [{ name: 'writer', args: { task: 'Write the Uganda report' } }] });
    const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({
      writer: () => ({ final: { answer: 'report written' } }),
      boss: (s: any) => s.steps.filter((x: any) => x.tool === 'writer').length < 2 ? calls()
        : { final: { answer: s.steps.filter((x: any) => x.tool === 'writer').map((x: any) => [x.status, x.result]) } },
    } as any) });
    const id = await c.run('boss', 'go'); await ex.runUntilIdle();
    const first = (await c.getRun(id)).output.answer[0];
    expect((await c.getRun(id)).output.answer).toEqual([first, ['committed', first[1]]]);
    expect(first[0]).toBe('committed');
    expect((await c.sql(`SELECT policy_result FROM agentsql.steps WHERE run_id = $1 AND tool_name = 'writer' ORDER BY seq`, [id])).rows[1].policy_result)
      .toEqual([{ policy: 'repeated_call', outcome: 'reuse', message: 'the same call as at turn 1, with nothing changed since: its result, not run again' }]);
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.runs WHERE agent_name = 'writer'`)).rows[0].n).toBe(1);
    await c.close();
  }, 60000);

  it('runs again once something has changed (a write in between)', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await c.createTool({ name: 'read_note', kind: 'sql', side_effect: 'read', description: 'r', params: [{ name: 'path', type: 'string' }], body: 'SELECT :path AS p' } as any);
    await c.createTool({ name: 'save_note', kind: 'sql', side_effect: 'write', description: 'w', params: [{ name: 'path', type: 'string' }], body: 'SELECT :path AS p' } as any);
    await c.createAgent({ name: 'a', model: 'scripted', instructions: 'x', tools: ['read_note', 'save_note'] } as any);
    const plan = [['read_note', 'n.md'], ['save_note', 'n.md'], ['read_note', 'n.md'], ['read_note', 'n.md']];
    const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({ a: (s: any) => {
      const done = s.steps.filter((x: any) => x.tool === 'read_note' || x.tool === 'save_note');
      return done.length < plan.length ? { toolCalls: [{ name: plan[done.length][0], args: { path: plan[done.length][1] } }] }
        : { final: { answer: done.map((x: any) => `${x.tool}:${x.status}`) } };
    } } as any) });
    const id = await c.run('a', 'go'); await ex.runUntilIdle();
    expect((await c.getRun(id)).output.answer).toEqual(['read_note:committed', 'save_note:committed', 'read_note:committed', 'read_note:committed']);
    // the read after the write ran; the one after that was handed its result
    expect((await c.sql(`SELECT policy_result->0->>'outcome' AS o FROM agentsql.steps WHERE run_id = $1 AND tool_name = 'read_note' ORDER BY seq`, [id])).rows.map((x: any) => x.o))
      .toEqual([null, null, 'reuse']);
    await c.close();
  }, 60000);

  it('after four repeats in a row, tells the model to move on', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await c.createTool({ name: 'read_note', kind: 'sql', side_effect: 'read', description: 'r', params: [{ name: 'path', type: 'string' }], body: 'SELECT :path AS p' } as any);
    await c.createAgent({ name: 'a', model: 'scripted', instructions: 'x', tools: ['read_note'] } as any);
    const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({ a: (s: any) => {
      const done = s.steps.filter((x: any) => x.tool === 'read_note');
      return done.at(-1)?.status === 'blocked' ? { final: { answer: [done.length, done.at(-1).message] } } : { toolCalls: [{ name: 'read_note', args: { path: 'n.md' } }] };
    } } as any) });
    const id = await c.run('a', 'go'); await ex.runUntilIdle();
    expect((await c.getRun(id)).output.answer).toEqual([6,
      'repeated_call: your last calls only repeated ones you already have the results of. Stop gathering: do the next step of the task, or give your answer now with what you have.']);
    await c.close();
  }, 60000);
});

