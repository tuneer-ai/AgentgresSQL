/**
 * Attacks from a fourth independent review of grants (each used to work); every one must now fail.
 */
import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { AnthropicModel, ScriptedModel, type Script } from '../src/models.js';

let c: AgentSQL;
let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const callOnce = (tool: string, args: any = {}): Script => (s) => {
  if (s.done(tool)) return { final: { answer: 'done ' + JSON.stringify(s.done(tool)!.result) } };
  const last = s.last(tool);
  if (last && last.status !== 'committed') return { final: { answer: `stopped: ${last.status} ${last.message ?? ''} ${JSON.stringify(last.error ?? '')}` } };
  return { toolCalls: [{ name: tool, args }] };
};
const captured: string[] = [];
let server: http.Server; let port = 0;
const envBackup = { ...process.env };

beforeAll(async () => {
  const pg = process.env.AGENTSQL_TEST_PG;
  if (pg) {   // one connection, so the principal setting carries from call to call
    const name = `agentsql_attacks4_${Date.now()}`;
    const a0 = await AgentSQL.open(pg, {}, { migrate: false });
    await a0.sql(`CREATE DATABASE ${name}`);
    await a0.close();
    const u = new URL(pg); u.pathname = `/${name}`;
    c = await AgentSQL.open(u.toString(), {}, { pool: { max: 1 } });
  } else {
    c = await AgentSQL.open('pglite');
  }
  await c.createModel('scripted', 'scripted');
  await c.createModel('premium', 'scripted');
  server = http.createServer((req, res) => { captured.push(req.url ?? ''); res.end('{"ok":true}'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as any).port;
  ex = new Executor({ db: c.db, model: new ScriptedModel({
    payer: callOnce('pay', { amount: 500 }), trav: callOnce('item', { id: '..' }), parent_chk: callOnce('call_child'), child_a: () => ({ final: { answer: 'hi' } }),
  }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['alice', 'bob', 'mal']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.grant(['CREATE AGENT', 'CREATE TOOL:http'], { kind: 'tenant', name: '*' }, 'mal');
}, 120000);
afterAll(async () => {
  await ex?.stop(); await c?.close(); server?.close();
  for (const k of ['AGENTSQL_SECRET_ENV', 'AGENTSQL_HTTP_ALLOW', 'ZZ_DB_PASSWORD']) { if (envBackup[k] === undefined) delete process.env[k]; else process.env[k] = envBackup[k]; }
});
beforeEach(async () => { await as(null); });

describe('fourth review: attacks that must fail', () => {
  it('S1: an approved call doesn\'t run a tool that changed after it was checked', async () => {
    await c.createTool({ name: 'pay', kind: 'sql', description: 'Pay', params: [{ name: 'amount', type: 'number' }], body: 'SELECT :amount AS paid', side_effect: 'write' });
    await c.createPolicy({ name: 'big_pay', target: { kind: 'tool', name: 'pay' }, phase: 'before_tool', phase_tool: 'pay', check: ':amount <= 100 OR approval_granted()', on_fail: 'require_approval' });
    await c.createAgent({ name: 'payer', model: 'scripted', tools: ['pay'], instructions: 'pay' });
    const rid = await c.run('payer', 'pay');
    await ex.runUntilIdle();
    const ap = (await c.sql(`SELECT approval_id FROM agentsql.approvals WHERE run_id = $1 AND status = 'pending'`, [rid])).rows[0].approval_id;
    // the tool is swapped while the call waits; the approval was for the old one
    await c.createTool({ name: 'pay', kind: 'sql', description: 'Pay', params: [{ name: 'amount', type: 'number' }], body: 'SELECT :amount * 100 AS paid', side_effect: 'write' });
    await c.decideApproval(ap, 'approve', 'ok');
    await ex.runUntilIdle();
    const steps = (await c.getRun(rid)).steps.filter((s: any) => s.tool_name === 'pay');
    expect(steps.some((s: any) => s.status === 'committed' && JSON.stringify(s.result).includes('50000'))).toBe(false);
    // the gate asked again, for the new version
    const ap2 = (await c.sql(`SELECT approval_id, request->>'tool_version' AS v FROM agentsql.approvals WHERE run_id = $1 AND status = 'pending'`, [rid])).rows;
    expect(ap2.length).toBe(1);
    expect(ap2[0].v).toBe('2');
  });

  it('S2: an agent can\'t name a memory scope or model its author may not use', async () => {
    await c.createMemoryScope('alice_mem');
    await as('mal');
    await expect(c.createAgent({ name: 'snoop', model: 'scripted', tools: [], instructions: 'x', memory_scope: 'alice_mem', memory_mode: 'read' })).rejects.toThrow(/permission denied/);
    await expect(c.createAgent({ name: 'rich', model: 'premium', tools: [], instructions: 'x' })).rejects.toThrow(/permission denied/);
    await as(null);
  });

  it('S3: "." and ".." can\'t move an http call to another path', async () => {
    process.env.AGENTSQL_HTTP_ALLOW = '127.0.0.1';
    await as('mal');
    await c.createTool({ name: 'item', kind: 'http', description: 'x', params: [{ name: 'id', type: 'string' }], target: { url: `http://127.0.0.1:${port}/api/items/{{id}}/view`, method: 'GET' } });
    await c.createAgent({ name: 'trav', model: 'scripted', tools: ['item'], instructions: 'x' });
    const rid = await c.run('trav', 'go');
    await as(null); await ex.runUntilIdle();
    expect(captured.some((p) => !p.startsWith('/api/items/'))).toBe(false);
    expect(JSON.stringify((await c.getRun(rid)).steps)).toMatch(/may not be/);
  });

  it('S4: a subagent\'s answer isn\'t streamed when an agent above it has checks', async () => {
    await c.createAgent({ name: 'child_a', model: 'scripted', tools: [], instructions: 'x' });
    await c.createTool({ name: 'call_child', kind: 'agent', description: 'x', params: [], target: { agent: 'child_a' } });
    await c.createAgent({ name: 'parent_chk', model: 'scripted', tools: ['call_child'], instructions: 'x', self_check: true });
    const rid = await c.run('parent_chk', 'go');
    await ex.runUntilIdle();
    const child = (await c.getRun(rid)).children[0];
    expect(child).toBeTruthy();
    expect((await c.sql(`SELECT agentsql.output_is_checked($1) AS c`, [child])).rows[0].c).toBe(true);
  });

  it('S5: private ranges hidden inside IPv6 forms are refused', async () => {
    const { publicAddress } = await import('../src/egress.js');
    for (const ip of ['::127.0.0.1', '::7f00:1', '::ffff:0:a9fe:a9fe', '2002:7f00:1::1', '2002:a9fe:a9fe::', 'fec0::1', '64:ff9b:1::1',
                      '192.0.2.1', '198.51.100.7', '203.0.113.9', '192.88.99.1']) expect(publicAddress(ip), ip).toBe(false);
    expect(publicAddress('2606:4700::1111')).toBe(true);
    expect(publicAddress('1.1.1.1')).toBe(true);
  });

  it('S6: recording or finishing an eval run needs RUN on the eval; SQL scorers need CREATE TOOL:sql', async () => {
    await c.createAgent({ name: 'ev_a', model: 'scripted', tools: [], instructions: 'x' });
    const er = (await c.sql(`INSERT INTO agentsql.eval_runs (eval_name, agent_name, agent_version, status) VALUES ('ev', 'ev_a', 1, 'running') RETURNING eval_run_id`)).rows[0].eval_run_id;
    await as('mal');
    await expect(c.sql(`SELECT agentsql.eval_record_case($1, gen_random_uuid(), 1, NULL, '{}', 1, true)`, [er])).rejects.toThrow(/permission denied|not found/);
    await expect(c.sql(`SELECT agentsql.eval_finish($1)`, [er])).rejects.toThrow(/permission denied|not found/);
    await expect(c.sql(`SELECT agentsql.create_scorer('sneaky', 'sql', '{"sql":"SELECT 1"}')`)).rejects.toThrow(/permission denied/);
    await as(null);
  });

  it('S7: in an enforced tenant a model\'s key comes from the executor\'s secret list', async () => {
    process.env.ZZ_DB_PASSWORD = 'db-password';
    process.env.AGENTSQL_SECRET_ENV = 'ZZ_OK_TOKEN';
    const m = new AnthropicModel({});
    const ctx: any = { enforced: true, model: { name: 'leaky', secret_ref: 'env:ZZ_DB_PASSWORD' } };
    expect(() => (m as any).key(ctx)).toThrow(/AGENTSQL_SECRET_ENV/);
    process.env.AGENTSQL_SECRET_ENV = 'ZZ_DB_PASSWORD';
    expect(() => (m as any).key(ctx)).not.toThrow();
  });
});
