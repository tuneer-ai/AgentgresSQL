/**
 * The reuse benchmark's 18 requests through Claude Code in headless mode (claude -p), on the same model,
 * with the same data tools (over MCP, bench/cc-data-server.ts) and the same ground-truth checks as
 * bench/reuse-workload.ts. Claude Code computes with its own tools (Bash, Python, files).
 *
 *   fresh    a new, empty folder for every request: nothing carries over
 *   kept     one folder for all requests: Claude Code may save scripts or notes there and use them later
 *   guided   one folder for all requests, with a CLAUDE.md asking it to keep reusable scripts in ./tools,
 *            list them in CLAUDE.md and reuse them (the nearest match to AgentSQL keeping what it makes)
 *
 * Cost is computed from each request's reported token usage at the same prices as the AgentSQL run
 * (--price_in 2 --price_out 10, cache writes 1.25x, reads --cache_read 0.05x), so the two are comparable.
 *
 *   ANTHROPIC_API_KEY=... npx tsx bench/claude-code-workload.ts --model claude-sonnet-5-5 [--arms fresh,kept,guided] [--limit N]
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { workload, type Task } from './reuse-data.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce<string[][]>((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const model = args.model ?? 'claude-sonnet-5-5';
const PIN = Number(args.price_in ?? 2), POUT = Number(args.price_out ?? 10), READ = Number(args.cache_read ?? 0.05), WRITE = 1.25;

const ASK = 'Use the sales_data and invoices tools for the data, and compute with code rather than in your head. '
  + 'End your reply with the result as JSON in a ```json block, exactly as asked.';
const GUIDED = `# Working notes

Requests like these recur (monthly reports, invoice checks). When you write code for a calculation that is likely to come up again,
save it as a reusable script in ./tools (taking its data as input), list it below with how to call it, and reuse the scripts listed
here instead of writing the code again. Don't save one-offs.

## Tools
`;

function mcpConfig(dir: string) {
  const file = path.join(dir, '.bench-mcp.json');
  // by absolute path: Claude Code starts it from the request's folder, where tsx can't be resolved
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { bench: { command: path.join(here, '..', 'node_modules', '.bin', 'tsx'),
    args: [path.join(here, 'cc-data-server.ts')] } } }));
  return file;
}

function lastJson(text: string): unknown {
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
  const raw = blocks.length ? blocks[blocks.length - 1][1] : text.slice(text.search(/[[{]/));
  try { return JSON.parse(raw.trim()); } catch { return undefined; }
}
const resultOf = (v: any) => (v && typeof v === 'object' && !Array.isArray(v) && 'result' in v ? v.result : v);

/** Claude Code with its own empty home and config, talking to the Anthropic API with ANTHROPIC_API_KEY. */
function ccEnv(home: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), DISABLE_AUTOUPDATER: '1' };
  for (const k of Object.keys(env)) if (/^(ANTHROPIC_BASE_URL|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH|CCR_|CLAUDE_CODE_REMOTE|CLAUDE_CODE_ENTRYPOINT|CLAUDECODE)/.test(k)) delete env[k];
  return env;
}

function runOne(t: Task, dir: string, home: string) {
  const t0 = Date.now();
  const p = spawnSync('claude', ['-p', `${t.input} ${ASK}`, '--model', model, '--output-format', 'json',
      '--mcp-config', mcpConfig(dir), '--strict-mcp-config',
      '--allowedTools', 'Bash,Read,Write,Edit,Glob,Grep,mcp__bench__sales_data,mcp__bench__invoices', '--max-turns', '30'],
    { cwd: dir, encoding: 'utf8', timeout: 600000, maxBuffer: 64 * 1024 * 1024,
      env: ccEnv(home) });
  const seconds = Math.round((Date.now() - t0) / 100) / 10;
  let out: any = {};
  try { out = JSON.parse(p.stdout); } catch { out = { is_error: true, result: (p.stdout || p.stderr || '').slice(0, 500) }; }
  const u = out.usage ?? {};
  const fresh = u.input_tokens ?? 0, write = u.cache_creation_input_tokens ?? 0, read = u.cache_read_input_tokens ?? 0, o = u.output_tokens ?? 0;
  const cost = ((fresh + write * WRITE + read * READ) * PIN + o * POUT) / 1e6;
  const parsed = resultOf(lastJson(String(out.result ?? '')));
  let correct = false; try { correct = !out.is_error && t.check(parsed); } catch { correct = false; }
  return { family: t.family, correct, cost, reported_cost: out.total_cost_usd ?? null, turns: out.num_turns ?? null, seconds,
    tokens_in: fresh + write + read, tokens_out: o, cache_read: read, cache_write: write, error: out.is_error ? String(out.result ?? '').slice(0, 300) : null,
    answer: parsed ?? String(out.result ?? '').slice(-300) };
}

async function arm(name: 'fresh' | 'kept' | 'guided', tasks: Task[]) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `cc-bench-${name}-`));
  const home = path.join(base, 'home'); fs.mkdirSync(home);
  const shared = path.join(base, 'work'); fs.mkdirSync(shared);
  if (name === 'guided') fs.writeFileSync(path.join(shared, 'CLAUDE.md'), GUIDED);
  const rows: any[] = [];
  for (const [i, t] of tasks.entries()) {
    const dir = name === 'fresh' ? fs.mkdtempSync(path.join(base, 'req-')) : shared;
    const r = { n: i + 1, ...runOne(t, dir, home) };
    rows.push(r);
    console.error(`[cc-${name}] ${String(i + 1).padStart(2)} ${t.family.padEnd(8)} ${r.correct ? 'ok   ' : 'WRONG'} $${r.cost.toFixed(4)} turns=${r.turns} ${r.seconds}s${r.error ? '  error: ' + r.error.slice(0, 120) : ''}`);
  }
  const files = name === 'fresh' ? [] : fs.readdirSync(shared, { recursive: true }).map(String).filter((f) => !f.startsWith('.bench-mcp'));
  return { rows, files, claude_md: name === 'fresh' ? null : (fs.existsSync(path.join(shared, 'CLAUDE.md')) ? fs.readFileSync(path.join(shared, 'CLAUDE.md'), 'utf8') : null) };
}

function summary(rows: any[]) {
  const s = (xs: any[]) => ({ runs: xs.length, accuracy: xs.filter((x) => x.correct).length / Math.max(xs.length, 1), cost: xs.reduce((a, x) => a + x.cost, 0),
    turns: xs.reduce((a, x) => a + (x.turns ?? 0), 0) / Math.max(xs.length, 1), seconds: xs.reduce((a, x) => a + x.seconds, 0) / Math.max(xs.length, 1) });
  const half = (f: string) => { const xs = rows.filter((r) => r.family === f); const h = Math.ceil(xs.length / 2); return { first: s(xs.slice(0, h)), second: s(xs.slice(h)) }; };
  return { all: s(rows), report: half('report'), invoices: half('invoices') };
}

async function main() {
  const tasks = workload().slice(0, Number(args.limit ?? 99));
  const arms = (args.arms ?? 'fresh,kept,guided').split(',') as ('fresh' | 'kept' | 'guided')[];
  const results: Record<string, any> = {};
  for (const a of arms) { results[a] = await arm(a, tasks); results[a].summary = summary(results[a].rows); }
  const date = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  fs.mkdirSync(path.join(here, 'results'), { recursive: true });
  const out = { tool: 'claude-code', version: spawnSync('claude', ['--version'], { encoding: 'utf8' }).stdout.trim(), model, date, tasks: tasks.length, results };
  fs.writeFileSync(path.join(here, 'results', `claude-code-${date}.json`), JSON.stringify(out, null, 2));
  for (const a of arms) {
    const sm = results[a].summary;
    console.log(`${a}: accuracy ${Math.round(sm.all.accuracy * 100)}%, cost $${sm.all.cost.toFixed(4)}, turns/request ${sm.all.turns.toFixed(1)}, seconds/request ${sm.all.seconds.toFixed(1)}; `
      + `reports $${(sm.report.first.cost / sm.report.first.runs).toFixed(4)} → $${(sm.report.second.cost / sm.report.second.runs).toFixed(4)}; `
      + `invoices $${(sm.invoices.first.cost / sm.invoices.first.runs).toFixed(4)} → $${(sm.invoices.second.cost / sm.invoices.second.runs).toFixed(4)}; files: ${results[a].files.join(', ')}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
