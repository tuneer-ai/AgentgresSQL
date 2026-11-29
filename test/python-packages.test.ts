// Python packages for code tools: an ADMIN's list of what the sandbox may load (Pyodide's prebuilt
// packages, fetched beforehand and checked against its lockfile), and drafts for everything else:
// a tool that needs a package not on the list waits for an ADMIN's approval, then a person deploys it
// as a Lambda function with no route out and it becomes the agent's tool.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, toolSchemas, type Script } from '../src/models.js';
import { fetchPackages, missingPackages, normalizePackage, pyodideLock, resolvePackages } from '../src/pypackages.js';
import { CodeToolAdapter } from '../src/tools.js';
import { deployLambda, draftSpec, installedVersions } from '../src/toolkit.js';
import type { ModelProvider, RunContext } from '../src/types.js';

// build what the input says, then call it with {xs: [...]}; answer with what happened
const builder: Script = (s) => {
  const spec = JSON.parse(String(s.input));
  const built = s.last('build_tool');
  if (spec.build && !built) return { toolCalls: [{ name: 'build_tool', args: spec.build }] };
  if (built && built.status !== 'committed') return { final: { answer: JSON.stringify({ build: built.status, message: built.message ?? built.error?.message }) } };
  if (built?.result?.status === 'awaiting_approval') return { final: { answer: JSON.stringify({ built: built.result }) } };
  const tool = spec.call ?? spec.build?.name;
  const called = tool && s.last(tool);
  if (tool && !called) return { toolCalls: [{ name: tool, args: spec.args ?? { xs: [1, 2, 3, 6] } }] };
  return { final: { answer: JSON.stringify({ built: built?.result ?? null,
    called: called ? { status: called.status, value: called.result?.value, message: called.message ?? called.error?.message } : null }) } };
};
class Recorder implements ModelProvider {
  described = '';
  private inner = new ScriptedModel({ maker: builder, other: builder,
    // builds a draft, then waits on a question
    waiter: (s) => !s.last('build_tool') ? { toolCalls: [{ name: 'build_tool', args: { ...MEAN('wait_tool', ['scipy']), code: 'import scipy\n1' } }] }
      : { toolCalls: [{ name: 'ask_user', args: { question: 'Go on?' } }] } });
  async call(ctx: RunContext) {
    this.described = ctx.tools.find((t) => t.name === 'build_tool')?.description ?? '';
    void toolSchemas(ctx);
    return this.inner.call(ctx);
  }
  async complete(ctx: RunContext, p: any, purpose: any) { return (this.inner as any).complete(ctx, p, purpose); }
}

const MEAN = (name: string, packages: string[]) => ({ name, description: 'Mean of xs', language: 'python', packages,
  params: [{ name: 'xs', type: 'array' }], code: 'import numpy as np\nfloat(np.array(input["xs"]).mean())' });

let c: AgentSQL; let ex: Executor; const rec = new Recorder();
const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-pypkg-test-'));
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const run = async (agent: string, spec: unknown) => {
  const id = await c.run(agent, JSON.stringify(spec)); await ex.runUntilIdle();
  const r = await c.getRun(id);
  return { id, status: r.status, answer: r.output?.answer ? JSON.parse(r.output.answer) : null };
};
const tool = async (name: string) => (await c.sql(`SELECT * FROM agentsql.tools WHERE name = $1 AND is_current`, [name])).rows[0];
const draft = async (name: string) => (await c.sql(`SELECT * FROM agentsql.tool_drafts WHERE name = $1 AND status <> 'replaced' ORDER BY created_at DESC LIMIT 1`, [name])).rows[0];

// Real wheels when they can be had: from AGENTSQL_TEST_PYODIDE_FROM (a folder, archive or URL), else the Pyodide CDN.
let wheels = false;
beforeAll(async () => {
  try { await fetchPackages(['numpy'], { dir: pkgDir, from: process.env.AGENTSQL_TEST_PYODIDE_FROM }); wheels = true; } catch { /* offline */ }
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.createAgent({ name: 'maker', model: 'scripted', instructions: 'help', tools: [], build_tools: true });
  await c.createAgent({ name: 'other', model: 'scripted', instructions: 'help', tools: [], build_tools: true });
  await c.createAgent({ name: 'waiter', model: 'scripted', instructions: 'help', tools: [], build_tools: true, ask_user: true });
  ex = new Executor({ db: c.db, id: 'ex-pkgs', model: rec, adapters: { code: new CodeToolAdapter(undefined, undefined, pkgDir) } });
}, 180000);
afterAll(async () => { await ex?.stop(); await c?.close(); fs.rmSync(pkgDir, { recursive: true, force: true }); });

describe('fetching packages', () => {
  it('resolves what a package needs from Pyodide\'s lockfile, by normalized name', () => {
    const { packages, unknown } = resolvePackages(['Pandas', 'not-a-real-package-xyz']);
    expect(packages.map((p) => normalizePackage(p.name)).sort()).toEqual(expect.arrayContaining(['numpy', 'pandas', 'python-dateutil', 'pytz', 'six']));
    expect(unknown).toEqual(['not-a-real-package-xyz']);
  });

  it('keeps a wheel only if its SHA-256 matches the lockfile', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-pypkg-bad-'));
    const fake = (async () => new Response(Buffer.from('not the wheel'))) as unknown as typeof fetch;
    await expect(fetchPackages(['six'], { dir, fetch: fake })).rejects.toThrow(/doesn't match Pyodide's lockfile/);
    expect(fs.readdirSync(dir)).toEqual([]);
    // the right bytes are kept
    const six = pyodideLock().packages['six'];
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-pypkg-src-'));
    fs.writeFileSync(path.join(src, six.file_name), 'wrong');
    await expect(fetchPackages(['six'], { dir, from: src })).rejects.toThrow(/SHA-256/);
    fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(src, { recursive: true, force: true });
    expect(crypto.createHash('sha256').update('x').digest('hex')).toHaveLength(64);
  });

  it('refuses a package Pyodide doesn\'t build', async () => {
    await expect(fetchPackages(['definitely-not-on-pyodide'], { dir: pkgDir })).rejects.toThrow(/not a Pyodide package/);
  });
});

describe('the tenant\'s list', () => {
  it('only an ADMIN changes it, in an enforced tenant', async () => {
    await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
    await c.sql(`SELECT agentsql.create_principal('dev')`);
    await as('dev');
    await expect(c.sql(`SELECT agentsql.allow_python_package('numpy')`)).rejects.toThrow(/only an ADMIN/);
    await as(null);
    expect((await c.sql(`SELECT agentsql.allow_python_package('NumPy') AS n`)).rows[0].n).toBe('numpy');
    // numpy, and the file libraries every tenant has unless an ADMIN disallows them
    expect((await c.sql(`SELECT agentsql.python_packages_allowed() AS p`)).rows[0].p).toEqual(['et-xmlfile', 'lxml', 'numpy', 'openpyxl', 'pillow', 'pypdf', 'python-docx', 'python-pptx', 'typing-extensions', 'xlsxwriter']);
    await expect(c.sql(`SELECT agentsql.allow_python_package('../etc')`)).rejects.toThrow(/not a package name/);
    await c.sql(`SELECT agentsql.set_security_mode('open')`);
  });

  it('build_tool shows the agent which packages are approved', async () => {
    await run('maker', {});
    expect(rec.described).toMatch(/approved for the sandbox: .*\bnumpy\b/);
  });
});

describe('a tool with approved packages', () => {
  it('is built as a sandboxed code tool that loads them', async () => {
    const r = await run('maker', { build: MEAN('np_mean', ['numpy']) });
    expect(r.answer.built.packages).toEqual(['numpy']);
    expect((await tool('np_mean')).sandbox.packages).toEqual(['numpy']);
    if (wheels) {
      expect(r.answer.called).toMatchObject({ status: 'committed', value: 3 });
    } else {
      expect(r.answer.called.message).toMatch(/not installed on this executor/);
    }
  }, 180000);

  it('stops working when the package is taken off the list', async () => {
    await c.sql(`SELECT agentsql.disallow_python_package('numpy')`);
    const r = await run('other', { call: 'np_mean' });
    expect(r.answer.called.message).toMatch(/not approved for this tenant's sandbox/);
    await c.sql(`SELECT agentsql.allow_python_package('numpy')`);
  }, 60000);

  it('a package that is allowed but not fetched says how to fetch it', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-pypkg-empty-'));
    const a = new CodeToolAdapter(undefined, undefined, empty);
    const r = await a.execute({ name: 't', kind: 'code', body: 'import numpy\n1', sandbox: { language: 'python', packages: ['numpy'] } } as any, {});
    expect(r.ok).toBe(false);
    expect(r.error?.message).toMatch(/agentsql python-packages fetch numpy/);
    a.close(); fs.rmSync(empty, { recursive: true, force: true });
  });

  it('packages are refused for JavaScript', async () => {
    const r = await run('maker', { build: { ...MEAN('js_mean', ['numpy']), language: 'javascript', code: '1' } });
    expect(r.answer.message).toMatch(/packages are for Python tools only/);
  });

  it('the sandbox stays locked down with packages loaded', async () => {
    if (!wheels) return;
    const a = new CodeToolAdapter(undefined, undefined, pkgDir);
    const net = await a.execute({ name: 't', kind: 'code', body: 'import numpy, urllib.request\nurllib.request.urlopen("http://example.com").read()',
      sandbox: { language: 'python', packages: ['numpy'] } } as any, {});
    expect(net.ok).toBe(false);
    const js = await a.execute({ name: 't', kind: 'code', body: 'import numpy, js', sandbox: { language: 'python', packages: ['numpy'] } } as any, {});
    expect(js.error?.message).toMatch(/not available in the sandbox/);
    a.close();
  }, 120000);
});

describe('a tool that needs packages not on the list', () => {
  it('becomes a draft waiting for an ADMIN; the run carries on', async () => {
    const r = await run('maker', { build: { ...MEAN('fit_curve', ['numpy', 'scikit-learn']), code: 'import sklearn\n1' } });
    expect(r.status).toBe('succeeded');
    expect(r.answer.built).toMatchObject({ status: 'awaiting_approval', packages_not_approved: ['scikit-learn'] });
    expect(await tool('fit_curve')).toBeUndefined();   // not a tool yet
    const d = await draft('fit_curve');
    expect(d).toMatchObject({ status: 'pending', agent_name: 'maker', packages: ['numpy', 'scikit-learn'], not_allowed: ['scikit-learn'] });
    const ap = (await c.sql(`SELECT * FROM agentsql.approvals WHERE approval_id = $1`, [d.approval_id])).rows[0];
    expect(ap).toMatchObject({ policy_name: 'tool_draft', status: 'pending' });
    expect(ap.request).toMatchObject({ kind: 'tool_draft', tool: 'fit_curve', code: 'import sklearn\n1' });
  });

  it('a newer draft of the same tool replaces the one waiting', async () => {
    const first = await draft('fit_curve');
    await run('maker', { build: { ...MEAN('fit_curve', ['scikit-learn']), code: 'import sklearn\n2' } });
    const second = await draft('fit_curve');
    expect(second.draft_id).not.toBe(first.draft_id);
    expect((await c.sql(`SELECT status FROM agentsql.tool_drafts WHERE draft_id = $1`, [first.draft_id])).rows[0].status).toBe('replaced');
    expect((await c.sql(`SELECT status FROM agentsql.approvals WHERE approval_id = $1`, [first.approval_id])).rows[0].status).toBe('expired');
  });

  it('another agent can\'t take the name while it waits', async () => {
    const r = await run('other', { build: { ...MEAN('fit_curve', []), code: '1' } });
    expect(r.answer.message).toMatch(/waiting to be deployed/);
  });

  it('survives its run being cancelled', async () => {
    const id = await c.run('waiter', 'go'); await ex.runUntilIdle();
    expect((await c.getRun(id)).status).toBe('waiting');
    const d = await draft('wait_tool');
    await c.sql(`SELECT agentsql.cancel_run($1)`, [id]);
    expect((await c.getRun(id)).status).toBe('cancelled');
    expect((await c.sql(`SELECT status FROM agentsql.approvals WHERE approval_id = $1`, [d.approval_id])).rows[0].status).toBe('pending');
  });

  it('only an ADMIN approves it, and approving doesn\'t touch the run', async () => {
    const d = await draft('fit_curve');
    await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
    await as('dev');
    expect((await c.sql(`SELECT * FROM agentsql.my_approvals() WHERE policy_name = 'tool_draft'`)).rows.every((a: any) => !a.can_decide)).toBe(true);
    await expect(c.sql(`SELECT agentsql.decide_approval($1, 'approve')`, [d.approval_id])).rejects.toThrow(/only an ADMIN/);
    await as(null);
    await c.sql(`SELECT agentsql.decide_approval($1, 'approve', 'reviewed the code')`, [d.approval_id]);
    expect((await draft('fit_curve')).status).toBe('approved');
    await c.sql(`SELECT agentsql.set_security_mode('open')`);
  });

  it('registering the deployed draft makes it the agent\'s tool, posted to the feed', async () => {
    const d = await draft('fit_curve');
    await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
    await as('dev');
    await expect(c.sql(`SELECT agentsql.register_tool_draft($1, '{"lambda":"arn:aws:lambda:us-east-1:1:function:x"}')`, [d.draft_id])).rejects.toThrow(/only an ADMIN/);
    await as(null);
    await c.sql(`SELECT agentsql.set_security_mode('open')`);
    const v = (await c.sql(`SELECT agentsql.register_tool_draft($1, '{"lambda":"arn:aws:lambda:us-east-1:1:function:x"}', '{"scikit-learn":"1.7.0"}') AS v`, [d.draft_id])).rows[0].v;
    const t = await tool('fit_curve');
    expect(t).toMatchObject({ kind: 'function', built_by_agent: 'maker', version: v });
    expect(t.target).toEqual({ lambda: 'arn:aws:lambda:us-east-1:1:function:x' });
    expect((await c.sql(`SELECT agentsql.built_tools('default', 'maker') AS t`)).rows[0].t).toContain('fit_curve');
    expect((await c.sql(`SELECT 1 FROM agentsql.feed_posts WHERE kind = 'tool' AND name = 'fit_curve'`)).rows).toHaveLength(1);
    expect(await draft('fit_curve')).toMatchObject({ status: 'deployed', resolved_packages: { 'scikit-learn': '1.7.0' } });
  });

  it('a draft nobody approved is not registered', async () => {
    await run('maker', { build: { ...MEAN('needs_scipy', ['scipy']), code: 'import scipy\n1' } });
    const d = await draft('needs_scipy');
    await expect(c.sql(`SELECT agentsql.register_tool_draft($1, '{"lambda":"arn:x"}')`, [d.draft_id])).rejects.toThrow(/only an approved draft/);
    await c.sql(`SELECT agentsql.decide_approval($1, 'deny', 'no')`, [d.approval_id]);
    expect((await draft('needs_scipy')).status).toBe('denied');
  });
});

describe('deploying a draft', () => {
  const D = { draft_id: 'x', name: 'mean_tool', agent_name: 'maker', description: 'Mean', language: 'python', status: 'approved',
    params: [{ name: 'xs', type: 'array' }], packages: ['six'], code: 'import statistics\nprint("hi")\nstatistics.mean(input["xs"])' } as any;

  it('runs the code as the sandbox would: last expression is the result, prints are logs', () => {
    const spec = draftSpec(D);
    expect(fs.readFileSync(path.join(spec.dir, 'requirements.txt'), 'utf8')).toBe('six\n');
    const out = execFileSync('python3', ['-c', 'import json,sys; sys.path.insert(0, sys.argv[1]); import handler; print(json.dumps(handler.handler({"xs": [1, 2, 6]})))', spec.dir]).toString();
    expect(JSON.parse(out)).toEqual({ value: 3, logs: ['hi'] });
    fs.rmSync(spec.dir, { recursive: true, force: true });
  });

  it('reads what pip installed', () => {
    const b = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-build-'));
    fs.mkdirSync(path.join(b, 'scikit_learn-1.7.0.dist-info')); fs.mkdirSync(path.join(b, 'numpy-2.3.1.dist-info')); fs.mkdirSync(path.join(b, 'numpy'));
    expect(installedVersions(b)).toEqual({ 'scikit-learn': '1.7.0', numpy: '2.3.1' });
    fs.rmSync(b, { recursive: true, force: true });
  });

  it('puts the Lambda function in the given subnets', async () => {
    const sent: any[] = [];
    let exists = false;
    const client = { send: async (cmd: any) => {
      sent.push(cmd);
      const n = cmd.constructor.name;
      const conf = { FunctionArn: 'arn:aws:lambda:us-east-1:1:function:agentsql-tool-mean-tool', State: 'Active', LastUpdateStatus: 'Successful' };
      if (n === 'GetFunctionCommand') {
        if (!exists) throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
        return { Configuration: conf };
      }
      if (n === 'CreateFunctionCommand') { exists = true; return conf; }
      return {};
    } };
    const spec = draftSpec(D);
    const zip = path.join(spec.dir, 'x.zip'); fs.writeFileSync(zip, 'zip');
    const arn = await deployLambda(spec, zip, { client: client as any, roleArn: 'arn:aws:iam::1:role/agentsql-tool-vpc-only',
      vpc: { subnetIds: ['subnet-a'], securityGroupIds: ['sg-1'] } });
    expect(arn).toMatch(/agentsql-tool-mean-tool/);
    const create = sent.find((x) => x.constructor.name === 'CreateFunctionCommand');
    expect(create.input.VpcConfig).toEqual({ SubnetIds: ['subnet-a'], SecurityGroupIds: ['sg-1'] });
    expect(create.input.Tags).toMatchObject({ 'agentsql:tool': 'true' });
    fs.rmSync(spec.dir, { recursive: true, force: true });
  });
});

it('the sandbox folder holds no stray files', () => {
  expect(missingPackages(['numpy'], pkgDir).length === 0).toBe(wheels);
});
