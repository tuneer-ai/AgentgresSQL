/**
 * E4: learning memory.
 *  (a) Branch conditions: how fast the observed condition at the fraud_check branch converges to
 *      the true rule (refund iff risk < 0.3) as runs accumulate, and how well it classifies
 *      held-out risk values.
 *  (b) Matching latency of memory.match_plan as the number of remembered plans grows.
 */
import os from 'node:os';
import path from 'node:path';
import { freshDb, here, now, round, save, stats } from './common.js';
import { Executor } from '../../src/executor.js';
import { ScriptedModel } from '../../src/models.js';
import { refundScripts, setupRefund } from '../../examples/refund.js';

const out: any = {};
const risk = (cb: number, age: number) => Math.round(Math.min(1, 0.05 + 0.25 * cb + (age < 30 ? 0.2 : 0)) * 100) / 100;

// ---------------------------------------------------------------- (a)
{
  const { client } = await freshDb('e4a');
  await setupRefund(client);
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
  const M = Number(process.env.E4_RUNS ?? 64);
  const rows: string[] = [];
  const truth: number[] = [];
  for (let i = 0; i < M; i++) {
    const cb = Math.floor(rnd() * 4), age = rnd() < 0.3 ? 10 : 400;
    rows.push(`('k${i}', 'K${i}', 'gold', ${cb}, ${age})`);
    truth.push(risk(cb, age));
  }
  await client.db.exec(`INSERT INTO customers VALUES ${rows.join(',')};
    INSERT INTO orders SELECT 'Z-' || (1000 + g), 'k' || g, 50, 'delivered' FROM generate_series(0, ${M - 1}) g;`);
  const ledger = path.join(os.tmpdir(), `e4-ledger-${Date.now()}.json`);
  const ex = new Executor({ db: client.db, id: 'e4', model: new ScriptedModel(refundScripts()), memoryWorker: false, streaming: false, pollMs: 10,
    mcpServers: { payments: { command: process.execPath, args: ['--import', 'tsx', path.join(here, '..', '..', 'examples', 'payments-mcp-server.ts')], env: { PAYMENTS_LEDGER: ledger } } } });
  const holdout = [0.05, 0.25, 0.3, 0.5, 0.55, 0.75, 0.8, 1];   // every risk value the formula can produce
  const checkpoints = new Set([2, 4, 8, 16, 32, 64]);
  out.branch = { runs: M, true_rule: 'refund iff fraud_check.risk < 0.3', checkpoints: [] as any[] };
  const seen: number[] = [];
  for (let i = 0; i < M; i++) {
    await client.run('refund_agent', `Order Z-${1000 + i} arrived broken`);
    await ex.runUntilIdle(60000);
    seen.push(truth[i]);
    if (!checkpoints.has(i + 1)) continue;
    const g = (await client.sql(`SELECT graph FROM memory.goal_graphs WHERE goal_hash = md5('order <id> arrived broken')`)).rows[0]?.graph;
    const conds = (g?.edges ?? []).filter((e: any) => e.when).map((e: any) => e.when as string);
    const lo = Number(conds.find((c: string) => c.includes('<='))?.split('<=')[1]);
    const hi = Number(conds.find((c: string) => c.includes('>='))?.split('>=')[1]);
    let correct = 0, decided = 0;
    for (const r of holdout) {
      const predicted = r <= lo ? 'refund' : r >= hi ? 'escalate' : null;
      if (!predicted) continue;
      decided++;
      if (predicted === (r < 0.3 ? 'refund' : 'escalate')) correct++;
    }
    out.branch.checkpoints.push({ runs: i + 1, paths: g?.paths ?? 0, conditions: conds,
      lower_max: Number.isFinite(lo) ? lo : null, upper_min: Number.isFinite(hi) ? hi : null,
      consistent_with_truth: Number.isFinite(lo) && Number.isFinite(hi) ? lo < 0.3 && hi >= 0.3 : null,
      holdout_coverage: round(decided / holdout.length), holdout_accuracy: decided ? round(correct / decided) : null,
      distinct_risks_seen: new Set(seen).size });
    console.error(JSON.stringify(out.branch.checkpoints.at(-1)));
  }
  const s = await client.memoryStats('refund_memory');
  out.branch.reuse_rate = s.reuse_rate;
  out.branch.runs_by_plan_source = s.runs_by_plan_source;
  await ex.stop();
  await client.close();
}

// ---------------------------------------------------------------- (b)
{
  const { client } = await freshDb('e4b');
  const db = client.db;
  const words = 'refund order broken damaged late missing invoice charge account login reset password ship carrier address cancel upgrade plan billing tax export report error deploy rollback alert latency disk quota user access'.split(' ');
  let seed = 11;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
  const goal = () => Array.from({ length: 5 + Math.floor(rnd() * 4) }, () => words[Math.floor(rnd() * words.length)]).join(' ');
  out.match = { sizes: [] as any[] };
  let have = 0;
  for (const size of [100, 1000, 5000]) {
    const batch: string[] = [];
    for (; have < size; have++) {
      const g = goal();
      const flow = Math.floor(rnd() * 20);
      const plan = { version: 2, nodes: [{ id: 'n1', kind: 'tool', tool: `t${flow}`, group: 1, args: {} }, { id: 'n2', kind: 'answer', group: 2, fields: {} }], edges: [{ from: 'n1', to: 'n2' }] };
      batch.push(`(${lit(g)}, ${lit(JSON.stringify(plan))}, ${have})`);
      if (batch.length === 500 || have === size - 1) {
        await db.exec(`INSERT INTO memory.plans (scope, goal_text, goal_hash, goal_embedding, plan, plan_hash, gherkin, structure_sig, status, uses, successes, score)
          SELECT 'bench', memory.normalize_goal(g), md5(memory.normalize_goal(g)), memory.embed(g), p::jsonb, md5(p || i), '', memory.structure_sig(p::jsonb), 'active', 3, 3, 0.8
          FROM (VALUES ${batch.join(',')}) v(g, p, i) ON CONFLICT DO NOTHING`);
        batch.length = 0;
      }
    }
    const known = (await db.query(`SELECT goal_text FROM memory.plans WHERE scope = 'bench' LIMIT 1`)).rows[0].goal_text;
    const time = async (q: () => Promise<unknown>) => { const xs: number[] = []; for (let i = 0; i < 40; i++) { const t0 = now(); await q(); if (i >= 5) xs.push(now() - t0); } return stats(xs); };
    const rec = {
      plans: size,
      identical_hit: await time(() => db.query(`SELECT * FROM memory.match_plan($1, 'bench', 'auto', 0.6, 1)`, [known])),
      novel_goal_auto: await time(() => db.query(`SELECT * FROM memory.match_plan($1, 'bench', 'auto', 0.6, 1)`, [goal() + ' unseen words here'])),
    };
    out.match.sizes.push(rec);
    console.error(JSON.stringify({ plans: size, identical_p50: rec.identical_hit.p50, novel_p50: rec.novel_goal_auto.p50 }));
  }
  await client.close();
}
function lit(s: string) { return `'${s.replace(/'/g, "''")}'`; }
save('e4-memory', out);
