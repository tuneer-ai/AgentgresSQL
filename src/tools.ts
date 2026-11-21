import type { Db } from './db.js';
import type { RunRow, StepRow, ToolDef } from './types.js';

export interface ToolResult {
  ok: boolean;
  result?: unknown;
  error?: { class: string; message: string; retryable?: boolean; [k: string]: unknown };
}

/** Thrown by a tool adapter to simulate the executor process dying mid-step (crash testing). */
export class ExecutorCrash extends Error {
  constructor(msg = 'simulated executor crash') { super(msg); this.name = 'ExecutorCrash'; }
}

export interface ToolContext {
  db: Db;
  run: RunRow;
  step: StepRow;
  idempotencyKey: string;
}

export interface ToolAdapter {
  execute(tool: ToolDef, args: Record<string, any>, ctx: ToolContext): Promise<ToolResult>;
}

export function deepContains(hay: any, needle: any): boolean {
  if (needle === null || typeof needle !== 'object') return hay === needle;
  if (Array.isArray(needle)) return Array.isArray(hay) && needle.every((n) => hay.some((h: any) => deepContains(h, n)));
  if (hay === null || typeof hay !== 'object') return false;
  return Object.entries(needle).every(([k, v]) => deepContains(hay[k], v));
}

function errMessage(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

// ---------------------------------------------------------------- SQL tools
/**
 * Runs the tool body with :name parameters bound from the arguments. Returns the rows.
 * Tools declared side_effect 'read' run in a READ ONLY transaction, so the declaration is enforced
 * (this matters most in stub and replay runs, where read-only SQL tools still run for real).
 */
export class SqlToolAdapter implements ToolAdapter {
  async execute(tool: ToolDef, args: Record<string, any>, ctx: ToolContext): Promise<ToolResult> {
    const names: string[] = [];
    const sql = (tool.body ?? '').replace(/(?<!:):([a-zA-Z_][a-zA-Z0-9_]*)/g, (_m, n) => {
      let i = names.indexOf(n);
      if (i < 0) { names.push(n); i = names.length - 1; }
      return `$${i + 1}`;
    });
    try {
      const params = names.map((n) => {
        const v = args[n];
        return v !== null && typeof v === 'object' ? JSON.stringify(v) : v ?? null;
      });
      const r = tool.side_effect === 'write' ? await ctx.db.query(sql, params) : await ctx.db.queryReadOnly(sql, params);
      return { ok: true, result: r.rows };
    } catch (e) {
      return { ok: false, error: { class: 'sql', message: errMessage(e), retryable: false } };
    }
  }
}

// ---------------------------------------------------------------- HTTP tools
function fill(template: any, args: Record<string, any>): any {
  if (typeof template === 'string') {
    const whole = template.match(/^\{\{(\w+)\}\}$/);
    if (whole) return args[whole[1]];
    return template.replace(/\{\{(\w+)\}\}/g, (_m, k) => encodeURIComponent(String(args[k] ?? '')));
  }
  if (Array.isArray(template)) return template.map((t) => fill(t, args));
  if (template && typeof template === 'object') return Object.fromEntries(Object.entries(template).map(([k, v]) => [k, fill(v, args)]));
  return template;
}

/** target: {"method":"POST","url":"https://api/x/{{id}}","headers":{...},"body":{"amount":"{{amount}}"}} */
export class HttpToolAdapter implements ToolAdapter {
  constructor(private fetchImpl: typeof fetch = fetch) {}
  async execute(tool: ToolDef, args: Record<string, any>, ctx: ToolContext): Promise<ToolResult> {
    const t = tool.target ?? {};
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(fill(t.headers ?? {}, args)) };
    if (tool.idempotency === 'key') headers['Idempotency-Key'] = ctx.idempotencyKey;
    const method = (t.method ?? 'GET').toUpperCase();
    try {
      const res = await this.fetchImpl(fill(t.url, args), {
        method, headers,
        body: method === 'GET' ? undefined : JSON.stringify(t.body ? fill(t.body, args) : args),
        signal: AbortSignal.timeout(tool.timeout_ms),
      });
      const text = await res.text();
      let body: unknown = text;
      try { body = JSON.parse(text); } catch { /* keep text */ }
      if (!res.ok) return { ok: false, error: { class: res.status >= 500 ? '5xx' : '4xx', message: `${res.status}: ${text.slice(0, 500)}`, retryable: res.status >= 500 || res.status === 429 } };
      return { ok: true, result: body };
    } catch (e) {
      return { ok: false, error: { class: 'network', message: errMessage(e), retryable: true } };
    }
  }
}

// ---------------------------------------------------------------- MCP tools
export type McpServerConfig = { command: string; args?: string[]; env?: Record<string, string> } | { url: string };

/**
 * target: {"server":"payments","tool":"refund","idempotency_arg":"idempotency_key"}
 * The idempotency key is also sent in the request _meta.
 */
export class McpToolAdapter implements ToolAdapter {
  private clients = new Map<string, Promise<any>>();
  constructor(private servers: Record<string, McpServerConfig>) {}

  private async client(name: string) {
    if (!this.clients.has(name)) {
      this.clients.set(name, (async () => {
        const cfg = this.servers[name];
        if (!cfg) throw new Error(`MCP server "${name}" is not configured`);
        const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
        const client = new Client({ name: 'agentsql-executor', version: '0.2.0' });
        if ('url' in cfg) {
          const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
          await client.connect(new StreamableHTTPClientTransport(new URL(cfg.url)));
        } else {
          const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
          await client.connect(new StdioClientTransport({ command: cfg.command, args: cfg.args ?? [], env: { ...(process.env as any), ...(cfg.env ?? {}) } }));
        }
        return client;
      })());
      // don't cache a failed connection: the next call should try again
      this.clients.get(name)!.catch(() => this.clients.delete(name));
    }
    return this.clients.get(name)!;
  }

  async execute(tool: ToolDef, args: Record<string, any>, ctx: ToolContext): Promise<ToolResult> {
    const t = tool.target ?? {};
    try {
      const client = await this.client(t.server);
      const callArgs = { ...args };
      if (t.idempotency_arg) callArgs[t.idempotency_arg] = ctx.idempotencyKey;
      const res: any = await client.callTool({ name: t.tool ?? tool.name, arguments: callArgs, _meta: { idempotencyKey: ctx.idempotencyKey } });
      const text = (res.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
      let body: unknown = res.structuredContent ?? text;
      if (!res.structuredContent) { try { body = JSON.parse(text); } catch { /* keep text */ } }
      if (res.isError) return { ok: false, error: { class: 'tool_error', message: text || 'MCP tool error', retryable: false } };
      return { ok: true, result: body };
    } catch (e) {
      return { ok: false, error: { class: 'network', message: errMessage(e), retryable: true } };
    }
  }

  async close() {
    for (const p of this.clients.values()) { try { (await p).close(); } catch { /* ignore */ } }
    this.clients.clear();
  }
}

// ---------------------------------------------------------------- sandbox resolution
/**
 * Stub mode: tool results come from per-run mocks, then recordings of the replayed run, then the
 * tool_mocks table. Nothing real is called. Returns undefined when no stub matches.
 */
export async function resolveStub(db: Db, run: RunRow, tool: string, args: any): Promise<ToolResult | undefined> {
  for (const m of (run.mocks ?? []) as any[]) {
    if (m.tool === tool && deepContains(args, m.args_match ?? {})) {
      return m.error ? { ok: false, error: { class: 'mock', message: JSON.stringify(m.error) } } : { ok: true, result: m.result };
    }
  }
  if (run.replay_of) {
    const r = await db.query(
      `SELECT result FROM agentsql.steps WHERE run_id = $1 AND tool_name = $2 AND args = $3::jsonb AND status = 'committed'
       ORDER BY seq LIMIT 1`, [run.replay_of, tool, JSON.stringify(args ?? {})]);
    if (r.rows.length) return { ok: true, result: r.rows[0].result };
  }
  const m = await db.query(
    `SELECT result, error FROM agentsql.tool_mocks WHERE tenant_id = $1 AND tool_name = $2 AND $3::jsonb @> args_match
     ORDER BY priority LIMIT 1`, [run.tenant_id, tool, JSON.stringify(args ?? {})]);
  if (m.rows.length) {
    const row = m.rows[0];
    return row.error ? { ok: false, error: { class: 'mock', message: JSON.stringify(row.error) } } : { ok: true, result: row.result };
  }
  return undefined;
}

// ---------------------------------------------------------------- code tools (sandboxed)
export interface CodeSandboxProvider {
  run(req: { language: string; code: string; input: unknown; timeoutMs: number; memoryMb: number }): Promise<ToolResult>;
}

/**
 * JavaScript in QuickJS compiled to WebAssembly: no file system, network, process or module access,
 * with memory and time limits. The last expression is the result; `input` holds the input value and
 * console.log output is returned in `logs`.
 */
export class QuickJsSandbox implements CodeSandboxProvider {
  private qjs?: Promise<any>;
  async run(req: { language: string; code: string; input: unknown; timeoutMs: number; memoryMb: number }): Promise<ToolResult> {
    if (!['javascript', 'js'].includes(req.language)) {
      return { ok: false, error: { class: 'config', message: `language "${req.language}" is not supported by the QuickJS sandbox (javascript only)` } };
    }
    const mod = await import('quickjs-emscripten');
    this.qjs ??= mod.getQuickJS();
    const QuickJS = await this.qjs;
    const rt = QuickJS.newRuntime();
    rt.setMemoryLimit(req.memoryMb * 1024 * 1024);
    rt.setMaxStackSize(1024 * 1024);
    rt.setInterruptHandler(mod.shouldInterruptAfterDeadline(Date.now() + req.timeoutMs));
    const vm = rt.newContext();
    const logs: string[] = [];
    try {
      const log = vm.newFunction('log', (...a: any[]) => { if (logs.length < 200) logs.push(a.map((x) => JSON.stringify(vm.dump(x))).join(' ').slice(0, 2000)); });
      const con = vm.newObject();
      vm.setProp(con, 'log', log);
      vm.setProp(vm.global, 'console', con);
      log.dispose(); con.dispose();
      const inp = vm.evalCode(`globalThis.input = ${JSON.stringify(req.input ?? null)};`);
      (inp.error ?? inp.value).dispose();
      const r = vm.evalCode(req.code);
      if (r.error) {
        const e = vm.dump(r.error); r.error.dispose();
        const msg = typeof e === 'object' && e ? `${e.name ?? 'Error'}: ${e.message ?? JSON.stringify(e)}` : String(e);
        return { ok: false, error: { class: /interrupted/.test(msg) ? 'timeout' : 'code_error', message: msg, retryable: false }, result: { logs } };
      }
      const value = vm.dump(r.value); r.value.dispose();
      return { ok: true, result: { value: value === undefined ? null : value, logs } };
    } catch (e) {
      return { ok: false, error: { class: 'sandbox', message: e instanceof Error ? e.message : String(e), retryable: false } };
    } finally {
      vm.dispose(); rt.dispose();
    }
  }
}

/**
 * Tool kind 'code'. With a body, the body runs with the tool's arguments as `input`.
 * Without a body, the model supplies the program: arguments {code, input}.
 * Limits come from tool.sandbox: {language, timeout_ms, memory_mb}.
 */
/** Python in Pyodide, in a locked-down child process (see python.ts). Started on first use. */
export class PyodideSandbox implements CodeSandboxProvider {
  private sb?: import('./python.js').PythonSandbox;
  async run(req: { language: string; code: string; input: unknown; timeoutMs: number }): Promise<ToolResult> {
    const { PythonSandbox } = await import('./python.js');
    this.sb ??= new PythonSandbox();
    try {
      const r = await this.sb.run(req.code, req.input, req.timeoutMs);
      return { ok: true, result: { value: r.value, logs: r.logs } };
    } catch (e: any) {
      return { ok: false, error: { class: e.kind === 'timeout' ? 'timeout' : e.kind === 'sandbox_error' ? 'sandbox_error' : 'code_error', message: e.message, ...(e.detail ? { detail: e.detail } : {}) },
        ...(e.logs?.length ? { result: { logs: e.logs } } : {}) };
    }
  }
  close() { this.sb?.close(); }
}

const LANGUAGES: Record<string, 'javascript' | 'python'> = { javascript: 'javascript', js: 'javascript', python: 'python', py: 'python' };

/**
 * Code tools: JavaScript in QuickJS, Python in Pyodide. The tool's body is the code (its arguments are
 * `input`; in Python also `args`), or, with no body, the model passes `code` and an optional `input`.
 * The value of the last expression is the result.
 */
export class CodeToolAdapter implements ToolAdapter {
  private python: CodeSandboxProvider & { close?(): void };
  constructor(private sandbox: CodeSandboxProvider = new QuickJsSandbox(), python?: CodeSandboxProvider) {
    this.python = python ?? new PyodideSandbox();
  }
  async execute(tool: ToolDef, args: Record<string, any>): Promise<ToolResult> {
    const sb = tool.sandbox ?? {};
    const code = tool.body ?? args.code;
    if (typeof code !== 'string' || !code.trim()) return { ok: false, error: { class: 'bad_args', message: 'no code to run' } };
    const language = LANGUAGES[String(sb.language ?? 'javascript').toLowerCase()];
    if (!language) return { ok: false, error: { class: 'config', message: `unsupported language ${sb.language} (javascript or python)` } };
    const req = {
      language, code, input: tool.body ? args : (args.input ?? null),
      timeoutMs: Number(sb.timeout_ms ?? (language === 'python' ? 5000 : 2000)), memoryMb: Number(sb.memory_mb ?? 32),
    };
    return language === 'python' ? this.python.run(req) : this.sandbox.run(req);
  }
  close() { this.python.close?.(); }
}
