/**
 * Pingu, the super agent (examples/super.ts): every tool's success and failure paths, its policies,
 * workspace isolation and sharing, crash recovery, replay, shadow mode, asking the user, enforced
 * grants, and the shipped Studio template. The model is scripted; the web is a fake fetch.
 */
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUERIES } from '../src/studio.js';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';
import { ExecutorCrash, HttpToolAdapter, SqlToolAdapter } from '../src/tools.js';
import { importBundle } from '../src/bundles.js';
import { APP_BUILDER, APP_BUILDER_SKILLS, SUPER_AGENT, SUPER_INSTRUCTIONS, SUPER_POLICY_TESTS, SUPER_SKILLS, setupSuper, superScripts, superTemplate } from '../examples/super.js';
import { openTestDb } from './helpers.js';

let c: AgentSQL;
let ex: Executor;
const fetched: { url: string; headers: Record<string, string> }[] = [];

/** A stand-in for the web: a local SearXNG answers like the real one (JSON API on); any other https URL returns a page. */
let searxng: 'up' | 'down' | 'no-json' = 'up';
const hit = (n: number) => ({ url: `https://example.org/${n}`, title: `Result ${n}`, content: `Snippet ${n}`, engine: 'duckduckgo', engines: ['duckduckgo'],
  score: 1 / n, category: 'general', positions: [n], parsed_url: ['https', 'example.org', `/${n}`, '', '', ''], template: 'default.html' });
const fakeFetch = (async (url: string, init: any) => {
  fetched.push({ url: String(url), headers: init?.headers ?? {} });
  if (String(url).startsWith('http://localhost:8080/')) {
    if (searxng === 'down') throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8080'), { code: 'ECONNREFUSED' }) });
    if (searxng === 'no-json') return new Response('<html>403 Forbidden</html>', { status: 403 });
    return new Response(JSON.stringify({ query: 'postgres manuals', number_of_results: 0, results: [
      { ...hit(1), url: 'https://www.postgresql.org/docs/', title: 'PostgreSQL docs', content: 'Manuals', publishedDate: '2026-11-01T00:00:00' },
      hit(2), hit(3), hit(4), hit(5)], answers: [], corrections: [], infoboxes: [], suggestions: ['postgres docs'], unresponsive_engines: [] }), { status: 200 });
  }
  if (String(url) === 'https://www.postgresql.org/docs/') return new Response('<!doctype html><html><head><title>PostgreSQL docs</title><style>body{}</style><script>track()</script></head>'
    + '<body><nav><a href="/">Home</a> · <a href="/download">Download</a></nav><main><h1>PostgreSQL 16 manual</h1><p>The official manual &amp; reference.</p></main>'
    + '<footer>© 2026</footer></body></html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  return new Response('not found', { status: 404 });
}) as unknown as typeof fetch;

// Two small agents to check that subagents share their parent's workspace.
const childWriter: Script = (s) => s.done('write_file') ? { final: { answer: 'written' } }
  : { toolCalls: [{ name: 'write_file', args: { path: 'shared/note.txt', content: 'from the child' } }] };
const parentReader: Script = (s) => {
  if (!s.done('ask_child')) return { toolCalls: [{ name: 'ask_child', args: { task: 'write the note' } }] };
  const r = s.last('read_file');
  if (!r) return { toolCalls: [{ name: 'read_file', args: { path: 'shared/note.txt' } }] };
  return { final: { answer: r.status === 'committed' ? r.result[0].content : `missing: ${r.message}` } };
};

const scripts = { ...superScripts(), child_writer: childWriter, parent_reader: parentReader };
const mkExecutor = (db: AgentSQL, id = 'ex-super', sql?: any) =>
  new Executor({ db: db.db, id, model: new ScriptedModel(scripts), adapters: { http: new HttpToolAdapter(fakeFetch), ...(sql ? { sql } : {}) }, leaseSeconds: 30 });

async function run(input: string, opts: Record<string, unknown> = {}) {
  const id = await c.run(SUPER_AGENT, input, opts);
  await ex.runUntilIdle();
  return c.getRun(id);
}
const tools = (r: any) => (r.steps as any[]).filter((s) => s.kind === 'tool');
const step = (r: any, tool: string) => tools(r).filter((s) => s.tool_name === tool).at(-1);
const files = async (runId: string) => (await c.sql(
  `SELECT f.path, f.content FROM workspace.files f JOIN agentsql.runs r ON r.root_run_id = f.root_run_id WHERE r.run_id = $1 ORDER BY f.path`, [runId])).rows;

beforeAll(async () => {
  c = await openTestDb();
  await c.createModel('scripted', 'scripted');
  await setupSuper(c, { model: 'scripted' });
  ex = mkExecutor(c);
}, 60000);
afterAll(async () => { await ex?.stop(); await c?.close(); });

describe('Pingu: built from Agentgres primitives', () => {
  it('uses only SQL, code and HTTP tools, policies with passing tests, and a personality', async () => {
    const t = (await c.sql(`SELECT name, kind, side_effect, idempotency FROM agentsql.tools WHERE is_current ORDER BY name`)).rows;
    expect(t.map((x: any) => `${x.name}:${x.kind}`)).toEqual(['app_builder:agent', 'edit_file:sql', 'explore_context:sql', 'forget_about_user:sql', 'list_files:sql', 'read_chat:sql', 'read_file:sql', 'recall:sql', 'remember:sql', 'remember_about_user:sql',
      'run_python:code', 'search_chats:sql', 'share_memory:sql', 'view_image:sql', 'web_fetch:http', 'web_search:http', 'write_file:sql']);
    expect(t.find((x: any) => x.name === 'edit_file')).toMatchObject({ side_effect: 'write', idempotency: 'none' });
    expect(await c.testPolicies()).toMatchObject({ tests: SUPER_POLICY_TESTS.length, failed: 0, passed: true });
    const a = (await c.sql(`SELECT instructions, memory_scope, budget_usd::float8 AS budget, max_steps, options FROM agentsql.agents WHERE name = $1 AND is_current`, [SUPER_AGENT])).rows[0];
    expect(a.instructions).toBe(SUPER_INSTRUCTIONS);
    expect(a.instructions).toMatch(/^You are Pingu/);
    expect(a).toMatchObject({ memory_scope: 'super_memory', budget: 2, max_steps: 60 });
    expect(a.options).toMatchObject({ todo: true, ask_user: true });
    expect(a.options.build_apps).toBeUndefined();   // app work goes to app_builder
  });

  it('ships app_builder, which Pingu hands app work to: both app skills, every connection, and the agent tool always in view', async () => {
    const b = (await c.sql(`SELECT skills, tools, options, model FROM agentsql.agents WHERE name = $1 AND is_current`, [APP_BUILDER])).rows[0];
    expect(b.skills).toEqual(APP_BUILDER_SKILLS);
    expect(b.options).toMatchObject({ build_apps: true, todo: true, feed: false });
    expect(b.tools).toEqual(expect.arrayContaining(['write_file', 'read_file', 'run_python']));
    const pingu = (await c.sql(`SELECT skills, tools, model, options FROM agentsql.agents WHERE name = $1 AND is_current`, [SUPER_AGENT])).rows[0];
    expect(b.model).toBe(pingu.model);
    expect(pingu.skills).not.toEqual(expect.arrayContaining(['build-app']));
    expect(pingu.tools).toContain(APP_BUILDER);
    expect(pingu.options.tool_search_core).toContain(APP_BUILDER);
    const tool = (await c.sql(`SELECT kind, target FROM agentsql.tools WHERE name = $1 AND is_current`, [APP_BUILDER])).rows[0];
    expect(tool).toEqual({ kind: 'agent', target: { agent: APP_BUILDER } });
    expect((await c.sql(`SELECT agentsql.keeps_every_connection($1) AS k`, [APP_BUILDER])).rows[0].k).toBe(true);
  });

  it('greets in character when there is nothing to do', async () => {
    const r = await run('hi');
    expect(r.status).toBe('succeeded');
    expect(r.output.answer).toMatch(/I'm Pingu/);
  }, 60000);
});

describe('skills', () => {
  const file = (k: string, f: string) => fs.readFileSync(new URL(`../examples/skills/${k}/${f}`, import.meta.url), 'utf8');

  it('has research, data analysis, writing, app-building and UI-building skills attached, with their files', async () => {
    const k = (await c.sql(`SELECT name, files, status FROM agentsql.skills WHERE is_current ORDER BY name`)).rows;
    expect(k.map((x: any) => x.name)).toEqual(['build-app', 'build-ui', 'data-analysis', 'research-report', 'write-document']);
    expect(k.every((x: any) => x.status === 'active')).toBe(true);
    expect(Object.keys(k.find((x: any) => x.name === 'data-analysis').files)).toEqual(['scripts/profile.py']);
    expect(Object.keys(k.find((x: any) => x.name === 'research-report').files).sort()).toEqual(['references/source-quality.md']);
    expect(Object.keys(k.find((x: any) => x.name === 'write-document').files ?? {})).toEqual([]);   // its outline is in SKILL.md: no read
    const a = (await c.sql(`SELECT skills FROM agentsql.agents WHERE name = $1 AND is_current`, [SUPER_AGENT])).rows[0];
    expect(a.skills).toEqual(SUPER_SKILLS);
  });

  it('loads each skill and reads its files', async () => {
    for (const [k, f] of [['research-report', 'references/source-quality.md'], ['data-analysis', 'scripts/profile.py']]) {
      const r = await run(`skill ${k}|${f}`);
      expect(step(r, 'load_skill').status, k).toBe('committed');
      expect(r.output.answer, `${k}/${f}`).toBe(file(k, f).split('\n')[0]);
    }
  }, 120000);

  it('says when a skill file is missing', async () => {
    const r = await run('skill write-document|templates/nope.md');
    expect(step(r, 'read_skill_file')).toMatchObject({ status: 'failed', error: { class: 'not_found' } });
    expect(r.output.answer).toMatch(/^Couldn't read templates\/nope.md: .*file templates\/nope.md not found in skill write-document/);
  }, 60000);

  it('reading a skill\'s SKILL.md gives its instructions, instead of failing and sending the agent looking', async () => {
    const r = await run('skill write-document|SKILL.md');
    expect(step(r, 'read_skill_file').status).toBe('committed');
    expect(r.output.answer).toBe(file('write-document', 'SKILL.md').split('\n---\n')[1].trim().split('\n')[0]);
  }, 60000);

  it('profiles a CSV with the data-analysis skill\'s script', async () => {
    const r = await run('analyze region,amount,note\\nnorth,"1,200",a\\nsouth,80,\\nnorth,30,b\\n');
    expect(tools(r).map((s) => s.tool_name)).toEqual(['load_skill', 'read_skill_file', 'run_python']);
    expect(JSON.parse(r.output.answer)).toEqual({ rows: 3, columns: {
      region: { blank: 0, distinct: 2, type: 'text', top: [['north', 2], ['south', 1]] },
      amount: { blank: 0, distinct: 3, type: 'number', min: 30, max: 1200, sum: 1310, mean: 436.666667, median: 80 },
      note: { blank: 1, distinct: 2, type: 'text', top: [['a', 1], ['b', 1]] } } });
  }, 60000);
});

describe('workspace and Python', () => {
  it('saves data, totals it in Python, writes and edits a report, and lists files, keeping a to-do list', async () => {
    const r = await run('summarize sales');
    expect(r.status).toBe('succeeded');
    expect(tools(r).map((s) => `${s.tool_name}:${s.status}`)).toEqual(['update_plan:committed', 'write_file:committed', 'read_file:committed',
      'run_python:committed', 'write_file:committed', 'edit_file:committed', 'list_files:committed']);
    expect(step(r, 'run_python').result).toMatchObject({ value: { north: 150, south: 80 }, logs: ['rows read'] });
    expect(r.output.answer).toBe('North sold 150, south 80. The report is in reports/sales.md (2 files in the workspace).');
    expect(await files(r.run_id)).toEqual([
      { path: 'outputs/data/sales.csv', content: 'region,amount\nnorth,120\nsouth,80\nnorth,30\n' },
      { path: 'outputs/reports/sales.md', content: '# Sales by region\n\nnorth: 150\nsouth: 80\n' }]);
    expect(step(r, 'list_files').result.map((f: any) => f.path)).toEqual(['outputs/data/sales.csv', 'outputs/reports/sales.md']);
  }, 120000);

  it('shows Studio the files a task wrote, latest content, and none for another task', async () => {
    const r = await run('summarize sales');
    const studioFiles = (id: string) => QUERIES.run_files({ id }, { client: c, opts: {} } as any) as Promise<any[]>;
    expect((await studioFiles(r.run_id)).map((f) => ({ path: f.path, content: f.content, bytes: f.bytes }))).toEqual([
      { path: 'outputs/data/sales.csv', content: 'region,amount\nnorth,120\nsouth,80\nnorth,30\n', bytes: 42 },
      { path: 'outputs/reports/sales.md', content: '# Sales by region\n\nnorth: 150\nsouth: 80\n', bytes: 40 }]);   // after the edit, not as first written
    expect(await studioFiles((await run('hello')).run_id)).toEqual([]);
    await expect(studioFiles('00000000-0000-0000-0000-000000000000')).rejects.toThrow(/run not found/);
  }, 120000);

  it('without a workspace table, shows Studio the files from the run\'s write steps', async () => {
    const r = await run('summarize sales');
    await c.sql('ALTER TABLE workspace.files RENAME TO files_away');
    try {
      const f = await (QUERIES.run_files({ id: r.run_id }, { client: c, opts: {} } as any) as Promise<any[]>);
      // the steps hold what was written; the later edit isn't a write, so the report is as first written
      expect(f.map((x) => x.path)).toEqual(['data/sales.csv', 'reports/sales.md']);
      expect(f[1].content).toBe('# Sales\n\nnorth: 150\nsouth: 80\n');
    } finally { await c.sql('ALTER TABLE workspace.files_away RENAME TO files'); }
  }, 120000);

  it('reports a missing file, listing what exists', async () => {
    const r = await run('read nope.txt');
    expect(step(r, 'read_file')).toMatchObject({ status: 'failed', error: { class: 'sql', message: 'no file "nope.txt" in the workspace (files: none yet)' } });
    expect(r.output.answer).toMatch(/Can't read it/);
  }, 60000);

  it('refuses paths that climb out of the workspace or are absolute', async () => {
    for (const bad of ['../etc/passwd', '/etc/passwd', 'a//b', '.hidden']) {
      const r = await run(`write ${bad}|x`);
      expect(step(r, 'write_file')).toMatchObject({ status: 'failed', error: { message: expect.stringMatching(/^bad path/) } });
      expect(await files(r.run_id)).toEqual([]);
    }
  }, 120000);

  it('edits text that appears exactly once, and refuses ambiguous edits', async () => {
    const ok = await run('edit f.txt|beta|B');
    expect(step(ok, 'edit_file').status).toBe('committed');
    expect(await files(ok.run_id)).toEqual([{ path: 'outputs/f.txt', content: 'alpha B alpha gamma' }]);
    const twice = await run('edit g.txt|alpha|A');
    expect(step(twice, 'edit_file')).toMatchObject({ status: 'failed', error: { message: 'old_text appears 2 times in outputs/g.txt; it must appear exactly once (add surrounding text to make it unique)' } });
    const none = await run('edit h.txt|zeta|Z');
    expect(step(none, 'edit_file').error.message).toMatch(/appears 0 times/);
    expect(await files(twice.run_id)).toEqual([{ path: 'outputs/g.txt', content: 'alpha beta alpha gamma' }]);
  }, 120000);

  it('view_image gives the model the picture: PNG, JPEG, GIF and WebP, nothing else', async () => {
    const id = await c.run(SUPER_AGENT, 'hi', { memory: 'off' });
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    await c.sql(`SELECT * FROM workspace.write('default', $1, NULL, 'uploads/shot.png', $2, 'base64')`, [id, png]);
    const r = (await c.sql(`SELECT * FROM workspace.view_image($1, 'uploads/shot.png')`, [id])).rows[0];
    expect(r).toMatchObject({ path: 'uploads/shot.png', media_type: 'image/png', image_base64: png });
    await c.sql(`SELECT * FROM workspace.write('default', $1, NULL, 'uploads/notes.txt', 'hello')`, [id]);
    await expect(c.sql(`SELECT * FROM workspace.view_image($1, 'uploads/notes.txt')`, [id])).rejects.toThrow(/is not a PNG, JPEG, GIF or WebP image: convert it in run_python/);
    await expect(c.sql(`SELECT * FROM workspace.view_image($1, 'uploads/none.png')`, [id])).rejects.toThrow(/no file "uploads\/none.png"/);
    const tools = (await c.sql(`SELECT tools FROM agentsql.agents WHERE name = $1 AND is_current`, [SUPER_AGENT])).rows[0].tools;
    expect(tools).toContain('view_image');
  }, 60000);

  it('checks edits and sizes in the workspace functions too', async () => {
    const id = (await c.sql(`SELECT run_id FROM agentsql.runs WHERE agent_name = $1 LIMIT 1`, [SUPER_AGENT])).rows[0].run_id;
    await expect(c.sql(`SELECT * FROM workspace.edit($1, NULL, 'missing.txt', 'a', 'b')`, [id])).rejects.toThrow(/no file "missing.txt"/);
    await c.sql(`SELECT * FROM workspace.write('default', $1, NULL, 'e.txt', 'abc')`, [id]);
    await expect(c.sql(`SELECT * FROM workspace.edit($1, NULL, 'e.txt', '', 'b')`, [id])).rejects.toThrow(/old_text is empty/);
    await expect(c.sql(`SELECT * FROM workspace.write('default', $1, NULL, 'big.txt', repeat('x', 1000001))`, [id])).rejects.toThrow(/file too large: 1000001 bytes/);
    // a conversation's (or task's) files are capped at 40 MB in total
    const other = await c.run(SUPER_AGENT, 'hi', { memory: 'off' });
    for (let i = 0; i < 40; i++) await c.sql(`SELECT * FROM workspace.write('default', $1, NULL, $2, repeat('x', 1000000))`, [other, `part${i}.txt`]);
    await expect(c.sql(`SELECT * FROM workspace.write('default', $1, NULL, 'one-more.txt', 'x')`, [other])).rejects.toThrow(/workspace full/);
    // replacing a file counts its new size, not both
    await c.sql(`SELECT * FROM workspace.write('default', $1, NULL, 'part0.txt', 'small')`, [other]);
    await c.sql(`SELECT * FROM workspace.write('default', $1, NULL, 'one-more.txt', 'x')`, [other]);
    await ex.runUntilIdle();
  }, 120000);

  it('keeps each task\'s files apart', async () => {
    const a = await run('write secret.txt|for task A only');
    expect(step(a, 'write_file').status).toBe('committed');
    const b = await run('read secret.txt');
    expect(step(b, 'read_file').error.message).toBe('no file "secret.txt" in the workspace (files: none yet)');
  }, 60000);

  it('shares a task\'s files with the agents it calls', async () => {
    await c.createAgent({ name: 'child_writer', model: 'scripted', tools: ['write_file'], instructions: 'Write the note.' });
    await c.createTool({ name: 'ask_child', kind: 'agent', description: 'Ask the child to write', params: [{ name: 'task', type: 'string' }], target: { agent: 'child_writer' } });
    await c.createAgent({ name: 'parent_reader', model: 'scripted', tools: ['ask_child', 'read_file'], instructions: 'Read what the child wrote.' });
    const id = await c.run('parent_reader', 'go');
    await ex.runUntilIdle();
    const r = await c.getRun(id);
    expect(r.status).toBe('succeeded');
    expect(r.output.answer).toBe('from the child');
    expect(await files(id)).toEqual([{ path: 'outputs/shared/note.txt', content: 'from the child' }]);
  }, 60000);

  it('runs Python without network access and reports the error', async () => {
    const r = await run('python error');
    expect(step(r, 'run_python')).toMatchObject({ status: 'failed', error: { class: 'code_error' } });
    expect(r.output.answer).toMatch(/^Python failed/);
  }, 60000);
});

describe('the web', () => {
  it('searches with SearXNG (no key), keeps just the fields it needs and as many results as asked, then reads the top one', async () => {
    fetched.length = 0; searxng = 'up';
    const r = await run('research postgres manuals');
    expect(r.status).toBe('succeeded');
    expect(fetched.map((f) => f.url)).toEqual(['http://localhost:8080/search?q=postgres%20manuals&format=json&safesearch=1', 'https://www.postgresql.org/docs/']);
    expect(Object.keys(fetched[0].headers).map((h) => h.toLowerCase())).not.toContain('authorization');
    // three of the five results, each with only the selected fields
    expect(step(r, 'web_search').result).toEqual({ results: [
      { title: 'PostgreSQL docs', url: 'https://www.postgresql.org/docs/', content: 'Manuals', publishedDate: '2026-11-01T00:00:00', engine: 'duckduckgo' },
      { title: 'Result 2', url: 'https://example.org/2', content: 'Snippet 2', engine: 'duckduckgo' },
      { title: 'Result 3', url: 'https://example.org/3', content: 'Snippet 3', engine: 'duckduckgo' }] });
    // the page's readable text, not its markup: no head, script, navigation or footer
    expect(step(r, 'web_fetch').result).toBe('PostgreSQL docs\n\n# PostgreSQL 16 manual\n\nThe official manual & reference.');
    expect(r.output.answer).toBe('From PostgreSQL docs (https://www.postgresql.org/docs/): PostgreSQL docs\n\n# PostgreSQL 16 manual\n\nThe official manual & reference.');
  }, 60000);

  it('says so plainly when no SearXNG is running', async () => {
    fetched.length = 0; searxng = 'down';
    try {
      const r = await run('research anything');
      expect(step(r, 'web_search')).toMatchObject({ status: 'failed', error: { class: 'network', message: 'fetch failed: connection refused by localhost:8080 (is the service running?)' } });
      expect(r.output.answer).toMatch(/I couldn't finish the research/);
    } finally { searxng = 'up'; }
  }, 60000);

  it('reports a SearXNG that has its JSON API switched off', async () => {
    fetched.length = 0; searxng = 'no-json';
    try {
      const r = await run('research anything');
      expect(step(r, 'web_search')).toMatchObject({ status: 'failed' });
      expect(JSON.stringify(step(r, 'web_search').error)).toMatch(/403/);
    } finally { searxng = 'up'; }
  }, 60000);

  it('reports a page that is not there', async () => {
    const r = await run('fetch https://www.postgresql.org/missing');
    expect(step(r, 'web_fetch')).toMatchObject({ status: 'failed', error: { class: '4xx', status: 404 } });
  }, 60000);

  it('blocks local, private and metadata addresses before any request is made', async () => {
    for (const url of ['http://example.com/', 'https://localhost/', 'https://169.254.169.254/latest/meta-data/', 'https://10.1.2.3/', 'https://192.168.0.1/',
      'https://2130706433/', 'https://[::1]/', 'https://metadata.google.internal/', 'https://intranet.corp/']) {
      fetched.length = 0;
      const r = await run(`fetch ${url}`);
      expect(step(r, 'web_fetch')).toMatchObject({ status: 'blocked', policy_result: [{ policy: 'web_fetch_public_https', outcome: 'deny' }] });
      expect(fetched).toEqual([]);
      expect(r.output.answer).toMatch(/^Not fetched. blocked: web_fetch_public_https/);
    }
  }, 180000);
});

describe('past conversations', () => {
  const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
  const say = async (thread: string, text: string) => { await c.sendMessage(thread, text); await ex.runUntilIdle(); };
  const answerIn = async (thread: string) => {
    const m = (await c.threadMessages(thread)).filter((x: any) => x.role === 'agent').at(-1);
    return JSON.parse(m.content);
  };

  it("finds the caller's earlier conversations by their words and reads one, and never another person's", async () => {
    await as('ana');
    const trip = await c.startThread(SUPER_AGENT, 'Lisbon trip');
    await say(trip, 'recall lisbon trip budget is 1200 euros');   // a read-only path: leaves memory as it was
    await as('bo');
    const theirs = await c.startThread(SUPER_AGENT, 'Bo plans Lisbon');
    await say(theirs, 'recall bo lisbon hotel in alfama');

    await as('ana');
    const now = await c.startThread(SUPER_AGENT, 'Asking about before');
    await say(now, 'chats lisbon budget');
    const a = await answerIn(now);
    expect(a.found).toEqual(['Lisbon trip']);                       // not Bo's, not this one (no match)
    expect(a.read[0]).toBe('user: recall lisbon trip budget is 1200 euros');
    expect(a.read[1]).toMatch(/^agent: \{"facts":\[\]/);

    // stems and any word: "budgets" finds "budget", and an unrelated extra word doesn't hide it
    await say(now, 'chats budgets portugal');
    expect((await answerIn(now)).found).toEqual(['Lisbon trip']);
    // only stop words is no query: recent conversations
    await say(now, 'chats what was the');
    expect((await answerIn(now)).found[0]).toBe('Asking about before');

    // no words: recent conversations, this one marked
    await say(now, 'chats');
    const r = await c.sql(`SELECT s.result FROM agentsql.steps s JOIN agentsql.runs r USING (run_id) WHERE r.thread_id = $1 AND s.tool_name = 'search_chats' ORDER BY s.created_at DESC LIMIT 1`, [now]);
    const rows = r.rows[0].result as any[];
    expect(rows.map((x) => x.title)).toEqual(['Asking about before', 'Lisbon trip']);
    expect(rows.map((x) => x.this_conversation)).toEqual([true, false]);
    await as(null);
  }, 120000);

  it("refuses to read someone else's conversation, or one in another tenant, even by its id", async () => {
    await as('bo');
    const theirs = await c.startThread(SUPER_AGENT, 'Bo private');
    await say(theirs, 'recall bo secret code blue');
    await as('ana');
    const read = (id: string) => c.sql(`SELECT * FROM workspace.read_chat(agentsql.tenant(), 'ana', $1, 0)`, [id]);
    await expect(read(theirs)).rejects.toThrow(/no conversation .* of yours/);
    await expect(read('not-an-id')).rejects.toThrow(/no conversation not-an-id of yours/);
    expect((await c.sql(`SELECT * FROM workspace.read_chat('other_tenant', 'bo', $1, 0)`, [theirs]).catch((e) => e)).message).toMatch(/of yours/);
    const found = await c.sql(`SELECT title FROM workspace.search_chats(agentsql.tenant(), 'ana', NULL, 'secret blue', 20)`);
    expect(found.rows).toEqual([]);
    // an executor that doesn't pass :invoker gets told to update
    await expect(c.sql(`SELECT * FROM workspace.search_chats(agentsql.tenant(), NULL, NULL, 'x', 5)`)).rejects.toThrow(/did not pass :invoker/);
    await as(null);
  }, 120000);
});

describe('memory', () => {
  it('remembers a fact and recalls it by subject', async () => {
    const r = await run('remember billing service|owner|payments team');
    expect(step(r, 'remember').status).toBe('committed');
    const f = (await c.sql(`SELECT subject, predicate, object #>> '{}' AS v, source, source_run_id FROM memory.facts WHERE scope = 'super_memory' AND valid_to IS NULL`)).rows;
    expect(f).toEqual([{ subject: 'billing service', predicate: 'owner', v: 'payments team', source: 'agent', source_run_id: r.run_id }]);
    const later = await run('remember billing service|owner|platform team');
    expect(step(later, 'remember').status).toBe('committed');
    const got = await run('recall who owns it?|billing');
    expect(JSON.parse(got.output.answer).facts).toEqual([expect.objectContaining({ subject: 'billing service', predicate: 'owner', value: 'platform team' })]);
    // a subject named in the question is found without the subject argument
    const byQuestion = await run('recall what about the billing service?');
    expect(JSON.parse(byQuestion.output.answer).facts.map((x: any) => x.value)).toEqual(['platform team']);
  }, 120000);

  it('never stores personal data, and says why', async () => {
    const r = await run('remember customer|email|jane.doe@example.com');
    expect(step(r, 'remember')).toMatchObject({ status: 'blocked', policy_result: [{ policy: 'remember_no_personal_data', outcome: 'deny' }] });
    expect(r.output.answer).toMatch(/I didn't store that/);
    expect((await c.sql(`SELECT count(*)::int AS n FROM memory.facts WHERE object::text LIKE '%jane%'`)).rows[0].n).toBe(0);
  }, 60000);

  it('recalls procedures learned from successful tasks with a similar goal', async () => {
    const r = await run('recall summarize sales');
    const m = JSON.parse(r.output.answer);
    expect(m.procedures.length).toBeGreaterThan(0);
    expect(m.procedures[0]).toMatchObject({ uses: expect.any(Number), score: expect.any(Number), similarity: 1 });
    expect(m.procedures[0].gherkin).toMatch(/write_file/);
    const unrelated = await run('recall quantum chromodynamics lattice');
    expect(JSON.parse(unrelated.output.answer).procedures).toEqual([]);
  }, 60000);
});

describe('runs: asking, shadow mode, replay, crashes', () => {
  it('asks the user and continues with the answer', async () => {
    const id = await c.run(SUPER_AGENT, 'ask');
    await ex.runUntilIdle();
    expect(await c.status(id)).toBe('waiting');
    await c.answerQuestion(id, 'north');
    await ex.runUntilIdle();
    expect((await c.getRun(id)).output.answer).toBe('Focusing on north.');
  }, 60000);

  it('writes nothing in shadow mode', async () => {
    const r = await run('write shadow.txt|hello', { sandbox: 'shadow' });
    expect(step(r, 'write_file')).toMatchObject({ status: 'committed', result: { shadow: true } });
    expect(await files(r.run_id)).toEqual([]);
  }, 60000);

  it('replays a task from its recordings and gets the same steps', async () => {
    const orig = (await c.sql(`SELECT run_id FROM agentsql.runs WHERE agent_name = $1 AND input = '"summarize sales"'::jsonb AND status = 'succeeded' LIMIT 1`, [SUPER_AGENT])).rows[0].run_id;
    const rid = await c.replay(orig);
    await ex.runUntilIdle();
    const r = await c.getRun(rid);
    expect(r.status).toBe('succeeded');
    expect(r.output).toEqual((await c.getRun(orig)).output);
    expect((await c.replayDiff(rid)).same_trajectory).toBe(true);
  }, 120000);

  it('after a crash, retries a file write but never repeats an edit', async () => {
    const real = new SqlToolAdapter();
    let crashed: string | null = null;
    const crashOn = (tool: string) => ({ execute: async (t: any, a: any, ctx: any) => {
      const r = await real.execute(t, a, ctx);
      if (t.name === tool && !crashed) { crashed = tool; throw new ExecutorCrash(); }
      return r;
    } });
    const recover = async (input: string, tool: string) => {
      crashed = null;
      const exA = mkExecutor(c, `ex-crash-${tool}`, crashOn(tool));
      const id = await c.run(SUPER_AGENT, input, { memory: 'off' });
      for (let i = 0; i < 50 && !crashed; i++) { await exA.reap(); await exA.tick(); }
      expect(crashed).toBe(tool);
      await c.sql(`UPDATE agentsql.runs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`, [id]);
      await ex.runUntilIdle();
      await exA.stop();
      return c.getRun(id);
    };
    // write_file is safe to repeat: the retry succeeds and the file is written once
    const w = await recover('write crash.txt|survives', 'write_file');
    expect(step(w, 'write_file')).toMatchObject({ status: 'committed', attempt: 2 });
    expect(await files(w.run_id)).toEqual([{ path: 'outputs/crash.txt', content: 'survives' }]);
    // edit_file isn't: the agent is told the outcome is unknown, and the edit happened once
    const e = await recover('edit crash.txt|beta|B', 'edit_file');
    expect(step(e, 'edit_file')).toMatchObject({ status: 'failed', error: { class: 'uncertain_outcome', code: 'AS501' } });
    expect(await files(e.run_id)).toEqual([{ path: 'outputs/crash.txt', content: 'alpha B alpha gamma' }]);
    expect(e.output.answer).toMatch(/^Not edited. failed: .*uncertain_outcome/);
  }, 120000);
});

describe('on an out-of-date executor', () => {
  it('says the executor must be updated instead of failing on a database constraint', async () => {
    // an executor from before SQL tools got the run's IDs binds them as NULL, like a run with none of them
    const adapter = new SqlToolAdapter();
    const ctx = { db: c.db, run: {} as any, step: {} as any, idempotencyKey: 'k' };
    const tool = async (name: string) => (await c.sql(`SELECT to_jsonb(t) AS t FROM agentsql.tools t WHERE name = $1 AND is_current`, [name])).rows[0].t;
    const cases: [string, Record<string, unknown>, string][] = [
      ['write_file', { path: 'a.txt', content: 'x' }, 'tenant_id'], ['read_file', { path: 'a.txt' }, 'root_run_id'],
      ['edit_file', { path: 'a.txt', old_text: 'x', new_text: 'y' }, 'root_run_id'], ['list_files', {}, 'root_run_id'],
      ['recall', { question: 'anything' }, 'tenant_id'], ['remember', { subject: 's', predicate: 'p', value: 'v' }, 'tenant_id']];
    for (const [name, args, missing] of cases) {
      const r: any = await adapter.execute(await tool(name), args, ctx);
      expect(r.ok, name).toBe(false);
      expect(r.error.message, name).toBe(`the executor running this agent is out of date: it did not pass :${missing} to SQL tools. Update Agentgres where the executor runs (git pull && npm run build) and restart it.`);
    }
  });
});

describe('SQL tools know which run called them', () => {
  it('fills in the run\'s IDs, ignores the model trying to set them, and lets a declared parameter win', async () => {
    const id = await c.run(SUPER_AGENT, 'hi', { memory: 'off' });
    await ex.runUntilIdle();
    const runRow = (await c.sql(`SELECT * FROM agentsql.runs WHERE run_id = $1`, [id])).rows[0];
    const stepRow = { step_id: '11111111-1111-1111-1111-111111111111' } as any;
    const ctx = { db: c.db, run: runRow, step: stepRow, idempotencyKey: 'k' };
    const adapter = new SqlToolAdapter();
    const tool: any = { name: 't', kind: 'sql', side_effect: 'read', params_schema: { properties: { q: {} } },
      body: 'SELECT :run_id AS run_id, :root_run_id AS root, :step_id AS step, :tenant_id AS tenant, :invoker AS invoker, :q AS q' };
    const r: any = await adapter.execute(tool, { q: 'x', run_id: 'spoofed', tenant_id: 'other' }, ctx);
    expect(r.result[0]).toEqual({ run_id: id, root: id, step: stepRow.step_id, tenant: 'default', invoker: runRow.invoker, q: 'x' });
    const declared: any = { ...tool, params_schema: { properties: { run_id: {} } }, body: 'SELECT :run_id AS run_id' };
    expect(((await adapter.execute(declared, { run_id: 'mine' }, ctx)) as any).result[0].run_id).toBe('mine');
  }, 60000);
});

describe('with security turned on', () => {
  it('runs only for callers granted the agent and its tools', async () => {
    const pg = process.env.AGENTSQL_TEST_PG;
    let s: AgentSQL;
    if (pg) {
      const name = `agentsql_super_${Date.now()}`;
      const a = await AgentSQL.open(pg, {}, { migrate: false });
      await a.sql(`CREATE DATABASE ${name}`);
      await a.close();
      const u = new URL(pg); u.pathname = `/${name}`;
      s = await AgentSQL.open(u.toString(), {}, { pool: { max: 1 } });
    } else {
      s = await AgentSQL.open('pglite');
    }
    const sx = mkExecutor(s, 'ex-secure');
    try {
      await s.createModel('scripted', 'scripted');
      await setupSuper(s, { model: 'scripted' });
      await s.sql(`SELECT agentsql.set_security_mode('enforced')`);
      await s.sql(`SELECT agentsql.create_principal('dana')`);
      await s.sql(`SELECT agentsql.grant_privilege(ARRAY['USE'], 'model', 'scripted', 'PUBLIC')`);
      const as = (who: string | null) => s.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']);
      const runAs = async (who: string, input: string) => {
        await as(who); const id = await s.run(SUPER_AGENT, input); await as(null);
        await sx.runUntilIdle(); return s.getRun(id);
      };
      // no grant on the agent: can't start it
      await as('dana');
      await expect(s.run(SUPER_AGENT, 'hi')).rejects.toThrow(/AS450/);
      await as(null);
      // the agent but not its tools: the write is blocked by the caller's missing grant
      await s.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', $1, 'dana')`, [SUPER_AGENT]);
      const blocked = await runAs('dana', 'write notes.txt|hi');
      expect(step(blocked, 'write_file')).toMatchObject({ status: 'blocked', policy_result: [{ policy: 'privilege', outcome: 'deny' }] });
      expect(blocked.output.answer).toMatch(/^Not saved. blocked: privilege/);
      // with its tools: the same task works
      await s.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', $1, 'dana', false, true)`, [SUPER_AGENT]);
      const ok = await runAs('dana', 'write notes.txt|hi');
      expect(step(ok, 'write_file').status).toBe('committed');
    } finally {
      await sx.stop(); await s.close();
    }
  }, 120000);
});

describe('the Studio template', () => {
  it('is exactly this setup, exported', async () => {
    const fresh = await openTestDb();
    try {
      const shipped = JSON.parse(fs.readFileSync(new URL('../studio/public/templates/super.json', import.meta.url), 'utf8'));
      // (the release date is the generator's: npm run build:pingu)
      expect(shipped.released).toMatch(/^\d{4}-\d\d-\d\d$/);
      expect({ ...shipped, released: undefined }).toEqual(JSON.parse(JSON.stringify({ ...(await superTemplate(fresh)), released: undefined })));
    } finally { await fresh.close(); }
  }, 60000);

  it('imports into another tenant, twice, and its policy tests pass there', async () => {
    const b = JSON.parse(fs.readFileSync(new URL('../studio/public/templates/super.json', import.meta.url), 'utf8'));
    const t = await openTestDb();
    try {
      await t.sql(`SELECT set_config('agentsql.tenant_id', 'acme', false)`);
      const first = await importBundle(t, b);
      expect(first.created.map((x) => `${x.kind}:${x.name}`)).toEqual(expect.arrayContaining(['setup:setup_sql', 'agent:super_agent', 'agent:app_builder', 'tool:app_builder', 'tool:web_fetch', 'policy:web_fetch_public_https']));
      // importing again adds new versions; the setup SQL is safe to run twice
      const again = await importBundle(t, b);
      expect(again.created.filter((x) => x.kind === 'agent')).toEqual([{ kind: 'agent', name: 'app_builder', version: 2 }, { kind: 'agent', name: 'super_agent', version: 2 }]);
      expect(again.skipped.filter((x) => x.kind !== 'model' && x.kind !== 'memory_scope')).toEqual([]);
      expect(await t.testPolicies()).toMatchObject({ failed: 0, passed: true });
    } finally { await t.close(); }
  }, 60000);
});
