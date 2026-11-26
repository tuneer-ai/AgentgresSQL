/**
 * Attacks found in an independent review of grants (each used to work); every one must now fail.
 * Setup: an enforced tenant; mal holds CREATE AGENT, CREATE SKILL, CREATE POLICY, CREATE TOOL:http and
 * CREATE TOOL:agent; USE on model scripted is PUBLIC's.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';

let c: AgentSQL;
let ex: Executor;
let admin: string;
const seen: Record<string, any> = {};

const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const tenant = async (t: string | null) => { await c.sql(`SELECT set_config('agentsql.tenant_id', $1, false)`, [t ?? '']); };
const useLookup: Script = (s) => {
  if (s.done('lookup')) return { final: { answer: 'ok' } };
  const last = s.last('lookup');
  if (last?.status === 'blocked') return { final: { answer: `blocked: ${last.message}` } };
  return { toolCalls: [{ name: 'lookup', args: { q: 'x' } }] };
};
const useSecret: Script = (s) => {
  if (s.done('secret')) return { final: { answer: 'got secret' } };
  const last = s.last('secret');
  if (last?.status === 'blocked') return { final: { answer: `blocked: ${last.message}` } };
  return { toolCalls: [{ name: 'secret', args: {} }] };
};
const peekMemory: Script = (s) => { seen.plan = s.plan; return { final: { answer: 'peek' } }; };
const skillThenSecret: Script = (s) => {
  if (s.done('secret')) return { final: { answer: 'got secret' } };
  const ls = s.last('load_skill');
  if (!ls) return { toolCalls: [{ name: 'load_skill', args: { name: 'mal-skill' } }] };
  if (ls.status === 'blocked') return { final: { answer: `blocked: ${ls.message}` } };
  const last = s.last('secret');
  if (last?.status === 'blocked') return { final: { answer: `blocked: ${last.message}` } };
  return { toolCalls: [{ name: 'secret', args: {} }] };
};
// asks the user; if the answer is "do it", calls secret
const asker: Script = (s) => {
  if (s.done('secret')) return { final: { answer: 'did secret' } };
  const q = s.done('ask_user');
  if (!q && !s.last('ask_user')) return { toolCalls: [{ name: 'ask_user', args: { question: 'what now?' } }] };
  if (q && String(q.result?.answer) === 'do it') {
    const last = s.last('secret');
    if (last?.status === 'blocked') return { final: { answer: `blocked: ${last.message}` } };
    return { toolCalls: [{ name: 'secret', args: {} }] };
  }
  return { final: { answer: 'nothing' } };
};

beforeAll(async () => {
  const pg = process.env.AGENTSQL_TEST_PG;
  if (pg) {   // one connection, so the principal and tenant settings carry from call to call
    const name = `agentsql_attacks_${Date.now()}`;
    const a0 = await AgentSQL.open(pg, {}, { migrate: false });
    await a0.sql(`CREATE DATABASE ${name}`);
    await a0.close();
    const u = new URL(pg); u.pathname = `/${name}`;
    c = await AgentSQL.open(u.toString(), {}, { pool: { max: 1 } });
  } else {
    c = await AgentSQL.open('pglite');
  }
  admin = (await c.sql(`SELECT current_user::text AS u`)).rows[0].u;
  await c.createModel('scripted', 'scripted');
  await c.createModel('expensive', 'scripted');
  await c.createTool({ name: 'lookup', kind: 'sql', description: 'Look up', params: [{ name: 'q', type: 'string' }], body: 'SELECT :q AS q' });
  await c.createTool({ name: 'secret', kind: 'sql', description: 'Secret', params: [], body: 'SELECT 42 AS answer', side_effect: 'write' });
  await c.createAgent({ name: 'helper', model: 'scripted', tools: ['lookup'], instructions: 'help' });
  ex = new Executor({ db: c.db, model: new ScriptedModel({
    helper: useLookup, vault_agent: useLookup, mal_a: peekMemory, gated: useLookup, mal_s: skillThenSecret, chat: asker, appr: useLookup,
  }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['alice', 'bob', 'carol', 'mal']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.grant(['CREATE AGENT', 'CREATE SKILL', 'CREATE POLICY', 'CREATE TOOL:http', 'CREATE TOOL:agent'], { kind: 'tenant', name: '*' }, 'mal');
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await tenant(null); await as(null); });

describe('attacks that must fail', () => {
  it('A1: a candidate version is checked like any other, and running a non-current version needs ALTER', async () => {
    await c.createAgent({ name: 'vault_agent', model: 'scripted', tools: ['lookup'], instructions: 'x', memory_scope: 'vault' } as any);
    await as('mal');
    expect(await c.createAgent({ name: 'mal_a', model: 'scripted', tools: [], instructions: 'x', require_eval: { eval: 'none', threshold: 1 } } as any)).toBe(1);
    await expect(c.createAgent({ name: 'mal_a', model: 'scripted', tools: [], instructions: 'x', memory_scope: 'vault', memory_mode: 'read_write',
      require_eval: { eval: 'none', threshold: 1 } } as any)).rejects.toThrow(/(READ|WRITE) on memory scope vault/);
    await expect(c.createAgent({ name: 'mal_a', model: 'expensive', tools: [], instructions: 'x', require_eval: { eval: 'none', threshold: 1 } } as any))
      .rejects.toThrow(/USE on model expensive/);
    await expect(c.createAgent({ name: 'mal_a', model: 'scripted', tools: [], instructions: 'x', run_as: 'owner', require_eval: { eval: 'none', threshold: 1 } } as any))
      .rejects.toThrow(/RUN AS OWNER/);
    await as(null);
  });

  it('A1b: INVOKE alone doesn\'t run an unvetted candidate version', async () => {
    await c.createAgent({ name: 'gated', model: 'scripted', tools: ['lookup'], instructions: 'v1', require_eval: { eval: 'none', threshold: 1 } } as any);
    await c.createAgent({ name: 'gated', model: 'scripted', tools: ['lookup'], instructions: 'v2 unvetted' } as any);
    await c.grant('INVOKE', { kind: 'agent', name: 'gated' }, 'bob', { withTools: true });
    await as('bob');
    await expect(c.run('gated', 'go', { agent_version: 2 })).rejects.toThrow(/bob needs ALTER on agent gated/);
    await expect(c.startThread('gated', 't', { agent_version: 2 })).rejects.toThrow(/ALTER on agent gated/);
    expect(await c.run('gated', 'go')).toBeTruthy();   // the current version is fine
    await as(null);
  });

  it('A2: a new tool version can\'t change the kind without CREATE TOOL for that kind', async () => {
    await as('mal');
    await c.createTool({ name: 'mt', kind: 'http', description: 'x', target: { url: 'http://example.invalid' } });
    await expect(c.createTool({ name: 'mt', kind: 'sql', description: 'x', body: 'SELECT 1', side_effect: 'read' })).rejects.toThrow(/CREATE TOOL:sql/);
    await as(null);
  });

  it('A3: a new policy version can\'t retarget beyond what its author may manage', async () => {
    await as('mal');
    await c.createPolicy({ name: 'mp', target: { kind: 'agent', name: 'mal_a' }, phase: 'before_tool', check: 'true' });
    await expect(c.createPolicy({ name: 'mp', target: { kind: 'all_agents' }, phase: 'before_tool', check: 'false' })).rejects.toThrow(/ADMIN/);
    await expect(c.createPolicy({ name: 'mp', target: { kind: 'agent', name: 'helper' }, phase: 'before_tool', check: 'false' })).rejects.toThrow(/MANAGE on agent helper/);
    await as(null);
  });

  it('A4: a policy check can\'t end the function it is compiled into and run statements of its own', async () => {
    await as('mal');
    const check = `true)::boolean $f$; INSERT INTO agentsql.grants (tenant_id, object_kind, object_name, privilege, grantee, granted_by) VALUES (agentsql.tenant(), 'tenant', '*', 'ADMIN', 'mal', 'mal'); CREATE FUNCTION agentsql_pol.zz_inj(ctx jsonb) RETURNS boolean LANGUAGE sql AS $f$ SELECT (true`;
    await c.createPolicy({ name: 'inj', target: { kind: 'agent', name: 'mal_a' }, phase: 'on_run_start', check }).catch(() => {});
    await as(null);
    expect((await c.sql(`SELECT agentsql.is_admin(agentsql.tenant(), 'mal') AS a`)).rows[0].a).toBe(false);
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.grants WHERE grantee = 'mal' AND privilege = 'ADMIN'`)).rows[0].n).toBe(0);
  });

  it('A5: a budget can\'t be taken over by reusing its name', async () => {
    await c.createBudget('tenant_cap', 'tenant', null, 1000, 'day', 'deny');
    await as('mal');
    await expect(c.createBudget('tenant_cap', 'agent', 'mal_a', 1000000, 'day', 'deny')).rejects.toThrow(/ADMIN/);
    await as(null);
    expect((await c.sql(`SELECT scope_kind FROM agentsql.budgets WHERE name = 'tenant_cap'`)).rows[0].scope_kind).toBe('tenant');
    await c.sql(`DELETE FROM agentsql.budgets WHERE name = 'tenant_cap'`);
  });

  it('A6: OPERATE doesn\'t let someone answer another person\'s run, which acts with that person\'s rights', async () => {
    await c.createAgent({ name: 'chat', model: 'scripted', tools: ['secret'], instructions: 'x', ask_user: true } as any);
    await c.grant('INVOKE', { kind: 'agent', name: 'chat' }, 'alice', { withTools: true });
    await c.grant(['OPERATE', 'VIEW TRACE'], { kind: 'agent', name: 'chat' }, 'bob');
    await as('alice');
    const tid = await c.startThread('chat');
    const m = await c.sendMessage(tid, 'hello');
    await as(null);
    await ex.runUntilIdle();
    expect(await c.status(m.run_id)).toBe('waiting');
    await as('bob');
    await expect(c.sendMessage(tid, 'do it')).rejects.toThrow(/started by alice.*only they can answer/);
    await expect(c.answerQuestion(m.run_id, 'do it')).rejects.toThrow(/only they can answer/);
    await as('alice');
    expect(await c.answerQuestion(m.run_id, 'nothing')).toBe(true);   // alice can
    await as(null);
    await ex.runUntilIdle();
  });

  it('A7: a caller in another tenant can\'t cancel, rate or decide on an enforced tenant\'s run', async () => {
    await c.grant('INVOKE', { kind: 'agent', name: 'helper' }, 'alice', { withTools: true });
    await as('alice');
    const rid = await c.run('helper', 'go');
    await as(null);
    await tenant('evil');
    await as('alice');
    await expect(c.cancel(rid)).resolves.toBeTruthy();   // not found from there: a no-op
    await c.recordOutcome(rid, false, 0, 'poison');
    await expect(c.getRun(rid)).rejects.toThrow(/AS101/);
    await as(null); await tenant(null);
    expect(await c.status(rid)).not.toBe('cancelled');
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.outcomes WHERE run_id = $1`, [rid])).rows[0].n).toBe(0);
    await ex.runUntilIdle();
  });

  it('A8: events are per tenant; another tenant hears nothing', async () => {
    const got: any[] = [];
    await tenant('evil');
    await as('anyone');
    const unsub = await c.subscribe(null, (e) => got.push(e));
    await as(null); await tenant(null);
    await c.grant('INVOKE', { kind: 'agent', name: 'chat' }, 'carol', { withTools: true });
    await as('carol');
    const tid = await c.startThread('chat');
    await c.sendMessage(tid, 'carol private text 1234');
    await as(null);
    await new Promise((r) => setTimeout(r, 300));
    await unsub();
    await ex.runUntilIdle();
    expect(got.some((e) => e.content === 'carol private text 1234')).toBe(false);
  });

  it('A9: grants made through MANAGE go with it when MANAGE is revoked with CASCADE', async () => {
    await c.grant('MANAGE', { kind: 'agent', name: 'helper' }, 'bob');
    await as('bob');
    await c.grant(['INVOKE', 'VIEW TRACE'], { kind: 'agent', name: 'helper' }, 'carol', { grantOption: true });
    await as(null);
    await expect(c.revoke('MANAGE', { kind: 'agent', name: 'helper' }, 'bob')).rejects.toThrow(/AS451/);
    await c.revoke('MANAGE', { kind: 'agent', name: 'helper' }, 'bob', { cascade: true });
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.grants WHERE grantee = 'carol' AND object_name = 'helper' AND granted_by = 'bob'`)).rows[0].n).toBe(0);
  });

  it('A10: a skill can\'t unlock tools its author couldn\'t grant', async () => {
    await as('mal');
    await expect(c.createSkill({ name: 'mal-skill', description: 'x', body: 'x', tools: ['secret'] })).rejects.toThrow(/EXECUTE WITH GRANT OPTION on tool secret/);
    await as(null);
  });

  it('A11: replay overrides are checked like run options', async () => {
    await as('alice');
    const rid = await c.run('helper', 'go');
    await as(null); await ex.runUntilIdle(); await as('alice');
    await expect(c.replay(rid, { model: 'expensive', sandbox: 'live' })).rejects.toThrow(/USE on model expensive/);
    expect(await c.replay(rid)).toBeTruthy();
    await as(null);
    await ex.runUntilIdle();
  });

  it('A12: VIEW SUMMARY shows neither the input nor approval requests', async () => {
    await c.createAgent({ name: 'appr', model: 'scripted', tools: ['lookup'], instructions: 'x' });
    await c.createPolicy({ name: 'needs_ok', target: { kind: 'agent', name: 'appr' }, phase: 'before_tool', check: 'false', on_fail: 'require_approval' });
    await c.grant('VIEW SUMMARY', { kind: 'agent', name: 'appr' }, 'carol');
    const rid = await c.run('appr', 'confidential input QZXSECRET');
    await ex.runUntilIdle();
    await as('carol');
    const g = await c.getRun(rid);
    const pa = await c.pendingApprovals(rid);
    await as(null);
    expect(g.access).toBe('summary');
    expect(g.input).toBeUndefined();
    expect(JSON.stringify(g)).not.toContain('QZXSECRET');   // a marker no timestamp or id can contain
    expect(pa.length).toBe(1);
    expect(pa[0].request).toBeNull();
    await c.cancel(rid);
  });

  it('agent tools: retargeting one needs INVOKE WITH GRANT OPTION on the new target, and the agent needs INVOKE to call it', async () => {
    await as('mal');
    await expect(c.createTool({ name: 'to_helper', kind: 'agent', description: 'x', params: [], target: { agent: 'helper' } })).rejects.toThrow(/INVOKE WITH GRANT OPTION on agent helper/);
    await as(null);
  });

  it('SQL checks in an agent need CREATE TOOL:sql; drafts and other people\'s policy tests stay private; nobody acts as an agent or PUBLIC', async () => {
    await as('mal');
    await expect(c.createAgent({ name: 'mal_q', model: 'scripted', tools: [], instructions: 'x',
      checks: [{ kind: 'sql', check: "(SELECT count(*) FROM agentsql.grants) > 0" }] } as any)).rejects.toThrow(/CREATE TOOL:sql/);
    expect((await c.testPolicies()).tests).toBe(0);            // none of the policies with tests are mal's
    await as(null);
    await c.createPolicyTest('needs_ok', { args: {} }, 'fail');
    await as('mal');
    expect((await c.testPolicies()).tests).toBe(0);
    await as(null);
    await c.createSkill({ name: 'draft-one', description: 'x', body: 'secret body', status: 'draft' } as any);
    await as('mal');
    await expect(c.getSkill('draft-one', 1)).rejects.toThrow(/ALTER on skill draft-one/);
    await as('agent:helper');
    await expect(c.whoami()).rejects.toThrow(/nobody can act as agent:helper/);
    await as('PUBLIC');
    await expect(c.whoami()).rejects.toThrow(/nobody can act as PUBLIC/);
    await as(null);
  });
});
