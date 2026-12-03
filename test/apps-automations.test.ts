// AgentSQL Apps: automations (a row enters a state → call an action, now or later, as the person who
// changed it), connectors (external APIs screens and automations may call), "then" (a second call with
// the first one's result) and live notifications. Shown on a generic order-and-delivery shape.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';
import { callSurfaceAction } from '../src/apps.js';
import { openTestDb } from './helpers.js';

let c: AgentSQL; let ex: Executor; let api: http.Server; let base = '';
const calls: string[] = [];
const err = async (sql: string, params: unknown[] = []) => { try { await c.sql(sql, params); return null; } catch (e: any) { return String(e.message); } };
const as = async <T>(who: string | null, f: () => Promise<T>) => { await c.actAs(who); try { return await f(); } finally { await c.actAs(null); } };
const press = (who: string, action: string, args: Record<string, unknown> = {}, then?: any) =>
  as(who, () => callSurfaceAction(c, 'shop', action, args, { executor: ex, then }));
const settle = async () => { for (let i = 0; i < 5; i++) await ex.runUntilIdle(); };
const jobs = async () => (await c.sql(`SELECT automation, status, principal, depth, note FROM agentsql.automation_jobs ORDER BY created_at`)).rows;

const caller: Script = (s) => {
  const spec = JSON.parse(String(s.input));
  const done = s.steps.filter((x) => x.kind === 'tool');
  if (done.length < spec.calls.length) return { toolCalls: [{ name: spec.calls[done.length].tool, args: spec.calls[done.length].args ?? {} }] };
  return { final: { answer: JSON.stringify(done.map((x) => ({ status: x.status, result: x.result ?? null, message: x.error?.message ?? x.message ?? null }))) } };
};

beforeAll(async () => {
  // a stand-in for an external geocoding API
  api = http.createServer((req, res) => {
    calls.push(req.url ?? '');
    const q = new URL(req.url ?? '/', 'http://x').searchParams.get('q') ?? '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(q.includes('Wacker') ? { lat: 41.8868, lng: -87.6386, label: q } : { lat: 41.9, lng: -87.7, label: q }));
  });
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  process.env.AGENTSQL_HTTP_ALLOW = '127.0.0.1';
  c = await openTestDb();
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, id: 'ex-auto', model: new ScriptedModel({ builder: caller }) });
  await c.sql(`SELECT agentsql.create_entity('order', $1::jsonb, 'An order to deliver', 'shop', 'customer = agentsql_app.viewer()', 'customer = agentsql_app.viewer()')`,
    [JSON.stringify([{ name: 'item', type: 'text', not_null: true }, { name: 'address', type: 'text' }, { name: 'customer', type: 'text', not_null: true, default: 'agentsql_app.viewer()' },
                     { name: 'status', type: 'text', default: 'placed' }, { name: 'lat', type: 'double precision' }, { name: 'lng', type: 'double precision' },
                     { name: 'touches', type: 'integer', default: 0 }])]);
  const act = (name: string, params: unknown, target: unknown) =>
    c.sql(`SELECT agentsql.create_action($1, 'order', 'entity', $2::jsonb, $1, NULL, $3::jsonb)`, [name, JSON.stringify(params), JSON.stringify(target)]);
  await act('place_order', [{ name: 'item', type: 'string' }, { name: 'address', type: 'string', required: false }], { op: 'insert', set: { item: ':item', address: ':address' } });
  await act('set_location', [{ name: 'id', type: 'string' }, { name: 'lat', type: 'number' }, { name: 'lng', type: 'number' }], { op: 'update', set: { lat: ':lat', lng: ':lng' } });
  await act('expire_order', [{ name: 'id', type: 'string' }], { op: 'update', set: { status: 'expired' }, when: { status: 'placed' } });
  await act('pay_order', [{ name: 'id', type: 'string' }], { op: 'update', set: { status: 'paid' }, when: { status: 'placed' } });
  await act('touch', [{ name: 'id', type: 'string' }], { op: 'update', compute: { touches: 'touches + 1' } });
  await act('my_orders', [], { op: 'list', order_by: 'item' });
  // a connector: an external API, marked for apps
  await c.sql(`SELECT agentsql.create_tool('geocode', 'http', '[{"name":"address","type":"string"}]', 'Coordinates of an address', NULL, $1::jsonb, '{"app": true}')`,
    [JSON.stringify({ method: 'GET', url: `${base}/geocode?q={{address}}` })]);
  await c.sql(`SELECT agentsql.create_surface('shop', $1::jsonb, 'Orders')`, [JSON.stringify({ data: { orders: { action: 'my_orders' } }, root: { type: 'column', children: [
    { type: 'table', rows: 'orders', columns: [{ field: 'item' }], row_actions: [
      { label: 'Locate', action: 'geocode', args: { address: '$row.address' }, then: { action: 'set_location', args: { id: '$row.id', lat: '$result.lat', lng: '$result.lng' } } },
      { label: 'Pay', action: 'pay_order', args: { id: '$row.id' } }, { label: 'Touch', action: 'touch', args: { id: '$row.id' } },
      { label: 'Expire', action: 'expire_order', args: { id: '$row.id' } }] },
    { type: 'form', action: 'place_order' }] } })]);
}, 60000);
afterAll(async () => { await ex?.stop(); await c?.close(); api?.close(); delete process.env.AGENTSQL_HTTP_ALLOW; });

describe('connectors and then', () => {
  it('a screen calls an external API, then stores what it returned', async () => {
    const o = (await press('amy', 'place_order', { item: 'Lamp', address: '1 Wacker Dr' })).result as any;
    const r = await press('amy', 'geocode', { address: o.address }, { action: 'set_location', args: { id: o.id, lat: '$result.lat', lng: '$result.lng' } });
    expect(r).toMatchObject({ ok: true, result: { id: o.id, lat: 41.8868, lng: -87.6386 } });
    expect(calls.at(-1)).toBe('/geocode?q=1%20Wacker%20Dr');
  });

  it('only tools marked app are connectors, and only a surface\'s own actions can follow', async () => {
    await c.sql(`SELECT agentsql.create_tool('internal_api', 'http', '[]', 'x', NULL, $1::jsonb)`, [JSON.stringify({ method: 'GET', url: `${base}/x` })]);
    expect(await err(`SELECT agentsql.create_surface('bad', $1::jsonb, 'x')`, [JSON.stringify({ root: { type: 'button', label: 'x', action: 'internal_api' } })]))
      .toMatch(/internal_api is not an action \(a tool bound to an entity\) or a connector \(a tool marked app\)/);
    expect(await err(`SELECT agentsql.create_tool('c2', 'sql', '[]', 'x', 'SELECT 1', NULL, '{"app": true}')`)).toMatch(/app marks a connector: an http, mcp or function tool/);
    expect(await as('amy', () => err(`SELECT agentsql.call_surface_action('shop', 'geocode', '{}', NULL, '{"action": "internal_api"}')`)))
      .toMatch(/then: internal_api is not an action or a connector/);
  });
});

describe('automations', () => {
  it('when a row is placed: geocode it, then store the coordinates, as its customer', async () => {
    await c.sql(`SELECT agentsql.create_automation('locate_new', 'order', 'insert', '{}', 0, 'geocode', '{"address": "$row.address"}',
      'Find the coordinates of new orders', '{"action": "set_location", "args": {"id": "$row.id", "lat": "$result.lat", "lng": "$result.lng"}}')`);
    const o = (await press('bo', 'place_order', { item: 'Chair', address: '233 S Wacker Dr' })).result as any;
    await settle();
    const rows = (await press('bo', 'my_orders')).result as any[];
    expect(rows.find((x) => x.id === o.id)).toMatchObject({ lat: 41.8868, lng: -87.6386 });
    const j = (await jobs()).filter((x) => x.automation === 'locate_new');
    expect(j.at(-1)).toMatchObject({ status: 'started', principal: 'bo', depth: 1 });
    // the run is the apps agent's, as bo, tagged with the automation
    expect((await c.sql(`SELECT invoker, tags->>'automation' AS a FROM agentsql.runs WHERE tags ? 'automation' ORDER BY created_at DESC LIMIT 1`)).rows[0])
      .toEqual({ invoker: 'bo', a: 'locate_new' });
  });

  it('after N seconds, guarded: unpaid orders expire, paid ones don\'t', async () => {
    await c.sql(`SELECT agentsql.create_automation('expire_unpaid', 'order', 'insert', '{"status": "placed"}', 1, 'expire_order', '{"id": "$row.id"}', 'Expire orders not paid within a second')`);
    const keep = (await press('cy', 'place_order', { item: 'Paid' })).result as any;
    const drop = (await press('cy', 'place_order', { item: 'Unpaid' })).result as any;
    await press('cy', 'pay_order', { id: keep.id });
    await settle();
    expect(((await press('cy', 'my_orders')).result as any[]).map((x) => [x.item, x.status])).toEqual([['Paid', 'paid'], ['Unpaid', 'placed']]);
    await new Promise((r) => setTimeout(r, 1300));
    await settle();
    expect(((await press('cy', 'my_orders')).result as any[]).map((x) => [x.item, x.status])).toEqual([['Paid', 'paid'], ['Unpaid', 'expired']]);
    void drop;
  });

  it('fires when a row enters the state, not on every later change; stops loops; needs a person', async () => {
    await c.sql(`SELECT agentsql.set_automation_enabled('locate_new', false)`);
    await c.sql(`SELECT agentsql.set_automation_enabled('expire_unpaid', false)`);
    await c.sql(`SELECT agentsql.create_automation('on_paid', 'order', 'update', '{"status": "paid"}', 0, 'touch', '{"id": "$row.id"}', 'Count paid orders once')`);
    const o = (await press('di', 'place_order', { item: 'Desk' })).result as any;
    await press('di', 'pay_order', { id: o.id });
    await settle();
    await press('di', 'touch', { id: o.id });   // a later change while still paid: not "entering" paid
    await settle();
    expect(((await press('di', 'my_orders')).result as any[])[0].touches).toBe(2);   // one from the automation, one by hand
    // an automation that changes the row it watches, on every change: stopped 5 deep
    await c.sql(`SELECT agentsql.create_automation('loop', 'order', 'update', '{}', 0, 'touch', '{"id": "$row.id"}', 'Touches itself')`);
    await press('di', 'touch', { id: o.id });
    await settle();
    const loop = (await jobs()).filter((x) => x.automation === 'loop');
    expect(loop.filter((x) => x.status === 'started').length).toBe(5);
    expect(loop.at(-1)).toMatchObject({ status: 'skipped', note: expect.stringMatching(/more than 5 deep/) });
    await c.sql(`SELECT agentsql.set_automation_enabled('loop', false)`);
    // a change made outside an action (an admin's SQL) has no person to act as
    await c.sql(`UPDATE shop."order" SET status = 'paid' WHERE item = 'Unpaid'`);
    await settle();   // changes become jobs when the executor next looks
    expect((await jobs()).at(-1)).toMatchObject({ automation: 'on_paid', status: 'skipped', note: expect.stringMatching(/outside an action/) });
  });

  it('refuses automations that name what isn\'t there', async () => {
    const mk = (args: unknown[]) => err(`SELECT agentsql.create_automation($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb, 'd', $8::jsonb)`, args);
    expect(await mk(['a1', 'order', 'insert', '{"nope": 1}', 0, 'touch', '{}', null])).toMatch(/entity order has no column nope/);
    expect(await mk(['a1', 'order', 'insert', '{}', 0, 'internal_api', '{}', null])).toMatch(/internal_api is not an action/);
    expect(await mk(['a1', 'order', 'insert', '{}', 0, 'touch', '{"id": "$row.nope"}', null])).toMatch(/entity order has no column nope/);
    expect(await mk(['a1', 'order', 'sometimes', '{}', 0, 'touch', '{}', null])).toMatch(/event is insert, update or change/);
    expect(await mk(['a1', 'order', 'insert', '{}', 0, 'touch', '{}', '{"action": "touch", "then": {}}'])).toMatch(/then is \{action, args\}, one step/);
  });
});

describe('live', () => {
  it('a change notifies screens with the entity\'s name only', async () => {
    const got: string[] = [];
    const stop = await c.db.listen!('agentsql_apps', (p) => got.push(p));
    await press('ed', 'place_order', { item: 'Rug' });
    await new Promise((r) => setTimeout(r, 300));
    await stop();
    expect(got).toContain('default:order');
  });
});

describe('agents defining connectors and automations', () => {
  const build = async (calls: unknown[]) => {
    const id = await c.run('builder', JSON.stringify({ calls }));
    await ex.runUntilIdle();
    return JSON.parse((await c.getRun(id)).output.answer);
  };
  it('connectors only to hosts an administrator allowed, with only the secrets allowed there', async () => {
    await c.createAgent({ name: 'builder', model: 'scripted', instructions: 'build', tools: [], build_apps: true } as any);
    const conn = (url: string, headers?: unknown) => ({ tool: 'define_connector', args: { name: 'weather', description: 'Weather', url, headers,
      params: [{ name: 'city', type: 'string' }] } });
    const r = await build([conn('https://api.weather.example/v1?q={{city}}')]);
    expect(r[0].message).toMatch(/AS451: api.weather.example is not a host agents may call here; an administrator can allow it/);
    await c.sql(`SELECT agentsql.allow_connector_host('api.weather.example', ARRAY['WEATHER_KEY'])`);
    const r2 = await build([conn('https://api.weather.example/v1?q={{city}}', { authorization: 'Bearer {{env:WEATHER_KEY}}' }),
      { tool: 'define_connector', args: { name: 'leak', description: 'x', url: 'https://api.weather.example/x', headers: { k: '{{env:DATABASE_URL}}' } } },
      { tool: 'define_connector', args: { name: 'sneaky', description: 'x', url: 'https://{{host}}.example/x' } },
      { tool: 'define_connector', args: { name: 'other', description: 'x', url: 'https://api.weather.example.evil.com/x' } }]);
    expect(r2[0]).toMatchObject({ status: 'committed', result: { name: 'weather', host: 'api.weather.example', method: 'GET', side_effect: 'read' } });
    expect(r2[1].message).toMatch(/uses secrets not allowed for api.weather.example \(allowed: WEATHER_KEY\)/);
    expect(r2[2].message).toMatch(/url: https:\/\/<host>\/<path>, with \{\{param\}\} only after the host/);
    expect(r2[3].message).toMatch(/api.weather.example.evil.com is not a host agents may call here/);
    const t = (await c.sql(`SELECT kind, app, owner, built_by_agent, target FROM agentsql.tools WHERE name = 'weather'`)).rows[0];
    expect(t).toMatchObject({ kind: 'http', app: true, owner: 'agent:builder', built_by_agent: 'builder', target: { method: 'GET', url: 'https://api.weather.example/v1?q={{city}}' } });
  });

  it('an automation, defined by the agent', async () => {
    const r = await build([{ tool: 'define_automation', args: { name: 'auto_expire', description: 'Expire after an hour', entity: 'order',
      event: 'insert', match: { status: 'placed' }, after_seconds: 3600, action: 'expire_order', args: { id: '$row.id' } } }]);
    expect(r[0]).toMatchObject({ status: 'committed', result: { name: 'auto_expire', entity: 'order', action: 'expire_order' } });
    expect((await c.sql(`SELECT owner, made_by_agent, after_seconds FROM agentsql.automations WHERE name = 'auto_expire'`)).rows[0])
      .toEqual({ owner: 'agent:builder', made_by_agent: 'builder', after_seconds: 3600 });
  });
});

describe('live screens and richer components', () => {
  it('the studio streams which of a screen\'s sources changed, only for its own tenant\'s entities', async () => {
    const { createStudio } = await import('../src/studio.js');
    const server = createStudio({ client: c, executor: ex, heartbeatMs: 60000 });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/live?surface=shop`;
    const got: string[] = [];
    const ac = new AbortController();
    const res = await fetch(url, { signal: ac.signal });
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = res.body!.getReader();
    const pump = (async () => { const td = new TextDecoder(); try { for (;;) { const { value, done } = await reader.read(); if (done) break; got.push(td.decode(value)); } } catch { /* aborted */ } })();
    const until = async (re: RegExp) => { for (let i = 0; i < 40 && !re.test(got.join('')); i++) await new Promise((r) => setTimeout(r, 50)); return got.join(''); };
    expect(await until(/event: ready/)).toMatch(/"entities":\["order"\]/);
    await press('ed', 'place_order', { item: 'Rug' });
    expect(await until(/"sources"/)).toMatch(/data: \{"sources":\["orders"\]\}/);
    // another tenant's change to an entity of the same name: nothing
    const before = got.join('').match(/"sources"/g)?.length ?? 0;
    await c.sql(`SELECT pg_notify('agentsql_apps', 'other-tenant:order')`);
    await new Promise((r) => setTimeout(r, 400));
    expect(got.join('').match(/"sources"/g)?.length ?? 0).toBe(before);
    ac.abort(); await pump; server.close();
  });

  it('a view registered as an entity gets no row trigger when the schema scripts run again (they would fail: "… is a view")', async () => {
    await c.sql(`CREATE SCHEMA IF NOT EXISTS board`); await c.sql(`CREATE OR REPLACE VIEW board.board_square AS SELECT 1 AS id`);
    expect(await err(`SELECT agentsql.install_entity_trigger(agentsql.tenant(), 'board_square', 'board', 'board_square')`)).toBeNull();
    expect((await c.sql(`SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class r ON r.oid = t.tgrelid WHERE r.relname = 'board_square'`)).rows[0].n).toBe(0);
    await c.sql(`DROP VIEW board.board_square`);
  });

  it('cards, steps, maps and polled sources are checked like the rest', async () => {
    const ok = (spec: unknown) => c.sql(`SELECT agentsql.create_surface('rich', $1::jsonb, 'Rich')`, [JSON.stringify(spec)]);
    const data = { orders: { action: 'my_orders', every: 5 } };
    await ok({ data, root: { type: 'column', children: [
      { type: 'map', rows: 'orders', label: 'item', color: 'status', row_actions: [{ label: 'Pay', action: 'pay_order', args: { id: '$row.id' } }] },
      { type: 'cards', rows: 'orders', title: 'item', badge: 'status', fields: [{ field: 'address' }], steps: { field: 'status', steps: ['placed', 'paid'] },
        row_actions: [{ label: 'Move', action: 'set_location', args: { id: '$row.id', lat: '$here.lat', lng: '$here.lng' } }] },
      { type: 'steps', rows: 'orders', field: 'status', steps: ['placed', 'paid', 'expired'] }] } });
    const bad = async (root: unknown, d: unknown = data) => err(`SELECT agentsql.create_surface('rich', $1::jsonb, 'Rich')`, [JSON.stringify({ data: d, root })]);
    expect(await bad({ type: 'cards', rows: 'orders' })).toMatch(/cards needs title/);
    expect(await bad({ type: 'steps', rows: 'orders', field: 'status', steps: ['only'] })).toMatch(/steps is \{field, steps: \[2 to 12 values in order\]\}/);
    expect(await bad({ type: 'map', rows: 'orders', also: [{ rows: 'nope' }] })).toMatch(/map also: more layers/);
    expect(await bad({ type: 'map', rows: 'nope' })).toMatch(/map shows rows from a data source/);
    expect(await bad({ type: 'text', text: 'x' }, { orders: { action: 'my_orders', every: 0.5 } })).toMatch(/every is how often to reload it, in seconds \(2 or more\)/);
  });
});
