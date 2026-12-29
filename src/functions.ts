/**
 * Function tools: your own code, run outside the executor.
 *
 *   {"lambda": "<function name or ARN>"}                 AWS Lambda, invoked synchronously
 *   {"http": {"url": "https://…", "method": "POST",      any HTTP endpoint (Cloud Run, Azure Functions,
 *             "signing_secret": "env:VAR"}}               your own service); requests can be HMAC-signed
 *   {"command": "python3 handler.py", "cwd": "…"}        a local process (development only)
 *
 * Every target receives the same JSON request and may answer in the same two shapes:
 *
 *   request:  {"tool", "version", "args", "run_id", "step_id", "idempotency_key", "sandbox"}
 *   response: {"result": <any>}  or  {"error": {"message": "…", "retryable": false}}
 *             (any other JSON value is taken as the result itself)
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import type { ToolDef } from './types.js';
import { childEnv, fillHeaders, rateLimit, refusedError, runEnforced, secretAllowed, secretValue, type ToolAdapter, type ToolContext, type ToolResult } from './tools.js';
import { EgressError, toolFetch } from './egress.js';
import { errorMessage } from './errors.js';

export interface FunctionRequest {
  tool: string;
  version: number;
  args: Record<string, unknown>;
  run_id: string;
  step_id: string;
  idempotency_key: string;
  sandbox: string;
}

/** Minimal Lambda client interface: a LambdaClient, or a fake in tests. */
export interface LambdaClientLike { send(command: any, options?: any): Promise<any> }

export interface FunctionAdapterOptions {
  lambda?: LambdaClientLike;
  region?: string;
  /** Allow {"command": …} targets. Off by default: they run arbitrary local programs. */
  allowLocalCommands?: boolean;
  fetchImpl?: typeof fetch;
}

/** Turn a function's reply into a tool result. */
export function interpret(payload: unknown): ToolResult {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const p = payload as Record<string, any>;
    if ('error' in p && !('result' in p)) {
      const e = typeof p.error === 'object' && p.error ? p.error : { message: String(p.error) };
      return { ok: false, error: { class: 'tool_error', message: String(e.message ?? 'the function reported an error'), retryable: !!e.retryable, ...(e.code ? { code: e.code } : {}) } };
    }
    if ('result' in p) return { ok: true, result: p.result };
  }
  return { ok: true, result: payload };
}

/** HMAC-SHA256 over "<timestamp>.<body>", sent as  x-agentsql-signature: t=<ts>,v1=<hex>. */
export function sign(body: string, secret: string, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

/** For function authors (Node): check a signature, rejecting requests older than maxAgeSeconds. */
export function verifySignature(body: string, header: string | undefined, secret: string, maxAgeSeconds = 300): boolean {
  const m = /t=(\d+),v1=([0-9a-f]+)/.exec(header ?? '');
  if (!m) return false;
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > maxAgeSeconds) return false;
  const expected = sign(body, secret, Number(m[1])).split('v1=')[1];
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(m[2]));
}

export class FunctionToolAdapter implements ToolAdapter {
  private lambdaClient?: Promise<LambdaClientLike>;
  constructor(private opts: FunctionAdapterOptions = {}) {}

  async execute(tool: ToolDef, args: Record<string, any>, ctx: ToolContext): Promise<ToolResult> {
    const t = tool.target ?? {};
    const req: FunctionRequest = {
      tool: tool.name, version: tool.version, args, run_id: ctx.run.run_id, step_id: ctx.step.step_id,
      idempotency_key: ctx.idempotencyKey, sandbox: ctx.run.sandbox_mode,
    };
    const timeoutMs = tool.timeout_ms ?? 60000;
    const enforced = await runEnforced(ctx);
    if (t.lambda) {
      // in an enforced tenant a tool's author is not whoever runs the executor: only functions the
      // operator lists (AGENTSQL_LAMBDA_ALLOW: names or ARNs, a trailing * for a prefix) may be invoked
      if (enforced && !lambdaAllowed(String(t.lambda))) {
        return { ok: false, error: { class: 'config', retryable: false, message: `Lambda ${t.lambda} is not in the executor's AGENTSQL_LAMBDA_ALLOW` } };
      }
      return this.lambda(String(t.lambda), req, timeoutMs);
    }
    if (t.http) return this.http(t.http, req, timeoutMs, enforced);
    if (t.command) {
      if (enforced) return { ok: false, error: { class: 'config', retryable: false, message: 'local command functions run on the executor host: not available in an enforced tenant' } };
      return this.command(String(t.command), t, req, timeoutMs);
    }
    return { ok: false, error: { class: 'config', message: `function tool ${tool.name} has no target` } };
  }

  private client(): Promise<LambdaClientLike> {
    if (this.opts.lambda) return Promise.resolve(this.opts.lambda);
    this.lambdaClient ??= import('@aws-sdk/client-lambda').then((m) => new m.LambdaClient({ region: this.opts.region ?? process.env.AWS_REGION, maxAttempts: 3 }) as LambdaClientLike);
    return this.lambdaClient;
  }

  private async lambda(fn: string, req: FunctionRequest, timeoutMs: number): Promise<ToolResult> {
    const { InvokeCommand } = await import('@aws-sdk/client-lambda');
    let r: any;
    try {
      r = await (await this.client()).send(new InvokeCommand({ FunctionName: fn, InvocationType: 'RequestResponse', Payload: Buffer.from(JSON.stringify(req)) }),
        { abortSignal: AbortSignal.timeout(timeoutMs) } as any);
    } catch (e: any) {
      const name = e?.name ?? 'Error';
      const retryable = /TooManyRequests|Throttl|ServiceException|EC2Throttled|ENILimit|ResourceNotReady|Timeout|Abort/i.test(name);
      const cls = /AccessDenied|NotFound|InvalidParameter|Unrecognized/i.test(name) ? 'config' : retryable ? 'network' : 'function_error';
      return { ok: false, error: { class: cls, message: `Lambda ${name}: ${e?.message ?? e}`, retryable } };
    }
    const text = r.Payload ? Buffer.from(r.Payload).toString('utf8') : '';
    let payload: any = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
    if (r.FunctionError) {
      return { ok: false, error: { class: 'function_error', message: `${payload?.errorType ?? 'Error'}: ${payload?.errorMessage ?? text}`.slice(0, 2000), retryable: false } };
    }
    return interpret(payload);
  }

  private async http(h: Record<string, any>, req: FunctionRequest, timeoutMs: number, enforced = false): Promise<ToolResult> {
    const body = JSON.stringify(req);
    const extra = fillHeaders(h.headers ?? {}, {}, { url: h.url, enforced });   // values may hold secrets as {{env:VAR}}
    if (extra.refused.length) return refusedError(extra.refused, h.url);
    if (extra.missing.length) return { ok: false, error: { class: 'config', message: `secret ${extra.missing.join(', ')} is not set` } };
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-agentsql-tool': req.tool,
      'x-agentsql-run-id': req.run_id,
      'idempotency-key': req.idempotency_key,
      ...extra.headers,
    };
    if (h.signing_secret && !secretAllowed(String(h.signing_secret).replace(/^env:/, ''), h.url, enforced)) return refusedError([String(h.signing_secret)], h.url);
    const key = secretValue(h.signing_secret);
    if (h.signing_secret && !key) return { ok: false, error: { class: 'config', message: `signing secret ${h.signing_secret} is not set` } };
    if (key) headers['x-agentsql-signature'] = sign(body, key);
    let res: Response;
    try {
      res = await toolFetch(h.url, { method: h.method ?? 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) },
        { enforced, toolHeaders: [...Object.keys(h.headers ?? {}), 'x-agentsql-signature'], fetchImpl: this.opts.fetchImpl });
    } catch (e: any) {
      const eg = e instanceof EgressError ? e : e?.cause instanceof EgressError ? e.cause : undefined;
      if (eg) return { ok: false, error: { class: 'config', message: eg.message, retryable: false } };
      return { ok: false, error: { class: e?.name === 'TimeoutError' ? 'timeout' : 'network', message: errorMessage(e), retryable: true } };
    }
    const text = await res.text();
    let payload: any;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
    if (!res.ok) {
      const rl = rateLimit(res.status, res.headers, text);
      const retryable = rl.limited || res.status >= 500;
      const msg = typeof payload === 'object' && payload?.error ? (payload.error.message ?? JSON.stringify(payload.error)) : String(text).slice(0, 500);
      return { ok: false, error: { class: rl.limited ? 'rate_limited' : retryable ? 'network' : 'tool_error', message: `HTTP ${res.status}: ${msg}`, retryable, status: res.status,
        ...(rl.retryAfterMs !== undefined ? { retry_after_ms: rl.retryAfterMs } : {}) } };
    }
    return interpret(payload);
  }

  private command(cmd: string, t: { cwd?: string; env?: Record<string, string>; inherit_env?: boolean }, req: FunctionRequest, timeoutMs: number): Promise<ToolResult> {
    const cwd = t.cwd;
    if (!(this.opts.allowLocalCommands || process.env.AGENTSQL_ALLOW_LOCAL_FUNCTIONS === '1')) {
      return Promise.resolve({ ok: false, error: { class: 'config', message: 'local command functions are disabled (set AGENTSQL_ALLOW_LOCAL_FUNCTIONS=1 for development)' } });
    }
    return new Promise((resolve) => {
      // Only PATH, HOME and the like, plus target.env: not the executor's keys and credentials.
      const e = childEnv(t.env, t.inherit_env === true);
      if (e.missing.length) { resolve({ ok: false, error: { class: 'config', message: `secret ${e.missing.join(', ')} is not set` } }); return; }
      const p = spawn(cmd, { cwd, shell: true, stdio: ['pipe', 'pipe', 'pipe'], env: e.env });
      let out = '', err = '';
      const timer = setTimeout(() => { p.kill('SIGKILL'); resolve({ ok: false, error: { class: 'timeout', message: `timed out after ${timeoutMs} ms` } }); }, timeoutMs);
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
      p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: { class: 'config', message: e.message } }); });
      p.on('close', (code) => {
        clearTimeout(timer);
        const last = out.trim().split('\n').filter(Boolean).at(-1) ?? '';
        let payload: any;
        try { payload = JSON.parse(last); } catch { payload = undefined; }
        if (code !== 0 || payload === undefined) {
          resolve({ ok: false, error: { class: 'function_error', message: (err.trim().split('\n').slice(-4).join('\n') || `exited with code ${code}`).slice(0, 2000) } });
        } else {
          resolve(interpret(payload));
        }
      });
      p.stdin.end(JSON.stringify(req));
    });
  }
}

/** Is this Lambda function on the operator's list (AGENTSQL_LAMBDA_ALLOW)? */
export function lambdaAllowed(fn: string, spec = process.env.AGENTSQL_LAMBDA_ALLOW): boolean {
  if (!spec?.trim()) return false;
  return spec.split(',').map((x) => x.trim()).filter(Boolean)
    .some((p) => (p.endsWith('*') ? fn.startsWith(p.slice(0, -1)) : fn === p));
}
