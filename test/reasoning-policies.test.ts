// Tool results as facts, and policies that ask for a proof (docs/design/21-neurosymbolic-reasoning.md §2, §6, §10), run
// through the real gate and executor: the deploy example from end to end.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { openTestDb } from './helpers.js';
import { deployScope, type Reasoning } from './reasoning-helpers.js';

let c: AgentSQL; let r: Reasoning; let health: Record<string, unknown> = {}; const deployed: string[] = []; let made = 0;
const MAPPING = [{ predicate: 'service', value: true }, { predicate: 'depends_on', path: '$.dependencies[*].name', each: true }];
beforeAll(async () => {
  c = await openTestDb(); await c.createModel('scripted', 'scripted'); r = await deployScope(c);
  const tool = (name: string, o: any = {}) => c.createTool({ name, kind: 'function', description: name, side_effect: 'read', params: [{ name: 'name', type: 'string' }], target: { command: 'true' }, ...o });
  await tool('get_service'); await tool('check_health');
  await tool('deploy_service', { side_effect: 'write', idempotency: 'natural', params: [{ name: 'service', type: 'string' }] });
  await c.createAgent({ name: 'shipper', model: 'scripted', instructions: 'x', tools: ['get_service', 'check_health', 'deploy_service'], memory_scope: 'ops', memory_mode: 'read_write', max_steps: 30 } as any);
  await r.rows(`SELECT memory.map_tool('ops', 'get_service', ':name', $1)`, [JSON.stringify(MAPPING)]);
  await r.rows(`SELECT memory.map_tool('ops', 'check_health', ':name', $1)`, [JSON.stringify([{ predicate: 'health_checked', value: true }, { predicate: 'status', path: '$.status' }])]);
  await c.createPolicy({ name: 'deploy_only_when_safe', target: { kind: 'tool', name: 'deploy_service' }, phase: 'before_tool',
    check: `proven('deployable', :service)`, message: 'Deploy only when nothing it depends on is down', rule_scope: 'ops' } as any);
}, 120000);
afterAll(async () => { await c?.close(); });

/** One run of the agent making these calls in turn; returns its tool steps. */
async function calls(list: { name: string; args: any }[], agent = 'shipper', o: { sandbox?: string } = {}) {
  const model = new ScriptedModel({ [agent]: (s: any) => { const n = s.steps.filter((x: any) => x.tool).length; return n < list.length ? { toolCalls: [list[n]] } : { final: { answer: 'done' } }; } });
  const fn = { execute: async (tool: any, args: any) => {
    made++;
    if (tool.name === 'deploy_service') { deployed.push(args.service); return { ok: true as const, result: { ok: true } }; }
    if (tool.name === 'get_service') return { ok: true as const, result: health[`svc:${args.name.toLowerCase()}`] ?? { dependencies: [] } };
    return { ok: true as const, result: health[args.name] ?? { status: 'up' } };
  } };
  const ex = new Executor({ db: c.db, id: 'x', model, adapters: { function: fn as any } });
  const id = await c.run(agent, `go ${Math.random()}`, o.sandbox ? { sandbox: o.sandbox } as any : {});
  await ex.runUntilIdle(60000); await ex.stop();
  return { id, steps: (await r.rows(`SELECT * FROM agentsql.steps WHERE run_id = $1 AND kind = 'tool' ORDER BY seq, group_seq`, [id])) };
}
const why = (s: any) => (s.policy_result ?? []).find((p: any) => p.outcome === 'deny')?.message;

describe('tool results as facts', () => {
  it('become verified facts when the step commits, with the step as their source; EACH replaces the whole set', async () => {
    health = { 'svc:shop': { dependencies: [{ name: 'Cart' }, { name: 'Search' }] } };
    const { steps } = await calls([{ name: 'get_service', args: { name: 'Shop' } }]);
    expect((await r.prove('depends_on', 'shop')).map((x) => [x.claim, x.trust])).toEqual([['depends_on(shop, cart)', 'verified'], ['depends_on(shop, search)', 'verified']]);
    expect((await r.prove('service', 'shop'))[0].proof).toMatch(/^service\(shop\)  verified fact from get_service, run [0-9a-f]{8}/);
    expect((await r.rows(`SELECT source_step_id FROM memory.facts WHERE rule_pred = 'service' AND rule_subj = 'shop'`))[0].source_step_id).toBe(steps[0].step_id);
    health['svc:shop'] = { dependencies: [{ name: 'Search' }] };
    await calls([{ name: 'get_service', args: { name: 'Shop' } }]);
    expect((await r.prove('depends_on', 'shop')).map((x) => x.claim)).toEqual(['depends_on(shop, search)']);
    health['svc:shop'] = { dependencies: [] };
    await calls([{ name: 'get_service', args: { name: 'Shop' } }]);
    expect((await r.prove('depends_on', 'shop'))[0].verdict).toBe('unknown');
  });
  it("a result it can't read saves nothing, doesn't fail the step, and puts what was known out of date", async () => {
    health = { edge: { status: 'up' } };
    await calls([{ name: 'check_health', args: { name: 'edge' } }]);
    expect((await r.prove('status', 'edge', 'up'))[0].verdict).toBe('proven');
    health.edge = { status: 'on fire' };
    const { steps } = await calls([{ name: 'check_health', args: { name: 'edge' } }]);
    expect(steps[0].status).toBe('committed');
    expect((await r.prove('status', 'edge', 'up'))[0]).toMatchObject({ verdict: 'unknown', trust: 'expired' });
    expect((await r.prove('health_checked', 'edge'))[0].verdict).toBe('unknown');
    expect((await r.problems()).find((p) => p.kind === 'result not read')).toMatchObject({ about: 'check_health of edge', detail: expect.stringContaining('status is one of up, down') });
    health.edge = { status: 'down' };
    await calls([{ name: 'check_health', args: { name: 'edge' } }]);
    expect((await r.prove('status', 'edge', 'down'))[0].verdict).toBe('proven');
    expect((await r.problems()).filter((p) => p.kind === 'result not read')).toEqual([]);
  });
  it('an empty result says nothing, and a made-up one is no fact', async () => {
    health = { ghost: [] as any };
    await calls([{ name: 'check_health', args: { name: 'ghost' } }]);
    expect((await r.prove('health_checked', 'ghost'))[0].verdict).toBe('unknown');
    await r.rows(`SELECT agentsql.create_mock('check_health', '{"name": "mocked"}', '{"status": "up"}')`);
    const { steps } = await calls([{ name: 'check_health', args: { name: 'mocked' } }], 'shipper', { sandbox: 'stub' });
    expect(steps[0]).toMatchObject({ status: 'committed', synthetic: true });
    expect((await r.prove('health_checked', 'mocked'))[0].verdict).toBe('unknown');
  });
  it('refuses mappings that could not work', async () => {
    const map = (tool: string, subject: string, fields: any) => r.rows(`SELECT memory.map_tool('ops', $1, $2, $3)`, [tool, subject, JSON.stringify(fields)]);
    await expect(map('deploy_service', ':service', [{ predicate: 'service', value: true }])).rejects.toThrow(/only a tool that reads/);
    await expect(map('get_service', ':nme', [{ predicate: 'service', value: true }])).rejects.toThrow(/no parameter nme/);
    await expect(map('get_service', ':name', [{ predicate: 'shiny', value: true }])).rejects.toThrow(/isn't a declared predicate/);
    await expect(map('get_service', ':name', [{ predicate: 'status', path: '$.x', each: true }])).rejects.toThrow(/EACH is for a MANY/);
    await expect(map('get_service', ':name', [{ predicate: 'status', path: 'status of it' }])).rejects.toThrow(/isn't a JSON path/);
    await expect(map('get_service', ':name', [{ predicate: 'status', value: 'sideways' }])).rejects.toThrow(/one of up, down/);
  });
  it('a tool whose facts are out of date is called again, not answered from earlier in the run', async () => {
    await r.predicate('pinged', { subject: 'service', fresh_for: '1 millisecond' });
    await c.createTool({ name: 'ping', kind: 'function', description: 'x', side_effect: 'read', params: [{ name: 'name', type: 'string' }], target: { command: 'true' } } as any);
    await c.createAgent({ name: 'pinger', model: 'scripted', instructions: 'x', tools: ['ping', 'get_service'], memory_scope: 'ops' } as any);
    const twice = async () => { made = 0; await calls([{ name: 'ping', args: { name: 'z' } }, { name: 'ping', args: { name: 'z' } }], 'pinger'); return made; };
    expect(await twice()).toBe(1);
    await r.rows(`SELECT memory.map_tool('ops', 'ping', ':name', '[{"predicate": "pinged", "value": true}]')`);
    expect(await twice()).toBe(2);
  });
});

describe('policies that ask for a proof', () => {
  it('the deploy example: unchecked is refused with what is missing, checked and healthy goes through, a dependency down stops it', async () => {
    health = { 'svc:checkout': { dependencies: [{ name: 'payments' }] }, 'svc:payments': { dependencies: [{ name: 'ledger' }] } };
    const deploy = { name: 'deploy_service', args: { service: 'checkout' } };
    let { steps } = await calls([deploy]);
    expect(steps[0].status).toBe('blocked');
    expect(why(steps[0])).toBe('Deploy only when nothing it depends on is down. nothing says service(checkout) (get_service reports it)');
    const get = (name: string) => ({ name: 'get_service', args: { name } }); const check = (name: string) => ({ name: 'check_health', args: { name } });
    ({ steps } = await calls([get('checkout'), get('payments'), deploy, check('ledger'), check('checkout'), deploy]));
    expect(why(steps[2])).toContain('nothing says health_checked(checkout) (check_health reports it)');
    expect(steps[5].status).toBe('committed'); expect(deployed).toEqual(['checkout']);
    health.ledger = { status: 'down' };
    ({ steps } = await calls([check('ledger'), check('checkout'), deploy]));
    expect(steps[2].status).toBe('blocked'); expect(why(steps[2])).toContain('at_risk(checkout) holds'); expect(deployed).toEqual(['checkout']);
  });
  it('keeps the proof behind each decision, and SHOW WHY shows it', async () => {
    const [ok] = await r.rows(`SELECT * FROM agentsql.steps WHERE tool_name = 'deploy_service' AND status = 'committed'`);
    const pass = ok.policy_result.find((p: any) => p.policy === 'deploy_only_when_safe');
    expect(pass.proofs).toHaveLength(1);
    const p = (await r.rows(`SELECT * FROM memory.show_proof($1)`, [pass.proofs[0]]))[0];
    expect(p).toMatchObject({ claim: 'deployable(checkout)', verdict: 'proven', used_for: 'policy', policy: 'deploy_only_when_safe' });
    expect(p.proof).toContain('nothing says at_risk(checkout)');
    const w = await r.rows(`SELECT proof FROM memory.why(memory.graph_node('step', $1))`, [ok.step_id]);
    expect(w[0].proof).toBe(p.proof);
  });
  it('fails closed when the rules can\'t be run', async () => {
    await c.sql(`UPDATE memory.scopes SET options = '{"max_derived": 1}' WHERE name = 'ops'`);
    await r.fact('zig', 'depends_on', 'zag');
    const { steps } = await calls([{ name: 'deploy_service', args: { service: 'checkout' } }]);
    expect(steps[0].status).toBe('blocked'); expect(why(steps[0])).toMatch(/policy_error.*can't be run, so nothing is proven/);
    await c.sql(`UPDATE memory.scopes SET options = '{}' WHERE name = 'ops'`); await r.fact('zig', 'depends_on', 'zog');
  });
  it('needs USING RULES IN, and may not allow because something is not proven', async () => {
    const policy = (check: string, o: any = {}) => c.createPolicy({ name: 'p', target: { kind: 'tool', name: 'deploy_service' }, phase: 'before_tool', check, ...o } as any);
    await expect(policy(`proven('deployable', :service)`)).rejects.toThrow(/needs USING RULES IN/);
    await expect(policy(`true`, { rule_scope: 'nowhere' })).rejects.toThrow(/no memory scope/);
    for (const check of [`NOT proven('at_risk', :service)`, `not (proven('at_risk', :service))`, `proven('at_risk', :service) = false`, `proven('at_risk', :service) IS NOT TRUE`]) {
      await expect(policy(check, { rule_scope: 'ops' }), check).rejects.toThrow(/can't allow because something isn't proven/);
    }
    await expect(r.rows(`SELECT agentsql.proven('service', 'checkout')`)).rejects.toThrow(/works in a policy/);
  });
  it('policy tests bring their own facts, and guard the rules the policy rests on', async () => {
    const facts = "service('a'), health_checked('a'), depends_on('a', 'b')";
    await c.createPolicyTest('deploy_only_when_safe', { args: { service: 'a' }, facts }, 'pass');
    await c.createPolicyTest('deploy_only_when_safe', { args: { service: 'a' }, facts: `${facts}, status('b', 'down')` }, 'fail');
    await c.createPolicyTest('deploy_only_when_safe', { args: { service: 'a' } }, 'fail');
    expect((await r.rows(`SELECT agentsql.test_policies('deploy_only_when_safe') AS t`))[0].t).toMatchObject({ tests: 3, passed: true });
    await expect(r.rule('can_deploy', 'deployable(X) :- service(X)')).rejects.toThrow(/fails a test of policy deploy_only_when_safe/);
    await expect(r.rule('risk_from_dependency', "at_risk(X) :- status(X, 'down')")).rejects.toThrow(/fails a test of policy deploy_only_when_safe/);
    await expect(r.rows(`SELECT memory.drop_rule('ops', 'needs_direct')`)).rejects.toThrow(/policy deploy_only_when_safe rests on rule needs_direct/);
    expect((await r.rows(`SELECT count(*)::int AS n FROM memory.derived d WHERE NOT EXISTS (SELECT 1 FROM memory.rules_state s WHERE s.set_id = d.set_id)`))[0].n).toBe(0);
  });
  it('can ask for approval instead, with the reason', async () => {
    await c.createTool({ name: 'restart_service', kind: 'function', description: 'x', side_effect: 'write', idempotency: 'natural', params: [{ name: 'service', type: 'string' }], target: { command: 'true' } } as any);
    await c.createAgent({ name: 'restarter', model: 'scripted', instructions: 'x', tools: ['restart_service'] } as any);
    await c.createPolicy({ name: 'restart_when_safe', target: { kind: 'tool', name: 'restart_service' }, phase: 'before_tool', check: `proven('deployable', :service)`, on_fail: 'require_approval', rule_scope: 'ops' } as any);
    const { steps } = await calls([{ name: 'restart_service', args: { service: 'nova' } }], 'restarter');
    expect(steps[0].status).toBe('awaiting_approval');
    expect((await r.rows(`SELECT request->>'policy_message' AS m, request->>'message' AS msg FROM agentsql.approvals WHERE step_id = $1`, [steps[0].step_id]))[0].msg).toContain('nothing says service(nova)');
  });
});
