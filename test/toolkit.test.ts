import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { deployLambda, loadTool, packageLambda, placement, registration, runToolTests, scaffold } from '../src/toolkit.js';
import { openTestDb } from './helpers.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-tk-'));
const write = (dir: string, files: Record<string, string>) => {
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
  return dir;
};

let client: AgentSQL;
beforeAll(async () => {
  client = await openTestDb();
  await client.createModel('scripted', 'scripted');
}, 60000);
afterAll(async () => { await client.close(); });

describe('tool folders', () => {
  it('scaffolds Python and JavaScript tools whose tests pass in the sandbox', async () => {
    for (const runtime of ['python', 'javascript'] as const) {
      const dir = path.join(tmp(), `wc_${runtime}`);
      scaffold(dir, `wc_${runtime}`, runtime);
      const spec = loadTool(dir);
      expect(placement(spec)).toEqual({ where: 'sandbox', reason: 'no packages, no network: runs in the sandbox' });
      const results = await runToolTests(spec, 'sandbox');
      expect(results.map((r) => [r.name, r.ok, r.message])).toEqual([['counts words', true, undefined], ['rejects empty text', true, undefined]]);
    }
  }, 60000);

  it('reports failing tests clearly', async () => {
    const dir = write(path.join(tmp(), 'bad'), {
      'tool.yaml': 'name: bad\ndescription: d\nruntime: python\ntests:\n  - args: {x: 2}\n    expect: {double: 5}\n  - args: {x: 1}\n    expect_error: true\n',
      'handler.py': 'def handler(args):\n    return {"double": args["x"] * 2}\n',
    });
    const r = await runToolTests(loadTool(dir), 'sandbox');
    expect(r[0]).toMatchObject({ ok: false, message: 'expected {"double":5}, got {"double":4}' });
    expect(r[1]).toMatchObject({ ok: false, message: 'expected an error, got {"double":2}' });
  }, 60000);

  it('chooses a function when the tool needs packages, the network or async', () => {
    const base = 'description: d\nruntime: python\n';
    const py = (extra: Record<string, string>) => loadTool(write(path.join(tmp(), 't'), { 'handler.py': 'def handler(args):\n    return 1\n', ...extra }));
    expect(placement(py({ 'tool.yaml': `name: a\n${base}`, 'requirements.txt': 'requests==2.32.3\n' })).where).toBe('lambda');
    expect(placement(py({ 'tool.yaml': `name: a\n${base}`, 'requirements.txt': '# nothing yet\n' })).where).toBe('sandbox');
    expect(placement(py({ 'tool.yaml': `name: a\n${base}network: true\nhttp: { url: https://x.example.com/a }\n` }))).toEqual({ where: 'http', reason: 'needs network access; http.url is set' });
    const js = loadTool(write(path.join(tmp(), 'j'), { 'tool.yaml': 'name: j\ndescription: d\nruntime: javascript\n', 'handler.mjs': 'export async function handler(a) { return 1 }' }));
    expect(placement(js)).toEqual({ where: 'lambda', reason: 'is async' });
    expect(placement(js, 'local').where).toBe('local');
  });

  it('runs function tools locally with the same protocol (Python and async JavaScript)', async () => {
    const py = write(path.join(tmp(), 'pyfn'), {
      'tool.yaml': 'name: pyfn\ndescription: d\nruntime: python\nnetwork: true\ntests:\n  - args: {n: 4}\n    expect: {sq: 16}\n  - args: {n: -1}\n    expect_error: negative\n',
      'handler.py': 'import math\nclass ToolError(Exception):\n    pass\ndef handler(args):\n    if args["n"] < 0:\n        raise ToolError("negative input")\n    return {"sq": int(math.pow(args["n"], 2))}\n',
    });
    const js = write(path.join(tmp(), 'jsfn'), {
      'tool.yaml': 'name: jsfn\ndescription: d\nruntime: javascript\ntests:\n  - args: {s: "abc"}\n    expect: {upper: "ABC"}\n',
      'handler.mjs': 'export async function handler(args) { await new Promise((r) => setTimeout(r, 5)); return { upper: args.s.toUpperCase() }; }',
    });
    for (const dir of [py, js]) {
      const spec = loadTool(dir);
      expect(placement(spec).where).toBe('lambda');
      const r = await runToolTests(spec, 'local');
      expect(r.every((x) => x.ok), JSON.stringify(r)).toBe(true);
    }
  }, 60000);
});

describe('deploying', () => {
  it('packages Lambda zips whose entry wrappers work', () => {
    const py = write(path.join(tmp(), 'pkg_py'), {
      'tool.yaml': 'name: pkg_py\ndescription: d\nruntime: python\n',
      'handler.py': 'class ToolError(Exception):\n    pass\ndef handler(args):\n    if args.get("fail"):\n        raise ToolError("asked to fail")\n    return {"got": args}\n',
    });
    const zip = packageLambda(loadTool(py));
    const listing = execFileSync('unzip', ['-Z1', zip]).toString().trim().split('\n').sort();
    expect(listing).toEqual(['agentsql_entry.py', 'handler.py']);
    const out = tmp();
    execFileSync('unzip', ['-q', zip, '-d', out]);
    const call = (event: object) => execFileSync('python3', ['-c', `import json, agentsql_entry; print(json.dumps(agentsql_entry.lambda_handler(${JSON.stringify(JSON.stringify(event))} and json.loads(${JSON.stringify(JSON.stringify(event))}), None)))`], { cwd: out }).toString().trim();
    expect(JSON.parse(call({ args: { a: 1 } }))).toEqual({ result: { got: { a: 1 } } });
    expect(JSON.parse(call({ args: { fail: true } }))).toEqual({ error: { message: 'asked to fail', retryable: false } });

    const js = write(path.join(tmp(), 'pkg_js'), {
      'tool.yaml': 'name: pkg_js\ndescription: d\nruntime: javascript\n',
      'handler.mjs': 'export async function handler(args) { return { n: args.n + 1 }; }',
    });
    const jzip = packageLambda(loadTool(js));
    expect(execFileSync('unzip', ['-Z1', jzip]).toString().trim().split('\n').sort()).toEqual(['agentsql_entry.mjs', 'handler.mjs', 'package.json']);
    const jout = tmp();
    execFileSync('unzip', ['-q', jzip, '-d', jout]);
    const r = execFileSync('node', ['--input-type=module', '-e', `const m = await import(${JSON.stringify(path.join(jout, 'agentsql_entry.mjs'))}); console.log(JSON.stringify(await m.handler({ args: { n: 41 } })))`]).toString().trim();
    expect(JSON.parse(r)).toEqual({ result: { n: 42 } });
  });

  it('creates, then updates, the tagged Lambda function', async () => {
    const calls: { cmd: string; input: any }[] = [];
    let exists = false;
    const fake = {
      async send(cmd: any) {
        const name = cmd.constructor.name;
        calls.push({ cmd: name, input: cmd.input });
        const conf = { FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:agentsql-tool-score-claim', State: 'Active', LastUpdateStatus: 'Successful' };
        if (name === 'GetFunctionCommand') {
          if (!exists) throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
          return { Configuration: conf };
        }
        if (name === 'CreateFunctionCommand') { exists = true; return conf; }
        return {};
      },
    };
    const dir = write(path.join(tmp(), 'score_claim'), {
      'tool.yaml': 'name: score_claim\ndescription: Score a claim\nruntime: python\ntimeout_ms: 20000\nlambda: { memory_mb: 1024 }\n',
      'handler.py': 'def handler(args):\n    return 0.5\n',
    });
    const spec = loadTool(dir);
    const zip = packageLambda(spec);
    await expect(deployLambda(spec, zip, { client: fake })).rejects.toThrow(/execution role/);
    const arn = await deployLambda(spec, zip, { client: fake, roleArn: 'arn:aws:iam::123456789012:role/agentsql-tools' });
    expect(arn).toMatch(/function:agentsql-tool-score-claim$/);
    const create = calls.find((c) => c.cmd === 'CreateFunctionCommand')!.input;
    expect(create).toMatchObject({
      FunctionName: 'agentsql-tool-score-claim', Runtime: 'python3.13', Handler: 'agentsql_entry.lambda_handler',
      Architectures: ['arm64'], Timeout: 22, MemorySize: 1024, Tags: { 'agentsql:tool': 'true', 'agentsql:tool-name': 'score_claim' },
    });
    expect(create.Code.ZipFile.length).toBeGreaterThan(100);

    calls.length = 0;
    await deployLambda(spec, zip, { client: fake });
    expect(calls.map((c) => c.cmd).filter((c) => c !== 'GetFunctionCommand')).toEqual(['UpdateFunctionCodeCommand', 'UpdateFunctionConfigurationCommand', 'TagResourceCommand']);
  });
});

describe('agents use registered folder tools', () => {
  it('a sandbox tool and a local function tool, called by an agent', async () => {
    const sandboxDir = path.join(tmp(), 'word_count');
    scaffold(sandboxDir, 'word_count', 'python');
    const fnDir = write(path.join(tmp(), 'shout'), {
      'tool.yaml': 'name: shout\ndescription: Upper-case text\nruntime: javascript\nparams:\n  text: { type: string }\n',
      'handler.mjs': 'export async function handler(args) { return { text: args.text.toUpperCase() + "!" }; }',
    });
    const a = loadTool(sandboxDir), b = loadTool(fnDir);
    await client.createTool(registration(a, 'sandbox') as any);
    await client.createTool(registration(b, 'local') as any);
    expect((await client.sql(`SELECT name, kind, sandbox->>'language' AS lang, target ? 'command' AS local FROM agentsql.tools WHERE name IN ('word_count','shout') ORDER BY name`)).rows)
      .toEqual([{ name: 'shout', kind: 'function', lang: null, local: true }, { name: 'word_count', kind: 'code', lang: 'python', local: null }]);

    await client.createAgent({ name: 'folder_agent', model: 'scripted', tools: ['word_count', 'shout'], instructions: 'x' });
    const ex = new Executor({ db: client.db, functions: { allowLocalCommands: true }, model: new ScriptedModel({
      folder_agent: (c) => c.steps.some((s) => s.kind === 'tool') ? { final: { answer: 'done' } }
        : { toolCalls: [{ name: 'word_count', args: { text: 'one two three' } }, { name: 'shout', args: { text: 'hi' } }] },
    }) });
    const id = await client.run('folder_agent', 'go');
    await ex.runUntilIdle(60000);
    await ex.stop();
    const steps = (await client.getRun(id)).steps.filter((s: any) => s.kind === 'tool');
    expect(steps.find((s: any) => s.tool_name === 'word_count').result.value).toEqual({ words: 3 });
    expect(steps.find((s: any) => s.tool_name === 'shout').result).toEqual({ text: 'HI!' });
  }, 60000);

  it('the CLI: init, test, deploy to the sandbox', () => {
    const dir = path.join(tmp(), 'cli_tool');
    const cli = (...args: string[]) => execFileSync('npx', ['tsx', 'src/cli.ts', ...args], { cwd: process.cwd(), encoding: 'utf8', env: { ...process.env } });
    expect(cli('tool', 'init', dir, '--runtime', 'python')).toContain('created');
    const tested = cli('tool', 'test', dir);
    expect(tested).toContain('cli_tool: sandbox');
    expect(tested).toContain('2 tests passed');
    const dbDir = tmp();
    const deployed = cli('tool', 'deploy', dir, '--db', `pglite:${dbDir}`);
    expect(deployed).toMatch(/registered cli_tool version 1 as a code tool/);
  }, 120000);
});
