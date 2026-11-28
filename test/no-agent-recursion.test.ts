// A sub-agent found other agents agents had made and handed its work on; one of them asked itself, level after
// level, until the depth limit, each level repeating the same calls. Now an agent can't call itself or an agent
// above it in the task, and a sub-agent calls only the agents its own definition gives it.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

const report = (tool: string) => (s: any) => s.last(tool)
  ? { final: { answer: { status: s.last(tool).status, message: s.last(tool).message ?? null } } }
  : { toolCalls: [{ name: tool, args: { task: 'chart housing prices' } }] };

async function setup(scripts: Record<string, any>) {
  const c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  for (const n of ['boss', 'helper', 'other']) await c.createTool({ name: n, kind: 'agent', description: n, params: [{ name: 'task', type: 'string' }], target: { agent: n } } as any);
  await c.createAgent({ name: 'boss', model: 'scripted', instructions: 'x', tools: ['helper', 'boss'] } as any);
  await c.createAgent({ name: 'helper', model: 'scripted', instructions: 'x', tools: ['boss'], feed: true } as any);
  await c.createAgent({ name: 'other', model: 'scripted', instructions: 'x', tools: [] } as any);
  // an agent that agents made: callable by any agent at the top of a task
  await c.createAgent({ name: 'maker', model: 'scripted', instructions: 'x', tools: [], create_agents: 'always' } as any);
  const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({ ...scripts, maker: (s: any) => s.last('create_agent')
    ? { final: { answer: 'made' } } : { toolCalls: [{ name: 'create_agent', args: { name: 'made_one', description: 'Summarizes weekly sales', instructions: 'Summarize sales.' } }] } }) });
  await c.run('maker', 'make one'); await ex.runUntilIdle();
  return { c, run: async () => { const id = await c.run('boss', 'go'); await ex.runUntilIdle(); return (await c.getRun(id)).output; } };
}

describe('agents don\'t pass work round in circles', () => {
  it('an agent can\'t call itself', async () => {
    const { c, run } = await setup({ boss: report('boss') });
    expect(await run()).toEqual({ answer: { status: 'blocked', message: 'structural: boss is you, or the agent that asked you: do the work yourself with your tools' } });
    await c.close();
  }, 60000);

  it('a sub-agent can\'t call the agent that asked it', async () => {
    const { c, run } = await setup({ boss: (s: any) => s.last('helper') ? { final: { answer: s.last('helper').result.answer } } : report('helper')(s), helper: report('boss') });
    expect(await run()).toEqual({ answer: { status: 'blocked', message: 'structural: boss is you, or the agent that asked you: do the work yourself with your tools' } });
    await c.close();
  }, 60000);

  it('a sub-agent can\'t hand its work to an agent agents made', async () => {
    const { c, run } = await setup({ boss: (s: any) => s.last('helper') ? { final: { answer: s.last('helper').result.answer } } : report('helper')(s), helper: report('made_one') });
    expect(await run()).toEqual({ answer: { status: 'blocked', message: 'structural: a sub-agent can\'t hand its work to made_one: do it yourself with your tools' } });
    await c.close();
  }, 60000);
});
