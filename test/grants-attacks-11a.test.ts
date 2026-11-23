/**
 * Attacks from an eleventh independent review of grants (each used to work); every one must now fail.
 */
/**
 * Review 11 proofs (not part of the suite).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { runEval } from '../src/evals.js';

let c: AgentSQL;
let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const has = async (who: string, kind: string, name: string, priv: string) => (await c.sql(
  `SELECT agentsql.has_privilege(agentsql.tenant(), $1, $2, $3, $4) AS h`, [who, kind, name, priv])).rows[0].h;

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({ memo: () => ({ final: { answer: 'ok' } }), echo: (s: any) => ({ final: { answer: 'x' } }) }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  await c.sql(`SELECT agentsql.create_principal('mal')`);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.grant(['CREATE AGENT', 'CREATE EVAL'], { kind: 'tenant', name: '*' }, 'mal');
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await as(null); });

describe('review 11', () => {
  it('F1: an agent that remembers in a scope needs its author to hold READ there too', async () => {
    await c.createMemoryScope('hr_mem');
    // the admin's secret plan in the scope
    await c.sql(`INSERT INTO memory.plans (scope, goal_text, goal_hash, goal_embedding, plan, plan_hash, gherkin, status, score, uses, successes)
                 VALUES ('hr_mem', 'ceo salary', md5(memory.normalize_goal('ceo salary')), memory.embed('ceo salary'),
                         '{"steps":[]}', 'h1', 'Given SECRET-CEO-SALARY-9M', 'active', 1, 5, 5)`);
    await c.grant('WRITE', { kind: 'memory_scope', name: 'hr_mem' }, 'mal');   // a write-only contributor
    expect(await has('mal', 'memory_scope', 'hr_mem', 'READ')).toBe(false);
    await as('mal');
    await expect(c.sql(`SELECT * FROM memory.match_plan('ceo salary', 'hr_mem')`)).rejects.toThrow(/READ/);
    // remembering there means reading what is remembered: READ is needed too
    await expect(c.createAgent({ name: 'memo', model: 'scripted', tools: [], instructions: 'x', memory_scope: 'hr_mem', memory_mode: 'read_write' }))
      .rejects.toThrow(/mal needs READ on memory scope hr_mem/);
    await as(null);
    return;
    const g = (await c.sql(`SELECT privilege, parent_grant FROM agentsql.grants WHERE grantee = 'agent:memo' AND object_kind = 'memory_scope' ORDER BY 1`)).rows;
    expect(await has('agent:memo', 'memory_scope', 'hr_mem', 'READ')).toBe(true);   // never held by mal
    // the admin revokes mal's WRITE with CASCADE: the agent's READ stays
    await c.revoke('WRITE', { kind: 'memory_scope', name: 'hr_mem' }, 'mal', { cascade: true });
    expect(await has('agent:memo', 'memory_scope', 'hr_mem', 'WRITE')).toBe(false);
    expect(await has('agent:memo', 'memory_scope', 'hr_mem', 'READ')).toBe(true);
    // mal's run of his agent reads the scope's plans
    await as('mal');
    const id = await c.run('memo', 'ceo salary');
    await as(null);
    const m = (await c.sql(`SELECT gherkin FROM memory.match_plan('ceo salary', 'hr_mem', 'identical', 0.0, 3, 0.6, $1)`, [id])).rows;
    await ex.runUntilIdle();
    await as('mal');
    const r = await c.getRun(id);
    await as(null);
    expect(m.map((x: any) => x.gherkin).join()).toContain('SECRET-CEO-SALARY-9M');
  });

  it('F2: revoking VIEW on a dataset stops the evals built on it', async () => {
    await c.sql(`SELECT agentsql.create_dataset('hr_cases')`);
    await c.sql(`SELECT agentsql.add_case('hr_cases', '"case one"', '"x"')`);
    await c.grant('VIEW', { kind: 'dataset', name: 'hr_cases' }, 'mal');
    await as('mal');
    await c.createAgent({ name: 'echo', model: 'scripted', tools: [], instructions: 'x' });
    await c.sql(`SELECT agentsql.create_eval('steal', 'echo', 'hr_cases', '[]'::jsonb, 0.0)`);
    await as(null);
    await c.revoke('VIEW', { kind: 'dataset', name: 'hr_cases' }, 'mal', { cascade: true });
    expect(await has('mal', 'dataset', 'hr_cases', 'VIEW')).toBe(false);
    // a case added after the revoke
    await c.sql(`SELECT agentsql.add_case('hr_cases', '"NEW-SECRET-CASE after revoke"', '"x"')`);
    await as('mal');
    // runEval drives the runs through the executor
    const res: any = await runEval(c, ex, 'steal').catch((e) => e);
    expect(String(res?.message)).toMatch(/needs VIEW on dataset hr_cases/);
    const rid = (await c.sql(`SELECT eval_run_id FROM agentsql.eval_runs WHERE eval_name = 'steal' ORDER BY started_at DESC NULLS LAST LIMIT 1`)).rows[0]?.eval_run_id;
    const rep = (await c.sql(`SELECT agentsql.eval_report($1) AS r`, [rid])).rows[0].r;
    await as(null);
    expect(JSON.stringify(rep ?? null)).not.toContain('NEW-SECRET-CASE');
  });

  it('F3 (documented, as in Postgres): revoking ADMIN leaves the grants the ex-ADMIN made', async () => {
    await c.createTool({ name: 'vault', kind: 'sql', description: 'x', body: `SELECT 'SECRET' AS v` });
    await c.grant('ADMIN', { kind: 'tenant', name: '*' }, 'mal');
    await as('mal');
    await c.grant(['EXECUTE', 'MANAGE'], { kind: 'tool', name: 'vault' }, 'mal', { grantOption: true });
    await c.grant('CREATE TOOL:sql', { kind: 'tenant', name: '*' }, 'mal');
    await as(null);
    await c.revoke('ADMIN', { kind: 'tenant', name: '*' }, 'mal', { cascade: true });
    expect(await has('mal', 'tenant', '*', 'ADMIN')).toBe(false);
    // as in Postgres, grants an ex-ADMIN made stay (documented): an ADMIN who demotes someone revokes
    // those too if they should go
    expect(await has('mal', 'tool', 'vault', 'MANAGE')).toBe(true);
    expect(await has('mal', 'tenant', '*', 'CREATE TOOL:sql')).toBe(true);
  });
});
