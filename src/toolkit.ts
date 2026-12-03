/**
 * Writing tools as folders, and putting them where they should run.
 *
 *   my_tool/
 *     tool.yaml          name, description, params, runtime, side effect, tests, target hints
 *     handler.py         def handler(args): ...           (or handler.js / handler.mjs: export function handler(args))
 *     requirements.txt   optional (Python packages)       package.json: optional (npm packages)
 *
 * `agentsql tool test`   runs the tests where the tool would run
 * `agentsql tool dev`    registers the tool to run from this folder on your machine (development)
 * `agentsql tool deploy` runs the tests, then registers the tool: in the sandbox if it needs nothing
 *                        else, otherwise as a function on AWS Lambda or at an HTTP endpoint you host
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import type { ParamDef } from './client.js';
import { FunctionToolAdapter, type LambdaClientLike } from './functions.js';
import { CodeToolAdapter, deepContains, type ToolResult } from './tools.js';
import type { ToolDef } from './types.js';

export type Runtime = 'python' | 'javascript';
export type Placement = 'sandbox' | 'lambda' | 'http' | 'local';

export interface ToolTest { name?: string; args?: Record<string, unknown>; expect?: unknown; expect_error?: boolean | string }

export interface ToolSpec {
  dir: string;
  name: string;
  description: string;
  runtime: Runtime;
  entry: string;
  params: ParamDef[];
  side_effect: 'read' | 'write';
  idempotency: 'none' | 'key' | 'natural';
  timeout_ms: number;
  /** Needs network access (rules out the sandbox). */
  network: boolean;
  /** Has packages to install (rules out the sandbox). */
  dependencies: boolean;
  /** async handler (rules out the JavaScript sandbox, which runs synchronously) */
  async: boolean;
  target: 'auto' | Placement;
  lambda: { function_name?: string; role_arn?: string; memory_mb?: number; region?: string; environment?: Record<string, string> };
  http: { url?: string; method?: string; signing_secret?: string };
  tests: ToolTest[];
}

const ENTRIES: Record<Runtime, string[]> = { python: ['handler.py'], javascript: ['handler.mjs', 'handler.js'] };

export function loadTool(dir: string): ToolSpec {
  const file = path.join(dir, 'tool.yaml');
  if (!fs.existsSync(file)) throw new Error(`${file} not found`);
  const y = YAML.parse(fs.readFileSync(file, 'utf8')) ?? {};
  const runtime: Runtime = (y.runtime ?? (fs.existsSync(path.join(dir, 'handler.py')) ? 'python' : 'javascript')) === 'python' ? 'python' : 'javascript';
  const entry = y.entry ?? ENTRIES[runtime].find((f) => fs.existsSync(path.join(dir, f)));
  if (!entry || !fs.existsSync(path.join(dir, entry))) throw new Error(`no handler found in ${dir} (expected ${ENTRIES[runtime].join(' or ')})`);
  if (!y.name || !/^[a-z][a-z0-9_]{0,63}$/.test(y.name)) throw new Error('tool.yaml: name must be lowercase letters, digits and underscores');
  if (!y.description) throw new Error('tool.yaml: description is required (the model reads it)');
  const params: ParamDef[] = Object.entries(y.params ?? {}).map(([name, p]: [string, any]) => ({
    name, type: p?.type ?? 'string', ...(p?.description ? { description: p.description } : {}),
    ...(p?.required === false ? { required: false } : {}), ...(p?.enum ? { enum: p.enum } : {}),
  }));
  const req = path.join(dir, 'requirements.txt');
  const pkg = path.join(dir, 'package.json');
  const dependencies = runtime === 'python'
    ? fs.existsSync(req) && fs.readFileSync(req, 'utf8').split('\n').some((l) => l.trim() && !l.trim().startsWith('#'))
    : fs.existsSync(pkg) && Object.keys(JSON.parse(fs.readFileSync(pkg, 'utf8')).dependencies ?? {}).length > 0;
  const code = fs.readFileSync(path.join(dir, entry), 'utf8');
  return {
    dir, name: y.name, description: String(y.description).trim(), runtime, entry, params,
    side_effect: y.side_effect === 'write' ? 'write' : 'read',
    idempotency: ['key', 'natural'].includes(y.idempotency) ? y.idempotency : 'none',
    timeout_ms: Number(y.timeout_ms ?? (runtime === 'python' ? 10000 : 5000)),
    network: !!y.network, dependencies,
    async: runtime === 'javascript' ? /\basync\s+function\s+handler\b|\bhandler\s*=\s*async\b|\bawait\b/.test(code) : /\basync\s+def\s+handler\b/.test(code),
    target: y.target ?? 'auto', lambda: y.lambda ?? {}, http: y.http ?? {}, tests: y.tests ?? [],
  };
}

/** Where the tool should run, and why. */
export function placement(spec: ToolSpec, override?: Placement): { where: Placement; reason: string } {
  if (override) return { where: override, reason: 'chosen' };
  if (spec.target !== 'auto') return { where: spec.target, reason: 'tool.yaml target' };
  const blockers = [spec.network && 'needs network access', spec.dependencies && 'has packages to install', spec.async && 'is async'].filter(Boolean);
  if (!blockers.length) return { where: 'sandbox', reason: 'no packages, no network: runs in the sandbox' };
  if (spec.http.url) return { where: 'http', reason: `${blockers.join(', ')}; http.url is set` };
  return { where: 'lambda', reason: `${blockers.join(', ')}` };
}

/** The handler file as a sandbox program: define handler, then call it on the input. */
export function sandboxCode(spec: ToolSpec): string {
  const code = fs.readFileSync(path.join(spec.dir, spec.entry), 'utf8');
  if (spec.runtime === 'python') return `${code}\nhandler(args)`;
  const script = code
    .replace(/^\s*export\s+default\s+function\s+handler\b/m, 'function handler')
    .replace(/^\s*export\s+(?=(async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, '');
  if (/^\s*(import|export)\b/m.test(script)) throw new Error('the JavaScript sandbox has no modules: remove imports, or deploy as a function');
  return `${script}\n;handler(input)`;
}

const PY_WRAPPER = `import json, os, sys, traceback
sys.path.insert(0, os.getcwd())
from {module} import handler
req = json.load(sys.stdin)
try:
    print(json.dumps({"result": handler(req.get("args", {}))}, default=str))
except Exception as e:
    if type(e).__name__ == "ToolError":
        print(json.dumps({"error": {"message": str(e), "retryable": bool(getattr(e, "retryable", False))}}))
    else:
        traceback.print_exc()
        sys.exit(1)
`;
const JS_WRAPPER = `const m = await import(process.argv[1]);
const h = m.handler ?? m.default;
let body = ''; for await (const c of process.stdin) body += c;
const req = JSON.parse(body);
try { console.log(JSON.stringify({ result: await h(req.args ?? {}, req) })); }
catch (e) { if (e && e.name === 'ToolError') console.log(JSON.stringify({ error: { message: e.message, retryable: !!e.retryable } })); else { console.error(e && e.stack || e); process.exit(1); } }
`;

/** A shell command that runs the handler in this folder, speaking the function protocol on stdin/stdout. */
export function localCommand(spec: ToolSpec): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  if (spec.runtime === 'python') {
    const module = spec.entry.replace(/\.py$/, '');
    return `python3 -c ${q(PY_WRAPPER.replace('{module}', module))}`;
  }
  return `node --input-type=module -e ${q(JS_WRAPPER)} ${q(path.resolve(spec.dir, spec.entry))}`;
}

export function toolDef(spec: ToolSpec, where: Placement, target?: Record<string, unknown>): ToolDef {
  return {
    name: spec.name, version: 0, description: spec.description, side_effect: spec.side_effect, idempotency: spec.idempotency,
    timeout_ms: spec.timeout_ms, retry: { max_attempts: 1 }, params_schema: {},
    ...(where === 'sandbox'
      ? { kind: 'code', body: sandboxCode(spec), target: null, sandbox: { language: spec.runtime, timeout_ms: spec.timeout_ms } }
      : { kind: 'function', body: null, target: target ?? { command: localCommand(spec), cwd: path.resolve(spec.dir) }, sandbox: {} }),
  } as ToolDef;
}

export interface TestOutcome { name: string; ok: boolean; message?: string; result?: ToolResult }

/** Run tool.yaml tests where the tool will run: in the sandbox, or as a local process. */
export async function runToolTests(spec: ToolSpec, where: Placement, adapters: { code?: CodeToolAdapter; fn?: FunctionToolAdapter } = {}): Promise<TestOutcome[]> {
  const code = adapters.code ?? new CodeToolAdapter();
  const fn = adapters.fn ?? new FunctionToolAdapter({ allowLocalCommands: true });
  const def = toolDef(spec, where === 'sandbox' ? 'sandbox' : 'local');
  const ctx: any = { run: { run_id: 'test', sandbox_mode: 'live' }, step: { step_id: 'test' }, idempotencyKey: 'test' };
  const out: TestOutcome[] = [];
  try {
    for (const [i, t] of spec.tests.entries()) {
      const name = t.name ?? `test ${i + 1}`;
      const r = def.kind === 'code' ? await code.execute(def, t.args ?? {}) : await fn.execute(def, t.args ?? {}, ctx);
      const value = def.kind === 'code' && r.ok ? (r.result as any)?.value : r.result;
      if (t.expect_error !== undefined && t.expect_error !== false) {
        const ok = !r.ok && (typeof t.expect_error !== 'string' || String(r.error?.message).includes(t.expect_error));
        out.push({ name, ok, message: ok ? undefined : r.ok ? `expected an error, got ${JSON.stringify(value)}` : `error "${r.error?.message}" doesn't mention "${t.expect_error}"`, result: r });
      } else if (!r.ok) {
        out.push({ name, ok: false, message: `${r.error?.class}: ${r.error?.message}`, result: r });
      } else {
        const ok = t.expect === undefined || deepContains(value, t.expect);
        out.push({ name, ok, message: ok ? undefined : `expected ${JSON.stringify(t.expect)}, got ${JSON.stringify(value)}`, result: r });
      }
    }
  } finally {
    if (!adapters.code) code.close();
  }
  return out;
}

// ---------------------------------------------------------------- AWS Lambda

const LAMBDA_PY = `import json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
from {module} import handler as _handler

def lambda_handler(event, context):
    try:
        return {"result": _handler(event.get("args", {}))}
    except Exception as e:
        if type(e).__name__ == "ToolError":
            return {"error": {"message": str(e), "retryable": bool(getattr(e, "retryable", False))}}
        raise
`;
const LAMBDA_JS = `import * as m from './{entry}';
const h = m.handler ?? m.default;
export const handler = async (event) => {
  try { return { result: await h(event.args ?? {}, event) }; }
  catch (e) { if (e && e.name === 'ToolError') return { error: { message: e.message, retryable: !!e.retryable } }; throw e; }
};
`;

/** Build the deployment zip: handler, a small entry wrapper, and packages (for ARM64 Lambda). */
export function packageLambda(spec: ToolSpec, outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-tool-'))): string {
  const build = path.join(outDir, 'build');
  fs.mkdirSync(build, { recursive: true });
  for (const f of fs.readdirSync(spec.dir)) {
    if (['tool.yaml', 'node_modules', '.git', '__pycache__', 'tests'].includes(f)) continue;
    fs.cpSync(path.join(spec.dir, f), path.join(build, f), { recursive: true });
  }
  if (spec.runtime === 'python') {
    fs.writeFileSync(path.join(build, 'agentsql_entry.py'), LAMBDA_PY.replace('{module}', spec.entry.replace(/\.py$/, '')));
    if (spec.dependencies) {
      execFileSync('pip3', ['install', '-r', path.join(spec.dir, 'requirements.txt'), '-t', build, '--platform', 'manylinux2014_aarch64',
        '--only-binary=:all:', '--implementation', 'cp', '--python-version', '3.13', '--quiet'], { stdio: 'inherit' });
    }
  } else {
    fs.writeFileSync(path.join(build, 'agentsql_entry.mjs'), LAMBDA_JS.replace('{entry}', spec.entry));
    const pkgPath = path.join(build, 'package.json');
    const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : { name: spec.name, private: true };
    fs.writeFileSync(pkgPath, JSON.stringify({ ...pkg, type: 'module' }, null, 2));
    if (spec.dependencies) execFileSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: build, stdio: 'inherit' });
  }
  const zip = path.join(outDir, `${spec.name}.zip`);
  execFileSync('zip', ['-qr', zip, '.'], { cwd: build });
  return zip;
}

export interface LambdaDeployOptions {
  client?: LambdaClientLike;
  region?: string;
  roleArn?: string;
  functionName?: string;
  /** Put the function in these subnets (with these security groups): with no route out, it has no network. */
  vpc?: { subnetIds: string[]; securityGroupIds: string[] };
  log?: (s: string) => void;
}

/** Create or update the tool's Lambda function (tagged agentsql:tool=true) and return its ARN. */
export async function deployLambda(spec: ToolSpec, zip: string, o: LambdaDeployOptions = {}): Promise<string> {
  const sdk = await import('@aws-sdk/client-lambda');
  const client = o.client ?? new sdk.LambdaClient({ region: o.region ?? spec.lambda.region ?? process.env.AWS_REGION });
  const name = o.functionName ?? spec.lambda.function_name ?? `agentsql-tool-${spec.name.replace(/_/g, '-')}`;
  const role = o.roleArn ?? spec.lambda.role_arn ?? process.env.AGENTSQL_TOOL_ROLE_ARN;
  const log = o.log ?? (() => {});
  const ZipFile = fs.readFileSync(zip);
  const config = {
    Runtime: (spec.runtime === 'python' ? 'python3.13' : 'nodejs22.x') as any,
    Handler: spec.runtime === 'python' ? 'agentsql_entry.lambda_handler' : 'agentsql_entry.handler',
    Timeout: Math.min(900, Math.max(3, Math.ceil(spec.timeout_ms / 1000) + 2)),
    MemorySize: spec.lambda.memory_mb ?? 512,
    Description: `Agentgres tool ${spec.name}: ${spec.description}`.slice(0, 256),
    Environment: { Variables: spec.lambda.environment ?? {} },
    ...(o.vpc ? { VpcConfig: { SubnetIds: o.vpc.subnetIds, SecurityGroupIds: o.vpc.securityGroupIds } } : {}),
  };
  const tags = { 'agentsql:tool': 'true', 'agentsql:tool-name': spec.name };
  let arn: string;
  try {
    const existing = await client.send(new sdk.GetFunctionCommand({ FunctionName: name }));
    arn = existing.Configuration.FunctionArn;
    log(`updating ${name}`);
    await client.send(new sdk.UpdateFunctionCodeCommand({ FunctionName: name, ZipFile, Architectures: ['arm64'] }));
    await sdk.waitUntilFunctionUpdatedV2({ client: client as any, maxWaitTime: 300 }, { FunctionName: name });
    await client.send(new sdk.UpdateFunctionConfigurationCommand({ FunctionName: name, ...config, ...(role ? { Role: role } : {}) }));
    await client.send(new sdk.TagResourceCommand({ Resource: arn, Tags: tags }));
  } catch (e: any) {
    if (e?.name !== 'ResourceNotFoundException') throw e;
    if (!role) throw new Error('creating a Lambda function needs an execution role: --role <arn>, lambda.role_arn in tool.yaml, or AGENTSQL_TOOL_ROLE_ARN');
    log(`creating ${name}`);
    const created = await client.send(new sdk.CreateFunctionCommand({ FunctionName: name, Role: role, Code: { ZipFile }, Architectures: ['arm64'], Tags: tags, ...config }));
    arn = created.FunctionArn;
  }
  await sdk.waitUntilFunctionUpdatedV2({ client: client as any, maxWaitTime: 300 }, { FunctionName: name });
  return arn;
}

/** What to pass to agentsql.create_tool for a placement. */
export function registration(spec: ToolSpec, where: Placement, target?: Record<string, unknown>) {
  const def = toolDef(spec, where, target);
  return {
    name: spec.name, kind: def.kind as 'code' | 'function', description: spec.description, params: spec.params,
    body: def.body ?? undefined, target: def.target ?? undefined,
    side_effect: spec.side_effect, idempotency: spec.idempotency, timeout_ms: spec.timeout_ms,
    ...(def.kind === 'code' ? { sandbox: def.sandbox } : {}),
  };
}

/** Starter files for `agentsql tool init`. */
export function scaffold(dir: string, name: string, runtime: Runtime) {
  fs.mkdirSync(dir, { recursive: true });
  const yaml = `name: ${name}
description: Describe what this tool does and when the model should use it.
runtime: ${runtime}
params:
  text:
    type: string
    description: The text to work on
side_effect: read          # read | write
idempotency: natural       # none | key | natural
timeout_ms: 5000
network: false             # true if the handler calls other services (then it runs as a function, not in the sandbox)
target: auto               # auto | sandbox | lambda | http | local
# lambda: { role_arn: arn:aws:iam::123456789012:role/agentsql-tools, memory_mb: 512 }
# http:   { url: https://tools.example.com/${name}, signing_secret: env:TOOL_SIGNING_KEY }
tests:
  - name: counts words
    args: { text: "hello agent world" }
    expect: { words: 3 }
  - name: rejects empty text
    args: { text: "" }
    expect_error: empty
`;
  fs.writeFileSync(path.join(dir, 'tool.yaml'), yaml);
  if (runtime === 'python') {
    fs.writeFileSync(path.join(dir, 'handler.py'), `class ToolError(Exception):
    """Raise this for errors the model should see and handle (anything else is a crash)."""


def handler(args):
    text = args.get("text", "")
    if not text.strip():
        raise ToolError("text is empty")
    return {"words": len(text.split())}
`);
  } else {
    fs.writeFileSync(path.join(dir, 'handler.mjs'), `class ToolError extends Error { constructor(m) { super(m); this.name = 'ToolError'; } }

// Errors the model should see: throw a ToolError. Anything else is a crash.
export function handler(args) {
  const text = args.text ?? '';
  if (!text.trim()) throw new ToolError('text is empty');
  return { words: text.split(/\\s+/).length };
}
`);
  }
}

// ---------------------------------------------------------------- drafts agents wrote

/** A tool an agent wrote that needs packages not approved for the sandbox (agentsql.tool_drafts). */
export interface ToolDraft {
  draft_id: string; name: string; agent_name: string; description: string; language: string; code: string;
  params: ParamDef[]; packages: string[]; status: string;
}

// The draft's code runs as it would in the sandbox: arguments in `input` (and `args`), the value of the
// last expression is the result, and what it prints comes back as logs.
const DRAFT_HANDLER = `import ast, contextlib, io, json

CODE = {code}

def handler(args):
    tree = ast.parse(CODE, filename="<tool>", mode="exec")
    last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
    g = {"__name__": "__agentsql_tool__", "input": args, "args": args}
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        exec(compile(tree, "<tool>", "exec"), g)
        value = eval(compile(ast.Expression(last.value), "<tool>", "eval"), g) if last is not None else None
    return {"value": json.loads(json.dumps(value, default=str)), "logs": out.getvalue().splitlines()}
`;

/** Write a draft as a tool folder (handler.py and requirements.txt) and return its spec, ready to package. */
export function draftSpec(d: ToolDraft, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-draft-'))): ToolSpec {
  if (d.language !== 'python') throw new Error(`draft ${d.name} is ${d.language}; only Python drafts are deployed`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'handler.py'), DRAFT_HANDLER.replace('{code}', JSON.stringify(d.code)));
  fs.writeFileSync(path.join(dir, 'requirements.txt'), d.packages.map((p) => p.trim()).filter(Boolean).join('\n') + '\n');
  return {
    dir, name: d.name, description: d.description, runtime: 'python', entry: 'handler.py', params: d.params ?? [],
    side_effect: 'read', idempotency: 'natural', timeout_ms: 30000, network: false, dependencies: d.packages.length > 0, async: false,
    target: 'lambda', lambda: {}, http: {}, tests: [],
  };
}

/** The packages pip installed into a build folder, with their versions (from the *.dist-info folders). */
export function installedVersions(buildDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(buildDir)) return out;
  for (const f of fs.readdirSync(buildDir)) {
    const m = /^(.+)-([^-]+)\.dist-info$/.exec(f);
    if (m) out[m[1].toLowerCase().replace(/[-_.]+/g, '-')] = m[2];
  }
  return out;
}
