// A sub-agent asked for something long (a whole HTML dashboard) with no way to write a file had to put it all in
// its answer. Each reply was cut off by the output limit, retried with up to 16x the room (minutes of writing on a
// slow model), noted, and tried again, for up to max_steps turns: the parent sat on "Asked <agent>" for most of
// half an hour. Now a second cut-off in a row ends the run with a reason, and created agents get the creator's
// workspace tools, so they can write long content to a file.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

describe('sub-agents and long output', () => {
  it('a run whose replies are cut off twice in a row fails with a reason, and its parent carries on', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    let calls = 0;
    const model = new ScriptedModel({
      long_writer: () => { calls++; return { truncated: true, thought: '<html>…' } as any; },
      boss: (s: any) => { const st = s.last('long_writer');
        return st ? { final: { answer: { status: st.status, error: st.error?.children?.[0]?.reason ?? null } } }
                  : { toolCalls: [{ name: 'long_writer', args: { task: 'Generate a comprehensive HTML dashboard' } }] }; },
    } as any);
    await c.createAgent({ name: 'long_writer', model: 'scripted', instructions: 'x', tools: [], max_steps: 20 } as any);
    await c.createTool({ name: 'long_writer', kind: 'agent', description: 'writes', params: [{ name: 'task', type: 'string' }], target: { agent: 'long_writer' } } as any);
    await c.createAgent({ name: 'boss', model: 'scripted', instructions: 'x', tools: ['long_writer'] } as any);
    const ex = new Executor({ db: c.db, id: 'x', model });
    const id = await c.run('boss', 'go'); await ex.runUntilIdle();
    expect(calls).toBe(2);
    expect((await c.getRun(id)).output).toEqual({ answer: { status: 'failed', error:
      'answers were cut off by the output limit twice in a row: what was asked for is too long for one reply; ask for something shorter, or for it to be written to a file' } });
    await c.close();
  }, 60000);

  it('the cut-off note points at write_file when the agent has it', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await c.createTool({ name: 'write_file', kind: 'sql', side_effect: 'write', description: 'save', params: [{ name: 'path', type: 'string' }],
      body: 'SELECT :root_run_id::text AS root, :path AS path' } as any);
    const model = new ScriptedModel({ w: (s: any) => s.steps.some((x: any) => x.kind === 'note')
      ? { final: { answer: 'saved to dashboard.html' } } : { truncated: true } as any } as any);
    await c.createAgent({ name: 'w', model: 'scripted', instructions: 'x', tools: ['write_file'] } as any);
    const ex = new Executor({ db: c.db, id: 'x', model });
    const id = await c.run('w', 'go'); await ex.runUntilIdle();
    expect((await c.getRun(id)).status).toBe('succeeded');
    const note = (await c.sql(`SELECT thought FROM agentsql.steps WHERE run_id = $1 AND kind = 'note'`, [id])).rows[0].thought;
    expect(note).toMatch(/Write long content \(a report, page or data\) to a file with write_file/);
    await c.close();
  }, 60000);

  it('a created agent gets the creator\'s workspace tools', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await c.createTool({ name: 'write_file', kind: 'sql', side_effect: 'write', description: 'save', params: [{ name: 'path', type: 'string' }],
      body: 'SELECT :root_run_id::text AS root, :path AS path' } as any);
    await c.createTool({ name: 'lookup', kind: 'sql', description: 'look up', params: [{ name: 'q', type: 'string' }], body: 'SELECT :q AS q' } as any);
    await c.createTool({ name: 'other', kind: 'sql', description: 'other', params: [], body: 'SELECT 1 AS one' } as any);
    const model = new ScriptedModel({ maker: (s: any) => s.last('create_agent') ? { final: { answer: s.last('create_agent').status } }
      : { toolCalls: [{ name: 'create_agent', args: { name: 'dash_writer', description: 'Writes dashboards to files', instructions: 'Write dashboards.', tools: ['lookup'] } }] } } as any);
    await c.createAgent({ name: 'maker', model: 'scripted', instructions: 'x', tools: ['write_file', 'lookup', 'other'], create_agents: 'always' } as any);
    const ex = new Executor({ db: c.db, id: 'x', model });
    const id = await c.run('maker', 'go'); await ex.runUntilIdle();
    expect((await c.getRun(id)).output).toEqual({ answer: 'committed' });
    expect((await c.sql(`SELECT tools FROM agentsql.agents WHERE name = 'dash_writer' AND is_current`)).rows[0].tools).toEqual(['lookup', 'write_file']);
    await c.close();
  }, 60000);
});
