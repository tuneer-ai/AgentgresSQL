// People ask for reports "in PDF" and tables "in Excel", and Pingu could only write text files: the sandbox had
// no document libraries and binary files were skipped. Now filekit (standard library) writes PDF and Excel, the
// workspace keeps binary files, and a later call can read them back.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';
import { defaultPackageDir, missingPackages } from '../src/pypackages.js';

let c: AgentSQL;
beforeAll(async () => { c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' }); }, 120000);
afterAll(async () => { await c?.close(); });

const run = async (calls: any[]) => {
  const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
    const done = s.steps.filter((x: any) => ['run_python', 'read_file', 'list_files', 'edit_file'].includes(x.tool));
    return done.length < calls.length ? { toolCalls: [calls[done.length]] } : { final: { answer: JSON.stringify(done.map((x: any) => x.result ?? { error: x.message })) } };
  } } as any);
  const ex = new Executor({ db: c.db, id: 'x', model });
  const th = await c.startThread(SUPER_AGENT); await c.sendMessage(th, 'make files'); await ex.runUntilIdle(); await ex.stop();
  return { th, out: JSON.parse((await c.sql(`SELECT output FROM agentsql.runs WHERE thread_id = $1`, [th])).rows[0].output.answer) };
};

describe('PDF, Excel and other binary files', () => {
  it('filekit writes a PDF and a workbook; the workspace keeps them; read_file describes them; Python reads them back', async () => {
    const { th, out } = await run([
      { name: 'run_python', args: { code: [
        'import filekit',
        "filekit.save_pdf('report.pdf', '# Housing\\n\\nPrices rose **3%**.\\n\\n| Region | Median |\\n|---|---|\\n| West | 582000 |', title='Report')",
        "filekit.save_xlsx('data.xlsx', {'Prices': [['Region', 'Median'], ['West', 582000]]})",
        "'ok'"].join('\n') } },
      { name: 'read_file', args: { path: 'report.pdf' } },
      { name: 'edit_file', args: { path: 'report.pdf', old_text: 'a', new_text: 'b' } },
      { name: 'run_python', args: { code: "import zipfile; [open('report.pdf','rb').read(5).decode(), sorted(zipfile.ZipFile('data.xlsx').namelist())[0]]" } },
    ]);
    const saved = Object.fromEntries(out[0].files_saved.map((f: any) => [f.path, f.bytes]));
    expect(Object.keys(saved).sort()).toEqual(['outputs/data.xlsx', 'outputs/report.pdf']);
    expect(out[1][0].content).toMatch(/^\(a binary file, \d+ bytes: open it in run_python/);
    expect(out[2].error).toMatch(/outputs\/report\.pdf is a binary file: change it with run_python/);
    expect(out[3].value).toEqual(['%PDF-', '[Content_Types].xml']);
    const files = (await c.sql(`SELECT path, encoding, workspace.size(f) AS n FROM workspace.files f WHERE root_run_id = $1 ORDER BY path`, [th])).rows;
    expect(files).toEqual([{ path: 'outputs/data.xlsx', encoding: 'base64', n: saved['outputs/data.xlsx'] }, { path: 'outputs/report.pdf', encoding: 'base64', n: saved['outputs/report.pdf'] }]);
  }, 180000);

  it('code that imports a package that isn\'t set up says so', async () => {
    const { out } = await run([{ name: 'run_python', args: { code: 'import matplotlib.pyplot as plt\n1' } }]);
    expect(out[0].error).toMatch(/No module named 'matplotlib': matplotlib can't be installed here: it isn't approved for this tenant/);
  }, 180000);

  // needs matplotlib fetched on this machine (run_server.sh does it; CI may not have it)
  it.skipIf(missingPackages(['matplotlib'], defaultPackageDir()).length > 0)('draws a chart with matplotlib, once approved, and puts it in a PDF', async () => {
    await c.sql(`SELECT agentsql.allow_python_package('matplotlib')`);
    const { th, out } = await run([{ name: 'run_python', args: { code: [
      'import matplotlib', "matplotlib.use('Agg')", 'import matplotlib.pyplot as plt', 'import filekit',
      'fig, ax = plt.subplots(figsize=(6, 3)); ax.plot([2021, 2022, 2023, 2024], [355, 414, 423, 419], marker="o"); ax.set_title("Median price ($k)")',
      "fig.savefig('chart.png', dpi=100)",
      "filekit.save_pdf('report.pdf', '# Prices\\n\\n![Median new-home price](chart.png)', title='Housing')",
      "'ok'"].join('\n') } }]);
    expect(out[0]).toMatchObject({ value: 'ok' });
    expect(out[0].files_saved.map((f: any) => f.path).sort()).toEqual(['outputs/chart.png', 'outputs/report.pdf']);
    const pdf = Buffer.from((await c.sql(`SELECT content FROM workspace.files WHERE root_run_id = $1 AND path = 'outputs/report.pdf'`, [th])).rows[0].content, 'base64');
    expect(pdf.toString('latin1')).toMatch(/\/Subtype \/Image \/Width 600 \/Height 300/);
  }, 240000);
});

