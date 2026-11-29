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
import { markerHolds, parseRequirement, resolveFromPyPI, resolvePackages } from '../src/pypackages.js';

let c: AgentSQL;
beforeAll(async () => { c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' }); }, 120000);
afterAll(async () => { await c?.close(); });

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
      return done.length < calls.length ? { toolCalls: [{ name: 'run_python', args: calls[done.length] }] } : { final: { answer: done.map((x: any) => x.result ?? { error: x.message }) } };
    } } as any);
    const ex = new Executor({ db: c.db, id: 'x', model });
    const th = await c.startThread(SUPER_AGENT); await c.sendMessage(th, 'tables'); await ex.runUntilIdle(300000); await ex.stop();
    const out = (await c.sql(`SELECT output FROM agentsql.runs WHERE thread_id = $1`, [th])).rows[0].output.answer;
    expect(out[0].environment).toEqual({ packages: ['tabulate', 'markdown'], not_installed: { psycopg2: expect.stringMatching(/no pure-Python wheel/) } });
    expect(out[1].value).toBe('| Region   |   Sales |\n|----------|---------|\n| West     |      12 |');
    expect(out[2].value).toBe('<p><strong>hi</strong></p>');
    expect(out[3].error).toMatch(/No module named 'psycopg2': psycopg2 couldn't be installed: .*no pure-Python wheel/);
    expect(out[4].error).toMatch(/No module named 'humanize': add the package it comes from to requirements, and it's installed for this task/);
  }, 400000);
});
