/**
 * E3: crash recovery and exactly-once side effects. Each run of pay_agent reads, then calls a
 * write tool with an external side effect. The tool's adapter performs the effect (a ledger that,
 * like payment APIs, deduplicates by idempotency key) and then, with probability P, the executor
 * "crashes" before recording the result. Another executor takes the run over when the lease
 * expires and retries with the same key. A second agent uses a non-idempotent write tool, which
 * AgentSQL must not retry blindly: those runs end with an uncertain-outcome error instead.
 */
import { freshDb, now, round, save, stats } from './common.js';
import { Executor } from '../../src/executor.js';
import { ScriptedModel } from '../../src/models.js';
import { ExecutorCrash, type ToolAdapter } from '../../src/tools.js';

const N = Number(process.env.E3_N ?? 200);
const P = Number(process.env.E3_P ?? 0.3);
const LEASE = Number(process.env.E3_LEASE ?? 2);

const { client } = await freshDb('e3');
await client.createModel('scripted', 'scripted', {});
await client.createTool({ name: 'lookup', kind: 'sql', description: 'read', params: [{ name: 'id', type: 'integer' }], body: 'SELECT :id::int AS id' } as any);
for (const [name, idem] of [['pay', 'key'], ['pay_unsafe', 'none']] as const) {
  await client.createTool({ name, kind: 'http', description: 'pay', params: [{ name: 'id', type: 'integer' }],
    target: { url: 'http://ledger.invalid/pay', method: 'POST' }, side_effect: 'write', idempotency: idem } as any);
}
for (const [agent, tool] of [['pay_agent', 'pay'], ['unsafe_agent', 'pay_unsafe']]) {
  await client.createAgent({ name: agent, model: 'scripted', tools: ['lookup', tool], instructions: 'bench', max_steps: 10 } as any);
}
const scripts = Object.fromEntries(['pay_agent', 'unsafe_agent'].map((a) => [a, (c: any) => {
  const id = Number(String(c.input).match(/\d+/)![0]);
  const tool = a === 'pay_agent' ? 'pay' : 'pay_unsafe';
  if (!c.done('lookup')) return { toolCalls: [{ name: 'lookup', args: { id } }] };
  const last = c.last(tool);
  if (!last) return { toolCalls: [{ name: tool, args: { id } }] };
  return { final: { answer: last.status === 'committed' ? 'paid' : `not paid: ${last.message ?? last.status}` } };
}]));

// the external system: every call, with the idempotency key it carried
const log: { tool: string; id: number; key: string }[] = [];
let crashes = 0;
const adapter: ToolAdapter = {
  async execute(tool, args, { idempotencyKey }) {
    log.push({ tool: tool.name, id: Number(args.id), key: idempotencyKey });
    if (Math.random() < P) { crashes++; throw new ExecutorCrash('injected crash after the side effect'); }
    return { ok: true, result: { paid: args.id } };
  },
};
const mk = (id: string) => new Executor({ db: client.db, id, model: new ScriptedModel(scripts), adapters: { http: adapter },
  leaseSeconds: LEASE, pollMs: 20, memoryWorker: false, streaming: false });
const exs = [mk('ex-1'), mk('ex-2')];

const ids: Record<string, string[]> = { pay_agent: [], unsafe_agent: [] };
for (let i = 0; i < N; i++) {
  ids.pay_agent.push(await client.run('pay_agent', `pay ${i}`, { memory: 'off' }));
  ids.unsafe_agent.push(await client.run('unsafe_agent', `pay ${i}`, { memory: 'off' }));
}
const t0 = now();
exs.forEach((e) => e.start());
for (;;) {
  const left = (await client.sql(`SELECT count(*)::int AS n FROM agentsql.runs WHERE status NOT IN ('succeeded','failed','cancelled','timed_out')`)).rows[0].n;
  if (!left) break;
  await new Promise((r) => setTimeout(r, 100));
}
const secs = (now() - t0) / 1000;
await Promise.all(exs.map((e) => e.stop()));

const out: any = { n_per_agent: N, crash_probability: P, lease_seconds: LEASE, seconds: round(secs), crashes };
for (const agent of ['pay_agent', 'unsafe_agent']) {
  const rows = (await client.sql(`SELECT r.run_id, r.status, r.output, r.attempt, extract(epoch FROM r.ended_at - r.created_at) AS secs,
      (SELECT count(*) FROM agentsql.steps s WHERE s.run_id = r.run_id AND s.tool_name LIKE 'pay%')::int AS pay_steps,
      (SELECT s.error->>'code' FROM agentsql.steps s WHERE s.run_id = r.run_id AND s.tool_name LIKE 'pay%' ORDER BY seq DESC LIMIT 1) AS code
    FROM agentsql.runs r WHERE r.agent_name = $1`, [agent])).rows;
  const tool = agent === 'pay_agent' ? 'pay' : 'pay_unsafe';
  const mine = log.filter((l) => l.tool === tool);
  const perId = new Map<number, { calls: number; keys: Set<string> }>();
  for (const l of mine) { const e = perId.get(l.id) ?? { calls: 0, keys: new Set() }; e.calls++; e.keys.add(l.key); perId.set(l.id, e); }
  const vals = [...perId.values()];
  out[agent] = {
    succeeded: rows.filter((r: any) => r.status === 'succeeded').length,
    paid_answers: rows.filter((r: any) => r.output?.answer === 'paid').length,
    uncertain_outcome: rows.filter((r: any) => r.code === 'AS501').length,
    external_calls: mine.length,
    runs_with_calls: perId.size,
    runs_called_more_than_once: vals.filter((v) => v.calls > 1).length,
    runs_with_more_than_one_key: vals.filter((v) => v.keys.size > 1).length,   // a payment API deduplicating by key applies each run once iff this is 0
    runs_taken_over: rows.filter((r: any) => Number(r.attempt) > 1).length,
    completion_secs: stats(rows.map((r: any) => Number(r.secs))),
  };
}
save('e3-crash', out);
await client.close();
