// Deleting an agent left the tool that called it. A run following a remembered plan called that tool, and
// spawning the missing agent (AS101) failed the whole run, with the call left showing "running". Now the gate
// blocks a call to an agent that no longer exists (the model is told and carries on), spawn errors fail only
// that call, and deleting an agent that agents made also deletes its calling tool.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

const boss = (s: any) => { const st = s.last('helper');
  return st ? { final: { answer: { status: st.status, message: st.message ?? st.error?.message ?? null } } }
            : { toolCalls: [{ name: 'helper', args: { task: 'do it' } }] }; };

async function setup() {
  const c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.createAgent({ name: 'helper', model: 'scripted', instructions: 'x', tools: [] } as any);
  await c.createTool({ name: 'helper', kind: 'agent', description: 'helps', params: [{ name: 'task', type: 'string' }], target: { agent: 'helper' } } as any);
  await c.createAgent({ name: 'boss', model: 'scripted', instructions: 'x', tools: ['helper'] } as any);
  const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({ boss, helper: () => ({ final: { answer: 'ok' } }) } as any) });
  return { c, ex };
}

describe('a call to an agent that no longer exists', () => {
  it('is blocked, and the run carries on', async () => {
    const { c, ex } = await setup();
    await c.sql(`DELETE FROM agentsql.agents WHERE name = 'helper'`);
    const id = await c.run('boss', 'go'); await ex.runUntilIdle();
    const r = await c.getRun(id);
    expect(r.status).toBe('succeeded');
    expect(r.output).toEqual({ answer: { status: 'blocked', message: 'unknown_agent: The agent helper calls no longer exists. Do this part yourself with your other tools.' } });
    await c.close();
  }, 60000);

  it('fails only that call when the agent disappears after the gate', async () => {
    const { c, ex } = await setup();
    const id = await c.run('boss', 'go');
    // delete the agent between the gate passing the call and the spawn
    const orig = (ex as any).db.query.bind((ex as any).db);
    (ex as any).db.query = async (q: string, p?: any[]) => {
      if (q.includes('exec_spawn_children')) await c.sql(`DELETE FROM agentsql.agents WHERE name = 'helper'`);
      return orig(q, p);
    };
    await ex.runUntilIdle();
    const r = await c.getRun(id);
    expect(r.status).toBe('succeeded');
    expect(r.output.answer.status).toBe('failed');
    expect(JSON.stringify(r.output.answer)).toMatch(/AS101: agent \W+helper\W+ not found/);
    await c.close();
  }, 60000);

  it('deleting an agent agents made deletes its calling tool too', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await c.createAgent({ name: 'maker', model: 'scripted', instructions: 'x', tools: [], create_agents: 'always' } as any);
    const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({ maker: (s: any) => s.last('create_agent')
      ? { final: { answer: s.last('create_agent').status } }
      : { toolCalls: [{ name: 'create_agent', args: { name: 'dash_writer', description: 'Writes dashboards', instructions: 'Write dashboards.' } }] } } as any) });
    await c.run('maker', 'go'); await ex.runUntilIdle();
    const n = async () => (await c.sql(`SELECT count(*)::int AS n FROM agentsql.tools WHERE name = 'dash_writer'`)).rows[0].n;
    expect(await n()).toBe(1);
    await c.sql(`DELETE FROM agentsql.agents WHERE name = 'dash_writer'`);
    expect(await n()).toBe(0);
    await c.close();
  }, 60000);

  it('is not offered to the model', async () => {
    const { c } = await setup();
    await c.sql(`DELETE FROM agentsql.agents WHERE name = 'helper'`);
    const seen: string[][] = [];
    const inner = new ScriptedModel({ boss: () => ({ final: { answer: 'done' } }) } as any);
    const ex = new Executor({ db: c.db, id: 'y', model: { call: (ctx: any) => { seen.push(ctx.tools.map((t: any) => t.name)); return inner.call(ctx); },
      complete: (...a: any[]) => (inner as any).complete(...a) } as any });
    await c.run('boss', 'go'); await ex.runUntilIdle();
    expect(seen[0]).not.toContain('helper');
    await c.close();
  }, 60000);
});

describe('placeholder arguments', () => {
  it('a call whose argument is its type name ("string") is blocked, and nothing is started', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await c.createAgent({ name: 'helper', model: 'scripted', instructions: 'x', tools: [] } as any);
    await c.createTool({ name: 'helper', kind: 'agent', description: 'helps', params: [{ name: 'task', type: 'string' }], target: { agent: 'helper' } } as any);
    await c.createTool({ name: 'echo', kind: 'sql', description: 'echo', params: [{ name: 'q', type: 'string' }], body: 'SELECT :q AS q' } as any);
    await c.createAgent({ name: 'boss', model: 'scripted', instructions: 'x', tools: ['helper', 'echo'] } as any);
    const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({ boss: (s: any) => s.last('echo')
      ? { final: { answer: [s.last('helper').message, s.last('echo').message, s.last('echo').status] } }
      // with a real call in the same turn (a turn of only such calls runs nothing: see schema-echo.test.ts)
      : { toolCalls: [{ name: 'echo', args: { q: 'hello' } }, { name: 'helper', args: { task: 'string' } }, { name: 'echo', args: { q: '{{query}}' } }] } } as any) });
    const id = await c.run('boss', 'go'); await ex.runUntilIdle();
    expect((await c.getRun(id)).output).toEqual({ answer: [
      'placeholder_args: task is "string", the parameter\'s type or a placeholder, not a value: call helper again with the real task',
      'placeholder_args: q is "{{query}}", the parameter\'s type or a placeholder, not a value: call echo again with the real q', 'blocked'] });
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.runs WHERE agent_name = 'helper'`)).rows[0].n).toBe(0);
    // a real value goes through
    await c.close();
  }, 60000);
});

