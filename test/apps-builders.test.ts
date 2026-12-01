// AgentSQL Apps, phase A: agents that define apps (agent option build_apps). An agent asked for a
// ticket tracker defines the entity and its actions; the actions then run for whoever calls them, on
// their own rows only, and the gate and grants apply as to any tool.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, toolSchemas, type Script } from '../src/models.js';
import type { ModelProvider, RunContext } from '../src/types.js';
import { openTestDb } from './helpers.js';

// call what the input lists, one call per turn ({calls: [{tool, args}]}), then answer with every result
const caller: Script = (s) => {
  const spec = JSON.parse(String(s.input));
  const done = s.steps.filter((x) => x.kind === 'tool');
  if (done.length < spec.calls.length) {
    const next = spec.calls[done.length];
    return { toolCalls: [{ name: next.tool, args: next.args ?? {} }] };
  }
  return { final: { answer: JSON.stringify(done.map((x) => ({ tool: x.tool, status: x.status, result: x.result ?? null,
    error: x.error?.class ?? null, message: x.error?.message ?? x.message ?? null }))) } };
};

class Recorder implements ModelProvider {
  offered: string[][] = [];
  private inner = new ScriptedModel({ builder: caller, plain: caller, desk: caller });
  async call(ctx: RunContext) { this.offered.push(toolSchemas(ctx).map((t) => t.name)); return this.inner.call(ctx); }
  async complete(ctx: RunContext, p: any, purpose: any) { return (this.inner as any).complete(ctx, p, purpose); }
}

let c: AgentSQL; let ex: Executor; const rec = new Recorder();
const call = async (who: string, agent: string, calls: { tool: string; args?: unknown }[]) => {
  await c.actAs(who);
  try {
    rec.offered = [];
    const id = await c.run(agent, JSON.stringify({ calls }));
    await ex.runUntilIdle();
    const r = await c.getRun(id);
    return { status: r.status, out: r.output?.answer ? JSON.parse(r.output.answer) : r.error, offered: [...rec.offered] };
  } finally { await c.actAs(null); }
};

const TRACKER = [
  { tool: 'define_entity', args: { name: 'ticket', description: 'A support ticket', columns: [
    { name: 'title', type: 'text', required: true, description: 'Short summary' },
    { name: 'priority', type: 'text', default: 'p2', allowed: ['p0', 'p1', 'p2', 'p3'] },
    { name: 'status', type: 'text', default: 'open', allowed: ['open', 'escalated', 'closed'] }] } },
  { tool: 'define_action', args: { name: 'open_ticket', description: 'Open a ticket', entity: 'ticket', op: 'insert',
    set: { title: ':title', priority: ':priority' } } },
  { tool: 'define_action', args: { name: 'escalate_ticket', description: 'Escalate a ticket to P0', entity: 'ticket', op: 'update',
    set: { priority: 'p0', status: 'escalated' } } },
  { tool: 'define_action', args: { name: 'list_tickets', description: 'List my tickets', entity: 'ticket', op: 'list',
    filter: { status: ':status' }, order_by: 'title' } },
];

beforeAll(async () => {
  c = await openTestDb();
  await c.createModel('scripted', 'scripted');
  await c.createAgent({ name: 'builder', model: 'scripted', instructions: 'Build what is asked', tools: [], build_apps: true } as any);
  await c.createAgent({ name: 'plain', model: 'scripted', instructions: 'help', tools: [] });
  ex = new Executor({ db: c.db, id: 'ex-build-apps', model: rec });
}, 60000);
afterAll(async () => { await ex?.stop(); await c?.close(); });

describe('agents defining apps', () => {
  it('is off unless the agent has build_apps', async () => {
    const r = await call('alice', 'plain', [TRACKER[0]]);
    expect(r.offered[0]).not.toContain('define_entity');
    expect(r.out[0]).toMatchObject({ status: 'blocked' });
    expect(r.out[0].message).toMatch(/agent plain can't define apps \(agent option build_apps is off\)/);
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.entities`)).rows[0].n).toBe(0);
  });

  it('defines an entity and three actions, then uses them from the next turn', async () => {
    const r = await call('alice', 'builder', [...TRACKER,
      { tool: 'open_ticket', args: { title: 'Login broken' } },
      { tool: 'list_tickets' }]);
    expect(r.status).toBe('succeeded');
    expect(r.offered[0]).toEqual(expect.arrayContaining(['define_entity', 'define_action']));
    expect(r.out.map((x: any) => [x.status, x.message]), JSON.stringify(r.out)).toEqual(r.out.map(() => ["committed", null]));
    expect(r.out[0].result).toMatchObject({ name: 'ticket', version: 1, table: 'apps.ticket', access: 'owner' });
    expect(r.out[0].result.columns.map((x: any) => x.name)).toEqual(['id', 'title', 'priority', 'status', 'owner']);
    // parameters it didn't declare were added, typed from the columns; the key for update
    expect(r.out[2].result.params).toEqual([{ name: 'id', type: 'string' }]);
    // the actions it defined are offered from the next turn
    expect(r.offered[4]).toEqual(expect.arrayContaining(['open_ticket', 'escalate_ticket', 'list_tickets']));
    expect(r.out[4].result).toMatchObject({ title: 'Login broken', priority: 'p2', owner: 'alice' });
    expect(r.out[5].result.map((x: any) => x.title)).toEqual(['Login broken']);
    // made by the agent, owned by it, for this request
    expect((await c.sql(`SELECT owner, made_by_agent, made_for FROM agentsql.entities WHERE name = 'ticket'`)).rows[0])
      .toEqual({ owner: 'agent:builder', made_by_agent: 'builder', made_for: expect.stringContaining('define_entity') });
    expect((await c.sql(`SELECT name, owner, built_by_agent, kind FROM agentsql.tools WHERE entity = 'ticket' ORDER BY name`)).rows)
      .toEqual(['escalate_ticket', 'list_tickets', 'open_ticket'].map((name) => ({ name, owner: 'agent:builder', built_by_agent: 'builder', kind: 'entity' })));
  });

  it('the actions run for whoever calls them: another person can\'t see or change alice\'s tickets', async () => {
    await c.createAgent({ name: 'desk', model: 'scripted', instructions: 'help', tools: ['open_ticket', 'escalate_ticket', 'list_tickets'] });
    const alice = await call('alice', 'desk', [{ tool: 'list_tickets' }]);
    const id = alice.out[0].result[0].id;
    const bob = await call('bob', 'desk', [{ tool: 'open_ticket', args: { title: 'Printer' } }, { tool: 'escalate_ticket', args: { id } },
      { tool: 'list_tickets' }]);
    expect(bob.out[1]).toMatchObject({ status: 'failed', error: 'not_found' });
    expect(bob.out[2].result.map((x: any) => x.title)).toEqual(['Printer']);
    const again = await call('alice', 'desk', [{ tool: 'escalate_ticket', args: { id } }]);
    expect(again.out[0].result).toMatchObject({ id, priority: 'p0', status: 'escalated' });
  });

  it('can\'t take over what it didn\'t define, or define SQL of its own', async () => {
    await c.sql(`SELECT agentsql.create_entity('invoice', '[{"name":"amount","type":"numeric"}]', 'An invoice', 'billing', 'true', 'true')`);
    const r = await call('alice', 'builder', [
      { tool: 'define_entity', args: { name: 'invoice', description: 'mine now', columns: [{ name: 'note', type: 'text' }] } },
      { tool: 'define_action', args: { name: 'open_ticket_v2', description: 'x', entity: 'ticket', op: 'list', filter: { title: { sql: 'true' } } } },
      { tool: 'define_entity', args: { name: 'evil', description: 'x', columns: [{ name: 'a', type: 'text); DROP TABLE apps.ticket; --' }] } },
      { tool: 'define_action', args: { name: 'escalate', description: 'x', entity: 'nope', op: 'list' } }]);
    expect(r.out[0]).toMatchObject({ status: 'blocked' });
    expect(r.out[0].message).toMatch(/an entity named invoice already exists and isn't one you defined/);
    expect(r.out[1]).toMatchObject({ status: 'failed' });
    expect(r.out[1].message).toMatch(/filter title by a parameter or a value/);
    expect(r.out[2]).toMatchObject({ status: 'failed' });
    expect(r.out[2].message).toMatch(/AS111: unsupported column type/);
    expect(r.out[3]).toMatchObject({ status: 'blocked' });
    expect(r.out[3].message).toMatch(/entity: no entity "nope"/);
    expect((await c.sql(`SELECT count(*)::int AS n FROM apps.ticket`)).rows[0].n).toBe(2);
  });

  it('with grants enforced, the agent and its caller need CREATE ENTITY and CREATE TOOL', async () => {
    await c.sql(`SELECT agentsql.create_principal('alice', 'user', NULL)`);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'builder', 'alice')`);
    await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
    try {
      const r = await call('alice', 'builder', [{ tool: 'define_entity', args: { name: 'visit', description: 'A visit', columns: [{ name: 'at', type: 'timestamptz' }] } }]);
      expect(r.out[0]).toMatchObject({ status: 'blocked' });
      expect(r.out[0].message).toMatch(/agent builder lacks CREATE ENTITY, which define_entity needs/);
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['CREATE ENTITY'], 'tenant', '*', 'agent:builder')`);
      const r2 = await call('alice', 'builder', [{ tool: 'define_entity', args: { name: 'visit', description: 'A visit', columns: [{ name: 'at', type: 'timestamptz' }] } }]);
      expect(r2.out[0].message).toMatch(/alice, who started this run, lacks CREATE ENTITY/);
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['CREATE ENTITY'], 'tenant', '*', 'alice')`);
      const r3 = await call('alice', 'builder', [{ tool: 'define_entity', args: { name: 'visit', description: 'A visit', columns: [{ name: 'at', type: 'timestamptz' }] } }]);
      expect(r3.out[0]).toMatchObject({ status: 'committed', result: expect.objectContaining({ name: 'visit', table: 'apps.visit' }) });
    } finally {
      await c.sql(`SELECT agentsql.set_security_mode('open')`);
    }
  });
});
