// AgentSQL Apps, phase A (docs/design/18-apps.md): entities, entity tools and actions.
// Entities are tables with row-level security; tools bound to them run as agentsql_app for the run's
// caller, so each caller sees and changes only their own rows, whoever wrote the tool.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';
import { openTestDb } from './helpers.js';

// call the tools the input lists, one per turn ({calls: [{tool, args}]}), then answer with each result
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

let c: AgentSQL; let ex: Executor;
const as = async (who: string | null, f: () => Promise<any>) => { await c.actAs(who); try { return await f(); } finally { await c.actAs(null); } };
const call = async (who: string, calls: { tool: string; args?: unknown }[], agent = 'desk') => as(who, async () => {
  const id = await c.run(agent, JSON.stringify({ calls }));
  await ex.runUntilIdle();
  const r = await c.getRun(id);
  return { status: r.status, out: r.output?.answer ? JSON.parse(r.output.answer) : r.error };
});
const err = async (sql: string, params: unknown[] = []) => {
  try { await c.sql(sql, params); return null; } catch (e: any) { return String(e.message); }
};

const TICKET_COLUMNS = [
  { name: 'title', type: 'text', not_null: true, description: 'Short summary' },
  { name: 'priority', type: 'text', default: 'p2', check_in: ['p0', 'p1', 'p2', 'p3'] },
  { name: 'status', type: 'text', default: 'open' },
  { name: 'owner', type: 'text', not_null: true, default: 'agentsql_app.viewer()' },
];

beforeAll(async () => {
  c = await openTestDb();
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, id: 'ex-apps', model: new ScriptedModel({ desk: caller, other: caller }) });
}, 60000);
afterAll(async () => { await ex?.stop(); await c?.close(); });

describe('entities', () => {
  it('makes a table with row-level security from a definition', async () => {
    const v = (await c.sql(`SELECT agentsql.create_entity('ticket', $1::jsonb, 'A customer support issue', 'support',
      'owner = agentsql_app.viewer()', 'owner = agentsql_app.viewer()') AS v`, [JSON.stringify(TICKET_COLUMNS)])).rows[0].v;
    expect(v).toBe(1);
    const e = (await c.sql(`SELECT * FROM agentsql.entities WHERE name = 'ticket'`)).rows[0];
    expect(e).toMatchObject({ schema_name: 'support', table_name: 'ticket', is_current: true, read_using: 'owner = agentsql_app.viewer()' });
    // a key was added
    expect(e.columns.map((x: any) => x.name)).toEqual(['id', 'title', 'priority', 'status', 'owner']);
    const t = (await c.sql(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'support.ticket'::regclass`)).rows[0];
    expect(t).toEqual({ relrowsecurity: true, relforcerowsecurity: false });
    const pols = (await c.sql(`SELECT policyname, cmd, roles FROM pg_policies WHERE schemaname = 'support' AND tablename = 'ticket' ORDER BY 1`)).rows;
    expect(pols.map((p: any) => p.policyname)).toEqual(['entity_delete', 'entity_insert', 'entity_read', 'entity_update']);
    expect(pols.every((p: any) => String(p.roles).includes('agentsql_app'))).toBe(true);
  });

  it('refuses names, types, defaults and conditions that would be SQL of their own', async () => {
    const mk = (cols: unknown, read = 'true', schema = 'support', name = 'x') =>
      err(`SELECT agentsql.create_entity($1, $2::jsonb, 'd', $3, $4)`, [name, JSON.stringify(cols), schema, read]);
    expect(await mk([{ name: 'a', type: 'text' }], 'true', 'support', 'Bad Name')).toMatch(/AS110: an entity name must be a lower-case name/);
    expect(await mk([{ name: 'a; drop', type: 'text' }])).toMatch(/AS110/);
    expect(await mk([{ name: 'a', type: 'text); DROP TABLE x; --' }])).toMatch(/AS111: unsupported column type/);
    expect(await mk([{ name: 'a', type: 'regclass' }])).toMatch(/AS111/);
    expect(await mk([{ name: 'a', type: 'text', default: { sql: 'pg_sleep(1)' } }])).toMatch(/AS110: entity x: column a: a default/);
    expect(await mk([{ name: 'a', type: 'text' }], `set_config('role', 'postgres', false) IS NOT NULL`)).toMatch(/AS112: .*calls set_config/);
    expect(await mk([{ name: 'a', type: 'text' }], `pg_catalog.set_config('x','y',true) = 'y'`)).toMatch(/AS112: .*calls pg_catalog.set_config/);
    expect(await mk([{ name: 'a', type: 'text' }], `"set_config"('x','y',true) = 'y'`)).toMatch(/AS112: .*quoted identifier/);
    expect(await mk([{ name: 'a', type: 'text' }], `true) WITH CHECK (true`)).toMatch(/AS112: .*parentheses/);
    expect(await mk([{ name: 'a', type: 'text' }], `true; DROP TABLE support.ticket`)).toMatch(/AS112: .*contains ;/);
    expect(await mk([{ name: 'a', type: 'text' }], `EXISTS (SELECT 1 FROM agentsql.tools)`)).toMatch(/AS112: .*AgentSQL's or the system's tables/);
    expect(await mk([{ name: 'a', type: 'text' }], `a = $$x$$`)).toMatch(/AS112: .*\$/);
    expect(await mk([{ name: 'a', type: 'text' }], 'true', 'agentsql')).toMatch(/AS110: entity x: schema agentsql is not for entities/);
    expect(await mk([{ name: 'a', type: 'text' }], 'true', 'pg_temp')).toMatch(/AS110/);
    // a string that merely contains those words is fine
    expect(await mk([{ name: 'a', type: 'text' }], `a <> 'set_config(); agentsql.tools --'`, 'support', 'fine')).toBeNull();
  });

  it('won\'t take over a table it didn\'t make, or another entity\'s', async () => {
    await c.sql(`CREATE TABLE support.legacy (id int PRIMARY KEY)`);
    expect(await err(`SELECT agentsql.create_entity('legacy', '[{"name":"a","type":"text"}]', 'd', 'support', 'true')`))
      .toMatch(/AS113: entity legacy: table support.legacy already exists and is not an entity/);
    expect(await err(`SELECT agentsql.create_entity('ticket2', '[{"name":"a","type":"text"}]', 'd', 'support', 'true', NULL, '{"table": "ticket"}')`))
      .toMatch(/AS113: .*already belongs to another entity/);
  });

  it('new versions may add columns and change conditions, not remove or retype columns', async () => {
    await c.sql(`SELECT agentsql.create_entity('note', '[{"name":"body","type":"text"}]', 'A note', 'support', 'true', 'true')`);
    await c.sql(`SELECT agentsql.create_entity('note', '[{"name":"body","type":"text"},{"name":"tags","type":"text[]"}]', 'A note', 'support', 'true', 'true')`);
    expect((await c.sql(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'support' AND table_name = 'note'`)).rows[0].n).toBe(3);
    expect((await c.sql(`SELECT version, is_current FROM agentsql.entities WHERE name = 'note' ORDER BY version`)).rows)
      .toEqual([{ version: 1, is_current: false }, { version: 2, is_current: true }]);
    expect(await err(`SELECT agentsql.create_entity('note', '[{"name":"tags","type":"text[]"}]', 'A note', 'support', 'true')`))
      .toMatch(/AS114: entity note: removing column body needs a migration/);
    expect(await err(`SELECT agentsql.create_entity('note', '[{"name":"body","type":"integer"},{"name":"tags","type":"text[]"}]', 'A note', 'support', 'true')`))
      .toMatch(/AS114: entity note: changing column body needs a migration/);
  });
});

describe('entity tools and actions', () => {
  beforeAll(async () => {
    const act = (name: string, params: unknown, target: unknown, extra = '') =>
      c.sql(`SELECT agentsql.create_action($1, 'ticket', 'entity', $2::jsonb, $1 || ' a ticket', NULL, $3::jsonb${extra})`,
            [name, JSON.stringify(params), JSON.stringify(target)]);
    await act('open_ticket', [{ name: 'title', type: 'string' }, { name: 'priority', type: 'string', required: false }],
              { op: 'insert', set: { title: ':title', priority: ':priority' } });
    await act('escalate', [{ name: 'id', type: 'string' }], { op: 'update', set: { priority: 'p0', status: 'escalated' } });
    await act('my_tickets', [{ name: 'status', type: 'string', required: false }], { op: 'list', filter: { status: ':status' }, order_by: 'title' });
    await act('get_ticket', [{ name: 'id', type: 'string' }], { op: 'get' });
    await act('drop_ticket', [{ name: 'id', type: 'string' }], { op: 'delete' });
    await c.createAgent({ name: 'desk', model: 'scripted', instructions: 'help',
      tools: ['open_ticket', 'escalate', 'my_tickets', 'get_ticket', 'drop_ticket'] });
  });

  it('actions are tools: entity kind, bound to the entity, with the SQL left to AgentSQL', async () => {
    const t = (await c.sql(`SELECT kind, entity, side_effect, body, target FROM agentsql.tools WHERE name = 'escalate' AND is_current`)).rows[0];
    expect(t).toEqual({ kind: 'entity', entity: 'ticket', side_effect: 'write', body: null,
      target: { op: 'update', set: { priority: 'p0', status: 'escalated' }, key: ['id'] } });
    expect((await c.sql(`SELECT side_effect FROM agentsql.tools WHERE name = 'my_tickets'`)).rows[0].side_effect).toBe('read');
  });

  it('each caller makes, sees and changes only their own rows', async () => {
    const a = await call('alice', [{ tool: 'open_ticket', args: { title: 'Login broken' } }, { tool: 'open_ticket', args: { title: 'Export slow', priority: 'p1' } }]);
    expect(a.status).toBe('succeeded');
    expect(a.out.map((x: any) => x.status)).toEqual(['committed', 'committed']);
    expect(a.out[0].result).toMatchObject({ title: 'Login broken', priority: 'p2', status: 'open', owner: 'alice' });
    const aliceId = a.out[0].result.id;
    await call('bob', [{ tool: 'open_ticket', args: { title: 'Bob\'s printer' } }]);

    const lists = await call('alice', [{ tool: 'my_tickets' }]);
    expect(lists.out[0].result.map((x: any) => x.title)).toEqual(['Export slow', 'Login broken']);
    expect((await call('bob', [{ tool: 'my_tickets' }])).out[0].result.map((x: any) => x.title)).toEqual(['Bob\'s printer']);

    // bob can neither see nor change alice's ticket: to him it isn't there
    const b = await call('bob', [{ tool: 'get_ticket', args: { id: aliceId } }, { tool: 'escalate', args: { id: aliceId } }, { tool: 'drop_ticket', args: { id: aliceId } }]);
    expect(b.out.map((x: any) => x.error)).toEqual(['not_found', 'not_found', 'not_found']);
    // alice can
    const a2 = await call('alice', [{ tool: 'escalate', args: { id: aliceId } }, { tool: 'my_tickets', args: { status: 'escalated' } }]);
    expect(a2.out[0].result).toMatchObject({ id: aliceId, priority: 'p0', status: 'escalated' });
    expect(a2.out[1].result.map((x: any) => x.title)).toEqual(['Login broken']);
  });

  it('a check constraint or a forged owner is refused by the database, not by the model\'s good sense', async () => {
    await c.sql(`SELECT agentsql.create_action('open_for', 'ticket', 'entity', '[{"name":"title","type":"string"},{"name":"owner","type":"string"}]',
      'open a ticket for someone', NULL, '{"op": "insert", "set": {"title": ":title", "owner": ":owner"}}')`);
    await c.sql(`SELECT agentsql.create_action('set_priority', 'ticket', 'entity', '[{"name":"id","type":"string"},{"name":"priority","type":"string"}]',
      'set the priority', NULL, '{"op": "update", "set": {"priority": ":priority"}}')`);
    await c.createAgent({ name: 'other', model: 'scripted', instructions: 'help', tools: ['open_for', 'set_priority', 'open_ticket'] });
    const r = await call('mallory', [{ tool: 'open_for', args: { title: 'x', owner: 'alice' } }, { tool: 'open_ticket', args: { title: 'mine', priority: 'urgent' } }], 'other');
    expect(r.out[0]).toMatchObject({ status: 'failed', error: 'not_allowed' });
    expect(r.out[0].message).toMatch(/row-level security/);
    expect(r.out[1]).toMatchObject({ status: 'failed', error: 'invalid_args' });
    expect(r.out[1].message).toMatch(/outside what its column allows \(ticket_priority: its allowed values, min or max\)/);
    expect((await call('alice', [{ tool: 'my_tickets' }])).out[0].result.map((x: any) => x.title)).toEqual(['Export slow', 'Login broken']);
  });

  it('refuses entity tools that don\'t make sense', async () => {
    const mk = (target: unknown, params: unknown = [{ name: 'id', type: 'string' }]) =>
      err(`SELECT agentsql.create_action('bad', 'ticket', 'entity', $1::jsonb, 'bad', NULL, $2::jsonb)`, [JSON.stringify(params), JSON.stringify(target)]);
    expect(await mk({ op: 'drop' })).toMatch(/AS103: entity tool bad: op is insert, update, delete, get, list or claim/);
    expect(await mk({ op: 'update', set: { nope: 1 } })).toMatch(/AS103: entity tool bad: entity ticket has no column nope/);
    expect(await mk({ op: 'update', set: { id: ':id' } })).toMatch(/the key \(id\) can't be changed/);
    expect(await mk({ op: 'update', set: { title: ':missing' } })).toMatch(/:missing is not one of its parameters/);
    expect(await mk({ op: 'update', set: { title: { sql: 'now()' } } })).toMatch(/set title to a parameter or a string/);
    expect(await mk({ op: 'get' }, [])).toMatch(/get finds the row by its key, so it needs a parameter id/);
    expect(await mk({ op: 'list', where: 'true' })).toMatch(/AS105: entity tool bad: unknown target setting\(s\): where/);
    expect(await err(`SELECT agentsql.create_tool('bad', 'entity', '[]', 'bad', NULL, '{"op": "list"}')`)).toMatch(/needs entity = <entity name>/);
    expect(await err(`SELECT agentsql.create_tool('bad', 'http', '[]', 'bad', NULL, '{"method":"GET","url":"http://x"}', '{"entity": "ticket"}')`))
      .toMatch(/only sql and entity tools can be bound to an entity/);
    await c.sql(`SELECT agentsql.create_entity('readonly_thing', '[{"name":"a","type":"text"}]', 'd', 'support', 'true')`);
    expect(await err(`SELECT agentsql.create_action('w', 'readonly_thing', 'entity', '[]', 'w', NULL, '{"op": "insert", "set": {"a": "x"}}')`))
      .toMatch(/AS115: tool w writes, but entity readonly_thing has no write condition/);
  });
});

describe('action policies', () => {
  it('REQUIRES becomes a policy that denies; APPROVAL one that waits for a person', async () => {
    await c.sql(`SELECT agentsql.create_action('retitle', 'ticket', 'entity', '[{"name":"id","type":"string"},{"name":"title","type":"string"}]',
      'retitle a ticket', NULL, '{"op": "update", "set": {"title": ":title"}}', 'length(:title) <= 20')`);
    await c.sql(`SELECT agentsql.create_action('purge', 'ticket', 'entity', '[{"name":"id","type":"string"}]',
      'delete a ticket', NULL, '{"op": "delete"}', NULL, NULL, '{"from": "support_leads", "within": "4 hours"}')`);
    const pols = (await c.sql(`SELECT name, target_name, on_fail, approver_role, approval_ttl::text AS ttl FROM agentsql.policies
                               WHERE target_name IN ('retitle', 'purge') ORDER BY name`)).rows;
    expect(pols).toEqual([
      { name: 'purge_approval', target_name: 'purge', on_fail: 'require_approval', approver_role: 'support_leads', ttl: '04:00:00' },
      { name: 'retitle_requires', target_name: 'retitle', on_fail: 'deny', approver_role: null, ttl: '24:00:00' }]);
    await c.createAgent({ name: 'desk', model: 'scripted', instructions: 'help', tools: ['open_ticket', 'retitle', 'purge'] });
    const made = await call('erin', [{ tool: 'open_ticket', args: { title: 'Short' } }]);
    const id = made.out[0].result.id;
    const r = await call('erin', [{ tool: 'retitle', args: { id, title: 'A title much too long to keep' } }, { tool: 'retitle', args: { id, title: 'Better' } }]);
    expect(r.out.map((x: any) => x.status)).toEqual(['blocked', 'committed']);
    // the delete waits for an approval instead of running
    const runId = await as('erin', () => c.run('desk', JSON.stringify({ calls: [{ tool: 'purge', args: { id } }] })));
    await ex.runUntilIdle();
    expect((await c.getRun(runId)).status).toBe('waiting');
    expect((await c.sql(`SELECT count(*)::int AS n FROM support.ticket WHERE id = $1`, [id])).rows[0].n).toBe(1);
  });
});

describe('sql tools bound to an entity', () => {
  it('run as agentsql_app: the entity\'s rows for the caller, and nothing of AgentSQL\'s', async () => {
    await c.sql(`SELECT agentsql.create_tool('count_mine', 'sql', '[]', 'count my tickets', 'SELECT count(*)::int AS n FROM support.ticket', NULL, '{"entity": "ticket"}')`);
    await c.sql(`SELECT agentsql.create_tool('peek_catalog', 'sql', '[]', 'peek', 'SELECT name FROM agentsql.tools', NULL, '{"entity": "ticket"}')`);
    await c.sql(`SELECT agentsql.create_tool('who', 'sql', '[]', 'who', 'SELECT current_user AS u, agentsql_app.viewer() AS v', NULL, '{"entity": "ticket"}')`);
    await c.createAgent({ name: 'counter', model: 'scripted', instructions: 'help', tools: ['count_mine', 'peek_catalog', 'who'] });
    ex = new Executor({ db: c.db, id: 'ex-apps2', model: new ScriptedModel({ desk: caller, other: caller, counter: caller }) });
    const r = await call('alice', [{ tool: 'count_mine' }, { tool: 'peek_catalog' }, { tool: 'who' }], 'counter');
    expect(r.out[0].result).toEqual([{ n: 2 }]);
    expect(r.out[1]).toMatchObject({ status: 'failed', error: 'sql' });
    expect(r.out[1].message).toMatch(/permission denied for schema agentsql/);
    expect(r.out[2].result).toEqual([{ u: 'agentsql_app', v: 'alice' }]);
  });

  it('roll back when their ensures condition doesn\'t hold afterwards', async () => {
    await c.sql(`SELECT agentsql.create_tool('reopen_all', 'sql', '[{"name":"to","type":"string"}]', 'set every ticket of mine to a status',
      'UPDATE support.ticket SET status = :to RETURNING id', NULL,
      '{"entity": "ticket", "side_effect": "write", "ensures": "NOT EXISTS (SELECT 1 FROM support.ticket WHERE status = ''closed'') AND jsonb_array_length(:result) > 0"}')`);
    await c.createAgent({ name: 'counter', model: 'scripted', instructions: 'help', tools: ['reopen_all', 'count_mine'] });
    const r = await call('alice', [{ tool: 'reopen_all', args: { to: 'closed' } }, { tool: 'reopen_all', args: { to: 'pending' } }], 'counter');
    expect(r.out[0]).toMatchObject({ status: 'failed', error: 'ensures' });
    expect(r.out[0].message).toMatch(/reopen_all: its ensures condition does not hold afterwards/);
    expect(r.out[1]).toMatchObject({ status: 'committed' });
    expect(r.out[1].result).toHaveLength(2);
    expect((await c.sql(`SELECT owner, status, count(*)::int AS n FROM support.ticket WHERE owner IN ('alice', 'bob') GROUP BY 1, 2 ORDER BY 1, 2`)).rows)
      .toEqual([{ owner: 'alice', status: 'pending', n: 2 }, { owner: 'bob', status: 'open', n: 1 }]);   // bob's isn't alice's to change
    // ensures is checked like row-level security conditions
    expect(await err(`SELECT agentsql.create_tool('e', 'sql', '[]', 'e', 'SELECT 1', NULL, '{"entity": "ticket", "ensures": "set_config(''role'',''postgres'',false) = ''x''"}')`))
      .toMatch(/AS112: tool e: the ensures condition is not allowed: it calls set_config/);
    expect(await err(`SELECT agentsql.create_tool('e', 'sql', '[]', 'e', 'SELECT 1', NULL, '{"ensures": "true"}')`))
      .toMatch(/AS105: tool e: ensures applies to tools bound to an entity/);
  });
});

describe('tenants', () => {
  it('an entity\'s rows belong to its tenant, whatever another tenant\'s tools say', async () => {
    await c.sql(`SELECT set_config('agentsql.tenant_id', 'other', false)`);
    try {
      await c.createModel('scripted', 'scripted');
      // another tenant binds a tool to an entity of its own, then points its SQL at the first tenant's table
      await c.sql(`SELECT agentsql.create_entity('mine', '[{"name":"a","type":"text"}]', 'd', 'other_apps', 'true', 'true')`);
      await c.sql(`SELECT agentsql.create_tool('steal', 'sql', '[]', 'steal', 'SELECT title, owner FROM support.ticket', NULL, '{"entity": "mine"}')`);
      await c.createAgent({ name: 'counter', model: 'scripted', instructions: 'help', tools: ['steal'] });
      const r = await call('alice', [{ tool: 'steal' }], 'counter');
      expect(r.out[0]).toMatchObject({ status: 'committed', result: [] });
      // and the first tenant's tools can't be bound to its entities
      expect(await err(`SELECT agentsql.create_tool('t2', 'sql', '[]', 't', 'SELECT 1', NULL, '{"entity": "ticket"}')`)).toMatch(/AS101: tool t2: no entity "ticket"/);
    } finally {
      await c.sql(`SELECT set_config('agentsql.tenant_id', '', false)`);
    }
  });
});

describe('grants', () => {
  it('creating an entity needs CREATE ENTITY, binding a tool needs READ or WRITE on it', async () => {
    await c.sql(`SELECT agentsql.create_principal('carol', 'user', NULL)`);
    await c.sql(`SELECT agentsql.create_principal('dave', 'user', NULL)`);
    await c.sql(`SELECT agentsql.grant_privilege(ARRAY['CREATE TOOL'], 'tenant', '*', 'dave')`);
    await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
    try {
      expect(await as('carol', () => err(`SELECT agentsql.create_entity('c1', '[{"name":"a","type":"text"}]', 'd', 'support', 'true')`)))
        .toMatch(/AS450: permission denied: carol needs CREATE ENTITY/);
      expect(await as('dave', () => err(`SELECT agentsql.create_action('dave_list', 'ticket', 'entity', '[]', 'l', NULL, '{"op": "list"}')`)))
        .toMatch(/AS450: permission denied: dave needs READ on entity ticket/);
      await c.sql(`SELECT agentsql.grant_privilege(ARRAY['READ'], 'entity', 'ticket', 'dave')`);
      expect(await as('dave', () => err(`SELECT agentsql.create_action('dave_list', 'ticket', 'entity', '[]', 'l', NULL, '{"op": "list"}')`))).toBeNull();
      expect(await as('dave', () => err(`SELECT agentsql.create_action('dave_close', 'ticket', 'entity', '[{"name":"id","type":"string"}]', 'c', NULL, '{"op": "update", "set": {"status": "closed"}}')`)))
        .toMatch(/AS450: permission denied: dave needs WRITE on entity ticket/);
    } finally {
      await c.sql(`SELECT agentsql.set_security_mode('open')`);
    }
  });
});
