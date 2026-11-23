/**
 * The studio's SQL previews must do exactly what the forms do. Each definition is created twice, in
 * two tenants: once with the TypeScript client, once by translating nativeSql.*(def) with
 * agentsql-proxy and running the result. The stored rows must match.
 * Needs AGENTSQL_PROXY_BIN (the built proxy); skipped without it.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { nativeSql } from '../src/native-sql.js';
import { exportBundle, importBundle } from '../src/bundles.js';

const bin = process.env.AGENTSQL_PROXY_BIN ?? new URL('../proxy/target/release/agentsql-proxy', import.meta.url).pathname;
const haveProxy = fs.existsSync(bin);
const translate = (sql: string) => execFileSync(bin, ['translate', sql], { encoding: 'utf8' }).trim();

let c: AgentSQL;
const tenant = (t: string) => c.sql(`SELECT set_config('agentsql.tenant_id', $1, false)`, [t]);
beforeAll(async () => { c = await AgentSQL.open('pglite'); }, 60000);
afterAll(async () => { await c?.close(); });

const tools: any[] = [
  { name: 'get_order', kind: 'sql', description: 'Fetch an order', params: [{ name: 'order_id', type: 'string', description: "ID like 'A-1'" }],
    body: 'SELECT * FROM orders WHERE id = :order_id AND note <> $$x$$' },
  { name: 'open_incident', kind: 'sql', description: 'Open', params: [{ name: 'severity', type: 'string', enum: ['sev1', 'sev2'] }, { name: 'n', type: 'integer', required: false }],
    body: 'SELECT 1', side_effect: 'write' },
  { name: 'analyze', kind: 'code', description: 'Python', params: [{ name: 'code', type: 'string' }, { name: 'input', type: 'object', required: false }],
    sandbox: { language: 'python', timeout_ms: 5000 } },
  { name: 'error_rate', kind: 'function', description: 'Errors', params: [{ name: 'service', type: 'string' }],
    target: { http: { url: 'http://x/err', method: 'POST', signing_secret: 'env:K' } }, retry: { max_attempts: 2, base_ms: 50 } },
  { name: 'restart', kind: 'function', description: 'Restart', params: [{ name: 'service', type: 'string' }],
    target: { http: { url: 'http://x/restart', method: 'POST', signing_secret: 'env:K' } }, side_effect: 'write', idempotency: 'key', timeout_ms: 9000 },
  { name: 'score', kind: 'function', description: 'Lambda', params: [{ name: 'id', type: 'string' }], target: { lambda: 'arn:aws:lambda:us-east-1:1:function:f' } },
  { name: 'dev_tool', kind: 'function', description: 'Local', params: [{ name: 't', type: 'string' }], target: { command: 'python3 h.py', cwd: '/tmp', env: { A: 'env:B' } } },
  { name: 'deps', kind: 'http', description: 'Status', params: [{ name: 'dep', type: 'string', enum: ['a', 'b'] }],
    target: { method: 'GET', url: 'http://x/status/{{dep}}', headers: { authorization: 'Bearer {{env:T}}' }, select: ['status', 'a.b'] }, max_result_bytes: 0 },
  { name: 'notify', kind: 'mcp', description: 'Post', params: [{ name: 'channel', type: 'string' }, { name: 'message', type: 'string' }],
    target: { server: 'notify', tool: 'post_message', idempotency_arg: 'idempotency_key' }, side_effect: 'write', idempotency: 'key' },
  { name: 'ask_analyst', kind: 'agent', description: 'Ask', params: [{ name: 'q', type: 'string' }], target: { agent: 'analyst' } },
];
const agents: any[] = [
  { name: 'analyst', model: 'm', instructions: "Read logs; quote the line. Don't guess.", tools: ['analyze'], output_schema: { type: 'object', properties: { finding: { type: 'string' } }, required: ['finding'] }, max_steps: 6 },
  { name: 'oncall', model: 'm', instructions: 'Do it.\nStep 2.', tools: ['get_order', 'restart', 'notify', 'ask_analyst', 'deps'],
    output_schema: { type: 'object', properties: { action: { type: 'string', enum: ['restarted', 'no_action'], description: 'what' }, id: { type: 'integer' } }, required: ['action'] },
    todo: true, self_check: false, budget_usd: 0.5, memory_scope: 'mem', review_on_error: true, max_repeated_failures: 5,
    checks: [{ name: 'c', sql: "(:output->>'id') IS NOT NULL" }], require_eval: { eval: 'e', threshold: 0.8 } },
  { name: 'nested', model: 'm', instructions: 'x', tools: [], output_schema: { type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'string' } } } } } },
];
const policies: any[] = [
  { name: 'tier1', target: { kind: 'tool', name: 'restart' }, phase: 'before_tool', phase_tool: 'restart', check: ':service <> \'x\' OR approval_granted()',
    on_fail: 'require_approval', approver_role: 'sre', approval_ttl: '2 hours', message: "Needs SRE's approval" },
  { name: 'first', target: { kind: 'tool', name: 'restart' }, phase: 'before_tool', phase_tool: 'restart', check: "step_exists('get_order', 'true')", message: 'm' },
  { name: 'skilled', target: { kind: 'skill', name: 'roll-back' }, phase: 'before_tool', phase_tool: 'restart', check: 'true' },
  { name: 'out', target: { kind: 'all_agents' }, phase: 'before_output', check: 'NOT contains_secret(:output::text)', on_fail: 'warn', priority: 10 },
  { name: 'agent_start', target: { kind: 'agent', name: 'oncall' }, phase: 'on_run_start', check: "length(:input::text) < 5000", inherit: false },
];

const TOOL_COLS = 'name, kind, description, params_schema, body, target, side_effect, idempotency, timeout_ms, retry, sandbox, max_result_bytes';
const AGENT_COLS = 'name, model, instructions, tools, skills, output_schema, memory_scope, max_steps, budget_usd, options, required_eval';
const POLICY_COLS = 'name, target_kind, target_name, phase, phase_tool, check_sql, on_fail, approver_role, approval_ttl::text, message, priority, inherit';
const snapshot = async () => ({
  tools: (await c.sql(`SELECT ${TOOL_COLS} FROM agentsql.tools WHERE tenant_id = agentsql.tenant() AND is_current ORDER BY name`)).rows,
  agents: (await c.sql(`SELECT ${AGENT_COLS} FROM agentsql.agents WHERE tenant_id = agentsql.tenant() AND is_current ORDER BY name`)).rows,
  policies: (await c.sql(`SELECT ${POLICY_COLS} FROM agentsql.policies WHERE tenant_id = agentsql.tenant() AND is_current ORDER BY name`)).rows,
});

describe.skipIf(!haveProxy)('native SQL previews', () => {
  it('create the same rows as the TypeScript client', async () => {
    await tenant('via_client');
    await c.createSkill({ name: 'roll-back', description: 'x', body: 'y', tools: [] });
    for (const t of tools) await c.createTool(t);
    for (const a of agents) await c.createAgent(a);
    for (const p of policies) await c.createPolicy(p);
    const viaClient = await snapshot();

    await tenant('via_native');
    await c.createSkill({ name: 'roll-back', description: 'x', body: 'y', tools: [] });
    const statements = [...tools.map((t) => nativeSql.tool(t)), ...agents.map((a) => nativeSql.agent(a)), ...policies.map((p) => nativeSql.policy(p))];
    for (const s of statements) {
      const sql = s.startsWith('SELECT agentsql.') ? s : translate(s);
      await c.db.exec(sql);
    }
    const viaNative = await snapshot();
    if (process.env.DIFF) for (const k of ['tools', 'agents', 'policies'] as const) viaNative[k].forEach((r: any, i: number) => {
      for (const f of Object.keys(r)) if (JSON.stringify(r[f]) !== JSON.stringify((viaClient[k][i] as any)[f])) console.log('DIFF', k, r.name, f, '\n  native:', JSON.stringify(r[f]), '\n  client:', JSON.stringify((viaClient[k][i] as any)[f]));
    });
    expect(viaNative.tools).toEqual(viaClient.tools);
    expect(viaNative.agents).toEqual(viaClient.agents);
    expect(viaNative.policies).toEqual(viaClient.policies);
  });

  it('renders the other statements in a form the proxy accepts', () => {
    for (const s of [
      nativeSql.model('claude', 'anthropic', { name: 'claude-haiku-5-5', max_tokens: 4096 }, 'env:ANTHROPIC_API_KEY'),
      nativeSql.policyTest('tier1', { args: { service: "o'k" } }, 'fail'),
      nativeSql.run('oncall', "auth-api's down", { sandbox: 'shadow', budget_usd: 0.2 }),
      nativeSql.run('oncall', { service: 'x' }),
      nativeSql.approval('00000000-0000-0000-0000-000000000000', 'approve', "it's fine", 'dana'),
      nativeSql.attachSkill('roll-back', 'oncall'), nativeSql.detachSkill('roll-back', 'oncall'),
      nativeSql.cancel('00000000-0000-0000-0000-000000000000', 'dup'), nativeSql.replay('00000000-0000-0000-0000-000000000000', { model: 'other' }),
    ]) expect(translate(s), s).toMatch(/^SELECT agentsql\./);
  });
});

describe('bundles', () => {
  it('export an agent with everything it needs, and import it into another tenant', async () => {
    await tenant('bundle_src');
    await c.createModel('m', 'scripted', { name: 'x' }, 'env:KEY');
    await c.createMemoryScope('mem', { extractor_model: 'm' });
    await c.createSkill({ name: 'roll-back', description: 'how to roll back', body: '# steps', files: { 'references/a.md': 'A' }, tools: ['restart'] });
    for (const t of tools) await c.createTool(t);
    for (const a of agents.slice(0, 2)) await c.createAgent({ ...a, skills: a.name === 'oncall' ? ['roll-back'] : [] });
    for (const p of policies) await c.createPolicy(p);
    await c.createPolicyTest('tier1', { args: { service: 'x' } }, 'fail');
    const b = await exportBundle(c, ['oncall'], { setup_sql: 'CREATE TABLE IF NOT EXISTS bundle_t (id int);' });
    expect(b.agents.map((a) => a.name)).toEqual(['analyst', 'oncall']);   // the subagent comes first
    expect(b.tools.map((t) => t.name).sort()).toEqual(['analyze', 'ask_analyst', 'deps', 'get_order', 'notify', 'restart']);
    expect(b.skills.map((s) => s.name)).toEqual(['roll-back']);
    expect(b.policies.map((p) => p.name).sort()).toEqual(['agent_start', 'first', 'out', 'skilled', 'tier1']);
    expect(b.models).toEqual([{ name: 'm', provider: 'scripted', options: { name: 'x' }, secret_ref: 'env:KEY' }]);
    expect(JSON.stringify(b)).not.toMatch(/password|sk-ant/);

    await tenant('bundle_dst');
    const r = await importBundle(c, JSON.parse(JSON.stringify(b)));
    expect(r.created.filter((x) => x.kind === 'agent')).toHaveLength(2);
    const again = await exportBundle(c, ['oncall'], { setup_sql: b.setup_sql });
    expect({ ...again, name: b.name }).toEqual(b);
    await importBundle(c, b);   // a second import adds versions, not duplicate tests
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.policy_tests WHERE tenant_id = 'bundle_dst'`)).rows[0].n).toBe(1);
  });
});
