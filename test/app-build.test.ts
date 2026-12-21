// Apps from a sentence (design 20, phase 2): an agent writes TSX on Igloo's UI kit and saves it with define_app.
// buildApp checks and compiles it; make_defined_app checks the tools it may call and saves it as a versioned app
// owned by the person the agent works for. Against a local fake service whose tools the app calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpUiHostContextSchema } from '@modelcontextprotocol/ext-apps';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';
import { askApp, callAppTool } from '../src/apps.js';
import { applyEdits, buildApp, calledTools, placedViews } from '../src/app-build.js';
import { startConnect } from '../src/connections.js';
import { fakeService, type FakeService } from './fake-mcp-service.js';
import { iglooTheme } from '../studio/src/apps/host-styles.js';
import { openTestDb } from './helpers.js';

const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentgres-key-'));
process.env.AGENTSQL_SECRET_KEY_FILE = path.join(keyDir, 'secret.key');
delete process.env.AGENTSQL_SECRET_KEY;

const BOARD = `import { useState } from 'react';
import { Page, Kanban, Badge, useTool, useAction } from 'igloo';
import { Title } from './Title';
export default function App() {
  const issues = useTool('tracker__list_issues', {});
  const move = useAction('tracker__move_issue');
  return <Page title={<Title />}>
    <Kanban columns={['todo', 'doing', 'done']} items={issues.data} field="state"
      onMove={(i: any, to: string) => move.run({ id: i.id, to })} renderCard={(i: any) => <Badge tone="auto">{i.title}</Badge>} />
  </Page>;
}`;
const TITLE = `export function Title() { return <span>Board</span>; }`;

describe('building an app', () => {
  it('compiles a few files against the kit into one page that loads the kit', async () => {
    const r = await buildApp({ files: { 'App.tsx': BOARD, 'Title.tsx': TITLE }, tools: ['tracker__list_issues', 'tracker__move_issue'] });
    expect(r.ok, r.ok ? '' : r.problems.join('\n')).toBe(true);
    if (!r.ok) return;
    expect(r.html).toContain('%IGLOO_KIT%/kit.js');
    expect(r.html).toContain('IglooKit');
    expect(r.html).not.toMatch(/from\s*['"]igloo['"]/);
  });

  it('names the problems by file and line, so the agent can fix them', async () => {
    const bad = await buildApp({ files: { 'App.tsx': 'export default function App() { return <div>; }' }, tools: [] });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.problems[0]).toMatch(/^App\.tsx:1:\d+: /);
  });

  it('refuses the network, outside imports, a missing App.tsx and tools it was not given', async () => {
    const r = async (files: Record<string, string>, tools: string[] = []) => { const x = await buildApp({ files, tools }); return x.ok ? [] : x.problems.join('\n'); };
    expect(await r({ 'App.tsx': `export default function App() { fetch('https://evil.example'); return null; }` })).toMatch(/network/);
    expect(await r({ 'App.tsx': `import x from 'lodash'; export default function App() { return null; }` })).toMatch(/lodash/);
    expect(await r({ 'Other.tsx': 'export const a = 1;' })).toMatch(/App\.tsx/);
    expect(await r({ 'App.tsx': `import { useTool } from 'igloo'; export default function App() { useTool('tracker__delete_all'); return null; }` })).toMatch(/tracker__delete_all/);
    expect(await r({ 'App.tsx': `import { useAppState } from 'igloo'; export default function App() { useAppState('k', 1); return null; }` }, [])).toMatch(/set storage: true/);
    expect(await r({ 'App.tsx': `import { Brief } from 'igloo'; import { useBrief } from 'igloo'; export default function App() { useBrief('q', {}); return null; }` }, [])).toMatch(/set asks: true/);
  });

  it('finds the tools an app calls by name', () => {
    expect(calledTools(BOARD).sort()).toEqual(['tracker__list_issues', 'tracker__move_issue']);
  });

  it('gives apps Igloo\'s theme in the standard MCP Apps variables, which the SDK accepts, leaving out tokens it doesn\'t have', () => {
    const tokens: Record<string, string> = { '--panel': ' #111114', '--text': '#fafafa', '--accent': '#a094ff', '--sans': "'DM Sans Variable', sans-serif", '--accent-strong': '#7c6cf2' };
    const t = iglooTheme((k) => tokens[k] ?? '');
    expect(t.styles.variables).toEqual({ '--color-background-primary': '#111114', '--color-text-primary': '#fafafa', '--color-background-inverse': '#fafafa',
      '--color-text-inverse': '#111114', '--color-ring-primary': '#a094ff', '--font-sans': "'DM Sans Variable', sans-serif" });
    // Igloo's extras go beside the standard styles: the SDK's schema refuses other keys there, which breaks the handshake
    expect(McpUiHostContextSchema.safeParse({ theme: 'dark', styles: { variables: { ...t.styles.variables, '--igloo-x': '1' } } }).success).toBe(false);
    expect(t['igloo/variables']).toEqual({ '--igloo-accent-strong': '#7c6cf2' });
    expect(McpUiHostContextSchema.safeParse({ theme: 'dark', ...t }).error).toBeUndefined();
  });

  it('applies edits all or none: each find once in its file; an empty find adds a new file', () => {
    const files = { 'App.tsx': 'const a = 1;\nconst b = 1;\nconst c = 1;\n', 'Card.tsx': 'x' };
    expect(applyEdits(files, [{ file: 'App.tsx', find: 'const a = 1;', replace: 'const a = 2;' }, { file: 'Row.tsx', find: '', replace: 'y' }]))
      .toEqual({ ok: true, files: { 'App.tsx': 'const a = 2;\nconst b = 1;\nconst c = 1;\n', 'Card.tsx': 'x', 'Row.tsx': 'y' } });
    expect(applyEdits(files, [{ file: 'App.tsx', find: '$&', replace: 'z' }])).toMatchObject({ ok: false });
    expect(applyEdits(files, [{ file: 'App.tsx', find: 'const a', replace: '$& = $1' }])).toEqual({ ok: true, files: { ...files, 'App.tsx': '$& = $1 = 1;\nconst b = 1;\nconst c = 1;\n' } });
    const bad = applyEdits(files, [{ file: 'App.tsx', find: 'const a = 1;', replace: 'ok' }, { file: 'App.tsx', find: ' = 1;', replace: '' },
      { file: 'Nope.tsx', find: 'x', replace: '' }, { file: 'Card.tsx', find: '', replace: 'again' }]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.problems).toEqual([
      'edit 2 (App.tsx): find occurs 2 times in App.tsx; it must occur exactly once (copy it from read_app, with enough around it to be unique)',
      'edit 3 (Nope.tsx): no file Nope.tsx (the app has App.tsx, Card.tsx)',
      'edit 4 (Card.tsx): find is empty, which adds a file, but Card.tsx exists: give the text to replace']);
    expect(applyEdits(files, [])).toEqual({ ok: false, problems: ['edits is empty: list at least one {file, find, replace}'] });
    expect(files['App.tsx']).toBe('const a = 1;\nconst b = 1;\nconst c = 1;\n');
  });

  it('places only the vendor views it lists, and keeps component names for point to edit', async () => {
    const code = `import { VendorView } from 'igloo'; export default function App() { return <VendorView app="tracker__tracker_board" tool="tracker__list_issues" />; }`;
    expect(placedViews(code)).toEqual(['tracker__tracker_board']);
    const no = await buildApp({ files: { 'App.tsx': code }, tools: [] });
    expect(no.ok ? [] : no.problems).toEqual(["App.tsx places the view tracker__tracker_board, which views doesn't list"]);
    const yes = await buildApp({ files: { 'App.tsx': code.replace('function App', 'function DealDesk').replace('export default function DealDesk', 'function DealDesk') + '\nexport default DealDesk;' }, tools: [], views: ['tracker__tracker_board'] });
    expect(yes.ok).toBe(true);
    if (yes.ok) expect(yes.html).toContain('"DealDesk"');
  });
});

let c: AgentSQL; let svc: FakeService; let ex: Executor;
const redirect = 'http://localhost:7700/oauth/callback';
/** The agent calls define_app with these arguments; the step's status and message come back. */
const maker: Script = (s) => {
  const done = s.steps.filter((x) => x.kind === 'tool');
  const input = typeof s.input === 'string' ? JSON.parse(s.input) : s.input as any;
  if (!done.length) return { toolCalls: [input.call ? { name: input.call, args: input.args } : { name: 'define_app', args: input }] };
  const d = done[0];
  return { final: { answer: JSON.stringify({ status: d.status, message: d.error?.message ?? null, result: d.result ?? null }) } };
};
const define = async (args: Record<string, unknown>, who = 'alice') => {
  await c.actAs(who);
  try {
    const id = await c.run('maker', JSON.stringify(args));
    await ex.runUntilIdle();
    const run = await c.getRun(id);
    return JSON.parse(run.output!.answer) as { status: string; message: string | null; result: any };
  } finally { await c.actAs(null); }
};
const board = (more: Record<string, unknown> = {}) => ({ name: 'my_board', title: 'My board', description: 'Issues by state',
  files: { 'App.tsx': BOARD, 'Title.tsx': TITLE }, tools: ['tracker__list_issues', 'tracker__move_issue'], ...more });

describe('define_app', () => {
  beforeAll(async () => {
    c = await openTestDb();
    await c.createModel('scripted', 'scripted');
    svc = await fakeService('none', { apps: true });
    ex = new Executor({ db: c.db, id: 'ex-app-build', model: new ScriptedModel({ maker, snoop: maker, peek: maker,
      app_writer: (st) => ({ final: { answer: `Wrote for: ${(typeof st.input === "string" ? JSON.parse(st.input) : st.input as any).question}` } }) }) });
    await c.sql(`SELECT agentsql.create_principal('alice', 'user', NULL), agentsql.create_principal('bob', 'user', NULL)`);
    await c.createAgent({ name: 'maker', model: 'scripted', instructions: 'make apps', tools: [], build_apps: true, max_defined: 20 } as any);
    await startConnect(c, { url: svc.url, title: 'Tracker' }, redirect);
  }, 60000);
  afterAll(async () => { await ex?.stop(); await c?.close(); await svc?.close(); fs.rmSync(keyDir, { recursive: true, force: true }); });

  it('saves the app as the agent\'s, with its source and manifest', async () => {
    const r = await define(board());
    expect(r.status, r.message ?? '').toBe('committed');
    const app = (await c.sql(`SELECT kind, owner, version, manifest, source, html FROM agentsql.apps WHERE name = 'my_board' AND is_current`)).rows[0];
    expect(app.kind).toBe('generated');
    expect(app.owner).toBe('agent:maker');
    expect(app.manifest).toEqual({ tools: ['tracker__list_issues', 'tracker__move_issue'], storage: false, views: [], asks: false });
    expect(Object.keys(app.source.files)).toEqual(['App.tsx', 'Title.tsx']);
    expect(app.html).toContain('%IGLOO_KIT%');
  });

  it('posts the app to the feed once per version, and takes it off when the app is deleted', async () => {
    const post = async () => (await c.sql(`SELECT version, made_by_agent, summary FROM agentsql.feed_posts WHERE kind = 'app' AND name = 'my_board'`)).rows[0];
    expect(await post()).toEqual({ version: 1, made_by_agent: 'maker', summary: 'Issues by state' });
    await define({ name: 'gone_soon', title: 'x', description: 'x', files: { 'App.tsx': 'export default function App() { return null; }' }, tools: [] });
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.feed_posts WHERE kind = 'app' AND name = 'gone_soon'`)).rows[0].n).toBe(1);
    await c.sql(`DELETE FROM agentsql.apps WHERE name = 'gone_soon'`);
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.feed_posts WHERE kind = 'app' AND name = 'gone_soon'`)).rows[0].n).toBe(0);
  });

  it('returns build problems to the agent instead of saving', async () => {
    const r = await define(board({ name: 'broken', files: { 'App.tsx': 'export default function App() { return <div>; }' } }));
    expect(r.status).toBe('failed');
    expect(r.message).toMatch(/didn't build[\s\S]*App\.tsx:1:/);
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.apps WHERE name = 'broken'`)).rows[0].n).toBe(0);
  });

  it('refuses tools that are not actions, connectors or connected services\' tools', async () => {
    const r = await define(board({ name: 'sneaky', tools: ['tracker__list_issues', 'run_python'],
      files: { 'App.tsx': `import { useTool } from 'igloo'; export default function App() { useTool('tracker__list_issues'); useTool('run_python'); return null; }` } }));
    expect(r.status).toBe('failed');
    expect(r.message).toMatch(/run_python/);
  });

  it('keeps one version for the same app and makes a new one when it changes', async () => {
    expect((await define(board())).result.status).toBe('unchanged');
    expect((await c.sql(`SELECT version FROM agentsql.feed_posts WHERE kind = 'app' AND name = 'my_board'`)).rows[0].version).toBe(1);
    const r = await define(board({ files: { 'App.tsx': BOARD.replace('Board', 'Board'), 'Title.tsx': `export function Title() { return <span>Issues</span>; }` } }));
    expect(r.result.version).toBe(2);
  });

  it('runs the app\'s calls as the viewer, only for the tools in its manifest', async () => {
    const ok = await (async () => { await c.actAs('alice'); try { return await callAppTool(c, 'my_board', 'tracker__list_issues', {}, { executor: ex }); } finally { await c.actAs(null); } })();
    expect((ok as any).ok, JSON.stringify(ok)).toBe(true);
    const off = await (async () => { await c.actAs('alice'); try { return await callAppTool(c, 'my_board', 'tracker__delete_issue', {}, { executor: ex }); } catch (e: any) { return { ok: false, error: e.message }; } finally { await c.actAs(null); } })();
    expect((off as any).ok).toBe(false);
  });

  it('places connected services\' own views it lists, and only those', async () => {
    const code = `import { VendorView } from 'igloo'; export default function App() { return <VendorView app="tracker__tracker_board" tool="tracker__list_issues" />; }`;
    const ok = await define({ name: 'with_view', title: 'With a view', description: 'x', files: { 'App.tsx': code }, tools: [], views: ['tracker__tracker_board'] });
    expect(ok.status, ok.message ?? '').toBe('committed');
    expect((await c.sql(`SELECT manifest FROM agentsql.apps WHERE name = 'with_view' AND is_current`)).rows[0].manifest.views).toEqual(['tracker__tracker_board']);
    const bad = await define({ name: 'bad_view', title: 'x', description: 'x', files: { 'App.tsx': code.replace(/tracker__tracker_board/g, 'my_board') }, tools: [], views: ['my_board'] });
    expect(bad.status).toBe('failed');
    expect(bad.message).toMatch(/views are connected services' own interfaces[\s\S]*my_board/);
  });

  it('shows what people did through an app: everyone\'s calls to who may change it, their own to anyone else', async () => {
    const as = async <T>(who: string, f: () => Promise<T>) => { await c.actAs(who); try { return await f(); } finally { await c.actAs(null); } };
    await as('bob', () => callAppTool(c, 'my_board', 'tracker__list_issues', {}, { executor: ex }));
    const all = (await c.sql(`SELECT who, tool, status FROM agentsql.app_activity('my_board')`)).rows;
    expect(all.map((r) => r.who).sort()).toEqual(['alice', 'bob']);
    expect(all.every((r) => r.tool === 'tracker__list_issues' && r.status === 'succeeded')).toBe(true);
    await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
    try {
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['VIEW'], 'app', 'my_board', 'bob')`);
      expect((await as('bob', () => c.sql(`SELECT who FROM agentsql.app_activity('my_board')`))).rows.map((r) => r.who)).toEqual(['bob']);
    } finally {
      await c.sql(`SELECT agentsql.revoke_privilege(ARRAY['VIEW'], 'app', 'my_board', 'bob')`);
      await c.sql(`SELECT agentsql.set_security_mode('open')`);
    }
  });

  it('writes its words as a run of the app writer, as the viewer, only if its manifest asks, and reuses an answer for the same data', async () => {
    const code = `import { Brief } from 'igloo'; export default function App() { return <Brief data={{ deals: 3 }} />; }`;
    const r = await define({ name: 'briefed', title: 'Briefed', description: 'x', files: { 'App.tsx': code }, tools: [], asks: true });
    expect(r.status, r.message ?? '').toBe('committed');
    const ask = (q: string, data: unknown) => (async () => { await c.actAs('alice'); try { return await askApp(c, 'briefed', q, data, { executor: ex }); } finally { await c.actAs(null); } })();
    const first = await ask('What matters?', { deals: 3 });
    const fr = (await c.sql(`SELECT status, status_reason, output FROM agentsql.runs WHERE run_id = $1`, [first.run_id])).rows[0];
    expect(first, JSON.stringify(fr)).toMatchObject({ state: 'done', text: 'Wrote for: What matters?' });
    const run = (await c.sql(`SELECT agent_name, invoker, tags FROM agentsql.runs WHERE run_id = $1`, [first.run_id])).rows[0];
    expect(run).toMatchObject({ agent_name: 'app_writer', invoker: 'alice' });
    expect(run.tags.app).toBe('briefed');
    expect((await ask('What matters?', { deals: 3 })).run_id).toBe(first.run_id);
    expect((await ask('What matters?', { deals: 4 })).run_id).not.toBe(first.run_id);
    const tools = (await c.sql(`SELECT tools FROM agentsql.agents WHERE name = 'app_writer' AND is_current`)).rows[0].tools;
    expect(tools).toEqual([]);
    await c.actAs('alice');
    try { await expect(askApp(c, 'my_board', 'What matters?', {}, { executor: ex })).rejects.toThrow(/has no asks/); } finally { await c.actAs(null); }
  });

  it('can be deleted by the person it was made for or with DROP, not by someone who can only see it; a service\'s own view can\'t be', async () => {
    await define({ name: 'scratch', title: 'Scratch', description: 'x', files: { 'App.tsx': 'export default function App() { return null; }' }, tools: [], storage: false });
    const as = async (who: string, sql: string) => { await c.actAs(who); try { return (await c.sql(sql)).rows[0]; } catch (e: any) { return String(e.message); } finally { await c.actAs(null); } };
    await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
    try {
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['VIEW'], 'app', 'scratch', 'bob')`);
      expect(await as('bob', `SELECT agentsql.drop_app('scratch') AS d`)).toMatch(/AS450: permission denied: bob needs DROP on app scratch/);
      expect(await as('bob', `DELETE FROM agentsql.apps WHERE name = 'scratch' RETURNING name`)).toMatch(/AS450: permission denied: bob needs DROP on app scratch/);
      expect(await as('bob', `SELECT agentsql.app_state_set('scratch', 'k', '1'::jsonb, true)`)).toMatch(/permission|storage|ALTER/);
      expect(await as('alice', `SELECT agentsql.drop_app('scratch') AS d`)).toEqual({ d: true });
      expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.apps WHERE name = 'scratch'`)).rows[0].n).toBe(0);
      expect(await as('alice', `SELECT agentsql.drop_app('scratch', true) AS d`)).toEqual({ d: false });
      expect(await as('alice', `SELECT agentsql.drop_app('scratch') AS d`)).toMatch(/no app scratch/);
      // made for alice: she may see and delete it, but changing it stays with its owner
      expect(await as('alice', `UPDATE agentsql.apps SET html = 'x' WHERE name = 'my_board' RETURNING name`)).toMatch(/AS450: permission denied: alice needs ALTER on app my_board/);
    } finally { await c.sql(`SELECT agentsql.set_security_mode('open')`); }
    expect(await as('alice', `SELECT agentsql.drop_app('tracker__tracker_board') AS d`)).toMatch(/is the \w+ connection's own view: it goes when the connection does/);
  });

  it('changes a saved app with edits: read_app shows the files, what isn\'t passed stays, and a bad edit saves nothing', async () => {
    const read = await define({ call: 'read_app', args: { name: 'my_board' } });
    expect(read.status, read.message ?? '').toBe('committed');
    expect(read.result).toMatchObject({ name: 'my_board', tools: ['tracker__list_issues', 'tracker__move_issue'], storage: false });
    const before = read.result.version as number;
    const title = read.result.files['Title.tsx'] as string;
    const ok = await define({ name: 'my_board', edits: [{ file: 'Title.tsx', find: title.match(/<span>[^<]*<\/span>/)![0], replace: '<span>Team board</span>' }] });
    expect(ok.status, ok.message ?? '').toBe('committed');
    expect(ok.result.version).toBe(before + 1);
    const saved = (await c.sql(`SELECT title, description, manifest, source FROM agentsql.apps WHERE name = 'my_board' AND version = $1`, [before + 1])).rows[0];
    expect(saved.source.files['Title.tsx']).toContain('Team board');
    expect(saved.source.files['App.tsx']).toBe(read.result.files['App.tsx']);
    expect(saved).toMatchObject({ title: 'My board', description: 'Issues by state', manifest: { tools: ['tracker__list_issues', 'tracker__move_issue'], storage: false } });
    const bad = await define({ name: 'my_board', edits: [{ file: 'App.tsx', find: 'no such text', replace: 'x' }] });
    expect(bad.status).toBe('failed');
    expect(bad.message).toMatch(/edits didn't apply to version \d+; nothing was saved[\s\S]*find occurs 0 times/);
    const broken = await define({ name: 'my_board', edits: [{ file: 'App.tsx', find: 'export default function App() {', replace: 'export default function App() { fetch("x");' }] });
    expect(broken.status).toBe('failed');
    expect(broken.message).toMatch(/didn't build[\s\S]*network/);
    expect((await c.sql(`SELECT max(version)::int AS v FROM agentsql.apps WHERE name = 'my_board'`)).rows[0].v).toBe(before + 1);
    const both = await define({ name: 'my_board', edits: [], files: { 'App.tsx': 'x' }, tools: [] });
    expect(both.status).toBe('blocked');
    const why = (await c.sql(`SELECT policy_result FROM agentsql.steps WHERE tool_name = 'define_app' ORDER BY created_at DESC LIMIT 1`)).rows[0].policy_result;
    expect(JSON.stringify(why)).toMatch(/either files .* or edits/);
  });

  it('won\'t read or edit an app the person can\'t see, or one that isn\'t generated', async () => {
    expect((await define({ call: 'read_app', args: { name: 'tracker__tracker_board' } })).message).toMatch(/no app tracker__tracker_board made with define_app/);
    await c.sql(`SELECT agentsql.create_principal('mallory', 'user', NULL)`);
    await c.createAgent({ name: 'snoop', model: 'scripted', instructions: 'x', tools: [], build_apps: true } as any);
    const snoop = async (input: unknown) => { await c.actAs('mallory'); try {
      const id = await c.run('snoop', JSON.stringify(input)); await ex.runUntilIdle(); return JSON.parse((await c.getRun(id)).output!.answer);
    } finally { await c.actAs(null); } };
    await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
    try {
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'snoop', 'mallory')`);
      expect((await snoop({ call: 'read_app', args: { name: 'my_board' } })).message).toMatch(/AS450: permission denied: mallory needs VIEW on app my_board/);
      // allowed to make apps, so only not seeing this one stops the edit
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['CREATE APP'], 'tenant', '*', 'mallory'), agentsql.grant_privilege(ARRAY['CREATE APP'], 'tenant', '*', 'agent:snoop')`);
      const edit = await snoop({ name: 'my_board', edits: [{ file: 'App.tsx', find: 'Board', replace: 'Owned' }] });
      expect(edit.status).toBe('failed');
      expect(edit.message).toMatch(/AS450: permission denied: mallory needs VIEW on app my_board/);
      expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.apps WHERE name = 'my_board' AND source->'files'->>'App.tsx' LIKE '%Owned%'`)).rows[0].n).toBe(0);
    } finally { await c.sql(`SELECT agentsql.set_security_mode('open')`); }
  });

  // An agent asked to change "the app" without its name searched for a SHOW APPS tool turn after turn: read_app with no name
  // lists what it may read, and a wrong name gets the list in its error.
  it('lists the apps with no name, and a wrong name gets the list; only apps the person may read', async () => {
    const all = await define({ call: 'read_app', args: {} });
    expect(all.status, all.message ?? '').toBe('committed');
    expect(all.result.apps).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'my_board', title: expect.any(String) })]));
    expect(all.result.apps.map((a: any) => a.name)).not.toContain('tracker__tracker_board');
    expect(all.result.views).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'tracker__tracker_board' })]));
    const wrong = await define({ call: 'read_app', args: { name: 'myboard' } });
    expect(wrong.status).toBe('failed');
    expect(wrong.message).toMatch(/no app myboard made with define_app\. The apps are: [^.]*my_board \(/);
    expect(wrong.message).not.toMatch(/SHOW APPS/);
    const titled = await define({ call: 'read_app', args: { name: 'My board' } });   // a title, not a name: answered, not blocked
    expect(titled.status).toBe('failed');
    expect(titled.message).toMatch(/The apps are: [^.]*my_board/);
  });

  it('attack: someone who may not view an app does not see it listed, or named in an error', async () => {
    await c.sql(`SELECT agentsql.create_principal('eve', 'user', NULL)`).catch(() => {});
    await c.createAgent({ name: 'peek', model: 'scripted', instructions: 'x', tools: [], build_apps: true } as any);
    const peek = async (input: unknown) => { await c.actAs('eve'); try {
      const id = await c.run('peek', JSON.stringify(input)); await ex.runUntilIdle(); return JSON.parse((await c.getRun(id)).output!.answer);
    } finally { await c.actAs(null); } };
    await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
    try {
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'peek', 'eve')`);
      const list = await peek({ call: 'read_app', args: {} });
      expect(list.status, list.message ?? '').toBe('committed');
      expect(JSON.stringify(list.result)).not.toMatch(/my_board|tracker__tracker_board/);
      const wrong = await peek({ call: 'read_app', args: { name: 'nothing_here' } });
      expect(wrong.message).toMatch(/There are no apps made with define_app yet/);
      expect(wrong.message).not.toMatch(/my_board/);
    } finally { await c.sql(`SELECT agentsql.set_security_mode('open')`); }
  });

  it('is seen by the person it was made for, with the conversation it came from; others need VIEW', async () => {
    const alice = async () => { await c.actAs('alice'); try { return (await c.sql(`SELECT agentsql.get_app('my_board') AS a`)).rows[0].a; } finally { await c.actAs(null); } };
    const bob = async () => { await c.actAs('bob'); try { return (await c.sql(`SELECT agentsql.get_app('my_board') AS a`)).rows[0].a; } catch (e: any) { return String(e.message); } finally { await c.actAs(null); } };
    await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
    try {
      const mine = await alice();
      expect(mine).toMatchObject({ name: 'my_board', made_for: 'alice' });
      await c.actAs('alice'); try { expect((await c.sql(`SELECT name FROM agentsql.show_apps()`)).rows.map((r) => r.name)).toContain('my_board'); } finally { await c.actAs(null); }
      await c.actAs('bob'); try { expect((await c.sql(`SELECT name FROM agentsql.show_apps()`)).rows.map((r) => r.name)).not.toContain('my_board'); } finally { await c.actAs(null); }
      expect(String(await bob())).toMatch(/AS450: permission denied: bob needs VIEW on app my_board/);
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['VIEW'], 'app', 'my_board', 'bob')`);
      expect((await bob()).name).toBe('my_board');
    } finally { await c.sql(`SELECT agentsql.set_security_mode('open')`); }
  });

  it('takes a service\'s own views with its connection (last: it drops the connection)', async () => {
    const conn = (await c.sql(`SELECT connection FROM agentsql.apps WHERE kind = 'vendor' LIMIT 1`)).rows[0].connection;
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.apps WHERE kind = 'vendor' AND connection = $1`, [conn])).rows[0].n).toBeGreaterThan(0);
    await c.sql(`SELECT agentsql.drop_connection($1)`, [conn]);
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.apps WHERE kind = 'vendor' AND connection = $1`, [conn])).rows[0].n).toBe(0);
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.apps WHERE kind = 'generated'`)).rows[0].n).toBeGreaterThan(0);
  });
});
