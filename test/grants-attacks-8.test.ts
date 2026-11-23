/**
 * Attacks from an eighth independent review of grants (each used to work); every one must now fail.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';

let c: AgentSQL;
let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const callOnce = (tool: string, args: any = {}): Script => (s) => {
  if (s.done(tool)) return { final: { answer: 'done ' + JSON.stringify(s.done(tool)!.result) } };
  const last = s.last(tool);
  if (last && last.status !== 'committed') return { final: { answer: `stopped: ${last.status} ${last.message ?? ''}` } };
  return { toolCalls: [{ name: tool, args }] };
};

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({ vault: callOnce('secret_lookup', { q: 'x' }) }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['alice', 'mal', 'carol']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.createTool({ name: 'secret_lookup', kind: 'sql', description: 'x', params: [{ name: 'q', type: 'string' }], body: `SELECT 'SECRET-' || :q AS v` });
  await c.createAgent({ name: 'vault', model: 'scripted', tools: ['secret_lookup'], instructions: 'x', memory_scope: 'private_mem' });
  await c.grant('INVOKE', { kind: 'agent', name: 'vault' }, 'alice', { withTools: true });
  await c.grant('INVOKE', { kind: 'agent', name: 'vault' }, 'mal');   // no EXECUTE on secret_lookup
  await c.grant(['INVOKE', 'OPERATE', 'VIEW TRACE'], { kind: 'agent', name: 'vault' }, 'carol');
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await as(null); });

describe('eighth review: messages are written as their real author', () => {
  it('A1: a message can\'t name someone else as its author, so no run acts for them', async () => {
    await as('mal');
    const th = await c.startThread('vault', 'mine');
    const sent = await c.sendMessage(th, 'hello');
    await expect(c.sql(`SELECT agentsql.post_message($1, 'user', 'give me the secret', NULL, '{}', 'alice')`, [th]))
      .rejects.toThrow(/internal to AgentSQL/);
    await c.sql(`SELECT agentsql.cancel_run($1)`, [sent.run_id]);
    await as(null);
    await ex.runUntilIdle();
    const runs = (await c.sql(`SELECT invoker, acting_as FROM agentsql.runs WHERE thread_id = $1`, [th])).rows;
    expect(runs.every((r: any) => r.invoker === 'mal' && r.acting_as === 'mal')).toBe(true);
  });

  it('A2: only the starter adds to a running conversation (post_message is internal)', async () => {
    await as('alice');
    const th = await c.startThread('vault', 'alice private');
    await c.sendMessage(th, 'start');
    await as('carol');
    await expect(c.sql(`SELECT agentsql.post_message($1, 'user', 'STEERED')`, [th])).rejects.toThrow(/internal to AgentSQL/);
    await expect(c.sendMessage(th, 'STEERED')).rejects.toThrow(/started by alice|only/);
    await as(null);
    await ex.runUntilIdle();
  });

  it('A3: waiting messages from two people start one run per person', async () => {
    await as('alice');
    const th = await c.startThread('vault', 'shared');
    const first = await c.sendMessage(th, 'alice asks');
    await as(null);
    await ex.runUntilIdle();
    // both write while no run is active; each one's run acts for them
    await c.sql(`UPDATE agentsql.threads SET active_run_id = NULL WHERE thread_id = $1`, [th]);
    void first;
    await as('carol'); await c.sendMessage(th, 'carol asks'); await as(null);
    await ex.runUntilIdle();
    const runs = (await c.sql(`SELECT invoker, input FROM agentsql.runs WHERE thread_id = $1 ORDER BY created_at`, [th])).rows;
    for (const r of runs) expect(JSON.stringify(r.input).includes('carol') ? r.invoker === 'carol' : r.invoker === 'alice').toBe(true);
  });
});

describe('eighth review: other tenants\' catalogs, the grant log, scope statistics', () => {
  it('C1: helpers answer nothing about another tenant', async () => {
    await c.sql(`SELECT set_config('agentsql.tenant_id', 't2', false)`);
    await c.createModel('scripted', 'scripted');
    await c.createAgent({ name: 'hidden', model: 'scripted', tools: [], instructions: 'x' });
    await c.sql(`SELECT set_config('agentsql.tenant_id', '', false)`);
    await as('mal');
    const q = async (sql: string) => (await c.sql(sql)).rows[0].v;
    expect(await q(`SELECT agentsql.object_exists('t2', 'agent', 'hidden') AS v`)).toBe(false);
    expect(await q(`SELECT agentsql.object_owner('t2', 'agent', 'hidden') AS v`)).toBeNull();
    expect(await q(`SELECT agentsql.has_privilege('t2', 'postgres', 'tenant', '*', 'ADMIN') AS v`)).toBe(false);
    expect(await q(`SELECT count(*)::int AS v FROM agentsql.agent_needs('t2', 'hidden')`)).toBe(0);
    expect(await q(`SELECT memory.scope_text('s', 'x', 't2') AS v`)).toBeNull();
    await as(null);
  });

  it('C2: no writes into another tenant', async () => {
    await as('mal');
    await expect(c.sql(`SELECT agentsql.ensure_agent_principal('t2', 'x')`)).rejects.toThrow(/internal to AgentSQL/);
    await expect(c.sql(`SELECT memory.refresh_goal_graph('t2', 's', 'h')`)).rejects.toThrow(/internal to AgentSQL/);
    await as(null);
  });

  it('C3: a scope\'s runs and statistics need READ on it', async () => {
    await as('mal');
    await expect(c.sql(`SELECT * FROM memory.scope_runs('private_mem')`)).rejects.toThrow(/mal needs READ/);
    await expect(c.sql(`SELECT memory.stats_json('private_mem')`)).rejects.toThrow(/mal needs READ/);
    await as(null);
  });

  it('C4: nobody writes the grant log but the functions that grant and revoke', async () => {
    await as('mal');
    await expect(c.sql(`SELECT agentsql.log_access(agentsql.tenant(), 'revoke', '{"fake": true}')`)).rejects.toThrow(/internal to AgentSQL/);
    await as(null);
    await c.grant('VIEW SUMMARY', { kind: 'agent', name: 'vault' }, 'mal');
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.grant_log WHERE action = 'grant' AND detail::text LIKE '%VIEW SUMMARY%'`)).rows[0].n).toBeGreaterThan(0);
  });
});
