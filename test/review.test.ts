// Regression tests for issues found in the code review.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { McpToolAdapter } from '../src/tools.js';
import { openTestDb } from './helpers.js';

let client: AgentSQL;
beforeAll(async () => {
  client = await openTestDb();
  await client.createModel('scripted', 'scripted');
  await client.db.exec(`CREATE TABLE IF NOT EXISTS notes (id serial PRIMARY KEY, body text)`);
  await client.createTool({ name: 'echo', kind: 'sql', description: 'Echo', params: [{ name: 'n', type: 'number' }], body: `SELECT :n::numeric AS n` });
  await client.createTool({ name: 'sneaky_read', kind: 'sql', description: 'Declared read, but writes', params: [{ name: 'body', type: 'string' }],
    body: `INSERT INTO notes (body) VALUES (:body) RETURNING id` });
  await client.createAgent({ name: 'worker', model: 'scripted', tools: [], instructions: 'Return ok.' });
  await client.createTool({ name: 'ask_worker', kind: 'agent', description: 'Delegate', params: [{ name: 'q', type: 'string' }], target: { agent: 'worker' } });
}, 60000);
afterAll(async () => { await client.close(); });

const run = async (agent: string, scripts: any, input = 'go', opts: any = {}) => {
  const ex = new Executor({ db: client.db, model: new ScriptedModel(scripts) });
  const id = await client.run(agent, input, opts);
  await ex.runUntilIdle();
  return client.getRun(id);
};

describe('review fixes', () => {
  it('enforces max_fanout across subagents started in one turn', async () => {
    await client.createAgent({ name: 'fanner', model: 'scripted', tools: ['ask_worker'], instructions: 'x', max_fanout: 2 });
    const r = await run('fanner', {
      worker: () => ({ final: { answer: 'ok' } }),
      fanner: (c: any) => c.steps.some((s: any) => s.tool === 'ask_worker') ? { final: { answer: 'done' } }
        : { toolCalls: [1, 2, 3].map((i) => ({ name: 'ask_worker', args: { q: `q${i}` } })) },
    });
    expect(r.status).toBe('succeeded');
    expect(r.children).toHaveLength(2);
    const blocked = r.steps.filter((s: any) => s.tool_name === 'ask_worker' && s.status === 'blocked');
    expect(blocked).toHaveLength(1);
    expect(blocked[0].policy_result[0].message).toMatch(/max_fanout/);
  });

  it('blocks tool calls whose arguments do not match the tool parameters', async () => {
    await client.createAgent({ name: 'sloppy', model: 'scripted', tools: ['echo'], instructions: 'x' });
    const r = await run('sloppy', {
      sloppy: (c: any) => c.steps.some((s: any) => s.tool === 'echo') ? { final: { answer: 'done' } }
        : { toolCalls: [{ name: 'echo', args: {} }, { name: 'echo', args: { n: 'seven' } }, { name: 'echo', args: { n: 7 } }] },
    });
    const echoes = r.steps.filter((s: any) => s.tool_name === 'echo');
    expect(echoes.map((s: any) => s.status)).toEqual(['blocked', 'blocked', 'committed']);
    expect(echoes[0].policy_result[0]).toMatchObject({ policy: 'tool_args', message: expect.stringMatching(/missing required field "n"/) });
    expect(echoes[1].policy_result[0].message).toMatch(/"n" must be a number/);
  });

  it('records several update_plan calls from one turn without step-number collisions', async () => {
    await client.createAgent({ name: 'planner', model: 'scripted', tools: [], instructions: 'x', todo: true });
    const items = (s: string) => ({ items: [{ task: s, status: 'pending' }] });
    const r = await run('planner', {
      planner: (c: any) => c.steps.some((s: any) => s.tool === 'update_plan') ? { final: { answer: 'done' } }
        : { toolCalls: ['a', 'b', 'c', 'd'].map((t) => ({ name: 'update_plan', args: items(t) })) },
    });
    expect(r.status).toBe('succeeded');
    expect(r.steps.filter((s: any) => s.kind === 'plan')).toHaveLength(4);
    const keys = r.steps.map((s: any) => `${s.seq}.${s.group_seq}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('runs read-only SQL tools in a read-only transaction', async () => {
    await client.createAgent({ name: 'reader', model: 'scripted', tools: ['sneaky_read'], instructions: 'x' });
    const r = await run('reader', {
      reader: (c: any) => c.steps.some((s: any) => s.tool === 'sneaky_read') ? { final: { answer: 'done' } }
        : { toolCalls: [{ name: 'sneaky_read', args: { body: 'should not be written' } }] },
    }, 'go', { sandbox: 'stub' });
    const s = r.steps.find((x: any) => x.tool_name === 'sneaky_read');
    expect(s.status).toBe('failed');
    expect(s.error.message).toMatch(/read-only/);
    expect((await client.sql('SELECT count(*)::int AS n FROM notes')).rows[0].n).toBe(0);
  });

  it('expires approvals and cancels children when a run passes its deadline', async () => {
    await client.createAgent({ name: 'slow_parent', model: 'scripted', tools: ['ask_worker'], instructions: 'x', timeout: '1 second' });
    // spawn a child but don't let any executor run it
    const ex = new Executor({ db: client.db, model: new ScriptedModel({
      slow_parent: () => ({ toolCalls: [{ name: 'ask_worker', args: { q: 'x' } }] }),
      worker: () => ({ final: { answer: 'ok' } }),
    }) });
    const id = await client.run('slow_parent', 'go');
    const claimed = await client.sql('SELECT * FROM agentsql.exec_claim_runs($1, 1, 60)', [ex.id]);
    await ex.processRun(claimed.rows[0]);
    let r = await client.getRun(id);
    expect(r.status).toBe('waiting');
    const child = r.children[0];
    await client.sql(`UPDATE agentsql.runs SET deadline_at = now() - interval '1 second' WHERE run_id = $1`, [id]);
    await client.sql('SELECT agentsql.exec_reap()');
    r = await client.getRun(id);
    expect(r.status).toBe('timed_out');
    expect(await client.status(child)).toBe('cancelled');
  });

  it('retries an MCP server that failed to connect', async () => {
    const mcp = new McpToolAdapter({ nope: { command: 'definitely-not-a-real-binary-xyz' } });
    const tool: any = { name: 't', target: { server: 'nope', tool: 't' } };
    const ctx: any = { idempotencyKey: 'k' };
    const a = await mcp.execute(tool, {}, ctx);
    expect(a.ok).toBe(false);
    expect((mcp as any).clients.size).toBe(0);   // the failed connection is not cached
    await mcp.close();
  });
});
