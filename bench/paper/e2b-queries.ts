/**
 * E2b: database work per run. Counts the SQL statements an executor issues for one run of the
 * four-turn pipeline agent, grouped by function, and the time spent in them.
 */
import { freshDb, now, round, save } from './common.js';
import { Executor } from '../../src/executor.js';
import { ScriptedModel } from '../../src/models.js';
import { pipelineScripts, setupPipeline } from './e2-shared.js';
import type { Db } from '../../src/db.js';

const N = Number(process.env.E2B_N ?? 50);
const { client } = await freshDb('e2b');
await setupPipeline(client);
const counts = new Map<string, { n: number; ms: number }>();
const key = (sql: string) => sql.match(/(agentsql|memory)\.([a-z_]+)/)?.[0] ?? sql.trim().split(/\s+/).slice(0, 2).join(' ');
const counting: Db = {
  ...client.db,
  query: async (sql: string, params?: unknown[]) => {
    const t0 = now();
    try { return await client.db.query(sql, params); } finally {
      const k = key(sql); const c = counts.get(k) ?? { n: 0, ms: 0 }; c.n++; c.ms += now() - t0; counts.set(k, c);
    }
  },
} as Db;
const ex = new Executor({ db: counting, id: 'e2b', model: new ScriptedModel(pipelineScripts()), memoryWorker: false, streaming: false, concurrency: 1 });
for (let i = 0; i < N; i++) await client.run('pipeline_agent', `item ${i + 1}`, { memory: 'off' });
counts.clear();
const t0 = now();
while ((await client.sql(`SELECT count(*)::int AS n FROM agentsql.runs WHERE status <> 'succeeded'`)).rows[0].n) await ex.tick();
const wall = now() - t0;
const rows = [...counts.entries()].map(([k, v]) => ({ fn: k, per_run: round(v.n / N, 2), ms_per_run: round(v.ms / N, 3) })).sort((a, b) => b.per_run - a.per_run);
const total = rows.reduce((a, r) => a + r.per_run, 0);
const dbms = rows.reduce((a, r) => a + r.ms_per_run, 0);
save('e2b-queries', { runs: N, statements_per_run: round(total, 1), db_ms_per_run: round(dbms, 2), wall_ms_per_run: round(wall / N, 2), by_function: rows });
await ex.stop();
await client.close();
