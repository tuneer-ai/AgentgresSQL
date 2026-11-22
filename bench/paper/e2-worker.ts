/** E2 worker: one executor process. Args: db url, executor id, model latency ms, concurrency. */
import { AgentSQL } from '../../src/client.js';
import { Executor } from '../../src/executor.js';
import { ScriptedModel } from '../../src/models.js';
import { pipelineScripts, SlowModel } from './e2-shared.js';

const [url, id, latency, conc] = process.argv.slice(2);
const client = await AgentSQL.open(url, {}, { migrate: false, pool: { max: Number(conc) + 4 } });
const ex = new Executor({ db: client.db, id, model: new SlowModel(new ScriptedModel(pipelineScripts()), Number(latency)),
  concurrency: Number(conc), pollMs: 20, leaseSeconds: 30, memoryWorker: false, streaming: false });
ex.start();
process.on('message', async (m) => { if (m === 'stop') { await ex.stop(); await client.close(); process.exit(0); } });
process.send?.('ready');
