/**
 * Every native statement added so that all of Agentgres has SQL (proxy/src/translate/more.rs): translated by the
 * real agentsql-proxy binary, then run against a database with the examples set up. Catches a statement whose
 * translation calls a function with the wrong name, arguments or types. Skipped when the proxy isn't built.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupSuper } from '../examples/super.js';
import { makeEnv } from './helpers.js';

const bin = process.env.AGENTSQL_PROXY_BIN ?? new URL('../proxy/target/release/agentsql-proxy', import.meta.url).pathname;
const translate = (sql: string) => execFileSync(bin, ['translate', sql], { encoding: 'utf8' }).trim();

describe.skipIf(!fs.existsSync(bin))('native SQL for the rest of Agentgres', () => {
  let env: Awaited<ReturnType<typeof makeEnv>>;
  const run = async (stmt: string) => {
    const sql = translate(stmt);
    expect(sql, stmt).toMatch(/^SELECT /);
    return (await env.client.sql(sql)).rows;
  };
  let runId = '';
  beforeAll(async () => {
    env = await makeEnv();
    await setupSuper(env.client, { model: 'scripted' });
    runId = await env.client.run('refund_agent', 'Order A-1042 arrived broken');
    await env.executor.runUntilIdle();
  }, 120000);
  afterAll(async () => { await env?.close(); });

  it('facts and the context graph', async () => {
    const [{ fact_id }] = await run(`REMEMBER 'Project Falcon' deadline = 'March' IN super_memory FOR ME`);
    expect(fact_id).toMatch(/^[0-9a-f-]{36}$/);
    await run(`REMEMBER 'Billing Service' owner = 'Platform team' IN super_memory`);
    await run(`REMEMBER 'Billing Service' 'on call' = 'Arjun' IN super_memory FOR GROUP platform`);
    await run(`SHARE FACT '${fact_id}' WITH EVERYONE`);
    expect((await run(`SHOW FACTS ABOUT 'Billing Service' IN super_memory`)).map((r: any) => r.predicate)).toContain('owner');
    expect((await run(`SHOW FACTS ABOUT 'Billing Service' owner IN super_memory AS OF '2999-01-01'`))[0].object).toBe('Platform team');
    const ctx = await run(`SHOW CONTEXT FOR 'who owns billing service?' IN super_memory`);
    expect(ctx.some((r: any) => /Platform team/.test(r.line))).toBe(true);
    const near = await run(`SHOW NEIGHBORS OF ENTITY 'Billing Service' DEPTH 2 VIA (owner)`);
    expect(Array.isArray(near)).toBe(true);
    await run(`SHOW NEIGHBORS OF ENTITY 'Billing Service' AS OF '2026-01-01'`);
    await run(`ALIAS ENTITY 'Ledger' AS 'Ledger DB'`);
    await run(`UNALIAS ENTITY 'Ledger' FROM 'Ledger DB'`);
    const step = (await env.client.sql(`SELECT step_id FROM agentsql.steps WHERE run_id = $1 AND tool_name = 'issue_refund' LIMIT 1`, [runId])).rows[0];
    if (step) expect((await run(`SHOW WHY STEP '${step.step_id}'`)).length).toBeGreaterThan(0);
    await run(`SHOW LINEAGE OF RUN '${runId}'`);
  }, 60000);

  it('skills learned from plans, from draft to export', async () => {
    const plan = (await env.client.sql(`SELECT plan_id FROM memory.plans LIMIT 1`)).rows[0];
    expect(plan).toBeTruthy();
    const [{ version }] = await run(`CREATE SKILL "native-learned" FROM PLAN '${plan.plan_id}'`);
    expect((await run(`SHOW SKILL "native-learned" VERSION ${version}`))[0].skill).toMatchObject({ name: 'native-learned', status: 'draft' });
    await run(`PUBLISH SKILL "native-learned" VERSION ${version}`);
    expect((await run(`SHOW SKILL "native-learned"`))[0].skill).toMatchObject({ status: 'active' });
    expect((await run(`EXPORT SKILL "native-learned"`))[0].skill).toMatchObject({ name: 'native-learned', version });
    await run(`RETIRE SKILL "native-learned"`);
    expect((await run(`SHOW SKILL "native-learned"`))[0].skill).toBeNull();
    expect((await run(`SHOW SKILL "native-learned" VERSION ${version}`))[0].skill).toMatchObject({ status: 'retired' });

    await env.client.sql(translate(`CREATE SKILL "native-files" DESCRIPTION 'With a file' FILE 'references/notes.md' AS $$Read me$$ AS $$# Notes$$`));
    expect((await run(`SHOW SKILL "native-files" FILE 'references/notes.md'`))[0].content).toBe('Read me');
    expect((await run(`SHOW SKILL "native-files" FILE 'references/missing.md'`))[0].content).toBeNull();
  }, 60000);

  it('threads, Python packages, tool drafts and eval runs', async () => {
    const [{ thread_id }] = await run(`START THREAD WITH AGENT support_agent`);
    await run(`ALTER THREAD '${thread_id}' SET MODEL scripted`);
    expect((await env.client.sql(`SELECT options->>'model' AS model FROM agentsql.threads WHERE thread_id = $1`, [thread_id])).rows[0].model).toBe('scripted');
    await run(`ALTER THREAD '${thread_id}' SET MODEL NONE`);
    expect((await env.client.sql(`SELECT options->>'model' AS model FROM agentsql.threads WHERE thread_id = $1`, [thread_id])).rows[0].model).toBeNull();
    await run(`CLOSE THREAD '${thread_id}'`);
    expect((await env.client.sql(`SELECT status FROM agentsql.threads WHERE thread_id = $1`, [thread_id])).rows[0].status).toBe('closed');

    await run(`ALLOW PYTHON PACKAGE sympy`);
    expect((await run(`SHOW PYTHON PACKAGES`)).map((r: any) => r.package)).toContain('sympy');
    expect((await run(`DISALLOW PYTHON PACKAGE sympy`))[0].removed).toBe(true);
    expect((await run(`SHOW PYTHON PACKAGES`)).map((r: any) => r.package)).not.toContain('sympy');

    await expect(run(`SHOW TOOL DRAFT no_such_draft`)).rejects.toThrow(/AS320|no tool draft/);
    expect((await run(`SHOW EVAL RUN '00000000-0000-0000-0000-000000000000'`))[0].report).toBeNull();
  }, 60000);

  it('memory, plans and feedback', async () => {
    expect((await run(`SHOW MEMORY STATS FOR refund_memory`))[0].stats).toBeTruthy();
    await run(`SHOW MEMORY STATS FOR refund_memory BY BATCH 10`);
    await run(`SHOW PLAN FOR 'Order Z-9 arrived broken' IN refund_memory`);
    await run(`SHOW PROCEDURES FOR TOOL issue_refund LIKE 'Order B-9 arrived broken' IN refund_memory`);
    await run(`RATE RUN '${runId}' SUCCESS SCORE 1 BECAUSE 'refund confirmed'`);
    const plan = (await env.client.sql(`SELECT plan_id FROM memory.plans LIMIT 1`)).rows[0];
    if (plan) { await run(`PROMOTE PLAN '${plan.plan_id}'`); await run(`RETIRE PLAN '${plan.plan_id}'`); }
  }, 60000);

  it('evals and versions', async () => {
    await run(`CREATE DATASET native_cases DESCRIPTION 'From native SQL'`);
    expect((await run(`ADD CASE TO DATASET native_cases INPUT 'Order A-1042 arrived broken' EXPECT (decision = 'approve')
      WITH (mocks = JSON '[{"tool": "issue_refund", "args_match": {}, "result": {"ok": true}}]', expected_trajectory = JSON '{"must_call": ["issue_refund"]}')`))[0].case_id).toBeTruthy();
    await run(`ADD CASES TO DATASET native_cases FROM RUNS WHERE agent_name = 'refund_agent' AND status = 'succeeded'`);
    await run(`CREATE SCORER native_exact KIND exact WITH (field = 'decision')`);
    await run(`CREATE SCORER native_path KIND trajectory`);
    await run(`CREATE EVAL native_eval FOR AGENT refund_agent ON DATASET native_cases SCORERS (native_exact WEIGHT 0.7, native_path WEIGHT 0.3) THRESHOLD 0.8`);
    const ev = (await env.client.sql(`SELECT agent_name AS agent, dataset, threshold::float8 AS t, scorers FROM agentsql.evals WHERE name = 'native_eval'`)).rows[0];
    expect(ev).toMatchObject({ agent: 'refund_agent', dataset: 'native_cases', t: 0.8 });
    const v = (await env.client.sql(`SELECT version FROM agentsql.agents WHERE name = 'refund_agent' AND is_current`)).rows[0].version;
    await run(`ACTIVATE AGENT refund_agent VERSION ${v}`);
  }, 60000);

  it('budgets, mocks, replays and allowlists', async () => {
    await run(`CREATE BUDGET native_daily FOR AGENT refund_agent LIMIT 25 PER DAY`);
    await run(`CREATE BUDGET native_monthly FOR TENANT LIMIT 500 PER MONTH ON EXCEED WARN`);
    expect((await env.client.sql(`SELECT scope_kind, limit_usd::float8 AS l, period, on_exceed FROM agentsql.budgets WHERE name = 'native_monthly'`)).rows[0])
      .toEqual({ scope_kind: 'tenant', l: 500, period: 'month', on_exceed: 'warn' });
    await run(`CREATE MOCK FOR TOOL fraud_check MATCHING (order_id = 'A-1') RETURNS JSON '{"risk": 0.05}'`);
    await run(`CREATE MOCK FOR TOOL issue_refund FAILS WITH 'gateway timeout' PRIORITY 10`);
    // an http tool's limit and as_text, given in WITH, go into its target (the web_search tool in docs/tools.md)
    await env.client.sql(translate(`CREATE TOOL native_search KIND http PARAMS (query text, count integer)
      TARGET HTTP GET 'http://search.example/search?q={{query}}&format=json'
      WITH (select = ('results[].title', 'results[].url'), limit = '{{count}}', as_text)`));
    expect((await env.client.sql(`SELECT target FROM agentsql.tools WHERE name = 'native_search' AND is_current`)).rows[0].target)
      .toMatchObject({ select: ['results[].title', 'results[].url'], limit: '{{count}}', as_text: true });
    await run(`ALLOW PYTHON PACKAGE pandas`);
    await run(`ALLOW HOST 'api.weather.example' WITH SECRETS (WEATHER_KEY) NOTE 'Forecasts'`);
    await run(`DISALLOW HOST 'api.weather.example'`);
    await run(`SHOW CONNECTION TOOLS FOR AGENT super_agent`);
    const [{ run_id: replay }] = (await env.client.sql(translate(`REPLAY RUN '${runId}' WITH (sandbox = 'stub')`))).rows;
    await env.executor.runUntilIdle();
    expect((await run(`SHOW REPLAY '${replay}'`))[0].diff).toBeTruthy();
  }, 120000);

  it('automations on an app', async () => {
    for (const s of [
      `CREATE ENTITY parcel (status text DEFAULT 'new', note text) DESCRIPTION 'A parcel' IN SCHEMA native_app WITH POLICY (READ USING (true), WRITE USING (true))`,
      `CREATE ACTION mark_seen ON parcel PARAMS (id uuid) DESCRIPTION 'Mark seen' UPDATE SET (note = 'seen')`,
    ]) await env.client.sql(translate(s));
    await run(`CREATE AUTOMATION see_new ON parcel INSERT MATCHING (status = 'new') AFTER 10 MINUTES DO mark_seen (id = '$row.id')
      DESCRIPTION 'Mark new parcels seen after ten minutes'`);
    const a = (await env.client.sql(`SELECT event, match, after_seconds, action, args FROM agentsql.automations WHERE name = 'see_new'`)).rows[0];
    expect(a).toMatchObject({ event: 'insert', match: { status: 'new' }, after_seconds: 600, action: 'mark_seen', args: { id: '$row.id' } });
    await run(`DISABLE AUTOMATION see_new`);
    await run(`ENABLE AUTOMATION see_new`);
  }, 60000);

  it('conversations', async () => {
    const [{ thread_id }] = await run(`START THREAD WITH AGENT support_agent TITLE 'Refund for Ada'`);
    await run(`SEND MESSAGE 'My parcel arrived broken' TO THREAD '${thread_id}'`);
    expect((await run(`SHOW MESSAGES IN THREAD '${thread_id}'`))[0]).toMatchObject({ seq: 1, role: 'user', content: 'My parcel arrived broken' });
    await run(`ANSWER RUN '${runId}' WITH 'nothing to answer'`);
    await run(`FORGET RUN '${runId}'`);
  }, 60000);
});
