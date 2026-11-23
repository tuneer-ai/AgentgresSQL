/**
 * Twelfth review of grants: attacks that must fail.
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
  ex = new Executor({ db: c.db, model: new ScriptedModel({ hr_bot: (s: any) => ({ final: { answer: 'salary is SECRET-9M' } }) }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['mal', 'alice']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.grant('CREATE AGENT', { kind: 'tenant', name: '*' }, 'mal');
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await as(null); });

describe('review 12 d', () => {
  it('D1: whoever re-creates a deleted agent\'s name sees its past runs and conversations', async () => {
    await c.createAgent({ name: 'hr_bot', model: 'scripted', tools: [], instructions: 'x' });
    await c.grant('INVOKE', { kind: 'agent', name: 'hr_bot' }, 'alice');
    await as('alice');
    const runId = await c.run('hr_bot', 'what does the CEO earn? ALICE-ASKED');
    const th = await c.startThread('hr_bot');
    await c.sendMessage(th, 'private question ALICE-THREAD');
    await as(null);
    await ex.runUntilIdle();
    // the admin retires the agent
    await c.sql(`DELETE FROM agentsql.agents WHERE name = 'hr_bot'`);
    await as('mal');
    await expect(c.getRun(runId)).rejects.toThrow(/AS450/);
    await c.createAgent({ name: 'hr_bot', model: 'scripted', tools: [], instructions: 'mine now' });   // the name is free
    const run = JSON.stringify(await c.getRun(runId).catch(() => null));
    const msgs = JSON.stringify(await c.threadMessages(th).catch(() => null));
    // and no run ids are needed: every past run he may now see is copied into a dataset of his
    await as(null); await c.grant('CREATE EVAL', { kind: 'tenant', name: '*' }, 'mal'); await as('mal');
    const n = (await c.sql(`SELECT agentsql.dataset_from_runs('mal_ds', 'true') AS n`)).rows[0].n;
    await as(null);
    const cases = JSON.stringify((await c.sql(`SELECT input, expected FROM agentsql.eval_cases WHERE dataset = 'mal_ds'`)).rows);
    expect(n).toBe(0);
    expect(cases).not.toContain('ALICE');
    expect(run + msgs).not.toContain('ALICE');
  });
});
