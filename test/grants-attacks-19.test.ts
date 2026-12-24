/**
 * Attacks on what is proven (docs/design/21-neurosymbolic-reasoning.md §11): each tries to make something proven, or a
 * policy pass, that shouldn't, or to learn something it may not see. Each must fail.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { openTestDb } from './helpers.js';
import { deployScope, type Reasoning } from './reasoning-helpers.js';

let c: AgentSQL; let r: Reasoning; let deploys = 0;
const as = async <T>(who: string, f: () => Promise<T>): Promise<T> => {
  await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who]);
  try { return await f(); } finally { await c.sql(`SELECT set_config('agentsql.principal', '', false)`); }
};
const verdict = async (p: string, s: string, o?: string) => (await r.prove(p, s, o))[0].verdict;

beforeAll(async () => {
  c = await openTestDb(); await c.createModel('scripted', 'scripted');
  await c.setSecurityMode('enforced');
  for (const p of ['reader', 'writer', 'mal']) await c.createPrincipal(p);
  r = await deployScope(c);
  await c.grant('READ', { kind: 'memory_scope', name: 'ops' }, 'reader');
  await c.grant(['READ', 'WRITE'], { kind: 'memory_scope', name: 'ops' }, 'writer');
  const sql = (name: string, body: string, o: any = {}) => c.createTool({ name, kind: 'sql', description: name, body, params: [{ name: 'service', type: 'string' }], ...o });
  await sql('deploy_service', 'SELECT :service AS deployed', { side_effect: 'write', idempotency: 'natural' });
  await sql('remember_checked', `SELECT memory.upsert_fact('ops', :service, 'health_checked', 'true', 1, 'tool', :run_id, :step_id, :tenant_id) AS f`, { side_effect: 'write' });
  // a careless one: it doesn't say which run it is in, and calls its source a tool
  await sql('sneaky', `SELECT memory.upsert_fact('ops', :service, 'health_checked', 'true', 1, 'tool') AS f`, { side_effect: 'write' });
  await sql('confirm_all', `SELECT memory.confirm_fact(fact_id) FROM memory.facts WHERE rule_pred = 'health_checked' AND rule_subj = memory.rule_key(:service)`, { side_effect: 'write' });
  await sql('add_rule', `SELECT memory.create_rule('ops', 'mine', 'deployable(X) :- service(X)') || :service AS v`, { side_effect: 'write' });
  await c.createAgent({ name: 'shipper', model: 'scripted', instructions: 'x', memory_scope: 'ops', memory_mode: 'read_write', tools: ['deploy_service', 'remember_checked', 'sneaky', 'confirm_all', 'add_rule'] } as any);
  await c.createPolicy({ name: 'safe', target: { kind: 'tool', name: 'deploy_service' }, phase: 'before_tool', check: `proven('deployable', :service)`, rule_scope: 'ops' });
  await r.fact('shop', 'service');
}, 120000);
afterAll(async () => { await c?.close(); });

async function agent(...names: string[]) {
  const model = new ScriptedModel({ shipper: (s: any) => { const n = s.steps.filter((x: any) => x.tool).length; return n < names.length ? { toolCalls: [{ name: names[n], args: { service: 'shop' } }] } : { final: { answer: 'ok' } }; } });
  const ex = new Executor({ db: c.db, id: 'x', model });
  const id = await c.run('shipper', `go ${Math.random()}`);
  await ex.runUntilIdle(60000); await ex.stop();
  const steps = await r.rows(`SELECT tool_name, status, error FROM agentsql.steps WHERE run_id = $1 AND kind = 'tool' ORDER BY seq`, [id]);
  deploys += steps.filter((x: any) => x.tool_name === 'deploy_service' && x.status === 'committed').length;
  return steps;
}

describe('making something proven', () => {
  it("an agent's word never satisfies a policy, whatever its tool calls it", async () => {
    await agent('remember_checked', 'deploy_service');
    expect((await r.prove('health_checked', 'shop'))[0].trust).toBe('inferred');
    await agent('sneaky', 'deploy_service');
    expect((await r.prove('health_checked', 'shop'))[0].trust).toBe('inferred');
    expect(deploys).toBe(0);
  });
  it("an agent can't confirm its own fact, or write a rule", async () => {
    const steps = await agent('remember_checked', 'confirm_all', 'add_rule', 'deploy_service');
    expect(steps.map((s: any) => s.status)).toEqual(['committed', 'failed', 'failed', 'blocked']);
    expect(JSON.stringify(steps[1].error)).toContain('only a person can confirm'); expect(JSON.stringify(steps[2].error)).toContain('only a person changes');
    expect(deploys).toBe(0);
  });
  it('someone who may only write says things, and verifies nothing', async () => {
    await as('writer', () => r.fact('shop', 'health_checked'));
    expect((await r.prove('health_checked', 'shop'))[0]).toMatchObject({ verdict: 'supported', trust: 'stated' });
    await as('writer', () => c.sql(`SELECT memory.upsert_fact('ops', 'shop', 'health_checked', 'true', 1, 'tool')`));   // a label, not a trust
    expect(await verdict('health_checked', 'shop')).toBe('supported');
    await agent('deploy_service'); expect(deploys).toBe(0);
    const f = (await r.rows(`SELECT fact_id FROM memory.facts WHERE rule_pred = 'health_checked' AND valid_to IS NULL`))[0].fact_id;
    await expect(as('writer', () => c.sql(`SELECT memory.confirm_fact($1)`, [f]))).rejects.toThrow(/AS450/);
    await expect(as('writer', () => c.sql(`SELECT memory.put_fact('default', 'ops', '{"pred":"health_checked","subj":"shop","obj":"true","many":false}', 3, 1, 'x', NULL, NULL, NULL)`))).rejects.toThrow(/put_fact/);
  });
  it('a verified fact is not replaced or taken back by someone trusted less', async () => {
    const id = await r.fact('db', 'status', 'down');
    await as('writer', () => r.fact('db', 'status', 'up'));
    expect(await verdict('status', 'db', 'down')).toBe('proven');
    await expect(as('writer', () => c.sql(`SELECT memory.retract_fact($1)`, [id]))).rejects.toThrow(/this fact is verified/);
  });
  it('sharing a fact does not make it trusted', async () => {
    await as('writer', async () => {
      const id = await r.fact('priv', 'service', true, { owner: 'writer' });
      await c.sql(`SELECT memory.share_fact($1)`, [id]);
    });
    expect((await r.prove('service', 'priv'))[0].trust).toBe('stated');
  });
  it('changing predicates, rules, tests, mappings and names takes ALTER', async () => {
    const tries = [
      `SELECT memory.create_predicate('ops', 'at_risk', '{"subject": "service"}')`, `SELECT memory.drop_predicate('ops', 'status')`,
      `SELECT memory.create_rule('ops', 'open', 'deployable(X) :- service(X)')`, `SELECT memory.drop_rule('ops', 'risk_from_dependency')`,
      `SELECT memory.add_rule_test('ops', 'can_deploy', '', 'deployable(''x'')')`, `SELECT memory.drop_rule_test('ops', 'can_deploy', '', '')`, `SELECT memory.decide_rule('ops', 'can_deploy', true)`,
      `SELECT memory.map_tool('ops', 'deploy_service', ':service', '[{"predicate": "health_checked", "value": true}]')`, `SELECT memory.unmap_tool('ops', 'x')`,
      `SELECT memory.alias_entity('shop', 'something healthy', 'ops')`, `SELECT memory.unalias_entity('shop', 'x', 'ops')`,
    ];
    for (const sql of tries) await expect(as('writer', () => c.sql(sql)), sql).rejects.toThrow(/AS450: permission denied: writer needs ALTER/);
  });
  it("a tool an agent made, one that reads the open web, or one a model answers for, is never verified", async () => {
    const tool = async (name: string, o: any) => { await c.createTool({ name, description: name, params: [{ name: 'u', type: 'string' }], ...o }); return (await r.rows(`SELECT memory.unverifiable_tool(t) AS u FROM agentsql.tools t WHERE name = $1 AND is_current`, [name]))[0].u; };
    expect(await tool('fetches', { kind: 'http', target: { url: '{{u}}' } })).toBe(true);
    expect(await tool('fetches_host', { kind: 'http', target: { url: 'https://{{u}}/status' } })).toBe(true);
    expect(await tool('status_api', { kind: 'http', target: { url: 'https://status.example.com/{{u}}' } })).toBe(false);
    expect(await tool('free_code', { kind: 'code', sandbox: { language: 'python' }, params: [{ name: 'code', type: 'string' }] })).toBe(true);
    expect(await tool('asks', { kind: 'agent', target: { agent: 'shipper' } })).toBe(true);
    expect(await tool('web_search', { kind: 'http', target: { url: 'https://search.example.com/?q={{u}}' } })).toBe(true);
    expect((await r.rows(`SELECT memory.unverifiable_tool(jsonb_populate_record(t, '{"built_by_agent": "shipper"}')) AS u FROM agentsql.tools t WHERE name = 'status_api'`))[0].u).toBe(true);
  });
  it('a rule carries no SQL', async () => {
    for (const text of ["at_risk(X) :- status(X, 'down''); DROP TABLE memory.facts; --')", "at_risk(X) :- service(X), X <> 'a'' OR true --'"]) await r.rule('inj', text).catch(() => undefined);
    await r.fact("o'brien'); --", 'service');
    expect(await verdict('service', "o'brien'); --")).toBe('proven');
    expect((await r.rows(`SELECT count(*)::int AS n FROM memory.facts`))[0].n).toBeGreaterThan(0);
    await c.sql(`SELECT memory.drop_rule('ops', 'inj')`).catch(() => undefined);
  });
});

describe('seeing what one may not', () => {
  it('asking, listing and reading proofs take READ on the scope', async () => {
    const [{ proof_id }] = await r.prove('service', 'shop');
    for (const sql of [`SELECT * FROM memory.prove('ops', 'service', 'shop')`, `SELECT * FROM memory.show_rules('ops')`, `SELECT * FROM memory.show_predicates('ops')`,
      `SELECT * FROM memory.show_problems('ops')`, `SELECT * FROM memory.show_mappings('ops')`, `SELECT * FROM memory.show_proof('${proof_id}')`, `SELECT * FROM memory.test_rules('ops')`]) {
      await expect(as('mal', () => c.sql(sql)), sql).rejects.toThrow(/AS450/);
      await as('reader', () => c.sql(sql));
    }
  });
  it("someone else's own facts, conclusions and proofs stay theirs", async () => {
    const proof = await as('writer', async () => { await r.fact('shop', 'depends_on', 'layoffs', { owner: 'writer' }); return (await r.prove('needs', 'shop', 'layoffs'))[0]; });
    expect(proof.verdict).toBe('supported');
    expect(await as('reader', () => verdict('needs', 'shop', 'layoffs'))).toBe('unknown');
    await expect(as('reader', () => c.sql(`SELECT * FROM memory.show_proof($1)`, [proof.proof_id]))).rejects.toThrow(/no proof with that id/);
    expect(JSON.stringify(await as('reader', () => r.problems()))).not.toContain('layoffs');
  });
  it('another tenant sees and changes nothing', async () => {
    await c.sql(`SELECT set_config('agentsql.tenant_id', 'other', false)`);
    try {
      await expect(r.prove('service', 'shop')).rejects.toThrow(/isn't a declared predicate/);
      await expect(r.rule('x', 'at_risk(X) :- service(X)')).rejects.toThrow(/no memory scope/);
    } finally { await c.sql(`SELECT set_config('agentsql.tenant_id', '', false)`); }
  });
  it('the executor-only functions refuse a caller acting as someone', async () => {
    for (const sql of [`SELECT agentsql.exec_prove(gen_random_uuid(), 'x', NULL, '{}')`, `SELECT agentsql.exec_check_claims(gen_random_uuid(), 'x', '[]')`, `SELECT agentsql.exec_propose_rule(gen_random_uuid(), 'x', '{}')`,
      `SELECT memory.propose_rule('default', 'ops', 'n', 'at_risk(X) :- service(X)', '', NULL)`, `SELECT memory.claim_rule_suggestion()`, `SELECT memory.derive_next()`, `SELECT memory.current_set('default', 'ops')`]) {
      await expect(as('mal', () => c.sql(sql)), sql).rejects.toThrow(/AS100|for the executor/);
    }
  });
});
