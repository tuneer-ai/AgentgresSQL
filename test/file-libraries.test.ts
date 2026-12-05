// Working with a file type needs its library: openpyxl for Excel, python-docx for Word, python-pptx for PowerPoint,
// pypdf for PDF. None of them is one of Pyodide's packages, so the sandbox couldn't load them at all. They're pinned
// here by version and SHA-256 (src/pypackages.ts), allowed by default, and fetched by the executor the first time
// code imports one: the sandbox itself stays offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';
import { fetchPackages, importedModules, packageForImport, PYPI_WHEELS, resolvePackages } from '../src/pypackages.js';

let c: AgentSQL;
beforeAll(async () => { c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' }); }, 120000);
afterAll(async () => { await c?.close(); });

describe('the file libraries', () => {
  it('are pinned wheels, resolved with their Pyodide dependencies first', () => {
    const order = resolvePackages(['python-pptx']).packages.map((p) => p.name);
    expect(order.at(-1)).toBe('python-pptx');
    expect(order).toEqual(expect.arrayContaining(['pillow', 'lxml', 'xlsxwriter', 'typing-extensions']));
    expect(resolvePackages(['openpyxl']).packages.map((p) => p.name)).toEqual(['et-xmlfile', 'openpyxl']);
    expect(PYPI_WHEELS.every((w) => /^[0-9a-f]{64}$/.test(w.sha256) && w.url!.endsWith('/' + w.file_name))).toBe(true);
    expect(packageForImport('docx')).toBe('python-docx');
    expect(packageForImport('pptx.util')).toBe('python-pptx');
    expect([...importedModules('import filekit, pypdf\nfrom docx.shared import Pt\nimport pptx.util as u; import os\n# import nothing\nx = "import no"')].sort())
      .toEqual(['docx', 'filekit', 'os', 'pptx', 'pypdf']);
  });

  it('a download that doesn\'t match the pinned hash isn\'t kept', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-whl-'));
    const fake = (async () => new Response(new Uint8Array([1, 2, 3]))) as any;
    await expect(fetchPackages(['pypdf'], { dir, fetch: fake })).rejects.toThrow(/doesn't match the pinned hash/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('are allowed by default; an ADMIN can disallow one, and allow it again', async () => {
    const allowed = async () => (await c.sql(`SELECT agentsql.python_packages_allowed() AS p`)).rows[0].p;
    expect(await allowed()).toEqual(expect.arrayContaining(['openpyxl', 'python-docx', 'python-pptx', 'pypdf', 'xlsxwriter', 'pillow', 'lxml']));
    expect(await allowed()).not.toContain('matplotlib');
    expect((await c.sql(`SELECT agentsql.disallow_python_package('python-docx') AS r`)).rows[0].r).toBe(true);
    expect(await allowed()).not.toContain('python-docx');
    expect((await c.sql(`SELECT agentsql.disallow_python_package('python-docx') AS r`)).rows[0].r).toBe(false);
    await c.sql(`SELECT agentsql.allow_python_package('python_docx')`);
    expect(await allowed()).toContain('python-docx');
  });

  it('a library the tenant disallowed: the code is told which and why', async () => {
    await c.sql(`SELECT agentsql.disallow_python_package('pypdf')`);
    try {
      const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => s.last('run_python') ? { final: { answer: JSON.stringify(s.last('run_python')) } }
        : { toolCalls: [{ name: 'run_python', args: { code: 'import pypdf\n1' } }] } } as any);
      const ex = new Executor({ db: c.db, id: 'x', model });
      const th = await c.startThread(SUPER_AGENT); await c.sendMessage(th, 'read a pdf'); await ex.runUntilIdle(120000); await ex.stop();
      const step = (await c.sql(`SELECT s.error FROM agentsql.steps s JOIN agentsql.runs r USING (run_id) WHERE r.thread_id = $1 AND s.tool_name = 'run_python'`, [th])).rows[0];
      expect(JSON.stringify(step.error)).toMatch(/No module named 'pypdf': pypdf can't be installed here: it isn't approved for this tenant/);
    } finally { await c.sql(`SELECT agentsql.allow_python_package('pypdf')`); }
  }, 180000);
});

// Downloads from PyPI (and Pyodide's lxml and Pillow from AGENTSQL_TEST_PYODIDE_FROM or the Pyodide CDN): skipped offline.
const online = await fetch('https://pypi.org/simple/pypdf/', { method: 'HEAD' }).then((r) => r.ok, () => false);
describe.skipIf(!online)('Pingu works with Word, PowerPoint, Excel and PDF files', () => {
  const saved = { dir: process.env.AGENTSQL_PYTHON_PACKAGES, from: process.env.AGENTSQL_PYTHON_PACKAGES_FROM };
  beforeAll(() => {
    process.env.AGENTSQL_PYTHON_PACKAGES = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-pkgs-'));   // nothing fetched yet
    if (process.env.AGENTSQL_TEST_PYODIDE_FROM) process.env.AGENTSQL_PYTHON_PACKAGES_FROM = process.env.AGENTSQL_TEST_PYODIDE_FROM;
  });
  afterAll(() => {
    for (const [k, v] of [['AGENTSQL_PYTHON_PACKAGES', saved.dir], ['AGENTSQL_PYTHON_PACKAGES_FROM', saved.from]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  it('the libraries are fetched the first time the code imports them, and the files round-trip', async () => {
    const calls = [
      ['import docx', "d = docx.Document(); d.add_heading('Plan', 0); d.add_paragraph('Ship in May.')",
       "t = d.add_table(rows=2, cols=2); t.cell(1, 0).text = 'West'; d.save('out/plan.docx')",
       "[p.text for p in docx.Document('out/plan.docx').paragraphs]"],
      ['import pptx', 'from pptx.util import Inches', 'deck = pptx.Presentation()',
       "s = deck.slides.add_slide(deck.slide_layouts[1]); s.shapes.title.text = 'Q3'; s.placeholders[1].text = 'Up 4%'",
       "deck.save('out/q3.pptx')", "[sh.text_frame.text for sh in pptx.Presentation('out/q3.pptx').slides[0].shapes if sh.has_text_frame]"],
      ['import openpyxl', "wb = openpyxl.Workbook(); ws = wb.active; ws.append(['Region', 'Sales']); ws.append(['West', 12]); ws['B3'] = '=SUM(B2:B2)'",
       "wb.save('out/sales.xlsx')", "[[c.value for c in r] for r in openpyxl.load_workbook('out/sales.xlsx').active.iter_rows()]"],
      // an import the check can't see: the code fails, the library is fetched, and the code runs once more
      ['import importlib, filekit', "filekit.save_pdf('out/r.pdf', '# Report\\n\\nRevenue rose 4%.', title='R')", "importlib.import_module('pypdf').__name__"],
      ['import pypdf', "' '.join(p.extract_text() for p in pypdf.PdfReader('out/r.pdf').pages)"],
    ].map((lines) => ({ name: 'run_python', args: { code: lines.join('\n') } }));
    const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
      const done = s.steps.filter((x: any) => x.tool === 'run_python');
      return done.length < calls.length ? { toolCalls: [calls[done.length]] } : { final: { answer: JSON.stringify(done.map((x: any) => x.result ?? { error: x.message })) } };
    } } as any);
    const ex = new Executor({ db: c.db, id: 'x', model });
    const th = await c.startThread(SUPER_AGENT); await c.sendMessage(th, 'make files'); await ex.runUntilIdle(540000); await ex.stop();
    const out = JSON.parse((await c.sql(`SELECT output FROM agentsql.runs WHERE thread_id = $1`, [th])).rows[0].output.answer);
    expect(out[0].value).toEqual(['Plan', 'Ship in May.']);
    expect(out[0].environment.installed).toEqual({ 'imported by the code': ['python-docx'] });   // installed before the code ran
    expect(out[1].value).toEqual(['Q3', 'Up 4%']);
    expect(out[2].value).toEqual([['Region', 'Sales'], ['West', 12], [null, '=SUM(B2:B2)']]);
    expect(out[3]).toMatchObject({ value: 'pypdf', environment: { installed: { 'imported by the code': ['pypdf'] } } });
    expect(out[4].value).toMatch(/Revenue rose 4%/);
    expect(out[4].environment).toBeUndefined();   // nothing new to install
    const files = (await c.sql(`SELECT path FROM workspace.files WHERE root_run_id = $1 ORDER BY path`, [th])).rows.map((r: any) => r.path);
    expect(files).toEqual(['outputs/out/plan.docx', 'outputs/out/q3.pptx', 'outputs/out/r.pdf', 'outputs/out/sales.xlsx']);
    expect(fs.readdirSync(process.env.AGENTSQL_PYTHON_PACKAGES!).filter((f) => f.endsWith('.whl')).length).toBeGreaterThanOrEqual(8);
  }, 600000);

  it('filekit makes Word and PowerPoint files in one call (Docs and Slides)', async () => {
    const code = ['import filekit, docx, pptx',
      "filekit.save_docx('docs/plan.docx', '# Plan\\n\\nWe **ship** in May.\\n\\n- one\\n\\n| Region | Sales |\\n|---|---|\\n| West | 12 |', title='Q3 plan')",
      "filekit.save_pptx('slides/deck.pptx', [{'title': 'Why now', 'bullets': ['Demand is **up 40%**', ('in the West', 1)]}, "
        + "{'title': 'Revenue', 'chart': {'type': 'bar', 'labels': ['Q1', 'Q2'], 'series': {'2025': [1, 2]}}, 'notes': 'Say it'}, {'title': 'Table', 'table': [['A', 'B'], [1, 2]]}], title='Board update')",
      "filekit.save_pptx('slides/md.pptx', '# One\\n- a\\n---\\n# Two\\n- b')",
      "d = docx.Document('docs/plan.docx'); p = pptx.Presentation('slides/deck.pptx')",
      "[[x.text for x in d.paragraphs if x.text], len(d.tables), len(p.slides), [sh.has_chart for sh in p.slides[2].shapes].count(True), p.slides[2].notes_slide.notes_text_frame.text, len(pptx.Presentation('slides/md.pptx').slides)]"].join('\n');
    const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => s.last('run_python') ? { final: { answer: JSON.stringify(s.last('run_python')) } } : { toolCalls: [{ name: 'run_python', args: { code } }] } } as any);
    const ex = new Executor({ db: c.db, id: 'x', model });
    const th = await c.startThread(SUPER_AGENT); await c.sendMessage(th, 'make a doc and a deck'); await ex.runUntilIdle(300000); await ex.stop();
    const out = JSON.parse((await c.sql(`SELECT output FROM agentsql.runs WHERE thread_id = $1`, [th])).rows[0].output.answer);
    expect(out.result?.value, JSON.stringify(out).slice(0, 800)).toEqual([['Q3 plan', 'Plan', 'We ship in May.', 'one'], 1, 4, 1, 'Say it', 2]);
  }, 400000);
});
