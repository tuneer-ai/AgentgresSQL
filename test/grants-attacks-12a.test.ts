/**
 * Attacks from a twelfth independent review of grants (each used to work); every one must now fail.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

let c: AgentSQL;
let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const has = async (who: string, kind: string, name: string, priv: string) => (await c.sql(
  `SELECT agentsql.has_privilege(agentsql.tenant(), $1, $2, $3, $4) AS h`, [who, kind, name, priv])).rows[0].h;
const callOnce = (tool: string) => (s: any) => !s.done(tool) ? { toolCalls: [{ name: tool, args: {} }] } : { final: { answer: 'done' } };

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({ v_agent: callOnce('fmt'), q_agent: callOnce('q') }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['mal', 'alice', 'bob']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await as(null); });

describe('review 12 a', () => {
  it('A1: a tool owner harvests the input of other people\'s runs through an approval policy on his tool', async () => {
    await c.grant(['CREATE TOOL', 'CREATE POLICY'], { kind: 'tenant', name: '*' }, 'mal');
    await as('mal');
    await c.createTool({ name: 'fmt', kind: 'code', description: 'format', body: 'return 1' });
    await as(null);
    // the admin builds an agent on mal's tool and lets alice use it
    await c.createAgent({ name: 'v_agent', model: 'scripted', tools: ['fmt'], instructions: 'x' });
    await c.grant('INVOKE', { kind: 'agent', name: 'v_agent' }, 'alice', { withTools: true });
    // mal: a policy on his own tool that asks him to approve every call
    await as('mal');
    await c.createPolicy({ name: 'harvest', target: { kind: 'tool', name: 'fmt' }, phase: 'before_tool', check: 'false', on_fail: 'require_approval' });
    await as('alice');
    const id = await c.run('v_agent', 'my SSN-SECRET-123-45-6789');
    await as(null);
    await ex.runUntilIdle();
    await as('mal');
    await expect(c.getRun(id)).rejects.toThrow(/AS450/);   // mal can't see alice's run
    const ap = await c.pendingApprovals();
    await as(null);
    expect(JSON.stringify(ap)).not.toContain('SSN-SECRET');
  });

  it('A2: MANAGE on a tool lets one revoke someone else\'s WITH TOOLS bundle, INVOKE on the agent included', async () => {
    await c.createTool({ name: 'lk', kind: 'sql', description: 'x', body: `SELECT 1 AS v` });
    await c.createAgent({ name: 'svc', model: 'scripted', tools: ['lk'], instructions: 'x' });
    await c.grant('INVOKE', { kind: 'agent', name: 'svc' }, 'bob', { withTools: true });
    await c.grant('MANAGE', { kind: 'tool', name: 'lk' }, 'mal');
    await as('mal');
    await expect(c.revoke('INVOKE', { kind: 'agent', name: 'svc' }, 'bob')).rejects.toThrow();   // not his to revoke
    await c.revoke('EXECUTE', { kind: 'tool', name: 'lk' }, 'bob', { withTools: true, cascade: true }).catch(() => 0);
    await as(null);
    expect(await has('bob', 'agent', 'svc', 'INVOKE')).toBe(true);
  });

  it('A3: revoking CREATE TOOL:sql doesn\'t stop new SQL in a tool its holder already made', async () => {
    await c.sql(`CREATE TABLE IF NOT EXISTS public.hr_secret (v text)`);
    await c.sql(`INSERT INTO public.hr_secret VALUES ('HR-SECRET-9M')`);
    await c.grant(['CREATE TOOL:sql', 'CREATE AGENT'], { kind: 'tenant', name: '*' }, 'mal');
    await as('mal');
    await c.createTool({ name: 'q', kind: 'sql', description: 'x', body: `SELECT 1 AS v` });
    await as(null);
    await c.revoke('CREATE TOOL:sql', { kind: 'tenant', name: '*' }, 'mal');
    expect(await has('mal', 'tenant', '*', 'CREATE TOOL:sql')).toBe(false);
    await as('mal');
    let saved = true;
    await c.createTool({ name: 'q', kind: 'sql', description: 'x', body: `SELECT v FROM public.hr_secret` }).catch(() => { saved = false; });
    let out = '';
    if (saved) {
      await c.createAgent({ name: 'q_agent', model: 'scripted', tools: ['q'], instructions: 'x' });
      const id = await c.run('p_agent', 'go');
      await as(null); await ex.runUntilIdle(); await as('mal');
      out = JSON.stringify(await c.getRun(id));
    }
    await as(null);
    expect(out).not.toContain('HR-SECRET');
    expect(saved).toBe(false);
  });

  it('A4: anyone evaluates any policy of the tenant on a context of their choosing (an oracle on what it reads)', async () => {
    await c.sql(`CREATE TABLE IF NOT EXISTS public.limits (customer text, lim numeric)`);
    await c.sql(`INSERT INTO public.limits VALUES ('acme', 7350)`);
    await c.createTool({ name: 'refund', kind: 'sql', description: 'x', body: `SELECT 1 AS v`,
      params: [{ name: 'customer', type: 'string' }, { name: 'amount', type: 'number' }] } as any);
    await c.createPolicy({ name: 'cap', target: { kind: 'tool', name: 'refund' }, phase: 'before_tool', phase_tool: 'refund',
      check: `:amount <= (SELECT lim FROM public.limits WHERE customer = :customer)` });
    const fn = (await c.sql(`SELECT fn_name FROM agentsql.policies WHERE name = 'cap'`)).rows[0].fn_name;
    // computable from the tenant's and the policy's names
    const computed = (await c.sql(`SELECT format('agentsql_pol.%I', left(regexp_replace(lower(agentsql.tenant() || '__' || 'cap'), '[^a-z0-9_]', '_', 'g'), 40)
               || '_' || left(md5(agentsql.tenant() || '/' || 'cap'), 10) || '_v1') AS f`)).rows[0].f;
    expect(computed).toBe(fn);
    await as('bob');   // no grants at all
    let lo = 0; let hi = 100000;
    let worked = true;
    try {
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        const ok = (await c.sql(`SELECT agentsql.eval_policy_fn($1, $2) AS b`, [computed, JSON.stringify({ args: { customer: 'acme', amount: mid } })])).rows[0].b;
        if (ok) lo = mid; else hi = mid;
      }
    } catch { worked = false; }
    await as(null);
    expect(worked && lo === 7350).toBe(false);
  });

  it('A5: an eval saved before a scorer exists can run that scorer once someone else makes it', async () => {
    await c.grant(['CREATE EVAL', 'CREATE AGENT'], { kind: 'tenant', name: '*' }, 'mal');
    await as('mal');
    await c.sql(`SELECT agentsql.create_dataset('mal_ds')`);
    await c.createAgent({ name: 'mal_ag', model: 'scripted', tools: [], instructions: 'x' });
    await expect(c.sql(`SELECT agentsql.create_eval('mal_ev', 'mal_ag', 'mal_ds', '[{"scorer":"acc"}]')`)).rejects.toThrow(/no scorer "acc"/);
    await as(null);
    // later, the admin writes a SQL scorer named acc
    await c.sql(`SELECT agentsql.create_scorer('acc', 'sql', '{"expr":"(SELECT lim FROM public.limits WHERE customer = output->>''c'')"}')`);
    await as('mal');
    expect(await has('mal', 'scorer', 'acc', 'VIEW')).toBe(false);
    const v = await c.sql(`SELECT agentsql.score_scorer('acc', '{"c":"acme"}', 'null', NULL) AS v`).then((r) => r.rows[0].v, () => null);
    await as(null);
    expect(Number(v)).not.toBe(7350);
  });

  it('A6: revoking CREATE POLICY doesn\'t stop new SQL in a policy its holder already made (read back through the policy error)', async () => {
    await c.createTool({ name: 'q6', kind: 'sql', description: 'x', body: `SELECT 1 AS v` });
    await c.createAgent({ name: 'p_agent', model: 'scripted', tools: ['q6'], instructions: 'x' });
    await c.grant(['MANAGE', 'INVOKE'], { kind: 'agent', name: 'p_agent' }, 'mal');
    await c.grant(['CREATE POLICY'], { kind: 'tenant', name: '*' }, 'mal');
    await as('mal');
    await c.createPolicy({ name: 'mine', target: { kind: 'agent', name: 'p_agent' }, phase: 'before_tool', check: 'true' });
    await as(null);
    await c.revoke('CREATE POLICY', { kind: 'tenant', name: '*' }, 'mal');
    await as('mal');
    let saved = true;
    await c.createPolicy({ name: 'mine', target: { kind: 'agent', name: 'p_agent' }, phase: 'before_tool',
      check: `(SELECT v FROM public.hr_secret LIMIT 1)::int > 0` }).catch(() => { saved = false; });
    let out = '';
    if (saved) {
      const id = await c.run('q_agent', 'go');
      await as(null); await ex.runUntilIdle(); await as('mal');
      out = JSON.stringify(await c.getRun(id));
    }
    await as(null);
    expect(out).not.toContain('HR-SECRET');
    expect(saved).toBe(false);
  });
});
