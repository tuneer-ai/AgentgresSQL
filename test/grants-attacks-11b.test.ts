/**
 * Attacks from an eleventh independent review of grants (each used to work); every one must now fail.
 */
/**
 * Review 11 proofs, part b (not part of the suite).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';

let c: AgentSQL;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const has = async (who: string, kind: string, name: string, priv: string) => (await c.sql(
  `SELECT agentsql.has_privilege(agentsql.tenant(), $1, $2, $3, $4) AS h`, [who, kind, name, priv])).rows[0].h;

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['mal', 'bob']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.grant(['CREATE AGENT', 'CREATE MEMORY SCOPE', 'CREATE EVAL'], { kind: 'tenant', name: '*' }, 'mal');
}, 120000);
afterAll(async () => { await c?.close(); });
beforeEach(async () => { await as(null); });

describe('review 11 b', () => {
  it('F4: a memory scope deleted and re-created starts empty', async () => {
    await c.createMemoryScope('hr_mem');
    await c.sql(`SELECT memory.upsert_fact('hr_mem', 'ceo', 'salary', '"9M-SECRET"')`);
    await c.sql(`INSERT INTO memory.plans (scope, goal_text, goal_hash, goal_embedding, plan, plan_hash, gherkin, status, score, uses, successes)
                 VALUES ('hr_mem', 'ceo salary', md5(memory.normalize_goal('ceo salary')), memory.embed('ceo salary'),
                         '{"steps":[]}', 'h1', 'Given PLAN-SECRET', 'active', 1, 5, 5)`);
    // an administrator removes the scope (the catalog row; grants on it go with it)
    await c.sql(`DELETE FROM memory.scopes WHERE name = 'hr_mem'`);
    await as('mal');
    await c.createMemoryScope('hr_mem');   // the name is free again
    const f = (await c.sql(`SELECT * FROM memory.query_facts('hr_mem', 'ceo')`)).rows;
    const p = (await c.sql(`SELECT gherkin FROM memory.match_plan('ceo salary', 'hr_mem')`)).rows;
    await as(null);
    expect(JSON.stringify(f) + JSON.stringify(p)).not.toContain('SECRET');
  });

  it('F5: a deleted dataset takes its cases', async () => {
    await c.sql(`SELECT agentsql.create_dataset('hr_cases')`);
    await c.sql(`SELECT agentsql.add_case('hr_cases', '"CASE-SECRET"', '"x"')`);
    await c.sql(`DELETE FROM agentsql.eval_cases WHERE false`);
    await c.sql(`DELETE FROM agentsql.eval_datasets WHERE name = 'hr_cases'`);
    const left = (await c.sql(`SELECT count(*)::int AS n FROM agentsql.eval_cases WHERE dataset = 'hr_cases'`)).rows[0].n;
    await as('mal');
    await c.sql(`SELECT agentsql.create_dataset('hr_cases')`);
    expect(await has('mal', 'dataset', 'hr_cases', 'VIEW')).toBe(true);
    await as(null);
    expect(left).toBe(0);
  });

  it('F6: revoking INVOKE takes the WITH TOOLS bundle granted with it', async () => {
    await c.createTool({ name: 'vault', kind: 'sql', description: 'x', body: `SELECT 'S' AS v` });
    await c.createAgent({ name: 'svc', model: 'scripted', tools: ['vault'], instructions: 'x' });
    await c.grant('INVOKE', { kind: 'agent', name: 'svc' }, 'bob', { withTools: true });
    expect(await has('bob', 'tool', 'vault', 'EXECUTE')).toBe(true);
    await c.revoke('INVOKE', { kind: 'agent', name: 'svc' }, 'bob', { cascade: true });
    expect(await has('bob', 'agent', 'svc', 'INVOKE')).toBe(false);
    expect(await has('bob', 'tool', 'vault', 'EXECUTE')).toBe(false);   // the bundle went with its INVOKE
    // and REVOKE ... WITH TOOLS can no longer find it (the INVOKE row is gone)
  });

  it('F7: nobody adds to a bundle someone else made', async () => {
    // alice (the admin) bundles agent svc2 for bob; mal holds MANAGE on the tool only (sees its grants)
    await c.createTool({ name: 'lookup', kind: 'sql', description: 'x', body: `SELECT 1 AS v` });
    await c.createAgent({ name: 'svc2', model: 'scripted', tools: ['lookup'], instructions: 'x' });
    await c.grant('INVOKE', { kind: 'agent', name: 'svc2' }, 'bob', { withTools: true });
    await c.grant('MANAGE', { kind: 'tool', name: 'lookup' }, 'mal');
    await as('mal');
    const b = (await c.sql(`SELECT bundle_id FROM agentsql.show_grants_on('tool', 'lookup') WHERE grantee = 'bob'`)).rows[0].bundle_id;
    expect(b).toBeTruthy();
    await expect(c.revoke('INVOKE', { kind: 'agent', name: 'svc2' }, 'bob')).rejects.toThrow();   // not his to revoke
    await expect(c.sql(`SELECT agentsql.grant_one(agentsql.tenant(), 'tool', 'lookup', 'EXECUTE', 'mal', false, 'bundle', $1)`, [b]))
      .rejects.toThrow(/not yours to add to/);
    await as(null);
    expect(await has('bob', 'agent', 'svc2', 'INVOKE')).toBe(true);
  });
});
