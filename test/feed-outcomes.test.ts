// Agents made agents that answered whatever they were asked (a "weekly_sales_summarizer" handed housing work),
// and the feed counted every answer as worked, so it kept offering them. Now a use counts as worked only when
// the request it was part of succeeded and nobody marked it failed; an agent is offered only once it has
// proved itself; and anything that worked less than half the time in three or more uses drops out.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

const AGENT = { name: 'sales_summarizer', description: 'Summarizes weekly sales figures', instructions: 'Summarize sales.' };

// maker: creates the agent (if asked), calls it, then answers, or fails when the input says so
const maker = (s: any) => {
  const input = String(s.input);
  if (input.includes('create') && !s.last('create_agent')) return { toolCalls: [{ name: 'create_agent', args: AGENT }] };
  if (!s.last('sales_summarizer')) return { toolCalls: [{ name: 'sales_summarizer', args: { task: 'Summarize weekly sales figures' } }] };
  if (input.includes('fail')) throw new Error('scripted: the request went wrong');
  return { final: { answer: 'done' } };
};

async function setup() {
  const c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.createAgent({ name: 'maker', model: 'scripted', instructions: 'x', tools: [], create_agents: 'always' } as any);
  await c.createAgent({ name: 'user2', model: 'scripted', instructions: 'x', tools: [] } as any);
  const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({ maker, sales_summarizer: () => ({ final: { answer: 'sales were up' } }) } as any) });
  const run = async (input: string) => { const id = await c.run('maker', input); await ex.runUntilIdle(); return { id, ...(await c.getRun(id)) }; };
  const post = async () => (await c.sql(`SELECT uses, successes FROM agentsql.feed_posts WHERE name = $1`, [AGENT.name])).rows[0];
  const offered = async () => ((await c.sql(`SELECT agentsql.feed_search('default', 'summarize weekly sales figures') AS f`)).rows[0].f as any[])
    .some((p) => p.name === AGENT.name);
  return { c, run, post, offered };
}

describe('the feed counts what helped', () => {
  it('a call in a request that failed does not count as worked, and an agent made there is not offered', async () => {
    const { c, run, post, offered } = await setup();
    const r = await run('create and fail');
    expect(r.status).toBe('failed');
    expect(await post()).toEqual({ uses: 1, successes: 0 });
    expect(await offered()).toBe(false);
    await c.close();
  }, 60000);

  it('one made in a request that succeeded is offered, until a person marks that request failed', async () => {
    const { c, run, post, offered } = await setup();
    const r = await run('create and succeed');
    expect(r.status).toBe('succeeded');
    expect(await post()).toEqual({ uses: 1, successes: 1 });
    expect(await offered()).toBe(true);
    await c.recordOutcome(r.id, false);
    expect(await post()).toEqual({ uses: 1, successes: 0 });
    expect(await offered()).toBe(false);
    await c.close();
  }, 60000);

  it('three or more uses that worked less than half the time take it out of the feed', async () => {
    const { c, run, post, offered } = await setup();
    await run('create and succeed');
    await run('use it, fail');
    expect(await offered()).toBe(true);    // 1 of 2
    await run('use it, fail again');
    expect(await post()).toEqual({ uses: 3, successes: 1 });
    expect(await offered()).toBe(false);   // 1 of 3
    await c.close();
  }, 60000);
});
