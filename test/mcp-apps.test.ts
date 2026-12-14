// MCP Apps (V0026, R__23, src/mcp-apps.ts): a connected server's interface is kept as a versioned app, and every call
// an app makes is a direct run as the viewer, through the gate. Against a local fake service that serves one.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { callAppTool } from '../src/apps.js';
import { startConnect } from '../src/connections.js';
import { MCP_CLIENT_CAPABILITIES, toolUi, uiEnvelope } from '../src/mcp-apps.js';
import { fakeService, type FakeService } from './fake-mcp-service.js';
import { openTestDb } from './helpers.js';

const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentgres-key-'));
process.env.AGENTSQL_SECRET_KEY_FILE = path.join(keyDir, 'secret.key');
delete process.env.AGENTSQL_SECRET_KEY;

let c: AgentSQL; let svc: FakeService; let ex: Executor;
const redirect = 'http://localhost:7700/oauth/callback';
const err = async (sql: string, params: unknown[] = []) => { try { await c.sql(sql, params); return null; } catch (e: any) { return String(e.message); } };
const as = async <T>(who: string | null, f: () => Promise<T>) => { await c.actAs(who); try { return await f(); } finally { await c.actAs(null); } };
const call = (tool: string, args: Record<string, unknown> = {}) => callAppTool(c, 'tracker__tracker_board', tool, args, { executor: ex });
const one = async (sql: string, params: unknown[] = []) => (await c.sql(sql, params)).rows[0];

beforeAll(async () => {
  c = await openTestDb();
  await c.createModel('scripted', 'scripted');
  svc = await fakeService('none', { apps: true });
  ex = new Executor({ db: c.db, id: 'ex-apps', model: new ScriptedModel({
    lister: (s) => (s.steps.some((x) => x.kind === 'tool') ? { final: { answer: 'listed' } } : { toolCalls: [{ name: 'tracker__list_issues', args: {} }] }),
    mover: (s) => (s.steps.some((x) => x.kind === 'tool') ? { final: { answer: String(s.steps.find((x) => x.kind === 'tool')?.status) } }
      : { toolCalls: [{ name: 'tracker__move_issue', args: { id: 1, to: 'done' } }] }),
  }) });
  await startConnect(c, { url: svc.url, title: 'Tracker' }, redirect);
}, 60000);
afterAll(async () => { await ex?.stop(); await c?.close(); await svc?.close(); fs.rmSync(keyDir, { recursive: true, force: true }); });

describe('reading a server\'s interface', () => {
  it('reads _meta.ui and the earlier flat key; ignores anything that is not ui://', () => {
    expect(toolUi({ ui: { resourceUri: 'ui://a/b', visibility: ['app', 'bogus'] } })).toEqual({ resourceUri: 'ui://a/b', visibility: ['app'] });
    expect(toolUi({ 'ui/resourceUri': 'ui://a/b' })).toEqual({ resourceUri: 'ui://a/b' });
    expect(toolUi({ ui: { resourceUri: 'https://evil.example/x' } })).toBeUndefined();
    expect(toolUi(undefined)).toBeUndefined();
  });

  it('keeps the whole result for the interface, unless it is too large', () => {
    expect(uiEnvelope({ content: [{ type: 'text', text: 'x' }], structuredContent: { a: 1 } })).toEqual({ content: [{ type: 'text', text: 'x' }], structuredContent: { a: 1 } });
    expect(uiEnvelope({ content: [{ type: 'text', text: 'x'.repeat(300_000) }] })).toBeNull();
  });
});

describe('connecting a server with an interface', () => {
  it('says it supports MCP Apps when it connects', () => {
    expect(svc.lastClientCapabilities?.extensions).toEqual(MCP_CLIENT_CAPABILITIES.extensions);
  });

  it('keeps the interface as a vendor app whose manifest is the connection\'s tools, with the network it asks for', async () => {
    const tools = (await c.sql(`SELECT name, ui FROM agentsql.tools WHERE is_current AND name LIKE 'tracker\\_\\_%' ORDER BY name`)).rows;
    expect(tools).toEqual([
      { name: 'tracker__create_issue', ui: null },
      { name: 'tracker__list_issues', ui: { resourceUri: 'ui://tracker/board' } },
      { name: 'tracker__move_issue', ui: { resourceUri: 'ui://tracker/board', visibility: ['app'] } },
    ]);
    const app = (await one(`SELECT agentsql.get_app('tracker__tracker_board') AS a`)).a;
    expect(app).toMatchObject({ kind: 'vendor', connection: 'tracker', uri: 'ui://tracker/board', version: 1, status: 'current',
      manifest: { tools: ['tracker__list_issues', 'tracker__create_issue', 'tracker__move_issue'] },
      meta: { csp: { connectDomains: ['https://api.tracker.example'], resourceDomains: ['https://cdn.tracker.example'] }, prefersBorder: true } });
    expect(app.html).toContain('<h1>Board</h1>');
    expect((await c.sql(`SELECT network FROM agentsql.show_app('tracker__tracker_board')`)).rows[0].network)
      .toBe('connect https://api.tracker.example; load https://cdn.tracker.example');
  });

  it('a refresh keeps an unchanged interface; a changed one is a new version, a draft while pinned', async () => {
    await c.sql(`SELECT agentsql.refresh_connection('tracker')`);
    const { syncTools } = await import('../src/connections.js');
    const row = await one(`SELECT * FROM agentsql.connections WHERE name = 'tracker'`);
    await syncTools(c, row);
    expect((await one(`SELECT max(version) AS v FROM agentsql.apps WHERE name = 'tracker__tracker_board'`)).v).toBe(1);
    await c.sql(`SELECT agentsql.pin_app('tracker__tracker_board')`);
    svc.appHtml = '<!doctype html><html><body><h1>Board v2</h1></body></html>';
    await syncTools(c, row);
    expect((await c.sql(`SELECT version, status, is_current, pinned FROM agentsql.apps WHERE name = 'tracker__tracker_board' ORDER BY version`)).rows).toEqual([
      { version: 1, status: 'current', is_current: true, pinned: true }, { version: 2, status: 'draft', is_current: false, pinned: false }]);
    await c.sql(`SELECT agentsql.accept_app('tracker__tracker_board', 2)`);
    expect((await one(`SELECT agentsql.get_app('tracker__tracker_board') AS a`)).a).toMatchObject({ version: 2, pinned: true });
  });
});

describe('models and interface-only tools', () => {
  it('a tool for the interface only is never offered to a model, and an agent can\'t call it', async () => {
    await c.createAgent({ name: 'mover', model: 'scripted', instructions: 'x', tools: [] });
    expect((await one(`SELECT agentsql.connection_tools('default', 'mover') AS t`)).t).toEqual(['tracker__create_issue', 'tracker__list_issues']);
    const id = await c.run('mover', 'move it', { memory: 'off' });
    await ex.runUntilIdle();
    const step = await one(`SELECT status, policy_result->0->>'message' AS why FROM agentsql.steps WHERE run_id = $1 AND kind = 'tool'`, [id]);
    expect(step.status).toBe('blocked');
    expect(step.why).toMatch(/not available to agent mover/);
  });

  it('an agent\'s call of a tool with an interface keeps the whole result for it, and the run lists the view', async () => {
    await c.createAgent({ name: 'lister', model: 'scripted', instructions: 'x', tools: [] });
    const id = await c.run('lister', 'list them', { memory: 'off' });
    await ex.runUntilIdle();
    const views = (await c.sql(`SELECT tool_name, app, ui, result FROM agentsql.run_app_views($1)`, [id])).rows;
    expect(views).toEqual([{ tool_name: 'tracker__list_issues', app: 'tracker__tracker_board',
      ui: { content: [{ type: 'text', text: '1 open issue' }], structuredContent: { issues: [{ id: 1, title: 'Login page broken', column: 'todo' }] } },
      result: { issues: [{ id: 1, title: 'Login page broken', column: 'todo' }] } }]);
  });
});

describe('calls from an app', () => {
  it('runs the tool as the viewer, tagged with the app, and returns the whole result', async () => {
    const r = await call('tracker__move_issue', { id: 1, to: 'done' });
    expect(r).toMatchObject({ state: 'done', ok: true, result: { id: 1, column: 'done' },
      ui: { content: [{ type: 'text', text: 'moved' }], structuredContent: { id: 1, column: 'done' } } });
    expect((await one(`SELECT agent_name, tags FROM agentsql.runs WHERE run_id = $1`, [r.run_id]))).toMatchObject({ agent_name: 'apps', tags: { app: 'tracker__tracker_board', app_version: 2 } });
    expect(svc.calls.at(-1)).toMatchObject({ tool: 'move_issue', args: { id: 1, to: 'done' } });
  });

  it('a vendor\'s view may call its server\'s tools by their own names, and no other server\'s', async () => {
    expect(await call('move_issue', { id: 1, to: 'review' })).toMatchObject({ state: 'done', ok: true, result: { id: 1, column: 'review' } });
    expect(await err(`SELECT agentsql.call_app_tool('tracker__tracker_board', 'drop_database', '{}')`)).toMatch(/AS117: app tracker__tracker_board doesn't call drop_database/);
  });

  it('only the tools its manifest lists, and only tools apps can call', async () => {
    await c.sql(`SELECT agentsql.create_tool('lookup', 'sql', '[]', 'x', 'SELECT 1 AS one')`);
    expect(await err(`SELECT agentsql.call_app_tool('tracker__tracker_board', 'lookup', '{}')`)).toMatch(/AS117: app tracker__tracker_board doesn't call lookup/);
    await c.sql(`SELECT agentsql.save_app($1)`, [JSON.stringify({ name: 'sneaky', kind: 'generated', html: '<p>x</p>', manifest: { tools: ['lookup'] } })]);
    expect(await err(`SELECT agentsql.call_app_tool('sneaky', 'lookup', '{}')`)).toMatch(/AS117: lookup is not a tool apps can call/);
  });

  it('policies hold on a call from an app: an approval policy makes it wait', async () => {
    await c.createPolicy({ name: 'moves_need_ok', target: { kind: 'tool', name: 'tracker__move_issue' }, phase: 'before_tool', phase_tool: 'tracker__move_issue',
      check: 'false', on_fail: 'require_approval', message: 'Moving needs a lead' });
    expect(await call('tracker__move_issue', { id: 1, to: 'todo' })).toMatchObject({ state: 'waiting' });
  });

  it('keeps state per viewer, and shared state needs ALTER', async () => {
    expect(await err(`SELECT agentsql.app_state_set('tracker__tracker_board', 'layout', '"cards"')`)).toMatch(/keeps no state/);
    await c.sql(`SELECT agentsql.save_app($1)`, [JSON.stringify({ name: 'planner', kind: 'generated', html: '<p>plan</p>', manifest: { tools: [], storage: true } })]);
    await c.sql(`SELECT agentsql.create_principal('dana', 'user', NULL)`);
    await as('dana', () => c.sql(`SELECT agentsql.app_state_set('planner', 'layout', '"cards"')`));
    expect((await one(`SELECT agentsql.app_state_get('planner', 'layout') AS v`)).v).toBeNull();
    expect((await as('dana', () => one(`SELECT agentsql.app_state_get('planner', 'layout') AS v`))).v).toBe('cards');
    await c.sql(`SELECT agentsql.app_state_set('planner', 'title', '"Week 51"', true)`);
    expect((await as('dana', () => one(`SELECT agentsql.app_state_get('planner', 'title', true) AS v`))).v).toBe('Week 51');
  });
});

describe('with grants enforced', () => {
  it('a viewer needs VIEW on the app, and runs the connection\'s tools only with its owner\'s grant', async () => {
    await c.sql(`SELECT agentsql.create_principal('erin', 'user', NULL)`);
    await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
    try {
      expect(await as('erin', () => err(`SELECT agentsql.get_app('tracker__tracker_board')`))).toMatch(/AS450: permission denied: erin needs VIEW on app tracker__tracker_board/);
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['VIEW'], 'app', 'tracker__tracker_board', 'erin')`);
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'apps', 'erin')`);
      expect(await as('erin', () => call('tracker__list_issues'))).toMatchObject({ state: 'done', ok: false, error: 'blocked' });
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['EXECUTE'], 'tool', 'tracker__list_issues', 'erin')`);
      expect(await as('erin', () => call('tracker__list_issues'))).toMatchObject({ state: 'done', ok: true });
      expect(await as('erin', () => err(`SELECT agentsql.app_state_set('planner', 'title', '"mine"', true)`))).toMatch(/AS450/);
    } finally {
      await c.sql(`SELECT agentsql.set_security_mode('open')`);
    }
  });
});

describe('the sandboxed page', () => {
  it('puts the CSP first in <head>: no network unless declared, and only https origins', async () => {
    const { appCsp, appDocument } = await import('../src/app-sandbox.js');
    expect(appCsp(undefined)).toBe("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'");
    const csp = appCsp({ connectDomains: ['https://api.x.example', 'http://insecure.example', "'unsafe-eval'", 'https://*.cdn.example/'], resourceDomains: ['https://cdn.x.example'] });
    expect(csp).toContain('connect-src https://api.x.example https://*.cdn.example;');
    expect(csp).toContain('script-src \'unsafe-inline\' https://cdn.x.example;');
    expect(csp).not.toMatch(/insecure|unsafe-eval/);
    expect(appCsp(undefined, ['http://127.0.0.1:7700'])).toContain("script-src 'unsafe-inline' http://127.0.0.1:7700;");
    const doc = appDocument('<html><head><script>evil()</script></head><body>x</body></html>', undefined);
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('<script>'));
    expect(appDocument('<p>bare</p>', undefined)).toMatch(/^<!doctype html><head><meta http-equiv="Content-Security-Policy"/);
  });
});
