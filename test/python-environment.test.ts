// A task's Python environment: the first run_python call lists the packages the task needs (requirements); the
// executor resolves them (Pyodide's, the pinned file libraries, else any pure-Python package on PyPI, pinned on
// first use), fetches them, and every later call of the run runs with them, like a virtual environment created
// for the task. The code itself still runs in the sandbox, offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';
import { knownPackage, markerHolds, packagesForCode, packagesForUseCase, parseRequirement, resolveFromPyPI, resolvePackages } from '../src/pypackages.js';

let c: AgentSQL;
beforeAll(async () => { c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' }); }, 120000);
afterAll(async () => { await c?.close(); });

describe('the environment a use case needs', () => {
  it('comes from the task\'s files and the libraries its request names', () => {
    expect(packagesForUseCase('Summarize it, and use pandas for the pivot', ['uploads/q3.xlsx', 'uploads/brief.docx', 'notes/a.md']).sort())
      .toEqual(['openpyxl', 'pandas', 'python-docx']);
    expect(packagesForUseCase('what is the capital of France?', [])).toEqual([]);
  });

  it('and from the code: its imports, beyond the standard library, the sandbox\'s own modules and the workspace\'s', () => {
    const got = packagesForCode('import os, json, filekit, js\nimport seaborn as sns\nfrom sklearn.linear_model import LinearRegression\n'
      + 'from PIL import Image\nimport docx\nimport helpers\nimport pandsa', undefined, ['helpers.py', 'uploads/x.csv']);
    expect([...got].sort()).toEqual(['pillow', 'python-docx', 'scikit-learn', 'seaborn']);
    expect(got.unknown).toEqual(['pandsa']);   // not known: only installed if listed in requirements
    expect(knownPackage('openpyxl') && knownPackage('numpy') && !knownPackage('pandsa')).toBe(true);
  });
});

describe('requirements', () => {
  it('are parsed as pip writes them, with markers evaluated for the sandbox\'s Python', () => {
    expect(parseRequirement('Jinja2==3.1.4')).toEqual({ name: 'Jinja2', version: '3.1.4', applies: true });
    expect(parseRequirement('requests[socks] (>=2.0)')).toEqual({ name: 'requests', applies: true });
    expect(parseRequirement('tomli; python_version < "3.11"')?.applies).toBe(false);
    expect(parseRequirement('pywin32; sys_platform == "win32"')?.applies).toBe(false);
    expect(parseRequirement('pytest; extra == "dev"')?.applies).toBe(false);
    expect(markerHolds('(python_version >= "3.8" and os_name == "posix") or sys_platform == "win32"')).toBe(true);
  });

  it('resolve from PyPI: the pure-Python wheel, its dependencies, pinned in the folder; compiled-only packages are refused', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-pypi-'));
    const wheel = (n: string, v: string) => ({ filename: `${n}-${v}-py3-none-any.whl`, url: `https://files.example/${n}-${v}-py3-none-any.whl`, digests: { sha256: 'a'.repeat(64) } });
    const index: Record<string, any> = {
      tabulate: { info: { name: 'tabulate', version: '0.9.0', requires_dist: ['wcwidth; extra == "widechars"'] }, urls: [wheel('tabulate', '0.9.0')] },
      'report-kit': { info: { name: 'report-kit', version: '2.0', requires_dist: ['tabulate', 'tomli; python_version < "3.11"', 'six'] }, urls: [wheel('report_kit', '2.0')] },
      fastthing: { info: { name: 'fastthing', version: '1.0' }, urls: [{ filename: 'fastthing-1.0-cp312-cp312-manylinux_x86_64.whl', digests: { sha256: 'b'.repeat(64) } }] },
    };
    const fake = (async (url: string) => {
      const n = decodeURIComponent(url.split('/pypi/')[1].split('/')[0]);
      return index[n] ? new Response(JSON.stringify(index[n])) : new Response('no', { status: 404 });
    }) as any;
    const r = await resolveFromPyPI(['report-kit', 'fastthing', 'nope-zzz'], dir, { fetch: fake, index: 'https://pypi.example/pypi' });
    expect(r.resolved).toEqual(['report-kit']);
    expect(r.failed).toEqual({ fastthing: expect.stringMatching(/has no pure-Python wheel: it needs compiled code/), 'nope-zzz': "nope-zzz isn't on PyPI" });
    // six is Pyodide's own; tomli doesn't apply on 3.14; dependencies come first
    expect(resolvePackages(['report-kit'], dir).packages.map((p) => p.name)).toEqual(['tabulate', 'six', 'report-kit']);
    const pinned = JSON.parse(fs.readFileSync(path.join(dir, 'resolved.json'), 'utf8'));
    expect(pinned['report-kit']).toMatchObject({ version: '2.0', sha256: 'a'.repeat(64), url: 'https://files.example/report_kit-2.0-py3-none-any.whl' });
  });

  it('a tenant allows any package with \'*\', and can still disallow one', async () => {
    const ok = async (n: string) => (await c.sql(`SELECT agentsql.python_package_ok(agentsql.tenant(), $1) AS ok`, [n])).rows[0].ok;
    expect(await ok('tabulate')).toBe(false);
    expect(await ok('openpyxl')).toBe(true);
    await c.sql(`SELECT agentsql.allow_python_package('*')`);
    try {
      expect(await ok('tabulate')).toBe(true);
      await c.sql(`SELECT agentsql.disallow_python_package('tabulate')`);
      expect(await ok('tabulate')).toBe(false);
      expect((await c.sql(`SELECT agentsql.python_packages_denied() AS d`)).rows[0].d).toContain('tabulate');
      await c.sql(`SELECT agentsql.allow_python_package('tabulate')`);
      expect(await ok('tabulate')).toBe(true);
    } finally { await c.sql(`DELETE FROM agentsql.python_packages WHERE name IN ('*', 'tabulate')`); }
  });
});

const online = await fetch('https://pypi.org/pypi/tabulate/json').then((r) => r.ok, () => false);
describe.skipIf(!online)('a task\'s environment', () => {
  const saved = process.env.AGENTSQL_PYTHON_PACKAGES;
  beforeAll(async () => { process.env.AGENTSQL_PYTHON_PACKAGES = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-env-')); await c.sql(`SELECT agentsql.allow_python_package('*')`); });
  afterAll(async () => { if (saved === undefined) delete process.env.AGENTSQL_PYTHON_PACKAGES; else process.env.AGENTSQL_PYTHON_PACKAGES = saved; await c.sql(`DELETE FROM agentsql.python_packages WHERE name = '*'`); });

  it('is set up on the first call, and later calls run in it', async () => {
    const calls = [
      { requirements: ['tabulate', 'markdown', 'psycopg2'] },                                              // set up only
      { code: "import tabulate\ntabulate.tabulate([['West', 12]], headers=['Region', 'Sales'], tablefmt='github')" },
      { code: "import markdown\nmarkdown.markdown('**hi**')" },
      { code: 'import psycopg2' },
      { code: 'import humanize' },                                                                       // not in requirements
    ];
    const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
      const done = s.steps.filter((x: any) => x.tool === 'run_python');
      return done.length < calls.length ? { toolCalls: [{ name: 'run_python', args: calls[done.length] }] } : { final: { answer: JSON.stringify(done.map((x: any) => x.result ?? { error: x.message })) } };
    } } as any);
    const ex = new Executor({ db: c.db, id: 'x', model });
    const th = await c.startThread(SUPER_AGENT); await c.sendMessage(th, 'tables'); await ex.runUntilIdle(300000); await ex.stop();
    const out = JSON.parse((await c.sql(`SELECT output FROM agentsql.runs WHERE thread_id = $1`, [th])).rows[0].output.answer);
    expect(out[0].environment).toEqual({ packages: ['tabulate', 'markdown'], installed: { requested: ['tabulate', 'markdown'] },
      not_installed: { psycopg2: expect.stringMatching(/no pure-Python wheel/) } });
    expect(out[1].value).toBe('| Region   |   Sales |\n|----------|---------|\n| West     |      12 |');
    expect(out[2].value).toBe('<p><strong>hi</strong></p>');
    expect(out[3].error).toMatch(/No module named 'psycopg2': psycopg2 can't be installed here: .*no pure-Python wheel/);
    expect(out[4].error).toMatch(/No module named 'humanize': humanize can't be installed here: it isn't one of the sandbox's known packages, .*list it in requirements/);
  }, 400000);

  it('is built from the use case before the code runs: the task\'s files and request, then the code\'s imports', async () => {
    const th = await c.startThread(SUPER_AGENT);
    // an attached PDF (as Studio stores one), and a helper module of the user's
    const pdf = Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64');
    await c.sql(`SELECT * FROM workspace.write(agentsql.tenant(), $1, NULL, 'uploads/brief.pdf', $2, 'base64')`, [th, pdf]);
    await c.sql(`SELECT * FROM workspace.write(agentsql.tenant(), $1, NULL, 'helpers.py', 'def double(x):\n    return 2 * x\n', 'utf8')`, [th]);
    const calls = [
      { code: "import pypdf, tabulate\n[pypdf.__name__, tabulate.__name__]" },          // the use case set these up first
      { code: "import openpyxl, helpers\n[openpyxl.__name__, helpers.double(21)]" },     // a known import: installed before it runs
      { code: 'import pandsa' },                                                          // a typo: never installed by import alone
    ];
    const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
      const done = s.steps.filter((x: any) => x.tool === 'run_python');
      return done.length < calls.length ? { toolCalls: [{ name: 'run_python', args: calls[done.length] }] } : { final: { answer: JSON.stringify(done.map((x: any) => x.result ?? { error: x.message })) } };
    } } as any);
    const ex = new Executor({ db: c.db, id: 'x', model });
    await c.sendMessage(th, 'Summarize the attached brief as a table (use tabulate)'); await ex.runUntilIdle(300000); await ex.stop();
    const out = JSON.parse((await c.sql(`SELECT output FROM agentsql.runs WHERE thread_id = $1`, [th])).rows[0].output.answer);
    expect(out[0].value).toEqual(['pypdf', 'tabulate']);
    expect(out[0].environment.installed).toEqual({ 'use case': expect.arrayContaining(['pypdf', 'tabulate']) });
    expect(out[1].value).toEqual(['openpyxl', 42]);
    expect(out[1].environment.installed).toEqual({ 'imported by the code': ['openpyxl'] });
    expect(out[2].error).toMatch(/No module named 'pandsa': pandsa can't be installed here: it isn't one of the sandbox's known packages/);
  }, 400000);
});
