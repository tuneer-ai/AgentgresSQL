/**
 * ALTER AGENT … SET BUDGET: the per-run budget is changed on its own, and updating an agent from a bundle or
 * Pingu's template keeps the value set here.
 */
import fs from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { exportBundle, importBundle } from '../src/bundles.js';
import { ACTIONS } from '../src/studio.js';
import { openTestDb } from './helpers.js';

let c: AgentSQL;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const current = async (name: string) => (await c.sql(`SELECT version, status, budget_usd, options, skills, tools, instructions, max_steps
  FROM agentsql.agents WHERE tenant_id = agentsql.tenant() AND name = $1 AND is_current`, [name])).rows[0];

beforeAll(async () => {
  c = await openTestDb();
  await c.createModel('scripted', 'scripted');
  await c.createTool({ name: 'lookup', kind: 'sql', description: 'Look up', params: [{ name: 'q', type: 'string' }], body: 'SELECT :q AS q' });
  await c.createSkill({ name: 'tone', description: 'Write plainly', body: 'Be plain.' });
}, 60000);
afterAll(async () => { await c?.close(); });
beforeEach(async () => { await as(null); });

describe('ALTER AGENT … SET BUDGET', () => {
  it('saves a new version with only the budget changed, and NONE removes the limit', async () => {
    await c.createAgent({ name: 'helper', model: 'scripted', tools: ['lookup'], instructions: 'help', skills: ['tone'], max_steps: 7, budget_usd: 2, todo: true });
    const v = (await c.sql(`SELECT agentsql.set_agent_budget('helper', 5) AS v`)).rows[0].v;
    const a = await current('helper');
    expect(a).toMatchObject({ version: v, status: 'active', instructions: 'help', tools: ['lookup'], skills: ['tone'], max_steps: 7 });
    expect(Number(a.budget_usd)).toBe(5);
    expect(a.options).toMatchObject({ todo: true, budget_usd: 5 });

    await c.sql(`SELECT agentsql.set_agent_budget('helper', NULL)`);
    const none = await current('helper');
    expect(none.budget_usd).toBeNull();
    expect(none.options).not.toHaveProperty('budget_usd');
    expect(none).toMatchObject({ skills: ['tone'], max_steps: 7 });
  });

  it('keeps skills attached after the agent was made', async () => {
    await c.createAgent({ name: 'attached', model: 'scripted', tools: [], instructions: 'x' });
    await c.sql(`SELECT agentsql.attach_skill('attached', 'tone')`);
    await c.sql(`SELECT agentsql.set_agent_budget('attached', 1.5)`);
    expect(await current('attached')).toMatchObject({ skills: ['tone'] });
  });

  it('refuses a budget that is zero, negative, or for an agent that does not exist', async () => {
    await expect(c.sql(`SELECT agentsql.set_agent_budget('helper', 0)`)).rejects.toThrow(/more than \$0/);
    await expect(c.sql(`SELECT agentsql.set_agent_budget('helper', -3)`)).rejects.toThrow(/more than \$0/);
    await expect(c.sql(`SELECT agentsql.set_agent_budget('nobody', 3)`)).rejects.toThrow(/no agent nobody/);
  });

  it('on an agent that requires an eval, the change waits as a candidate like any new version', async () => {
    await c.createAgent({ name: 'gated', model: 'scripted', tools: [], instructions: 'x', budget_usd: 1,
      require_eval: { eval: 'some_eval', threshold: 0.8 } } as any);
    const v = (await c.sql(`SELECT agentsql.set_agent_budget('gated', 9) AS v`)).rows[0].v;
    const live = await current('gated');
    expect(live.version).not.toBe(v);
    expect(Number(live.budget_usd)).toBe(1);
    expect((await c.sql(`SELECT status FROM agentsql.agents WHERE name = 'gated' AND version = $1`, [v])).rows[0].status).toBe('candidate');
  });
});

describe('Igloo', () => {
  it('the Change dialog saves through set_agent_budget, and an empty value is no limit', async () => {
    await c.createAgent({ name: 'studio_bot', model: 'scripted', tools: [], instructions: 'x', budget_usd: 2 });
    const ctx = { client: c } as any;
    await ACTIONS.set_agent_budget({ name: 'studio_bot', usd: 3.25 }, ctx);
    expect(Number((await current('studio_bot')).budget_usd)).toBe(3.25);
    await ACTIONS.set_agent_budget({ name: 'studio_bot', usd: '' }, ctx);
    expect((await current('studio_bot')).budget_usd).toBeNull();
    await expect(ACTIONS.set_agent_budget({ name: 'studio_bot', usd: 'lots' }, ctx)).rejects.toThrow(/US dollars/);
  });
});

describe('who may change it (security checks on)', () => {
  beforeAll(async () => {
    await c.createAgent({ name: 'owned', model: 'scripted', tools: [], instructions: 'x', budget_usd: 2 });
    await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
    for (const p of ['dev', 'user', 'mal']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
    await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
    await c.grant('ALTER', { kind: 'agent', name: 'owned' }, 'dev');
    await c.grant('INVOKE', { kind: 'agent', name: 'owned' }, 'user');
  });
  afterAll(async () => { await as(null); await c.sql(`SELECT agentsql.set_security_mode('open')`); });

  it('someone with ALTER on the agent changes it', async () => {
    await as('dev');
    await c.sql(`SELECT agentsql.set_agent_budget('owned', 4)`);
    await as(null);
    expect(Number((await current('owned')).budget_usd)).toBe(4);
  });

  it('attack: someone who may only run the agent cannot raise its budget', async () => {
    await as('user');
    await expect(c.sql(`SELECT agentsql.set_agent_budget('owned', 1000)`)).rejects.toThrow(/AS450|permission|not allowed/i);
    await as(null);
    expect(Number((await current('owned')).budget_usd)).toBe(4);
  });

  it('attack: someone with no grant cannot remove the limit', async () => {
    await as('mal');
    await expect(c.sql(`SELECT agentsql.set_agent_budget('owned', NULL)`)).rejects.toThrow(/AS450|permission|not allowed/i);
    await as(null);
    expect(Number((await current('owned')).budget_usd)).toBe(4);
  });
});

describe('updating from a bundle keeps the budget set here', () => {
  it('keeps a changed budget, and keeps no limit, across a re-import', async () => {
    await c.createAgent({ name: 'shipped', model: 'scripted', tools: ['lookup'], instructions: 'v1', budget_usd: 2 });
    const b = await exportBundle(c, ['shipped'], { name: 'shipped' });
    await c.sql(`SELECT agentsql.set_agent_budget('shipped', 7)`);
    await importBundle(c, { ...b, agents: b.agents.map((a) => ({ ...a, instructions: 'v2' })) });
    expect(await current('shipped')).toMatchObject({ instructions: 'v2' });
    expect(Number((await current('shipped')).budget_usd)).toBe(7);

    await c.sql(`SELECT agentsql.set_agent_budget('shipped', NULL)`);
    await importBundle(c, b);
    expect((await current('shipped')).budget_usd).toBeNull();
  });

  it('a first import takes the bundle’s budget', async () => {
    const t = await openTestDb();
    try {
      await t.createModel('scripted', 'scripted');
      await importBundle(t, { format: 'agentsql-bundle', name: 'x', agents: [{ name: 'fresh', model: 'scripted', tools: [], instructions: 'x', budget_usd: 3 }] } as any);
      expect(Number((await t.sql(`SELECT budget_usd FROM agentsql.agents WHERE name = 'fresh' AND is_current`)).rows[0].budget_usd)).toBe(3);
    } finally { await t.close(); }
  });

  it('updating Pingu from its template keeps the budget the person set', async () => {
    const tpl = JSON.parse(fs.readFileSync(new URL('../studio/public/templates/super.json', import.meta.url), 'utf8'));
    const t = await openTestDb();
    try {
      await importBundle(t, tpl);
      await t.sql(`SELECT agentsql.set_agent_budget('super_agent', 6)`);
      await importBundle(t, tpl);
      expect(Number((await t.sql(`SELECT budget_usd FROM agentsql.agents WHERE name = 'super_agent' AND is_current`)).rows[0].budget_usd)).toBe(6);
    } finally { await t.close(); }
  }, 60000);
});
