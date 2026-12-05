// Docs, Sheets, Slides, Data, Design, Whiteboard: each kind of output people ask for is one filekit call, so even a
// weak model gets a good file by filling in a few arguments. These are the standard-library ones (Word and
// PowerPoint, which need their libraries, are in file-libraries.test.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

let c: AgentSQL;
beforeAll(async () => { c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' }); }, 120000);
afterAll(async () => { await c?.close(); });

async function pythonCalls(c: AgentSQL, codes: string[], timeout = 180000) {
  const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
    const done = s.steps.filter((x: any) => x.tool === 'run_python');
    return done.length < codes.length ? { toolCalls: [{ name: 'run_python', args: { code: codes[done.length] } }] } : { final: { answer: JSON.stringify(done.map((x: any) => x.result ?? { error: x.message })) } };
  } } as any);
  const ex = new Executor({ db: c.db, id: 'x', model });
  const th = await c.startThread(SUPER_AGENT); await c.sendMessage(th, 'make files'); await ex.runUntilIdle(timeout); await ex.stop();
  const out = JSON.parse((await c.sql(`SELECT output FROM agentsql.runs WHERE thread_id = $1`, [th])).rows[0].output.answer);
  const files = Object.fromEntries((await c.sql(`SELECT path, content, encoding FROM workspace.files WHERE root_run_id = $1`, [th])).rows.map((r: any) => [r.path, r]));
  return { out, files };
}

describe('one call for each kind of output', () => {
  it('data, design, whiteboard and sheets, with the standard library', async () => {
    const { out, files } = await pythonCalls(c, [[
      'import filekit as f, xml.dom.minidom as md',
      "f.save_chart('data/revenue.svg', 'bar', ['Q1', 'Q2', 'Q3'], {'2024': [12, 15, 9], '2025': [14, 18, 11]}, title='Revenue')",
      "f.save_dashboard('data/sales.html', 'Sales', cards=[{'label': 'Revenue', 'value': 1250000, 'note': '+12% vs Q2'}], "
        + "charts=[{'type': 'line', 'title': 'Monthly', 'labels': ['J', 'F'], 'series': {'a': [1, 2]}}, {'type': 'pie', 'title': 'Mix', 'labels': ['x', 'y'], 'series': [2, 1]}], "
        + "tables=[{'title': 'Top reps', 'rows': [['Rep', 'Sales'], ['Ann', 120000]]}])",
      "f.save_html('design/landing.html', 'Rockets, delivered.\\n\\n## Fast\\nShips in a day.\\n\\n## Cheap\\n- no fees', title='Acme', subtitle='For everyone', style='page')",
      "f.save_diagram('board/flow.svg', ['Order placed -> Paid', 'Paid -> Shipped: courier', 'Shipped -> Delivered', 'Delivered -> Order placed: reorder'], title='Order flow')",
      "f.save_board('board/retro.html', {'Went well': ['Shipped on time'], 'To improve': ['Flaky CI']}, title='Retro')",
      "f.save_xlsx('sheets/budget.xlsx', {'Budget': [['Item', 'Cost'], ['Rent', 1200], ['Food', 400], ['Total', '=SUM(B2:B3)']]})",
      "[md.parse(p).documentElement.tagName for p in ('data/revenue.svg', 'board/flow.svg')]",
    ].join('\n')]);
    expect(out[0].value).toEqual(['svg', 'svg']);
    expect(Object.keys(files).sort()).toEqual(['outputs/board/flow.svg', 'outputs/board/retro.html', 'outputs/data/revenue.svg', 'outputs/data/sales.html', 'outputs/design/landing.html', 'outputs/sheets/budget.xlsx']);
    expect(files['outputs/data/revenue.svg'].content).toMatch(/<rect[^>]+fill="#2F6FDE"><title>2024 Q1: 12</);
    expect(files['outputs/data/sales.html'].content).toMatch(/<div class="value">1\.2M<\/div><div class="note up">\+12% vs Q2/);
    expect(files['outputs/data/sales.html'].content).not.toMatch(/<script/);
    expect(files['outputs/design/landing.html'].content).toMatch(/<header class="hero"><h1>Acme<\/h1><p class="sub">For everyone<\/p><\/header>.*<section class="card"><h2>Fast<\/h2>/s);
    expect(files['outputs/board/flow.svg'].content).toMatch(/stroke-dasharray="5 4"/);   // the loop back, routed around the boxes
    expect(files['outputs/board/retro.html'].content).toMatch(/Flaky CI/);
  }, 240000);

  it('a formula cell stays a formula', async () => {
    const { out } = await pythonCalls(c, ["import filekit, zipfile, re\nfilekit.save_xlsx('b.xlsx', [['a', 'b'], [1, 2], ['=SUM(A2:B2)', None]])\nre.findall(r'<f>[^<]+</f>', zipfile.ZipFile('b.xlsx').read('xl/worksheets/sheet1.xml').decode())"]);
    expect(out[0].value).toEqual(['<f>SUM(A2:B2)</f>']);
  }, 180000);

  it('the helpers say how to call them', async () => {
    const { out } = await pythonCalls(c, ["import filekit\n[n for n in filekit.__all__ if not getattr(filekit, n).__doc__]"]);
    expect(out[0].value).toEqual([]);
  }, 180000);
});
