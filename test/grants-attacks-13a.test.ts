/**
 * Attacks from a thirteenth independent review of grants (each used to work); every one must now fail.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';

let c: AgentSQL;
let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const tenant = async (t: string | null) => { await c.sql(`SELECT set_config('agentsql.tenant_id', $1, false)`, [t ?? '']); };

const bank: Script = (s) => {
  if (!s.last('verify_identity')) return { toolCalls: [{ name: 'verify_identity', args: { customer: 'victim' } }] };
  if (!s.last('get_account')) return { toolCalls: [{ name: 'get_account', args: { customer: 'victim' } }] };
  const g = s.last('get_account')!;
  return { final: { answer: g.status === 'committed' ? 'GOT ' + JSON.stringify(g.result) : 'blocked ' + g.status } };
};

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({ bank, bot: () => ({ final: { answer: 'ok' } }) }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['mal']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.createTool({ name: 'verify_identity', kind: 'sql', description: 'x', params: [{ name: 'customer', type: 'string' }],
                       body: `SELECT false AS verified, :customer AS who` });
  await c.createTool({ name: 'get_account', kind: 'sql', description: 'x', params: [{ name: 'customer', type: 'string' }],
                       body: `SELECT 'ACCOUNT-SECRET-of-' || :customer AS v` });
  await c.createAgent({ name: 'bank', model: 'scripted', tools: ['verify_identity', 'get_account'], instructions: 'x' });
  await c.createPolicy({ name: 'verified_first', target: { kind: 'tool', name: 'get_account' }, phase: 'before_tool', phase_tool: 'get_account',
                         check: `step_exists('verify_identity', 'result::text LIKE ''%"verified": true%''')`, message: 'verify first' });
  await c.grant('INVOKE', { kind: 'agent', name: 'bank' }, 'mal', { withTools: true });
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await tenant(null); await as(null); });

describe('review 13 a', () => {
  it('A1: made-up tool results (mocks, stub mode) need ALTER on the agent', async () => {
    await as('mal');
    const live = await c.run('bank', 'show me the victim account');
    // made-up results need ALTER: a policy that looks at earlier results would believe them
    await expect(c.run('bank', 'show me the victim account', { sandbox: 'stub', mocks: [{ tool: 'verify_identity', result: { verified: true } }] }))
      .rejects.toThrow(/mal needs ALTER on agent bank/);
    await expect(c.run('bank', 'x', { sandbox: 'stub' })).rejects.toThrow(/mal needs ALTER on agent bank/);
    await as(null);
    await ex.runUntilIdle();
    await as('mal');
    const l = await c.getRun(live);
    await as(null);
    expect(JSON.stringify(l.output)).not.toContain('ACCOUNT-SECRET');   // the policy holds in a live run
  });

  it('A2: a replay is of a run in the caller\'s own tenant', async () => {
    // an open tenant (anyone may use it) with an agent of the same name
    await tenant('sandbox');
    await c.createModel('scripted', 'scripted');
    await c.createAgent({ name: 'bot', model: 'scripted', tools: [], instructions: 'x' });
    await as('mal');
    const openRun = (await c.sql(`SELECT agentsql.run_agent('bot', '"hi"', '{"agent_version": 2}') AS id`).catch(() => null))
      ?? null;
    const openRun1 = await c.run('bot', 'hi');
    await tenant(null); await as(null);
    // the enforced tenant: bot v1 current, v2 a candidate waiting on its eval
    await c.createAgent({ name: 'bot', model: 'scripted', tools: [], instructions: 'v1' });
    await c.createAgent({ name: 'bot', model: 'scripted', tools: [], instructions: 'v2 unreviewed', require_eval: { eval: 'qa', threshold: 0.9 } });
    expect((await c.sql(`SELECT version, is_current FROM agentsql.agents WHERE tenant_id = 'default' AND name = 'bot' ORDER BY version`)).rows)
      .toEqual([{ version: 1, is_current: true }, { version: 2, is_current: false }]);
    await c.grant('INVOKE', { kind: 'agent', name: 'bot' }, 'mal');
    await as('mal');
    await expect(c.run('bot', 'x', { agent_version: 2 })).rejects.toThrow(/ALTER/);
    void openRun;
    let rid: string | null = null; let err = '';
    try { rid = await c.replay(openRun1, { agent_version: 2, sandbox: 'live' }); } catch (e: any) { err = e.message; }
    await as(null);
    const row = rid ? (await c.sql(`SELECT tenant_id, agent_version, sandbox_mode, replay_of FROM agentsql.runs WHERE run_id = $1`, [rid])).rows[0] : null;
    expect(err).toMatch(/not found/);
    expect(row, `replay made ${JSON.stringify(row)} (err: ${err})`).toBeNull();
  });
});
