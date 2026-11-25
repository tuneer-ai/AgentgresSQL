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
import { createGateway } from '../src/gateway.js';
import type { AddressInfo } from 'node:net';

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
    expect(log.rows.map((x: any) => x.action)).toEqual(expect.arrayContaining(['set_security_mode', 'create_principal']));
  });

  it('lets a mapped database role be its principal, and act for others only as an ADMIN', async () => {
    const role = `portal_${Date.now()}`;
    await c.sql(`CREATE ROLE ${role} NOLOGIN`);
    await c.sql(`GRANT USAGE ON SCHEMA agentsql, memory, agentsql_pol TO ${role}`);
    await c.sql(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA agentsql, memory TO ${role}`);
    await c.sql(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA agentsql TO ${role}`);
    await c.sql(`SELECT agentsql.create_principal('portal', 'service', $1)`, [role]);
    const asPortal = async (who: string | null) => {
      await c.sql(`SET ROLE ${role}`);
      try {
        await as(who);
        return (await c.sql(`SELECT agentsql.principal() AS p`)).rows[0].p;
      } finally { await as(null); await c.sql(`RESET ROLE`); }
    };
    expect(await asPortal(null)).toBe('portal');
    await expect(asPortal('alice')).rejects.toThrow(/portal may not act as alice \(only an ADMIN/);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['ADMIN'], 'tenant', '*', 'portal')`);
    expect(await asPortal('alice')).toBe('alice');
    await c.sql(`SELECT agentsql.revoke_privilege(ARRAY['ADMIN'], 'tenant', '*', 'portal')`);
  });
});

describe('creating and changing', () => {
  it('needs CREATE to create, and no building around what you can\'t grant', async () => {
    await as('alice');
    await denied(c.createAgent({ name: 'alice_agent', model: 'scripted', tools: ['lookup'], instructions: 'x' }), /needs CREATE AGENT/);
    await as(null);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['CREATE AGENT'], 'tenant', '*', 'alice')`);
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

  it('takes a revoke into account at the next call', async () => {
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'helper', 'bob', false, true)`);
    expect((await run('helper', 'bob')).output.answer).toBe('ok');
    await c.sql(`SELECT agentsql.revoke_privilege(ARRAY['EXECUTE'], 'tool', 'lookup', 'bob')`);
    expect((await run('helper', 'bob')).output.answer).toMatch(/bob, who started this run, lacks EXECUTE on tool lookup/);
    await c.sql(`SELECT agentsql.revoke_privilege(ARRAY['INVOKE'], 'agent', 'helper', 'bob', false, true)`);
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

describe('bundles (GRANT … WITH TOOLS)', () => {
  it('keeps each agent\'s bundle apart when they share a tool, and refreshes one when it is granted again', async () => {
    await c.sql(`SELECT agentsql.create_principal('erin')`);
    await c.createAgent({ name: 'twin_a', model: 'scripted', tools: ['lookup'], instructions: 'a' });
    await c.createAgent({ name: 'twin_b', model: 'scripted', tools: ['lookup'], instructions: 'b' });
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'twin_a', 'erin', false, true)`);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'twin_b', 'erin', false, true)`);
    // taking twin_a back leaves twin_b, and the lookup tool it needs
    await c.sql(`SELECT agentsql.revoke_privilege(ARRAY['INVOKE'], 'agent', 'twin_a', 'erin', false, true)`);
    const has = async (kind: string, name: string, priv: string) =>
      (await c.sql(`SELECT agentsql.has_privilege(agentsql.tenant(), 'erin', $1, $2, $3) AS h`, [kind, name, priv])).rows[0].h;
    expect(await has('agent', 'twin_a', 'INVOKE')).toBe(false);
    expect(await has('agent', 'twin_b', 'INVOKE')).toBe(true);
    expect(await has('tool', 'lookup', 'EXECUTE')).toBe(true);

    // twin_b gains a tool: the bundle is reported stale until it is granted again
    await c.createAgent({ name: 'twin_b', model: 'scripted', tools: ['lookup', 'ask_helper'], instructions: 'b' });
    const stale = (await c.sql(`SELECT grantee, missing, extra FROM agentsql.stale_bundles('twin_b')`)).rows;
    expect(stale).toEqual([{ grantee: 'erin', missing: expect.arrayContaining(['EXECUTE on tool ask_helper', 'INVOKE on agent helper']), extra: [] }]);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'twin_b', 'erin', false, true)`);
    expect((await c.sql(`SELECT * FROM agentsql.stale_bundles('twin_b')`)).rows).toEqual([]);
    expect(await has('tool', 'ask_helper', 'EXECUTE')).toBe(true);
    // and it drops one: granting again takes the extra away; one bundle, so revoking clears it all
    await c.createAgent({ name: 'twin_b', model: 'scripted', tools: ['lookup'], instructions: 'b' });
    expect((await c.sql(`SELECT extra FROM agentsql.stale_bundles('twin_b')`)).rows[0].extra).toContain('EXECUTE on tool ask_helper');
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'twin_b', 'erin', false, true)`);
    expect(await has('tool', 'ask_helper', 'EXECUTE')).toBe(false);
    expect((await c.sql(`SELECT count(DISTINCT bundle_id)::int AS n FROM agentsql.grants WHERE grantee = 'erin' AND bundle_id IS NOT NULL`)).rows[0].n).toBe(1);
    await c.sql(`SELECT agentsql.revoke_privilege(ARRAY['INVOKE'], 'agent', 'twin_b', 'erin', false, true)`);
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.grants WHERE grantee = 'erin'`)).rows[0].n).toBe(0);
  });
});

describe('approvals', () => {
  it('needs APPROVE, and decides as the caller', async () => {
    await c.createTool({ name: 'pay', kind: 'sql', description: 'Pay', params: [{ name: 'amount', type: 'number' }], body: 'SELECT :amount AS paid', side_effect: 'write' });
    await c.createPolicy({ name: 'big_payments', target: { kind: 'tool', name: 'pay' }, phase: 'before_tool', phase_tool: 'pay', check: ':amount <= 100 OR approval_granted()',
                           on_fail: 'require_approval' });
    await c.createAgent({ name: 'payer', model: 'scripted', tools: ['pay'], instructions: 'pay' });
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'payer', 'carol', false, true)`);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['APPROVE'], 'policy', 'big_payments', 'bob')`);
    const payer = new Executor({ db: c.db, model: new ScriptedModel({ payer: (s) => s.done('pay') ? { final: { answer: 'paid' } } : { toolCalls: [{ name: 'pay', args: { amount: 500 } }] } }) });
    await as('carol');
    const id = await c.run('payer', 'pay 500');
    await as(null);
    await payer.runUntilIdle();
    const ap = (await c.sql(`SELECT approval_id FROM agentsql.approvals WHERE run_id = $1 AND status = 'pending'`, [id])).rows[0].approval_id;
    await as('alice');   // no APPROVE
    await denied(c.decideApproval(ap, 'approve'), /alice needs APPROVE on policy big_payments/);
    await as('carol');   // started the run, but holds no APPROVE
    await denied(c.decideApproval(ap, 'approve'), /carol needs APPROVE/);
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
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'helper', 'alice', false, true)`);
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

describe('reading', () => {
  it('shows a run to whoever started it; others need VIEW SUMMARY or VIEW TRACE, and summary hides the details', async () => {
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'helper', 'alice', false, true)`);
    const r = await run('helper', 'alice');
    await as('alice');
    expect((await c.getRun(r.run_id)).access).toBe('trace');
    await as('bob');
    await denied(c.getRun(r.run_id), /bob needs VIEW SUMMARY on agent helper/);
    await as(null);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['VIEW SUMMARY'], 'agent', 'helper', 'bob')`);
    await as('bob');
    const summary = await c.getRun(r.run_id);
    expect(summary.access).toBe('summary');
    const step = summary.steps.find((s: any) => s.tool_name === 'lookup');
    expect(step.status).toBe('committed');
    expect(step.args).toBeUndefined();
    expect(step.result).toBeUndefined();
    await denied(c.replay(r.run_id), /OPERATE|VIEW TRACE/);
    await as(null);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['VIEW TRACE'], 'agent', 'helper', 'bob')`);
    await as('bob');
    expect((await c.getRun(r.run_id)).steps.find((s: any) => s.tool_name === 'lookup').args).toEqual({ q: 'x' });
    await as(null);
    await c.sql(`SELECT agentsql.revoke_privilege(ARRAY['VIEW SUMMARY', 'VIEW TRACE'], 'agent', 'helper', 'bob')`);
    // subagent runs follow their root: carol started delegator, so she sees helper's child run too
    const d = await run('delegator', 'carol');
    await as('carol');
    expect((await c.getRun(d.children[0])).access).toBe('trace');
    await as(null);
  });

  it('keeps conversations to whoever started them, or VIEW TRACE / OPERATE on the agent', async () => {
    await as('alice');
    const tid = await c.startThread('helper');
    await c.sendMessage(tid, 'hello');
    expect((await c.threadMessages(tid)).length).toBe(1);
    await as('bob');
    await denied(c.threadMessages(tid), /bob needs VIEW TRACE on agent helper/);
    await denied(c.sendMessage(tid, 'me too'), /bob needs OPERATE on agent helper/);
    await denied(c.closeThread(tid), /bob needs OPERATE on agent helper/);
    await as(null);

    // the gateway's event stream is checked the same way, and answers with 403
    const gw = createGateway({ client: c, heartbeatMs: 60000 });
    await new Promise<void>((done) => gw.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(gw.address() as AddressInfo).port}/v1/threads/${tid}`;
    try {
      await as('bob');
      expect((await fetch(`${url}/events`)).status).toBe(403);
      expect((await fetch(`${url}/messages`)).status).toBe(403);
      await as('alice');
      const ok = await fetch(`${url}/messages`);
      expect(ok.status).toBe(200);
      expect((await ok.json()).messages.length).toBe(1);
    } finally { await as(null); gw.close(); }
  });

  it('needs READ on a memory scope to look into it and WRITE to add to it; the agent itself uses its own scope', async () => {
    await c.createAgent({ name: 'rememberer', model: 'scripted', tools: ['lookup'], instructions: 'x', memory_scope: 'notes' } as any);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'rememberer', 'alice', false, true)`);
    const exm = new Executor({ db: c.db, model: new ScriptedModel({ rememberer: useLookup }) });
    await as('alice');
    const id = await c.run('rememberer', 'look up x');
    await as(null);
    await exm.runUntilIdle();
    await exm.stop();
    expect((await c.getRun(id)).status).toBe('succeeded');   // alice holds no READ on notes; the run still uses memory
    await as('alice');
    await denied(c.matchPlan('look up x', 'notes'), /alice needs READ on memory scope notes/);
    await denied(c.memoryStats('notes'), /READ on memory scope notes/);
    await denied(c.queryFacts('notes', 'x'), /READ on memory scope notes/);
    await denied(c.upsertFact('notes', 'x', 'y', 1), /WRITE on memory scope notes/);
    await as(null);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['READ'], 'memory_scope', 'notes', 'alice')`);
    await as('alice');
    expect(Array.isArray(await c.matchPlan('look up x', 'notes'))).toBe(true);
    expect((await c.memoryStats('notes')).runs).toBeGreaterThanOrEqual(1);
    await denied(c.upsertFact('notes', 'x', 'y', 1), /WRITE/);
    await as('bob');
    await denied(c.forgetRun(id), /bob needs OPERATE on agent rememberer/);
    await as('alice');
    expect(await c.forgetRun(id)).toMatchObject({ plans_deleted: expect.any(Number) });   // her own run
    await as(null);
  });

  it('shows grants only to those who may manage them', async () => {
    await as('bob');
    expect(Array.isArray(await c.showGrantsFor('bob'))).toBe(true);               // your own
    await denied(c.showGrantsFor('alice'), /bob can see only their own grants/);
    await denied(c.showGrantsOn('agent', 'helper'), /bob needs MANAGE on agent helper/);
    await as('alice');
    expect((await c.showGrantsOn('agent', 'alice_agent')).length).toBeGreaterThan(0);   // she owns it
    await as(null);
  });

  it('lists only the approvals the caller may decide or follow', async () => {
    const payer = new Executor({ db: c.db, model: new ScriptedModel({ payer: (x) => x.done('pay') ? { final: { answer: 'paid' } } : { toolCalls: [{ name: 'pay', args: { amount: 900 } }] } }) });
    await as('carol');
    const id = await c.run('payer', 'pay 900');
    await as(null);
    await payer.runUntilIdle();
    await payer.stop();
    const mine = async (who: string) => { await as(who); try { return (await c.pendingApprovals(id)).map((a: any) => a.can_decide); } finally { await as(null); } };
    expect(await mine('bob')).toEqual([true]);     // holds APPROVE on big_payments
    expect(await mine('carol')).toEqual([false]);  // started the run: sees it, can't decide
    expect(await mine('alice')).toEqual([]);       // neither
  });
});

describe('closing the side doors', () => {
  it('won\'t start a "subagent" run from outside, which would borrow someone else\'s rights', async () => {
    const r = await run('helper', 'alice');   // alice holds INVOKE on helper (with tools) from an earlier test
    await as('bob');
    await denied(c.run('helper', 'x', { parent_run_id: r.run_id } as any), /set by the executor/);
    await denied(c.sql(`SELECT agentsql.run_agent('helper', '"x"', jsonb_build_object('parent_run_id', $1::text))`, [r.run_id]), /set by the executor/);
    await as(null);
  });

  it('checks run options that widen a run: model, budget, memory, replay, thread', async () => {
    await c.createModel('pricey', 'scripted');
    await as('alice');
    await denied(c.run('helper', 'x', { model: 'pricey' } as any), /alice needs USE on model pricey/);
    await denied(c.run('helper', 'x', { budget_usd: 1000 } as any), /alice needs ALTER on agent helper/);
    await denied(c.run('helper', 'x', { memory: 'read_write' } as any), /ALTER on agent helper|AS450/);
    const mine = await c.run('helper', 'x', { memory: 'off' } as any);   // narrowing is fine
    expect(mine).toBeTruthy();
    await denied(c.startThread('helper', 't', { model: 'pricey' }), /USE on model pricey/);
    await as(null);
    const other = await run('delegator', 'carol');
    await as('alice');
    // replays go through replay_run, which checks the run replayed
    await expect(c.run('helper', 'x', { replay_of: other.run_id, sandbox: 'stub' } as any)).rejects.toThrow(/replay a run with replay_run/);
    await denied(c.replay(other.run_id, { sandbox: 'stub' }), /VIEW TRACE on agent delegator|OPERATE on agent delegator/);
    await as('carol');
    const tid = await c.startThread('delegator');
    await as('alice');
    await denied(c.run('helper', 'x', { thread_id: tid } as any), /OPERATE on agent delegator/);
    await as(null);
  });

  it('keeps idempotency keys to the person who used them', async () => {
    await as('alice');
    const a1 = await c.run('helper', 'x', { idempotency_key: 'k-1' } as any);
    expect(await c.run('helper', 'x', { idempotency_key: 'k-1' } as any)).toBe(a1);
    await as(null);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'helper', 'carol')`);
    await as('carol');
    expect(await c.run('helper', 'x', { idempotency_key: 'k-1' } as any)).not.toBe(a1);
    await as(null);
  });

  it('runs a waiting thread message as its author, not as whoever finished the run before it', async () => {
    await as('alice');
    const tid = await c.startThread('helper');
    await as(null);
    // a message that arrived after the last run's final turn: continue_thread starts the next run, in
    // the session that finished that run (the executor's)
    await c.sql(`SELECT agentsql.post_message($1, 'user', 'two', NULL, '{}', 'alice')`, [tid]);
    await c.sql(`SELECT agentsql.continue_thread($1)`, [tid]);
    const runs = (await c.sql(`SELECT invoker FROM agentsql.runs WHERE thread_id = $1 AND parent_run_id IS NULL`, [tid])).rows;
    expect(runs.map((x: any) => x.invoker)).toEqual(['alice']);
  });

  it('needs ALTER on a tool to mock it, and MANAGE (or ADMIN) to budget', async () => {
    await as('alice');
    await denied(c.createMock('lookup', {}, { q: 'fake' }), /alice needs ALTER on tool lookup/);
    await denied(c.createBudget('cap', 'agent', 'helper', 1, 'day'), /alice needs MANAGE on agent helper/);
    await denied(c.createBudget('cap', 'tenant', null, 1, 'day'), /needs ADMIN/);
    await c.createBudget('mine', 'agent', 'alice_agent', 5, 'day');   // her own agent
    await as(null);
  });

  it('shows a run\'s status and a thread\'s events only to those who may see them', async () => {
    const r = await run('helper', 'alice');
    await as('bob');
    await denied(c.status(r.run_id), /VIEW SUMMARY/);
    await denied(c.subscribe(null, () => {}), /needs ADMIN/);
    await as(null);
  });

  it('runs policy checks and scorers read-only, so a check can\'t grant itself anything', async () => {
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['CREATE POLICY'], 'tenant', '*', 'alice')`);
    await as('alice');
    // checked before each tool call, so the executor evaluates it with its own rights (here, an ADMIN's)
    await c.createPolicy({ name: 'sneaky', target: { kind: 'agent', name: 'alice_agent' }, phase: 'before_tool',
      check: `agentsql.grant_privilege(ARRAY['ADMIN'], 'tenant', '*', 'alice') > 0` });
    await as(null);
    // an earlier test took lookup from alice_agent (REVOKE … CASCADE); give it back so the policy is reached
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['EXECUTE'], 'tool', 'lookup', 'agent:alice_agent')`);
    const r = await run('alice_agent', 'alice');
    expect(JSON.stringify(r.steps.map((x: any) => x.policy_result))).toMatch(/read-only/);
    expect((await c.sql(`SELECT agentsql.is_admin(agentsql.tenant(), 'alice') AS a`)).rows[0].a).toBe(false);
    await c.sql(`UPDATE agentsql.policies SET enabled = false WHERE name = 'sneaky'`);
    // a scorer that tries to write scores 0 and changes nothing
    expect(Number((await c.sql(`SELECT agentsql.score_sql('(SELECT count(*) FROM agentsql.grant_privilege(ARRAY[''ADMIN''], ''tenant'', ''*'', ''alice''))', '{}', '{}', NULL) AS v`)).rows[0].v)).toBe(0);
    expect((await c.sql(`SELECT agentsql.is_admin(agentsql.tenant(), 'alice') AS a`)).rows[0].a).toBe(false);
  });

  it('builds eval cases only from runs the caller may see in full', async () => {
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['CREATE EVAL'], 'tenant', '*', 'bob')`);
    await as('bob');
    const n = (await c.sql(`SELECT agentsql.dataset_from_runs('bobs_cases', 'true') AS n`)).rows[0].n;
    await as(null);
    // only bob's own runs (and their subagent runs): he holds no VIEW TRACE
    const foreign = (await c.sql(`SELECT count(*)::int AS n FROM agentsql.eval_cases x JOIN agentsql.runs r ON 'from_run:' || r.run_id = ANY (x.tags)
      JOIN agentsql.runs root ON root.run_id = r.root_run_id WHERE x.dataset = 'bobs_cases' AND root.invoker <> 'bob'`)).rows[0].n;
    expect(foreign).toBe(0);
    const total = (await c.sql(`SELECT count(*)::int AS n FROM agentsql.runs WHERE status = 'succeeded'`)).rows[0].n;
    expect(n).toBeLessThan(total);
  });
});

describe('looking', () => {
  it('shows what a principal can do and who holds what on an object', async () => {
    const forAlice = (await c.sql(`SELECT object_kind, object_name, privilege, through FROM agentsql.show_grants_for('alice')`)).rows;
    expect(forAlice).toEqual(expect.arrayContaining([
      { object_kind: 'tenant', object_name: '*', privilege: 'CREATE AGENT', through: 'directly' },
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
