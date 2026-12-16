// Every tool Pingu has, called the way models actually call it, has to work. Each case here is a habit seen in
// live runs that used to fail: notebook-style state across run_python calls, plt.show(), pd.read_excel on an
// attached workbook, if __name__ == "__main__", sys.exit(), a skill's script run by path, a fetched file saved
// to the workspace, a large file read back. Real Pyodide, a real workspace, a scripted model making the calls.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { ACTIONS } from '../src/studio.js';
import { HttpToolAdapter } from '../src/tools.js';
import { defaultPackageDir, missingPackages } from '../src/pypackages.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

const CHARTS = missingPackages(['matplotlib', 'pandas', 'numpy'], defaultPackageDir()).length === 0;
let c: AgentSQL;
beforeAll(async () => {
  c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' });
  if (CHARTS) await c.sql(`SELECT agentsql.allow_python_package(p) FROM unnest(ARRAY['matplotlib','numpy','pandas']) p`);
}, 120000);
afterAll(async () => { await c?.close(); });

const PAGE = '<html><head><title>Prices</title></head><body><h1>Median prices</h1><p>West 582000, South 361000.</p></body></html>';
const fetchImpl = (async (url: string) => String(url).includes('search')
  ? new Response(JSON.stringify({ results: [{ title: 'FRED MSPUS', url: 'https://fred.example/MSPUS', content: 'quarterly' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
  : new Response(PAGE, { status: 200, headers: { 'content-type': 'text/html' } })) as any;

/** One conversation: each call in its own turn, in order; returns each call's step. */
async function calls(list: { name: string; args: any }[], attach?: { name: string; content: string; encoding?: string }) {
  const th = await c.startThread(SUPER_AGENT);
  if (attach) await ACTIONS.attach_file({ thread_id: th, ...attach }, { client: c, opts: {} } as any);
  const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
    const n = s.steps.filter((x: any) => x.kind === 'tool').length;
    return n < list.length ? { toolCalls: [list[n]] } : { final: { answer: 'done' } };
  } } as any);
  const ex = new Executor({ db: c.db, id: 'x', model, adapters: { http: new HttpToolAdapter(fetchImpl) } });
  await c.sendMessage(th, 'go'); await ex.runUntilIdle(); await ex.stop();
  return (await c.sql(`SELECT s.tool_name, s.status, s.result, coalesce(s.error->>'message', s.policy_result->0->>'message') AS why
    FROM agentsql.steps s JOIN agentsql.runs r USING (run_id) WHERE r.thread_id = $1 AND s.kind = 'tool' ORDER BY s.seq`, [th])).rows;
}
const ok = (steps: any[]) => expect(steps.map((s) => `${s.tool_name}: ${s.status}${s.status === 'committed' ? '' : ` (${s.why})`}`))
  .toEqual(steps.map((s) => `${s.tool_name}: committed`));

describe('every tool, called the way models call it', () => {
  it('workspace files: write, read, edit, list', async () => {
    const s = await calls([
      { name: 'write_file', args: { path: 'notes/a.md', content: '# Notes\nfirst' } },
      { name: 'edit_file', args: { path: 'notes/a.md', old_text: 'first', new_text: 'second' } },
      { name: 'read_file', args: { path: 'notes/a.md' } },
      { name: 'list_files', args: {} },
    ]);
    ok(s);
    expect(s[2].result[0].content).toBe('# Notes\nsecond');
  }, 120000);

  it('run_python: notebook-style state, __main__ guard, sys.exit(), print-only code', async () => {
    const s = await calls([
      { name: 'run_python', args: { code: 'total = 41' } },
      { name: 'run_python', args: { code: 'total + 1' } },
      { name: 'run_python', args: { code: 'def main():\n    print("hi")\nif __name__ == "__main__":\n    main()' } },
      { name: 'run_python', args: { code: 'import sys\nprint("done")\nsys.exit()' } },
    ]);
    ok(s);
    expect(s[1].result.value).toBe(42);
    expect(s[2].result.logs).toEqual(['hi']);
  }, 180000);

  it('run_python on an attached CSV: relative path, csv module, filekit, a skill script by path, files written', async () => {
    const s = await calls([
      { name: 'run_python', args: { code: "import csv\nrows = list(csv.DictReader(open('uploads/data.csv')))\nlen(rows)" } },
      { name: 'run_python', args: { script: 'skill:data-analysis/scripts/profile.py', input: 'uploads/data.csv' } },
      { name: 'run_python', args: { code: "import filekit\nfilekit.save_xlsx('out/summary.xlsx', [['city','n']] + [[r['city'], 1] for r in rows])\nfilekit.save_pdf('out/report.pdf', '# Cities\\n\\n| city |\\n|---|\\n' + '\\n'.join('| %s |' % r['city'] for r in rows), title='Report')\n'ok'" } },
      { name: 'read_file', args: { path: 'out/report.pdf' } },
    ], { name: 'data.csv', content: 'city,company\nDenver,Acme\nBoulder,Beta\nDenver,Gamma\n' });
    ok(s);
    expect(s[0].result.value).toBe(3);
    expect(s[1].result.value.columns.city.top[0]).toEqual(['Denver', 2]);
    expect(s[2].result.files_saved.map((f: any) => f.path).sort()).toEqual(['outputs/out/report.pdf', 'outputs/out/summary.xlsx']);
    expect(s[3].result[0].content).toMatch(/^\(a binary file/);
  }, 180000);

  it('view_image: an image made in Python (or attached) is sent to the model as a picture', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const s = await calls([
      { name: 'run_python', args: { code: `import base64\nopen('dot.png', 'wb').write(base64.b64decode('${png}'))\n'ok'` } },
      { name: 'view_image', args: { path: 'outputs/dot.png' } },
    ]);
    ok(s);
    expect(s[1].result[0]).toMatchObject({ path: 'outputs/dot.png', media_type: 'image/png', image_base64: png });
  }, 120000);

  it.skipIf(!CHARTS)('pandas and matplotlib the usual way: read_csv, read_excel on an attached workbook, plt.show(), savefig', async () => {
    const xlsx = await calls([{ name: 'run_python', args: { code: "import filekit\nfilekit.save_xlsx('book.xlsx', [['city','company'],['Denver','Acme'],['Boulder','Beta'],['Denver','Gamma']])" } }]);
    ok(xlsx);
    const s = await calls([
      { name: 'run_python', args: { code: "import pandas as pd\ndf = pd.read_csv('uploads/data.csv')\ncounts = df.groupby('city').size().to_dict()\ncounts" } },
      { name: 'run_python', args: { code: "import matplotlib.pyplot as plt\nplt.bar(list(counts), list(counts.values()))\nplt.title('Companies per city')\nplt.savefig('chart.png')\nplt.show()\n'saved'" } },
      { name: 'run_python', args: { code: "import pandas as pd\nimport filekit\nfilekit.save_xlsx('b.xlsx', [['city','company'],['Denver','Acme']])\npd.read_excel('b.xlsx').to_dict('records')" } },
    ], { name: 'data.csv', content: 'city,company\nDenver,Acme\nBoulder,Beta\nDenver,Gamma\n' });
    ok(s);
    expect(s[0].result.value).toEqual({ Boulder: 1, Denver: 2 });
    expect(s[1].result.files_saved.map((f: any) => f.path)).toEqual(['outputs/chart.png']);
    expect(s[2].result.value).toEqual([{ city: 'Denver', company: 'Acme' }]);
  }, 300000);

  it('web: search, fetch as text, fetch saved to a file and opened in Python', async () => {
    const s = await calls([
      { name: 'web_search', args: { query: 'us median home price' } },
      { name: 'web_fetch', args: { url: 'https://example.com/prices' } },
      { name: 'web_fetch', args: { url: 'https://example.com/prices.html', save_as: 'data/prices.txt' } },
      { name: 'run_python', args: { code: "open('data/prices.txt').read().count('582000')" } },
    ]);
    ok(s);
    expect(s[1].result).toMatch(/Median prices/);
    expect(s[2].result).toMatchObject({ saved: 'outputs/data/prices.txt' });
    expect(s[3].result.value).toBe(1);
  }, 120000);

  it('skills and memory: load a skill, read its file, remember and recall, update the plan', async () => {
    const s = await calls([
      { name: 'read_skill_file', args: { name: 'research-report', path: 'references/source-quality.md' } },
      { name: 'load_skill', args: { name: 'data-analysis' } },
      { name: 'remember', args: { subject: 'Denver', predicate: 'companies in the list', value: '2' } },
      { name: 'recall', args: { subject: 'Denver', question: 'companies' } },
      { name: 'explore_context', args: { about: 'Denver', depth: 'null' } },
      { name: 'remember_about_user', args: { what: 'name', value: 'Sam' } },
      { name: 'forget_about_user', args: { what: 'name' } },
      { name: 'remember', args: { subject: 'Denver office', predicate: 'opened', value: '2019', shared: 'null' } },
      { name: 'share_memory', args: { subject: 'Denver office', predicate: 'opened' } },
      { name: 'update_plan', args: { items: [{ task: 'Count companies per city', status: 'done' }] } },
    ]);
    ok(s);
  }, 120000);

  it('attached PDF and Word files come with their text; "null" for an optional argument is dropped; a body ending in return runs', async () => {
    // a PDF made by filekit, and a minimal .docx
    const made = await calls([{ name: 'run_python', args: { code: [
      'import filekit, zipfile',
      "filekit.save_pdf('paper.pdf', '# Findings\\n\\nHuman development rose in **Kenya**.', title='Paper')",
      "z = zipfile.ZipFile('memo.docx', 'w'); z.writestr('[Content_Types].xml', '<Types/>')",
      "z.writestr('word/document.xml', '<w:document xmlns:w=\"w\"><w:body><w:p><w:r><w:t>Budget &amp; plan</w:t></w:r></w:p><w:p><w:r><w:t>Second line</w:t></w:r></w:p></w:body></w:document>'); z.close()",
      "'ok'"].join('\n') } }]);
    ok(made);
    const [pdf, docx] = (await c.sql(`SELECT content FROM workspace.files WHERE path IN ('outputs/paper.pdf', 'outputs/memo.docx') ORDER BY path DESC`)).rows.map((r: any) => r.content);
    const th = await c.startThread(SUPER_AGENT);
    const ctx = { client: c, opts: {} } as any;
    expect(await ACTIONS.attach_file({ thread_id: th, name: 'paper.pdf', content: pdf, encoding: 'base64' }, ctx))
      .toMatchObject({ path: 'uploads/paper.pdf', text_path: 'uploads/paper.pdf.txt' });
    expect(await ACTIONS.attach_file({ thread_id: th, name: 'memo.docx', content: docx, encoding: 'base64' }, ctx))
      .toMatchObject({ text_path: 'uploads/memo.docx.txt' });
    const text = async (p: string) => (await c.sql(`SELECT content FROM workspace.files WHERE root_run_id = $1 AND path = $2`, [th, p])).rows[0].content;
    expect(await text('uploads/paper.pdf.txt')).toMatch(/Findings[\s\S]*Human development rose in Kenya/);
    expect(await text('uploads/memo.docx.txt')).toBe('Budget & plan\nSecond line');
    const s = await calls([
      { name: 'run_python', args: { code: 'print(1)', input: 'null' } },
      { name: 'run_python', args: { code: 'rows = [1, 2, 3]\nresult = sum(rows)\nreturn result' } },
    ]);
    ok(s);
    expect(s[1].result.value).toBe(6);
  }, 180000);

  it('past chats: search them and read one', async () => {
    const first = await c.startThread(SUPER_AGENT);
    await c.sendMessage(first, 'Remember the Denver company count');
    const s = await calls([{ name: 'search_chats', args: { query: 'Denver company count' } }]);
    ok(s);
    const s2 = await calls([{ name: 'read_chat', args: { thread_id: first } }]);
    ok(s2);
  }, 120000);

  it('app_builder: Pingu hands it the task, and its answer comes back', async () => {
    const th = await c.startThread(SUPER_AGENT);
    const model = new ScriptedModel({
      [SUPER_AGENT]: (s: any) => (s.steps.some((x: any) => x.kind === 'tool' || x.kind === 'subagent') ? { final: { answer: 'done' } }
        : { toolCalls: [{ name: 'app_builder', args: { task: 'Make a tracker for hiring' } }] }),
      app_builder: () => ({ final: { answer: 'Made the hiring tracker' } }),
    } as any);
    const ex = new Executor({ db: c.db, id: 'x', model });
    await c.sendMessage(th, 'go'); await ex.runUntilIdle(); await ex.stop();
    const runs = (await c.sql(`SELECT agent_name, status, output FROM agentsql.runs WHERE root_run_id = (SELECT run_id FROM agentsql.runs WHERE thread_id = $1 AND parent_run_id IS NULL) ORDER BY depth`, [th])).rows;
    expect(runs).toMatchObject([{ agent_name: SUPER_AGENT, status: 'succeeded' }, { agent_name: 'app_builder', status: 'succeeded', output: { answer: 'Made the hiring tracker' } }]);
  }, 120000);

  it('covers every tool Pingu has', async () => {
    const tools: string[] = (await c.sql(`SELECT tools FROM agentsql.agents WHERE name = $1 AND is_current`, [SUPER_AGENT])).rows[0].tools;
    const src = (await import('node:fs')).readFileSync(new URL(import.meta.url), 'utf8');
    expect(tools.filter((t) => !src.includes(`name: '${t}'`))).toEqual([]);
  });
});

