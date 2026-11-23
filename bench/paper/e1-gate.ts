/**
 * E1: cost of the policy gate. Latency of proposing one tool step (exec_propose_steps: one
 * transaction that inserts the step and runs the BEFORE INSERT gate) as the number of policies on
 * the tool grows, for two kinds of policy: a predicate over the arguments, and a predicate over
 * the run's history (step_exists). Baseline: a plain INSERT into an identical table without triggers.
 */
import { freshDb, now, save, stats } from './common.js';

const N = Number(process.env.E1_N ?? 400);
const COUNTS = [0, 1, 4, 16, 64];

const { client } = await freshDb('e1');
const db = client.db;
await client.createModel('scripted', 'scripted', {});
await client.createTool({ name: 'lookup', kind: 'sql', description: 'read', params: [{ name: 'id', type: 'string' }], body: 'SELECT 1 AS x' } as any);
await client.createTool({ name: 'pay', kind: 'sql', description: 'write', params: [{ name: 'amount', type: 'number' }], body: 'SELECT 1 AS x', side_effect: 'write' } as any);
await client.createAgent({ name: 'bench_agent', model: 'scripted', tools: ['lookup', 'pay'], instructions: 'bench', max_steps: 100000 } as any);

// baseline table: same columns, no triggers
await db.exec(`CREATE TABLE plain_steps (LIKE agentsql.steps INCLUDING DEFAULTS)`);

async function freshRun() {
  const id = await client.run('bench_agent', 'bench', { memory: 'off' });
  const r = await db.query('SELECT * FROM agentsql.exec_claim_run($1, $2, 3600)', ['bench-ex', id]);
  if (!r.rows.length) throw new Error('claim failed');
  await db.query(`SELECT agentsql.exec_propose_steps($1, 'bench-ex', '[{"tool":"lookup","args":{"id":"a"}}]')`, [id]);   // history for step_exists
  await db.query(`UPDATE agentsql.steps SET status = 'running' WHERE run_id = $1`, [id]);
  await db.query(`UPDATE agentsql.steps SET status = 'committed', result = '[{"x":1}]' WHERE run_id = $1`, [id]);
  return id;
}

async function measure(label: string): Promise<number[]> {
  const lat: number[] = [];
  let run = await freshRun();
  for (let i = 0; i < N + 20; i++) {
    if (i % 50 === 0 && i) run = await freshRun();   // keep history size constant-ish
    const t0 = now();
    await db.query(`SELECT agentsql.exec_propose_steps($1, 'bench-ex', '[{"tool":"pay","args":{"amount":42}}]')`, [run]);
    const dt = now() - t0;
    if (i >= 20) lat.push(dt);   // warm-up
  }
  console.error(label, stats(lat).p50);
  return lat;
}

const out: any = { n: N, baseline: {}, policies: {} };
{
  const lat: number[] = [];
  for (let i = 0; i < N + 20; i++) {
    const t0 = now();
    await db.query(`INSERT INTO plain_steps (tenant_id, run_id, seq, kind, tool_name, args, status) VALUES ('default', gen_random_uuid(), $1, 'tool', 'pay', '{"amount":42}', 'allowed')`, [i]);
    if (i >= 20) lat.push(now() - t0);
  }
  out.baseline.plain_insert = stats(lat);
  const sel: number[] = [];
  for (let i = 0; i < N + 20; i++) { const t0 = now(); await db.query('SELECT 1'); if (i >= 20) sel.push(now() - t0); }
  out.baseline.select_1 = stats(sel);
}

for (const kind of ['args', 'history'] as const) {
  out.policies[kind] = {};
  let made = 0;
  for (const k of COUNTS) {
    for (; made < k; made++) {
      await client.createPolicy({
        name: `p_${kind}_${made}`, target: { kind: 'tool', name: 'pay' }, phase: 'before_tool', phase_tool: 'pay',
        check: kind === 'args' ? `:amount <= ${1000 + made}` : `step_exists('lookup', $$ result IS NOT NULL $$)`,
        message: 'bench',
      } as any);
    }
    out.policies[kind][k] = stats(await measure(`${kind} ${k}`));
  }
  await db.exec(`UPDATE agentsql.policies SET enabled = false WHERE name LIKE 'p_${kind}_%'`);
}
// sanity: every proposal was allowed
out.blocked = (await db.query(`SELECT count(*)::int AS n FROM agentsql.steps WHERE tool_name = 'pay' AND status <> 'allowed'`)).rows[0].n;
save('e1-gate', out);
await client.close();
