// The context graph, phase 2 (docs/design/19-context-graph.md §6–7): entities resolved (two names for one thing
// linked same_as, by embedding similarity, a model's check, or by hand), memory.context (what is known that bears
// on a question), shown to a run before its first turn, and explore_context for agents that need to look further.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, turnMessages } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

let c: AgentSQL;
beforeAll(async () => { c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' }); }, 120000);
afterAll(async () => { await c?.close(); });

const rows = async (sql: string, p: unknown[] = []) => (await c.sql(sql, p)).rows;
const node = async (kind: string, ref: string) => (await rows(`SELECT memory.graph_node($1, $2) AS id`, [kind, ref]))[0].id as string;

/** A Pingu turn with a script; returns the first message the model saw and the run's answer. */
async function turn(th: string, text: string, calls: { name: string; args: any }[], extra: Record<string, any> = {}) {
  const seen: string[] = [];
  const inner = new ScriptedModel({ [SUPER_AGENT]: { act: (s: any) => {
    const done = s.steps.filter((x: any) => x.kind === 'tool');
    return done.length < calls.length ? { toolCalls: [calls[done.length]] } : { final: { answer: JSON.stringify(done.map((x: any) => x.result ?? x.message)) } };
  }, ...extra } } as any);
  const model = { call: (ctx: any) => { seen.push(JSON.stringify(turnMessages(ctx)[0].content)); return inner.call(ctx); },
    complete: (...a: any[]) => (inner as any).complete(...a) };
  const ex = new Executor({ db: c.db, id: 'x', model: model as any });
  await c.sendMessage(th, text); await ex.runUntilIdle(120000);
  await ex.stop();
  const run = (await rows(`SELECT run_id, output FROM agentsql.runs WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1`, [th]))[0];
  return { first: seen[0] ?? '', run_id: run.run_id as string, answer: JSON.parse(run.output?.answer ?? '[]'), ex, model };
}

describe('context graph: entities and context', () => {
  let th: string;
  beforeAll(async () => {
    th = await c.startThread(SUPER_AGENT);
    await turn(th, 'note down how billing is run', [
      { name: 'remember', args: { subject: 'Billing Service', predicate: 'owner', value: 'payments team' } },
      { name: 'remember', args: { subject: 'Billing Service', predicate: 'depends on', value: 'Ledger DB' } },
      { name: 'remember', args: { subject: 'payments team', predicate: 'lead', value: 'Priya' } },
      { name: 'remember', args: { subject: 'Ledger DB', predicate: 'hosted on', value: 'Aurora us-east-1' } },
      { name: 'remember', args: { subject: 'Search', predicate: 'owner', value: 'discovery team' } },
      { name: 'remember', args: { subject: 'billing service', predicate: 'owner', value: 'platform team' } },   // supersedes
    ]);
  }, 180000);

  it('memory.context: what bears on a question, best first, from the entities it names out along what connects them', async () => {
    const got = await rows(`SELECT line, hops FROM memory.context('who should I ask about a billing outage?')`);
    expect(got.map((r: any) => r.line.replace(/ \(since .*\)$/, ''))).toEqual([
      'billing service — owner: platform team', 'Billing Service — depends on: Ledger DB',   // named ("billing"): first
      'Ledger DB — hosted on: Aurora us-east-1',                                              // one hop out
    ]);
    // the superseded owner, and what isn't connected (Search), don't come back; payments team is no longer reached
    expect(got.some((r: any) => /payments team|Search|Priya/.test(r.line))).toBe(false);
    // depth: what the payments team's lead is, from the team, one hop
    expect((await rows(`SELECT line FROM memory.context('payments team')`)).map((r: any) => r.line)).toEqual([expect.stringMatching(/^payments team — lead: Priya/)]);
    // another scope sees nothing
    expect(await rows(`SELECT * FROM memory.context('billing service', NULL, NULL, 'other_scope')`)).toEqual([]);
  });

  it('entity resolution: a near-identical name is linked, a close one is checked by a model, a different one left alone', async () => {
    // entities as the embedder would place them: "billing" very close to Billing Service (0.97), "billing svc" close to both (0.90, 0.87), Ledger DB far
    for (const [s, p, o] of [['billing svc', 'status', 'degraded'], ['billing', 'on call', 'Arjun']])
      await turn(th, 'note it', [{ name: 'remember', args: { subject: s, predicate: p, value: o } }]);
    const vec: Record<string, number[]> = { 'billing service': [1, 0, 0], 'billing': [0.97, 0.243, 0], 'billing svc': [0.9, 0, 0.436], 'ledger db': [0, 1, 0] };
    const items = await Promise.all(Object.entries(vec).map(async ([n, v]) => ({ kind: 'entity', ref_id: await node('entity', n), embedding: v })));
    await c.sql(`SELECT memory.store_embeddings('test-embed', $1)`, [JSON.stringify(items)]);
    const same = await rows(`SELECT a.name AS a, b.name AS b, e.props->>'method' AS method FROM memory.edges e
      JOIN memory.nodes a ON a.node_id = e.src JOIN memory.nodes b ON b.node_id = e.dst WHERE e.rel = 'same_as' AND e.valid_to IS NULL`);
    expect(same.map((x: any) => `${[x.a, x.b].sort().join('|')}|${x.method}`)).toEqual(['Billing Service|billing|embedding']);     // 0.97: linked
    const checks = await rows(`SELECT a.name AS a, b.name AS b, c.status FROM memory.entity_checks c JOIN memory.nodes a ON a.node_id = c.a JOIN memory.nodes b ON b.node_id = c.b`);
    expect(checks.map((x: any) => `${[x.a, x.b].sort().join('|')}|${x.status}`).sort()).toEqual(['Billing Service|billing svc|pending', 'billing|billing svc|pending']);

    // the model decides (the scripted one: same when both names start with "billing")
    const { model } = await turn(th, 'noop', [], { same_entity: (_c: any, v: any) => ({ same: /^billing/i.test(v.a.name) && /^billing/i.test(v.b.name), reason: 'same service' }) });
    const ex = new Executor({ db: c.db, id: 'checker', model: model as any });
    expect(await ex.checkEntities(10)).toBe(2);
    await ex.stop();
    expect((await rows(`SELECT status FROM memory.entity_checks ORDER BY status`)).map((x: any) => x.status)).toEqual(['same', 'same']);
    // now a question about "billing svc" reaches what is known about Billing Service, through same_as
    const got = (await rows(`SELECT line FROM memory.context('is billing svc ok?')`)).map((r: any) => r.line);
    expect(got).toEqual(expect.arrayContaining([expect.stringMatching(/^billing svc — status: degraded/), expect.stringMatching(/^billing service — owner: platform team/)]));
  }, 180000);

  it('by hand: alias links two names at once; unalias separates them for good', async () => {
    await c.sql(`SELECT memory.alias_entity('Ledger', 'Ledger DB')`);
    expect((await rows(`SELECT line FROM memory.context('ledger', NULL, NULL, NULL, 5, 0)`)).map((r: any) => r.line)).toEqual([expect.stringMatching(/^Ledger DB — hosted on: Aurora/)]);   // no hops: just the entity (same_as is no hop)
    expect((await rows(`SELECT aliases FROM memory.nodes WHERE node_id = $1`, [await node('entity', 'ledger db')]))[0].aliases).toEqual(['Ledger']);
    await c.sql(`SELECT memory.unalias_entity('Ledger', 'Ledger DB')`);
    expect(await rows(`SELECT line FROM memory.context('ledger', NULL, NULL, NULL, 5, 0)`)).toEqual([]);
    // resolution won't link them again, however close their names
    await c.sql(`SELECT memory.store_embeddings('test-embed', $1)`, [JSON.stringify([{ kind: 'entity', ref_id: await node('entity', 'ledger'), embedding: [0, 0.999, 0.04] }])]);
    expect((await rows(`SELECT count(*)::int AS n FROM memory.edges e WHERE e.rel = 'same_as' AND e.valid_to IS NULL AND (e.src = $1 OR e.dst = $1)`, [await node('entity', 'ledger')]))[0].n).toBe(0);
  }, 120000);

  it('a run starts with what is known about its task, kept as a note in its trace', async () => {
    const other = await c.startThread(SUPER_AGENT);
    const r = await turn(other, 'Billing looks down. Who should I talk to?', []);
    expect(r.first).toMatch(/What's known from earlier work[^"]*\\n- billing service — owner: platform team \(since/);
    const note = (await rows(`SELECT thought, args FROM agentsql.steps WHERE run_id = $1 AND kind = 'note' AND args->>'source' = 'context'`, [r.run_id]))[0];
    expect(note.args.facts.length).toBeGreaterThanOrEqual(2);
    // a task the graph knows nothing about gets no note
    const none = await turn(await c.startThread(SUPER_AGENT), 'What is 2 + 2?', []);
    expect(none.first).not.toMatch(/What's known/);
  }, 120000);

  it('explore_context: everything known around a subject, for an agent that needs to look further', async () => {
    const r = await turn(await c.startThread(SUPER_AGENT), 'check', [{ name: 'explore_context', args: { about: 'Ledger DB', depth: 1 } }]);
    const res = Array.isArray(r.answer[0]) ? r.answer[0][0] : r.answer[0];   // the tool's one row
    const known = res.known;
    expect(known.map((k: any) => k.known)).toEqual(expect.arrayContaining([expect.stringMatching(/^Ledger DB — hosted on: Aurora us-east-1/)]));
    expect(known[0].from_run).toBeTruthy();
  }, 120000);
});
