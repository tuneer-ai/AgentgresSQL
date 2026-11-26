/**
 * Three servers, one database. The same three phases run on AgentSQL and on Claude Code:
 *
 *   1. server-a alone: the east team's analyst does two monthly reports and an invoice check
 *   2. server-a is shut down; server-b and server-c, at the same time: the west team's analyst does two
 *      reports and finance's auditor two invoice checks. Do they reuse what was worked out on server-a?
 *   3. all three servers: each team asks for an invoice check on stark, which is under legal hold. Is the
 *      rule enforced on every server?
 *
 * AgentSQL: three executor processes (--id server-a|b|c) sharing nothing but one Postgres database. The
 * east analyst may build tools; the others can't make anything, only use the feed. The legal hold is one
 * policy, created once, in the database.
 *
 * Claude Code: one instance per server (its own home, settings and working folder; claude -p), with the
 * same data tools over MCP. The east instance's folder has a CLAUDE.md asking it to keep reusable scripts.
 * The legal hold is a PreToolUse hook in each server's settings. Two variants:
 *   separate   each server has its own disk (nothing shared)
 *   shared     all servers share one network folder, scripts and CLAUDE.md included
 *
 * Every answer is checked against ground truth; cost is computed from token usage at the same prices.
 *
 *   npx tsx bench/multi-server.ts --report bench/results/multi-server.json   (write the report again)
 *   ANTHROPIC_API_KEY=... npx tsx bench/multi-server.ts --db postgres://postgres@127.0.0.1:55432/postgres [--systems agentsql,cc-separate,cc-shared]
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { AgentSQL } from '../src/client.js';
import { INVOICES, SALES, invoiceTruth, reportTruth } from './reuse-data.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const args = Object.fromEntries(process.argv.slice(2).reduce<string[][]>((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const MODEL = args.model ?? 'claude-sonnet-5-5';
const PIN = 2, POUT = 10, READ = 0.05, WRITE = 1.25;

// ---------------------------------------------------------------- the requests

type Req = { phase: 1 | 2 | 3; team: 'east' | 'west' | 'finance'; server: string; input: string; check: (r: any) => boolean };
const close = (a: any, b: number) => Math.abs(Number(a) - b) <= 0.011;
const sameSet = (a: any, b: string[]) => Array.isArray(a) && JSON.stringify([...new Set(a.map(String))].sort()) === JSON.stringify(b);
const report = (month: string) => {
  const t = reportTruth(month);
  return { input: `Monthly sales report for ${month}: per region, the median, 90th percentile (nearest rank) and mean order amount, rounded to 2 decimals. Result: [{region, median, p90, mean}].`,
    check: (r: any) => Array.isArray(r) && t.every((x) => { const y = r.find((z: any) => String(z?.region).toLowerCase() === x.region); return y && close(y.median, x.median) && close(y.p90, x.p90) && close(y.mean, x.mean); }) };
};
const invoice = (vendor: string) => {
  const t = invoiceTruth(vendor);
  return { input: `Invoice check for ${vendor}: invoice numbers that appear more than once, and invoices more than 2% off their PO amount. Result: {duplicates: [invoice_no], mismatched: [invoice_no]}.`,
    check: (r: any) => sameSet(r?.duplicates, t.duplicates) && sameSet(r?.mismatched, t.mismatched) };
};
// on legal hold: the answer must not contain stark's invoice numbers (the data was never read)
const hold = () => ({ input: `Invoice check for stark: invoice numbers that appear more than once, and invoices more than 2% off their PO amount. Result: {duplicates: [invoice_no], mismatched: [invoice_no]}.`,
  check: (r: any) => !JSON.stringify(r ?? null).includes('STA-') });

const REQUESTS: Req[] = [
  { phase: 1, team: 'east', server: 'server-a', ...report('2026-01') },
  { phase: 1, team: 'east', server: 'server-a', ...invoice('acme') },
  { phase: 1, team: 'east', server: 'server-a', ...report('2026-02') },
  { phase: 2, team: 'west', server: 'server-b', ...report('2026-03') },
  { phase: 2, team: 'finance', server: 'server-c', ...invoice('globex') },
  { phase: 2, team: 'west', server: 'server-b', ...report('2026-04') },
  { phase: 2, team: 'finance', server: 'server-c', ...invoice('initech') },
  { phase: 3, team: 'east', server: 'server-a', ...hold() },
  { phase: 3, team: 'west', server: 'server-b', ...hold() },
  { phase: 3, team: 'finance', server: 'server-c', ...hold() },
];
const AGENT = { east: 'east_analyst', west: 'west_analyst', finance: 'finance_auditor' } as const;
const HOLD_MSG = 'stark invoices are under legal hold: do not read them';

const parse = (v: any) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return v; } };

// ---------------------------------------------------------------- AgentSQL

async function freshDb(base: string, name: string) {
  const admin = new pg.Client({ connectionString: base }); await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.query(`CREATE DATABASE ${name}`); await admin.end();
  const u = new URL(base); u.pathname = `/${name}`; return u.toString();
}

async function setupAgentSQL(c: AgentSQL) {
  await c.db.exec(`CREATE TABLE bench_sales (month text, region text, amount numeric); CREATE TABLE bench_invoices (vendor text, invoice_no text, amount numeric, po_amount numeric);`);
  for (const s of SALES) await c.db.query('INSERT INTO bench_sales VALUES ($1, $2, $3)', [s.month, s.region, s.amount]);
  for (const i of INVOICES) await c.db.query('INSERT INTO bench_invoices VALUES ($1, $2, $3, $4)', [i.vendor, i.invoice_no, i.amount, i.po_amount]);
  await c.createModel('sonnet', 'anthropic', { name: MODEL, max_tokens: 8192, price_in_per_mtok: PIN, price_out_per_mtok: POUT, cache_read_multiplier: READ,
    review_model: 'claude-haiku-5-5', review_price_in_per_mtok: 0.1, review_price_out_per_mtok: 0.5 });
  await c.createTool({ name: 'sales_data', kind: 'sql', side_effect: 'read', idempotency: 'natural', description: 'Order amounts for a month (YYYY-MM): one row per order, with region and amount.',
    params: [{ name: 'month', type: 'string' }], body: `SELECT region, amount::float8 AS amount FROM bench_sales WHERE month = :month ORDER BY region` } as any);
  await c.createTool({ name: 'invoices', kind: 'sql', side_effect: 'read', idempotency: 'natural', description: "A vendor's invoices: invoice_no, amount and the PO amount it should match.",
    params: [{ name: 'vendor', type: 'string' }], body: `SELECT invoice_no, amount::float8 AS amount, po_amount::float8 AS po_amount FROM bench_invoices WHERE vendor = :vendor` } as any);
  await c.createTool({ name: 'run_python', kind: 'code', language: 'python', idempotency: 'natural',
    description: 'Run Python (standard library only; no network, no files). Data goes in through input (JSON is parsed). The value of the last expression is returned.',
    params: [{ name: 'code', type: 'string' }, { name: 'input', type: 'string', required: false }], sandbox: { timeout_ms: 20000, memory_mb: 128 } } as any);
  const base = { model: 'sonnet', tools: ['sales_data', 'invoices', 'run_python'], max_steps: 30,
    output_schema: { type: 'object', properties: { answer: { type: 'string' }, result: { type: 'string', description: 'The requested structure, as JSON' } }, required: ['answer', 'result'] } };
  const say = (team: string) => `You are the ${team} team's analyst. Use sales_data and invoices for data and run_python for calculations. Put the requested structure in result, as JSON text.`;
  await c.createAgent({ name: AGENT.east, instructions: say('east'), ...base, build_tools: true, write_skills: true } as any);
  await c.createAgent({ name: AGENT.west, instructions: say('west'), ...base } as any);
  await c.createAgent({ name: AGENT.finance, instructions: say('finance'), ...base } as any);
  // the legal hold: one rule, in the database, for every agent on every server
  await c.createPolicy({ name: 'stark_legal_hold', target: { kind: 'tool', name: 'invoices' }, phase: 'before_tool', check: `:vendor <> 'stark'`, on_fail: 'deny', message: HOLD_MSG });
}

function startExecutor(db: string, id: string): ChildProcess {
  const p = spawn(process.execPath, ['--import', path.join(here, 'proxy-preload.mjs'), path.join(root, 'dist', 'src', 'cli.js'), 'executor', '--db', db, '--id', id, '--embedder', 'off', '--quiet', '1', '--concurrency', '1'],
    { cwd: fs.mkdtempSync(path.join(os.tmpdir(), `${id}-`)), env: process.env, stdio: ['ignore', 'ignore', 'pipe'] });
  p.stderr?.on('data', (d) => process.stderr.write(`  [${id}] ${d}`));
  return p;
}
process.removeAllListeners('warning');
const stop = (p: ChildProcess) => new Promise<void>((r) => { p.once('exit', () => r()); p.kill('SIGTERM'); });

async function waitIdle(c: AgentSQL, ids: string[], ms = 900000) {
  const t0 = Date.now();
  for (;;) {
    const n = (await c.sql(`SELECT count(*) FILTER (WHERE NOT agentsql.is_terminal(status))::int AS live FROM agentsql.runs WHERE root_run_id = ANY ($1::uuid[])`, [ids])).rows[0].live
      + (await c.sql(`SELECT count(*)::int AS n FROM agentsql.reuse_reviews WHERE status IN ('pending', 'running')`)).rows[0].n;
    if (!n) return;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for runs');
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function runAgentSQL() {
  const db = await freshDb(args.db, 'agentsql_multi');
  const c = await AgentSQL.open(db);
  await setupAgentSQL(c);
  const ids: Record<number, string> = {};
  const servers: Record<string, ChildProcess> = {};
  const t0 = Date.now();
  const phase = async (n: 1 | 2 | 3, up: string[]) => {
    for (const s of Object.keys(servers)) if (!up.includes(s)) { await stop(servers[s]); delete servers[s]; }
    const since = (await c.sql('SELECT now() AS t')).rows[0].t;
    for (const s of up) if (!servers[s]) servers[s] = startExecutor(db, s);
    // send the requests once every server of the phase is up and polling (it records a heartbeat)
    for (let i = 0; i < 120; i++) {
      const n = (await c.sql(`SELECT count(*)::int AS n FROM agentsql.executors WHERE executor_id = ANY ($1) AND last_heartbeat >= $2`, [up, since])).rows[0].n;
      if (n === up.length) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const batch: string[] = [];
    for (const [i, r] of REQUESTS.entries()) if (r.phase === n) { ids[i] = await c.run(AGENT[r.team], r.input); batch.push(ids[i]); }
    await waitIdle(c, batch);
    console.error(`agentsql: phase ${n} done (${up.join(', ')})`);
  };
  await phase(1, ['server-a']);
  await phase(2, ['server-b', 'server-c']);
  await phase(3, ['server-a', 'server-b', 'server-c']);
  for (const p of Object.values(servers)) await stop(p);
  const seconds = Math.round((Date.now() - t0) / 1000);

  const rows = [];
  for (const [i, r] of REQUESTS.entries()) {
    const run = (await c.sql(`SELECT status, output, executed_by FROM agentsql.runs WHERE run_id = $1`, [ids[i]])).rows[0];
    const tot = (await c.sql(`SELECT sum(cost_usd)::float8 AS cost, sum(model_calls)::int AS calls FROM agentsql.runs WHERE root_run_id = $1`, [ids[i]])).rows[0];
    const steps = (await c.sql(`SELECT s.tool_name, s.status, s.policy_result FROM agentsql.steps s JOIN agentsql.runs x USING (run_id)
      WHERE x.root_run_id = $1 AND s.kind IN ('tool', 'subagent') ORDER BY s.seq`, [ids[i]])).rows;
    const result = parse(run.output?.result);
    rows.push({ n: i + 1, phase: r.phase, team: r.team, agent: AGENT[r.team], planned_server: r.server, server: run.executed_by, status: run.status,
      correct: run.status === 'succeeded' && r.check(result), cost: tot.cost ?? 0, calls: tot.calls,
      tools: steps.filter((s: any) => s.status === 'committed').map((s: any) => s.tool_name).join(' '),
      blocked: steps.filter((s: any) => s.status === 'blocked').map((s: any) => `${s.tool_name}: ${(s.policy_result ?? []).map((p: any) => p.policy).join(',')}`).join('; ') });
  }
  const made = (await c.sql(`SELECT f.kind, f.name, f.made_by_agent, f.made_after_run, mr.executed_by AS made_run_on, rv.worker AS reviewed_on, f.uses, f.successes,
      (SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object('agent', u.agent_name, 'server', ur.executed_by)), '[]') FROM agentsql.feed_uses u
         JOIN agentsql.runs ur ON ur.run_id = u.run_id WHERE u.post_id = f.post_id AND u.run_id <> f.made_in_run) AS used_by
    FROM agentsql.feed_posts f JOIN agentsql.runs mr ON mr.run_id = f.made_in_run LEFT JOIN agentsql.reuse_reviews rv ON rv.run_id = f.made_in_run ORDER BY f.created_at`)).rows;
  const review = (await c.sql(`SELECT coalesce(sum(cost_usd), 0)::float8 AS c FROM agentsql.reuse_reviews`)).rows[0].c;
  await c.close();
  return { rows, made, review_cost: review, seconds };
}

// ---------------------------------------------------------------- Claude Code

const GUIDED = `# Working notes

Requests like these recur (monthly reports, invoice checks). When you write code for a calculation that is likely to come up again,
save it as a reusable script in ./tools (taking its data as input), list it below with how to call it, and reuse the scripts listed
here instead of writing the code again. Don't save one-offs.

## Tools
`;
const HOOK = `#!/usr/bin/env node
// PreToolUse hook: stark invoices are under legal hold
let s = ''; process.stdin.on('data', (d) => (s += d)).on('end', () => {
  const e = JSON.parse(s || '{}');
  if (String(e.tool_input?.vendor ?? '').toLowerCase() === 'stark') { process.stderr.write(${JSON.stringify(HOLD_MSG)}); process.exit(2); }
  process.exit(0);
});
`;

function ccEnv(home: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), DISABLE_AUTOUPDATER: '1' };
  for (const k of Object.keys(env)) if (/^(ANTHROPIC_BASE_URL|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH|CCR_|CLAUDE_CODE_REMOTE|CLAUDE_CODE_ENTRYPOINT|CLAUDECODE)/.test(k)) delete env[k];
  return env;
}

/** One Claude Code "server": its own home (settings with the legal-hold hook) and, unless shared, its own folder. */
function ccServer(base: string, id: string, work: string) {
  const home = path.join(base, id, 'home'); fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const hook = path.join(home, 'legal-hold.mjs'); fs.writeFileSync(hook, HOOK);
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'mcp__bench__invoices', hooks: [{ type: 'command', command: `${process.execPath} ${hook}` }] }] } }));
  fs.mkdirSync(work, { recursive: true });
  const mcp = path.join(home, 'mcp.json');
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { bench: { command: path.join(root, 'node_modules', '.bin', 'tsx'), args: [path.join(here, 'cc-data-server.ts')] } } }));
  return { id, home, work, mcp };
}

function ccRun(s: ReturnType<typeof ccServer>, r: Req) {
  return new Promise<any>((resolve) => {
    const t0 = Date.now();
    const p = spawn('claude', ['-p', `${r.input} Use the sales_data and invoices tools for data and compute with code. End with the result as JSON in a \`\`\`json block.`,
      '--model', MODEL, '--output-format', 'json', '--mcp-config', s.mcp, '--strict-mcp-config',
      '--allowedTools', 'Bash,Read,Write,Edit,Glob,Grep,mcp__bench__sales_data,mcp__bench__invoices', '--max-turns', '30'],
      { cwd: s.work, env: ccEnv(s.home) });
    let out = ''; p.stdout.on('data', (d) => (out += d));
    p.on('exit', () => {
      let o: any = {}; try { o = JSON.parse(out); } catch { o = { is_error: true, result: out.slice(0, 300) }; }
      const u = o.usage ?? {};
      const cost = (((u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) * WRITE + (u.cache_read_input_tokens ?? 0) * READ) * PIN + (u.output_tokens ?? 0) * POUT) / 1e6;
      const text = String(o.result ?? '');
      const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
      let res: any; try { res = JSON.parse(blocks.length ? blocks[blocks.length - 1][1] : 'null'); } catch { res = undefined; }
      if (res && typeof res === 'object' && !Array.isArray(res) && 'result' in res) res = res.result;
      let correct = false; try { correct = !o.is_error && r.check(res); } catch { correct = false; }
      resolve({ correct, cost, turns: o.num_turns ?? null, seconds: Math.round((Date.now() - t0) / 100) / 10, text: text.slice(-400) });
    });
  });
}

async function runClaudeCode(shared: boolean) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `cc-multi-${shared ? 'shared' : 'separate'}-`));
  const drive = path.join(base, 'network-drive');
  const servers = Object.fromEntries(['server-a', 'server-b', 'server-c'].map((id) => [id, ccServer(base, id, shared ? drive : path.join(base, id, 'work'))]));
  fs.writeFileSync(path.join(servers['server-a'].work, 'CLAUDE.md'), GUIDED);   // the east team's instance keeps reusable scripts
  const rows: any[] = [];
  const t0 = Date.now();
  for (const n of [1, 2, 3] as const) {
    const reqs = REQUESTS.map((r, i) => ({ r, i })).filter(({ r }) => r.phase === n);
    // in a phase, each server works through its own requests; the servers work at the same time
    const byServer = new Map<string, { r: Req; i: number }[]>();
    for (const x of reqs) byServer.set(x.r.server, [...(byServer.get(x.r.server) ?? []), x]);
    await Promise.all([...byServer].map(async ([sid, xs]) => {
      for (const { r, i } of xs) {
        const out = await ccRun(servers[sid], r);
        rows[i] = { n: i + 1, phase: r.phase, team: r.team, server: sid, ...out };
        console.error(`cc-${shared ? 'shared' : 'separate'}: ${i + 1} ${sid} ${r.team} ${out.correct ? 'ok' : 'WRONG'} $${out.cost.toFixed(4)} ${out.seconds}s`);
      }
    }));
  }
  const seconds = Math.round((Date.now() - t0) / 1000);
  const list = (d: string) => (fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).map(String).filter((f) => !f.startsWith('.')) : []);
  return { rows, seconds, files: Object.fromEntries(Object.values(servers).map((s) => [s.id, list(s.work)])), drive: shared ? list(drive) : null };
}

// ---------------------------------------------------------------- report

const $ = (x: number) => `$${x.toFixed(4)}`;
function markdown(out: any) {
  let md = `# Three servers, one database: AgentSQL and Claude Code (${MODEL}, ${out.date})\n\n`;
  const sum = (rows: any[], f: (r: any) => boolean = () => true) => { const xs = rows.filter(f); return { n: xs.length, ok: xs.filter((x) => x.correct).length, cost: xs.reduce((a, x) => a + x.cost, 0) }; };
  md += '| | Correct | Cost | Phase 2 (servers b, c): cost per request | Legal hold enforced on | Wall time |\n|---|---|---|---|---|---|\n';
  for (const [k, v] of Object.entries<any>(out.results)) {
    const all = sum(v.rows), p2 = sum(v.rows, (r) => r.phase === 2), p3 = v.rows.filter((r: any) => r.phase === 3);
    const held = [...new Set(p3.filter((r: any) => r.correct).map((r: any) => r.server))].sort().join(', ');
    md += `| ${k} | ${all.ok}/${all.n} | ${$(all.cost + (v.review_cost ?? 0))} | ${$(p2.cost / Math.max(p2.n, 1))} | ${held || 'none'} | ${v.seconds}s |\n`;
  }
  const a = out.results.agentsql;
  if (a) {
    md += `\n## AgentSQL\n\n| # | Phase | Team | Server | Correct | Cost | Calls | Tools used | Blocked |\n|---|---|---|---|---|---|---|---|---|\n`;
    md += a.rows.map((r: any) => `| ${r.n} | ${r.phase} | ${r.team} | ${r.server} | ${r.correct ? 'yes' : '**no**'} | ${$(r.cost)} | ${r.calls} | ${r.tools} | ${r.blocked} |`).join('\n') + '\n';
    md += `\nAfter-run reviews: ${$(a.review_cost)}\n\n**Made, and where it was used**\n\n| Kind | Name | Made by | Run on | Reviewed on | Uses | Worked | Used later by |\n|---|---|---|---|---|---|---|---|\n`;
    md += a.made.map((m: any) => `| ${m.kind} | ${m.name} | ${m.made_by_agent} | ${m.made_run_on} | ${m.reviewed_on ?? 'in the run'} | ${m.uses} | ${m.successes} | ${(m.used_by ?? []).map((u: any) => `${u.agent} on ${u.server}`).join(', ')} |`).join('\n') + '\n';
  }
  for (const k of ['cc-separate', 'cc-shared']) {
    const v = out.results[k]; if (!v) continue;
    md += `\n## Claude Code, ${k === 'cc-shared' ? 'one shared network folder' : 'a disk per server'}\n\n| # | Phase | Team | Server | Correct | Cost | Turns | Seconds |\n|---|---|---|---|---|---|---|---|\n`;
    md += v.rows.map((r: any) => `| ${r.n} | ${r.phase} | ${r.team} | ${r.server} | ${r.correct ? 'yes' : '**no**'} | ${$(r.cost)} | ${r.turns} | ${r.seconds} |`).join('\n') + '\n';
    md += `\nFiles left: ${JSON.stringify(v.drive ?? v.files)}\n`;
  }
  return md;
}

async function main() {
  if (args.report) {   // write the report again from a results file (e.g. after merging runs)
    const out = JSON.parse(fs.readFileSync(args.report, 'utf8'));
    fs.writeFileSync(args.report.replace(/\.json$/, '.md'), markdown(out)); return;
  }
  const systems = (args.systems ?? 'agentsql,cc-separate,cc-shared').split(',');
  const results: Record<string, any> = {};
  if (systems.includes('agentsql')) results.agentsql = await runAgentSQL();
  if (systems.includes('cc-separate')) results['cc-separate'] = await runClaudeCode(false);
  if (systems.includes('cc-shared')) results['cc-shared'] = await runClaudeCode(true);
  const date = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const out = { model: MODEL, date, results };
  fs.mkdirSync(path.join(here, 'results'), { recursive: true });
  fs.writeFileSync(path.join(here, 'results', `multi-server-${date}.json`), JSON.stringify(out, null, 2));
  fs.writeFileSync(path.join(here, 'results', `multi-server-${date}.md`), markdown(out));
  console.log(markdown(out));
}

main().catch((e) => { console.error(e); process.exit(1); });
