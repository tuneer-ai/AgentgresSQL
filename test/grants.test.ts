/**
 * GRANT and REVOKE in an enforced tenant (docs/design/16-grants.md, phases 1 and 2).
 *
 * One database connection, so the test can switch who is calling with the agentsql.principal setting:
 * the session's own role is the tenant ADMIN, which may act as anyone. On Postgres the pool is one
 * connection for the same reason.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';

let c: AgentSQL;
let ex: Executor;
let admin: string;

const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const denied = async (p: Promise<unknown>, re: RegExp = /AS450/) => { await expect(p).rejects.toThrow(re); };

// an agent that calls `lookup` once, then answers; if the call was blocked it says why
const useLookup: Script = (s) => {
  const last = s.last('lookup');
  if (s.done('lookup')) return { final: { answer: 'ok' } };
  if (last?.status === 'blocked') return { final: { answer: `blocked: ${last.message}` } };
  return { toolCalls: [{ name: 'lookup', args: { q: 'x' } }] };
};
const callHelper: Script = (s) => {
  const last = s.last('ask_helper');
  if (s.done('ask_helper')) return { final: { answer: 'ok' } };
  if (last?.status === 'blocked') return { final: { answer: `blocked: ${last.message}` } };
  return { toolCalls: [{ name: 'ask_helper', args: { q: 'x' } }] };
};

async function run(agent: string, who: string) {
  await as(who);
  const id = await c.run(agent, 'go');
  await as(null);
  await ex.runUntilIdle();
  return c.getRun(id);
}

beforeAll(async () => {
  const pg = process.env.AGENTSQL_TEST_PG;
  if (pg) {
    const name = `agentsql_grants_${Date.now()}`;
    const a = await AgentSQL.open(pg, {}, { migrate: false });
    await a.sql(`CREATE DATABASE ${name}`);
    await a.close();
    const u = new URL(pg); u.pathname = `/${name}`;
    c = await AgentSQL.open(u.toString(), {}, { pool: { max: 1 } });
  } else {
    c = await AgentSQL.open('pglite');
  }
  admin = (await c.sql(`SELECT current_user::text AS u`)).rows[0].u;
  await c.createModel('scripted', 'scripted');
  await c.createTool({ name: 'lookup', kind: 'sql', description: 'Look up', params: [{ name: 'q', type: 'string' }], body: 'SELECT :q AS q' });
  await c.createTool({ name: 'secret', kind: 'sql', description: 'Secret', params: [], body: 'SELECT 42 AS answer', side_effect: 'write' });
  await c.createAgent({ name: 'helper', model: 'scripted', tools: ['lookup'], instructions: 'help' });
  await c.createTool({ name: 'ask_helper', kind: 'agent', description: 'Ask the helper', params: [{ name: 'q', type: 'string' }], target: { agent: 'helper' } });
  ex = new Executor({ db: c.db, model: new ScriptedModel({ helper: useLookup, alice_agent: useLookup, delegator: callHelper, bot: useLookup }) });

  expect((await c.sql(`SELECT agentsql.security_mode() AS m`)).rows[0].m).toBe('open');
  const r = (await c.sql(`SELECT agentsql.set_security_mode('enforced') AS r`)).rows[0].r;
  expect(r).toMatchObject({ mode: 'enforced', admin, agents_synced: 1 });
  for (const p of ['alice', 'bob', 'carol']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.sql(`SELECT agentsql.create_group('support'), agentsql.create_group('finance')`);
  await c.sql(`SELECT agentsql.add_member('support', 'alice'), agentsql.add_member('finance', 'carol')`);
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await as(null); });   // each test starts as the ADMIN

describe('who is calling', () => {
  it('lets an ADMIN act as another principal', async () => {
    await as('alice');
    expect((await c.sql(`SELECT agentsql.principal() AS p`)).rows[0].p).toBe('alice');
    await as(null);
    expect((await c.sql(`SELECT agentsql.principal() AS p`)).rows[0].p).toBe(admin);
    const log = await c.sql(`SELECT action FROM agentsql.grant_log ORDER BY log_id`);
    expect(log.rows.map((x: any) => x.action)).toEqual(expect.arrayContaining(['set_security_mode', 'create_principal', 'add_member']));
  });

  it('lets a service act only for the groups it may impersonate', async () => {
    const role = `portal_${Date.now()}`;
    await c.sql(`CREATE ROLE ${role} NOLOGIN`);
    await c.sql(`GRANT USAGE ON SCHEMA agentsql, memory, agentsql_pol TO ${role}`);
    await c.sql(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA agentsql, memory TO ${role}`);
    await c.sql(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA agentsql TO ${role}`);
    await c.sql(`SELECT agentsql.create_principal('portal', 'service', $1)`, [role]);
    const asPortal = async (who: string) => {
      await c.sql(`SET ROLE ${role}`);
      try {
        await as(who);
        return (await c.sql(`SELECT agentsql.principal() AS p`)).rows[0].p;
      } finally { await as(null); await c.sql(`RESET ROLE`); }
    };
    await expect(asPortal('alice')).rejects.toThrow(/portal may not act as alice/);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['IMPERSONATE'], 'group', 'support', 'portal')`);
    expect(await asPortal('alice')).toBe('alice');                      // alice is in support
    await expect(asPortal('bob')).rejects.toThrow(/portal may not act as bob/);   // bob isn't
    expect(await asPortal('portal')).toBe('portal');
  });

  it('refuses a group cycle', async () => {
    await c.sql(`SELECT agentsql.create_group('emea')`);
    await c.sql(`SELECT agentsql.add_member('emea', 'support')`);
    await denied(c.sql(`SELECT agentsql.add_member('support', 'emea')`), /cycle/);
    await c.sql(`SELECT agentsql.remove_member('emea', 'support')`);
  });
});

describe('creating and changing', () => {
  it('needs CREATE to create, and no building around what you can\'t grant', async () => {
    await as('alice');
    await denied(c.createAgent({ name: 'alice_agent', model: 'scripted', tools: ['lookup'], instructions: 'x' }), /needs CREATE AGENT/);
    await as(null);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['CREATE AGENT'], 'tenant', '*', 'support')`);
    await as('alice');
    await denied(c.createAgent({ name: 'alice_agent', model: 'scripted', tools: ['lookup'], instructions: 'x' }), /EXECUTE WITH GRANT OPTION on tool lookup/);
    await as(null);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['EXECUTE'], 'tool', 'lookup', 'alice', true)`);
    await as('alice');
    await denied(c.createAgent({ name: 'alice_agent', model: 'scripted', tools: ['lookup'], instructions: 'x' }), /USE on model scripted/);
    await as(null);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['USE'], 'model', 'scripted', 'PUBLIC')`);
    await as('alice');
    expect(await c.createAgent({ name: 'alice_agent', model: 'scripted', tools: ['lookup'], instructions: 'x' })).toBe(1);
    // adding a tool she can't grant is refused too
    await denied(c.createAgent({ name: 'alice_agent', model: 'scripted', tools: ['lookup', 'secret'], instructions: 'x' }), /tool secret/);
    await as('bob');
    await denied(c.createAgent({ name: 'alice_agent', model: 'scripted', tools: ['lookup'], instructions: 'y' }), /bob needs ALTER on agent alice_agent/);
    await as(null);
    const own = await c.sql(`SELECT owner FROM agentsql.agents WHERE name = 'alice_agent' AND is_current`);
    expect(own.rows[0].owner).toBe('alice');
    const g = await c.sql(`SELECT grantee, privilege, via FROM agentsql.show_grants_on('tool', 'lookup') WHERE grantee = 'agent:alice_agent'`);
    expect(g.rows).toEqual([{ grantee: 'agent:alice_agent', privilege: 'EXECUTE', via: 'definition' }]);
  });

  it('needs MANAGE on the target to put a policy on it, and ADMIN for all agents', async () => {
    await as(null);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['CREATE POLICY'], 'tenant', '*', 'bob')`);
    await as('bob');
    await denied(c.createPolicy({ name: 'bob_limit', target: { kind: 'agent', name: 'alice_agent' }, phase: 'on_run_start', check: 'true' }), /MANAGE on agent alice_agent/);
    await denied(c.createPolicy({ name: 'bob_all', target: { kind: 'all_agents' }, phase: 'on_run_start', check: 'true' }), /ADMIN/);
    await as('alice');
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['MANAGE'], 'agent', 'alice_agent', 'bob')`);
    await as('bob');
    expect(await c.createPolicy({ name: 'bob_limit', target: { kind: 'agent', name: 'alice_agent' }, phase: 'on_run_start', check: 'true' })).toBe(1);
    await as(null);
  });
});

describe('invoking: runs act with the caller\'s rights', () => {
  it('needs INVOKE to run an agent', async () => {
    await as('bob');
    await denied(c.run('helper', 'go'), /bob needs INVOKE on agent helper/);
    await as(null);
  });

  it('blocks a tool call when the caller lacks EXECUTE, even though the agent has it', async () => {
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'helper', 'bob')`);
    const r = await run('helper', 'bob');
    expect(r.output.answer).toMatch(/blocked: .*bob, who started this run, lacks EXECUTE on tool lookup/);
    const step = r.steps.find((s: any) => s.tool_name === 'lookup');
    expect(step.policy_result[0]).toMatchObject({ policy: 'privilege', outcome: 'deny' });
  });

  it('GRANT … WITH TOOLS makes the agent usable end to end; REVOKE … WITH TOOLS takes the bundle back', async () => {
    await c.sql(`SELECT agentsql.revoke_privilege(ARRAY['INVOKE'], 'agent', 'helper', 'bob')`);
    const n = (await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'helper', 'bob', false, true) AS n`)).rows[0].n;
    expect(n).toBe(2);   // INVOKE on helper + EXECUTE on lookup
    expect((await run('helper', 'bob')).output.answer).toBe('ok');
    expect((await c.sql(`SELECT agentsql.revoke_privilege(ARRAY['INVOKE'], 'agent', 'helper', 'bob', false, true) AS n`)).rows[0].n).toBe(2);
    await as('bob');
    await denied(c.run('helper', 'go'), /INVOKE on agent helper/);
    await as(null);
  });

  it('checks the caller through subagents', async () => {
    await c.createAgent({ name: 'delegator', model: 'scripted', tools: ['ask_helper'], instructions: 'delegate' });
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'delegator', 'carol')`);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['EXECUTE'], 'tool', 'ask_helper', 'carol')`);
    let r = await run('delegator', 'carol');
    expect(r.output.answer).toMatch(/carol, who started this run, lacks INVOKE on agent helper/);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'helper', 'carol')`);
    r = await run('delegator', 'carol');
    // the subagent ran, as carol, and its own tool call needed carol's EXECUTE on lookup
    const child = await c.getRun(r.children[0]);
    expect(child.invoker).toBe('carol');
    expect(child.steps.find((s: any) => s.tool_name === 'lookup').policy_result[0].message).toMatch(/carol, who started this run, lacks EXECUTE on tool lookup/);
  });

  it('takes a revoke into account at the next call, and a disabled principal can\'t run anything', async () => {
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'helper', 'bob', false, true)`);
    expect((await run('helper', 'bob')).output.answer).toBe('ok');
    await c.sql(`SELECT agentsql.disable_principal('bob', 'left the company')`);
    await as('bob');
    await denied(c.run('helper', 'go'));
    await as(null);
    await c.sql(`SELECT agentsql.enable_principal('bob')`);
  });
});

describe('RUN AS OWNER', () => {
  it('needs a grant to set, and then checks only the agent\'s own grants', async () => {
    await c.createAgent({ name: 'bot', model: 'scripted', tools: ['lookup'], instructions: 'public bot' });
    await c.sql(`SELECT agentsql.alter_owner('agent', 'bot', 'alice')`);
    await as('alice');
    await denied(c.sql(`SELECT agentsql.set_run_as('bot', 'owner')`), /RUN AS OWNER/);
    await as(null);
    await c.sql(`SELECT agentsql.set_run_as('bot', 'owner')`);   // the ADMIN may
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'bot', 'PUBLIC')`);
    const r = await run('bot', 'carol');   // carol holds INVOKE (through PUBLIC) but not EXECUTE on lookup… directly
    expect(r.rights).toBe('owner');
    expect(r.acting_as).toBe('alice');
    expect(r.output.answer).toBe('ok');
  });
});

describe('revoking', () => {
  it('refuses to revoke a grant others depend on without CASCADE, and CASCADE removes them', async () => {
    await expect(c.sql(`SELECT agentsql.revoke_privilege(ARRAY['EXECUTE'], 'tool', 'lookup', 'alice')`)).rejects.toThrow(/AS451.*agent:alice_agent/);
    const n = (await c.sql(`SELECT agentsql.revoke_privilege(ARRAY['EXECUTE'], 'tool', 'lookup', 'alice', true) AS n`)).rows[0].n;
    expect(n).toBeGreaterThanOrEqual(1);
    const left = await c.sql(`SELECT 1 FROM agentsql.grants WHERE grantee = 'agent:alice_agent' AND object_name = 'lookup'`);
    expect(left.rows).toHaveLength(0);
    // alice's own agent can no longer use the tool
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['EXECUTE'], 'tool', 'lookup', 'alice')`);
    const r = await run('alice_agent', 'alice');
    expect(r.output.answer).toMatch(/agent alice_agent lacks EXECUTE on tool lookup/);
  });
});

describe('approvals', () => {
  it('needs APPROVE, decides as the caller, and can require someone other than the invoker', async () => {
    await c.createTool({ name: 'pay', kind: 'sql', description: 'Pay', params: [{ name: 'amount', type: 'number' }], body: 'SELECT :amount AS paid', side_effect: 'write' });
    await c.createPolicy({ name: 'big_payments', target: { kind: 'tool', name: 'pay' }, phase: 'before_tool', phase_tool: 'pay', check: ':amount <= 100 OR approval_granted()',
                           on_fail: 'require_approval', separate_approver: true } as any);
    await c.createAgent({ name: 'payer', model: 'scripted', tools: ['pay'], instructions: 'pay' });
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'payer', 'finance', false, true)`);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['APPROVE'], 'policy', 'big_payments', 'finance')`);
    await c.sql(`SELECT agentsql.add_member('finance', 'bob')`);
    const payer = new Executor({ db: c.db, model: new ScriptedModel({ payer: (s) => s.done('pay') ? { final: { answer: 'paid' } } : { toolCalls: [{ name: 'pay', args: { amount: 500 } }] } }) });
    await as('carol');
    const id = await c.run('payer', 'pay 500');
    await as(null);
    await payer.runUntilIdle();
    const ap = (await c.sql(`SELECT approval_id FROM agentsql.approvals WHERE run_id = $1 AND status = 'pending'`, [id])).rows[0].approval_id;
    await as('alice');   // no APPROVE
    await denied(c.decideApproval(ap, 'approve'), /alice needs APPROVE on policy big_payments/);
    await as('carol');   // has APPROVE, but started the run
    await denied(c.decideApproval(ap, 'approve'), /carol started this run, so someone else has to decide/);
    await as('bob');     // can't pretend to be someone else
    await denied(c.decideApproval(ap, 'approve', 'ok', 'carol'), /bob can't decide as carol/);
    await c.decideApproval(ap, 'approve', 'checked');
    await as(null);
    const decided = (await c.sql(`SELECT decided_by FROM agentsql.approvals WHERE approval_id = $1`, [ap])).rows[0];
    expect(decided.decided_by).toBe('bob');
    await payer.runUntilIdle();
    await payer.stop();
    expect((await c.getRun(id)).status).toBe('succeeded');
  });
});

describe('operating runs', () => {
  it('lets the person who started a run, or OPERATE on its agent, cancel it', async () => {
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'helper', 'support', false, true)`);
    await as('alice');
    const id = await c.run('helper', 'go');
    await as('bob');
    await denied(c.cancel(id), /bob needs OPERATE on agent helper/);
    await as('alice');
    await c.cancel(id);
    await as(null);
    expect((await c.getRun(id)).status).toBe('cancelled');
  });
});

describe('looking', () => {
  it('shows what a principal can do and who holds what on an object', async () => {
    const forAlice = (await c.sql(`SELECT object_kind, object_name, privilege, through FROM agentsql.show_grants_for('alice')`)).rows;
    expect(forAlice).toEqual(expect.arrayContaining([
      { object_kind: 'tenant', object_name: '*', privilege: 'CREATE AGENT', through: 'group support' },
      { object_kind: 'agent', object_name: 'alice_agent', privilege: 'OWNER', through: 'owner' },
    ]));
    const onHelper = (await c.sql(`SELECT grantee, privilege FROM agentsql.show_grants_on('agent', 'helper')`)).rows;
    expect(onHelper).toEqual(expect.arrayContaining([{ grantee: admin, privilege: 'OWNER' }, { grantee: 'carol', privilege: 'INVOKE' }]));
  });

  it('works the same through the client', async () => {
    await c.createPrincipal('dave');
    expect(await c.grant('INVOKE', { kind: 'agent', name: 'helper' }, 'dave')).toBe(1);
    expect((await c.showGrantsFor('dave')).map((g: any) => g.privilege)).toContain('INVOKE');
    await c.actAs('dave');
    expect(await c.whoami()).toBe('dave');
    await denied(c.grant('INVOKE', { kind: 'agent', name: 'helper' }, 'carol'));
    await c.actAs(null);
    expect(await c.revoke('INVOKE', { kind: 'agent', name: 'helper' }, 'dave')).toBe(1);
    expect((await c.showGrantsFor('dave')).filter((g: any) => g.object_name === 'helper')).toEqual([]);   // PUBLIC's grants remain
    expect(await c.securityMode()).toBe('enforced');
  });

  it('only an ADMIN can turn enforcement off', async () => {
    await as('alice');
    await denied(c.sql(`SELECT agentsql.set_security_mode('open')`), /needs ADMIN/);
    await as(null);
  });
});
