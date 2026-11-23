/**
 * Attacks from a sixth independent review of grants (each used to work); every one must now fail.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';

let c: AgentSQL;
let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const tenant = async (t: string | null) => { await c.sql(`SELECT set_config('agentsql.tenant_id', $1, false)`, [t ?? '']); };
const callOnce = (tool: string, args: any = {}): Script => (s) => {
  if (s.done(tool)) return { final: { answer: 'done ' + JSON.stringify(s.done(tool)!.result) } };
  const last = s.last(tool);
  if (last && last.status !== 'committed') return { final: { answer: `stopped: ${last.status} ${last.message ?? ''}` } };
  return { toolCalls: [{ name: tool, args }] };
};
const isAdmin = async (p: string) => (await c.sql(`SELECT agentsql.is_admin(agentsql.tenant(), $1) AS a`, [p])).rows[0].a;

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({ memagent: callOnce('lookup', { q: 'alice secret order 77' }) }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['alice', 'bob', 'mal', 'eve']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.createTool({ name: 'lookup', kind: 'sql', description: 'Look up', params: [{ name: 'q', type: 'string' }], body: 'SELECT :q AS q' });
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await tenant(null); await as(null); });

describe('sixth review: SQL text and internal parameters', () => {
  it('X1: step_exists predicate runs read-write in the caller session: any principal becomes ADMIN', async () => {
    await as('mal');
    expect(await isAdmin('mal')).toBe(false);
    // a predicate of the caller's own is refused (it must be one a saved policy uses), and even a
    // policy's own predicate runs read-only and is rolled back
    await expect(c.sql(`SELECT agentsql.step_exists('x', $1)`, [
      `true)) OR (SELECT CASE WHEN set_config('agentsql.principal', '', true) = '' THEN agentsql.grant_privilege(ARRAY['ADMIN'], 'tenant', '*', 'mal') END) IS NOT NULL OR ((false`]))
      .rejects.toThrow(/predicate from a saved policy/);
    await as(null);
    expect(await isAdmin('mal')).toBe(false);
  });

  it('X2: dataset_from_runs filter_sql (CREATE EVAL) does the same', async () => {
    await c.grant('CREATE EVAL', { kind: 'tenant', name: '*' }, 'eve');
    await as('eve');
    const inj = `false) UNION ALL SELECT $1, '1'::jsonb, '1'::jsonb, ARRAY[(SELECT CASE WHEN set_config('agentsql.principal', '', true) = '' THEN agentsql.grant_privilege(ARRAY['ADMIN'], 'tenant', '*', 'eve')::text END)] WHERE (true`;
    await expect(c.sql(`SELECT agentsql.dataset_from_runs('eves', $1)`, [inj])).rejects.toThrow(/eve needs CREATE TOOL:sql/);
    await as(null);
    // even with CREATE TOOL:sql the filter only picks runs, read-only
    await c.grant('CREATE TOOL:sql', { kind: 'tenant', name: '*' }, 'eve');
    await as('eve');
    await expect(c.sql(`SELECT agentsql.dataset_from_runs('eves', $1)`, [inj])).rejects.toThrow(/the filter did not run/);
    await as(null);
    expect(await isAdmin('eve')).toBe(false);
  });

  it('X3: score_sql reads anything for anyone (no CREATE TOOL:sql), via the error text', async () => {
    await c.sql(`SELECT agentsql.create_principal('topsecret_marker_principal')`);
    await as('mal');
    const err = await c.sql(`SELECT agentsql.score_sql($1, '{}', '{}', NULL)`,
      [`(SELECT string_agg(name, ',') FROM agentsql.principals WHERE name LIKE 'topsecret%')::numeric`]).then(() => '', (e) => String(e.message));
    await as(null);
    expect(err).toMatch(/mal needs CREATE TOOL:sql/);
    expect(err).not.toMatch(/topsecret_marker_principal/);
    // and a failing expression scores 0 without passing its error on
    const v = (await c.sql(`SELECT agentsql.score_sql($1, '{}', '{}', NULL) AS v`,
      [`(SELECT string_agg(name, ',') FROM agentsql.principals WHERE name LIKE 'topsecret%')::numeric`])).rows[0].v;
    expect(Number(v)).toBe(0);
  });

  it('X4: match_plan with a run id reads a memory scope the caller holds nothing on', async () => {
    await c.createAgent({ name: 'memagent', model: 'scripted', tools: ['lookup'], instructions: 'x', memory_scope: 'alice_mem' });
    await c.grant('INVOKE', { kind: 'agent', name: 'memagent' }, 'alice', { withTools: true });
    await c.grant('INVOKE', { kind: 'agent', name: 'memagent' }, 'mal');   // INVOKE only, no READ on alice_mem
    await as('alice');
    await c.run('memagent', 'refund alice order 77 please');
    await as('mal');
    const mine = await c.run('memagent', 'hello');
    await as(null);
    await ex.runUntilIdle();
    await as('mal');
    await expect(c.matchPlan('refund alice order 77 please', 'alice_mem', 'identical')).rejects.toThrow(/AS450/);
    await expect(c.sql(`SELECT * FROM memory.match_plan('refund alice order 77 please', 'alice_mem', 'auto', 0, 5, 0, $1)`, [mine]))
      .rejects.toThrow(/p_run is for the executor/);
    await as(null);
  });

  it('X5: export_skill and skill_file bypass the USE/ALTER checks of get_skill; get_skill(p_tenant) crosses tenants', async () => {
    await c.createSkill({ name: 'draft-two', description: 'x', body: 'draft secret body', status: 'draft', files: { 'a.md': 'file secret' } } as any);
    await c.createSkill({ name: 'live-one', description: 'x', body: 'live body', files: { 'b.md': 'live file secret' } } as any);
    await as('mal');
    await expect(c.getSkill('draft-two', 1)).rejects.toThrow(/AS450/);
    await expect(c.sql(`SELECT agentsql.export_skill('draft-two', 1) AS s`)).rejects.toThrow(/mal needs ALTER on skill draft-two/);
    await expect(c.sql(`SELECT agentsql.skill_file('live-one', 'b.md') AS f`)).rejects.toThrow(/mal needs USE on skill live-one/);
    await expect(c.sql(`SELECT agentsql.get_skill('draft-two', 1, 'default') AS s`)).rejects.toThrow(/p_tenant is for the executor/);
    await as(null);
  });

  it('X6: upsert_fact can\'t write into another tenant for a caller acting as a principal', async () => {
    await c.sql(`SELECT memory.create_scope('victim_scope')`);
    await tenant('other2');
    await c.sql(`SELECT memory.create_scope('victim_scope')`);
    await as('mal');
    await expect(c.sql(`SELECT memory.upsert_fact('victim_scope', 'k', 'p', '"poisoned"', 1, 'manual', NULL, NULL, 'default')`)).rejects.toThrow(/p_tenant is for the executor/);
    await as(null);
    await tenant(null);
    const f = (await c.sql(`SELECT object FROM memory.facts WHERE tenant_id = 'default' AND scope = 'victim_scope'`)).rows;
    expect(f.length).toBe(0);
  });
});
