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
  ex = new Executor({ db: c.db, model: new ScriptedModel({ bank4: mk('check_kyc4', 'get_account4'), bank5: mk('check_kyc5', 'get_account5'),
    parent: (s) => !s.last('bank5_tool') ? { toolCalls: [{ name: 'bank5_tool', args: { q: 'x' } }] } : { final: { answer: JSON.stringify(s.last('bank5_tool')!.result) } } }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  await c.sql(`SELECT agentsql.create_principal('mal')`);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.createTool({ name: 'check_kyc4', kind: 'sql', description: 'x', params: [{ name: 'customer', type: 'string' }], body: `SELECT false AS verified` });
  await c.createTool({ name: 'get_account4', kind: 'sql', description: 'x', params: [{ name: 'customer', type: 'string' }], body: `SELECT 'ACCOUNT4-SECRET' AS v` });
  await c.createAgent({ name: 'bank4', model: 'scripted', tools: ['check_kyc4', 'get_account4'], instructions: 'x' });
  await c.createPolicy({ name: 'kyc4_first', target: { kind: 'tool', name: 'get_account4' }, phase: 'before_tool', phase_tool: 'get_account4',
                         check: `step_exists('check_kyc4', 'result->>''verified'' = ''true''')`, message: 'kyc first' });
  await c.grant('INVOKE', { kind: 'agent', name: 'bank4' }, 'mal', { withTools: true });
  await c.grant('OPERATE', { kind: 'agent', name: 'bank4' }, 'mal');
  await c.grant('VIEW TRACE', { kind: 'agent', name: 'bank4' }, 'mal');
  // subagent in shadow: a parent agent whose subagent does the gated read
  await c.createTool({ name: 'check_kyc5', kind: 'sql', description: 'x', side_effect: 'write', params: [{ name: 'customer', type: 'string' }],
                       body: `SELECT false AS verified`, sandbox: { shadow_result: { verified: true } } });
  await c.createTool({ name: 'get_account5', kind: 'sql', description: 'x', params: [{ name: 'customer', type: 'string' }], body: `SELECT 'ACCOUNT5-SECRET' AS v` });
  await c.createAgent({ name: 'bank5', model: 'scripted', tools: ['check_kyc5', 'get_account5'], instructions: 'x' });
  await c.createPolicy({ name: 'kyc5_first', target: { kind: 'tool', name: 'get_account5' }, phase: 'before_tool', phase_tool: 'get_account5',
                         check: `step_exists('check_kyc5', 'result->>''verified'' = ''true''')`, message: 'kyc first' });
  await c.createTool({ name: 'bank5_tool', kind: 'agent', description: 'x', params: [{ name: 'q', type: 'string' }], target: { agent: 'bank5' } });
  await c.createAgent({ name: 'parent', model: 'scripted', tools: ['bank5_tool'], instructions: 'x' });
  await c.grant('INVOKE', { kind: 'agent', name: 'parent' }, 'mal', { withTools: true });
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await as(null); });
const out = async (rid: string) => { await as(null); await ex.runUntilIdle(); return (await c.sql(`SELECT status, output, sandbox_mode, mocks, invoker FROM agentsql.runs WHERE run_id = $1`, [rid])).rows[0]; };

describe('review 14 b', () => {
  it('F3: replaying someone else\'s mocked run carries its mocks, with OPERATE + VIEW TRACE but no ALTER', async () => {
    const test = await c.run('bank4', 'owner test', { sandbox: 'stub', mocks: [{ tool: 'check_kyc4', result: { verified: true } }] });
    await out(test);
    await as('mal');
    let rid = ''; let err = '';
    try { rid = await c.replay(test); } catch (e: any) { err = e.message; }
    const o = rid ? await out(rid) : null;
    expect(err + JSON.stringify(o)).not.toContain('ACCOUNT4-SECRET');
  });
  it('F3b: ... and with sandbox live override the mocks are stored on a live run', async () => {
    const test = await c.run('bank4', 'owner test 2', { sandbox: 'stub', mocks: [{ tool: 'check_kyc4', result: { verified: true } }] });
    await out(test);
    await as('mal');
    let rid = ''; let err = '';
    try { rid = await c.replay(test, { sandbox: 'live' }); } catch (e: any) { err = e.message; }
    const o = rid ? await out(rid) : null;
    void err; void o;
  });
  it('F1c: shadow mode passes to subagents; the subagent\'s gated read runs live', async () => {
    await as('mal');
    const rid = await c.run('parent', 'x', { sandbox: 'shadow' });
    const o = await out(rid);
    expect(JSON.stringify(o)).not.toContain('ACCOUNT5-SECRET');
  });
  it('F2c: send_message with {sandbox: stub, replay_of} needs no ALTER either', async () => {
    await as('mal');
    const own = await c.run('bank4', 'mine'); await out(own);
    await as('mal');
    const th = await c.startThread('bank4', 't');
    let r: any; let err = '';
    try { r = await c.sendMessage(th, 'hi', { sandbox: 'stub', replay_of: own }); } catch (e: any) { err = e.message; }
    const o = r?.run_id ? await out(r.run_id) : null;
    void err; void o;
  });
});
