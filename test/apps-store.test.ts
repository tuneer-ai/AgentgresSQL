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
// an agent asked to change an app: reads the spec from the request, makes it dark with a board of orders, saves a draft
const designer: Script = (s) => {
  const text = typeof s.input === 'string' ? s.input : JSON.stringify(s.input);
  const done = s.steps.filter((x) => x.kind === 'tool');
  if (done.length) return { final: { answer: done.map((x) => `${x.tool}: ${x.status} ${x.error?.message ?? ''}`).join('; ') } };
  const m = /```json\n([\s\S]*?)\n```/.exec(text.replace(/\\n/g, '\n').replace(/\\"/g, '"'));
  const spec = JSON.parse(m![1]);
  const name = /surface `([a-z_]+)`/.exec(text)![1];
  spec.theme = { ...(spec.theme ?? {}), mode: 'dark', accent: '#f59e0b' };
  spec.pages.orders = { title: 'Orders', data: { mine: { action: 'my_cart' } }, root: { type: 'kanban', rows: 'mine', group: 'name', columns: ['Lamp', 'Rug'], title: 'name' } };
  return { toolCalls: [{ name: 'define_surface', args: { name, description: 'The shop', spec, draft: !text.includes('NO DRAFT') } }] };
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
  ex = new Executor({ db: c.db, id: 'ex-store', model: new ScriptedModel({ maker: caller, designer }) });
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

describe('apps of pages: theme, navigation, page parameters, inputs', () => {
  const shop = {
    title: 'Corner Shop',
    theme: { accent: '#0f766e', mode: 'light', radius: 'lg', density: 'comfortable', font: 'rounded', logo: 'CS', subtitle: 'Local goods' },
    nav: 'tabs', home: 'browse', menu: ['browse', 'cart', 'sell'],
    data: { cart: { action: 'my_cart' } },
    pages: {
      browse: { title: 'Browse', icon: '🛍️', data: { products: { action: 'catalog', args: { q: '$input.q' } } }, root: { type: 'column', children: [
        { type: 'input', name: 'q', input: 'search', placeholder: 'Search products' },
        { type: 'cards', rows: 'products', title: 'name', value: { field: 'price', format: 'currency' }, columns: 3, row_open: { page: 'product', args: { id: '$row.id' } },
          row_actions: [{ label: 'Add to cart', action: 'add_to_cart', args: { product_id: '$row.id', quantity: 1 }, kind: 'primary' }] }] } },
      product: { title: 'Product', params: ['id'], data: { one: { action: 'catalog', args: { q: '$param.name' } } }, root: { type: 'detail', rows: 'one', title: 'name',
        fields: [{ field: 'price', format: 'currency' }, { field: 'stock', format: 'number' }] } },
      cart: { title: 'Cart', icon: '🛒', root: { type: 'column', children: [
        { type: 'table', rows: 'cart', columns: [{ field: 'name' }, { field: 'quantity', format: 'number' }, { field: 'line_total', format: 'currency' }] },
        { type: 'stat', label: 'Total', rows: 'cart', agg: 'sum', field: 'line_total', format: 'currency', size: 'lg' },
        { type: 'button', label: 'Check out', action: 'checkout', open: 'browse', width: 'full' }] } },
      sell: { title: 'Sales', data: { sales: { action: 'my_sales' } }, root: { type: 'grid', columns: 2, children: [
        { type: 'chart', rows: 'sales', x: 'product', y: ['units', 'revenue'], kind: 'bar' },
        { type: 'tabs', tabs: [{ label: 'Table', children: [{ type: 'table', rows: 'sales', columns: [{ field: 'product' }, { field: 'revenue', format: 'currency' }] }] }] }] } },
    },
  };

  it('a multi-page app is checked as a whole: every page\'s sources and actions, navigation targets, the theme', async () => {
    const r = (await c.sql(`SELECT agentsql.create_surface('shop', $1::jsonb, 'The shop') AS r`, [JSON.stringify(shop)])).rows[0].r;
    expect(r.version).toBeGreaterThan(0);
    const acts = (await c.sql(`SELECT actions FROM agentsql.surfaces WHERE name = 'shop' AND is_current`)).rows[0].actions;
    expect([...acts].sort()).toEqual(['add_to_cart', 'catalog', 'checkout', 'my_cart', 'my_sales']);
    const bad = async (patch: (s: any) => void) => { const s = structuredClone(shop); patch(s); return err(`SELECT agentsql.create_surface('shop2', $1::jsonb, 'x')`, [JSON.stringify(s)]); };
    expect(await bad((s) => { s.theme.accent = 'red'; })).toMatch(/theme accent is a colour like #2a78d6/);
    expect(await bad((s) => { s.theme.css = 'body{}'; })).toMatch(/theme css: use accent/);
    expect(await bad((s) => { s.home = 'nope'; })).toBeNull();   // a home that isn't a page is left out
    expect(await bad((s) => { s.pages.browse.root.children[1].row_open = { page: 'nope' }; })).toMatch(/row_open is a page/);
    expect(await bad((s) => { s.pages.cart.root.children[2].open = 'nope'; })).toMatch(/open is a page/);
    expect(await bad((s) => { s.pages.sell.root.children[0].rows = 'cart_x'; })).toMatch(/page sell: chart shows rows from a data source/);
    expect(await bad((s) => { s.pages.sell.root.children[0].kind = 'radar'; })).toMatch(/kind: bar, line, area or pie/);
    expect(await bad((s) => { s.pages.browse.root.children[0].input = 'color'; })).toMatch(/input is text, search, number/);
    expect(await bad((s) => { s.pages.browse.root.children[1].tone = 'neon'; })).toMatch(/tone is default, muted/);
    expect(await bad((s) => { s.pages.cart.root.children.push({ type: 'image', src: 'javascript:alert(1)' }); })).toMatch(/src is an https:\/\/ address/);
    // a page's sources are its own: another page can't show them
    expect(await bad((s) => { s.pages.cart.root.children.push({ type: 'table', rows: 'products', columns: [{ field: 'name' }] }); })).toMatch(/page cart: table shows rows/);
  });

  it('the studio loads a page\'s sources with its parameters and the screen\'s inputs, and nothing else', async () => {
    const { ACTIONS } = await import('../src/studio.js');
    const sd = (a: Record<string, unknown>) => as('amy', () => ACTIONS.surface_data({ name: 'shop', ...a }, { client: c, opts: { client: c, executor: ex } as any })) as Promise<any>;
    const all = await sd({ page: 'browse', inputs: {} });
    expect(Object.keys(all.data).sort()).toEqual(['cart', 'products']);
    expect(all.data.products.result.map((p: any) => p.name)).toEqual(['Lamp', 'Rug']);
    const lamp = await sd({ page: 'browse', sources: ['products'], inputs: { q: 'lam' } });
    expect(lamp.data.products.result.map((p: any) => p.name)).toEqual(['Lamp']);
    const one = await sd({ page: 'product', params: { name: 'Rug' } });
    expect(one.data.one.result.map((p: any) => p.name)).toEqual(['Rug']);
    // only "$input."/"$param." args take outside values; a value that isn't one of those stays as the spec says
    expect((await sd({ page: 'sell', inputs: { seller: 'sel' } })).data.sales.result).toEqual([]);
    await expect(sd({ page: 'nope' })).rejects.toThrow(/no page nope/);
  });
});

describe('customizing an app', () => {
  it('a person asks for a change in words; the agent saves a draft they preview, then use or discard', async () => {
    await c.createAgent({ name: 'designer', model: 'scripted', instructions: 'change apps', tools: [], build_apps: true } as any);
    const { ACTIONS } = await import('../src/studio.js');
    const ctx = { client: c, opts: { client: c, executor: ex } as any };
    const before = (await c.sql(`SELECT version FROM agentsql.surfaces WHERE name = 'shop' AND is_current`)).rows[0].version;
    const job = await ACTIONS.customize_app({ name: 'shop', request: 'Make it dark, with an amber accent and a board of orders', agent: 'designer' }, ctx) as any;
    expect(job).toMatchObject({ agent: 'designer' });
    await ex.runUntilIdle();
    expect((await c.getRun(job.run_id)).status).toBe('succeeded');
    const s = (await c.sql(`SELECT agentsql.get_surface('shop') AS s`)).rows[0].s;
    expect(s.version).toBe(before);                      // what people use hasn't changed
    expect(s.drafts.length).toBe(1);
    const draft = (await c.sql(`SELECT agentsql.get_surface('shop', $1) AS s`, [s.drafts[0]])).rows[0].s;
    expect(draft).toMatchObject({ status: 'draft', made_by_agent: 'designer', spec: { theme: { mode: 'dark', accent: '#f59e0b' } } });
    expect(Object.keys(draft.spec.pages)).toContain('orders');
    // the conversation has the request, with the spec, for the person to follow and continue
    const msgs = await c.threadMessages(job.thread_id);
    expect(msgs[0].content).toMatch(/Change the app "Corner Shop" \(surface `shop`, version \d+\): Make it dark/);
    expect(msgs[0].content).toMatch(/- checkout \(purchase, write\)/);
    // an agent can't replace a screen someone else made: only a draft
    const r = await ACTIONS.customize_app({ name: 'shop', request: 'NO DRAFT please', agent: 'designer' }, ctx) as any;
    await ex.runUntilIdle();
    expect((await c.getRun(r.run_id)).output?.answer).toMatch(/define_surface: failed .*save your version as a draft/);
    // use it, then a later draft is discarded
    await ACTIONS.accept_surface({ name: 'shop', version: draft.version }, ctx);
    expect((await c.sql(`SELECT agentsql.get_surface('shop') AS s`)).rows[0].s.spec.theme.mode).toBe('dark');
    const d2 = (await c.sql(`SELECT agentsql.create_surface('shop', $1::jsonb, 'x', '{"draft": true}') AS r`, [JSON.stringify(shop2())])).rows[0].r;
    await ACTIONS.discard_surface({ name: 'shop', version: d2.version }, ctx);
    expect((await c.sql(`SELECT agentsql.get_surface('shop') AS s`)).rows[0].s.drafts).toEqual([]);
  });
});
function shop2() { return { title: 'x', root: { type: 'text', text: 'x' } }; }

describe('specs as models write them', () => {
  it('common shapes are read for what they mean, and every page\'s problem comes back at once', async () => {
    const r = (await c.sql(`SELECT agentsql.create_surface('loose', $1::jsonb, 'x') AS r`, [JSON.stringify({
      title: 'Loose', description: 'dropped',
      pages: [{ key: 'home', title: 'Home', theme: { accent: '#16a34a' }, root: [{ type: 'heading', text: 'Hi' }, { type: 'table', rows: 'p', columns: [{ field: 'name' }] }],
                data: { p: { action: 'catalog' } } },
              { name: 'about', title: 'About', children: [{ type: 'text', text: 'x' }] }] })])).rows[0].r;
    const s = (await c.sql(`SELECT spec FROM agentsql.surfaces WHERE name = 'loose' AND version = $1`, [r.version])).rows[0].spec;
    expect(s.menu).toEqual(['home', 'about']);
    expect(s.theme).toEqual({ accent: '#16a34a' });
    expect(s.pages.home.root).toMatchObject({ type: 'column', children: [{ type: 'heading' }, { type: 'table' }] });
    expect(s.pages.about.root.type).toBe('column');
    const e = await err(`SELECT agentsql.create_surface('loose2', $1::jsonb, 'x')`, [JSON.stringify({ pages: {
      a: { title: 'A', root: { type: 'nope' } }, b: { title: 'B', root: { type: 'table', rows: 'zz', columns: [{ field: 'x' }] } } } })]);
    expect(e).toMatch(/page a: unknown component type 'nope'.*; page b: table shows rows from a data source.*\(2 problems\)/);
  });
});

describe('upgrades', () => {
  it('the schema\'s repeatable scripts run again over a database that has views', async () => {
    const fs = await import('node:fs');
    for (const f of ['R__14_apps.sql', 'R__15_surfaces.sql', 'R__16_automations.sql', 'R__17_views_workflows.sql']) {
      await c.db.exec(fs.readFileSync(new URL(`../sql/repeatable/${f}`, import.meta.url), 'utf8'));
    }
    expect((await ok('amy', 'catalog')).length).toBeGreaterThan(0);
  });
});

describe('navigation as models write it', () => {
  it('menu entries as objects or among the pages, a home or nav that isn\'t one: kept to what makes sense', async () => {
    const r = (await c.sql(`SELECT agentsql.create_surface('nav_loose', $1::jsonb, 'x') AS r`, [JSON.stringify({
      title: 'Game', home: 'nowhere', nav: 'top',
      pages: { lobby: { title: 'Lobby', root: { type: 'text', text: 'hi' } }, game: { title: 'Game', root: { type: 'text', text: 'x' } },
               menu: [{ page: 'game', label: 'Play' }, 'lobby', 'ghost', 'game'] } })])).rows[0].r;
    const s = (await c.sql(`SELECT spec FROM agentsql.surfaces WHERE name = 'nav_loose' AND version = $1`, [r.version])).rows[0].spec;
    expect(s.menu).toEqual(['game', 'lobby']);
    expect(Object.keys(s.pages).sort()).toEqual(['game', 'lobby']);
    expect(s.home).toBeUndefined();
    expect(s.nav).toBeUndefined();
  });
});

describe('calls as models write them', () => {
  it('a call nested under call/on_click, or with action as an object, is read for what it means; a call with no action says where it is', async () => {
    const spec = { data: { p: { action: 'catalog' } }, root: { type: 'column', children: [
      { type: 'button', label: 'Add', on_click: { action: 'add_product', args: { name: 'x', price: 1 } } },
      { type: 'button', label: 'Add 2', action: { name: 'add_product', arguments: { name: 'y', price: 2 } } },
      { type: 'table', rows: 'p', columns: [{ field: 'name' }], row_actions: [{ label: 'Cart', call: { action: 'add_to_cart', args: { product_id: '$row.id' } } }] }] } };
    const r = (await c.sql(`SELECT agentsql.create_surface('calls', $1::jsonb, 'x') AS r`, [JSON.stringify(spec)])).rows[0].r;
    const s = (await c.sql(`SELECT spec FROM agentsql.surfaces WHERE name = 'calls' AND version = $1`, [r.version])).rows[0].spec;
    expect(s.root.children[0]).toMatchObject({ action: 'add_product', args: { name: 'x' } });
    expect(s.root.children[1]).toMatchObject({ action: 'add_product', args: { name: 'y' } });
    expect(s.root.children[2].row_actions[0]).toMatchObject({ action: 'add_to_cart' });
    expect(await err(`SELECT agentsql.create_surface('calls2', $1::jsonb, 'x')`, [JSON.stringify({ root: { type: 'button', label: 'Play' } })]))
      .toMatch(/button 'Play': no action given: a call is \{action/);
  });
});

describe('boards', () => {
  it('a board of squares from rows or from a record\'s fields; strings where components belong say what to use', async () => {
    await c.sql(`SELECT agentsql.create_surface('board1', $1::jsonb, 'x')`, [JSON.stringify({ data: { p: { action: 'catalog' } }, root: { type: 'column', children: [
      { type: 'board', rows: 'p', label: 'name', columns: 3, click: { action: 'add_to_cart', args: { product_id: '$row.id', quantity: 1 } } },
      { type: 'board', rows: 'p', cells: ['name', 'price'], columns: 2 }] } })]);
    expect(await err(`SELECT agentsql.create_surface('board2', $1::jsonb, 'x')`, [JSON.stringify({ data: { p: { action: 'catalog' } }, root: { type: 'grid', columns: 3, children: ['b1', 'b2'] } })]))
      .toMatch(/"b1" is not a component.*use a board/);
    expect(await err(`SELECT agentsql.create_surface('board3', $1::jsonb, 'x')`, [JSON.stringify({ data: { p: { action: 'catalog' } }, root: { type: 'board', rows: 'p', click: { label: 'x' } } })]))
      .toMatch(/board click: no action given/);
  });
});

describe('a game, from the building blocks', () => {
  it('tic-tac-toe: squares on a board, a move takes a free square for whoever\'s turn it is and passes the turn', async () => {
    const out = await build([
      { tool: 'define_entity', args: { name: 'ttt_game', description: 'The game', access: 'shared', columns: [{ name: 'turn', type: 'text', default: 'X', allowed: ['X', 'O'] }] } },
      { tool: 'define_entity', args: { name: 'ttt_square', description: 'A square', access: 'shared', columns: [{ name: 'position', type: 'integer', required: true }, { name: 'mark', type: 'text', allowed: ['X', 'O'] }] } },
      A('new_game', 'ttt_game', 'insert', { set: { turn: 'X' } }),
      A('add_square', 'ttt_square', 'insert', { set: { position: ':position' } }),
      A('games', 'ttt_game', 'list', { limit: 1 }),
      A('squares', 'ttt_square', 'list', { order_by: 'position' }),
      A('mark_square', 'ttt_square', 'update', { when: { mark: null }, set: { mark: ':mark' } }),
      A('pass_turn', 'ttt_game', 'update', { compute: { turn: "CASE WHEN turn = 'X' THEN 'O' ELSE 'X' END" } }),
      A('play', 'ttt_square', 'steps', { steps: [
        { name: 'game', action: 'games' },
        { name: 'square', action: 'mark_square', args: { id: ':id', mark: '$steps.game.turn' } },
        { name: 'next', action: 'pass_turn', args: { id: '$steps.game.id' } }], result: 'square' }),
      { tool: 'define_surface', args: { name: 'ttt', description: 'Tic-tac-toe', spec: { data: { sq: { action: 'squares' }, g: { action: 'games' } }, root: { type: 'column', children: [
        { type: 'cards', rows: 'g', title: 'turn' },
        { type: 'board', rows: 'sq', label: 'mark', columns: 3, click: { action: 'play', args: { id: '$row.id' } } },
        { type: 'button', label: 'Add square', action: 'add_square' }, { type: 'button', label: 'New', action: 'new_game' }] } } } },
    ]);
    expect(out.filter((x) => x.status !== 'committed'), JSON.stringify(out.filter((x) => x.status !== 'committed'))).toEqual([]);
    const p = (who: string, a: string, args: Record<string, unknown> = {}) => as(who, () => callSurfaceAction(c, 'ttt', a, args, { executor: ex })) as Promise<any>;
    await p('x1', 'new_game');
    for (let i = 1; i <= 9; i++) await p('x1', 'add_square', { position: i });
    const sq = (await p('x1', 'squares')).result;
    expect((await p('x1', 'play', { id: sq[4].id })).result).toMatchObject({ position: 5, mark: 'X' });
    expect((await p('o1', 'play', { id: sq[0].id })).result).toMatchObject({ position: 1, mark: 'O' });
    const taken = await p('x1', 'play', { id: sq[4].id });
    expect(taken.ok).toBe(false);                                   // a taken square can't be played, and the turn stays
    expect((await p('x1', 'games')).result[0].turn).toBe('X');
  });
});
