/**
 * Fixes from live external-tool testing: secrets in HTTP headers, rate limits, result size and field
 * selection, strict tool options, and a minimal environment for MCP servers and local commands.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { HttpToolAdapter, blockedBy, childEnv, htmlToText, limitItems, limitResult, rateLimit, selectFields } from '../src/tools.js';
import { fileURLToPath } from 'node:url';
import { openTestDb } from './helpers.js';

const envServer = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'env-mcp-server.ts');

let client: AgentSQL;
let server: http.Server;
let base: string;
const hits: { url: string; headers: http.IncomingHttpHeaders; at: number }[] = [];
let limitedOnce = new Set<string>();

beforeAll(async () => {
  client = await openTestDb();
  await client.createModel('scripted', 'scripted');
  server = http.createServer((req, res) => {
    hits.push({ url: req.url!, headers: req.headers, at: Date.now() });
    const send = (code: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body));
    };
    const u = new URL(req.url!, 'http://x');
    if (u.pathname === '/echo') return send(200, { auth: req.headers.authorization ?? null, q: req.headers['x-q'] ?? null });
    if (u.pathname === '/releases') {
      return send(200, Array.from({ length: 30 }, (_, i) => ({ tag_name: `v1.${i}.0`, author: { login: `dev${i}`, id: i }, body: 'x'.repeat(4000) })));
    }
    if (u.pathname === '/gh-limited') {   // GitHub style: 403 with x-ratelimit headers, lifts after the first call
      const k = u.searchParams.get('k')!;
      if (!limitedOnce.has(k)) {
        limitedOnce.add(k);
        return send(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000)) });
      }
      return send(200, { ok: true });
    }
    if (u.pathname === '/limited-long') return send(429, { message: 'slow down' }, { 'retry-after': '3600' });
    if (u.pathname === '/forbidden') return send(403, { message: 'Resource not accessible' });
    send(404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
}, 60000);
afterAll(async () => { server.close(); await client.close(); });

async function runCalls(name: string, tools: string[], calls: { name: string; args: any }[], exOpts: any = {}) {
  await client.createAgent({ name, model: 'scripted', tools, instructions: 'x' });
  const ex = new Executor({ db: client.db, model: new ScriptedModel({
    [name]: (c) => c.steps.some((s) => s.kind === 'tool') ? { final: { answer: 'done' } } : { toolCalls: calls },
  }), ...exOpts });
  const id = await client.run(name, 'go');
  await ex.runUntilIdle(60000);
  await ex.stop();
  return (await client.getRun(id)).steps.filter((s: any) => s.kind === 'tool');
}

describe('1. secrets in HTTP tool headers', () => {
  it('fills {{env:VAR}} in headers, never from arguments, and fails clearly when unset', async () => {
    process.env.HARDEN_TOKEN = 'tok-123';
    await client.createTool({ name: 'echo_auth', kind: 'http', description: 'x', params: [{ name: 'q', type: 'string' }],
      target: { url: `${base}/echo`, headers: { authorization: 'Bearer {{env:HARDEN_TOKEN}}', 'x-q': '{{q}}' } } });
    await client.createTool({ name: 'echo_missing', kind: 'http', description: 'x', params: [],
      target: { url: `${base}/echo`, headers: { authorization: 'Bearer {{env:HARDEN_NOT_SET}}' } } });
    const before = hits.length;
    const steps = await runCalls('secret_agent', ['echo_auth', 'echo_missing'], [
      { name: 'echo_auth', args: { q: 'token: {{env:HARDEN_TOKEN}}' } },   // a model trying to read the secret through an argument
      { name: 'echo_missing', args: {} },
    ]);
    expect(steps[0].result.auth).toBe('Bearer tok-123');
    expect(steps[0].result.q).not.toContain('tok-123');
    expect(steps[1]).toMatchObject({ status: 'failed', error: { class: 'config', message: 'secret env:HARDEN_NOT_SET is not set' } });
    expect(hits.length - before).toBe(1);   // the request without its secret was never sent
    delete process.env.HARDEN_TOKEN;
  });
});

describe('2. rate limits', () => {
  it('recognizes GitHub-style 403 limits and Retry-After, and does not retry a plain 403', () => {
    const h = (o: Record<string, string>) => new Headers(o);
    const reset = Math.ceil(Date.now() / 1000) + 90;
    expect(rateLimit(403, h({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }), '')).toMatchObject({ limited: true });
    expect(rateLimit(403, h({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }), '').retryAfterMs).toBeGreaterThan(85000);
    expect(rateLimit(429, h({ 'retry-after': '2' }), '')).toEqual({ limited: true, retryAfterMs: 2000 });
    expect(rateLimit(403, h({}), '{"message":"API rate limit exceeded"}').limited).toBe(true);
    expect(rateLimit(403, h({}), '{"message":"Resource not accessible"}').limited).toBe(false);
    expect(rateLimit(404, h({ 'retry-after': '2' }), '').limited).toBe(false);
  });

  it('waits out a short limit, reports a long one without waiting, and leaves other 403s alone', async () => {
    await client.createTool({ name: 'gh_limited', kind: 'http', description: 'x', params: [{ name: 'k', type: 'string' }], target: { url: `${base}/gh-limited?k={{k}}` } });
    await client.createTool({ name: 'long_limit', kind: 'http', description: 'x', params: [], target: { url: `${base}/limited-long` } });
    await client.createTool({ name: 'forbidden', kind: 'http', description: 'x', params: [], target: { url: `${base}/forbidden` } });
    const t0 = Date.now();
    const steps = await runCalls('limit_agent', ['gh_limited', 'long_limit', 'forbidden'], [
      { name: 'gh_limited', args: { k: 'a' } }, { name: 'long_limit', args: {} }, { name: 'forbidden', args: {} },
    ]);
    expect(steps[0]).toMatchObject({ status: 'committed', result: { ok: true } });
    expect(steps[1]).toMatchObject({ status: 'failed', error: { class: 'rate_limited', retryable: true } });
    expect(steps[1].error.message).toMatch(/resets in 3600 s/);
    expect(steps[2]).toMatchObject({ status: 'failed', error: { class: '4xx', retryable: false } });
    expect(hits.filter((x) => x.url === '/limited-long').length).toBe(1);   // not retried: an hour is past max_wait_ms
    expect(hits.filter((x) => x.url === '/forbidden').length).toBe(1);
    expect(Date.now() - t0).toBeLessThan(20000);
  }, 60000);
});

describe('3. result size and field selection', () => {
  it('keeps selected fields and cuts large results before the model sees them', async () => {
    await client.createTool({ name: 'releases_all', kind: 'http', description: 'x', params: [], target: { url: `${base}/releases` } });
    await client.createTool({ name: 'releases_tags', kind: 'http', description: 'x', params: [], target: { url: `${base}/releases` }, select: ['tag_name', 'author.login'] });
    await client.createTool({ name: 'releases_raw', kind: 'http', description: 'x', params: [], target: { url: `${base}/releases` }, max_result_bytes: 0 });
    const steps = await runCalls('size_agent', ['releases_all', 'releases_tags', 'releases_raw'], [
      { name: 'releases_all', args: {} }, { name: 'releases_tags', args: {} }, { name: 'releases_raw', args: {} },
    ]);
    const all = steps[0].result;
    expect(all).toMatchObject({ truncated: true, total_items: 30 });
    expect(all.shown_items).toBeGreaterThan(0);
    expect(all.shown_items).toBeLessThan(30);
    expect(JSON.stringify(all).length).toBeLessThanOrEqual(32768);
    expect(all.note).toMatch(/select/);
    expect(steps[1].result).toHaveLength(30);
    expect(steps[1].result[3]).toEqual({ tag_name: 'v1.3.0', 'author.login': 'dev3' });
    expect(steps[2].result).toHaveLength(30);   // 0 turns the limit off
  });

  it('limits strings and objects with a preview', () => {
    expect(limitResult('a'.repeat(5000), 1000)).toMatchObject({ truncated: true, total_bytes: 5002 });
    expect(Buffer.byteLength(JSON.stringify(limitResult({ big: 'é'.repeat(5000) }, 1000)))).toBeLessThanOrEqual(1000);
    expect(limitResult({ a: 1 }, 1000)).toEqual({ a: 1 });
    expect(selectFields({ a: { b: 1, c: 2 }, d: 3 }, ['a.b', 'missing'])).toEqual({ 'a.b': 1 });
  });

  it('selects fields inside lists with "list[].field"', () => {
    const res = { query: 'q', results: [{ title: 'A', url: 'u1', score: 1, meta: { lang: 'en', size: 3 } }, { title: 'B', url: 'u2', score: 2 }], suggestions: ['x'] };
    expect(selectFields(res, ['results[].title', 'results[].url', 'results[].meta.lang', 'query']))
      .toEqual({ query: 'q', results: [{ title: 'A', url: 'u1', 'meta.lang': 'en' }, { title: 'B', url: 'u2' }] });
    // nested lists, and a path that isn't a list is left out
    expect(selectFields({ a: [{ b: [{ c: 1, d: 2 }] }] }, ['a[].b[].c', 'x[].y'])).toEqual({ a: [{ b: [{ c: 1 }] }] });
    // on a top-level list, each item is selected
    expect(selectFields([{ r: [{ k: 1, z: 0 }] }], ['r[].k'])).toEqual([{ r: [{ k: 1 }] }]);
  });

  it('limits list items to a number or an argument', () => {
    expect(limitItems([1, 2, 3, 4], 2)).toEqual([1, 2]);
    expect(limitItems({ results: [1, 2, 3], query: 'q', more: [7, 8, 9] }, '{{count}}', { count: 1 })).toEqual({ results: [1], query: 'q', more: [7] });
    expect(limitItems([1, 2, 3], '{{count}}', {})).toEqual([1, 2, 3]);         // no argument: unchanged
    expect(limitItems([1, 2, 3], undefined)).toEqual([1, 2, 3]);
    expect(limitItems('text', 1)).toBe('text');
  });

  it('turns an HTML page into its readable text', async () => {
    const page = `<!DOCTYPE html><html><head><title>Petroleum jelly &ndash; Wiki</title><meta charset="utf-8"><style>.x{color:red}</style>
      <script>var big = "<p>not text</p>";</script></head><body><header>Site header</header><nav><ul><li>Home</li><li>About</li></ul></nav>
      <!-- an ad --><main><h1>Petroleum jelly</h1><p>A semi-solid mixture of <b>hydrocarbons</b> (C<sub>25</sub>+).</p>
      <h2>Uses</h2><ul><li>Skin care</li><li>Lubrication</li></ul><table><tr><th>Property</th><th>Value</th></tr><tr><td>Melting point</td><td>37&#8211;60 &deg;C</td></tr></table>
      <p>Line one<br>Line two&nbsp;&amp; more&hellip;</p>${'<p>Filler text for the main body. </p>'.repeat(20)}</main><aside>Related</aside><footer>© 2026 · <form><input></form></footer></body></html>`;
    const text = htmlToText(page);
    expect(text.startsWith('Petroleum jelly – Wiki\n\n# Petroleum jelly\n\nA semi-solid mixture of hydrocarbons (C25+).\n\n## Uses\n\n- Skin care\n- Lubrication')).toBe(true);
    expect(text).toContain('| Melting point | 37–60 °C');
    expect(text).toContain('Line one\nLine two & more…');
    for (const gone of ['Site header', 'Home', 'About', 'an ad', 'not text', 'color:red', 'Related', '© 2026']) expect(text).not.toContain(gone);
    expect(text.length).toBeLessThan(page.length / 1.5);
    // no <main>: the whole body
    expect(htmlToText('<html><body><p>Hello <i>there</i></p><script>x()</script></body></html>')).toBe('Hello there');
  });

  it('as_text returns an HTML response as text, and leaves JSON and plain text alone', async () => {
    const reply = (body: string, type: string) => new HttpToolAdapter((async () => new Response(body, { status: 200, headers: { 'content-type': type } })) as any);
    const tool = (as_text: boolean): any => ({ name: 'web_fetch', kind: 'http', timeout_ms: 5000, idempotency: 'natural', target: { url: '{{url}}', as_text } });
    const run = (a: HttpToolAdapter, t: any) => a.execute(t, { url: 'https://example.org/' }, { idempotencyKey: 'k' } as any);
    const html = '<html><head><title>T</title></head><body><p>Body</p></body></html>';
    expect(await run(reply(html, 'text/html'), tool(true))).toEqual({ ok: true, result: 'T\n\nBody' });
    expect(await run(reply(html, 'text/html'), tool(false))).toEqual({ ok: true, result: html });
    expect(await run(reply('{"a":1}', 'application/json'), tool(true))).toEqual({ ok: true, result: { a: 1 } });
    expect(await run(reply('a < b and c > d', 'text/plain'), tool(true))).toEqual({ ok: true, result: 'a < b and c > d' });
  });

  it('says plainly when a site blocks automated requests, and does not retry', async () => {
    const cfPage = '<!DOCTYPE html> <!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]--> <html class="no-js" lang="en-US"> <head> '
      + '<title>Attention Required! | Cloudflare</title> <meta charset="UTF-8" /></head><body><div id="cf-wrapper"><h1>Sorry, you have been blocked</h1>'
      + '<p>This website is using a security service to protect itself from online attacks.</p><span>Cloudflare Ray ID: 8a1b2c3d4e5f</span></div></body></html>';
    let calls = 0;
    const cf = new HttpToolAdapter((async () => { calls++; return new Response(cfPage, { status: 403, headers: { 'content-type': 'text/html', server: 'cloudflare', 'cf-ray': '8a1b-DEN' } }); }) as any);
    const tool: any = { name: 'web_fetch', kind: 'http', timeout_ms: 5000, idempotency: 'natural', target: { url: '{{url}}', as_text: true } };
    expect(await cf.execute(tool, { url: 'https://www.census.gov/quickfacts/CO' }, { idempotencyKey: 'k' } as any)).toEqual({ ok: false, error: { class: '4xx', retryable: false, status: 403,
      message: "403: www.census.gov blocks automated requests (Cloudflare bot protection). Its pages can't be read this way: use another source, or the site's own API if it has one." } });
    expect(calls).toBe(1);
    expect(blockedBy(503, new Headers(), '<html><head><title>Just a moment...</title></head></html>')).toBe('Cloudflare bot protection');
    expect(blockedBy(403, new Headers(), '<html><head><title>Access Denied</title></head><body>Reference #18.4f2</body></html>')).toBe('Akamai bot protection');
    expect(blockedBy(403, new Headers(), '<div class="g-recaptcha"></div>')).toBe('a captcha');
    expect(blockedBy(403, new Headers(), '{"error":"forbidden"}')).toBeUndefined();
    expect(blockedBy(404, new Headers({ server: 'cloudflare' }), 'blocked')).toBeUndefined();
    // any other HTML error page comes back as its text, not its markup
    const plain = new HttpToolAdapter((async () => new Response('<html><head><title>Not Found</title><style>x{}</style></head><body><h1>Page missing</h1></body></html>', { status: 404, headers: { 'content-type': 'text/html' } })) as any);
    expect(await plain.execute(tool, { url: 'https://example.org/x' }, { idempotencyKey: 'k' } as any)).toMatchObject({ ok: false, error: { message: '404: Not Found\n\n# Page missing' } });
  });

  it('names the reason a request failed, not just "fetch failed"', async () => {
    const tool: any = { name: 'web_search', kind: 'http', timeout_ms: 5000, idempotency: 'natural', target: { url: 'http://localhost:8080/search?q={{query}}', method: 'GET' } };
    const refuse = new HttpToolAdapter((async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8080'), { code: 'ECONNREFUSED' }) }); }) as any);
    expect(await refuse.execute(tool, { query: 'x' }, { idempotencyKey: 'k' } as any)).toEqual({ ok: false,
      error: { class: 'network', retryable: true, message: 'fetch failed: connection refused by localhost:8080 (is the service running?)' } });
  });
});

describe('4. tool options are checked', () => {
  it('rejects unknown options and misplaced settings instead of ignoring them', async () => {
    const t = (o: any) => client.createTool({ name: 'opt_tool', kind: 'code', description: 'x', params: [{ name: 'code', type: 'string' }], ...o });
    await expect(t({ langauge: 'python' } as any)).rejects.toThrow(/AS105.*unknown tool option\(s\): langauge/);
    await expect(t({ language: 'ruby' })).rejects.toThrow(/unsupported language ruby/);
    await expect(client.createTool({ name: 'opt_http', kind: 'http', description: 'x', params: [], target: { url: 'http://x' }, language: 'python' })).rejects.toThrow(/code tools only/);
    await expect(client.createTool({ name: 'opt_http', kind: 'http', description: 'x', params: [], target: { url: 'http://x' }, select: 'tag_name' as any })).rejects.toThrow(/select must be a list/);
    // the flat form, as in CREATE TOOL … WITH (language = python), lands in sandbox
    await t({ language: 'python', memory_mb: 64 });
    const row = (await client.sql(`SELECT sandbox, max_result_bytes FROM agentsql.tools WHERE name = 'opt_tool' AND is_current`)).rows[0];
    expect(row.sandbox).toEqual({ language: 'python', memory_mb: 64 });
    expect(row.max_result_bytes).toBe(32768);
  });
});

describe('5. environment of MCP servers and local commands', () => {
  it('builds a child environment from a short list plus what is configured', () => {
    process.env.HARDEN_SECRET = 's3cret';
    process.env.ANTHROPIC_API_KEY_TEST_ONLY = 'sk-should-not-leak';
    const e = childEnv({ API_TOKEN: 'env:HARDEN_SECRET', MODE: 'test', GONE: 'env:HARDEN_UNSET' });
    expect(e.env.API_TOKEN).toBe('s3cret');
    expect(e.env.MODE).toBe('test');
    expect(e.env.PATH).toBe(process.env.PATH);
    expect(e.env.ANTHROPIC_API_KEY_TEST_ONLY).toBeUndefined();
    expect(e.missing).toEqual(['env:HARDEN_UNSET']);
    expect(childEnv({}, true).env.ANTHROPIC_API_KEY_TEST_ONLY).toBe('sk-should-not-leak');
    delete process.env.ANTHROPIC_API_KEY_TEST_ONLY;
    delete process.env.HARDEN_SECRET;
  });

  it('does not pass the executor environment to a local command function', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-env-'));
    fs.writeFileSync(path.join(dir, 'h.js'),
      `let b='';process.stdin.on('data',d=>b+=d).on('end',()=>console.log(JSON.stringify({result:{leak:process.env.HARDEN_LEAK??null,given:process.env.GIVEN??null}})))`);
    process.env.HARDEN_LEAK = 'model-key';
    process.env.HARDEN_GIVEN = 'shared';
    await client.createTool({ name: 'env_probe', kind: 'function', description: 'x', params: [],
      target: { command: `${process.execPath} h.js`, cwd: dir, env: { GIVEN: 'env:HARDEN_GIVEN' } } });
    const steps = await runCalls('env_agent', ['env_probe'], [{ name: 'env_probe', args: {} }], { functions: { allowLocalCommands: true } });
    expect(steps[0].result).toEqual({ leak: null, given: 'shared' });
    delete process.env.HARDEN_LEAK; delete process.env.HARDEN_GIVEN;
  });

  it('does not pass the executor environment to a stdio MCP server', async () => {
    process.env.HARDEN_LEAK = 'model-key';
    await client.createTool({ name: 'mcp_env', kind: 'mcp', description: 'x', params: [{ name: 'name', type: 'string' }],
      target: { server: 'probe', tool: 'env_var' } });
    process.env.HARDEN_GIVEN = 'shared';
    const steps = await runCalls('mcp_env_agent', ['mcp_env'], [{ name: 'mcp_env', args: { name: 'HARDEN_LEAK' } }, { name: 'mcp_env', args: { name: 'GIVEN' } }], {
      mcpServers: { probe: { command: process.execPath, args: ['--import', 'tsx', envServer], env: { GIVEN: 'env:HARDEN_GIVEN' } } },
    });
    expect(steps[0].result).toEqual({ name: 'HARDEN_LEAK', value: null });
    expect(steps[1].result).toEqual({ name: 'GIVEN', value: 'shared' });
    delete process.env.HARDEN_GIVEN;
    delete process.env.HARDEN_LEAK;
  }, 60000);
});
