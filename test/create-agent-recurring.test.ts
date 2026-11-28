// An agent made during a run is for work that recurs. Told so in words, a model (DeepSeek, in a live run) still
// created "housing_dashboard_researcher" for the one request in front of it and handed it the whole job; the
// feed then offered that one-off agent to later runs. Now a new agent needs the request to have come up before.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

const spec = { name: 'housing_dashboard_researcher', description: 'Researches US housing prices for a dashboard', instructions: 'Research US housing prices and summarise them.' };
const model = new ScriptedModel({
  // create the agent, then report how that went
  maker: (c: any) => { const s = c.steps.find((x: any) => x.tool === 'create_agent');
    return s ? { final: { answer: { status: s.status, message: s.message ?? null } } } : { toolCalls: [{ name: 'create_agent', args: spec }] }; },
  plain: () => ({ final: { answer: 'done' } }),
} as any);

async function setup(createAgents: unknown) {
  const c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.createAgent({ name: 'maker', model: 'scripted', instructions: 'x', tools: [], create_agents: createAgents } as any);
  await c.createAgent({ name: 'plain', model: 'scripted', instructions: 'x', tools: [] } as any);
  const ex = new Executor({ db: c.db, id: 'x', model });
  const run = async (agent: string, input: string) => { const id = await c.run(agent, input); await ex.runUntilIdle();
    return (await c.sql(`SELECT output FROM agentsql.runs WHERE run_id = $1`, [id])).rows[0].output; };
  return { c, run };
}

describe('create_agent is for work that recurs', () => {
  it('refuses a new agent for a request nothing like which has come up before', async () => {
    const { c, run } = await setup(true);
    expect(await run('maker', 'Generate a dashboard on housing prices in the USA')).toEqual({ answer: { status: 'blocked',
      message: 'structural: nothing like this request has come up before, so an agent for it would be a one-off: do the work yourself, with your tools and skills. If requests like it recur, an agent for them is made after a run that succeeds.' } });
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.agents WHERE name = $1`, [spec.name])).rows[0].n).toBe(0);
    await c.close();
  }, 60000);

  it('allows it once a similar request has succeeded before', async () => {
    const { c, run } = await setup(true);
    await run('plain', 'Build a dashboard of housing prices across the USA');   // an earlier, similar request
    expect(await run('maker', 'Generate a dashboard on housing prices in the USA')).toEqual({ answer: { status: 'committed', message: null } });
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.agents WHERE name = $1`, [spec.name])).rows[0].n).toBe(1);
    await c.close();
  }, 60000);

  it('create_agents: "always" skips the check', async () => {
    const { run, c } = await setup('always');
    expect(await run('maker', 'Generate a dashboard on housing prices in the USA')).toEqual({ answer: { status: 'committed', message: null } });
    await c.close();
  }, 60000);
});
