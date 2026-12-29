/**
 * How long deriving takes (docs/design/21-neurosymbolic-reasoning.md §10): the design's five rules over made-up services,
 * twice as many dependencies as services, at most eight levels deep. Prints a Markdown table.
 *   npx tsx bench/reasoning.ts [postgres://…]
 */
import { AgentSQL } from '../src/client.js';
import { deployScope } from '../test/reasoning-helpers.js';

const url = process.argv[2] ?? 'pglite';
const c = await AgentSQL.open(url);
let seed = 7;
const rnd = (n: number) => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) % n; };
const time = async (f: () => Promise<unknown>) => { const t = performance.now(); await f(); return performance.now() - t; };
const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const range = (xs: number[]) => `${Math.round(Math.min(...xs))}–${Math.round(Math.max(...xs))} ms`;

console.log(`${url === 'pglite' ? 'PGlite' : 'Postgres'}\n\n| Services | Facts | Conclusions | Derive | Ask, nothing changed (median) | Ask, one fact changed |\n|---:|---:|---:|---:|---:|---:|`);
for (const n of [200, 1000, 5000, 10000]) {
  const scope = `bench_${n}`;
  const r = await deployScope(c, scope);
  await c.sql(`UPDATE memory.scopes SET options = '{"max_rule_seconds": 60}' WHERE name = $1`, [scope]);
  const edges = new Set<string>();
  while (edges.size < 2 * n) { const a = rnd(n); const b = rnd(n); if (a % 8 < b % 8) edges.add(`${a},${b}`); }
  const add = (pred: string, subj: string[], obj: string[]) => c.sql(`INSERT INTO memory.facts (scope, subject, predicate, object, trust, observed_at, rule_pred, rule_subj, rule_obj)
    SELECT $1, s, $2, to_jsonb(o), 3, clock_timestamp(), $2, s, o FROM unnest($3::text[], $4::text[]) x(s, o)`, [scope, pred, subj, obj]);
  const all = [...Array(n).keys()].map((i) => `s${i}`); const es = [...edges].map((e) => e.split(',').map((i) => `s${i}`));
  await add('service', all, all.map(() => 'true')); await add('health_checked', all, all.map(() => 'true'));
  await add('depends_on', es.map((e) => e[0]), es.map((e) => e[1]));
  const down = all.filter((_, i) => i % 50 === 0); await add('status', down, down.map(() => 'down'));
  const derive: number[] = [];
  for (let i = 0; i < 3; i++) { await c.sql(`SELECT memory.rules_changed('default', $1)`, [scope]); derive.push(await time(() => c.sql(`SELECT memory.set_for('default', $1)`, [scope]))); }
  const st = (await c.sql(`SELECT s.status, s.error, count(*) FILTER (WHERE d.fact_id IS NULL)::int AS conclusions, count(*) FILTER (WHERE d.fact_id IS NOT NULL)::int AS facts
    FROM memory.rules_state s LEFT JOIN memory.derived d USING (set_id) WHERE s.scope = $1 GROUP BY 1, 2`, [scope])).rows[0];
  if (st.status !== 'ok') throw new Error(st.error);
  const ask: number[] = [];
  for (let i = 0; i < 50; i++) ask.push(await time(() => r.prove('at_risk', `s${i}`)));
  const after: number[] = [];
  for (let i = 0; i < 3; i++) { await r.fact(`s${i + 1}`, 'status', i % 2 ? 'up' : 'down'); after.push(await time(() => r.prove('at_risk', 's9'))); }
  console.log(`| ${n.toLocaleString('en')} | ${st.facts.toLocaleString('en')} | ${st.conclusions.toLocaleString('en')} | ${range(derive)} | ${median(ask).toFixed(1)} ms | ${range(after)} |`);
}

// what a policy that asks for a proof adds to a call at the gate, when nothing changed
const [gate] = (await c.sql(`SELECT memory.set_for('default', 'bench_1000') AS s`)).rows;
const hot: number[] = [];
for (let i = 0; i < 200; i++) hot.push(await time(() => c.sql(`SELECT memory.verdict(memory.set_for('default', 'bench_1000'), 'default', 'bench_1000', 'deployable', $1, 'true', 3, NULL)`, [`s${i}`])));
const idle: number[] = []; for (let i = 0; i < 200; i++) idle.push(await time(() => c.sql('SELECT 1')));
console.log(`\nLooking up a verdict when nothing changed (set ${gate.s ? 'ok' : 'missing'}): median ${median(hot).toFixed(2)} ms, of which ${median(idle).toFixed(2)} ms is the round trip`);
await c.close();
