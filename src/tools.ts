import type { SandboxFile } from './python.js';
import { EgressError, toolFetch } from './egress.js';
import type { Db } from './db.js';
import { pgArray } from './embeddings.js';
import type { RunRow, StepRow, ToolDef } from './types.js';
import { MCP_CLIENT_CAPABILITIES, uiEnvelope } from './mcp-apps.js';
import { asApp, checkEnsures, entityError } from './apps.js';

export interface ToolResult {
  ok: boolean;
  result?: unknown;
  /** An MCP tool with an interface: its whole result, for the interface (MCP Apps). */
  ui?: Record<string, unknown> | null;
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
  /** The executor's embedding model, for SQL tools that search by meaning (:embed_<param>, :embed_model). */
  embed?: { model: string; query(text: string): Promise<number[] | null> };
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

/** A failed request, with the reason undici keeps in `cause` ("fetch failed" alone says nothing). */
function networkMessage(e: unknown, url?: string) {
  const c: any = (e as any)?.cause;
  const where = (() => { try { return url ? new URL(url).host : ''; } catch { return ''; } })();
  const why = c?.code === 'ECONNREFUSED' ? `connection refused${where ? ` by ${where}` : ''} (is the service running?)`
    : c?.code === 'ENOTFOUND' ? `host ${c.hostname ?? where} not found`
    : c?.code === 'ECONNRESET' ? `connection reset${where ? ` by ${where}` : ''}`
    : c?.code ? `${c.code}${c.message ? `: ${c.message}` : ''}` : '';
  const base = errMessage(e);
  return why ? `${base}: ${why}` : base;
}

// ---------------------------------------------------------------- SQL tools
/**
 * Names a SQL tool body can use for the run that called it: :run_id, :root_run_id (shared with its
 * subagents), :step_id, :tenant_id and :invoker. AgentSQL fills them in; the model can't set them.
 */
const RUN_PARAMS: Record<string, (ctx: ToolContext) => string | null> = {
  run_id: (c) => c.run.run_id,
  root_run_id: (c) => c.run.root_run_id ?? c.run.run_id,
  // what a task's files belong to: the conversation when there is one (each message there is a run of its own,
  // and a follow-up works on what earlier ones made), else the task (the root run)
  workspace_id: (c) => c.run.thread_id ?? c.run.root_run_id ?? c.run.run_id,
  step_id: (c) => c.step.step_id,
  tenant_id: (c) => c.run.tenant_id,
  invoker: (c) => c.run.invoker ?? null,
};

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
      const declared = tool.params_schema?.properties ?? {};
      const params = await Promise.all(names.map(async (n) => {
        // the calling run's identity, filled in here and never by the model (unless the tool declares a parameter of that name)
        if (!(n in declared) && n in RUN_PARAMS) return RUN_PARAMS[n](ctx);
        // search by meaning: :embed_<param> is the vector of argument <param> from the executor's embedding
        // model (a float8[]), :embed_model that model's name; both null without an embedder, so the SQL
        // falls back to matching words
        if (!(n in declared) && n === 'embed_model') return ctx.embed?.model ?? null;
        if (!(n in declared) && n.startsWith('embed_') && n.slice(6) in declared) {
          const text = args[n.slice(6)];
          return typeof text === 'string' && ctx.embed ? pgArray(await ctx.embed.query(text)) : null;
        }
        const v = args[n];
        return v !== null && typeof v === 'object' ? JSON.stringify(v) : v ?? null;
      }));
      if (tool.entity) {
        // bound to an entity: as agentsql_app, for the caller, with its ensures check in the same transaction
        const rows = await asApp(ctx.db, ctx.run, tool.side_effect !== 'write', async (q) => {
          const r = (await q(sql, params)).rows;
          await checkEnsures(q, tool, args, r);
          return r;
        });
        return { ok: true, result: rows };
      }
      const r = tool.side_effect === 'write' ? await writeAsTool(ctx, sql, params) : await ctx.db.queryReadOnly(sql, params);
      return { ok: true, result: r.rows };
    } catch (e) {
      if (tool.entity) return { ok: false, error: entityError(e) };
      return { ok: false, error: { class: 'sql', message: errMessage(e), retryable: false } };
    }
  }
}

/** A tool's writes, marked with its run: a fact it saves is the agent's word, however the tool's SQL describes it (memory.arrival_trust). */
function writeAsTool(ctx: ToolContext, sql: string, params: unknown[]): Promise<{ rows: any[] }> {
  if (!ctx.db.transaction) return ctx.db.query(sql, params);
  return ctx.db.transaction(async (q) => {
    await q(`SELECT set_config('agentsql.tool_run', $1, true)`, [ctx.run?.run_id ?? 'none']);
    return q(sql, params);
  });
}

// ---------------------------------------------------------------- secrets, rate limits, result shaping

const SECRET_REF = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;

/** Resolve a secret reference (`env:VAR`). Other stores are mapped to env by deployments (e.g. Secrets Manager → env). */
export function secretValue(ref: string | undefined): string | undefined {
  const m = SECRET_REF.exec(ref ?? '');
  return m ? process.env[m[1]] : undefined;
}

/**
 * Which of the executor's environment variables tool definitions may use as secrets, and where they may
 * be sent. AGENTSQL_SECRET_ENV is a comma-separated list of NAME or NAME@host|host:
 *   AGENTSQL_SECRET_ENV="GITHUB_TOKEN@api.github.com,SLACK_TOKEN@slack.com|hooks.slack.com,INTERNAL_KEY"
 * In an enforced tenant, where tools are defined by people other than whoever runs the executor, only
 * listed variables can be used, and only towards their hosts when hosts are given: a tool can't send the
 * executor's database password or cloud keys to an address of its choosing. In an open tenant, with no
 * list set, any variable can be used, as before.
 */
export function secretAllowed(name: string, destination: string | undefined, enforced: boolean, spec = process.env.AGENTSQL_SECRET_ENV): boolean {
  if (!spec?.trim()) return !enforced;
  for (const entry of spec.split(',').map((e) => e.trim()).filter(Boolean)) {
    const [n, hosts] = entry.split('@');
    if (n !== name) continue;
    if (!hosts) return true;
    let u: URL;
    try { if (!destination) return false; u = new URL(destination); } catch { return false; }
    const host = u.hostname.toLowerCase();
    const listed = hosts.split('|').map((h) => h.trim().toLowerCase());
    // https to a listed host, on its default port or one listed with it (host:port); plain http only to
    // a host the operator allows it for (AGENTSQL_HTTP_ALLOW), so the secret can't leave unencrypted
    if (u.protocol === 'https:') return listed.includes(u.port ? `${host}:${u.port}` : host);
    const httpOk = (process.env.AGENTSQL_HTTP_ALLOW ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
    return u.protocol === 'http:' && httpOk.includes(host) && listed.some((h) => h === host || h.startsWith(host + ':'));
  }
  return false;
}

/** Whether the run's tenant enforces grants (cached per run). */
const enforcedCache = new Map<string, boolean>();
export async function runEnforced(ctx: { db?: Db; run?: { run_id: string; tenant_id: string } }): Promise<boolean> {
  if (!ctx.db || !ctx.run?.tenant_id) return false;   // a tool tried outside a run (agentsql tool test)
  const hit = enforcedCache.get(ctx.run.run_id);
  if (hit !== undefined) return hit;
  const v = !!(await ctx.db.query('SELECT agentsql.enforced($1) AS e', [ctx.run.tenant_id])).rows[0]?.e;
  if (enforcedCache.size > 5000) enforcedCache.clear();
  enforcedCache.set(ctx.run.run_id, v);
  return v;
}

/**
 * An environment for a child process: the few variables a program needs to start (PATH, HOME, …) plus
 * the ones the configuration lists. Values may be secret references (`env:VAR`). Nothing else from
 * the executor's environment (model keys, cloud credentials) is passed on unless inherit is true.
 */
export function childEnv(extra: Record<string, string> | undefined, inherit = false, enforced = false): { env: Record<string, string>; missing: string[] } {
  const base: Record<string, string> = {};
  const keep = process.platform === 'win32'
    ? ['APPDATA', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'PATH', 'PROCESSOR_ARCHITECTURE', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'USERNAME', 'USERPROFILE', 'PROGRAMFILES']
    : ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER', 'TMPDIR', 'LANG', 'LC_ALL'];
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && (inherit || keep.includes(k)) && !v.startsWith('()')) base[k] = v;
  }
  const missing: string[] = [];
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (SECRET_REF.test(String(v))) {
      const val = secretAllowed(String(v).slice(4), undefined, enforced) ? secretValue(String(v)) : undefined;
      if (val === undefined) missing.push(String(v)); else base[k] = val;
    } else base[k] = String(v);
  }
  return { env: base, missing };
}

/**
 * Is this response a rate limit, and how long until it lifts? 429 always; 403 only with a rate-limit
 * signal (GitHub and others answer 403 with x-ratelimit-remaining: 0 or Retry-After).
 */
export function rateLimit(status: number, headers: Headers, text: string): { limited: boolean; retryAfterMs?: number } {
  const remaining = headers.get('x-ratelimit-remaining');
  const retryAfter = headers.get('retry-after');
  const limited = status === 429 || (status === 403 && (remaining === '0' || retryAfter !== null || /rate limit/i.test(text)));
  if (!limited) return { limited: false };
  let ms: number | undefined;
  if (retryAfter !== null) {
    const secs = Number(retryAfter);
    ms = Number.isFinite(secs) ? secs * 1000 : Math.max(0, Date.parse(retryAfter) - Date.now());
  } else {
    const reset = Number(headers.get('x-ratelimit-reset') ?? headers.get('ratelimit-reset'));
    // x-ratelimit-reset is a Unix time (GitHub); the IETF ratelimit-reset is seconds from now
    if (Number.isFinite(reset) && reset > 0) ms = reset > 1e9 ? Math.max(0, reset * 1000 - Date.now()) : reset * 1000;
  }
  return { limited: true, retryAfterMs: ms !== undefined && Number.isFinite(ms) ? Math.round(ms) : undefined };
}

function pick(v: any, path: string[]): any {
  let cur = v;
  for (const p of path) { if (cur === null || typeof cur !== 'object') return undefined; cur = cur[p]; }
  return cur;
}

/**
 * Keep only the listed fields ("tag_name", "author.login") of an object, or of each object in a list.
 * "results[].title" reaches into a list: ["results[].title", "results[].url"] gives {results: [{title, url}, …]}.
 */
export function selectFields(value: unknown, fields: string[] | undefined): unknown {
  if (!fields?.length || value === null || typeof value !== 'object') return value;
  const plain = fields.filter((f) => !f.includes('[].'));
  const inLists = new Map<string, string[]>();
  for (const f of fields) {
    const i = f.indexOf('[].');
    if (i > 0) inLists.set(f.slice(0, i), [...(inLists.get(f.slice(0, i)) ?? []), f.slice(i + 3)]);
  }
  const one = (o: any) => {
    if (o === null || typeof o !== 'object') return o;
    const out: Record<string, unknown> = {};
    for (const f of plain) { const v = pick(o, f.split('.')); if (v !== undefined) out[f] = v; }
    for (const [path, sub] of inLists) {
      const list = pick(o, path.split('.'));
      if (Array.isArray(list)) out[path] = list.map((item) => selectFields(item, sub));
    }
    return out;
  };
  return Array.isArray(value) ? value.map(one) : one(value);
}

/**
 * A tool's `limit` (a number, or "{{arg}}" naming an argument, "{{arg|5}}" with a default) keeps that many items of a list result,
 * or of each list directly inside an object result. For APIs that have no page-size parameter.
 */
export function limitItems(value: unknown, limit: unknown, args: Record<string, any> = {}): unknown {
  const m = typeof limit === 'string' ? limit.match(/^\{\{(\w+)(?:\|(\d+))?\}\}$/) : null;   // "{{count}}", or "{{count|5}}" with a default
  const n = Math.floor(Number(m ? args[m[1]] ?? m[2] : limit));
  if (limit === undefined || limit === null || !(n >= 0)) return value;
  if (Array.isArray(value)) return value.slice(0, n);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, Array.isArray(v) ? v.slice(0, n) : v]));
  return value;
}

const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v ?? null) ?? 'null');

/**
 * Cap a tool result at maxBytes (0 = no cap). Lists keep as many leading items as fit; anything else
 * is cut to a preview. The result says it was truncated and how to get less, so the model can ask again.
 */
export function limitResult(value: unknown, maxBytes: number | undefined): unknown {
  const max = maxBytes ?? 32768;
  if (!max || max <= 0) return value;
  const total = size(value);
  if (total <= max) return value;
  const hint = 'Ask for fewer items or narrower fields (a smaller page size, a filter, or the tool\'s select option).';
  if (Array.isArray(value)) {
    const wrap = (k: number) => ({ truncated: true, total_bytes: total, total_items: value.length, shown_items: k, items: value.slice(0, k),
      note: `Result was ${total} bytes; showing the first ${k} of ${value.length} items. ${hint}` });
    let lo = 0, hi = value.length;
    while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (size(wrap(mid)) <= max) lo = mid; else hi = mid - 1; }
    if (lo > 0 || size(wrap(0)) <= max) return wrap(lo);
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  let preview = text.slice(0, Math.max(0, max - 300));
  while (Buffer.byteLength(preview) > max - 300) preview = preview.slice(0, Math.floor(preview.length * 0.9));
  return { truncated: true, total_bytes: total, preview, note: `Result was ${total} bytes; showing the first ${preview.length} characters. ${hint}` };
}

// ---------------------------------------------------------------- HTTP tools
export class BadArgs extends Error {}
const PLACEHOLDER = /\{\{(env:[A-Za-z_][A-Za-z0-9_]*|\w+)\}\}/g;

function fill(template: any, args: Record<string, any>): any {
  if (typeof template === 'string') {
    const whole = template.match(/^\{\{(\w+)\}\}$/);
    if (whole) return args[whole[1]];
    return template.replace(/\{\{(\w+)\}\}/g, (_m, k) => {
      const v = String(args[k] ?? '');
      // "." and ".." are path steps, not values: they would move the request to another endpoint
      if (v === '.' || v === '..') throw new BadArgs(`argument ${k} may not be "${v}"`);
      return encodeURIComponent(v);
    });
  }
  if (Array.isArray(template)) return template.map((t) => fill(t, args));
  if (template && typeof template === 'object') return Object.fromEntries(Object.entries(template).map(([k, v]) => [k, fill(v, args)]));
  return template;
}

/**
 * Header values may hold arguments ({{name}}) and secrets ({{env:VAR}}), in one pass so an argument
 * can never be read as a secret reference. Secrets are allowed in headers only, not the URL or body.
 */
export function fillHeaders(template: Record<string, string>, args: Record<string, any>, opts: { url?: string; enforced?: boolean } = {}):
    { headers: Record<string, string>; missing: string[]; refused: string[] } {
  const missing: string[] = [];
  const refused: string[] = [];
  const headers = Object.fromEntries(Object.entries(template ?? {}).map(([k, v]) => [k, String(v).replace(PLACEHOLDER, (_m, ref: string) => {
    if (!ref.startsWith('env:')) return String(args[ref] ?? '');
    if (!secretAllowed(ref.slice(4), opts.url, !!opts.enforced)) { refused.push(ref); return ''; }
    const val = secretValue(ref);
    if (val === undefined) { missing.push(ref); return ''; }
    return val;
  })]));
  return { headers, missing, refused };
}

const refusedError = (refs: string[], url?: string) => ({ ok: false as const, error: { class: 'config', retryable: false,
  message: `secret ${refs.join(', ')} may not be used${url ? ` towards ${(() => { try { return new URL(url).hostname; } catch { return url; } })()}` : ''}: list it in the executor's AGENTSQL_SECRET_ENV (NAME@host)` } });
export { refusedError };

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', deg: '°', middot: '·', bull: '•', times: '×' };
const decodeEntities = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
  if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); try { return String.fromCodePoint(n); } catch { return m; } }
  return ENTITIES[e.toLowerCase()] ?? m;
});

/**
 * The readable text of an HTML page: its title, then the main content (<main>/<article> when there is one) with
 * headings, paragraphs, list items and table rows on their own lines. Scripts, styles, navigation, headers, footers,
 * forms and comments are dropped. A page's raw HTML is mostly markup; sent to a model it costs many times the tokens.
 */
export function htmlToText(html: string): string {
  const title = decodeEntities((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').replace(/\s+/g, ' ').trim());
  let h = html.replace(/<!--[\s\S]*?-->/g, ' ');
  for (const tag of ['head', 'script', 'style', 'noscript', 'svg', 'template', 'iframe', 'nav', 'header', 'footer', 'aside', 'form', 'button', 'select'])
    h = h.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), ' ');
  const main = /<(main|article)\b[^>]*>([\s\S]*)<\/\1>/i.exec(h)?.[2];
  if (main && main.replace(/<[^>]+>/g, '').trim().length > 400) h = main;
  h = h.replace(/<h([1-6])\b[^>]*>/gi, (_m, n) => `\n\n${'#'.repeat(Number(n))} `)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(td|th)\b[^>]*>/gi, ' | ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|section|tr|table|ul|ol|dl|dt|dd|blockquote|pre|figure|figcaption|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  const text = decodeEntities(h).replace(/[ \t\f\v ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return title && !text.startsWith(title) ? `${title}\n\n${text}` : text;
}

/** A bot wall (Cloudflare, Akamai, a captcha) rather than an ordinary error: retrying won't get through, so say so. */
export function blockedBy(status: number, headers: Headers, body: string): string | undefined {
  if (![403, 429, 503].includes(status)) return undefined;
  const b = body.slice(0, 20000);
  const cf = /cloudflare/i.test(headers.get('server') ?? '') || headers.has('cf-ray') || headers.get('cf-mitigated') === 'challenge';
  if (/<title>\s*(Attention Required!|Just a moment\.\.\.)/i.test(b) || /cf-chl-|challenge-platform|cf_chl_opt/i.test(b) || (cf && /captcha|challenge|blocked/i.test(b)))
    return 'Cloudflare bot protection';
  if (/<title>\s*Access Denied\s*<\/title>/i.test(b) && /akamai|reference #?\d/i.test(b)) return 'Akamai bot protection';
  if (/(g-recaptcha|h-captcha|hcaptcha\.com|captcha-delivery|px-captcha|perimeterx|datadome)/i.test(b)) return 'a captcha';
  return undefined;
}

/**
 * target: {"method":"POST","url":"https://api/x/{{id}}","headers":{"authorization":"Bearer {{env:API_TOKEN}}"},
 *          "body":{"amount":"{{amount}}"},"select":["id","status"]}
 * Also: "limit" (keep N list items) and "as_text": true (an HTML response comes back as its readable text).
 */
export class HttpToolAdapter implements ToolAdapter {
  constructor(private fetchImpl: typeof fetch = fetch) {}
  async execute(tool: ToolDef, args: Record<string, any>, ctx: ToolContext): Promise<ToolResult> {
    const t = tool.target ?? {};
    let url0: string | undefined;
    try { url0 = typeof t.url === 'string' ? fill(t.url, args) : undefined; }
    catch (e) { if (e instanceof BadArgs) return { ok: false, error: { class: 'bad_args', message: e.message, retryable: false } }; throw e; }
    const enforced = await runEnforced(ctx);
    const filled = fillHeaders(t.headers ?? {}, args, { url: url0, enforced });
    if (filled.refused.length) return refusedError(filled.refused, url0);
    if (filled.missing.length) return { ok: false, error: { class: 'config', message: `secret ${filled.missing.join(', ')} is not set`, retryable: false } };
    const headers: Record<string, string> = { 'content-type': 'application/json', ...filled.headers };
    if (tool.idempotency === 'key') headers['Idempotency-Key'] = ctx.idempotencyKey;
    const method = (t.method ?? 'GET').toUpperCase();
    // target.save {param, write, write_ref}: with that argument set ("save_as": "data/prices.csv"), the response goes
    // to a workspace file and the model gets the path and a preview, so a page or a download never sits in its
    // context. A download (a PDF, a video, a dataset) is saved as its bytes; one over 1 MB goes to the file store.
    const save = t.save as { param?: string; write?: string; write_ref?: string } | undefined;
    const to = save?.param ? args[save.param] : undefined;
    const saving = !!(save?.write && typeof to === 'string' && to.trim());
    try {
      const res = await toolFetch(fill(t.url, args), {
        method, headers,
        body: method === 'GET' ? undefined : JSON.stringify(t.body ? fill(t.body, args) : args),
        signal: AbortSignal.timeout(saving ? Math.max(tool.timeout_ms, 120_000) : tool.timeout_ms),
      }, { enforced, toolHeaders: Object.keys(t.headers ?? {}), fetchImpl: this.fetchImpl === fetch ? undefined : this.fetchImpl });
      const raw = Buffer.from(await res.arrayBuffer());
      const ctype = res.headers.get('content-type') ?? '';
      const binary = !/^(text\/|application\/(json|xml|javascript|csv|x-ndjson|ld\+json|xhtml)|[^;]*\+(json|xml))/i.test(ctype)
        && (!!ctype || raw.subarray(0, 4096).includes(0));
      const text = binary ? '' : raw.toString('utf8');
      let body: unknown = text;
      try { body = JSON.parse(text); } catch { /* keep text */ }
      // as_text: an HTML page comes back as its readable text, not its markup
      if (res.ok && t.as_text && typeof body === 'string' && (/html/i.test(res.headers.get('content-type') ?? '') || /^\s*<(!doctype|html)/i.test(text))) body = htmlToText(text);
      if (!res.ok) {
        const rl = rateLimit(res.status, res.headers, text);
        if (rl.limited) {
          const wait = rl.retryAfterMs !== undefined ? `; it resets in ${Math.ceil(rl.retryAfterMs / 1000)} s` : '';
          return { ok: false, error: { class: 'rate_limited', message: `${res.status}: rate limited${wait}: ${text.slice(0, 300)}`, retryable: true, status: res.status, ...(rl.retryAfterMs !== undefined ? { retry_after_ms: rl.retryAfterMs } : {}) } };
        }
        const wall = blockedBy(res.status, res.headers, text);
        if (wall) return { ok: false, error: { class: '4xx', retryable: false, status: res.status,
          message: `${res.status}: ${(() => { try { return new URL(String(url0)).hostname; } catch { return 'the site'; } })()} blocks automated requests (${wall}). Its pages can't be read this way: use another source, or the site's own API if it has one.` } };
        // an HTML error page says more as text than as its first 500 characters of markup
        const detail = /^\s*<(!doctype|html)/i.test(text) ? htmlToText(text) : text;
        return { ok: false, error: { class: res.status >= 500 ? '5xx' : '4xx', message: `${res.status}: ${detail.slice(0, 500)}`, retryable: res.status >= 500, status: res.status } };
      }
      if (saving) {
        const data = binary ? raw : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body, null, 2), 'utf8');
        const w = await writeFile(save!, tool, ctx, to.trim(), data, binary ? 'base64' : 'utf8');
        if (!w.ok) return { ok: false, error: { class: 'bad_args', retryable: false, message: `fetched, but not saved to ${to}: ${w.error}` } };
        return { ok: true, result: { saved: w.path ?? to.trim(), bytes: data.length, ...(w.cut ? { cut_at_bytes: w.cut } : {}),
          ...(binary ? { kind: ctype || 'binary', note: 'Open it in run_python, e.g. open(path, "rb").' }
            : { preview: data.subarray(0, 4000).toString('utf8').slice(0, 1500), note: 'The full text is in the file: read it in run_python (open(path)) or with read_file.' }) } };
      }
      return { ok: true, result: body };
    } catch (e) {
      if (e instanceof BadArgs) return { ok: false, error: { class: 'bad_args', message: e.message, retryable: false } };
      if (e instanceof EgressError || (e as any)?.cause instanceof EgressError) {
        return { ok: false, error: { class: 'config', message: errMessage((e as any)?.cause instanceof EgressError ? (e as any).cause : e), retryable: false } };
      }
      return { ok: false, error: { class: 'network', message: networkMessage(e, url0), retryable: true } };
    }
  }
}

// ---------------------------------------------------------------- MCP tools
/**
 * A stdio server gets only PATH, HOME and similar, plus `env` (values may be `env:VAR` references);
 * set inheritEnv to pass the executor's whole environment, model keys and cloud credentials included.
 * An HTTP server may get `headers`, whose values may hold secrets as {{env:VAR}}.
 */
export type McpServerConfig =
  | { command: string; args?: string[]; env?: Record<string, string>; inheritEnv?: boolean }
  | { url: string; headers?: Record<string, string> };

/**
 * target: {"server":"payments","tool":"refund","idempotency_arg":"idempotency_key"}
 * The idempotency key is also sent in the request _meta.
 */
/** Finds an MCP server that isn't in the configuration: a connection from Studio's Connections page (src/connections.ts). */
export type McpResolver = (tenant: string, name: string) => Promise<{ key: string; open: () => Promise<any> } | undefined>;

export class McpToolAdapter implements ToolAdapter {
  private clients = new Map<string, Promise<any>>();
  constructor(private servers: Record<string, McpServerConfig>, private resolve?: McpResolver) {}

  private async client(name: string, tenant?: string) {
    // a configured server first (the --mcp file); else a connection in the run's tenant
    if (!this.servers[name] && this.resolve && tenant) {
      const r = await this.resolve(tenant, name);
      if (r) {
        if (!this.clients.has(r.key)) {
          for (const k of [...this.clients.keys()]) if (k.startsWith(`${tenant}/${name}/`)) { const old = this.clients.get(k)!; this.clients.delete(k); old.then((c) => c.close(), () => undefined); }
          this.clients.set(r.key, r.open());
          this.clients.get(r.key)!.catch(() => this.clients.delete(r.key));
        }
        return this.clients.get(r.key)!;
      }
    }
    if (!this.clients.has(name)) {
      this.clients.set(name, (async () => {
        const cfg = this.servers[name];
        if (!cfg) throw new Error(`MCP server "${name}" is not configured`);
        const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
        const client = new Client({ name: 'agentsql-executor', version: '0.2.0' }, { capabilities: MCP_CLIENT_CAPABILITIES });
        if ('url' in cfg) {
          const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
          const h = fillHeaders(cfg.headers ?? {}, {});
          if (h.missing.length) throw new Error(`MCP server "${name}": secret ${h.missing.join(', ')} is not set`);
          await client.connect(new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: h.headers } }));
        } else {
          const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
          const e = childEnv(cfg.env, cfg.inheritEnv);
          if (e.missing.length) throw new Error(`MCP server "${name}": secret ${e.missing.join(', ')} is not set`);
          await client.connect(new StdioClientTransport({ command: cfg.command, args: cfg.args ?? [], env: e.env }));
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
    // In an enforced tenant the operator can narrow which configured servers, and which of their tools,
    // tool definitions may reach: AGENTSQL_MCP_ALLOW="payments,github/list_issues" (server or server/tool).
    const allow = process.env.AGENTSQL_MCP_ALLOW?.trim();
    if (allow && await runEnforced(ctx)) {
      const name = String(t.tool ?? tool.name);
      const ok = allow.split(',').map((x) => x.trim()).some((x) => x === String(t.server) || x === `${t.server}/${name}`);
      if (!ok) return { ok: false, error: { class: 'config', retryable: false, message: `MCP ${t.server}/${name} is not in the executor's AGENTSQL_MCP_ALLOW` } };
    }
    try {
      const client = await this.client(t.server, ctx.run?.tenant_id);
      const callArgs = { ...args };
      if (t.idempotency_arg) callArgs[t.idempotency_arg] = ctx.idempotencyKey;
      const res: any = await client.callTool({ name: t.tool ?? tool.name, arguments: callArgs, _meta: { idempotencyKey: ctx.idempotencyKey } });
      const text = (res.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
      let body: unknown = res.structuredContent ?? text;
      if (!res.structuredContent) { try { body = JSON.parse(text); } catch { /* keep text */ } }
      if (res.isError) return { ok: false, error: { class: 'tool_error', message: text || 'MCP tool error', retryable: false } };
      return { ok: true, result: body, ...(tool.ui ? { ui: uiEnvelope(res) } : {}) };
    } catch (e) {
      const message = errMessage(e);
      // not set up (no such server, not connected, signed out, no key): trying again won't help
      if (/is not configured|is not connected|is not signed in|secret key|Unauthorized|invalid_grant/i.test(message)) {
        return { ok: false, error: { class: 'config', message, retryable: false } };
      }
      return { ok: false, error: { class: 'network', message, retryable: true } };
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
      `SELECT s.result FROM agentsql.steps s JOIN agentsql.runs r ON r.run_id = s.run_id
       WHERE s.run_id = $1 AND r.tenant_id = $4 AND s.tool_name = $2 AND s.args = $3::jsonb AND s.status = 'committed'
       ORDER BY s.seq LIMIT 1`, [run.replay_of, tool, JSON.stringify(args ?? {}), run.tenant_id]);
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
  run(req: { language: string; code: string; input: unknown; timeoutMs: number; memoryMb: number; key?: string;
             /** Python packages to load (from packageDir, fetched beforehand) */ packages?: string[]; packageDir?: string;
             /** Python: pure-Python wheels in packageDir to unpack, dependencies first, each checked against its SHA-256 */
             wheels?: { file: string; sha256: string }[];
             /** Python: files to run among (path → text); those the code creates or changes come back in result.files */
             files?: Record<string, SandboxFile> }): Promise<ToolResult>;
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
/**
 * One Python process per run: state a call leaves behind (a profiler hook, a patched module) can reach
 * only later calls of the same run, never another run, principal or tenant. A few processes are kept;
 * the least recently used is closed.
 */
export class PyodideSandbox implements CodeSandboxProvider {
  private procs = new Map<string, import('./python.js').PythonSandbox>();
  private busy = new Map<string, number>();
  constructor(private max = 4) {}
  async run(req: { language: string; code: string; input: unknown; timeoutMs: number; key?: string; packages?: string[]; wheels?: { file: string; sha256: string }[];
                packageDir?: string; files?: Record<string, SandboxFile> }): Promise<ToolResult> {
    const { PythonSandbox } = await import('./python.js');
    // packages are loaded when a process starts, so each set of them has its own process
    const pkgs = [...(req.packages ?? [])].sort();
    const wheels = req.wheels ?? [];
    const all = [...pkgs, ...wheels.map((w) => w.file)];
    const key = (req.key ?? 'default') + (all.length ? '|' + all.join(',') : '');
    let sb = this.procs.get(key);
    if (sb) this.procs.delete(key);   // re-insert: most recently used last
    sb ??= new PythonSandbox(all.length ? { packages: pkgs, wheels, packageDir: req.packageDir, startTimeoutMs: 120000 } : {});
    this.procs.set(key, sb);
    // close the least recently used idle processes beyond the limit (a busy one is never killed for
    // another run's sake)
    for (const [k, old] of [...this.procs]) {
      if (this.procs.size <= this.max) break;
      if (k !== key && !this.busy.has(k)) { this.procs.delete(k); old.close(); }
    }
    this.busy.set(key, (this.busy.get(key) ?? 0) + 1);
    try {
      const r = await sb.run(req.code, req.input, req.timeoutMs, req.files);
      return { ok: true, result: { value: r.value, logs: r.logs, ...(r.files ? { files: r.files } : {}) } };
    } catch (e: any) {
      return { ok: false, error: { class: e.kind === 'timeout' ? 'timeout' : e.kind === 'sandbox_error' ? 'sandbox_error' : 'code_error', message: e.message, ...(e.detail ? { detail: e.detail } : {}) },
        ...(e.logs?.length || e.files ? { result: { ...(e.logs?.length ? { logs: e.logs } : {}), ...(e.files ? { files: e.files } : {}) } } : {}) };
    } finally {
      const n = (this.busy.get(key) ?? 1) - 1;
      if (n > 0) this.busy.set(key, n); else this.busy.delete(key);
    }
  }
  close() { for (const sb of this.procs.values()) sb.close(); this.procs.clear(); }
}

const LANGUAGES: Record<string, 'javascript' | 'python'> = { javascript: 'javascript', js: 'javascript', python: 'python', py: 'python' };

/**
 * Code tools: JavaScript in QuickJS, Python in Pyodide. The tool's body is the code (its arguments are
 * `input`; in Python also `args`), or, with no body, the model passes `code` and an optional `input`.
 * The value of the last expression is the result.
 */
export class CodeToolAdapter implements ToolAdapter {
  private python: CodeSandboxProvider & { close?(): void };
  /** each run's Python environment (its requirements), most recently used last */
  private envs = new Map<string, { packages: string[]; failed: Record<string, string> }>();
  constructor(private sandbox: CodeSandboxProvider = new QuickJsSandbox(), python?: CodeSandboxProvider,
              /** where fetched Python packages are (default: AGENTSQL_PYTHON_PACKAGES, or ~/.agentsql/python-packages/<pyodide version>) */
              private packageDir?: string) {
    this.python = python ?? new PyodideSandbox();
  }
  async execute(tool: ToolDef, args: Record<string, any>, ctx?: ToolContext): Promise<ToolResult> {
    const sb = tool.sandbox ?? {};
    let code = tool.body ?? args.code;
    // sandbox.script_param: run a script by reference instead of pasted code: "skill:<skill>/<path>" (a file of a
    // skill) or a workspace path (with sandbox.files). Models pasting a script into code, or copying data into
    // it, was where weak ones failed: empty or placeholder code, the same call again and again.
    const ref = sb.script_param ? args[sb.script_param] : undefined;
    if ((typeof code !== 'string' || !code.trim()) && typeof ref === 'string' && ref.trim()) {
      const got = await scriptByRef(ref.trim(), sb, tool, ctx);
      if (!got.ok) return { ok: false, error: { class: 'bad_args', retryable: false, message: (got as { error: string }).error } };
      code = got.code;
    }
    // sandbox.requirements_param: the packages the task needs (["pandas", "python-docx", "tabulate==0.9.0"]). Like
    // creating a virtual environment and installing into it: set up once (resolved, fetched, checked), kept for the
    // rest of the run, so every later call runs in it. Given alone, it sets the environment up and runs nothing else.
    const reqs = sb.requirements_param ? requirementList(args[sb.requirements_param]) : [];
    if ((typeof code !== 'string' || !code.trim()) && reqs.length) code = 'None';
    if (typeof code !== 'string' || !code.trim()) return { ok: false, error: { class: 'bad_args', message: sb.script_param ? `give code, or ${sb.script_param} (a script to run)` : 'no code to run' } };
    const language = LANGUAGES[String(sb.language ?? 'javascript').toLowerCase()];
    if (!language) return { ok: false, error: { class: 'config', message: `unsupported language ${sb.language} (javascript or python)` } };
    if (language !== 'python' && Array.isArray(sb.packages) && sb.packages.length) {
      return { ok: false, error: { class: 'config', retryable: false, message: 'packages are for Python code tools only' } };
    }
    const req = {
      language, code, input: tool.body ? args : (args.input ?? null),
      timeoutMs: Number(sb.timeout_ms ?? (language === 'python' ? 5000 : 2000)), memoryMb: Number(sb.memory_mb ?? 32),
    };
    if (language === 'python') {
      // Pyodide isolates Python inside WebAssembly and patches the network out of its process, but that
      // is not an operating-system boundary. In an enforced tenant, where code tools are written by
      // other people (or by a model they prompt), it is off unless the operator accepts that.
      if (ctx && await runEnforced(ctx) && process.env.AGENTSQL_PYTHON_IN_ENFORCED !== '1') {
        return { ok: false, error: { class: 'config', retryable: false,
          message: 'Python code tools are off in an enforced tenant (set AGENTSQL_PYTHON_IN_ENFORCED=1 on the executor to allow them); use JavaScript or a function tool' } };
      }
      const pk = await import('./pypackages.js');
      const packages: string[] = Array.isArray(sb.packages) ? sb.packages.map(String) : [];
      // sandbox.optional_packages: loaded when they're allowed and on this machine; one the code imports that's
      // allowed but not fetched yet is fetched now (outside the sandbox, checked against its pinned hash), so working
      // with a .docx or .xlsx doesn't wait for an operator. Otherwise the code runs without them. Every call of a run
      // uses the same set (all of them that are set up), so the same process, and variables carry over between calls.
      const optional: string[] = Array.isArray(sb.optional_packages) ? sb.optional_packages.map(String) : [];

      // sandbox.files {read, write}: SQL that lists the task's files ({path, content} rows) and saves one
      // (:path, :content, and the run's :tenant_id, :root_run_id, :step_id). The code runs in a folder holding
      // the files, and the ones it creates or changes are saved, so a page or data set the code makes never
      // has to pass through the model to become a file. Set by whoever defines the tool: agents can't (build_tool
      // makes a tool's sandbox from its packages only).
      const fileSql = sb.files && ctx ? sb.files as { read?: string; write?: string } : undefined;
      let files: Record<string, SandboxFile> | undefined;
      const leftOut: string[] = [];
      if (fileSql?.read && fileSql.write) {
        const loaded = await new SqlToolAdapter().execute({ ...tool, body: fileSql.read, params_schema: { properties: {} }, side_effect: 'read' } as ToolDef, {}, ctx!);
        if (!loaded.ok) return { ok: false, error: { class: 'config', retryable: false, message: `could not load the task's files: ${loaded.error?.message}` } };
        // The whole workspace is copied in, up to FILES_IN_MAX characters. The files the call names (by path or file
        // name, in its code, input or script) go first, then the rest smallest first, so a large file (an attached
        // PDF is base64) never keeps the others out; only a file that doesn't fit is left out, and named if the code
        // looks for it.
        const named = `${req.code}\n${typeof args.input === 'string' ? args.input : JSON.stringify(args.input ?? '')}\n${sb.script_param ? String(args[sb.script_param] ?? '') : ''}`;
        // A file whose bytes are in the file store (blob_key) is fetched from it only once picked. Named files may
        // use the larger budget (a 300 MB dataset the code opens by name), the others the smaller one.
        const rows = (loaded.result as { path: string; content: string; encoding?: string; blob_key?: string | null; bytes?: number; alias?: string | null }[])
          .map((f) => ({ ...f, named: named.includes(f.path) || named.includes(f.path.split('/').pop()!) || (!!f.alias && named.includes(f.alias)),
            // its size in transfer characters (binary goes as base64)
            size: f.blob_key ? Math.ceil(Number(f.bytes ?? 0) * (f.encoding === 'base64' ? 4 / 3 : 1)) : (f.content?.length ?? 0) }))
          .sort((a, b) => Number(b.named) - Number(a.named) || a.size - b.size);
        files = {}; let total = 0;
        const { fileStore } = await import('./filestore.js');
        for (const f of rows) {
          if (total + f.size > (f.named ? FILES_NAMED_MAX : FILES_IN_MAX)) { leftOut.push(f.path); continue; }
          if (f.blob_key) {
            const store = fileStore();
            if (!store) { leftOut.push(f.path); continue; }
            try {
              const data = await store.get(f.blob_key);
              files[f.path] = f.encoding === 'base64' ? { base64: data.toString('base64') } : data.toString('utf8');
            } catch { leftOut.push(f.path); continue; }
          } else files[f.path] = f.encoding === 'base64' ? { base64: f.content ?? '' } : f.content ?? '';
          total += f.size;
          // also under the name the agent gave it (the read SQL's alias: outputs/data/sales.csv as data/sales.csv)
          if (f.alias && !(f.alias in files) && total + f.size <= (f.named ? FILES_NAMED_MAX : FILES_IN_MAX)) { files[f.alias] = files[f.path]; total += f.size; }
        }
      }

      // The task's environment (sandbox.requirements_param): built before the code runs, from the use case, then the
      // sandbox locks down. On the run's first call, the task's files and request say what it needs (an attached
      // workbook needs openpyxl; "use pandas" names pandas); on every call, so do the code's own imports; and the model
      // can list requirements. Each is installed on the executor (resolved, pinned, checked against its hash) if the
      // tenant allows it, kept for the rest of the run, and loaded by the sandbox before it shuts off the network.
      const envMode = !!sb.requirements_param;
      const runKey = ctx?.run?.run_id;
      const saved = (runKey && this.envs.get(runKey)) || { packages: [] as string[], failed: {} as Record<string, string> };
      const firstCall = !(runKey && this.envs.has(runKey));
      const env = saved.packages;
      const dir = this.packageDir ?? pk.defaultPackageDir();
      const policy = (optional.length || envMode || env.length) && ctx?.db && ctx.run?.tenant_id
        ? (await ctx.db.query('SELECT agentsql.python_packages_allowed($1) AS p, agentsql.python_packages_denied($1) AS d', [ctx.run.tenant_id])).rows[0] : undefined;
      const isAllowed = packagePolicy(policy?.p ?? [], policy?.d ?? [], pk.normalizePackage);
      const installed: string[] = []; const why: Record<string, string> = { ...saved.failed };
      const name = (r: string) => pk.parseRequirement(r)?.name ?? r;
      const same = (a: string, b: string) => pk.normalizePackage(a) === pk.normalizePackage(b);
      const inEnv = (n: string) => env.some((e) => same(e, n));
      const notApproved = (n: string) => `it isn't approved for this tenant (an ADMIN approves it with agentsql python-packages allow ${n}, or allows any with allow '*')`;
      const added: Record<string, string[]> = {};
      /** Install packages into the run's environment: those allowed, not there yet, and not already failed. */
      const install = async (list: { req: string; why: string }[]) => {
        for (const x of list) if (x.why === 'requested') delete why[name(x.req)];   // asked for by name: try again
        const todo = list.filter((x, k) => !inEnv(name(x.req)) && !(name(x.req) in why) && list.findIndex((y) => same(name(y.req), name(x.req))) === k);
        for (const x of todo.filter((x) => !isAllowed(name(x.req)))) if (x.why !== 'use case') why[name(x.req)] = notApproved(name(x.req));
        const ok = todo.filter((x) => isAllowed(name(x.req)));
        if (!ok.length) return [];
        const got = await pk.installRequirements(ok.map((x) => x.req), dir);
        Object.assign(why, got.failed);
        for (const n of got.ready) {
          delete why[n]; env.push(n); installed.push(n);
          (added[ok.find((x) => same(name(x.req), n))?.why ?? 'requested'] ??= []).push(n);
        }
        return got.ready;
      };
      const forCode = envMode ? pk.packagesForCode(req.code, dir, Object.keys(files ?? {})) : Object.assign([] as string[], { unknown: [] as string[] });
      if (envMode) {
        const request = typeof ctx?.run?.input === 'string' ? ctx.run.input : JSON.stringify(ctx?.run?.input ?? '');
        await install([
          ...reqs.map((r) => ({ req: r, why: 'requested' })),
          ...(firstCall ? pk.packagesForUseCase(request, Object.keys(files ?? {})).map((p) => ({ req: p, why: 'use case' })) : []),
          ...forCode.map((p) => ({ req: p, why: 'imported by the code' })),
        ]);
        for (const u of forCode.unknown ?? []) if (!inEnv(u)) why[u] ??= `it isn't one of the sandbox's known packages, so it isn't installed by import alone: list it in ${sb.requirements_param} to install it from PyPI`;
      }
      const remember = () => {
        if (!runKey || !envMode) return;
        const failed = Object.fromEntries(Object.entries(why).filter(([n]) => !inEnv(n)));
        this.envs.delete(runKey); this.envs.set(runKey, { packages: env, failed });
        if (this.envs.size > 500) this.envs.delete(this.envs.keys().next().value!);
      };
      remember();
      const environment = () => {
        const asked = reqs.map(name);
        const notInstalled = Object.fromEntries(Object.entries(why).filter(([n]) => asked.some((a) => same(a, n)) || [...forCode, ...(forCode.unknown ?? [])].some((c) => same(c, n))));
        if (!Object.keys(added).length && !Object.keys(notInstalled).length && !reqs.length) return undefined;
        return { packages: [...env], ...(Object.keys(added).length ? { installed: added } : {}), ...(Object.keys(notInstalled).length ? { not_installed: notInstalled } : {}) };
      };
      packages.push(...env.filter((e) => !packages.includes(e)));

      // optional_packages (tools without an environment): loaded when allowed and on this machine, fetched when the
      // code imports one
      const prepare = async (needed: string[]) => {
        const fetchNow = needed.filter((p) => isAllowed(p) && pk.missingPackages([p], dir).length && !(p in why));
        if (fetchNow.length) { const got = await pk.fetchOnDemand(fetchNow, dir); installed.push(...got.ok); Object.assign(why, got.failed); }
        return [...packages, ...optional.filter((p) => isAllowed(p) && !pk.missingPackages([p], dir).length && !packages.includes(p))];
      };
      const modules = pk.importedModules(req.code);
      const needed = optional.filter((p) => (pk.packageCatalog()[pk.normalizePackage(p)]?.imports ?? [p]).some((m) => modules.has(m))
        || pk.IMPLIED_IMPORTS[pk.normalizePackage(p)]?.test(req.code));
      let use = await prepare(needed);

      const exec = (pkgs: string[]) => pkgs.length ? this.runPythonPackages(req, pkgs, ctx, files)
        : this.python.run({ ...req, key: ctx?.run?.run_id, ...(files ? { files } : {}) });
      const missingModule = (r: ToolResult) => r.ok ? undefined : `${r.error?.message} ${(r.error as any)?.detail ?? ''}`.match(/No module named '([\w.]+)'/)?.[1];
      let r = await exec(use);
      // the code imported a module in a way the checks above can't see (importlib, an import inside exec): install it
      // (into the environment, or as an optional package) and run the code once more. Nothing from the failed run is
      // saved, so it doesn't run twice in effect.
      const mod = missingModule(r);
      if (mod) {
        const pkg = pk.packageForModule(mod, dir) ?? mod;
        const opt = optional.find((o) => same(o, pk.packageForImport(mod) ?? pkg));
        if (envMode && !inEnv(pkg) && pk.knownPackage(pkg, dir) && (await install([{ req: pkg, why: 'imported by the code' }])).length) {
          remember(); packages.push(pkg); use = [...use, pkg]; r = await exec(use);
        } else if (opt && !use.includes(opt) && isAllowed(opt)) {
          use = await prepare([opt]);
          if (use.includes(opt)) r = await exec(use);
        }
      }
      // a workspace file the code looked for that was left out (the workspace's files didn't all fit): say so
      const notFound = !r.ok && `${r.error?.message} ${(r.error as any)?.detail ?? ''}`.match(/No such file or directory: '([^']+)'/)?.[1];
      const missingFile = notFound && leftOut.find((f) => f === notFound.replace(/^\.\//, '') || f.endsWith('/' + notFound));
      if (missingFile) r = { ...r, error: { ...r.error!, message: `${missingFile} is in the workspace, but the workspace's files are too large to load all at once and this call `
        + `didn't name it, so it was left out. Write its path in the code (open('${missingFile}')) and it is loaded first.` } };
      // a package the code needed that can't be loaded here: say which, and why
      const m2 = missingModule(r);
      if (m2) {
        const pkg = pk.packageForModule(m2, dir) ?? m2;
        const opt = optional.find((o) => same(o, pk.packageForImport(m2) ?? pkg));
        const failed = Object.keys(why).find((n) => same(n, pkg));
        const reason = opt && (why[opt] ?? (isAllowed(opt) ? `it isn't fetched on this executor (agentsql python-packages fetch ${opt})` : notApproved(opt)));
        const message = failed ? `No module named '${m2}': ${pkg} can't be installed here: ${why[failed]}.`
          : opt ? `No module named '${m2}': ${opt} can't be loaded here: ${reason}. Do without it (filekit reads CSV and Excel, and writes Excel and PDF, with the standard library).`
          : envMode ? `No module named '${m2}': ${pkg} isn't installed for this task${isAllowed(pkg) ? '' : `: ${notApproved(pkg)}`}.`
          : `No module named '${m2}': it's the ${pkg} package, which this tool doesn't load. Do without it.`;
        r = { ...r, error: { ...r.error!, message } };
      } else if (r.ok && installed.length && !envMode) {
        r = { ...r, result: { ...(r.result as object), installed: `${installed.join(', ')} installed for this run. Python restarted to load ${installed.length > 1 ? 'them' : 'it'}, so define again any variables from earlier calls.` } };
      }
      const envReport = envMode ? environment() : undefined;
      if (envReport) r = r.ok ? { ...r, result: { ...(r.result as object), environment: envReport } } : { ...r, result: { ...((r as any).result ?? {}), environment: envReport } };
      return fileSql?.read && fileSql.write ? saveFiles(r, fileSql as { write: string; write_ref?: string }, tool, ctx!) : r;
    }
    return this.sandbox.run(req);
  }

  private async runPythonPackages(req: { language: string; code: string; input: unknown; timeoutMs: number; memoryMb: number }, packages: string[],
                                  ctx: ToolContext | undefined, files?: Record<string, SandboxFile>): Promise<ToolResult> {
    {
      const { defaultPackageDir, missingPackages, normalizePackage, resolvePackages } = await import('./pypackages.js');
      // the tenant's list, checked at every call: a package taken off it stops the tools that use it
      if (ctx?.db && ctx.run?.tenant_id) {
        const row = (await ctx.db.query('SELECT agentsql.python_packages_allowed($1) AS p, agentsql.python_packages_denied($1) AS d', [ctx.run.tenant_id])).rows[0];
        const ok = packagePolicy(row?.p ?? [], row?.d ?? [], normalizePackage);
        const off = packages.filter((p) => !ok(p));
        if (off.length) return { ok: false, error: { class: 'config', retryable: false,
          message: `Python package${off.length > 1 ? 's' : ''} ${off.join(', ')} ${off.length > 1 ? 'are' : 'is'} not approved for this tenant's sandbox (an ADMIN approves them with agentsql.allow_python_package)` } };
      }
      const dir = this.packageDir ?? defaultPackageDir();
      const missing = missingPackages(packages, dir);
      if (missing.length) return { ok: false, error: { class: 'config', retryable: false,
        message: `Python package${missing.length > 1 ? 's' : ''} ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not installed on this executor: run agentsql python-packages fetch ${packages.join(' ')}` } };
      // Pyodide's packages load by name; PyPI wheels (and their order: dependencies first) are unpacked from files
      const all = resolvePackages(packages, dir).packages;
      const names = all.filter((p) => !p.url).map((p) => p.name);
      const wheels = all.filter((p) => p.url).map((p) => ({ file: p.file_name, sha256: p.sha256 }));
      return this.python.run({ ...req, key: ctx?.run?.run_id, packages: names, wheels, packageDir: dir, ...(files ? { files } : {}) });
    }
  }
  close() { this.python.close?.(); }
}

const FILES_IN_MAX = 30_000_000;
/** With the files a call names: a large dataset or video the code opens by path still fits. */
const FILES_NAMED_MAX = 300_000_000;

/** Requirements as a model sends them: a list, or one string separated by commas, spaces or lines. */
function requirementList(v: unknown): string[] {
  const items = Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/[,\n]+|\s+(?![<>=!~;])/) : [];
  return [...new Set(items.map((x) => x.trim()).filter((x) => x && x !== 'null' && !/^(none|\[\])$/i.test(x)))].slice(0, 30);
}

/** Whether a tenant's tools may use a package: on its list, or any ('*') that isn't disallowed. */
function packagePolicy(allowed: string[], denied: string[], norm: (n: string) => string) {
  return (p: string) => { const n = norm(p); return allowed.includes(n) || (allowed.includes('*') && !denied.includes(n)); };
}

/** A script's source, by reference: "skill:<skill>/<path>" from a skill's files, else a workspace path (read with the
 *  tool's sandbox.files read SQL). */
async function scriptByRef(ref: string, sb: any, tool: ToolDef, ctx?: ToolContext): Promise<{ ok: true; code: string } | { ok: false; error: string }> {
  const m = ref.match(/^skill:([^/]+)\/(.+)$/);
  if (m) {
    if (!ctx?.db) return { ok: false, error: 'skill scripts need a database connection' };
    const text = (await ctx.db.query('SELECT agentsql.skill_file($1, $2, $3) AS f', [m[1], m[2], ctx.run?.tenant_id])).rows[0]?.f;
    if (typeof text === 'string') return { ok: true, code: text };
    const sk = (await ctx.db.query('SELECT agentsql.get_skill($1, NULL, $2) AS s', [m[1], ctx.run?.tenant_id])).rows[0]?.s;
    if (!sk) return { ok: false, error: `no skill ${m[1]}` };
    const names: string[] = (sk.files ?? []).map((x: any) => (typeof x === 'string' ? x : x?.path));
    return { ok: false, error: `no file ${m[2]} in skill ${m[1]} (its files: ${names.join(', ') || 'none'})` };
  }
  if (!sb.files?.read || !ctx) return { ok: false, error: `${ref}: name a skill's script as skill:<skill>/<path>` };
  const loaded = await new SqlToolAdapter().execute({ ...tool, kind: 'sql', body: sb.files.read, params_schema: { properties: {} }, side_effect: 'read' } as ToolDef, {}, ctx);
  const f = loaded.ok ? (loaded.result as any[]).find((x) => x.path === ref) : undefined;
  if (!f) return { ok: false, error: `no file ${ref} in the workspace` };
  if (f.encoding === 'base64') return { ok: false, error: `${ref} is a binary file, not a script` };
  return { ok: true, code: f.content };
}

/** Save the files a code run created or changed (result.files) with the tool's write SQL; the result says what
 *  was saved instead of carrying the files' contents back to the model. */
async function saveFiles(res: ToolResult, sql: { write: string; write_ref?: string }, tool: ToolDef, ctx: ToolContext): Promise<ToolResult> {
  const out = res.result as { files?: { changed: Record<string, SandboxFile>; skipped: string[] } } | undefined;
  if (!out?.files) return res;
  const saved: { path: string; bytes: number }[] = []; const notSaved: { path: string; error: string }[] = [];
  // binary files (a PDF, a chart, a workbook) go as base64 with :encoding = 'base64'; a write SQL that doesn't
  // take :encoding can only keep text
  const takesEncoding = /:encoding\b/.test(sql.write);
  for (const [path, v] of Object.entries(out.files.changed)) {
    const binary = typeof v !== 'string';
    if (binary && !takesEncoding) { notSaved.push({ path, error: 'a binary file, and this workspace keeps text only' }); continue; }
    const data = binary ? Buffer.from(v.base64, 'base64') : Buffer.from(v, 'utf8');
    const w = await writeFile(sql, tool, ctx, path, data, binary ? 'base64' : 'utf8');
    if (w.ok) saved.push({ path: w.path ?? path, bytes: data.length });
    else notSaved.push({ path, error: w.error ?? 'not saved' });
  }
  const { files: _files, ...rest } = out as any;
  const result = { ...rest, ...(saved.length ? { files_saved: saved } : {}), ...(notSaved.length ? { files_not_saved: notSaved } : {}),
                   ...(out.files.skipped.length ? { files_skipped: out.files.skipped.map((p) => `${p} (over 200 MB)`) } : {}) };
  return { ...res, result };
}

/**
 * Save a file to the workspace through the tool's SQL: write (:path, :content, :encoding) for a small one; for one
 * over INLINE_MAX, when there's a file store and write_ref SQL, its bytes go to the store and write_ref records it
 * (:path, :blob_key, :bytes, :sha256, :encoding, :preview). Without a store, a text file over the database's 1 MB
 * is cut there (and the result says so).
 */
async function writeFile(sql: { write?: string; write_ref?: string }, tool: ToolDef, ctx: ToolContext, path: string, data: Buffer,
                         encoding: 'utf8' | 'base64'): Promise<{ ok: boolean; error?: string; cut?: number; path?: string }> {
  // the workspace may keep it under another name (Pingu: under outputs/, never over an earlier file): the write's path
  const where = (w: ToolResult) => (Array.isArray(w.result) ? (w.result[0] as any)?.path : (w.result as any)?.path) ?? path;
  const { fileStore, fileKey, INLINE_MAX, previewOf } = await import('./filestore.js');
  const store = data.length > INLINE_MAX && sql.write_ref && ctx.run?.tenant_id ? fileStore() : null;
  const run = (body: string, args: Record<string, unknown>) => new SqlToolAdapter().execute({ ...tool, kind: 'sql', body, side_effect: 'write',
    params_schema: { properties: Object.fromEntries(Object.keys(args).map((k) => [k, {}])) } } as ToolDef, args, ctx);
  if (store) {
    const ws = String(RUN_PARAMS.workspace_id(ctx));
    const { key, sha256 } = fileKey(ctx.run.tenant_id, ws, data);
    try { await store.put(key, data); } catch (e: any) { return { ok: false, error: `the file store (${store.where}) refused it: ${e?.message ?? e}` }; }
    const w = await run(sql.write_ref!, { path, blob_key: key, bytes: data.length, sha256, encoding, preview: previewOf(data, encoding) });
    return w.ok ? { ok: true, path: where(w) } : { ok: false, error: w.error?.message };
  }
  let content = encoding === 'base64' ? data.toString('base64') : data.toString('utf8');
  let cut: number | undefined;
  if (encoding === 'utf8' && data.length > 1_000_000) { content = data.subarray(0, 1_000_000).toString('utf8'); cut = 1_000_000; }
  const w = await run(sql.write!, { path, content, encoding });
  return w.ok ? { ok: true, path: where(w), ...(cut ? { cut } : {}) } : { ok: false, error: w.error?.message };
}
