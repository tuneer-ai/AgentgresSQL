// AgentSQL Apps: views (joins and totals over entities) and workflows (several actions in one
// transaction), on a small store: a catalog, carts, checkout that takes stock for every item or for none,
// and sales totals per seller.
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
  return { final: { answer: JSON.stringify(done.map((x) => ({ tool: x.tool, status: x.status, result: x.result ?? null, message: x.error?.message ?? null }))) } };
};
const build = async (calls: { tool: string; args: Record<string, unknown> }[]) => {
  const id = await c.run('maker', JSON.stringify({ calls }));
  await ex.runUntilIdle();
  return JSON.parse((await c.getRun(id)).output.answer) as any[];
};
const as = async <T>(who: string, f: () => Promise<T>) => { await c.actAs(who); try { return await f(); } finally { await c.actAs(null); } };
const press = (who: string, action: string, args: Record<string, unknown> = {}) => as(who, () => callSurfaceAction(c, 'store', action, args, { executor: ex })) as Promise<any>;
const ok = async (who: string, action: string, args: Record<string, unknown> = {}) => {
  const r = await press(who, action, args);
  expect(r.ok, `${who} ${action}: ${r.message ?? r.error}`).toBe(true);
  return r.result;
};
const err = async (sql: string, params: unknown[] = []) => { try { await c.sql(sql, params); return null; } catch (e: any) { return String(e.message); } };
const A = (name: string, entity: string, op: string, more: Record<string, unknown> = {}) => ({ tool: 'define_action', args: { name, description: name.replace(/_/g, ' '), entity, op, ...more } });

beforeAll(async () => {
  c = await openTestDb();
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, id: 'ex-store', model: new ScriptedModel({ maker: caller }) });
  await c.createAgent({ name: 'maker', model: 'scripted', instructions: 'build', tools: [], build_apps: true, max_defined: 100, max_steps: 80 } as any);
  const out = await build([
    { tool: 'define_entity', args: { name: 'product', description: 'Something for sale', access: 'custom', who_can_see: 'true', who_can_change: 'true', columns: [
      { name: 'seller', type: 'text', required: true, default: 'agentsql_app.viewer()' }, { name: 'name', type: 'text', required: true },
      { name: 'price', type: 'numeric', required: true, min: 0 }, { name: 'stock', type: 'integer', default: 0, min: 0 }] } },
    { tool: 'define_entity', args: { name: 'cart_item', description: 'An item in someone\'s cart', columns: [
      { name: 'product_id', type: 'uuid', required: true }, { name: 'quantity', type: 'integer', required: true, min: 1 }] } },
    { tool: 'define_entity', args: { name: 'purchase', description: 'An order', columns: [
      { name: 'status', type: 'text', default: 'placed', allowed: ['placed', 'shipped'] }, { name: 'placed_at', type: 'timestamptz', default: 'now()' }] } },
    { tool: 'define_entity', args: { name: 'line', description: 'One product in an order', access: 'custom',
      who_can_see: 'buyer = agentsql_app.viewer() OR seller = agentsql_app.viewer()', who_can_change: 'buyer = agentsql_app.viewer()', columns: [
      { name: 'purchase_id', type: 'uuid', required: true }, { name: 'product_id', type: 'uuid', required: true }, { name: 'buyer', type: 'text', required: true, default: 'agentsql_app.viewer()' },
      { name: 'seller', type: 'text', required: true }, { name: 'quantity', type: 'integer', required: true }, { name: 'unit_price', type: 'numeric', required: true },
      { name: 'total', type: 'numeric', computed: 'quantity * unit_price' }] } },
    // views: the cart with prices; sales per product for its seller
    { tool: 'define_entity', args: { name: 'cart_line', description: 'My cart, with names and prices', view: {
      from: { entity: 'cart_item', as: 'ci' }, join: [{ entity: 'product', as: 'p', on: { 'ci.product_id': 'p.id' }, type: 'inner' }],
      fields: [{ name: 'product_id', column: 'ci.product_id' }, { name: 'name', column: 'p.name' }, { name: 'seller', column: 'p.seller' },
        { name: 'quantity', column: 'ci.quantity' }, { name: 'price', column: 'p.price' }, { name: 'line_total', expr: 'ci.quantity * p.price', type: 'numeric' }] } } },
    { tool: 'define_entity', args: { name: 'sales', description: 'Units and revenue per product', view: {
      from: { entity: 'line', as: 'l' }, join: [{ entity: 'product', as: 'p', on: { 'l.product_id': 'p.id' } }],
      fields: [{ name: 'product', column: 'p.name' }, { name: 'seller', column: 'l.seller' }, { name: 'orders', agg: 'count' },
        { name: 'units', agg: 'sum', of: 'l.quantity' }, { name: 'revenue', agg: 'sum', of: 'l.total' }] } } },
    A('add_product', 'product', 'insert', { set: { name: ':name', price: ':price', stock: ':stock' } }),
    A('catalog', 'product', 'list', { search: { columns: ['name'], query: ':q' }, order_by: 'name' }),
    A('add_to_cart', 'cart_item', 'insert', { set: { product_id: ':product_id', quantity: ':quantity' } }),
    A('my_cart', 'cart_line', 'list', {}),
    A('remove_from_cart', 'cart_item', 'delete', {}),
    A('new_purchase', 'purchase', 'insert', { set: { status: 'placed' } }),
    A('take_stock', 'product', 'update', { compute: { stock: 'stock - :quantity' } }),
    A('add_line', 'line', 'insert', { set: { purchase_id: ':purchase_id', product_id: ':product_id', seller: ':seller', quantity: ':quantity', unit_price: ':unit_price' } }),
    A('my_sales', 'sales', 'list', { filter: { seller: '$viewer' } }),
    // checkout: everything in the cart, or nothing
    A('checkout', 'purchase', 'steps', { steps: [
      { name: 'cart', action: 'my_cart' },
      { name: 'order', action: 'new_purchase' },
      { name: 'stock', action: 'take_stock', foreach: '$steps.cart', args: { id: '$item.product_id', quantity: '$item.quantity' } },
      { name: 'lines', action: 'add_line', foreach: '$steps.cart', args: { purchase_id: '$steps.order.id', product_id: '$item.product_id', seller: '$item.seller', quantity: '$item.quantity', unit_price: '$item.price' } },
      { name: 'emptied', action: 'remove_from_cart', foreach: '$steps.cart', args: { id: '$item.id' } }], result: 'order' }),
    { tool: 'define_surface', args: { name: 'store', description: 'Shop', spec: { data: { products: { action: 'catalog' }, cart: { action: 'my_cart' }, sales: { action: 'my_sales' } },
      root: { type: 'column', children: [
        { type: 'form', action: 'add_product' },
        { type: 'table', rows: 'products', columns: [{ field: 'name' }, { field: 'price' }, { field: 'stock' }], row_actions: [{ label: 'Add', action: 'add_to_cart', args: { product_id: '$row.id' } }] },
        { type: 'table', rows: 'cart', columns: [{ field: 'name' }, { field: 'line_total' }], row_actions: [{ label: 'Remove', action: 'remove_from_cart', args: { id: '$row.id' } }] },
        { type: 'button', label: 'Check out', action: 'checkout' },
        { type: 'table', rows: 'sales', columns: [{ field: 'product' }, { field: 'units' }, { field: 'revenue' }] }] } } } },
  ]);
  expect(out.filter((x) => x.status !== 'committed'), JSON.stringify(out.filter((x) => x.status !== 'committed'))).toEqual([]);
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });

describe('views', () => {
  it('join entities, under each one\'s row rules: a cart shows only its owner\'s items, with prices', async () => {
    const lamp = await ok('sel', 'add_product', { name: 'Lamp', price: 30, stock: 5 });
    const rug = await ok('sel', 'add_product', { name: 'Rug', price: 120, stock: 1 });
    await ok('amy', 'add_to_cart', { product_id: lamp.id, quantity: 2 });
    await ok('amy', 'add_to_cart', { product_id: rug.id, quantity: 1 });
    await ok('bo', 'add_to_cart', { product_id: rug.id, quantity: 1 });
    const cart = await ok('amy', 'my_cart');
    expect(cart.map((x: any) => [x.name, Number(x.line_total)]).sort()).toEqual([['Lamp', 60], ['Rug', 120]]);
    expect((await ok('bo', 'my_cart')).map((x: any) => x.name)).toEqual(['Rug']);
    // a view is read-only: no write actions on it
    expect(await err(`SELECT agentsql.create_action('x', 'cart_line', 'entity', '[{"name":"id","type":"string"}]', 'x', NULL, '{"op":"delete"}')`)).toMatch(/no write condition/);
  });

  it('are checked: aliases, columns and totals must make sense', async () => {
    const bad = (spec: unknown) => err(`SELECT agentsql.create_view('v', $1::jsonb, 'x')`, [JSON.stringify(spec)]);
    expect(await bad({ from: 'nope', fields: [{ name: 'a', column: 'nope.a' }] })).toMatch(/no entity 'nope'/);
    expect(await bad({ from: 'product', fields: [{ name: 'a', column: 'product.nope' }] })).toMatch(/entity product has no column nope/);
    expect(await bad({ from: 'product', fields: [{ name: 'a', column: 'x.name' }] })).toMatch(/no entity is called x here/);
    expect(await bad({ from: 'product', fields: [{ name: 'a', agg: 'median', of: 'product.price' }] })).toMatch(/agg is count, sum, avg, min or max/);
    expect(await bad({ from: 'product', fields: [{ name: 'a', expr: 'pg_sleep(1)', type: 'text' }] })).toMatch(/calls pg_sleep/);
  });
});

describe('workflows', () => {
  it('check out: an order, stock taken, lines added and the cart emptied, in one transaction', async () => {
    const o = await ok('amy', 'checkout');
    expect(o).toMatchObject({ status: 'placed' });
    expect(await ok('amy', 'my_cart')).toEqual([]);
    const stock = Object.fromEntries((await ok('amy', 'catalog')).map((p: any) => [p.name, p.stock]));
    expect(stock).toEqual({ Lamp: 3, Rug: 0 });
    // the seller's totals, from the lines, through a view with totals
    expect((await ok('sel', 'my_sales')).map((x: any) => [x.product, Number(x.units), Number(x.revenue)]).sort()).toEqual([['Lamp', 2, 60], ['Rug', 1, 120]]);
    expect(await ok('amy', 'my_sales')).toEqual([]);
  });

  it('all or nothing: when one item is out of stock, no order is made and the cart is kept', async () => {
    const before = (await c.sql(`SELECT count(*)::int AS n FROM apps.purchase`)).rows[0].n;
    const r = await press('bo', 'checkout');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/outside what its column allows/);
    expect((await c.sql(`SELECT count(*)::int AS n FROM apps.purchase`)).rows[0].n).toBe(before);
    expect((await ok('bo', 'my_cart')).map((x: any) => x.name)).toEqual(['Rug']);
  });

  it('are checked: steps call operation actions, refer to earlier steps, and skip no policies', async () => {
    const wf = (steps: unknown) => err(`SELECT agentsql.create_action('wf', 'purchase', 'entity', '[]', 'x', NULL, $1::jsonb)`, [JSON.stringify({ op: 'steps', steps })]);
    expect(await wf([{ action: 'nope' }])).toMatch(/nope is not an operation action/);
    expect(await wf([{ action: 'take_stock', args: { id: '$steps.later.id' } }])).toMatch(/is not an earlier step/);
    expect(await wf([{ action: 'take_stock', args: { id: '$item.id' } }])).toMatch(/\$item is for a step with foreach/);
    expect(await wf([{ action: 'take_stock', args: { nope: 1 } }])).toMatch(/take_stock has no parameter nope/);
    expect(await wf([{ action: 'checkout' }])).toMatch(/a workflow can't call another workflow/);
    await c.sql(`SELECT agentsql.create_action('big_refund', 'purchase', 'entity', '[{"name":"id","type":"string"}]', 'x', NULL, '{"op":"update","set":{"status":"shipped"}}', NULL, NULL, '{"from":"manager"}')`);
    expect(await wf([{ action: 'big_refund', args: { id: 'x' } }])).toMatch(/has policies of its own/);
  });
});
