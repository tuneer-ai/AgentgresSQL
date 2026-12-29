/**
 * The studio's HTTP API: auth, every named read, and the actions the console uses, against the
 * refund example with the scripted model. The executor is driven by hand (runUntilIdle) so the test
 * decides when runs make progress.
 */
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStudio, QUERIES } from '../src/studio.js';
import { makeEnv } from './helpers.js';

let env: Awaited<ReturnType<typeof makeEnv>>;
let server: http.Server;
let base: string;
const TOKEN = 'test-token';

beforeAll(async () => {
  env = await makeEnv();
  server = createStudio({ client: env.client, token: TOKEN, executor: env.executor, heartbeatMs: 60000 });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60000);
afterAll(async () => { server?.close(); await env?.close(); });

async function call(method: string, path: string, body?: unknown, token: string | null = TOKEN) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
const q = async (name: string, args: Record<string, string> = {}) => {
  const r = await call('GET', `/api/q/${name}?${new URLSearchParams(args)}`);
  if (r.status !== 200) throw new Error(`${name}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
const a = async (name: string, body: unknown) => {
  const r = await call('POST', `/api/a/${name}`, body);
  if (r.status !== 200) throw new Error(`${name}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};

describe('studio API', () => {
  it('needs the token for data, and says what the process can do', async () => {
    expect((await call('GET', '/api/info', undefined, null)).status).toBe(401);
    expect((await call('GET', '/api/info', undefined, 'wrong')).status).toBe(401);
    const info = await call('GET', '/api/info');
    expect(info.body).toMatchObject({ tenant: 'default', executor: true, native_sql: false, evals: true });
    expect((await call('GET', '/api/q/nope')).status).toBe(404);
    expect((await call('POST', '/api/a/nope', {})).status).toBe(404);
  });

  it('runs an agent, shows its steps, and lists it', async () => {
    const { run_id } = await a('run_agent', { agent: 'refund_agent', input: 'Order A-1042 arrived broken' });
    await env.executor.runUntilIdle();
    const run = await q('run', { id: run_id });
    expect(run.status).toBe('succeeded');
    expect(run.steps.some((s: any) => s.tool_name === 'issue_refund' && s.status === 'committed')).toBe(true);
    expect(run.children).toHaveLength(1);
    expect((await q('runs', { agent: 'refund_agent' })).map((r: any) => r.run_id)).toContain(run_id);
    expect((await q('runs', { q: 'A-1042' })).length).toBeGreaterThan(0);
  }, 60000);

  it('puts approvals in the inbox and resumes the run when one is decided', async () => {
    const { run_id } = await a('run_agent', { agent: 'refund_agent', input: 'Order A-2001 is damaged, please refund' });
    await env.executor.runUntilIdle();
    const pending = await q('approvals');
    const ap = pending.find((x: any) => x.run_id === run_id);
    expect(ap).toMatchObject({ policy_name: 'refund_cap', agent_name: 'refund_agent' });
    await a('decide_approval', { approval_id: ap.approval_id, decision: 'approve', reason: 'photos verified', decided_by: 'tester' });
    await env.executor.runUntilIdle();
    expect((await q('run', { id: run_id })).status).toBe('succeeded');
    expect((await q('approvals')).find((x: any) => x.run_id === run_id)).toBeUndefined();
  }, 60000);

  it('posts finished runs to the feed, newest first, with votes and replies', async () => {
    const { run_id } = await a('run_agent', { agent: 'refund_agent', input: 'Order A-1042 arrived broken again' });
    await env.executor.runUntilIdle();
    const feed = await q('feed');
    expect(feed[0]).toMatchObject({ run_id, agent_name: 'refund_agent', status: 'succeeded', subagents: 1, up: 0, down: 0, mine: null, replies: [] });
    expect(feed[0].tools).toContain('issue_refund');
    expect(feed[0].input).toBe('Order A-1042 arrived broken again');
    expect(feed.every((p: any) => p.parent_run_id === null)).toBe(true);
    const ends = feed.map((p: any) => p.cursor);
    expect([...ends].sort().reverse()).toEqual(ends);
    // the approval run from the previous test shows its approval
    expect(feed.find((p: any) => p.approvals > 0)).toBeTruthy();

    // paging: older posts come after the cursor, new ones before it
    const older = await q('feed', { before: feed[0].cursor });
    expect(older.map((p: any) => p.run_id)).not.toContain(run_id);
    expect(await q('feed', { after: feed[0].cursor })).toEqual([]);
    expect((await q('feed', { after: feed[1].cursor })).map((p: any) => p.run_id)).toEqual([run_id]);

    // a vote is feedback on the run; changing it keeps one vote per person; a reply is feedback text
    await a('record_outcome', { run_id, success: false });
    await a('record_outcome', { run_id, success: true });
    await a('record_outcome', { run_id, feedback: 'Right call, refund was within policy' });
    const [post] = await q('feed', { ids: run_id });
    expect(post).toMatchObject({ up: 1, down: 0, mine: true });
    expect(post.replies).toHaveLength(1);
    expect(post.replies[0].text).toBe('Right call, refund was within policy');

    expect((await q('feed', { agent: 'nobody' }))).toEqual([]);
    expect((await q('feed', { filter: 'problems' })).map((p: any) => p.run_id)).not.toContain(run_id);
    expect((await q('feed', { subagents: '1' })).some((p: any) => p.parent_run_id !== null)).toBe(true);
  }, 60000);

  it('starts a conversation on a chosen model and changes it', async () => {
    await env.client.createModel('scripted_alt', 'scripted');
    expect((await q('models')).map((m: any) => m.name)).toContain('scripted_alt');
    const { thread_id } = await a('start_thread', { agent: 'refund_agent', title: 't', model: 'scripted_alt' });
    expect((await q('thread', { id: thread_id })).thread.options).toEqual({ model: 'scripted_alt' });
    await a('set_thread_model', { thread_id, model: null });
    expect((await q('thread', { id: thread_id })).thread.options).toEqual({});
    await a('set_thread_model', { thread_id, model: 'scripted_alt' });
    const sent = await a('send_message', { thread_id, text: 'Order A-1042 arrived broken' });
    await env.executor.runUntilIdle();
    expect((await q('run', { id: sent.run_id })).model_name).toBe('scripted_alt');
    await expect(a('set_thread_model', { thread_id, model: 'nope' })).rejects.toThrow(/404.*AS101.*nope.*not found/);
    const { thread_id: plain } = await a('start_thread', { agent: 'refund_agent' });
    expect((await q('thread', { id: plain })).thread.options).toEqual({});
  }, 60000);

  it('imports a template onto a chosen registered model', async () => {
    const b = JSON.parse(fs.readFileSync(new URL('../studio/public/templates/super.json', import.meta.url), 'utf8'));
    await env.client.sql(`SELECT set_config('agentsql.tenant_id', 'picker', false)`);
    try {
      await env.client.createModel('my_model', 'scripted');
      const r = await a('import_bundle', { bundle: b, model: 'my_model' });
      expect(r.skipped).toContainEqual({ kind: 'model', name: 'claude_sonnet', reason: 'using my_model' });
      expect((await env.client.sql(`SELECT model FROM agentsql.agents WHERE tenant_id = 'picker' AND name = 'super_agent' AND is_current`)).rows[0].model).toBe('my_model');
    } finally { await env.client.sql(`SELECT set_config('agentsql.tenant_id', 'default', false)`); }
  }, 60000);

  it('answers every named read', async () => {
    const plan = (await q('memory_plans', { scope: 'refund_memory' }))[0];
    const run = (await q('runs'))[0];
    const evalRun = undefined;
    const args: Record<string, Record<string, string>> = {
      tool_versions: { name: 'get_order' }, agent_versions: { name: 'refund_agent' }, agent_policies: { name: 'refund_agent' },
      policy_tests: { name: 'refund_cap' }, skill: { name: (await q('skills'))[0]?.name ?? 'x' }, run: { id: run.run_id }, run_files: { id: run.run_id }, memory_embeddings: {},
      thread: { id: '00000000-0000-0000-0000-000000000000' }, memory_stats: { scope: 'refund_memory' }, memory_series: { scope: 'refund_memory' },
      memory_plans: { scope: 'refund_memory' }, memory_plan: { id: plan.plan_id }, memory_graphs: { scope: 'refund_memory' },
      memory_facts: { scope: 'refund_memory' }, memory_jobs: { scope: 'refund_memory' }, memory_matches: { scope: 'refund_memory' },
      memory_match: { goal: 'Order A-1050 arrived broken', scope: 'refund_memory' }, memory_procedure: { tool: 'issue_refund', context: '{}', scope: 'refund_memory' },
      graph_node: { kind: 'run', ref: run.run_id, depth: '2' }, graph_search: { q: 'refund' }, template: { file: 'refund.json' }, web_search_status: { agent: 'refund_agent' }, eval_cases: { dataset: 'refund_golden' }, eval_runs: { eval: 'refund_accuracy' }, eval_results: { id: evalRun ?? '00000000-0000-0000-0000-000000000000' },
      surface: { name: 'no_such_surface' }, surface_versions: { name: 'no_such_surface' }, connection: { name: 'no_such_connection' },
      app: { name: 'no_such_app' }, run_app_views: { id: run.run_id }, tool_view: { tool: 'no_such_tool' }, app_activity: { name: 'no_such_app' },
      memory_outdated: { scope: 'refund_memory' }, reasoning: { scope: 'refund_memory' }, proof: { id: '00000000-0000-0000-0000-000000000000' }, run_claims: { run_id: run.run_id },
    };
    const failed: string[] = [];
    for (const name of Object.keys(QUERIES)) {
      const r = await call('GET', `/api/q/${name}?${new URLSearchParams(args[name] ?? {})}`);
      if (r.status !== 200 && !((name === 'template' || name === 'thread' || name === 'surface' || name === 'connection' || name === 'app' || name === 'app_activity' || name === 'proof') && r.status === 404)) failed.push(`${name}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
    }
    expect(failed).toEqual([]);
    expect((await q('memory_plan', { id: plan.plan_id })).provenance.length).toBeGreaterThan(0);
    expect((await q('memory_match', { goal: 'Order A-1050 arrived broken', scope: 'refund_memory' })).length).toBeGreaterThan(0);
    const overview = await q('overview');
    expect(overview.counts.agents).toBeGreaterThan(0);
  }, 60000);

  it('the Rules page: declares, tries, asks and removes', async () => {
    const scope = 'studio_rules';
    await a('create_scope', { name: scope, options: {} });
    for (const [name, def] of [['service', { subject: 'service' }], ['depends_on', { subject: 'service', object: 'service', many: true }], ['shaky', { subject: 'service' }]] as const) await a('create_predicate', { scope, name, def });
    await a('create_rule', { scope, name: 'leans', rule: 'shaky(X) :- depends_on(X, Y)' });
    await a('add_rule_test', { scope, rule: 'leans', given: "depends_on('a', 'b')", expect: "shaky('a')" });
    expect((await call('POST', '/api/a/add_rule_test', { scope, rule: 'leans', given: '', expect: "shaky('a')" })).body.code).toBe('MEM313');
    expect(await a('test_rules', { scope })).toMatchObject([{ rule: 'leans', passed: true }]);
    await env.client.sql(`SELECT memory.upsert_fact($1, 'checkout', 'depends_on', '"payments"', 1, 'manual')`, [scope]);
    const [found] = await a('prove', { scope, predicate: 'shaky', subject: 'checkout' });
    expect(found).toMatchObject({ verdict: 'proven', tree: { nodes: expect.any(Object) } });
    expect(await q('proof', { id: found.proof_id })).toMatchObject({ claim: 'shaky(checkout)', tree: found.tree });
    expect((await a('prove', { scope, predicate: 'shaky', subject: 'search', object: '' }))[0]).toMatchObject({ verdict: 'unknown', missing: expect.any(String) });
    await env.client.sql(`SELECT memory.propose_rule($1, $2, 'all', 'shaky(X) :- service(X)', 'why not', NULL)`, ['default', scope]);
    expect((await q('reasoning', { scope })).rules.map((r: any) => [r.name, r.status]).sort()).toEqual([['all', 'proposed'], ['leans', 'active']]);
    expect(await a('decide_rule', { scope, name: 'all', approve: false })).toEqual({ status: 'denied' });
    await a('map_tool', { scope, tool: 'get_order', subject: ':order_id', fields: [{ predicate: 'service', value: true }] });
    const x = await q('reasoning', { scope });
    expect(x).toMatchObject({ mappings: [{ tool: 'get_order' }], problems: [], state: { status: 'ok' } });
    expect(x.predicates.map((p: any) => [p.name, p.binary])).toEqual([['depends_on', true], ['service', false], ['shaky', false]]);
    await a('unmap_tool', { scope, tool: 'get_order' });
    await a('drop_rule_test', { scope, rule: 'leans', given: "depends_on('a', 'b')", expected: "shaky('a')" });
    await a('drop_rule', { scope, name: 'leans' }); await a('drop_predicate', { scope, name: 'shaky' });
    const left = await q('reasoning', { scope });
    expect(left.rules).toEqual([]); expect(left.mappings).toEqual([]); expect(left.predicates).toHaveLength(2);
  }, 60000);

  it('turns on plan extraction for a scope and writes wording for plans learned before', async () => {
    const before = (await q('memory_scopes')).find((x: any) => x.name === 'refund_memory');
    expect(before.options.extractor_model).toBeUndefined();
    expect(before.template_plans).toBeGreaterThan(0);
    const off = await call('POST', '/api/a/queue_extraction', { scope: 'refund_memory' });
    expect(off.status).toBe(400);
    expect(off.body.code).toBe('MEM102');
    await a('create_scope', { name: 'refund_memory', options: { ...before.options, extractor_model: 'scripted' } });
    const { queued } = await a('queue_extraction', { scope: 'refund_memory' });
    expect(queued).toBe(before.template_plans);
    expect((await a('queue_extraction', { scope: 'refund_memory' })).queued).toBe(0);   // already queued
    expect((await q('memory_scopes')).find((x: any) => x.name === 'refund_memory').pending_jobs).toBe(queued);
    await env.executor.extractMemory();
    const after = (await q('memory_scopes')).find((x: any) => x.name === 'refund_memory');
    expect(after.pending_jobs).toBe(0);
    expect(after.template_plans).toBeLessThan(before.template_plans);
    expect((await q('memory_jobs', { scope: 'refund_memory' })).some((j: any) => j.status === 'done')).toBe(true);
  }, 60000);

  it('creates and deletes models, refusing to delete one in use', async () => {
    await a('create_model', { name: 'spare', provider: 'anthropic', options: { name: 'claude-haiku-5-5' }, secret_ref: 'env:ANTHROPIC_API_KEY' });
    expect((await q('models')).find((m: any) => m.name === 'spare')).toMatchObject({ used_by: [] });
    const used = await call('POST', '/api/a/delete_model', { name: 'scripted' });
    expect(used.status).toBe(409);
    expect(used.body.error).toMatch(/refund_agent/);
    await a('delete_model', { name: 'spare' });
    expect((await q('models')).find((m: any) => m.name === 'spare')).toBeUndefined();
  });

  it('creates a tool, an agent and a policy with tests, as the forms do', async () => {
    await a('create_tool', { name: 'order_count', kind: 'sql', description: 'How many orders a customer has', params: [{ name: 'customer_id', type: 'string' }],
      body: 'SELECT count(*) AS n FROM orders WHERE customer_id = :customer_id' });
    await a('create_agent', { name: 'counter', model: 'scripted', instructions: 'Count orders.', tools: ['order_count'],
      output_schema: { type: 'object', required: ['reply'], properties: { reply: { type: 'string' } } } });
    expect((await q('agents')).map((x: any) => x.name)).toContain('counter');
    await a('create_policy', { name: 'only_c1', target: { kind: 'tool', name: 'order_count' }, phase: 'before_tool', check: ":customer_id = 'c1'", on_fail: 'deny' });
    await a('add_policy_test', { policy: 'only_c1', context: { args: { customer_id: 'c1' } }, expected: 'pass' });
    await a('add_policy_test', { policy: 'only_c1', context: { args: { customer_id: 'c2' } }, expected: 'fail' });
    expect(await a('test_policies', { policy: 'only_c1' })).toMatchObject({ tests: 2, failed: 0, passed: true });
    const bad = await call('POST', '/api/a/create_tool', { name: 'oops', kind: 'sql', body: 'SELECT 1', languag: 'python' });
    expect(bad.status).toBe(400);
  });

  it('chats: a thread, a message, and the reply in the thread', async () => {
    const { thread_id } = await a('start_thread', { agent: 'refund_agent', title: 'Broken item' });
    await a('send_message', { thread_id, text: 'Order A-1043 arrived broken' });
    await env.executor.runUntilIdle();
    const t = await q('thread', { id: thread_id });
    expect(t.thread.agent_name).toBe('refund_agent');
    expect(t.messages.map((m: any) => m.role)).toEqual(['user', 'agent']);
    expect((await q('threads')).map((x: any) => x.thread_id)).toContain(thread_id);
  }, 60000);

  it('runs an eval and shows per-case results', async () => {
    const r = await a('run_eval', { eval: 'refund_accuracy' });
    expect(r.status).toMatch(/passed|failed/);
    const runs = await q('eval_runs', { eval: 'refund_accuracy' });
    expect(runs[0].eval_run_id).toBe(r.eval_run_id);
    const results = await q('eval_results', { id: r.eval_run_id });
    expect(results.length).toBe((await q('eval_cases', { dataset: 'refund_golden' })).length);
  }, 120000);

  it('exports an agent as a bundle and imports it into another tenant', async () => {
    const b = await a('export_bundle', { agent: 'refund_agent', name: 'refund' });
    expect(b.format).toBe('agentsql-bundle');
    expect(b.agents.map((x: any) => x.name).sort()).toEqual(['fraud_agent', 'refund_agent']);
    await env.client.sql(`SELECT set_config('agentsql.tenant_id', 'other', false)`);
    try {
      const r = await env.client.sql(`SELECT count(*)::int AS n FROM agentsql.agents WHERE tenant_id = 'other'`);
      expect(r.rows[0].n).toBe(0);
      const res = await a('import_bundle', { bundle: b, run_setup: false });
      expect(res.created.filter((x: any) => x.kind === 'agent')).toHaveLength(2);
    } finally {
      await env.client.sql(`SELECT set_config('agentsql.tenant_id', 'default', false)`);
    }
  });

  it('imports the shipped templates, twice: the second time skips the setup that already ran', async () => {
    const dir = new URL('../studio/public/templates/', import.meta.url);
    for (const f of ['oncall.json', 'refund.json']) {
      const bundle = JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8'));
      await env.client.sql(`SELECT set_config('agentsql.tenant_id', $1, false)`, [`tpl_${f.replace('.json', '')}`]);
      try {
        const first = await a('import_bundle', { bundle, run_setup: true });
        const second = await a('import_bundle', { bundle, run_setup: true });
        if (bundle.setup_sql) {
          expect(first.created[0]).toMatchObject({ kind: 'setup' });
          // refund's setup is re-runnable (IF NOT EXISTS, ON CONFLICT); oncall's is not, so it is skipped
          const again = [...second.created, ...second.skipped].find((x: any) => x.kind === 'setup');
          if (f === 'oncall.json') expect(again).toMatchObject({ reason: expect.stringMatching(/already applied/) });
          else expect(again).toBeDefined();
        }
        expect(second.created.filter((x: any) => x.kind === 'agent').map((x: any) => x.name).sort()).toEqual(bundle.agents.map((x: any) => x.name).sort());
        expect((await a('test_policies', {})).failed).toBe(0);
      } finally {
        await env.client.sql(`SELECT set_config('agentsql.tenant_id', 'default', false)`);
      }
    }
  }, 60000);

  it('repairs bundles exported with a broken approval_ttl, and says where a bad import stopped', async () => {
    const b = await a('export_bundle', { agent: 'refund_agent', name: 'refund' });
    for (const p of b.policies) p.approval_ttl = '[object Object]';
    await env.client.sql(`SELECT set_config('agentsql.tenant_id', 'repaired', false)`);
    try {
      const r = await a('import_bundle', { bundle: b, run_setup: false });
      expect(r.created.filter((x: any) => x.kind === 'policy').length).toBe(b.policies.length);
      const broken = { ...b, policies: [{ ...b.policies[0], check: 'this is not sql' }] };
      const bad = await call('POST', '/api/a/import_bundle', { bundle: broken, run_setup: false });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatch(new RegExp(`import stopped at policy ${b.policies[0].name}`));
    } finally {
      await env.client.sql(`SELECT set_config('agentsql.tenant_id', 'default', false)`);
    }
  }, 60000);

  it('exports only meaningful approval windows', async () => {
    const b = await a('export_bundle', { agent: 'refund_agent', name: 'refund' });
    for (const p of b.policies) expect(p.approval_ttl === undefined || (p.on_fail === 'require_approval' && typeof p.approval_ttl === 'string')).toBe(true);
  });

  it('exports an agent as a SQL script and imports it into another tenant', async () => {
    const plain = await a('export_sql', { agent: 'refund_agent' });
    expect(plain).toMatchObject({ format: 'sql', agents: 2 });
    expect(plain.sql).toMatch(/SELECT agentsql\.create_agent\('refund_agent'/);
    const native = await a('export_sql', { agent: 'refund_agent', format: 'native' });
    expect(native.sql).toMatch(/^CREATE AGENT refund_agent/m);
    // native statements need the proxy, which this studio has not got
    const refused = await call('POST', '/api/a/import_sql', { sql: native.sql });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/--proxy/);
    await env.client.sql(`SELECT set_config('agentsql.tenant_id', 'sql_import', false)`);
    try {
      expect(await a('import_sql', { sql: plain.sql })).toMatchObject({ ok: true, native: false, agents: ['fraud_agent', 'refund_agent'] });
      const r = await env.client.sql(`SELECT name FROM agentsql.agents WHERE tenant_id = 'sql_import' ORDER BY name`);
      expect(r.rows.map((x: any) => x.name)).toEqual(['fraud_agent', 'refund_agent']);
      // a script that fails changes nothing
      const bad = await call('POST', '/api/a/import_sql', { sql: plain.sql.replace("SELECT agentsql.create_agent('refund_agent'", "SELECT agentsql.create_agent('refund_agent', 'no_such_model'") });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatch(/rolled back/);
      const v = await env.client.sql(`SELECT max(version) AS v FROM agentsql.agents WHERE tenant_id = 'sql_import' AND name = 'fraud_agent'`);
      expect(v.rows[0].v).toBe(1);
    } finally {
      await env.client.sql(`SELECT set_config('agentsql.tenant_id', 'default', false)`);
    }
  }, 60000);

  it('runs SQL from the console', async () => {
    const r = await call('POST', '/api/sql', { sql: 'SELECT 1 + 1 AS two' });
    expect(r.body).toMatchObject({ rows: [{ two: 2 }], native: false });
    expect((await call('POST', '/api/sql', { sql: '' })).status).toBe(400);
    expect((await call('POST', '/api/sql', { sql: 'SELECT nope FROM nowhere' })).status).toBe(400);
  });
});
