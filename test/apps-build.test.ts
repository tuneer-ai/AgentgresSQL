// AgentSQL Apps, built by an agent: four unrelated apps defined only through the define_* tools (as Pingu
// does with the build-app skill), then used by several people through their screens. Ride hailing with
// automatic dispatch to the nearest driver, clinic bookings, inventory with orders, and expense approvals:
// one set of building blocks, no app-specific code.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';
import { callSurfaceAction } from '../src/apps.js';
import { openTestDb } from './helpers.js';

let c: AgentSQL; let ex: Executor;
const caller: Script = (s) => {
  const spec = JSON.parse(String(s.input));
  const done = s.steps.filter((x) => x.kind === 'tool');
  if (done.length < spec.calls.length) return { toolCalls: [{ name: spec.calls[done.length].tool, args: spec.calls[done.length].args ?? {} }] };
  return { final: { answer: JSON.stringify(done.map((x) => ({ tool: x.tool_name, status: x.status, message: x.error?.message ?? null }))) } };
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
    const mine = 'owner = agentsql_app.viewer() OR status = \'available\' OR claimed_by = agentsql_app.viewer()';
    const party = 'rider = agentsql_app.viewer() OR driver = agentsql_app.viewer() OR status = \'requested\'';
    await build([
      E('driver', 'A driver and where they are', [
        { name: 'owner', type: 'text', required: true, default: 'agentsql_app.viewer()' }, { name: 'name', type: 'text', required: true }, { name: 'vehicle', type: 'text' },
        { name: 'status', type: 'text', default: 'offline', allowed: ['offline', 'available', 'dispatched'] },
        { name: 'lat', type: 'double precision' }, { name: 'lng', type: 'double precision' }, { name: 'claimed_by', type: 'text' }, { name: 'ride_id', type: 'uuid' },
        { name: 'trips', type: 'integer', default: 0, min: 0 }],
        { access: 'custom', who_can_see: 'true', who_can_change: mine }),
      E('ride', 'A ride from a pickup point', [
        { name: 'rider', type: 'text', required: true, default: 'agentsql_app.viewer()' }, { name: 'driver', type: 'text' }, { name: 'driver_id', type: 'uuid' },
        { name: 'pickup_lat', type: 'double precision', required: true }, { name: 'pickup_lng', type: 'double precision', required: true },
        { name: 'dropoff_lat', type: 'double precision' }, { name: 'dropoff_lng', type: 'double precision' },
        { name: 'status', type: 'text', default: 'requested', allowed: ['requested', 'assigned', 'picked_up', 'completed', 'cancelled', 'expired'] },
        { name: 'requested_at', type: 'timestamptz', default: 'now()' },
        { name: 'fare', type: 'numeric', computed: 'round((3 + 1.6 * 111 * sqrt(power(coalesce(dropoff_lat, pickup_lat) - pickup_lat, 2) + power((coalesce(dropoff_lng, pickup_lng) - pickup_lng) * 0.74, 2)))::numeric, 2)' }],
        { access: 'custom', who_can_see: party, who_can_change: party }),
      // drivers
      A('go_online', 'driver', 'insert', { set: { name: ':name', vehicle: ':vehicle', lat: ':lat', lng: ':lng', status: 'available' } }),
      A('move_to', 'driver', 'update', { set: { lat: ':lat', lng: ':lng' } }),
      A('my_driver', 'driver', 'list', { filter: { owner: '$viewer' } }),
      A('nearby_drivers', 'driver', 'list', { filter: { status: 'available' }, near: { lat: ':lat', lng: ':lng', lat_column: 'lat', lng_column: 'lng', within_km: 5 }, limit: 20 }),
      A('claim_nearest_driver', 'driver', 'claim', { filter: { status: 'available' }, near: { lat: ':lat', lng: ':lng', lat_column: 'lat', lng_column: 'lng' },
        set: { status: 'dispatched', claimed_by: '$viewer', ride_id: ':ride_id' } }),
      A('release_driver', 'driver', 'update', { when: { status: 'dispatched' }, set: { status: 'available', claimed_by: null, ride_id: null }, compute: { trips: 'trips + 1' } }),
      // rides
      A('request_ride', 'ride', 'insert', { set: { pickup_lat: ':pickup_lat', pickup_lng: ':pickup_lng', dropoff_lat: ':dropoff_lat', dropoff_lng: ':dropoff_lng' } }),
      A('assign_ride', 'ride', 'update', { when: { status: 'requested' }, set: { status: 'assigned', driver: ':driver', driver_id: ':driver_id' } }),
      A('cancel_ride', 'ride', 'update', { when: { status: 'requested' }, set: { status: 'cancelled' } }),
      A('pick_up', 'ride', 'update', { when: { status: 'assigned', driver: '$viewer' }, set: { status: 'picked_up' } }),
      A('complete_ride', 'ride', 'update', { when: { status: 'picked_up', driver: '$viewer' }, set: { status: 'completed' } }),
      A('expire_ride', 'ride', 'update', { when: { status: 'requested' }, set: { status: 'expired' } }),
      A('my_rides', 'ride', 'list', { order_by: 'requested_at', descending: true }),
      // what happens on its own
      AUTO('dispatch', { entity: 'ride', event: 'insert', match: { status: 'requested' }, action: 'claim_nearest_driver',
        args: { lat: '$row.pickup_lat', lng: '$row.pickup_lng', ride_id: '$row.id' },
        then: { action: 'assign_ride', args: { id: '$row.id', driver: '$result.owner', driver_id: '$result.id' } } }),
      AUTO('free_driver', { entity: 'ride', event: 'update', match: { status: 'completed' }, action: 'release_driver', args: { id: '$row.driver_id' } }),
      AUTO('expire_unassigned', { entity: 'ride', event: 'insert', match: { status: 'requested' }, after_seconds: 1, action: 'expire_ride', args: { id: '$row.id' } }),
      // screens
      S('ride', { title: 'Ride', data: { rides: { action: 'my_rides' }, drivers: { action: 'nearby_drivers', args: { lat: 41.8781, lng: -87.6298 } } }, root: { type: 'column', children: [
        { type: 'button', label: 'Request a ride here', action: 'request_ride', args: { pickup_lat: '$here.lat', pickup_lng: '$here.lng' } },
        { type: 'cards', rows: 'rides', title: 'status', badge: 'status', fields: [{ field: 'driver' }, { field: 'fare' }],
          steps: { field: 'status', steps: ['requested', 'assigned', 'picked_up', 'completed'] }, row_actions: [{ label: 'Cancel', action: 'cancel_ride', args: { id: '$row.id' } }] },
        { type: 'map', rows: 'rides', lat: 'pickup_lat', lng: 'pickup_lng', label: 'status', also: [{ rows: 'drivers', label: 'name', color: 'status' }] }] } }),
      S('drive', { title: 'Drive', data: { me: { action: 'my_driver' }, rides: { action: 'my_rides' } }, root: { type: 'column', children: [
        { type: 'form', action: 'go_online', args: { lat: '$here.lat', lng: '$here.lng' }, fields: [{ name: 'name' }, { name: 'vehicle' }] },
        { type: 'cards', rows: 'me', title: 'name', badge: 'status', fields: [{ field: 'vehicle' }, { field: 'trips' }],
          row_actions: [{ label: 'Update my position', action: 'move_to', args: { id: '$row.id', lat: '$here.lat', lng: '$here.lng' } }] },
        { type: 'cards', rows: 'rides', title: 'rider', badge: 'status', steps: { field: 'status', steps: ['assigned', 'picked_up', 'completed'] },
          row_actions: [{ label: 'Picked up', action: 'pick_up', args: { id: '$row.id' } }, { label: 'Complete', action: 'complete_ride', args: { id: '$row.id' } }] },
        { type: 'map', rows: 'me', label: 'name', also: [{ rows: 'rides', lat: 'pickup_lat', lng: 'pickup_lng', label: 'rider' }] }] } }),
    ]);
    // three drivers around the Loop
    await ok('dee', 'drive', 'go_online', { name: 'Dee', vehicle: 'Prius', lat: 41.8826, lng: -87.6233 });     // Millennium Park
    await ok('eli', 'drive', 'go_online', { name: 'Eli', vehicle: 'Civic', lat: 41.8789, lng: -87.6359 });     // Willis Tower
    await ok('fay', 'drive', 'go_online', { name: 'Fay', vehicle: 'Model 3', lat: 41.9484, lng: -87.6553 });   // Wrigley Field
  }, 120000);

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
