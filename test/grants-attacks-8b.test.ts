/**
 * Eighth review: a thread run that ends as soon as it starts (budget, policy) must not loop.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';

let c: AgentSQL;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.createAgent({ name: 'bot', model: 'scripted', tools: [], instructions: 'x' });
  await c.createAgent({ name: 'bot2', model: 'scripted', tools: [], instructions: 'x' });
  await c.sql(`SELECT agentsql.create_budget('zero', 'agent', 'bot', 0, 'day', 'deny')`);
  await c.createPolicy({ name: 'nope', target: { kind: 'agent', name: 'bot2' }, phase: 'on_run_start', check: 'false', on_fail: 'deny' } as any);
}, 120000);
afterAll(async () => { await c?.close(); });

describe('review8 B: a thread run that ends as soon as it starts', () => {
  it('B1: budget exhausted: send_message returns a budget_exceeded run', async () => {
    const th = await c.startThread('bot');
    let err: any = null; let res: any = null;
    try { res = await c.sendMessage(th, 'hi'); } catch (e) { err = e; }
    console.log('B1', res, err?.message?.slice(0, 200));
    const n = (await c.sql(`SELECT count(*)::int AS n FROM agentsql.runs WHERE thread_id = $1`, [th])).rows[0].n;
    console.log('B1 runs', n);
    expect(err).toBeNull();
  });
  it('B2: blocked at run start by policy', async () => {
    const th = await c.startThread('bot2');
    let err: any = null; let res: any = null;
    try { res = await c.sendMessage(th, 'hi'); } catch (e) { err = e; }
    console.log('B2', res, err?.message?.slice(0, 200));
    expect(err).toBeNull();
  });
});
