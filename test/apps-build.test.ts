// AgentSQL Apps, built by an agent: four unrelated apps defined only through the define_* tools (as Pingu
// does with the build-app skill), then used by several people through their screens. Ride hailing with
// automatic dispatch to the nearest driver, clinic bookings, inventory with orders, and expense approvals:
// one set of building blocks, no app-specific code.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';
import { callSurfaceAction } from '../src/apps.js';
import { QUERIES } from '../src/studio.js';
import { openTestDb } from './helpers.js';
import { rideApp } from '../examples/apps/ride-app.js';

let c: AgentSQL; let ex: Executor;
const caller: Script = (s) => {
  const spec = JSON.parse(String(s.input));
  const done = s.steps.filter((x) => x.kind === 'tool');
  if (done.length < spec.calls.length) return { toolCalls: [{ name: spec.calls[done.length].tool, args: spec.calls[done.length].args ?? {} }] };
  return { final: { answer: JSON.stringify(done.map((x) => ({ tool: x.tool, status: x.status, message: x.error?.message ?? null }))) } };
};
/** The agent defines these, in order; every one must be accepted. */
const build = async (calls: { tool: string; args: Record<string, unknown> }[]) => {
  const id = await c.run('pingu', JSON.stringify({ calls }));
  await ex.runUntilIdle();
  const run = await c.getRun(id);
  if (!run.output?.answer) throw new Error(`the build run ended ${run.status}: ${run.status_reason} ${JSON.stringify(run.output)}`);
  const out = JSON.parse(run.output.answer) as any[];
  const bad = out.filter((x) => x.status !== 'committed');
  expect(bad, JSON.stringify(bad)).toEqual([]);
};
const as = async <T>(who: string, f: () => Promise<T>) => { await c.actAs(who); try { return await f(); } finally { await c.actAs(null); } };
/** Press something on a screen, as someone. */
const press = async (who: string, screen: string, action: string, args: Record<string, unknown> = {}) =>
  as(who, () => callSurfaceAction(c, screen, action, args, { executor: ex })) as Promise<any>;
const ok = async (who: string, screen: string, action: string, args: Record<string, unknown> = {}) => {
  const r = await press(who, screen, action, args);
  expect(r.ok, `${who} ${action}: ${r.message ?? r.error}`).toBe(true);
  return r.result;
};
const settle = async () => { for (let i = 0; i < 6; i++) await ex.runUntilIdle(); };
const E = (name: string, description: string, columns: unknown[], more: Record<string, unknown> = {}) => ({ tool: 'define_entity', args: { name, description, columns, ...more } });
const A = (name: string, entity: string, op: string, more: Record<string, unknown> = {}) => ({ tool: 'define_action', args: { name, description: name.replace(/_/g, ' '), entity, op, ...more } });
const S = (name: string, spec: unknown) => ({ tool: 'define_surface', args: { name, description: name, spec } });
const AUTO = (name: string, args: Record<string, unknown>) => ({ tool: 'define_automation', args: { name, description: name.replace(/_/g, ' '), ...args } });

beforeAll(async () => {
  c = await openTestDb();
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, id: 'ex-build', model: new ScriptedModel({ pingu: caller }) });
  await c.createAgent({ name: 'pingu', model: 'scripted', instructions: 'build apps', tools: [], build_apps: true, max_defined: 100, max_steps: 80 } as any);
}, 60000);
afterAll(async () => { await ex?.stop(); await c?.close(); });

describe('ride hailing: riders, drivers, automatic dispatch to the nearest driver', () => {
  beforeAll(async () => {
    await build(rideApp({ withinKm: 5, expireAfterSeconds: 1 }));
    // three drivers around the Loop
    await ok('dee', 'drive', 'go_online', { name: 'Dee', vehicle: 'Prius', lat: 41.8826, lng: -87.6233 });     // Millennium Park
    await ok('eli', 'drive', 'go_online', { name: 'Eli', vehicle: 'Civic', lat: 41.8789, lng: -87.6359 });     // Willis Tower
    await ok('fay', 'drive', 'go_online', { name: 'Fay', vehicle: 'Model 3', lat: 41.9484, lng: -87.6553 });   // Wrigley Field
  }, 120000);

  it('what it made is on the feed, with the run that made it; its actions count uses; search_feed doesn\'t offer it', async () => {
    const posts = (await c.sql(`SELECT kind, name, made_by_agent, made_in_run FROM agentsql.feed_posts`)).rows;
    expect(new Set(posts.map((p) => p.kind))).toEqual(new Set(['entity', 'action', 'surface', 'automation']));
    expect(posts.every((p) => p.made_by_agent === 'pingu')).toBe(true);
    const made = await (QUERIES.feed({ filter: 'made', limit: '50' }, { client: c, opts: {} } as any) as Promise<any[]>);
    expect(made.map((p) => p.run_id)).toContain(posts[0].made_in_run);
    expect(made.flatMap((p) => p.made).map((m: any) => m.kind)).toContain('surface');
    await ok('quin', 'ride', 'nearby_drivers', { lat: 41.8790, lng: -87.6355 });
    expect((await c.sql(`SELECT uses FROM agentsql.feed_posts WHERE kind = 'action' AND name = 'nearby_drivers'`)).rows[0].uses).toBeGreaterThan(0);
    const found = (await c.sql(`SELECT agentsql.feed_search(agentsql.tenant(), 'ride drivers request', NULL, NULL, NULL, 20) AS f`)).rows[0].f ?? [];
    expect(found).toEqual([]);
  });

  it('the upgrade posts what agents made before the feed showed apps', async () => {
    const before = (await c.sql(`SELECT kind, name, version, summary, made_by_agent, made_in_run FROM agentsql.feed_posts ORDER BY kind, name`)).rows;
    await c.sql(`DELETE FROM agentsql.feed_posts`);
    const migration = fs.readFileSync(path.join(import.meta.dirname, '../sql/migrations/V0027__feed_app_parts.sql'), 'utf8');
    await c.sql(migration.slice(migration.indexOf('INSERT INTO agentsql.feed_posts')));
    expect((await c.sql(`SELECT kind, name, version, summary, made_by_agent, made_in_run FROM agentsql.feed_posts ORDER BY kind, name`)).rows).toEqual(before);
  });

  it('a request is dispatched to the nearest available driver, on its own, as the rider', async () => {
    const r = await ok('rita', 'ride', 'request_ride', { pickup_lat: 41.8790, pickup_lng: -87.6355, dropoff_lat: 41.9484, dropoff_lng: -87.6553 });   // at Willis Tower
    expect(r).toMatchObject({ status: 'requested', rider: 'rita' });
    expect(Number(r.fare)).toBeGreaterThan(10);
    await settle();
    const [ride] = await ok('rita', 'ride', 'my_rides');
    expect(ride).toMatchObject({ status: 'assigned', driver: 'eli' });
    const [eli] = await ok('eli', 'drive', 'my_driver');
    expect(eli).toMatchObject({ status: 'dispatched', claimed_by: 'rita', ride_id: ride.id });
    // the nearby list for the next rider no longer has Eli
    expect((await ok('sam', 'ride', 'nearby_drivers', { lat: 41.8790, lng: -87.6355 })).map((d: any) => d.name)).toEqual(['Dee']);
  });

  it('each side sees only its rides; the driver moves it through its states; the driver is freed at the end', async () => {
    expect(await ok('dee', 'drive', 'my_rides')).toEqual([]);   // not Dee's ride, and no longer open
    expect(await ok('sam', 'ride', 'my_rides')).toEqual([]);
    const [ride] = await ok('eli', 'drive', 'my_rides');
    expect((await press('rita', 'drive', 'complete_ride', { id: ride.id })).ok).toBe(false);   // only the driver, only once picked up
    expect((await press('eli', 'drive', 'complete_ride', { id: ride.id })).message).toMatch(/in that state/);
    await ok('eli', 'drive', 'pick_up', { id: ride.id });
    await ok('eli', 'drive', 'complete_ride', { id: ride.id });
    await settle();
    expect((await ok('eli', 'drive', 'my_driver'))[0]).toMatchObject({ status: 'available', claimed_by: null, trips: 1 });
    expect((await ok('rita', 'ride', 'my_rides'))[0].status).toBe('completed');
  });

  it('several requests at once get different drivers; with none left, the request waits and then expires', async () => {
    // (one connection here, so people take turns; the dispatch jobs all run in the same pass)
    for (const who of ['ana', 'ben', 'cal']) await ok(who, 'ride', 'request_ride', { pickup_lat: 41.88, pickup_lng: -87.63 });
    await settle();
    const got = [];
    for (const who of ['ana', 'ben', 'cal']) got.push((await ok(who, 'ride', 'my_rides'))[0]);
    expect(new Set(got.map((x) => x.driver)).size).toBe(3);
    expect(got.every((x) => x.status === 'assigned')).toBe(true);
    const late = await ok('dan', 'ride', 'request_ride', { pickup_lat: 41.88, pickup_lng: -87.63 });
    await settle();
    expect((await ok('dan', 'ride', 'my_rides'))[0].status).toBe('requested');   // nobody to send
    await new Promise((r) => setTimeout(r, 1200));
    await settle();
    expect((await ok('dan', 'ride', 'my_rides'))[0]).toMatchObject({ id: late.id, status: 'expired' });
  });
});

describe('clinic bookings: claim the earliest free slot, never double-booked', () => {
  beforeAll(async () => {
    await build([
      E('slot', 'A 30-minute appointment slot', [
        { name: 'owner', type: 'text', required: true, default: 'agentsql_app.viewer()' }, { name: 'starts_at', type: 'timestamptz', required: true },
        { name: 'clinician', type: 'text', required: true }, { name: 'status', type: 'text', default: 'free', allowed: ['free', 'booked'] },
        { name: 'booked_by', type: 'text' }, { name: 'reason', type: 'text' }],
        { access: 'custom', who_can_see: "owner = agentsql_app.viewer() OR status = 'free' OR booked_by = agentsql_app.viewer()",
          who_can_change: "owner = agentsql_app.viewer() OR status = 'free' OR booked_by = agentsql_app.viewer()" }),
      A('open_slot', 'slot', 'insert', { set: { starts_at: ':starts_at', clinician: ':clinician' } }),
      A('book_first_free', 'slot', 'claim', { filter: { status: 'free', clinician: ':clinician' }, order_by: 'starts_at', set: { status: 'booked', booked_by: '$viewer', reason: ':reason' } }),
      A('cancel_booking', 'slot', 'update', { when: { status: 'booked', booked_by: '$viewer' }, set: { status: 'free', booked_by: null, reason: null } }),
      A('free_slots', 'slot', 'list', { filter: { status: 'free' }, order_by: 'starts_at' }),
      A('my_bookings', 'slot', 'list', { filter: { booked_by: '$viewer' }, order_by: 'starts_at' }),
      S('book', { title: 'Book a visit', data: { free: { action: 'free_slots' }, mine: { action: 'my_bookings' } }, root: { type: 'column', children: [
        { type: 'form', action: 'book_first_free', submit: 'Book the first free slot' },
        { type: 'cards', rows: 'mine', title: 'starts_at', subtitle: 'clinician', row_actions: [{ label: 'Cancel', action: 'cancel_booking', args: { id: '$row.id' } }] },
        { type: 'table', rows: 'free', columns: [{ field: 'starts_at' }, { field: 'clinician' }] }] } }),
      S('schedule', { title: 'My schedule', data: { free: { action: 'free_slots' } }, root: { type: 'column', children: [
        { type: 'form', action: 'open_slot', fields: [{ name: 'starts_at' }, { name: 'clinician' }] }, { type: 'table', rows: 'free', columns: [{ field: 'starts_at' }] }] } }),
    ]);
    for (const h of [9, 10, 11]) await ok('dr_li', 'schedule', 'open_slot', { starts_at: `2026-12-02T${h}:00:00Z`, clinician: 'Dr Li' });
  }, 60000);

  it('three patients get the three slots, in order; a fourth is told none is free', async () => {
    const got = [];
    for (const who of ['pat', 'quinn', 'ray']) got.push(await press(who, 'book', 'book_first_free', { clinician: 'Dr Li', reason: 'checkup' }));
    expect(got.map((r) => r.result?.starts_at?.slice?.(11, 13) ?? new Date(r.result?.starts_at).toISOString().slice(11, 13))).toEqual(['09', '10', '11']);
    expect(got.every((r) => r.ok)).toBe(true);
    expect(new Set(got.map((r) => r.result.starts_at)).size).toBe(3);
    const r = await press('sue', 'book', 'book_first_free', { clinician: 'Dr Li' });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/no slot to take right now/);
    expect(await ok('sue', 'book', 'free_slots')).toEqual([]);
    // a patient sees only their own booking; the clinician sees all three
    expect((await ok('pat', 'book', 'my_bookings')).length).toBe(1);
    expect((await press('quinn', 'book', 'cancel_booking', { id: got[0].result.id })).ok).toBe(false);   // not quinn's
  });
});

describe('inventory and orders: stock can\'t go below zero; an order is filled on its own or stays open', () => {
  beforeAll(async () => {
    await build([
      E('product', 'Something we sell', [{ name: 'sku', type: 'text', required: true }, { name: 'name', type: 'text', required: true },
        { name: 'price', type: 'numeric', required: true, min: 0 }, { name: 'stock', type: 'integer', default: 0, min: 0 }], { access: 'shared' }),
      E('purchase', 'A customer\'s order of one product', [{ name: 'product_id', type: 'uuid', required: true }, { name: 'quantity', type: 'integer', required: true, min: 1 },
        { name: 'unit_price', type: 'numeric', required: true }, { name: 'total', type: 'numeric', computed: 'quantity * unit_price' },
        { name: 'status', type: 'text', default: 'placed', allowed: ['placed', 'filled', 'cancelled'] }]),
      A('add_product', 'product', 'insert', { set: { sku: ':sku', name: ':name', price: ':price', stock: ':stock' } }),
      A('restock', 'product', 'update', { compute: { stock: 'stock + :quantity' } }),
      A('take_stock', 'product', 'update', { compute: { stock: 'stock - :quantity' } }),
      A('catalog', 'product', 'list', { search: { columns: ['name', 'sku'], query: ':q' }, order_by: 'name' }),
      A('order', 'purchase', 'insert', { set: { product_id: ':product_id', quantity: ':quantity', unit_price: ':unit_price' } }),
      A('mark_filled', 'purchase', 'update', { when: { status: 'placed' }, set: { status: 'filled' } }),
      A('my_purchases', 'purchase', 'list', {}),
      AUTO('fill', { entity: 'purchase', event: 'insert', match: { status: 'placed' }, action: 'take_stock', args: { id: '$row.product_id', quantity: '$row.quantity' },
        then: { action: 'mark_filled', args: { id: '$row.id' } } }),
      S('shop', { title: 'Shop', data: { products: { action: 'catalog' }, orders: { action: 'my_purchases' } }, root: { type: 'column', children: [
        { type: 'row', children: [{ type: 'stat', label: 'Products', rows: 'products' }, { type: 'stat', label: 'Units in stock', rows: 'products', agg: 'sum', field: 'stock' }] },
        { type: 'table', rows: 'products', columns: [{ field: 'name' }, { field: 'price' }, { field: 'stock' }],
          row_actions: [{ label: 'Buy', action: 'order', args: { product_id: '$row.id', unit_price: '$row.price' } }, { label: 'Restock', action: 'restock', args: { id: '$row.id' } }] },
        { type: 'table', rows: 'orders', columns: [{ field: 'quantity' }, { field: 'total' }, { field: 'status' }] }] } }),
      S('stock', { title: 'Stock', data: { products: { action: 'catalog' } }, root: { type: 'column', children: [
        { type: 'form', action: 'add_product' },
        { type: 'table', rows: 'products', columns: [{ field: 'sku' }, { field: 'stock' }], row_actions: [{ label: 'Take', action: 'take_stock', args: { id: '$row.id' } }] }] } }),
    ]);
  }, 60000);

  it('orders take stock and are marked filled; an order larger than the stock stays placed and the stock is untouched', async () => {
    const lamp = await ok('ops', 'stock', 'add_product', { sku: 'L-1', name: 'Desk lamp', price: 30, stock: 5 });
    await ok('kim', 'shop', 'order', { product_id: lamp.id, quantity: 3, unit_price: 30 });
    await settle();
    expect((await ok('kim', 'shop', 'my_purchases'))[0]).toMatchObject({ status: 'filled', total: '90' });
    expect((await ok('kim', 'shop', 'catalog', { q: 'lamp' }))[0].stock).toBe(2);
    await ok('lou', 'shop', 'order', { product_id: lamp.id, quantity: 4, unit_price: 30 });
    await settle();
    expect((await ok('lou', 'shop', 'my_purchases'))[0].status).toBe('placed');
    expect((await ok('lou', 'shop', 'catalog'))[0].stock).toBe(2);
    const r = await press('lou', 'stock', 'take_stock', { id: lamp.id, quantity: 4 });
    expect(r.message).toMatch(/outside what its column allows/);
    expect(await ok('kim', 'shop', 'my_purchases')).toHaveLength(1);   // lou's order isn't kim's
  });
});

describe('expense approvals: only the named approver approves, once', () => {
  beforeAll(async () => {
    const party = 'submitter = agentsql_app.viewer() OR approver = agentsql_app.viewer()';
    await build([
      E('expense', 'An expense someone submits for approval', [{ name: 'submitter', type: 'text', required: true, default: 'agentsql_app.viewer()' },
        { name: 'approver', type: 'text', required: true }, { name: 'amount', type: 'numeric', required: true, min: 0 }, { name: 'what', type: 'text', required: true },
        { name: 'status', type: 'text', default: 'submitted', allowed: ['submitted', 'approved', 'rejected', 'paid'] }, { name: 'note', type: 'text' },
        { name: 'decided_at', type: 'timestamptz' }],
        { access: 'custom', who_can_see: party, who_can_change: party }),
      A('submit_expense', 'expense', 'insert', { set: { approver: ':approver', amount: ':amount', what: ':what' } }),
      A('approve', 'expense', 'update', { when: { status: 'submitted', approver: '$viewer' }, set: { status: 'approved', decided_at: '$now' } }),
      A('reject', 'expense', 'update', { when: { status: 'submitted', approver: '$viewer' }, set: { status: 'rejected', note: ':note', decided_at: '$now' },
        params: [{ name: 'note', type: 'string', required: true, description: 'Why' }] }),
      A('to_review', 'expense', 'list', { filter: { approver: '$viewer', status: 'submitted' } }),
      A('my_expenses', 'expense', 'list', { filter: { submitter: '$viewer' } }),
      S('expenses', { title: 'Expenses', data: { mine: { action: 'my_expenses' }, review: { action: 'to_review' } }, root: { type: 'column', children: [
        { type: 'form', action: 'submit_expense' },
        { type: 'cards', rows: 'review', title: 'what', subtitle: 'submitter', fields: [{ field: 'amount' }],
          row_actions: [{ label: 'Approve', action: 'approve', args: { id: '$row.id' } }, { label: 'Reject', action: 'reject', args: { id: '$row.id' } }] },
        { type: 'cards', rows: 'mine', title: 'what', badge: 'status', steps: { field: 'status', steps: ['submitted', 'approved', 'paid'] } }] } }),
    ]);
  }, 60000);

  it('the approver sees it to review; others can\'t approve it; a rejection asks why', async () => {
    const e = await ok('nia', 'expenses', 'submit_expense', { approver: 'omar', amount: 120, what: 'Team lunch' });
    expect(await ok('omar', 'expenses', 'to_review')).toHaveLength(1);
    expect(await ok('pia', 'expenses', 'to_review')).toHaveLength(0);
    expect((await press('nia', 'expenses', 'approve', { id: e.id })).ok).toBe(false);   // not her own
    expect((await press('pia', 'expenses', 'approve', { id: e.id })).ok).toBe(false);   // can't even see it
    // the screen asks for what the row doesn't give: reject's note is required
    const s = (await c.sql(`SELECT agentsql.get_surface('expenses') AS s`)).rows[0].s;
    expect(s.params.reject.required).toContain('note');
    await ok('omar', 'expenses', 'approve', { id: e.id });
    expect((await press('omar', 'expenses', 'approve', { id: e.id })).message).toMatch(/in that state/);
    expect((await ok('nia', 'expenses', 'my_expenses'))[0]).toMatchObject({ status: 'approved' });
  });
});
