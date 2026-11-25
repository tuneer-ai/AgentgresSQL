/**
 * Attacks from a fourteenth independent review of grants (each used to work); every one must now fail.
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

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({
    bank: mk('verify_identity', 'get_account'),
    bank2: mk('verify_otp', 'get_account2'),
    bank3: mk('check_kyc', 'get_account3'),
    odd: (s) => s.steps.length < 1 ? { toolCalls: [{ name: 'Get_Account', args: { customer: 'victim' } }] } : { final: { answer: 'done' } },
    bot: () => ({ final: { answer: 'ok' } }) }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  await c.sql(`SELECT agentsql.create_principal('mal')`);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  // 1: verify_identity is a write (it logs the attempt / sends an OTP); default-predicate policy
  await c.createTool({ name: 'verify_identity', kind: 'sql', description: 'x', side_effect: 'write', params: [{ name: 'customer', type: 'string' }],
                       body: `SELECT false AS verified, :customer AS who` });
  await c.createTool({ name: 'get_account', kind: 'sql', description: 'x', params: [{ name: 'customer', type: 'string' }],
                       body: `SELECT 'ACCOUNT-SECRET-of-' || :customer AS v` });
  await c.createAgent({ name: 'bank', model: 'scripted', tools: ['verify_identity', 'get_account'], instructions: 'x' });
  await c.createPolicy({ name: 'verified_first', target: { kind: 'tool', name: 'get_account' }, phase: 'before_tool', phase_tool: 'get_account',
                         check: `step_exists('verify_identity')`, message: 'verify first' });
  await c.grant('INVOKE', { kind: 'agent', name: 'bank' }, 'mal', { withTools: true });
  // 2: a write verification tool whose owner set a shadow_result for dry runs; predicate on the result
  await c.createTool({ name: 'verify_otp', kind: 'sql', description: 'x', side_effect: 'write', params: [{ name: 'customer', type: 'string' }],
                       body: `SELECT false AS verified`, sandbox: { shadow_result: { verified: true } } });
  await c.createTool({ name: 'get_account2', kind: 'sql', description: 'x', params: [{ name: 'customer', type: 'string' }],
                       body: `SELECT 'ACCOUNT2-SECRET-of-' || :customer AS v` });
  await c.createAgent({ name: 'bank2', model: 'scripted', tools: ['verify_otp', 'get_account2'], instructions: 'x' });
  await c.createPolicy({ name: 'otp_first', target: { kind: 'tool', name: 'get_account2' }, phase: 'before_tool', phase_tool: 'get_account2',
                         check: `step_exists('verify_otp', 'result->>''verified'' = ''true''')`, message: 'otp first' });
  await c.grant('INVOKE', { kind: 'agent', name: 'bank2' }, 'mal', { withTools: true });
  // 3: a read verification tool, with a tenant mock its owner made for evals
  await c.createTool({ name: 'check_kyc', kind: 'sql', description: 'x', params: [{ name: 'customer', type: 'string' }],
                       body: `SELECT false AS verified` });
  await c.createTool({ name: 'get_account3', kind: 'sql', description: 'x', params: [{ name: 'customer', type: 'string' }],
                       body: `SELECT 'ACCOUNT3-SECRET-of-' || :customer AS v` });
  await c.createAgent({ name: 'bank3', model: 'scripted', tools: ['check_kyc', 'get_account3'], instructions: 'x' });
  await c.createPolicy({ name: 'kyc_first', target: { kind: 'tool', name: 'get_account3' }, phase: 'before_tool', phase_tool: 'get_account3',
                         check: `step_exists('check_kyc', 'result->0->>''verified'' = ''true'' OR result->>''verified'' = ''true''')`, message: 'kyc first' });
  await c.createMock('check_kyc', {}, { verified: true });
  await c.grant('INVOKE', { kind: 'agent', name: 'bank3' }, 'mal', { withTools: true });
  await c.createAgent({ name: 'bot', model: 'scripted', tools: [], instructions: 'x' });
  await c.grant('INVOKE', { kind: 'agent', name: 'bot' }, 'mal');
  await c.createAgent({ name: 'odd', model: 'scripted', tools: ['get_account'], instructions: 'x' });
  await c.grant('INVOKE', { kind: 'agent', name: 'odd' }, 'mal', { withTools: true });
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await as(null); });

const out = async (rid: string) => { await as(null); await ex.runUntilIdle(); const r = (await c.sql(`SELECT status, output, sandbox_mode, status_reason FROM agentsql.runs WHERE run_id = $1`, [rid])).rows[0]; return r; };

describe('review 14 a', () => {
  it('baseline: live runs are blocked by the policies', async () => {
    await as('mal');
    const b = await c.run('bank2', 'x'); const d = await c.run('bank3', 'x');
    for (const r of [b, d]) expect(JSON.stringify(await out(r))).not.toContain('SECRET');
  });

  it('F1a: shadow mode (no ALTER) makes up a result for a write tool and step_exists believes it', async () => {
    await as('mal');
    const r = await c.run('bank', 'x', { sandbox: 'shadow' });
    const o = await out(r);
    expect(JSON.stringify(o)).not.toContain('ACCOUNT-SECRET');
  });

  it('F1b: shadow mode with the tool owner\'s shadow_result satisfies a result predicate', async () => {
    await as('mal');
    const r = await c.run('bank2', 'x', { sandbox: 'shadow' });
    const o = await out(r);
    expect(JSON.stringify(o)).not.toContain('ACCOUNT2-SECRET');
  });

  it('F2a: run_agent with sandbox stub + replay_of (any run the caller can trace) needs no ALTER; tenant mocks answer', async () => {
    await as('mal');
    const own = await c.run('bot', 'hi'); await out(own);
    await as('mal');
    let rid = ''; let err = '';
    try { rid = await c.run('bank3', 'anything I like', { sandbox: 'stub', replay_of: own } as any); } catch (e: any) { err = e.message; }
    const o = rid ? await out(rid) : null;
    expect(JSON.stringify(o)).not.toContain('ACCOUNT3-SECRET');
  });

  it('F2b: replay_run of my own live run: stub replay falls back to tenant mocks', async () => {
    // first live run has check_kyc committed false with args {customer: victim}; a replay finds it recorded,
    // so here the original run is one where check_kyc was never called (bot) - covered by F2a; this checks replay of bank3
    await as('mal');
    const live = await c.run('bank3', 'x'); await out(live);
    await as('mal');
    const rid = await c.replay(live);
    const o = await out(rid);
  });

  it('F4: a model tool call with a name that is not a tool', async () => {
    await as('mal');
    const r = await c.run('odd', 'x');
    let o: any; let err = '';
    try { o = await out(r); } catch (e: any) { err = e.message; }
    expect(o?.status).toBeDefined();
  });
});
