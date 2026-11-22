/** E2c: the same pipeline workload embedded on PGlite (one process, one executor, model latency 0). */
import { AgentSQL } from '../../src/client.js';
import { Executor } from '../../src/executor.js';
import { ScriptedModel } from '../../src/models.js';
import { now, round, save, stats } from './common.js';
import { pipelineScripts, setupPipeline } from './e2-shared.js';

const N = Number(process.env.E2C_N ?? 300);
const client = await AgentSQL.open('pglite');
await setupPipeline(client);
for (let i = 0; i < N; i++) await client.run('pipeline_agent', `item ${i + 1}`, { memory: 'off' });
const ex = new Executor({ db: client.db, id: 'e2c', model: new ScriptedModel(pipelineScripts()), memoryWorker: false, streaming: false, concurrency: 8 });
const t0 = now();
await ex.runUntilIdle(600000);
const secs = (now() - t0) / 1000;
const lat = (await client.sql(`SELECT extract(epoch FROM ended_at - started_at) * 1000 AS ms FROM agentsql.runs WHERE status = 'succeeded'`)).rows.map((x: any) => Number(x.ms));
save('e2c-pglite', { n: N, succeeded: lat.length, seconds: round(secs), runs_per_sec: round(N / secs, 2), run_latency_ms: stats(lat) });
await ex.stop();
await client.close();
