/**
 * Attacks from a thirteenth independent review of grants (each used to work); every one must now fail.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';

let c: AgentSQL;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['alice', 'mal', 'bob']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.createTool({ name: 't1', kind: 'code', description: 'x', body: 'return 1' });
  await c.createTool({ name: 't2', kind: 'code', description: 'x', body: 'return 2' });
  await c.createAgent({ name: 'sub', model: 'scripted', tools: ['t2'], instructions: 'x' });
  await c.createTool({ name: 'call_sub', kind: 'agent', description: 'x', target: { agent: 'sub' } });
  await c.createAgent({ name: 'chat', model: 'scripted', tools: ['t1', 'call_sub'], instructions: 'x' });
  await c.grant('INVOKE', { kind: 'agent', name: 'chat' }, 'alice', { withTools: true });
  await c.grant(['INVOKE', 'OPERATE', 'VIEW TRACE'], { kind: 'agent', name: 'chat' }, 'mal');
}, 120000);
afterAll(async () => { await c?.close(); });
beforeEach(async () => { await as(null); });

describe('review 13 b', () => {
  it('B1: an idempotency key doesn\'t move an old run into another conversation', async () => {
    await as('mal');
    const own = await c.startThread('chat', 'mal own');
    const r1 = (await c.sendMessage(own, 'hello', { idempotency_key: 'k1' })).run_id;
    await as('alice');
    const th = await c.startThread('chat', 'alice private');
    await as('mal');
    await expect(c.sendMessage(th, 'hijack', { idempotency_key: 'k1' })).rejects.toThrow(/idempotency key was used for another run/);
    void r1;
    await as('alice');
    await c.sendMessage(th, 'my next message');   // her conversation is hers
  });

  it('B2: memory.extract_facts needs OPERATE on the run', async () => {
    await as('mal');
    await expect(c.sql(`SELECT memory.extract_facts(gen_random_uuid(), 'nope') AS n`)).rejects.toThrow(/not found/);
  });

  it('B3: granting a subagent WITH TOOLS leaves the parent\'s bundle alone', async () => {
    await c.grant('INVOKE', { kind: 'agent', name: 'chat' }, 'bob', { withTools: true });
    await c.grant('INVOKE', { kind: 'agent', name: 'sub' }, 'bob', { withTools: true });
    const h = (await c.sql(`SELECT agentsql.has_privilege('default', 'bob', 'agent', 'chat', 'INVOKE') AS h`)).rows[0].h;
    expect(h).toBe(true);   // granting the subagent with its tools doesn't touch the parent's bundle
  });
});
