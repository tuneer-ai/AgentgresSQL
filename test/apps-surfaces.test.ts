// AgentSQL Apps, phase B: surfaces. A surface is a screen stored as a spec over actions; reading its data
// and pressing its buttons are direct runs (no model) that pass the gate as the viewer, so each viewer
// sees and changes only their own rows.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, toolSchemas, type Script } from '../src/models.js';
import { callSurfaceAction } from '../src/apps.js';
import type { ModelProvider, RunContext } from '../src/types.js';
import { openTestDb } from './helpers.js';
import { createStudio } from '../src/studio.js';
import type { AddressInfo } from 'node:net';

const caller: Script = (s) => {
  const spec = JSON.parse(String(s.input));
  const done = s.steps.filter((x) => x.kind === 'tool');
  if (done.length < spec.calls.length) return { toolCalls: [{ name: spec.calls[done.length].tool, args: spec.calls[done.length].args ?? {} }] };
  return { final: { answer: JSON.stringify(done.map((x) => ({ tool: x.tool, status: x.status, result: x.result ?? null, message: x.error?.message ?? x.message ?? null }))) } };
};
class Recorder implements ModelProvider {
  calls = 0;
  private inner = new ScriptedModel({ builder: caller });
  async call(ctx: RunContext) { this.calls++; toolSchemas(ctx); return this.inner.call(ctx); }
  async complete(ctx: RunContext, p: any, purpose: any) { return (this.inner as any).complete(ctx, p, purpose); }
}

let c: AgentSQL; let ex: Executor; const model = new Recorder();
const err = async (sql: string, params: unknown[] = []) => { try { await c.sql(sql, params); return null; } catch (e: any) { return String(e.message); } };
const as = async <T>(who: string | null, f: () => Promise<T>) => { await c.actAs(who); try { return await f(); } finally { await c.actAs(null); } };
const press = (who: string, surface: string, action: string, args: Record<string, unknown> = {}) =>
  as(who, () => callSurfaceAction(c, surface, action, args, { executor: ex }));

const SPEC = {
  title: 'Triage queue',
  data: { tickets: { action: 'list_tickets', args: { status: 'open' } } },
  root: { type: 'column', children: [
    { type: 'heading', text: 'Open tickets' },
    { type: 'stat', label: 'Open', rows: 'tickets' },
    { type: 'table', rows: 'tickets', columns: [{ field: 'title', label: 'Title' }, { field: 'priority' }],
      row_actions: [{ label: 'Escalate', action: 'escalate_ticket', args: { id: '$row.id' }, refresh: ['tickets'] }] },
    { type: 'form', action: 'open_ticket', fields: [{ name: 'title', label: 'Title' }], submit: 'Open ticket', refresh: ['tickets'] },
  ] },
};

beforeAll(async () => {
  c = await openTestDb();
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, id: 'ex-surfaces', model });
  await c.sql(`SELECT agentsql.create_entity('ticket', $1::jsonb, 'A support ticket', 'support', 'owner = agentsql_app.viewer()', 'owner = agentsql_app.viewer()')`,
    [JSON.stringify([{ name: 'title', type: 'text', not_null: true }, { name: 'priority', type: 'text', default: 'p2' },
                     { name: 'status', type: 'text', default: 'open' }, { name: 'owner', type: 'text', not_null: true, default: 'agentsql_app.viewer()' }])]);
  const act = (name: string, params: unknown, target: unknown, extra = 'NULL') =>
    c.sql(`SELECT agentsql.create_action($1, 'ticket', 'entity', $2::jsonb, $1, NULL, $3::jsonb, NULL, NULL, ${extra})`, [name, JSON.stringify(params), JSON.stringify(target)]);
  await act('list_tickets', [{ name: 'status', type: 'string', required: false }], { op: 'list', filter: { status: ':status' }, order_by: 'title' });
  await act('open_ticket', [{ name: 'title', type: 'string' }], { op: 'insert', set: { title: ':title' } });
  await act('escalate_ticket', [{ name: 'id', type: 'string' }], { op: 'update', set: { priority: 'p0' } });
  await act('purge_ticket', [{ name: 'id', type: 'string' }], { op: 'delete' }, `'{"from": "leads"}'::jsonb`);
  await c.sql(`SELECT agentsql.create_tool('weather', 'http', '[]', 'w', NULL, '{"method": "GET", "url": "https://example.com"}')`);
}, 60000);
afterAll(async () => { await ex?.stop(); await c?.close(); });

describe('surface specs', () => {
  it('saves a spec over actions, listing the actions it uses', async () => {
    const r = (await c.sql(`SELECT agentsql.create_surface('triage_queue', $1::jsonb, 'Open tickets to triage') AS r`, [JSON.stringify(SPEC)])).rows[0].r;
    expect(r).toEqual({ name: 'triage_queue', version: 1, status: 'current', pinned: false });
    const s = (await c.sql(`SELECT agentsql.get_surface('triage_queue') AS s`)).rows[0].s;
    expect(s).toMatchObject({ title: 'Triage queue', version: 1, status: 'current', actions: ['list_tickets', 'escalate_ticket', 'open_ticket'] });
  });

  it('refuses specs that name what isn\'t there or isn\'t an action', async () => {
    const mk = (spec: unknown) => err(`SELECT agentsql.create_surface('bad', $1::jsonb, 'd')`, [JSON.stringify(spec)]);
    const root = (r: unknown) => ({ data: { tickets: { action: 'list_tickets' } }, root: r });
    expect(await mk(root({ type: 'iframe', src: 'https://evil' }))).toMatch(/AS116: surface bad: unknown component type 'iframe'/);
    expect(await mk({ data: { t: { action: 'open_ticket' } }, root: { type: 'text', text: 'x' } })).toMatch(/must be a read action/);
    expect(await mk({ data: { t: { action: 'weather' } }, root: { type: 'text', text: 'x' } })).toMatch(/must be a read action/);
    expect(await mk(root({ type: 'button', label: 'Go', action: 'weather' }))).toMatch(/weather is not an action \(a tool bound to an entity\)/);
    expect(await mk(root({ type: 'table', rows: 'nope', columns: [{ field: 'a' }] }))).toMatch(/rows = one of tickets, not 'nope'/);
    expect(await mk(root({ type: 'button', label: 'Go', action: 'escalate_ticket', args: { sql: 'x' } }))).toMatch(/escalate_ticket has no parameter sql/);
    expect(await mk(root({ type: 'button', label: 'Go', action: 'escalate_ticket', refresh: ['other'] }))).toMatch(/refresh lists data sources/);
    expect(await mk(root({ type: 'column', children: [{ type: 'text' }] }))).toMatch(/text needs text/);
    expect(await mk({ ...root({ type: 'text', text: 'x' }), script: 'alert(1)' })).toMatch(/unknown spec key\(s\): script/);
  });

  it('pinned: a new version waits as a draft until accepted; any version can be made current again', async () => {
    expect((await c.sql(`SELECT agentsql.pin_surface('triage_queue') AS v`)).rows[0].v).toBe(1);
    const v2 = { ...SPEC, title: 'Triage queue v2' };
    expect((await c.sql(`SELECT agentsql.create_surface('triage_queue', $1::jsonb, 'Open tickets to triage') AS r`, [JSON.stringify(v2)])).rows[0].r)
      .toEqual({ name: 'triage_queue', version: 2, status: 'draft', pinned: true });
    let s = (await c.sql(`SELECT agentsql.get_surface('triage_queue') AS s`)).rows[0].s;
    expect(s).toMatchObject({ version: 1, pinned: true, drafts: [2] });
    await c.sql(`SELECT agentsql.accept_surface('triage_queue', 2)`);
    s = (await c.sql(`SELECT agentsql.get_surface('triage_queue') AS s`)).rows[0].s;
    expect(s).toMatchObject({ version: 2, title: 'Triage queue v2', pinned: true, drafts: [] });
    await c.sql(`SELECT agentsql.accept_surface('triage_queue', 1)`);   // back
    expect((await c.sql(`SELECT agentsql.get_surface('triage_queue') AS s`)).rows[0].s).toMatchObject({ version: 1, pinned: true });
  });
});

describe('using a surface', () => {
  it('reads and changes data as the viewer, with no model', async () => {
    const before = model.calls;
    expect(await press('alice', 'triage_queue', 'open_ticket', { title: 'Login broken' })).toMatchObject({ state: 'done', ok: true, result: { title: 'Login broken', owner: 'alice' } });
    await press('alice', 'triage_queue', 'open_ticket', { title: 'Export slow' });
    await press('bob', 'triage_queue', 'open_ticket', { title: 'Bob\'s printer' });
    const a = await press('alice', 'triage_queue', 'list_tickets', { status: 'open' });
    expect((a.result as any[]).map((x) => x.title)).toEqual(['Export slow', 'Login broken']);
    const b = await press('bob', 'triage_queue', 'list_tickets', { status: 'open' });
    expect((b.result as any[]).map((x) => x.title)).toEqual(['Bob\'s printer']);
    // bob pressing Escalate on alice's row: not his to change
    const id = (a.result as any[])[1].id;
    expect(await press('bob', 'triage_queue', 'escalate_ticket', { id })).toMatchObject({ state: 'done', ok: false, error: 'not_found' });
    expect(await press('alice', 'triage_queue', 'escalate_ticket', { id })).toMatchObject({ ok: true, result: { priority: 'p0' } });
    expect(model.calls).toBe(before);   // the model was never called
    // the runs are the surface's agent's, tagged with the surface
    const runs = (await c.sql(`SELECT agent_name, tags->>'surface' AS surface, invoker FROM agentsql.runs ORDER BY created_at DESC LIMIT 1`)).rows[0];
    expect(runs).toEqual({ agent_name: 'surface', surface: 'triage_queue', invoker: 'alice' });
  });

  it('calls only what the surface names, and still waits for approvals', async () => {
    expect(await as('alice', () => err(`SELECT agentsql.call_surface_action('triage_queue', 'purge_ticket', '{}')`)))
      .toMatch(/AS117: surface triage_queue doesn't call purge_ticket/);
    const spec = { data: { tickets: { action: 'list_tickets' } }, root: { type: 'table', rows: 'tickets', columns: [{ field: 'title' }],
      row_actions: [{ label: 'Delete', action: 'purge_ticket', args: { id: '$row.id' }, confirm: 'Delete it?' }] } };
    await c.sql(`SELECT agentsql.create_surface('admin_view', $1::jsonb, 'Admin')`, [JSON.stringify(spec)]);
    const rows = (await press('alice', 'admin_view', 'list_tickets')).result as any[];
    const r = await press('alice', 'admin_view', 'purge_ticket', { id: rows[0].id });
    expect(r).toMatchObject({ state: 'waiting' });
    expect((await c.sql(`SELECT count(*)::int AS n FROM support.ticket`)).rows[0].n).toBe(3);
  });

  it('with grants enforced, the viewer needs VIEW on the surface and EXECUTE on each action', async () => {
    await c.sql(`SELECT agentsql.create_principal('carol', 'user', NULL)`);
    await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
    try {
      expect(await as('carol', () => err(`SELECT agentsql.get_surface('triage_queue')`))).toMatch(/AS450: permission denied: carol needs VIEW on surface triage_queue/);
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['VIEW'], 'surface', 'triage_queue', 'carol')`);
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'surface', 'carol')`);
      expect(await press('carol', 'triage_queue', 'list_tickets')).toMatchObject({ state: 'done', ok: false, error: 'blocked' });
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['EXECUTE'], 'tool', 'list_tickets', 'carol')`);
      expect(await press('carol', 'triage_queue', 'list_tickets')).toMatchObject({ state: 'done', ok: true, result: [] });
    } finally {
      await c.sql(`SELECT agentsql.set_security_mode('open')`);
    }
  });
});

describe('agents defining surfaces', () => {
  it('a builder agent defines the screen; a pinned one only gets a draft', async () => {
    await c.createAgent({ name: 'builder', model: 'scripted', instructions: 'build', tools: [], build_apps: true } as any);
    const run = async (calls: unknown[]) => {
      const id = await as('alice', () => c.run('builder', JSON.stringify({ calls })));
      await ex.runUntilIdle();
      return JSON.parse((await c.getRun(id)).output.answer);
    };
    const out = await run([{ tool: 'define_surface', args: { name: 'my_queue', description: 'My open tickets', spec: SPEC } }]);
    expect(out[0]).toMatchObject({ status: 'committed', result: { name: 'my_queue', version: 1, status: 'current' } });
    const s = (await c.sql(`SELECT owner, made_by_agent, intent FROM agentsql.surfaces WHERE name = 'my_queue'`)).rows[0];
    expect(s).toEqual({ owner: 'agent:builder', made_by_agent: 'builder', intent: expect.stringContaining('define_surface') });
    await c.sql(`SELECT agentsql.pin_surface('my_queue')`);
    const again = await run([{ tool: 'define_surface', args: { name: 'my_queue', description: 'My open tickets', spec: { ...SPEC, title: 'Better' } } }]);
    expect(again[0].result).toMatchObject({ version: 2, status: 'draft' });
    expect(again[0].result.note).toMatch(/draft/);
    // and it can't take over a surface it didn't make, or save a bad spec
    const bad = await run([{ tool: 'define_surface', args: { name: 'triage_queue', description: 'x', spec: SPEC } },
                           { tool: 'define_surface', args: { name: 'x_view', description: 'x', spec: { root: { type: 'script' } } } }]);
    expect(bad[0].message).toMatch(/a surface named triage_queue already exists and isn't one you defined/);
    expect(bad[1].message).toMatch(/unknown component type 'script'/);
  });
});

describe('in Studio', () => {
  it('lists surfaces, loads their data and calls their actions as the studio\'s principal', async () => {
    await c.actAs('alice');
    const server = createStudio({ client: c, token: 't', executor: ex });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const get = async (p: string) => (await fetch(base + p, { headers: { authorization: 'Bearer t' } })).json();
    const post = async (p: string, b: unknown) => (await fetch(base + p, { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    try {
      expect((await get('/api/q/surfaces')).map((x: any) => x.name)).toContain('triage_queue');
      const s = await get('/api/q/surface?name=triage_queue');
      expect(s.params.open_ticket.properties).toHaveProperty('title');
      const d = await post('/api/a/surface_data', { name: 'triage_queue' });
      expect(d.data.tickets).toMatchObject({ state: 'done', ok: true });
      expect(d.data.tickets.result.every((r: any) => r.owner === 'alice')).toBe(true);
      const r = await post('/api/a/surface_call', { name: 'triage_queue', action: 'open_ticket', args: { title: 'From Studio' } });
      expect(r).toMatchObject({ state: 'done', ok: true, result: { title: 'From Studio', owner: 'alice' } });
      expect(await post('/api/a/surface_call', { name: 'triage_queue', action: 'purge_ticket', args: {} })).toMatchObject({ error: expect.stringMatching(/doesn't call purge_ticket/) });
      expect(await post('/api/a/pin_surface', { name: 'triage_queue' })).toEqual({ version: 1 });
      expect((await get('/api/q/entities')).find((e: any) => e.name === 'ticket').actions).toEqual(['escalate_ticket', 'list_tickets', 'open_ticket', 'purge_ticket']);
    } finally {
      server.close();
      await c.actAs(null);
    }
  });
});
