/**
 * Choosing a model other than an agent's own, for one run or for a conversation (Studio's model
 * picker): the model must be registered, and with security on, whoever chooses it needs USE on it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { refundScripts } from '../examples/refund.js';
import { makeEnv } from './helpers.js';

type Env = Awaited<ReturnType<typeof makeEnv>>;
const modelOf = async (c: AgentSQL, runId: string) => (await c.sql(`SELECT model_name FROM agentsql.runs WHERE run_id = $1`, [runId])).rows[0].model_name;
const threadModel = async (c: AgentSQL, t: string) => (await c.sql(`SELECT options->>'model' AS m FROM agentsql.threads WHERE thread_id = $1`, [t])).rows[0].m;

describe('choosing a model', () => {
  let env: Env;
  beforeAll(async () => {
    env = await makeEnv();
    await env.client.createModel('scripted_b', 'scripted');
  });
  afterAll(async () => { await env.close(); });

  it('runs an agent on another registered model', async () => {
    const c = env.client;
    const id = await c.run('refund_agent', 'Order A-1042 arrived broken', { model: 'scripted_b' });
    await env.executor.runUntilIdle();
    expect(await c.status(id)).toBe('succeeded');
    expect(await modelOf(c, id)).toBe('scripted_b');
    // its subagent keeps its own model
    const child = (await c.sql(`SELECT model_name FROM agentsql.runs WHERE parent_run_id = $1`, [id])).rows;
    expect(child.map((r: any) => r.model_name)).toEqual(['scripted']);
  }, 60000);

  it('refuses a model that is not registered', async () => {
    await expect(env.client.run('refund_agent', 'x', { model: 'nope' })).rejects.toThrow(/AS101.*model "nope" not found/);
    await expect(env.client.replay((await env.client.sql(`SELECT run_id FROM agentsql.runs WHERE status = 'succeeded' LIMIT 1`)).rows[0].run_id, { model: 'nope' }))
      .rejects.toThrow(/model "nope" not found/);
  });

  it('keeps a conversation on the chosen model until it is changed or cleared', async () => {
    const c = env.client;
    const t = await c.startThread('refund_agent', 'model test', { model: 'scripted_b' });
    expect(await threadModel(c, t)).toBe('scripted_b');
    const first = await c.sendMessage(t, 'Order A-1042 arrived broken');
    await env.executor.runUntilIdle();
    expect(await modelOf(c, first.run_id)).toBe('scripted_b');

    // back to the agent's own model
    await c.setThreadModel(t, null);
    expect(await threadModel(c, t)).toBeNull();
    const second = await c.sendMessage(t, 'Order A-1042 arrived broken again');
    await env.executor.runUntilIdle();
    expect(await modelOf(c, second.run_id)).toBe('scripted');

    // and to another one; the thread's other options are kept
    await c.sql(`UPDATE agentsql.threads SET options = options || '{"tags":["x"]}' WHERE thread_id = $1`, [t]);
    await c.setThreadModel(t, 'scripted_b');
    expect((await c.sql(`SELECT options FROM agentsql.threads WHERE thread_id = $1`, [t])).rows[0].options).toEqual({ tags: ['x'], model: 'scripted_b' });
  }, 60000);

  it('refuses unknown models and threads', async () => {
    const c = env.client;
    await expect(c.startThread('refund_agent', 't', { model: 'nope' })).rejects.toThrow(/model "nope" not found/);
    const t = await c.startThread('refund_agent');
    await expect(c.setThreadModel(t, 'nope')).rejects.toThrow(/model "nope" not found/);
    expect(await threadModel(c, t)).toBeNull();
    await expect(c.setThreadModel('00000000-0000-0000-0000-000000000000', 'scripted_b')).rejects.toThrow(/AS101.*thread .* not found/);
  });
});

describe('choosing a model with security on', () => {
  let s: AgentSQL;
  let ex: Executor;
  beforeAll(async () => {
    const pg = process.env.AGENTSQL_TEST_PG;
    if (pg) {
      const name = `agentsql_models_${Date.now()}`;
      const admin = await AgentSQL.open(pg, {}, { migrate: false });
      await admin.sql(`CREATE DATABASE ${name}`);
      await admin.close();
      const u = new URL(pg); u.pathname = `/${name}`;
      s = await AgentSQL.open(u.toString(), {}, { pool: { max: 1 } });
    } else {
      s = await AgentSQL.open('pglite');
    }
    const { setupRefund } = await import('../examples/refund.js');
    await setupRefund(s);
    await s.createModel('scripted_b', 'scripted');
    ex = new Executor({ db: s.db, model: new ScriptedModel(refundScripts()) });
    await s.sql(`SELECT agentsql.set_security_mode('enforced')`);
    await s.sql(`SELECT agentsql.create_principal('dana')`);
    await s.sql(`SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'refund_agent', 'dana', false, true)`);
  }, 60000);
  afterAll(async () => { await ex?.stop(); await s?.close(); });

  const as = (who: string | null) => s.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']);

  it('lets a caller use the agent\'s own model, but another model only with USE on it', async () => {
    await as('dana');
    try {
      const own = await s.run('refund_agent', 'Order A-1042 arrived broken');
      expect(own).toBeTruthy();
      await expect(s.run('refund_agent', 'Order A-1042 arrived broken', { model: 'scripted_b' }))
        .rejects.toThrow(/AS450.*dana needs USE on model scripted_b \(to run agent refund_agent on it\)/);
      await expect(s.startThread('refund_agent', 't', { model: 'scripted_b' })).rejects.toThrow(/AS450.*USE on model scripted_b/);
      const t = await s.startThread('refund_agent');
      await expect(s.setThreadModel(t, 'scripted_b')).rejects.toThrow(/AS450.*USE on model scripted_b \(to use it in this conversation\)/);

      await as(null);
      await s.sql(`SELECT agentsql.grant_privilege(ARRAY['USE'], 'model', 'scripted_b', 'dana')`);
      await as('dana');
      const other = await s.run('refund_agent', 'Order A-1042 arrived broken', { model: 'scripted_b' });
      await s.setThreadModel(t, 'scripted_b');
      const m = await s.sendMessage(t, 'Order A-1042 arrived broken');
      await as(null);
      await ex.runUntilIdle();
      expect(await modelOf(s, other)).toBe('scripted_b');
      expect(await modelOf(s, m.run_id)).toBe('scripted_b');
      expect(await s.status(m.run_id)).toBe('succeeded');
    } finally { await as(null); }
  }, 60000);
});

describe('importing a template onto a registered model', () => {
  it('points every agent, review model and memory extractor at it, and creates none of the template\'s models', async () => {
    const fs = await import('node:fs');
    const { importBundle, useModel } = await import('../src/bundles.js');
    const { openTestDb } = await import('./helpers.js');
    const bundle = JSON.parse(fs.readFileSync(new URL('../studio/public/templates/refund.json', import.meta.url), 'utf8'));
    // a review model in an agent's options is remapped too; a model the template doesn't define is left alone
    const mapped = useModel({ ...bundle, agents: [{ ...bundle.agents[0], options: { ...bundle.agents[0].options, reviewer_model: 'claude', other_model: 'elsewhere' } }] }, 'my_bedrock');
    expect(mapped.agents[0]).toMatchObject({ model: 'my_bedrock', options: { reviewer_model: 'my_bedrock', other_model: 'elsewhere' } });

    const t = await openTestDb();
    try {
      await t.createModel('my_bedrock', 'bedrock', { model_id: 'anthropic.claude' });
      await expect(importBundle(t, bundle, { model: 'nope' })).rejects.toThrow(/model "nope" not found/);
      const r = await importBundle(t, bundle, { model: 'my_bedrock' });
      expect(r.created.filter((x) => x.kind === 'model')).toEqual([]);
      expect(r.skipped).toContainEqual({ kind: 'model', name: 'claude', reason: 'using my_bedrock' });
      expect((await t.sql(`SELECT name FROM agentsql.models ORDER BY name`)).rows.map((x: any) => x.name)).toEqual(['my_bedrock']);
      const agents = (await t.sql(`SELECT name, model FROM agentsql.agents WHERE is_current ORDER BY name`)).rows;
      expect(agents).toEqual([{ name: 'fraud_agent', model: 'my_bedrock' }, { name: 'refund_agent', model: 'my_bedrock' }]);
      expect((await t.sql(`SELECT options->>'extractor_model' AS m FROM memory.scopes`)).rows).toEqual([{ m: 'my_bedrock' }]);
      // without a model, the template's own models are created as before
      const plain = await importBundle(t, JSON.parse(fs.readFileSync(new URL('../studio/public/templates/super.json', import.meta.url), 'utf8')));
      expect(plain.created).toContainEqual({ kind: 'model', name: 'claude_sonnet' });
    } finally { await t.close(); }
  }, 60000);
});
