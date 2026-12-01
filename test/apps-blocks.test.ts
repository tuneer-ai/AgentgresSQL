// AgentSQL Apps: the generic building blocks of actions. $viewer and $now as values, guards on state
// (when), computed values (compute) and computed columns, text search and distance (near). Shown on a
// generic "jobs anyone can claim" shape: the same blocks make ride requests, delivery runs, support
// tickets or shift swaps.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { callSurfaceAction } from '../src/apps.js';
import { openTestDb } from './helpers.js';

let c: AgentSQL; let ex: Executor;
const err = async (sql: string, params: unknown[] = []) => { try { await c.sql(sql, params); return null; } catch (e: any) { return String(e.message); } };
const as = async (who: string, action: string, args: Record<string, unknown> = {}) => {
  await c.actAs(who);
  try { return await callSurfaceAction(c, 'jobs_app', action, args, { executor: ex }); } finally { await c.actAs(null); }
};
const act = (name: string, params: unknown, target: unknown) =>
  c.sql(`SELECT agentsql.create_action($1, 'job', 'entity', $2::jsonb, $1, NULL, $3::jsonb)`, [name, JSON.stringify(params), JSON.stringify(target)]);

beforeAll(async () => {
  c = await openTestDb();
  ex = new Executor({ db: c.db, id: 'ex-blocks', model: new ScriptedModel({}) });
  await c.sql(`SELECT agentsql.create_entity('job', $1::jsonb, 'A job anyone can claim', 'work',
    'poster = agentsql_app.viewer() OR worker = agentsql_app.viewer() OR status = ''open''',
    'poster = agentsql_app.viewer() OR worker = agentsql_app.viewer() OR status = ''open''')`, [JSON.stringify([
    { name: 'title', type: 'text', not_null: true },
    { name: 'poster', type: 'text', not_null: true, default: 'agentsql_app.viewer()' },
    { name: 'worker', type: 'text' },
    { name: 'status', type: 'text', default: 'open', check_in: ['open', 'claimed', 'done'] },
    { name: 'hours', type: 'numeric' },
    { name: 'rate', type: 'numeric', default: 40 },
    { name: 'total', type: 'numeric', computed: 'round(coalesce(hours, 0) * rate, 2)' },
    { name: 'lat', type: 'double precision' }, { name: 'lng', type: 'double precision' },
    { name: 'claimed_at', type: 'timestamptz' }, { name: 'paid', type: 'numeric' },
  ])]);
  await act('post_job', [{ name: 'title', type: 'string' }, { name: 'lat', type: 'number' }, { name: 'lng', type: 'number' }],
    { op: 'insert', set: { title: ':title', lat: ':lat', lng: ':lng' } });
  await act('claim_job', [{ name: 'id', type: 'string' }],
    { op: 'update', set: { worker: '$viewer', status: 'claimed', claimed_at: '$now' }, when: { status: 'open', worker: null } });
  await act('finish_job', [{ name: 'id', type: 'string' }, { name: 'hours', type: 'number' }, { name: 'tip', type: 'number', required: false }],
    { op: 'update', set: { status: 'done', hours: ':hours' }, compute: { paid: ':hours * rate + coalesce(:tip, 0)' }, when: { worker: '$viewer', status: 'claimed' } });
  await act('jobs_near', [{ name: 'lat', type: 'number' }, { name: 'lng', type: 'number' }, { name: 'km', type: 'number', required: false }],
    { op: 'list', filter: { status: 'open' }, near: { lat: ':lat', lng: ':lng', lat_column: 'lat', lng_column: 'lng', within_km: ':km' } });
  await act('search_jobs', [{ name: 'q', type: 'string', required: false }], { op: 'list', search: { columns: ['title'], query: ':q' }, order_by: 'title' });
  await act('my_work', [], { op: 'list', filter: { worker: '$viewer' } });
  const buttons = ['post_job', 'claim_job', 'finish_job', 'jobs_near', 'search_jobs', 'my_work'].map((a) => ({ type: 'button', label: a, action: a }));
  await c.sql(`SELECT agentsql.create_surface('jobs_app', $1::jsonb, 'all job actions')`, [JSON.stringify({ root: { type: 'column', children: buttons } })]);
}, 60000);
afterAll(async () => { await ex?.stop(); await c?.close(); });

describe('values, guards and computed values', () => {
  it('$viewer and $now, and a guard so only one claim wins', async () => {
    // the Loop, Wicker Park, and Evanston (about 20 km north)
    const a = await as('ann', 'post_job', { title: 'Fix the sink', lat: 41.8826, lng: -87.6233 });
    await as('ann', 'post_job', { title: 'Assemble a desk', lat: 41.9088, lng: -87.6796 });
    await as('ann', 'post_job', { title: 'Mow the lawn', lat: 42.0451, lng: -87.6877 });
    const id = (a.result as any).id;
    const first = await as('ben', 'claim_job', { id });
    expect(first).toMatchObject({ ok: true, result: { worker: 'ben', status: 'claimed' } });
    expect((first.result as any).claimed_at).toBeTruthy();
    const second = await as('cat', 'claim_job', { id });
    expect(second).toMatchObject({ ok: false, error: 'not_found' });
    expect(second.message).toMatch(/in that state \(status = open, worker = null\)/);
  });

  it('compute uses the row and the parameters; computed columns keep themselves up to date', async () => {
    const mine = (await as('ben', 'my_work')).result as any[];
    expect(mine.map((j) => j.title)).toEqual(['Fix the sink']);
    expect(await as('cat', 'finish_job', { id: mine[0].id, hours: 3 })).toMatchObject({ ok: false, error: 'not_found' });   // not cat's
    const done = await as('ben', 'finish_job', { id: mine[0].id, hours: 2.5, tip: 10 });
    expect(done).toMatchObject({ ok: true, result: { status: 'done', hours: '2.5', total: '100.00', paid: '110.0' } });
  });

  it('near lists by distance, within a radius; search matches text', async () => {
    const near = (await as('cat', 'jobs_near', { lat: 41.8781, lng: -87.6298 })).result as any[];   // from downtown
    expect(near.map((j) => j.title)).toEqual(['Assemble a desk', 'Mow the lawn']);
    expect(Number(near[0].distance_km)).toBeGreaterThan(3);
    expect(Number(near[1].distance_km)).toBeGreaterThan(18);
    const close = (await as('cat', 'jobs_near', { lat: 41.8781, lng: -87.6298, km: 10 })).result as any[];
    expect(close.map((j) => j.title)).toEqual(['Assemble a desk']);
    expect(((await as('cat', 'search_jobs', { q: 'DESK' })).result as any[]).map((j) => j.title)).toEqual(['Assemble a desk']);
    expect(((await as('cat', 'search_jobs', { q: '100%_' })).result as any[])).toEqual([]);
    expect(((await as('cat', 'search_jobs', {})).result as any[]).length).toBe(2);   // no query: everything cat may see (open jobs)
  });

  it('refuses what would be SQL of its own', async () => {
    const bad = (t: unknown, params: unknown = [{ name: 'id', type: 'string' }]) =>
      err(`SELECT agentsql.create_action('bad', 'job', 'entity', $1::jsonb, 'bad', NULL, $2::jsonb)`, [JSON.stringify(params), JSON.stringify(t)]);
    expect(await bad({ op: 'update', set: { worker: '$user' } })).toMatch(/the special values are \$viewer and \$now/);
    expect(await bad({ op: 'update', compute: { paid: `set_config('role', 'postgres', false)::numeric` } })).toMatch(/AS112: .*calls set_config/);
    expect(await bad({ op: 'update', compute: { paid: 'hours * :nope' } })).toMatch(/:nope is not one of its parameters/);
    expect(await bad({ op: 'update', set: { total: 5 } })).toMatch(/total is computed from other columns/);
    expect(await bad({ op: 'list', when: { status: 'open' } }, [])).toMatch(/when = \{column: value\} is for update, delete, get and claim/);
    expect(await bad({ op: 'list', near: { lat: 1, lng: 2, lat_column: 'nope', lng_column: 'lng' } }, [])).toMatch(/lat_column and lng_column are columns/);
    expect(await err(`SELECT agentsql.create_entity('x', '[{"name":"a","type":"numeric","computed":"now()"}]', 'd', 'work', 'true')`))
      .toMatch(/a computed value uses only the row's own columns/);
  });
});
