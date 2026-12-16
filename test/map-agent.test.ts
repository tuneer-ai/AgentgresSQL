// map_agent: one call runs an agent tool once per item, a few at a time, every item through the gate.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor, fitMapResult, listOf } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { openTestDb } from './helpers.js';

let c: AgentSQL;
const seen: Record<string, string[]> = {};
const bossSees: any[][] = [];

// The boss maps `research` over the request's list (or what map_args says); researchers answer "<topic>: done",
// and fail on "boom". The boss answers with map_agent's result.
const inner = new ScriptedModel({
  boss: (s: any) => {
    bossSees.push(s.steps.map((x: any) => x.tool));
    const m = s.last('map_agent');
    if (!m) return { toolCalls: [{ name: 'map_agent', args: s.input.map_args }] };
    return { final: { answer: JSON.stringify(m.result ?? m.message) } };
  },
  loner: () => ({ final: { answer: 'ok' } }),
  solo: () => ({ final: { answer: 'ok' } }),
  researcher: (s: any) => (s.input.topic === 'boom' ? { toolCalls: [{ name: 'no_such_tool', args: {} }] } : { final: { answer: `${s.input.topic}: done` } }),
} as any);
const model = { call: (ctx: any) => { seen[ctx.agent.name] = ctx.tools.map((t: any) => t.name); return inner.call(ctx); },
  complete: (...a: any[]) => (inner as any).complete(...a) };

const runBoss = async (map_args: any, opts: { budget_usd?: number } = {}) => {
  const id = await c.run('boss', { map_args }, opts);
  const ex = new Executor({ db: c.db, id: 'x', model: model as any });
  await ex.runUntilIdle(); await ex.stop();
  return id;
};
const outputOf = async (id: string) => {
  const r = await c.getRun(id);
  return { run: r, result: JSON.parse(r.output.answer) };
};
const items = async (id: string) => (await c.sql(`SELECT s.* FROM agentsql.steps s WHERE s.run_id = $1 AND s.map_step_id IS NOT NULL
  AND s.kind = 'subagent' ORDER BY s.group_seq`, [id])).rows;
const topics = (...t: string[]) => t.map((topic) => ({ topic }));

beforeAll(async () => {
  c = await openTestDb();
  await c.createModel('scripted', 'scripted');
  await c.createAgent({ name: 'researcher', model: 'scripted', instructions: 'Research one topic.', tools: [], max_steps: 1 } as any);
  await c.createTool({ name: 'research', kind: 'agent', description: 'Research one topic', params: [{ name: 'topic', type: 'string' }],
    target: { agent: 'researcher' } } as any);
  await c.createTool({ name: 'list_topics', kind: 'sql', side_effect: 'read', description: 'Topics to research',
    body: `SELECT * FROM (VALUES ('pricing', 1), ('hiring', 2), ('legal', 3)) t(name, n) ORDER BY n` } as any);
  await c.createAgent({ name: 'boss', model: 'scripted', instructions: 'Split the work.', tools: ['research', 'list_topics'],
    max_fanout: 2, map_stagger_ms: 0, max_map_items: 6 } as any);
  await c.createAgent({ name: 'loner', model: 'scripted', instructions: 'x', tools: ['list_topics'] } as any);
}, 120000);
afterAll(async () => { await c?.close(); });

describe('map_agent', () => {
  it('runs the agent once per item and answers with every result, in order', async () => {
    const id = await runBoss({ agent: 'research', inputs: topics('pricing', 'hiring', 'legal', 'tax', 'ops') });
    const { run, result } = await outputOf(id);
    expect(run.status).toBe('succeeded');
    expect(result).toMatchObject({ agent: 'research', total: 5, succeeded: 5, failed: 0, blocked: 0, skipped: 0 });
    expect(result.results.map((r: any) => r.output.answer)).toEqual(['pricing: done', 'hiring: done', 'legal: done', 'tax: done', 'ops: done']);
    expect((await items(id)).every((s: any) => s.status === 'committed')).toBe(true);
    // the model saw one call, not five
    expect(bossSees.at(-1)).toEqual(['map_agent']);
    expect(run.steps.filter((s: any) => s.map_step_id)).toHaveLength(5);   // the trace keeps every item
  }, 60000);

  it('runs at most `concurrency` items at once, starting the next as each finishes', async () => {
    const id = await c.run('boss', { map_args: { agent: 'research', inputs: topics('a', 'b', 'c', 'd'), concurrency: 2 } });
    const ex = new Executor({ db: c.db, id: 'x', model: model as any });
    await ex.runOne(id);   // the boss: proposes, starts the first two, and sleeps
    expect((await items(id)).map((s: any) => s.status)).toEqual(['running', 'running', 'allowed', 'allowed']);
    expect((await c.getRun(id)).status).toBe('waiting');
    await ex.runUntilIdle(); await ex.stop();
    const kids = (await c.sql('SELECT count(*)::int AS n FROM agentsql.runs WHERE parent_run_id = $1', [id])).rows[0].n;
    expect(kids).toBe(4);
    expect((await outputOf(id)).result.succeeded).toBe(4);
  }, 60000);

  it('checks every item against the rules: a rule on the agent tool blocks only the items it fails', async () => {
    await c.createPolicy({ name: 'no_secrets', target: { kind: 'tool', name: 'research' }, phase: 'before_tool',
      check: `:topic <> 'secret'`, message: 'secret topics are off limits' });
    const id = await runBoss({ agent: 'research', inputs: topics('pricing', 'secret', 'hiring') });
    const { result } = await outputOf(id);
    expect(result).toMatchObject({ total: 3, succeeded: 2, blocked: 1 });
    expect(result.results[1]).toEqual({ item: 2, input: { topic: 'secret' }, ok: false, blocked: 'secret topics are off limits' });
    await c.sql(`UPDATE agentsql.policies SET enabled = false WHERE name = 'no_secrets'`);
  }, 60000);

  it('step_count sees the items before it, so a cap holds across one call', async () => {
    await c.createPolicy({ name: 'research_cap', target: { kind: 'agent', name: 'boss' }, phase: 'before_tool', phase_tool: 'research',
      check: `step_count('research') < 2`, message: 'at most 2 research tasks per question' });
    const id = await runBoss({ agent: 'research', inputs: topics('a1', 'a2', 'a3') });
    const { result } = await outputOf(id);
    expect(result.results.map((r: any) => r.ok)).toEqual([true, true, false]);
    expect(result.results[2].blocked).toBe('at most 2 research tasks per question');
    await c.sql(`UPDATE agentsql.policies SET enabled = false WHERE name = 'research_cap'`);
  }, 60000);

  it('pauses for approval of the items that need it, and runs the rest meanwhile', async () => {
    await c.createPolicy({ name: 'legal_review', target: { kind: 'tool', name: 'research' }, phase: 'before_tool', on_fail: 'require_approval',
      check: `:topic NOT LIKE 'legal%' OR approval_granted()`, message: 'legal research needs a lawyer', approver_role: 'legal' });
    const id = await c.run('boss', { map_args: { agent: 'research', inputs: topics('pricing', 'legal-1', 'legal-2') } });
    const ex = new Executor({ db: c.db, id: 'x', model: model as any });
    await ex.runUntilIdle(); await ex.stop();
    expect((await c.getRun(id)).status).toBe('waiting');
    expect((await items(id)).map((s: any) => s.status)).toEqual(['committed', 'awaiting_approval', 'awaiting_approval']);
    const pending = (await c.sql(`SELECT ap.approval_id, s.args->>'topic' AS topic FROM agentsql.approvals ap JOIN agentsql.steps s USING (step_id)
      WHERE ap.run_id = $1 AND ap.status = 'pending' ORDER BY s.group_seq`, [id])).rows;
    expect(pending.map((p: any) => p.topic)).toEqual(['legal-1', 'legal-2']);
    await c.decideApproval(pending[0].approval_id, 'approve', 'fine', 'lee');
    await c.decideApproval(pending[1].approval_id, 'deny', 'not this one', 'lee');
    const ex2 = new Executor({ db: c.db, id: 'y', model: model as any });
    await ex2.runUntilIdle(); await ex2.stop();
    const { run, result } = await outputOf(id);
    expect(run.status).toBe('succeeded');
    expect(result).toMatchObject({ succeeded: 2, blocked: 1 });
    expect(result.results[2].blocked).toContain('not this one');
    await c.sql(`UPDATE agentsql.policies SET enabled = false WHERE name = 'legal_review'`);
  }, 60000);

  it('reads the list from a tool with inputs_from, mapping columns to arguments', async () => {
    const id = await runBoss({ agent: 'research', inputs_from: { tool: 'list_topics', fields: { topic: 'name' } } });
    const { result } = await outputOf(id);
    expect(result.results.map((r: any) => r.input)).toEqual(topics('pricing', 'hiring', 'legal'));
    expect(result.succeeded).toBe(3);
    const src = (await c.sql(`SELECT tool_name, status FROM agentsql.steps WHERE run_id = $1 AND map_step_id IS NOT NULL AND kind = 'tool'`, [id])).rows;
    expect(src).toEqual([{ tool_name: 'list_topics', status: 'committed' }]);
  }, 60000);

  it('reports failed items, and stops starting new ones after stop_after_failures', async () => {
    const id = await runBoss({ agent: 'research', inputs: topics('boom', 'boom2', 'x', 'y'), concurrency: 1, stop_after_failures: 1 });
    const { result } = await outputOf(id);
    expect(result.results[0]).toMatchObject({ ok: false, error: expect.stringMatching(/max_steps/) });
    expect(result.results.slice(1).map((r: any) => r.skipped)).toEqual(Array(3).fill('not run: 1 items failed (stop_after_failures)'));
    expect(result).toMatchObject({ failed: 1, skipped: 3 });
  }, 60000);

  it('skips the items left once the run\'s budget is spent', async () => {
    const id = await c.run('boss', { map_args: { agent: 'research', inputs: topics('p', 'q', 'r'), concurrency: 1 } }, { budget_usd: 0.5 });
    const ex = new Executor({ db: c.db, id: 'x', model: model as any });
    await ex.runOne(id);
    await c.sql('UPDATE agentsql.runs SET cost_usd = 1 WHERE run_id = $1', [id]);   // as if the boss's own calls had spent it
    await ex.runUntilIdle(); await ex.stop();
    const st = (await items(id)).map((s: any) => s.status);
    expect(st).toEqual(['committed', 'cancelled', 'cancelled']);
    expect((await items(id))[1].error.message).toBe('not run: the run budget of $0.5 was reached');
  }, 60000);

  it('is refused for too many items, for an agent tool the agent doesn\'t have, and isn\'t offered without agent tools', async () => {
    const many = await runBoss({ agent: 'research', inputs: topics('1', '2', '3', '4', '5', '6', '7') });
    expect((await outputOf(many)).result).toMatch(/at most 6 items \(agent option max_map_items\); this call has 7/);
    const other = await runBoss({ agent: 'list_topics', inputs: topics('x') });
    expect((await outputOf(other)).result).toMatch(/agent must be one of your agent tools \(research\)/);
    expect(seen.boss).toContain('map_agent');
    const id = await c.run('loner', 'hi');
    const ex = new Executor({ db: c.db, id: 'x', model: model as any });
    await ex.runUntilIdle(); await ex.stop();
    expect((await c.getRun(id)).status).toBe('succeeded');
    expect(seen.loner).not.toContain('map_agent');
  }, 60000);

  it('is left out with map_agent: false, while the agent tools themselves stay', async () => {
    await c.createAgent({ name: 'solo', model: 'scripted', instructions: 'x', tools: ['research'], map_agent: false } as any);
    const id = await c.run('solo', 'hi');
    const ex = new Executor({ db: c.db, id: 'x', model: model as any });
    await ex.runUntilIdle(); await ex.stop();
    expect((await c.getRun(id)).status).toBe('succeeded');
    expect(seen.solo).toContain('research');
    expect(seen.solo).not.toContain('map_agent');
  }, 60000);

  it('starts the first item alone for a moment, so the others can reuse its prompt cache', async () => {
    await c.createAgent({ name: 'boss', model: 'scripted', instructions: 'Split the work.', tools: ['research', 'list_topics'],
      max_fanout: 3, map_stagger_ms: 3000 } as any);
    const id = await c.run('boss', { map_args: { agent: 'research', inputs: topics('a', 'b', 'c') } });
    const ex = new Executor({ db: c.db, id: 'x', model: model as any });
    await ex.runOne(id);
    const kids = (await c.sql(`SELECT not_before IS NOT NULL AS later FROM agentsql.runs WHERE parent_run_id = $1 ORDER BY created_at`, [id])).rows;
    expect(kids.map((k: any) => k.later)).toEqual([false, true, true]);
    await ex.runUntilIdle(); await ex.stop();
    expect((await outputOf(id)).result.succeeded).toBe(3);
  }, 60000);
});

describe('map_agent helpers', () => {
  it('finds the rows in a result', () => {
    expect(listOf([1, 2])).toEqual([1, 2]);
    expect(listOf({ rows: [{ a: 1 }], total: 1 })).toEqual([{ a: 1 }]);
    expect(listOf({ total: 1 })).toBeUndefined();
  });
  it('shortens outputs to fit, keeping every item', () => {
    const r = { total: 3, results: [0, 1, 2].map((i) => ({ item: i + 1, ok: true, output: 'x'.repeat(20000) })) };
    const f = fitMapResult(r, 8000);
    expect(f.shortened).toBe(true);
    expect(f.results).toHaveLength(3);
    expect(Buffer.byteLength(JSON.stringify(f))).toBeLessThan(9000);
    expect(fitMapResult({ total: 1, results: [{ ok: true, output: 'small' }] })).toEqual({ total: 1, results: [{ ok: true, output: 'small' }] });
  });
});
