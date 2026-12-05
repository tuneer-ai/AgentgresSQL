// The context graph, phase 3 (docs/design/19-context-graph.md §8–9): decisions (what the agent chose, a policy's
// outcome, a person's approval or answer) with what informed each, memory.why, and background extraction of the
// entities and relations a finished run mentions.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';
import { makeEnv } from './helpers.js';

describe('decisions: why the refund agent refunded an order', () => {
  let env: Awaited<ReturnType<typeof makeEnv>>;
  beforeAll(async () => { env = await makeEnv(); }, 60000);
  afterAll(async () => { await env?.close(); });
  const rows = async (sql: string, p: unknown[] = []) => (await env.client.sql(sql, p)).rows;
  const stepNode = async (run: string, tool: string) =>
    (await rows(`SELECT memory.graph_node('step', s.step_id::text) AS id FROM agentsql.steps s WHERE s.run_id = $1 AND s.tool_name = $2 ORDER BY seq DESC LIMIT 1`, [run, tool]))[0].id;

  it('the refund is a decision, informed by the goal and the results the agent had in view', async () => {
    const id = await env.client.run('refund_agent', 'Order A-1042 arrived broken', { memory: 'off' });
    await env.executor.runUntilIdle();
    const why = await rows(`SELECT * FROM memory.why($1)`, [await stepNode(id, 'issue_refund')]);
    expect(new Set(why.map((w: any) => w.decision))).toEqual(new Set(['called issue_refund']));
    expect(why[0]).toMatchObject({ what: 'act', decided_by: 'agent:refund_agent' });
    // the goal, then what it had seen, newest first: the fraud check, the order
    expect(why.map((w: any) => w.informed_kind === 'run' ? 'goal' : w.informed_by)).toEqual(['goal', expect.stringMatching(/^fraud_check/), expect.stringMatching(/^get_order/)]);
    expect(why[0].detail).toBe('the goal: Order A-1042 arrived broken');
    expect(why[2].detail).toMatch(/A-1042/);
    // reads aren't decisions; the answer is
    expect(await rows(`SELECT * FROM memory.why($1)`, [await stepNode(id, 'get_order')])).toEqual([]);
    const all = await rows(`SELECT DISTINCT decision FROM memory.why(memory.graph_node('run', $1))`, [id]);
    expect(all.map((r: any) => r.decision).sort()).toEqual(['called issue_refund', 'delegated to fraud_check', 'gave its answer']);
    // lineage from the decision reaches the step that made it, its run, and what informed it
    const dec = why[0].decision_id;
    const lin = await rows(`SELECT rel, kind, name FROM memory.lineage($1)`, [dec]);
    expect(lin).toEqual(expect.arrayContaining([expect.objectContaining({ rel: 'decided', kind: 'step' }), expect.objectContaining({ rel: 'informed_by', kind: 'run' })]));
  }, 60000);

  it('a policy asking for approval, and the person who approved, are decisions on the step', async () => {
    const id = await env.client.run('refund_agent', 'Order A-2001 is damaged, please refund', { memory: 'off' });
    await env.executor.runUntilIdle();
    const [ap] = await env.client.pendingApprovals(id);
    await env.client.decideApproval(ap.approval_id, 'approve', 'photos verified');
    await env.executor.runUntilIdle();
    const why = await rows(`SELECT DISTINCT ON (decision_id) decision, what, decided_by, informed_by, detail FROM memory.why($1) ORDER BY decision_id, made_at`, [await stepNode(id, 'issue_refund')]);
    const by = Object.fromEntries(why.map((w: any) => [w.what, w]));
    expect(by.policy).toMatchObject({ decision: 'refund_cap asked for approval of issue_refund', decided_by: 'policy:refund_cap' });
    expect(by.approval.decision).toMatch(/ approved issue_refund: photos verified$/);
    expect(by.approval.informed_by).toBe('refund_cap asked for approval of issue_refund');   // the request it answered
    expect(by.act.decision).toBe('called issue_refund');
  }, 60000);

  it('decisions made before phase 3 are backfilled', async () => {
    await env.client.sql(`DELETE FROM memory.nodes WHERE kind = 'decision'`);
    expect((await rows(`SELECT memory.graph_backfill_decisions() AS n`))[0].n).toBeGreaterThanOrEqual(6);
    expect((await rows(`SELECT count(*)::int AS n FROM memory.nodes WHERE kind = 'decision' AND props->>'what' = 'approval'`))[0].n).toBe(1);
  });
});

describe('Pingu: answers and plans are decisions; extraction notices what runs mention', () => {
  let c: AgentSQL;
  beforeAll(async () => { c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' }); }, 120000);
  afterAll(async () => { await c?.close(); });
  const rows = async (sql: string, p: unknown[] = []) => (await c.sql(sql, p)).rows;

  /** A Pingu turn: tool calls in order (a function gets the steps so far), then an answer. extract answers extraction. */
  async function turn(th: string, text: string, calls: any[], extract?: (material: string) => any) {
    const model = new ScriptedModel({ [SUPER_AGENT]: { act: (s: any) => {
      const done = s.steps.filter((x: any) => x.kind === 'tool');
      if (done.length >= calls.length) return { final: { answer: 'done' } };
      const next = calls[done.length];
      return { toolCalls: [typeof next === 'function' ? next(s) : next] };
    }, extract_graph: extract ? (_c: any, m: string) => extract(m) : undefined } } as any);
    const ex = new Executor({ db: c.db, id: 'x', model });
    await c.sendMessage(th, text); await ex.runUntilIdle(120000);
    await ex.extractGraph(10);
    await ex.stop();
    return (await rows(`SELECT run_id, status FROM agentsql.runs WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1`, [th]))[0];
  }

  it("the person's answer is a decision, and what the agent did next was informed by it", async () => {
    const th = await c.startThread(SUPER_AGENT);
    // it asks, waits for the answer, then writes the file
    const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
      const t = s.steps.filter((x: any) => x.kind === 'tool');
      if (t.length === 0) return { toolCalls: [{ name: 'update_plan', args: { items: [{ task: 'Ask which region', status: 'in_progress' }] } }] };
      if (t.length === 1) return { toolCalls: [{ name: 'ask_user', args: { question: 'Which region should the report cover?' } }] };
      if (t.length === 2) return { toolCalls: [{ name: 'write_file', args: { path: 'report.md', content: '# West region' } }] };
      return { final: { answer: 'Wrote report.md' } };
    } } as any);
    const ex = new Executor({ db: c.db, id: 'x', model });
    await c.sendMessage(th, 'Write me a regional report'); await ex.runUntilIdle(120000);
    await c.sendMessage(th, 'The West, please'); await ex.runUntilIdle(120000);
    await ex.extractGraph(10);   // its own extraction (nothing found), so the next test reads only its run
    await ex.stop();
    const run = (await rows(`SELECT run_id, status FROM agentsql.runs WHERE thread_id = $1`, [th]))[0];
    expect(run.status).toBe('succeeded');
    const file = (await rows(`SELECT n.node_id FROM memory.nodes n WHERE n.kind = 'file' AND n.name = 'outputs/report.md'`))[0].node_id;
    const why = await rows(`SELECT * FROM memory.why($1)`, [file]);
    expect(why[0].decision).toBe('wrote outputs/report.md');
    expect(why.map((w: any) => w.informed_by)).toEqual(expect.arrayContaining([expect.stringMatching(/^ask_user/), expect.stringMatching(/^update_plan/)]));
    expect(why.find((w: any) => /^ask_user/.test(w.informed_by)).detail).toMatch(/The West, please/);
    const answer = (await rows(`SELECT name, props FROM memory.nodes WHERE kind = 'decision' AND props->>'what' = 'answer'`))[0];
    expect(answer.name).toBe('the person answered: The West, please');
    expect(answer.props).toMatchObject({ question: 'Which region should the report cover?', by: expect.any(String) });
    expect((await rows(`SELECT name FROM memory.nodes WHERE kind = 'decision' AND props->>'what' = 'plan'`)).map((r: any) => r.name)).toEqual(['changed its plan']);
  }, 180000);

  it('extraction: the entities a run mentions and the relations it states, below full confidence, and never personal data', async () => {
    const th = await c.startThread(SUPER_AGENT);
    let seen = '';
    const run = await turn(th, 'Find out what the Checkout API depends on', [
      { name: 'write_file', args: { path: 'notes/checkout.md', content: 'The Checkout API calls the Inventory Service and stores orders in Orders DB.' } },
    ], (m) => {
      seen = m;
      return { entities: [{ name: 'Checkout API', type: 'service', sources: ['goal', 'S1', 'F1'] }, { name: 'Inventory Service', sources: ['F1'] },
                          { name: 'jane.doe@example.com', sources: ['F1'] }, { name: 'Orders DB', sources: ['F9'] },
                          { name: 'outputs/notes/checkout.md', type: 'document', sources: ['F1'] }],
               relations: [{ subject: 'Checkout API', relation: 'depends on', object: 'Inventory Service', source: 'F1', confidence: 0.8 },
                           { subject: 'Checkout API', relation: 'stores data in', object: 'Orders DB', source: 'F1' },
                           { subject: 'Checkout API', relation: 'about', object: 'Orders DB', source: 'F1' },
                           { subject: 'Checkout API', relation: 'contact', object: 'jane.doe@example.com', source: 'F1' },
                           { subject: 'Checkout API', relation: 'described in', object: 'outputs/notes/checkout.md', source: 'F1' },
                           { subject: 'Checkout API', relation: 'owner', object: 'Retail team', source: 'S1', confidence: 1 }] };
    });
    expect(run.status).toBe('succeeded');
    // what the model was shown: the goal, the step, the file, labeled
    expect(seen).toMatch(/\[goal\] Find out what the Checkout API depends on/);
    expect(seen).toMatch(/\[S1\] write_file\(/);
    expect(seen).toMatch(/\[F1\] the file outputs\/notes\/checkout\.md:\nThe Checkout API calls/);
    expect(seen).toMatch(/\[answer\] done/);
    const job = (await rows(`SELECT status, found FROM memory.graph_extractions WHERE run_id = $1`, [run.run_id]))[0];
    expect(job).toEqual({ status: 'done', found: { entities: 3, relations: 3, mentions: 6, facts: 0, skipped: 5 } });
    const rels = await rows(`SELECT a.name AS s, e.rel, b.name AS o, e.confidence::float8 AS conf, e.props->>'source' AS src FROM memory.edges e
      JOIN memory.nodes a ON a.node_id = e.src JOIN memory.nodes b ON b.node_id = e.dst
      WHERE e.props->>'method' = 'extraction' AND e.rel <> 'mentions' ORDER BY e.rel`);
    expect(rels).toEqual([
      { s: 'Checkout API', rel: 'depends_on', o: 'Inventory Service', conf: 0.8, src: 'F1' },
      { s: 'Checkout API', rel: 'owner', o: 'Retail team', conf: 0.9, src: 'S1' },          // capped: noticed, not stated
      { s: 'Checkout API', rel: 'stores_data_in', o: 'Orders DB', conf: 0.7, src: 'F1' },
    ]);
    expect((await rows(`SELECT count(*)::int AS n FROM memory.nodes WHERE name ILIKE '%jane%'`))[0].n).toBe(0);
    // a file's path is one conversation's, not a thing the organization has: never an entity, never shown to another conversation
    expect((await rows(`SELECT count(*)::int AS n FROM memory.nodes WHERE kind = 'entity' AND name ILIKE '%checkout.md%'`))[0].n).toBe(0);
    expect((await rows(`SELECT memory.is_file_name('outputs/docs/document-2-2.md') AS a, memory.is_file_name('report.pdf') AS b,
      memory.is_file_name('Checkout API') AS c, memory.is_file_name('Node.js') AS d`))[0]).toEqual({ a: true, b: true, c: false, d: false });
    const mentions = await rows(`SELECT s.kind, b.name FROM memory.edges e JOIN memory.nodes s ON s.node_id = e.src JOIN memory.nodes b ON b.node_id = e.dst
      WHERE e.rel = 'mentions' AND b.name = 'Checkout API' ORDER BY s.kind`);
    expect(mentions.map((m: any) => m.kind)).toEqual(['file', 'run', 'step']);

    // memory.context shows what was noticed, marked so, weaker than what's stated
    const ctx = (await rows(`SELECT line FROM memory.context('what does the checkout api depend on?', NULL, NULL, 'super_memory')`)).map((r: any) => r.line);
    expect(ctx.map((l: string) => l.replace(/ \(noticed in your work \d{4}-\d\d-\d\d, unconfirmed\)$/, ''))).toEqual([   // most confident first
      'Checkout API — owner: Retail team', 'Checkout API — depends on: Inventory Service', 'Checkout API — stores data in: Orders DB']);
    expect(await rows(`SELECT * FROM memory.context('checkout api', NULL, NULL, 'another_scope')`)).toEqual([]);

    // a fact on the same subject and relation settles it: the stated owner replaces the noticed one
    await turn(await c.startThread(SUPER_AGENT), 'note the owner', [{ name: 'remember', args: { subject: 'Checkout API', predicate: 'owner', value: 'Payments team' } }]);
    const now = (await rows(`SELECT line FROM memory.context('checkout api', NULL, NULL, 'super_memory')`)).map((r: any) => r.line);
    expect(now).toEqual(expect.arrayContaining([expect.stringMatching(/^Checkout API — owner: Payments team \(since/)]));
    expect(now.some((l: string) => /Retail team/.test(l))).toBe(false);
    // and a later extraction doesn't contradict it
    await turn(await c.startThread(SUPER_AGENT), 'look again', [], () => ({ relations: [{ subject: 'checkout api', relation: 'owner', object: 'Retail team', source: 'goal' }] }));
    expect((await rows(`SELECT line FROM memory.context('checkout api', NULL, NULL, 'super_memory')`)).some((r: any) => /Retail team/.test(r.line))).toBe(false);
  }, 240000);

  it('mid-conversation memory: what the person says in a message is saved as theirs, without the agent calling remember', async () => {
    const th = await c.startThread(SUPER_AGENT);
    const me = async () => (await rows(`SELECT predicate, object #>> '{}' AS v, source, owner IS NOT NULL AS theirs FROM memory.facts
      WHERE subject = 'me' AND valid_to IS NULL ORDER BY predicate`)).map((r: any) => `${r.predicate}: ${r.v} (${r.source}${r.theirs ? ', theirs' : ''})`);
    const run = await turn(th, "I'm Priya, I lead the data platform team at Acme. Keep answers short. Can you draft the Q3 plan?", [
      { name: 'web_search', args: { query: 'q3 planning template' } },
    ], () => ({ facts: [
      { subject: 'me', predicate: 'name', value: 'Priya', source: 'goal' },
      { subject: 'I', predicate: 'role', value: 'leads the data platform team', source: 'goal' },
      { subject: 'me', predicate: 'employer', value: 'Acme', source: 'goal', confidence: 1 },
      { subject: 'me', predicate: 'answers', value: 'short', source: 'goal' },
      { subject: 'Q3 planning', predicate: 'template', value: 'from the web', source: 'S1' },       // a tool's result, not the person
      { subject: 'me', predicate: 'email', value: 'priya@acme.com', source: 'goal' },                // contact details
      { subject: 'me', predicate: 'draft', value: 'outputs/q3-plan.md', source: 'answer' },           // the agent's words, and a file
    ] }));
    expect((await rows(`SELECT found FROM memory.graph_extractions WHERE run_id = $1`, [run.run_id]))[0].found).toMatchObject({ facts: 4, skipped: 3 });
    expect(await me()).toEqual(['answers: short (said, theirs)', 'employer: Acme (said, theirs)', 'name: Priya (said, theirs)', 'role: leads the data platform team (said, theirs)']);
    expect((await rows(`SELECT max(confidence)::float8 AS c FROM memory.facts WHERE subject = 'me'`))[0].c).toBe(0.9);   // capped: read, not stated to a tool

    // a later message corrects one, and asks to forget another: the correction replaces it, the forgotten one isn't saved again
    await turn(th, 'I moved to the infra team. And forget how I like answers.', [
      { name: 'forget_about_user', args: { what: 'answers' } },
    ], () => ({ facts: [{ subject: 'me', predicate: 'role', value: 'on the infra team', source: 'goal' },
                        { subject: 'me', predicate: 'answers', value: 'short', source: 'goal' }] }));
    expect(await me()).toEqual(['employer: Acme (said, theirs)', 'name: Priya (said, theirs)', 'role: on the infra team (said, theirs)']);

    // what the agent saved itself in the run isn't overwritten by the extractor's reading of it
    await turn(th, 'Call me Pri', [{ name: 'remember_about_user', args: { what: 'name', value: 'Pri' } }],
      () => ({ facts: [{ subject: 'me', predicate: 'name', value: 'Pri (nickname)', source: 'goal' }] }));
    expect(await me()).toContain('name: Pri (agent, theirs)');

    // off for an agent with fact_extraction false
    await c.sql(`UPDATE agentsql.agents SET options = options || '{"fact_extraction": false}' WHERE name = $1 AND is_current`, [SUPER_AGENT]);
    const off = await turn(th, 'I live in Chicago', [], () => ({ facts: [{ subject: 'me', predicate: 'location', value: 'Chicago', source: 'goal' }] }));
    await c.sql(`UPDATE agentsql.agents SET options = options - 'fact_extraction' WHERE name = $1 AND is_current`, [SUPER_AGENT]);
    expect((await rows(`SELECT found FROM memory.graph_extractions WHERE run_id = $1`, [off.run_id]))[0].found.facts).toBe(0);
    expect(await me()).not.toContain('location: Chicago (said, theirs)');
  }, 240000);

  it('only agents with graph_extraction are read, and a model that answers nothing adds nothing', async () => {
    const before = (await rows(`SELECT count(*)::int AS n FROM memory.graph_extractions`))[0].n;
    const run = await turn(await c.startThread(SUPER_AGENT), 'hello', [], () => 'Nothing worth keeping here.');
    expect((await rows(`SELECT status, found FROM memory.graph_extractions WHERE run_id = $1`, [run.run_id]))[0])
      .toEqual({ status: 'done', found: { entities: 0, relations: 0, mentions: 0, facts: 0, skipped: 0 } });
    await c.sql(`UPDATE agentsql.agents SET options = options - 'graph_extraction' WHERE name = $1 AND is_current`, [SUPER_AGENT]).catch(() => {});
    const opts = (await rows(`SELECT options FROM agentsql.agents WHERE name = $1 AND is_current`, [SUPER_AGENT]))[0].options;
    if (!opts.graph_extraction) {
      await turn(await c.startThread(SUPER_AGENT), 'hello again', []);
      expect((await rows(`SELECT count(*)::int AS n FROM memory.graph_extractions`))[0].n).toBe(before + 1);
    }
  }, 120000);
});
