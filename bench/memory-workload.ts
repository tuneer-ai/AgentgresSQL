/**
 * Phase 3 exit check: reuse rate and cost per success on a fixed workload.
 *
 * The same 48 refund requests (6 phrasings × 8 orders, a mix of approve and escalate) run twice
 * on fresh databases: once with memory off, once with memory on. Each arm reports, per batch of
 * 8 runs, the share of runs that reused a remembered plan and the cost per successful run.
 * Output: docs/memory-benchmark.svg (chart), docs/memory-benchmark.md (tables) and JSON on stdout.
 *
 *   npm run bench:memory                                    # scripted model (estimated cost)
 *   npm run bench:memory -- --provider anthropic --model claude-haiku-5-5   # real model and spend
 *
 * With the scripted model, cost is estimated from prompt size (about 4 characters per token), so
 * it measures relative effort — mostly the planning call that an identical plan replaces.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { AnthropicModel, BedrockModel, ScriptedModel } from '../src/models.js';
import { refundScripts, setupRefund } from '../examples/refund.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce<string[][]>((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const BATCH = 8;

const PHRASINGS = [
  'Order {id} arrived broken',
  'The parcel for {id} came smashed, refund please',
  'Refund request: item in order {id} is damaged',
  'Order {id} arrived broken',
  'My order {id} was delivered with a cracked screen',
  'Refund request: item in order {id} is damaged',
];

async function seed(c: AgentSQL) {
  const rows: string[] = [];
  for (let i = 0; i < 8; i++) {
    const cust = i % 4 === 3 ? 'c2' : i % 2 ? 'c3' : 'c1';           // every 4th customer is high-risk → escalate
    rows.push(`('R-${100 + i}', '${cust}', ${(20 + i * 7.5).toFixed(2)}, 'delivered')`);
  }
  await c.db.exec(`INSERT INTO orders VALUES ${rows.join(',')} ON CONFLICT DO NOTHING`);
}

function workload() {
  const out: string[] = [];
  for (let round = 0; round < 8; round++) {
    for (let p = 0; p < PHRASINGS.length; p++) out.push(PHRASINGS[p].replace('{id}', `R-${100 + ((round + p) % 8)}`));
  }
  return out;
}

async function arm(memory: boolean) {
  const c = await AgentSQL.open('pglite');
  const real = args.provider && args.provider !== 'scripted';
  await setupRefund(c, real ? { model: 'bench_model', provider: args.provider, modelName: args.model } : {});
  await seed(c);
  await c.createMemoryScope('refund_memory', { structural_min_similarity: 0.2 });
  const ledger = path.join(os.tmpdir(), `agentsql-bench-${Date.now()}.json`);
  const model = args.provider === 'anthropic' ? new AnthropicModel() : args.provider === 'bedrock' ? new BedrockModel() : new ScriptedModel(refundScripts());
  const ex = new Executor({
    db: c.db, id: 'bench', model,
    mcpServers: { payments: { command: process.execPath, args: ['--import', 'tsx', path.join(here, '..', 'examples', 'payments-mcp-server.ts')], env: { PAYMENTS_LEDGER: ledger } } },
  });
  for (const input of workload()) {
    await c.run('refund_agent', input, { memory: memory ? 'read_write' : 'off' });
    await ex.runUntilIdle(120000);
  }
  const series = await c.memoryStatsSeries('refund_memory', BATCH);
  const stats = await c.memoryStats('refund_memory');
  await ex.stop(); await c.close();
  return { series: series.map((r: any) => ({ batch: r.batch_no, runs: r.runs, reuse: Number(r.reuse_rate), success: Number(r.success_rate),
                                           cps: Number(r.cost_per_success), calls: Number(r.avg_model_calls) })), stats };
}

// ---------------------------------------------------------------- chart (static SVG; two panels, one y-scale each)
const C = { on: '#2a78d6', off: '#eb6834', ink: '#0b0b0b', ink2: '#52514e', grid: '#e4e3df', surface: '#fcfcfb' };

function panel(x0: number, title: string, unit: (v: number) => string, on: number[], off: number[], ticks: number[]) {
  const yMax = ticks[ticks.length - 1];
  const W = 400, H = 220, L = 56, R = 64, T = 36, B = 40;
  const n = Math.max(on.length, off.length);
  const px = (i: number) => x0 + L + (n === 1 ? 0 : (i * (W - L - R)) / (n - 1));
  const py = (v: number) => T + (H - T - B) * (1 - v / yMax);
  let s = `<text x="${x0 + L}" y="20" font-size="13" font-weight="600" fill="${C.ink}">${title}</text>`;
  for (const t of ticks) {
    s += `<line x1="${x0 + L}" x2="${x0 + W - R}" y1="${py(t)}" y2="${py(t)}" stroke="${C.grid}" stroke-width="1"/>`;
    s += `<text x="${x0 + L - 8}" y="${py(t) + 4}" font-size="11" text-anchor="end" fill="${C.ink2}">${unit(t)}</text>`;
  }
  for (let i = 0; i < n; i++) s += `<text x="${px(i)}" y="${H - B + 18}" font-size="11" text-anchor="middle" fill="${C.ink2}">${i + 1}</text>`;
  s += `<text x="${x0 + L + (W - L - R) / 2}" y="${H - 6}" font-size="11" text-anchor="middle" fill="${C.ink2}">batch of ${BATCH} runs</text>`;
  for (const [vals, color, name] of [[off, C.off, 'Memory off'], [on, C.on, 'Memory on']] as const) {
    s += `<polyline fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" points="${vals.map((v, i) => `${px(i)},${py(v)}`).join(' ')}"/>`;
    vals.forEach((v, i) => {
      s += `<circle cx="${px(i)}" cy="${py(v)}" r="4" fill="${color}" stroke="${C.surface}" stroke-width="2"><title>${name}, batch ${i + 1}: ${unit(v)}</title></circle>`;
    });
    const last = vals.length - 1;
    s += `<text x="${px(last) + 8}" y="${py(vals[last]) + 4}" font-size="11" fill="${C.ink}">${name.replace('Memory ', '')}</text>`;
  }
  return s;
}

function chart(on: any[], off: any[]) {
  const reuseOn = on.map((r) => r.reuse), reuseOff = off.map((r) => r.reuse);
  const cpsOn = on.map((r) => r.cps), cpsOff = off.map((r) => r.cps);
  const top = Math.max(...cpsOn, ...cpsOff);
  const step = [0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1].find((x) => top / x <= 5) ?? 1;
  const cticks = Array.from({ length: Math.ceil(top / step) + 1 }, (_, i) => i * step);
  const legend = `<g font-size="12" fill="${C.ink}"><circle cx="66" cy="246" r="5" fill="${C.on}"/><text x="76" y="250">Memory on</text>`
    + `<circle cx="170" cy="246" r="5" fill="${C.off}"/><text x="180" y="250">Memory off</text></g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 820 262" font-family="system-ui, -apple-system, Segoe UI, sans-serif" role="img"`
    + ` aria-label="Reuse rate and cost per successful run per batch, memory on versus off">`
    + `<rect width="820" height="262" fill="${C.surface}"/>`
    + panel(0, 'Runs that reused a remembered plan', (v) => `${Math.round(v * 100)}%`, reuseOn, reuseOff, [0, 0.25, 0.5, 0.75, 1])
    + panel(410, 'Cost per successful run', (v) => `$${v.toFixed(3)}`, cpsOn, cpsOff, cticks)
    + legend + '</svg>';
}

function table(name: string, rows: any[]) {
  return `### ${name}\n\n| Batch | Runs | Reused | Succeeded | Cost per success | Model calls per run |\n|---|---|---|---|---|---|\n`
    + rows.map((r) => `| ${r.batch} | ${r.runs} | ${Math.round(r.reuse * 100)}% | ${Math.round(r.success * 100)}% | $${r.cps.toFixed(5)} | ${r.calls} |`).join('\n') + '\n';
}

const off = await arm(false);
const on = await arm(true);
const sum = (a: any[], k: string) => a.reduce((x, r) => x + r[k] * r.runs, 0) / a.reduce((x, r) => x + r.runs, 0);
const result = {
  provider: args.provider ?? 'scripted', runs: workload().length,
  memory_off: { cost_per_success: off.stats.cost_per_success, reuse_rate: off.stats.reuse_rate },
  memory_on: { cost_per_success: on.stats.cost_per_success, reuse_rate: on.stats.reuse_rate, plans: on.stats.plans, branching_goals: on.stats.branching_goals,
               runs_by_plan_source: on.stats.runs_by_plan_source },
  saving: Math.round((1 - Number(on.stats.cost_per_success) / Number(off.stats.cost_per_success)) * 1000) / 10,
  model_calls_per_run: { off: Math.round(sum(off.series, 'calls') * 100) / 100, on: Math.round(sum(on.series, 'calls') * 100) / 100 },
};
const docs = path.join(here, '..', 'docs');
fs.writeFileSync(path.join(docs, 'memory-benchmark.svg'), chart(on.series, off.series));
fs.writeFileSync(path.join(docs, 'memory-benchmark.md'), `# Memory benchmark

Generated by \`npm run bench:memory\` (provider: ${result.provider}). The same ${result.runs} refund requests
(6 phrasings × 8 orders; every fourth customer is high-risk and escalates) run on a fresh database
with memory off, then with memory on.${result.provider === 'scripted' ? `

The scripted model's cost is **estimated** from prompt size, so these numbers show relative effort,
not real spend. Run with \`-- --provider anthropic --model <id>\` for real figures.` : ''}

![Reuse rate and cost per successful run, memory on vs off](memory-benchmark.svg)

**Summary:** cost per successful run $${Number(on.stats.cost_per_success).toFixed(5)} with memory vs
$${Number(off.stats.cost_per_success).toFixed(5)} without (${result.saving}% lower); ${Math.round(Number(on.stats.reuse_rate) * 100)}% of runs reused a plan;
model calls per run ${result.model_calls_per_run.on} vs ${result.model_calls_per_run.off}. Memory ended with
${on.stats.plans} plans and ${on.stats.branching_goals} goals with branches. Runs by plan source:
${Object.entries(on.stats.runs_by_plan_source).map(([k, v]) => `${k} ${v}`).join(', ')}.

${table('Memory on', on.series)}
${table('Memory off', off.series)}`);
console.log(JSON.stringify(result, null, 2));
