/**
 * E2: throughput and latency as executors are added. N runs of pipeline_agent (3 SQL tool steps,
 * 4 model turns) are queued, then E executor processes drain them. Two settings: model latency 0
 * (the database and executors are the bottleneck) and a fixed model latency (as with real models).
 */
import { fork } from 'node:child_process';
import path from 'node:path';
import { freshDb, here, now, round, save, stats } from './common.js';
import { setupPipeline } from './e2-shared.js';

const N = Number(process.env.E2_N ?? 300);
const EXECUTORS = (process.env.E2_EXECUTORS ?? '1,2,4,8').split(',').map(Number);
const LATENCIES = (process.env.E2_LATENCY ?? '0,250').split(',').map(Number);
const CONC = Number(process.env.E2_CONC ?? 8);

const out: any = { n: N, concurrency_per_executor: CONC, results: [] };
for (const lat of LATENCIES) {
  for (const e of EXECUTORS) {
    const { client, url } = await freshDb(`e2_${lat}_${e}`);
    await setupPipeline(client);
    for (let i = 0; i < N; i++) await client.run('pipeline_agent', `item ${i + 1}`, { memory: 'off' });
    const procs = await Promise.all(Array.from({ length: e }, (_, k) => new Promise<any>((res) => {
      const p = fork(path.join(here, 'e2-worker.ts'), [url, `ex-${k}`, String(lat), String(CONC)], { execArgv: ['--import', 'tsx'] });
      p.on('message', (m) => m === 'ready' && res(p));
    })));
    const t0 = now();
    // start the clock when workers are ready; runs were queued before
    for (;;) {
      const r = (await client.sql(`SELECT count(*) FILTER (WHERE status = 'succeeded')::int AS ok, count(*) FILTER (WHERE status IN ('failed','cancelled','timed_out'))::int AS bad FROM agentsql.runs`)).rows[0];
      if (r.ok + r.bad >= N) { out.results.push({ latency_ms: lat, executors: e, failed: r.bad }); break; }
      await new Promise((r2) => setTimeout(r2, 50));
    }
    const secs = (now() - t0) / 1000;
    const res = out.results.at(-1);
    res.seconds = round(secs);
    res.runs_per_sec = round(N / secs, 2);
    res.steps_per_sec = round((N * 4) / secs, 2);
    const lat2 = (await client.sql(`SELECT extract(epoch FROM ended_at - started_at) * 1000 AS ms FROM agentsql.runs WHERE status = 'succeeded'`)).rows.map((x: any) => Number(x.ms));
    res.run_latency_ms = stats(lat2);
    res.step_rows = (await client.sql('SELECT count(*)::int AS n FROM agentsql.steps')).rows[0].n;
    res.db_bytes_per_run = Math.round((await client.sql(`SELECT (pg_total_relation_size('agentsql.runs') + pg_total_relation_size('agentsql.steps'))::bigint AS b`)).rows[0].b / N);
    console.error(JSON.stringify(res));
    for (const p of procs) p.send('stop');
    await Promise.all(procs.map((p) => new Promise((r2) => p.on('exit', r2))));
    await client.close();
  }
}
save('e2-throughput', out);
