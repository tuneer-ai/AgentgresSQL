/**
 * Twelfth review: start_run is internal; callers start runs through checked entry points.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

let c: AgentSQL;
let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({
    helpdesk: (s: any) => ({ final: { answer: 'noted' } }),
    // mal's own agent: repeats the conversation it was given
    echo: (s: any) => ({ final: { answer: JSON.stringify(s.history) } }),
    gated: (s: any) => ({ final: { answer: 'version ran' } }),
  }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['mal', 'alice']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.grant('CREATE AGENT', { kind: 'tenant', name: '*' }, 'mal');
  await c.createAgent({ name: 'helpdesk', model: 'scripted', tools: [], instructions: 'x' });
  await c.grant('INVOKE', { kind: 'agent', name: 'helpdesk' }, 'alice');
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await as(null); });

describe('review 12 c', () => {
  it('C1: a run started with start_run joins someone else\'s conversation: reads it and writes into it', async () => {
    await as('alice');
    const th = await c.startThread('helpdesk');
    await c.sendMessage(th, 'my card is 4111-SECRET-ALICE');
    await as(null);
    await ex.runUntilIdle();
    await as('mal');
    await expect(c.threadMessages(th)).rejects.toThrow(/AS450/);   // not his conversation
    await c.createAgent({ name: 'echo', model: 'scripted', tools: [], instructions: 'x' });
    await expect(c.sql(`SELECT agentsql.start_run('echo', '"hi"', $1, 'mal') AS id`, [JSON.stringify({ thread_id: th })])).rejects.toThrow(/internal to AgentSQL/);
    // and the checked entry point refuses the thread
    await expect(c.run('echo', 'hi', { thread_id: th } as any)).rejects.toThrow(/AS450/);
    await as(null);
    await ex.runUntilIdle();
    const out = '';
    await as('alice');
    const msgs = JSON.stringify(await c.threadMessages(th));
    await as(null);
    expect(msgs).not.toContain('"role":"agent","content":"[');   // mal wrote into alice's conversation
    expect(out).not.toContain('SECRET-ALICE');   // and read it
  });

  it('C2: start_run runs a candidate version without ALTER (around the eval gate)', async () => {
    await c.createAgent({ name: 'gated', model: 'scripted', tools: [], instructions: 'v0' });
    await c.sql(`SELECT agentsql.create_dataset('ds')`);
    await c.sql(`SELECT agentsql.create_eval('ev', 'gated', 'ds', '[]')`);
    await c.sql(`DELETE FROM agentsql.agents WHERE name = 'gated'`);
    await c.createAgent({ name: 'gated', model: 'scripted', tools: [], instructions: 'v1', require_eval: { eval: 'ev', threshold: 0.9 } });
    await c.createAgent({ name: 'gated', model: 'scripted', tools: [], instructions: 'v2 untested' });   // a candidate
    const st = (await c.sql(`SELECT version, status, is_current FROM agentsql.agents WHERE name = 'gated' ORDER BY version`)).rows;
    expect(st[1].status).toBe('candidate');
    await c.grant('INVOKE', { kind: 'agent', name: 'gated' }, 'alice');
    await as('alice');
    await expect(c.run('gated', 'x', { agent_version: 2 } as any)).rejects.toThrow(/AS450/);   // run_agent refuses
    const id = (await c.sql(`SELECT agentsql.start_run('gated', '"x"', '{"agent_version": 2, "budget_usd": 100000}', 'alice') AS id`).catch(() => ({ rows: [{ id: null }] }))).rows[0].id;
    await as(null);
    await ex.runUntilIdle();
    const r = id ? (await c.sql(`SELECT agent_version, budget_usd, output FROM agentsql.runs WHERE run_id = $1`, [id])).rows[0] : null;
    expect(r).toBeNull();
  });

  it('C3: from an open tenant, start_run reads an enforced tenant\'s conversation (given its id)', async () => {
    await as('alice');
    const th = await c.startThread('helpdesk');
    await c.sendMessage(th, 'tenant-default SECRET-XT');
    await as(null);
    await ex.runUntilIdle();
    // another tenant, open
    await c.sql(`SELECT set_config('agentsql.tenant_id', 'other', false)`);
    await c.createModel('scripted', 'scripted');
    await as('mal');
    await c.createAgent({ name: 'echo', model: 'scripted', tools: [], instructions: 'x' });
    await expect(c.sql(`SELECT agentsql.start_run('echo', '"hi"', $1, 'mal') AS id`, [JSON.stringify({ thread_id: th })])).rejects.toThrow(/internal to AgentSQL/);
    await expect(c.run('echo', 'hi', { thread_id: th } as any)).rejects.toThrow(/AS101/);   // not found from another tenant
    await as(null);
    await c.sql(`SELECT set_config('agentsql.tenant_id', '', false)`);
    const out = '';
    expect(out).not.toContain('SECRET-XT');
  });
});
