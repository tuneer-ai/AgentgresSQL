// "Generate a dashboard on housing prices in the USA" should be search, fetch, compute, write a file, answer.
// In live DeepSeek runs it kept leaving that path: a sub-agent called with {"task": ""} asked the person "How
// can I assist you today?", write_file ran with empty content, and calls repeated in one turn filled the
// timeline with blocked copies. These pin the fixes.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor, distinctCalls } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { readFileSync } from 'node:fs';

describe('the basic path', () => {
  it('a required text argument left empty is refused', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await c.createTool({ name: 'save', kind: 'sql', side_effect: 'write', description: 'save', params: [{ name: 'path', type: 'string' }, { name: 'content', type: 'string' }],
      body: 'SELECT :path AS path, length(:content) AS n' } as any);
    await c.createAgent({ name: 'a', model: 'scripted', instructions: 'x', tools: ['save'] } as any);
    const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({ a: (s: any) => s.last('save')
      ? { final: { answer: [s.last('save').status, s.last('save').message] } }
      : { toolCalls: [{ name: 'save', args: { path: 'dashboard.html', content: '  ' } }] } } as any) });
    const id = await c.run('a', 'go'); await ex.runUntilIdle();
    expect((await c.getRun(id)).output).toEqual({ answer: ['blocked', 'tool_args: content is empty: call save again with the real content'] });
    await c.close();
  }, 60000);

  it('in a conversation, only the top agent can ask the person (a sub-agent can with ask_user)', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    const seen: Record<string, string[]> = {};
    const inner = new ScriptedModel({
      boss: (s: any) => s.last('helper') ? { final: { answer: 'done' } } : { toolCalls: [{ name: 'helper', args: { task: 'chart prices' } }] },
      helper: () => ({ final: { answer: 'charted' } }), asker: () => ({ final: { answer: 'ok' } }) } as any);
    const model = { call: (ctx: any) => { seen[ctx.agent.name] = ctx.tools.map((t: any) => t.name); return inner.call(ctx); },
      complete: (...a: any[]) => (inner as any).complete(...a) };
    await c.createAgent({ name: 'helper', model: 'scripted', instructions: 'x', tools: [] } as any);
    await c.createTool({ name: 'helper', kind: 'agent', description: 'helps', params: [{ name: 'task', type: 'string' }], target: { agent: 'helper' } } as any);
    await c.createAgent({ name: 'boss', model: 'scripted', instructions: 'x', tools: ['helper'] } as any);
    const ex = new Executor({ db: c.db, id: 'x', model: model as any });
    const th = await c.startThread('boss'); await c.sendMessage(th, 'chart housing prices'); await ex.runUntilIdle();
    expect(seen.boss).toContain('ask_user');
    expect(seen.helper).not.toContain('ask_user');
    await c.close();
  }, 60000);

  it('the same call twice in one turn is made once', () => {
    expect(distinctCalls([{ name: 'ask_user', args: { question: 'q' } }, { name: 'load_skill', args: { name: 'r' } },
      { name: 'ask_user', args: { question: 'q' } }, { name: 'ask_user', args: { question: 'other' } }]).map((c) => c.args))
      .toEqual([{ question: 'q' }, { name: 'r' }, { question: 'other' }]);
  });

  it('Pingu makes no agents', () => {
    const setup = readFileSync(new URL('../examples/super.ts', import.meta.url), 'utf8');
    expect(setup.slice(setup.indexOf('name: SUPER_AGENT, model'))).not.toMatch(/create_agents: true/);
  });
});
