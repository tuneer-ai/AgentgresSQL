/**
 * E5: conversation path latency. A client sends a message with agentsql.send_message and listens
 * on the thread's NOTIFY channel; we measure time to the first streamed reply delta and to the
 * final agent message, with a zero-latency scripted model (so the numbers are system overhead),
 * for two executor poll intervals. Also: raw NOTIFY delivery latency (commit → listener callback).
 */
import os from 'node:os';
import path from 'node:path';
import { freshDb, here, now, save, stats } from './common.js';
import { Executor } from '../../src/executor.js';
import { ScriptedModel } from '../../src/models.js';
import { refundScripts } from '../../examples/refund.js';
import { setupSupport, supportScripts } from '../../examples/support.js';

const N = Number(process.env.E5_N ?? 60);
const out: any = { n: N, poll: {} };
const { client, url } = await freshDb('e5');
await setupSupport(client);
const ledger = path.join(os.tmpdir(), `e5-ledger-${Date.now()}.json`);

for (const pollMs of [200, 20]) {
  const ex = new Executor({ db: client.db, id: `e5-${pollMs}`, pollMs, memoryWorker: false,
    model: new ScriptedModel({ ...refundScripts(), ...supportScripts() }),
    mcpServers: { payments: { command: process.execPath, args: ['--import', 'tsx', path.join(here, '..', '..', 'examples', 'payments-mcp-server.ts')], env: { PAYMENTS_LEDGER: ledger } } } });
  ex.start();
  const first: number[] = [], final: number[] = [], steps: number[] = [];
  for (let i = 0; i < N + 3; i++) {
    const t = await client.startThread('support_agent');
    let t0 = 0, tFirst = 0, nSteps = 0;
    let resolveEnd!: (t: number) => void;
    const done = new Promise<number>((r) => { resolveEnd = r; });
    const unsub = await client.subscribe(t, (e) => {
      if (e.type === 'delta' && e.kind === 'reply' && !tFirst) tFirst = now();
      if (e.type === 'step' && e.status === 'committed' && e.kind === 'tool') nSteps++;
      if (e.type === 'message' && e.role === 'agent') resolveEnd(now());
    });
    t0 = now();
    await client.sendMessage(t, `order A-${1042 + (i % 3)} arrived broken`);
    const tEnd = await done;
    await unsub();
    if (i < 3) continue;   // warm-up (MCP server start)
    first.push(tFirst - t0); final.push(tEnd - t0); steps.push(nSteps);
  }
  await ex.stop();
  out.poll[pollMs] = { first_reply_delta_ms: stats(first), final_message_ms: stats(final), tool_steps_per_turn: stats(steps) };
  console.error(pollMs, out.poll[pollMs].first_reply_delta_ms.p50, out.poll[pollMs].final_message_ms.p50);
}

// raw NOTIFY latency: the payload carries the sender's send time
{
  const lat: number[] = [];
  let resolveOne: (() => void) | null = null;
  const unsub = await client.db.listen!('bench_ping', (p) => { lat.push(now() - Number(p)); resolveOne?.(); });
  for (let i = 0; i < 500; i++) {
    const got = new Promise<void>((r) => { resolveOne = r; });
    await client.db.query('SELECT pg_notify($1, $2)', ['bench_ping', String(now())]);
    await got;
  }
  await unsub();
  out.notify_ms = stats(lat.slice(20));
}
out.url_db = url.replace(/\/\/[^@]*@/, '//');
save('e5-conversation', out);
await client.close();
