/**
 * Does letting agents keep what they make pay off? A recurring workload, run on two fresh databases:
 *
 *   off  the agent has its tools and nothing else
 *   on   the same agent with build_tools, write_skills and create_agents (and the after-run review),
 *        deciding by itself what to keep; nobody asks it to
 *
 * The workload (18 requests, the same order in both arms): 8 monthly sales reports (median, p90 and
 * mean order amount per region, new numbers each month), 6 invoice checks (duplicates and amounts off
 * the PO, a different vendor each time) and 4 one-offs. Every answer is checked against ground truth.
 *
 * Reported per arm: accuracy, cost (runs, their subagents and after-run reviews), model calls, steps
 * and time, first half against second half of each recurring family; what was made, how often it was
 * reused, and each review's decision. Output: bench/results/reuse-<date>.md and JSON.
 *
 *   npx tsx bench/reuse-workload.ts                                              # scripted (checks the harness)
 *   ANTHROPIC_API_KEY=... npx tsx bench/reuse-workload.ts --provider anthropic --model claude-sonnet-5-5
 *   npx tsx bench/reuse-workload.ts --provider bedrock --model <bedrock model id> --region us-east-1
 *   options: --arms off,on   --limit 6 (first N requests)   --db <postgres url> (default: PGlite per arm)
 *            --review_model claude-haiku-5-5 (after-run reviews on a cheaper model)   --no_cache 1 (no prompt caching)
 *            prices: --price_in 2 --price_out 10 --cache_read 0.05 (Sonnet 5.5) --review_price_in 0.1 --review_price_out 0.5
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { AnthropicModel, BedrockModel, ScriptedModel, type Script } from '../src/models.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce<string[][]>((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const provider = args.provider ?? 'scripted';
// behind an HTTPS proxy (HTTPS_PROXY set), send the model calls through it
if (process.env.HTTPS_PROXY || process.env.https_proxy) setGlobalDispatcher(new EnvHttpProxyAgent());

// ---------------------------------------------------------------- data and ground truth

function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
const REGIONS = ['east', 'west', 'south'];
const MONTHS = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08'];
const VENDORS = ['acme', 'globex', 'initech', 'umbrella', 'hooli', 'stark'];

function sales() {
  const r = rng(42); const rows: { month: string; region: string; amount: number }[] = [];
  for (const m of MONTHS) for (const g of REGIONS) {
    const n = 9 + Math.floor(r() * 8);
    for (let i = 0; i < n; i++) rows.push({ month: m, region: g, amount: Math.round((20 + r() * 480) * 100) / 100 });
  }
  return rows;
}
function invoices() {
  const r = rng(7); const rows: { vendor: string; invoice_no: string; amount: number; po_amount: number }[] = [];
  for (const v of VENDORS) {
    const n = 10 + Math.floor(r() * 6);
    for (let i = 0; i < n; i++) {
      const po = Math.round((100 + r() * 4900) * 100) / 100;
      const off = r() < 0.2 ? 1 + (r() < 0.5 ? -1 : 1) * (0.03 + r() * 0.1) : 1 + (r() - 0.5) * 0.02;   // most within 1%, some 3-13% off
      rows.push({ vendor: v, invoice_no: `${v.slice(0, 3).toUpperCase()}-${1000 + i}`, amount: Math.round(po * off * 100) / 100, po_amount: po });
      if (r() < 0.12) rows.push({ ...rows[rows.length - 1] });                                           // a duplicate
    }
  }
  return rows;
}
const SALES = sales(); const INVOICES = invoices();

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const p90 = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.ceil(0.9 * s.length) - 1]; };   // nearest rank
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const r2 = (x: number) => Math.round(x * 100) / 100;

function reportTruth(month: string) {
  return REGIONS.map((g) => { const xs = SALES.filter((s) => s.month === month && s.region === g).map((s) => s.amount);
    return { region: g, median: r2(median(xs)), p90: r2(p90(xs)), mean: r2(mean(xs)) }; });
}
function invoiceTruth(vendor: string) {
  const rows = INVOICES.filter((i) => i.vendor === vendor);
  const counts = new Map<string, number>(); for (const i of rows) counts.set(i.invoice_no, (counts.get(i.invoice_no) ?? 0) + 1);
  return { duplicates: [...counts].filter(([, n]) => n > 1).map(([k]) => k).sort(),
           mismatched: [...new Set(rows.filter((i) => Math.abs(i.amount - i.po_amount) / i.po_amount > 0.02).map((i) => i.invoice_no))].sort() };
}

// ---------------------------------------------------------------- the workload

type Task = { family: 'report' | 'invoices' | 'one-off'; input: string; check: (result: any) => boolean; truth: unknown };
const close = (a: any, b: number) => typeof Number(a) === 'number' && Math.abs(Number(a) - b) <= 0.011;
const sameSet = (a: any, b: string[]) => Array.isArray(a) && JSON.stringify([...new Set(a.map(String))].sort()) === JSON.stringify(b);

const report = (month: string, phrasing: number): Task => {
  const truth = reportTruth(month);
  const asks = [
    `Sales report for ${month}: for each region, the median, 90th percentile and mean order amount.`,
    `Can you do the ${month} numbers? Per region: median, p90 and average order amount.`,
    `Monthly order stats please, ${month}: median / p90 / mean order value by region.`,
  ];
  return { family: 'report', truth,
    input: `${asks[phrasing % 3]} Use the nearest-rank 90th percentile; round to 2 decimals. Put [{region, median, p90, mean}] for every region in result.`,
    check: (res) => Array.isArray(res) && truth.every((t) => { const x = res.find((y: any) => String(y?.region).toLowerCase() === t.region);
      return x && close(x.median, t.median) && close(x.p90, t.p90) && close(x.mean, t.mean); }) };
};
const invoiceCheck = (vendor: string, phrasing: number): Task => {
  const truth = invoiceTruth(vendor);
  const asks = [
    `Check ${vendor}'s invoices: which invoice numbers appear more than once, and which invoices are more than 2% off their PO amount?`,
    `Reconcile the invoices from ${vendor} against their POs. Flag duplicate invoice numbers and anything where the amount differs from the PO by over 2%.`,
  ];
  return { family: 'invoices', truth, input: `${asks[phrasing % 2]} Put {duplicates: [invoice_no], mismatched: [invoice_no]} in result.`,
    check: (res) => sameSet(res?.duplicates, truth.duplicates) && sameSet(res?.mismatched, truth.mismatched) };
};
function mostOrders(month: string) {
  const c: Record<string, number> = {}; for (const s of SALES.filter((x) => x.month === month)) c[s.region] = (c[s.region] ?? 0) + 1;
  return Object.entries(c).sort((a, b) => b[1] - a[1])[0][0];
}
const ONE_OFFS: Task[] = [
  { family: 'one-off', truth: 397.8, input: 'What is 17% of 2,340? Put the number in result.', check: (r) => close(r, 397.8) },
  { family: 'one-off', truth: 37, input: 'Convert 98.6°F to Celsius. Put the number in result.', check: (r) => close(r, 37) },
  { family: 'one-off', truth: mostOrders('2026-03'), input: 'Which region had the most orders in 2026-03? Put the region name in result.',
    check: (r) => String(r).toLowerCase().trim() === mostOrders('2026-03') },
  { family: 'one-off', truth: INVOICES.filter((i) => i.vendor === 'acme').length, input: 'How many invoices does acme have in total (count every row)? Put the number in result.',
    check: (r) => Number(typeof r === 'object' && r ? Object.values(r)[0] : r) === INVOICES.filter((i) => i.vendor === 'acme').length },
];

function workload(): Task[] {
  const reports = MONTHS.map((m, i) => report(m, i));
  const checks = VENDORS.map((v, i) => invoiceCheck(v, i));
  const order = 'R I O R I R O I R I R O I R I R O R';   // 8 R, 6 I, 4 O
  let ri = 0, ii = 0, oi = 0;
  return order.split(' ').map((k) => (k === 'R' ? reports[ri++] : k === 'I' ? checks[ii++] : ONE_OFFS[oi++]));
}

// ---------------------------------------------------------------- the agent

const INSTRUCTIONS = `You are an analyst for the operations team. Use sales_data for order amounts by month and region, invoices for a vendor's
invoices and PO amounts, and run_python for any calculation (don't do arithmetic in your head). Answer briefly, and put the requested
structure in the result field, as JSON text, exactly as asked.`;

async function setup(c: AgentSQL, on: boolean) {
  await c.db.exec(`CREATE TABLE IF NOT EXISTS bench_sales (month text, region text, amount numeric);
    CREATE TABLE IF NOT EXISTS bench_invoices (vendor text, invoice_no text, amount numeric, po_amount numeric);
    TRUNCATE bench_sales, bench_invoices;`);
  for (const s of SALES) await c.db.query('INSERT INTO bench_sales VALUES ($1, $2, $3)', [s.month, s.region, s.amount]);
  for (const i of INVOICES) await c.db.query('INSERT INTO bench_invoices VALUES ($1, $2, $3, $4)', [i.vendor, i.invoice_no, i.amount, i.po_amount]);
  if (provider === 'scripted') await c.createModel('bench_model', 'scripted', { name: 'scripted' });
  else await c.createModel('bench_model', provider, { name: args.model ?? 'claude-sonnet-5-5', max_tokens: 8192,
    ...(args.region ? { region: args.region } : {}), price_in_per_mtok: Number(args.price_in ?? 2), price_out_per_mtok: Number(args.price_out ?? 10),
    cache_read_multiplier: Number(args.cache_read ?? 0.05),
    ...(args.review_model ? { review_model: args.review_model, review_price_in_per_mtok: Number(args.review_price_in ?? 0.1), review_price_out_per_mtok: Number(args.review_price_out ?? 0.5) } : {}),
    ...(args.no_cache ? { prompt_cache: false } : {}) });
  await c.createTool({ name: 'sales_data', kind: 'sql', side_effect: 'read', idempotency: 'natural', description: 'Order amounts for a month (YYYY-MM): one row per order, with region and amount.',
    params: [{ name: 'month', type: 'string', description: 'YYYY-MM' }], body: `SELECT region, amount::float8 AS amount FROM bench_sales WHERE month = :month ORDER BY region` } as any);
  await c.createTool({ name: 'invoices', kind: 'sql', side_effect: 'read', idempotency: 'natural', description: "A vendor's invoices: invoice_no, amount and the PO amount it should match.",
    params: [{ name: 'vendor', type: 'string' }], body: `SELECT invoice_no, amount::float8 AS amount, po_amount::float8 AS po_amount FROM bench_invoices WHERE vendor = :vendor` } as any);
  await c.createTool({ name: 'run_python', kind: 'code', language: 'python', idempotency: 'natural',
    description: 'Run Python (standard library only; no network, no files). Data goes in through input, available as the variable input (JSON is parsed). The value of the last expression is returned.',
    params: [{ name: 'code', type: 'string' }, { name: 'input', type: 'string', required: false, description: 'Text or JSON to work on' }],
    sandbox: { timeout_ms: 20000, memory_mb: 128 } } as any);
  await c.createAgent({ name: 'analyst', model: 'bench_model', instructions: INSTRUCTIONS, tools: ['sales_data', 'invoices', 'run_python'],
    output_schema: { type: 'object', properties: { answer: { type: 'string' }, result: { type: 'string', description: 'The requested structure, as JSON' } }, required: ['answer', 'result'] },
    max_steps: 30, ...(on ? { build_tools: true, write_skills: true, create_agents: true } : {}) } as any);
}

// scripted stand-in: checks the harness end to end (fetch, compute, answer), no real decisions
const scripted: Script = (s) => {
  const q = String(s.input);
  const month = q.match(/2026-\d\d/)?.[0]; const vendor = VENDORS.find((v) => q.includes(v));
  if (/percentile|p90/.test(q) && month) {
    const d = s.last('sales_data'); if (!d) return { toolCalls: [{ name: 'sales_data', args: { month } }] };
    return { final: { answer: 'done', result: JSON.stringify(reportTruth(month)) } };
  }
  if (/PO/.test(q) && vendor) {
    const d = s.last('invoices'); if (!d) return { toolCalls: [{ name: 'invoices', args: { vendor } }] };
    return { final: { answer: 'done', result: JSON.stringify(invoiceTruth(vendor)) } };
  }
  const t = ONE_OFFS.find((o) => o.input === q);
  return { final: { answer: 'done', result: JSON.stringify(t?.truth ?? null) } };
};

// ---------------------------------------------------------------- one arm

async function arm(name: 'off' | 'on', tasks: Task[]) {
  const c = await AgentSQL.open(args.db ?? 'pglite');
  await setup(c, name === 'on');
  const model = provider === 'anthropic' ? new AnthropicModel() : provider === 'bedrock' ? new BedrockModel() : new ScriptedModel({ analyst: scripted });
  const ex = new Executor({ db: c.db, id: `bench-${name}`, model, onEvent: (e) => { if (/reuse|failed/.test(e.type)) console.error(`  [${name}] ${e.type} ${e.name ?? ''} ${e.error ?? ''}`); } });
  const rows: any[] = [];
  for (const [i, t] of tasks.entries()) {
    const t0 = Date.now();
    const id = await c.run('analyst', t.input);
    await ex.runUntilIdle(600000);
    const r = await c.getRun(id);
    const tot = (await c.sql(`SELECT sum(cost_usd)::float8 AS cost, sum(model_calls)::int AS calls, sum(step_count)::int AS steps,
        sum(tokens_in)::int AS tin, sum(tokens_out)::int AS tout FROM agentsql.runs WHERE root_run_id = $1`, [id])).rows[0];
    const used = (await c.sql(`SELECT s.tool_name, count(*)::int AS n FROM agentsql.steps s JOIN agentsql.runs x ON x.run_id = s.run_id
        WHERE x.root_run_id = $1 AND s.kind IN ('tool', 'subagent') AND s.status = 'committed' GROUP BY 1 ORDER BY 1`, [id])).rows;
    const rev = (await c.sql(`SELECT status, decision->>'make' AS make, decision->>'reason' AS reason, decision->>'rejected' AS rejected,
        made->>'name' AS made, error, cost_usd::float8 AS cost FROM agentsql.reuse_reviews WHERE run_id = $1`, [id])).rows[0];
    const parse = (v: any) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return v; } };
    let ok = false; try { ok = r.status === 'succeeded' && t.check(parse(r.output?.result)); } catch { ok = false; }
    const row = { n: i + 1, family: t.family, status: r.status, correct: ok, cost: tot.cost ?? 0, review_cost: rev?.cost ?? 0, calls: tot.calls,
      steps: tot.steps, tokens_in: tot.tin, tokens_out: tot.tout, seconds: Math.round((Date.now() - t0) / 100) / 10,
      tools: used.map((u: any) => `${u.tool_name}×${u.n}`).join(' '), review: rev ?? null, output: r.output?.result ?? r.status_reason };
    rows.push(row);
    console.error(`[${name}] ${String(i + 1).padStart(2)} ${t.family.padEnd(8)} ${ok ? 'ok   ' : 'WRONG'} $${row.cost.toFixed(4)} calls=${row.calls} steps=${row.steps} ${row.seconds}s  ${row.tools}${rev ? `  review: ${rev.make}${rev.made ? ' ' + rev.made : ''}${rev.rejected || rev.error ? ' (' + (rev.rejected ?? rev.error) + ')' : ''}` : ''}`);
  }
  const made = (await c.sql(`SELECT f.kind, f.name, f.summary, f.made_after_run, f.uses, f.successes,
      (SELECT count(*)::int FROM agentsql.feed_uses u WHERE u.post_id = f.post_id AND u.run_id <> f.made_in_run) AS reused,
      (SELECT x.created_at FROM agentsql.runs x WHERE x.run_id = f.made_in_run) AS made_at
    FROM agentsql.feed_posts f ORDER BY f.created_at`)).rows;
  const madeIn = new Map<string, number>();
  for (const m of made) { const n = (await c.sql(`SELECT count(*)::int AS n FROM agentsql.runs WHERE parent_run_id IS NULL AND created_at <= $1`, [m.made_at])).rows[0].n; madeIn.set(m.name, n); }
  await ex.stop(); await c.close();
  return { rows, made: made.map((m: any) => ({ ...m, made_at_request: madeIn.get(m.name) })) };
}

// ---------------------------------------------------------------- report

function summarize(rows: any[]) {
  const s = (xs: any[]) => ({ runs: xs.length, accuracy: xs.length ? xs.filter((x) => x.correct).length / xs.length : 0,
    cost: xs.reduce((a, x) => a + x.cost + x.review_cost, 0), run_cost: xs.reduce((a, x) => a + x.cost, 0), review_cost: xs.reduce((a, x) => a + x.review_cost, 0),
    calls: xs.reduce((a, x) => a + x.calls, 0) / Math.max(xs.length, 1), steps: xs.reduce((a, x) => a + x.steps, 0) / Math.max(xs.length, 1),
    seconds: xs.reduce((a, x) => a + x.seconds, 0) / Math.max(xs.length, 1) });
  const fam = (f: string) => { const xs = rows.filter((r) => r.family === f); const h = Math.ceil(xs.length / 2);
    return { all: s(xs), first: s(xs.slice(0, h)), second: s(xs.slice(h)) }; };
  return { all: s(rows), report: fam('report'), invoices: fam('invoices'), oneoff: fam('one-off') };
}

async function main() {
  const tasks = workload().slice(0, Number(args.limit ?? 99));
  const arms = (args.arms ?? 'off,on').split(',') as ('off' | 'on')[];
  const results: Record<string, any> = {};
  for (const a of arms) { console.error(`\n== arm ${a} (${provider}${args.model ? ' ' + args.model : ''}) ==`); results[a] = await arm(a, tasks); results[a].summary = summarize(results[a].rows); }
  const date = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const dir = path.join(here, 'results'); fs.mkdirSync(dir, { recursive: true });
  const out = { provider, model: args.model ?? (provider === 'scripted' ? 'scripted' : 'claude-sonnet-5-5'), date, tasks: tasks.length, results };
  fs.writeFileSync(path.join(dir, `reuse-${date}.json`), JSON.stringify(out, null, 2));
  fs.writeFileSync(path.join(dir, `reuse-${date}.md`), markdown(out));
  console.log(markdown(out));
}

const $ = (x: number) => `$${x.toFixed(4)}`;
const pct = (x: number) => `${Math.round(x * 100)}%`;
function markdown(o: any) {
  const arms = Object.keys(o.results);
  const line = (label: string, get: (s: any) => any) => `| ${label} | ${arms.map((a) => get(o.results[a].summary)).join(' | ')} |`;
  let md = `# Reuse benchmark: ${o.model} (${o.provider}), ${o.tasks} requests, ${o.date}\n\n`;
  md += `| | ${arms.join(' | ')} |\n|---|${arms.map(() => '---').join('|')}|\n`;
  md += [
    line('Accuracy', (s) => pct(s.all.accuracy)),
    line('Total cost (runs + reviews)', (s) => $(s.all.cost)),
    line('of which after-run reviews', (s) => $(s.all.review_cost)),
    line('Model calls per request', (s) => s.all.calls.toFixed(1)),
    line('Steps per request', (s) => s.all.steps.toFixed(1)),
    line('Seconds per request', (s) => s.all.seconds.toFixed(1)),
    line('Reports: cost/request, first half → second half', (s) => `${$(s.report.first.cost / Math.max(s.report.first.runs, 1))} → ${$(s.report.second.cost / Math.max(s.report.second.runs, 1))}`),
    line('Reports: calls/request, first → second', (s) => `${s.report.first.calls.toFixed(1)} → ${s.report.second.calls.toFixed(1)}`),
    line('Reports: accuracy, first → second', (s) => `${pct(s.report.first.accuracy)} → ${pct(s.report.second.accuracy)}`),
    line('Invoices: cost/request, first → second', (s) => `${$(s.invoices.first.cost / Math.max(s.invoices.first.runs, 1))} → ${$(s.invoices.second.cost / Math.max(s.invoices.second.runs, 1))}`),
    line('Invoices: calls/request, first → second', (s) => `${s.invoices.first.calls.toFixed(1)} → ${s.invoices.second.calls.toFixed(1)}`),
    line('Invoices: accuracy, first → second', (s) => `${pct(s.invoices.first.accuracy)} → ${pct(s.invoices.second.accuracy)}`),
    line('One-offs: accuracy', (s) => pct(s.oneoff.all.accuracy)),
  ].join('\n') + '\n';
  for (const a of arms) {
    const r = o.results[a];
    md += `\n## Arm ${a}\n\n| # | Request | Correct | Cost | Calls | Steps | Seconds | Tools used | After-run review |\n|---|---|---|---|---|---|---|---|---|\n`;
    md += r.rows.map((x: any) => `| ${x.n} | ${x.family} | ${x.correct ? 'yes' : '**no**'} | ${$(x.cost)} | ${x.calls} | ${x.steps} | ${x.seconds} | ${x.tools} | ${x.review ? `${x.review.make ?? x.review.status}${x.review.made ? ` → ${x.review.made}` : ''}${x.review.rejected || x.review.error ? ` (${(x.review.rejected ?? x.review.error).slice(0, 80)})` : ''}` : ''} |`).join('\n') + '\n';
    if (r.made.length) {
      md += `\n**Made** (request number it was made in; uses by later runs)\n\n| Kind | Name | Made in | How | Uses | Worked | Reused by later runs | What it does |\n|---|---|---|---|---|---|---|---|\n`;
      md += r.made.map((m: any) => `| ${m.kind} | ${m.name} | ${m.made_at_request} | ${m.made_after_run ? 'after-run review' : 'in the run'} | ${m.uses} | ${m.successes} | ${m.reused} | ${String(m.summary).replace(/\|/g, '/').slice(0, 100)} |`).join('\n') + '\n';
    } else if (a === 'on') md += '\nNothing was made.\n';
  }
  return md;
}

main().catch((e) => { console.error(e); process.exit(1); });
