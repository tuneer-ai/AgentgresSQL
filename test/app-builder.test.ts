// app_builder ships with Pingu: Pingu hands it app work through an agent tool, it builds as the person who asked, the
// app shows in Pingu's conversation, and it may change what the agent that called it made, nothing else.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, turnMessages, type Script } from '../src/models.js';
import { startConnect } from '../src/connections.js';
import { APP_BUILDER, SUPER_AGENT, setupSuper } from '../examples/super.js';
import { fakeService, type FakeService } from './fake-mcp-service.js';
import { openTestDb } from './helpers.js';

const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentgres-key-'));
process.env.AGENTSQL_SECRET_KEY_FILE = path.join(keyDir, 'secret.key');
delete process.env.AGENTSQL_SECRET_KEY;

const app = (title: string) => ({ name: 'issue_board', title: 'Issue board', description: 'Open issues',
  files: { 'App.tsx': `import { Page, useTool } from 'igloo'; export default function App() { useTool('tracker__list_issues'); return <Page title="${title}" />; }` },
  tools: ['tracker__list_issues'] });
const input = (s: Parameters<Script>[0]) => (typeof s.input === 'string' ? JSON.parse(s.input) : s.input) as any;
const tools = (s: Parameters<Script>[0]) => s.steps.filter((x) => x.kind === 'tool' || x.kind === 'subagent');
const finish = (s: Parameters<Script>[0]) => {
  const d = tools(s)[0];
  return { final: { answer: JSON.stringify({ status: d?.status, message: d?.error?.message ?? null, result: d?.result ?? null }) } };
};

// Pingu hands the task on; app_builder does what the task (JSON here) says: define_app with these arguments
const scripts: Record<string, Script> = {
  [SUPER_AGENT]: (s) => (tools(s).length ? finish(s) : { toolCalls: [{ name: APP_BUILDER, args: { task: String(s.input) } }] }),
  [APP_BUILDER]: (s) => { const t = JSON.parse(input(s).task); return tools(s).length ? finish(s) : { toolCalls: [t.call ?? { name: 'define_app', args: t }] }; },
  legacy: (s) => (tools(s).length ? finish(s) : { toolCalls: [input(s).call] }),
  other: (s) => (tools(s).length ? finish(s) : { toolCalls: [input(s).call] }),
};

let c: AgentSQL; let svc: FakeService; let ex: Executor;
const runAs = async (who: string, agent: string, task: unknown) => {
  await c.actAs(who);
  try {
    const id = await c.run(agent, typeof task === 'string' ? task : JSON.stringify(task));
    await ex.runUntilIdle();
    const r = await c.getRun(id);
    return { id, run: r, out: r.output?.answer ? JSON.parse(r.output.answer) : null };
  } finally { await c.actAs(null); }
};

describe('app_builder', () => {
  beforeAll(async () => {
    c = await openTestDb();
    await c.createModel('scripted', 'scripted');
    await setupSuper(c, { model: 'scripted' });
    svc = await fakeService('none', { apps: true });
    ex = new Executor({ db: c.db, id: 'ex-app-builder', model: new ScriptedModel(scripts) });
    await c.sql(`SELECT agentsql.create_principal('alice', 'user', NULL)`);
    await startConnect(c, { url: svc.url, title: 'Tracker' }, 'http://localhost:7700/oauth/callback');
  }, 120000);
  afterAll(async () => { await ex?.stop(); await c?.close(); await svc?.close(); fs.rmSync(keyDir, { recursive: true, force: true }); });

  it('builds what Pingu hands it, as the person, and the app shows in Pingu\'s conversation', async () => {
    const { id, out } = await runAs('alice', SUPER_AGENT, JSON.stringify(app('Issues')));
    expect(out.status, JSON.stringify(out)).toBe('committed');
    const made = (await c.sql(`SELECT owner, made_by_agent FROM agentsql.apps WHERE name = 'issue_board' AND is_current`)).rows[0];
    expect(made).toEqual({ owner: `agent:${APP_BUILDER}`, made_by_agent: APP_BUILDER });
    expect((await c.sql(`SELECT agentsql.app_made_for(agentsql.tenant(), 'issue_board') AS who`)).rows[0].who).toBe('alice');
    const views = (await c.sql(`SELECT app, version, tool_name FROM agentsql.run_app_views($1)`, [id])).rows;
    expect(views).toEqual([{ app: 'issue_board', version: 1, tool_name: 'define_app' }]);
  });

  it('has every connection, also one shared with chosen agents', async () => {
    const conn = (await c.sql(`SELECT name FROM agentsql.connections LIMIT 1`)).rows[0].name;
    await c.sql(`SELECT agentsql.share_connection($1, ARRAY['nobody_else'])`, [conn]);
    expect((await c.sql(`SELECT agents FROM agentsql.connections WHERE name = $1`, [conn])).rows[0].agents).toEqual([SUPER_AGENT, APP_BUILDER, 'nobody_else']);
    expect((await c.sql(`SELECT agentsql.connection_tools(agentsql.tenant(), $1) AS t`, [APP_BUILDER])).rows[0].t).toContain('tracker__list_issues');
    expect((await c.sql(`SELECT agentsql.connection_tools(agentsql.tenant(), 'some_agent') AS t`)).rows[0].t).toEqual([]);
    await c.sql(`SELECT agentsql.share_connection($1, NULL)`, [conn]);
  });

  it('changes an app the agent that called it made, and nobody else\'s', async () => {
    // an app another agent made before app_builder shipped (as Pingu did)
    for (const name of ['legacy', 'other']) {
      await c.createAgent({ name, model: 'scripted', instructions: 'x', tools: [APP_BUILDER], build_apps: true } as any);
    }
    const old = { ...app('Old'), name: 'old_board' };
    const made = await runAs('alice', 'legacy', { call: { name: 'define_app', args: old } });
    expect(made.out?.status, JSON.stringify([made.run.status, made.run.status_reason ?? made.run.error])).toBe('committed');
    const edit = { name: 'old_board', edits: [{ file: 'App.tsx', find: 'title="Old"', replace: 'title="New"' }] };
    const task = { name: APP_BUILDER, args: { task: JSON.stringify(edit) } };

    // another agent's call: app_builder may not touch legacy's app
    const refused = await runAs('alice', 'other', { call: task });
    const why = (await c.sql(`SELECT s.error FROM agentsql.steps s JOIN agentsql.runs r USING (run_id) WHERE r.parent_run_id = $1 AND s.tool_name = 'define_app'`, [refused.id])).rows[0];
    expect(JSON.stringify(why)).toMatch(/an app named old_board already exists and isn't one you defined/);
    // on its own, without a caller: no
    const alone = await runAs('alice', APP_BUILDER, { task: JSON.stringify(edit) });
    expect(alone.out.status).toBe('failed');
    expect(alone.out.message).toMatch(/isn't one you defined/);
    expect((await c.sql(`SELECT max(version)::int AS v FROM agentsql.apps WHERE name = 'old_board'`)).rows[0].v).toBe(1);

    // called by the agent that made it: yes
    const ok = await runAs('alice', 'legacy', { call: task });
    expect(ok.run.status).toBe('succeeded');
    const v2 = (await c.sql(`SELECT version, owner, source FROM agentsql.apps WHERE name = 'old_board' AND is_current`)).rows[0];
    expect(v2.version).toBe(2);
    expect(v2.source.files['App.tsx']).toContain('title="New"');
    expect(v2.owner).toBe('agent:legacy');   // still the maker's, so the next change through it works too
  });

  // "Change the tracker board" from another conversation sent app_builder looking for the app for dozens of turns.
  // It now starts with the person's apps, where each was made and what was asked, and can search their conversations.
  it('starts with the person\'s apps and where they came from, so "the tracker board" from another conversation is found at once', async () => {
    const tA = await c.startThread(SUPER_AGENT);
    await c.sql(`UPDATE agentsql.threads SET title = 'Tracker setup' WHERE thread_id = $1`, [tA]);
    await c.actAs('alice');
    try { await c.sendMessage(tA, JSON.stringify(app('Board'))); await ex.runUntilIdle(); } finally { await c.actAs(null); }

    let first = ''; let tools: string[] = [];
    const inner = new ScriptedModel({
      [SUPER_AGENT]: scripts[SUPER_AGENT],
      [APP_BUILDER]: (sc) => {
        if (!first) { first = (turnMessages((sc as any).ctx ?? {})[0]?.content ?? '') as any; }
        return { final: { answer: 'found it' } };
      },
    });
    const seen = { call: (ctx: any) => {
      if (ctx.agent.name === APP_BUILDER && !first) { first = (turnMessages(ctx)[0].content as any[]).map((x: any) => x.text ?? '').join(''); tools = ctx.tools.map((t: any) => t.name); }
      return inner.call(ctx);
    }, complete: (...a: any[]) => (inner as any).complete(...a) };
    const ex2 = new Executor({ db: c.db, id: 'ex-app-builder-2', model: seen as any });
    const tB = await c.startThread(SUPER_AGENT);
    await c.actAs('alice');
    try { await c.sendMessage(tB, 'Change the title of my tracker board to Team'); await ex2.runUntilIdle(); } finally { await c.actAs(null); await ex2.stop(); }

    expect(first).toMatch(/Apps made for the person, this conversation's first, then newest first/);
    expect(first).toMatch(/- issue_board: Issue board, Open issues \(made in the conversation "Tracker setup"; last changed \d{4}-\d{2}-\d{2}; asked: "\{/);
    expect(first).toMatch(/Change the title of my tracker board to Team/);
    expect(tools).toEqual(expect.arrayContaining(['search_chats', 'read_chat', 'read_app']));
  }, 120000);

  it('attack: another person\'s apps are not listed for someone who may not view them', async () => {
    await c.sql(`SELECT agentsql.create_principal('mallory', 'user', NULL)`).catch(() => {});
    await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
    try {
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', $1, 'mallory')`, [APP_BUILDER]);
      const r = await runAs('mallory', APP_BUILDER, { task: JSON.stringify({ call: { name: 'read_app', args: {} } }) });
      const list = (await c.sql(`SELECT args FROM agentsql.steps WHERE run_id = $1 AND kind = 'note' AND args->>'source' = 'apps'`, [r.id])).rows;
      expect(list).toEqual([]);
      // app_builder made alice's app, but running it doesn't let mallory read it
      const read = await runAs('mallory', APP_BUILDER, { task: JSON.stringify({ call: { name: 'read_app', args: { name: 'issue_board' } } }) });
      expect(read.out).toMatchObject({ status: "failed", result: null });
      expect(read.out.message).toMatch(/AS450: permission denied: mallory needs VIEW on app issue_board/);
    } finally { await c.sql(`SELECT agentsql.set_security_mode('open')`); }
  }, 60000);
});
