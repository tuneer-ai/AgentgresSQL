// "I was limited by a step restriction before I could complete new web research": max_steps counted the
// system's own notes and mid-run messages too, and the agent learned of the limit only on its last turn,
// mid-research. Now only the agent's turns count, and it is told when it is running low.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor, turnsUsed } from '../src/executor.js';
import { ScriptedModel, lowTurnsNote } from '../src/models.js';

describe('the turn budget', () => {
  it('counts the agent\'s turns, not system notes or messages; parallel calls are one turn', () => {
    const st = (seq: number, kind: string, args?: any) => ({ seq, kind, args } as any);
    expect(turnsUsed([st(1, 'tool'), st(1, 'tool'), st(2, 'note', { source: 'system', reason: 'max_tokens' }), st(3, 'note'),
      st(4, 'message', { role: 'user' }), st(5, 'check'), st(6, 'compaction'), st(7, 'subagent'), st(8, 'output')])).toBe(4);
  });

  it('warns when few turns are left, not before', () => {
    const at = (left: number, max = 60) => lowTurnsNote({ turnsLeft: left, agent: { max_steps: max } });
    expect(at(13)).toBeNull();
    expect(at(12)).toMatch(/^You have 12 turns left for this task\. Stop gathering/);
    expect(at(3, 8)).toMatch(/3 turns left/);
    expect(lowTurnsNote({ turnsLeft: 1, finalOnly: true, agent: { max_steps: 60 } })).toBeNull();   // the last turn has its own note
  });

  it('a run with system notes along the way still gets all its turns', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await c.createTool({ name: 'look', kind: 'sql', side_effect: 'read', description: 'l', params: [{ name: 'n', type: 'integer' }], body: 'SELECT :n AS n' } as any);
    await c.createAgent({ name: 'a', model: 'scripted', instructions: 'x', tools: ['look'], max_steps: 6 } as any);
    // every other reply is cut off (a system note each time); the agent needs 4 lookups and an answer: 5 turns
    let cut = 0;
    const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({ a: (s: any) => {
      const done = s.steps.filter((x: any) => x.tool === 'look').length;
      if (done < 4 && cut <= done) { cut++; return { truncated: true } as any; }
      return done < 4 ? { toolCalls: [{ name: 'look', args: { n: done } }] } : { final: { answer: 'done' } };
    } } as any) });
    const id = await c.run('a', 'go'); await ex.runUntilIdle();
    const r = await c.getRun(id);
    expect([r.status, r.output]).toEqual(['succeeded', { answer: 'done' }]);
    await c.close();
  }, 60000);
});
