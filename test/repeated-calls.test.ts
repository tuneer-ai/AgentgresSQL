// Atlas asked the same sub-agent the same task a dozen times in a row, each call succeeding. Only the same call
// in one turn, or the same failure three times, was stopped. Now a call identical to one that already succeeded
// in the run is refused while nothing has changed; after a call that writes, the same read runs again.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

describe('the same call again, with nothing changed', () => {
  it('is refused, for a sub-agent and for a tool', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await c.createAgent({ name: 'writer', model: 'scripted', instructions: 'x', tools: [] } as any);
    await c.createTool({ name: 'writer', kind: 'agent', description: 'writes', params: [{ name: 'task', type: 'string' }], target: { agent: 'writer' } } as any);
    await c.createAgent({ name: 'boss', model: 'scripted', instructions: 'x', tools: ['writer'] } as any);
    const calls = () => ({ toolCalls: [{ name: 'writer', args: { task: 'Write the Uganda report' } }] });
    const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({
      writer: () => ({ final: { answer: 'report written' } }),
      boss: (s: any) => s.steps.filter((x: any) => x.tool === 'writer').length < 2 ? calls()
        : { final: { answer: s.steps.filter((x: any) => x.tool === 'writer').map((x: any) => [x.status, x.message ?? null]) } },
    } as any) });
    const id = await c.run('boss', 'go'); await ex.runUntilIdle();
    expect((await c.getRun(id)).output.answer).toEqual([['committed', null], ['blocked',
      'repeated_call: you already made this exact writer call in this run and it succeeded; nothing has changed since, so its result would be the same. Use that result (it is in your history), or call it with different arguments.']]);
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
    expect((await c.getRun(id)).output.answer).toEqual(['read_note:committed', 'save_note:committed', 'read_note:committed', 'read_note:blocked']);
    await c.close();
  }, 60000);
});
