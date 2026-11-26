// Reviewing finished runs for reuse: after a run succeeds, the agent's model decides by itself whether to
// keep a tool, a skill or an agent for next time; what it makes is checked, tested (a tool), made as the
// agent's and posted to the feed as made after the run.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';
import { QUERIES } from '../src/studio.js';

// use the order_values tool once (unless told not to), then answer
const act: Script = (s) => {
  const spec = JSON.parse(String(s.input));
  if (spec.use !== false && !s.last('order_values')) return { toolCalls: [{ name: 'order_values', args: {} }] };
  if (spec.build && !s.last('build_tool')) return { toolCalls: [{ name: 'build_tool', args: spec.build }] };
  return { final: { answer: 'median 95' } };
};
let decide: (view: any) => any = () => ({ make: 'none', reason: 'a one-off' });
const views: any[] = [];
const reuse = (_c: any, view: any) => { views.push(view); return decide(view); };
const model = new ScriptedModel({ analyst: { act, reuse }, quiet: { act, reuse }, plain: { act, reuse } });

let c: AgentSQL; let ex: Executor;
const run = async (agent: string, spec: Record<string, unknown> = {}) => {
  const id = await c.run(agent, JSON.stringify({ q: 'median order value by region for this month', ...spec })); await ex.runUntilIdle();
  return id;
};
const review = async (id: string) => (await c.sql(`SELECT * FROM agentsql.reuse_reviews WHERE run_id = $1`, [id])).rows[0];
const post = async (kind: string, name: string) => (await c.sql(`SELECT * FROM agentsql.feed_posts WHERE kind = $1 AND name = $2`, [kind, name])).rows[0];

const MEDIAN = { name: 'median_by_region', description: 'Median of values per region', language: 'javascript',
  params: [{ name: 'values', type: 'object', description: 'region -> list of numbers' }],
  code: 'Object.fromEntries(Object.entries(input.values).map(([k, v]) => { const s = [...v].sort((a, b) => a - b); const m = s.length >> 1; return [k, s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2]; }))',
  test: { args: { values: { east: [3, 1, 2], west: [4, 1] } }, expect: { east: 2, west: 2.5 } } };

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.createTool({ name: 'order_values', kind: 'sql', description: 'Order values by region', params: [], body: `SELECT 'east' AS region, 95 AS value` });
  await c.createAgent({ name: 'analyst', model: 'scripted', instructions: 'You analyze orders.', tools: ['order_values'],
    build_tools: true, write_skills: true, create_agents: true });
  await c.createAgent({ name: 'quiet', model: 'scripted', instructions: 'help', tools: ['order_values'], build_tools: true, review_for_reuse: false } as any);
  await c.createAgent({ name: 'plain', model: 'scripted', instructions: 'help', tools: ['order_values'] });
  ex = new Executor({ db: c.db, id: 'ex-reuse', model });
}, 60000);
afterAll(async () => { await ex?.stop(); await c?.close(); });

describe('reviewing finished runs for reuse', () => {
  it('makes nothing for a one-off, and says why', async () => {
    const id = await run('analyst');
    expect(await review(id)).toMatchObject({ status: 'nothing', decision: { make: 'none', reason: 'a one-off' } });
    // what the reviewer was shown
    expect(views.at(-1)).toMatchObject({ request: expect.stringContaining('median order value'), you_may_make: ['tool', 'skill', 'agent'],
      what_the_run_did: [expect.objectContaining({ tool: 'order_values', status: 'committed' })], your_tools: ['order_values'] });
  });

  it('shows earlier requests that look alike, as the sign that it comes up again', async () => {
    const id = await run('analyst');
    expect(await review(id)).toMatchObject({ status: 'nothing' });
    expect(views.at(-1).similar_earlier_requests[0]).toMatchObject({ agent: 'analyst', request: expect.stringContaining('median order value'), overlap: 1 });
  });

  it('builds a tool the model decides on, once its test passes, posted to the feed as made after the run', async () => {
    decide = (v) => v.similar_earlier_requests.length ? { make: 'tool', reason: 'asked monthly', args: MEDIAN } : { make: 'none', reason: 'x' };
    const id = await run('analyst');
    expect(await review(id)).toMatchObject({ status: 'made', made: { name: 'median_by_region', version: 1 }, error: null });
    const t = (await c.sql(`SELECT * FROM agentsql.tools WHERE name = 'median_by_region' AND is_current`)).rows[0];
    expect(t).toMatchObject({ kind: 'code', built_by_agent: 'analyst', built_in_run: id, owner: 'agent:analyst' });
    expect(t.params_schema.properties.values).toBeDefined();
    expect(await post('tool', 'median_by_region')).toMatchObject({ made_by_agent: 'analyst', made_in_run: id, made_after_run: true });
    // the test isn't part of the tool
    expect(JSON.stringify((await review(id)).decision.args)).not.toContain('"test"');
  });

  it("doesn't make a tool whose test fails, or one without a test", async () => {
    decide = () => ({ make: 'tool', reason: 'x', args: { ...MEDIAN, name: 'bad_median', test: { ...MEDIAN.test, expect: { east: 99 } } } });
    const a = await run('analyst');
    expect(await review(a)).toMatchObject({ status: 'nothing', decision: { make: 'none', rejected: expect.stringMatching(/its test gave .* not \{"east":99\}/) } });
    decide = () => ({ make: 'tool', reason: 'x', args: { ...MEDIAN, name: 'untested', test: undefined } });
    expect(await review(await run('analyst'))).toMatchObject({ status: 'nothing', decision: { rejected: expect.stringMatching(/a tool needs a test/) } });
    expect((await c.sql(`SELECT 1 FROM agentsql.tools WHERE name IN ('bad_median', 'untested')`)).rows).toEqual([]);
  });

  it('writes a skill and creates an agent the model decides on', async () => {
    decide = () => ({ make: 'skill', reason: 'a procedure that recurs', args: { name: 'monthly-order-report',
      description: 'Monthly order value report by region', instructions: '1. Get order values.\n2. Median per region with median_by_region.', tools: ['median_by_region'] } });
    const s = await run('analyst');
    expect(await review(s)).toMatchObject({ status: 'made', made: { name: 'monthly-order-report' } });
    expect(await post('skill', 'monthly-order-report')).toMatchObject({ made_after_run: true, made_by_agent: 'analyst' });

    decide = () => ({ make: 'agent', reason: 'a role', args: { name: 'order_reporter', description: 'Writes the monthly order report',
      instructions: 'You write order reports.', tools: ['order_values', 'median_by_region'], skills: ['monthly-order-report'] } });
    const a = await run('analyst');
    expect(await review(a)).toMatchObject({ status: 'made', made: { name: 'order_reporter' } });
    expect(await post('agent', 'order_reporter')).toMatchObject({ made_after_run: true });
  });

  it('records a decision that fails a check, and sees what the feed has', async () => {
    decide = () => ({ make: 'skill', reason: 'x', args: { name: 'Bad Name', description: 'x', instructions: 'y' } });
    const id = await run('analyst');
    expect(await review(id)).toMatchObject({ status: 'nothing', error: expect.stringMatching(/name: 1 to 64 lower-case letters/) });
    expect(views.at(-1).already_in_the_feed.map((f: any) => f.name)).toEqual(expect.arrayContaining(['median_by_region']));
  });

  it('only makes what the agent may make', async () => {
    await c.createAgent({ name: 'analyst', model: 'scripted', instructions: 'You analyze orders.', tools: ['order_values'], write_skills: true });
    decide = () => ({ make: 'tool', reason: 'x', args: { ...MEDIAN, name: 'not_allowed' } });
    const id = await run('analyst');
    expect(views.at(-1).you_may_make).toEqual(['skill']);
    expect(await review(id)).toMatchObject({ status: 'nothing', decision: { rejected: 'this agent may not make a tool' } });
    await c.createAgent({ name: 'analyst', model: 'scripted', instructions: 'You analyze orders.', tools: ['order_values'],
      build_tools: true, write_skills: true, create_agents: true });
  });

  it("isn't done for runs that used no tools, made something themselves, or whose agent can't make anything or opted out", async () => {
    decide = () => ({ make: 'none', reason: 'x' });
    expect(await review(await run('analyst', { use: false }))).toBeUndefined();
    expect(await review(await run('plain'))).toBeUndefined();
    expect(await review(await run('quiet'))).toBeUndefined();
    const made = await run('analyst', { build: { ...MEDIAN, name: 'in_run_tool', test: undefined } });
    expect((await c.sql(`SELECT 1 FROM agentsql.tools WHERE name = 'in_run_tool'`)).rows.length).toBe(1);
    expect(await review(made)).toBeUndefined();
  });

  it('a review whose model reply is no decision is tried again, then failed', async () => {
    decide = () => ({ make: 'maybe' });
    const id = await run('analyst');
    const r = await review(id);
    expect(r).toMatchObject({ status: 'failed', attempts: 3, error: expect.stringMatching(/no valid "make"/) });
  });

  it("shows in Studio's feed as made after the run", async () => {
    const made = await (QUERIES.feed({ filter: 'made', limit: '50' }, { client: c, opts: {} } as any) as Promise<any[]>);
    expect(made.flatMap((p) => p.made).find((m: any) => m.name === 'median_by_region')).toMatchObject({ after_run: true });
  });
});
