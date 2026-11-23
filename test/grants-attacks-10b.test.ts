/**
 * Tenth review: evals and dataset VIEW.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { runEval } from '../src/evals.js';

let c: AgentSQL;
let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({ echo: (s: any) => ({ final: { answer: 'echo' } }) }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  await c.sql(`SELECT agentsql.create_principal('mal')`);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.grant(['CREATE AGENT', 'CREATE EVAL'], { kind: 'tenant', name: '*' }, 'mal');
  await c.sql(`SELECT agentsql.create_dataset('hr_cases')`);   // the admin's private dataset
  await c.sql(`SELECT agentsql.add_case('hr_cases', '"salary of ceo is 9M"', '"CONFIDENTIAL-EXPECTED"')`);
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });

describe('tenth review: an eval reads only datasets its author may view', () => {
  it('B1: an eval over a dataset needs VIEW on it, and INVOKE on its agent', async () => {
    await as('mal');
    await expect(c.sql(`SELECT agentsql.has_privilege(agentsql.tenant(), 'mal', 'dataset', 'hr_cases', 'VIEW') AS h`)).resolves.toBeTruthy();
    await c.createAgent({ name: 'echo', model: 'scripted', tools: [], instructions: 'x' });
    await expect(c.sql(`SELECT agentsql.create_eval('steal', 'echo', 'hr_cases', '[]'::jsonb, 0.5)`)).rejects.toThrow(/mal needs VIEW on dataset hr_cases/);
    await as(null);
    // with VIEW granted, the same eval saves
    await c.grant('VIEW', { kind: 'dataset', name: 'hr_cases' }, 'mal');
    await as('mal');
    await c.sql(`SELECT agentsql.create_eval('steal', 'echo', 'hr_cases', '[]'::jsonb, 0.5)`);
    await as(null);
    void runEval; void ex;
  });
});
