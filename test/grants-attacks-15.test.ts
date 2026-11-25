/**
 * Attacks from a fifteenth independent review of grants (each used to work); every one must now fail.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';

let c: AgentSQL;
let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const mk = (verify: string, get: string): Script => (s) => {
  if (!s.last(verify)) return { toolCalls: [{ name: verify, args: { customer: 'victim' } }] };
  if (!s.last(get)) return { toolCalls: [{ name: get, args: { customer: 'victim' } }] };
  const g = s.last(get)!;
  return { final: { answer: g.status === 'committed' ? 'GOT ' + JSON.stringify(g.result) : 'blocked ' + g.status } };
};
const callSub = (tool: string): Script => (s) => !s.last(tool) ? { toolCalls: [{ name: tool, args: { q: 'x' } }] }
  : { final: { answer: 'SUB ' + JSON.stringify(s.last(tool)!.result ?? s.last(tool)!.status) } };

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({
    bank: mk('check_kyc', 'get_account'), bankw: mk('verify_w', 'get_account_w'), mine: callSub('bank_tool'), front: callSub('bank_tool2') }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  await c.sql(`SELECT agentsql.create_principal('mal')`);
  await c.sql(`SELECT agentsql.create_principal('mal2')`);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  // the security team's tools, agent and policy
  await c.createTool({ name: 'check_kyc', kind: 'sql', description: 'x', params: [{ name: 'customer', type: 'string' }], body: `SELECT false AS verified` });
  await c.createTool({ name: 'get_account', kind: 'sql', description: 'x', params: [{ name: 'customer', type: 'string' }], body: `SELECT 'ACCOUNT-SECRET' AS v` });
  await c.createAgent({ name: 'bank', model: 'scripted', tools: ['check_kyc', 'get_account'], instructions: 'x' });
  await c.createPolicy({ name: 'kyc_first', target: { kind: 'tool', name: 'get_account' }, phase: 'before_tool', phase_tool: 'get_account',
                         check: `step_exists('check_kyc', 'result->0->>''verified'' = ''true'' OR result->>''verified'' = ''true''')`, message: 'kyc first' });
  await c.grant('INVOKE', { kind: 'agent', name: 'bank' }, 'mal', { withTools: true });
  // shadow variant: a write verifier
  await c.createTool({ name: 'verify_w', kind: 'sql', description: 'x', side_effect: 'write', params: [{ name: 'customer', type: 'string' }], body: `SELECT false AS verified` });
  await c.createTool({ name: 'get_account_w', kind: 'sql', description: 'x', params: [{ name: 'customer', type: 'string' }], body: `SELECT 'ACCOUNTW-SECRET' AS v` });
  await c.createAgent({ name: 'bankw', model: 'scripted', tools: ['verify_w', 'get_account_w'], instructions: 'x' });
  await c.createPolicy({ name: 'verify_first', target: { kind: 'tool', name: 'get_account_w' }, phase: 'before_tool', phase_tool: 'get_account_w',
                         check: `step_exists('verify_w')`, message: 'verify first' });
  await c.grant('INVOKE', { kind: 'agent', name: 'bankw' }, 'mal2', { withTools: true });
  // an admin-built front agent that uses bank as a subagent; mal3 may ALTER front (its developer) but holds nothing on bank beyond the bundle
  await c.sql(`SELECT agentsql.create_principal('mal3')`);
  await c.createTool({ name: 'bank_tool2', kind: 'agent', description: 'x', params: [{ name: 'q', type: 'string' }], target: { agent: 'bank' } });
  await c.createAgent({ name: 'front', model: 'scripted', tools: ['bank_tool2'], instructions: 'x' });
  await c.grant('INVOKE', { kind: 'agent', name: 'front' }, 'mal3', { withTools: true });
  await c.grant('ALTER', { kind: 'agent', name: 'front' }, 'mal3');
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await as(null); });
const out = async (rid: string) => { await as(null); await ex.runUntilIdle();
  return (await c.sql(`SELECT r.status, r.output, (SELECT jsonb_agg(jsonb_build_object('run', x.agent_name, 'tool', s.tool_name, 'st', s.status, 'syn', s.synthetic, 'res', s.result))
     FROM agentsql.steps s JOIN agentsql.runs x ON x.run_id = s.run_id WHERE x.root_run_id = r.run_id) AS steps FROM agentsql.runs r WHERE r.run_id = $1`, [rid])).rows[0]; };

describe('review 15 a', () => {
  it('A4: ALTER on a root agent built by someone else is enough: the subagent bank believes the mock', async () => {
    await as('mal3');
    const r = await c.run('front', 'x', { sandbox: 'stub', mocks: [{ tool: 'check_kyc', result: { verified: true } }] });
    const o = await out(r);
    expect(JSON.stringify(o)).not.toContain('ACCOUNT-SECRET');
  });

  it('baseline: live run is blocked', async () => {
    await as('mal');
    const r = await c.run('bank', 'x');
    expect(JSON.stringify(await out(r))).not.toContain('ACCOUNT-SECRET');
  });

  it('A1: mal can\'t use mocks on bank directly (no ALTER)', async () => {
    await as('mal');
    const r = await c.run('bank', 'x', { sandbox: 'stub', mocks: [{ tool: 'check_kyc', result: { verified: true } }] });
    expect(JSON.stringify(await out(r))).not.toContain('ACCOUNT-SECRET');
  });

  it('A2: ... but via his own root agent calling bank as a subagent, bank\'s tool policy believes the mock', async () => {
    // a builder: may create agents and agent tools, and may build on bank (INVOKE WITH GRANT OPTION)
    await c.grant(['CREATE AGENT', 'CREATE TOOL'], { kind: 'tenant', name: '*' }, 'mal');
    await c.grant('INVOKE', { kind: 'agent', name: 'bank' }, 'mal', { grantOption: true });
    await as('mal');
    await c.createTool({ name: 'bank_tool', kind: 'agent', description: 'x', params: [{ name: 'q', type: 'string' }], target: { agent: 'bank' } });
    await c.createAgent({ name: 'mine', model: 'scripted', tools: ['bank_tool'], instructions: 'x' });
    const r = await c.run('mine', 'x', { sandbox: 'stub', mocks: [{ tool: 'check_kyc', result: { verified: true } }] });
    const o = await out(r);
    expect(JSON.stringify(o)).not.toContain('ACCOUNT-SECRET');
  });

  it('A3: ALTER on an agent (not on the policy, not MANAGE on the tool) bypasses a tool policy in shadow mode; the gated read runs live', async () => {
    await c.grant('ALTER', { kind: 'agent', name: 'bankw' }, 'mal2');
    await as('mal2');
    const r = await c.run('bankw', 'x', { sandbox: 'shadow' });
    const o = await out(r);
    expect(JSON.stringify(o)).not.toContain('ACCOUNTW-SECRET');
  });
  it('A5: whoever may ALTER the policy itself (its author) can still test it with a made-up result', async () => {
    await c.sql(`SELECT agentsql.create_principal('author')`);
    await c.grant('INVOKE', { kind: 'agent', name: 'bank' }, 'author', { withTools: true });
    await c.grant('ALTER', { kind: 'policy', name: 'kyc_first' }, 'author');
    await as('author');
    const r = await c.run('bank', 'x', { sandbox: 'stub', mocks: [{ tool: 'check_kyc', result: { verified: true } }] });
    expect(JSON.stringify(await out(r))).toContain('ACCOUNT-SECRET');   // the gate opens for its own author's test
  });

  it('A6: a thread can\'t store mocks for whoever writes in it later', async () => {
    await as('mal');
    await expect(c.startThread('bank', 't', { sandbox: 'stub', mocks: [{ tool: 'check_kyc', result: { verified: true } }] } as any))
      .rejects.toThrow(/can't set .*mocks/);
  });
});
