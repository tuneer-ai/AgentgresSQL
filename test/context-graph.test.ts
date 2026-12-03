// The context graph, phase 1 (docs/design/19-context-graph.md): what agents do and learn, connected. Triggers write
// nodes and edges from runs, steps, facts, the feed and workspace files, with provenance and validity; neighbors,
// path and lineage traverse them in SQL.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

let c: AgentSQL;
beforeAll(async () => { c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' }); }, 120000);
afterAll(async () => { await c?.close(); });

async function turn(th: string, text: string, calls: { name: string; args: any }[]) {
  const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
    const done = s.steps.filter((x: any) => x.kind === 'tool');
    return done.length < calls.length ? { toolCalls: [calls[done.length]] } : { final: { answer: 'done' } };
  } } as any);
  const ex = new Executor({ db: c.db, id: 'x', model });
  await c.sendMessage(th, text); await ex.runUntilIdle(120000); await ex.stop();
  return (await c.sql(`SELECT run_id FROM agentsql.runs WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1`, [th])).rows[0].run_id as string;
}
const node = async (kind: string, ref: string) => (await c.sql(`SELECT memory.graph_node($1, $2) AS id`, [kind, ref])).rows[0].id as string;
const edges = async (sql: string, params: unknown[] = []) => (await c.sql(sql, params)).rows;

describe('the context graph', () => {
  let th: string, run1: string, run2: string;
  beforeAll(async () => {
    th = await c.startThread(SUPER_AGENT);
    run1 = await turn(th, 'who owns billing? write it down', [
      { name: 'remember', args: { subject: 'Billing Service', predicate: 'owner', value: 'payments team' } },
      { name: 'run_python', args: { code: "open('notes/billing.md', 'w').write('# Billing\\nOwned by payments.')" } },
    ]);
    run2 = await turn(th, 'billing moved to the platform team', [
      { name: 'remember', args: { subject: 'billing  service', predicate: 'owner', value: 'platform team' } },
    ]);
  }, 300000);

  it('records what happened: the conversation, its runs, their steps, the tools they called and the files they wrote', async () => {
    const r1 = await node('run', run1);
    const out = await edges(`SELECT rel, kind, name FROM memory.neighbors($1, 1) ORDER BY rel, name`, [r1]);
    expect([...new Set(out.map((r: any) => `${r.rel}:${r.kind}`))].sort()).toEqual(['in_thread:thread', 'informed_by:decision', 'step_of:step']);   // decisions name the run's goal as informing them
    const file = await node('file', `${th}:outputs/notes/billing.md`);
    expect(file).toBeTruthy();
    const wrote = await edges(`SELECT n.name AS step, (SELECT name FROM memory.nodes WHERE node_id = e.dst) AS file, e.source_run_id
      FROM memory.edges e JOIN memory.nodes n ON n.node_id = e.src WHERE e.rel = 'wrote' AND e.dst = $1`, [file]);
    expect(wrote).toEqual([{ step: expect.stringMatching(/^run_python \(step \d+\)$/), file: 'outputs/notes/billing.md', source_run_id: run1 }]);
    const tool = await edges(`SELECT rel, kind, name FROM memory.neighbors($1, 2, ARRAY['step_of', 'called']) WHERE kind = 'tool' ORDER BY name`, [r1]);
    expect(tool.map((t: any) => t.name)).toEqual(['remember', 'run_python']);
  });

  it('connects what was learned: one entity however it was written, its facts, and the newest value holding', async () => {
    const billing = await node('entity', 'BILLING service');   // "Billing Service" and "billing  service" are one entity
    const now = await edges(`SELECT rel, name, depth FROM memory.neighbors($1, 1, ARRAY['owner'])`, [billing]);
    expect(now).toEqual([{ rel: 'owner', name: 'platform team', depth: 1 }]);
    // the superseded value is history: still there as of before the change
    const facts0 = await edges(`SELECT object, valid_to IS NULL AS holds FROM memory.facts ORDER BY valid_from`);
    expect(facts0).toEqual([{ object: 'payments team', holds: false }, { object: 'platform team', holds: true }]);   // superseded, though written differently
    const changed = (await edges(`SELECT valid_to FROM memory.edges WHERE rel = 'owner' AND valid_to IS NOT NULL`))[0].valid_to;
    const before = await edges(`SELECT name FROM memory.neighbors($1, 1, ARRAY['owner'], 'both', $2::timestamptz - interval '1 millisecond')`, [billing, changed]);
    expect(before).toEqual([{ name: 'payments team' }]);
    const facts = await edges(`SELECT name FROM memory.neighbors($1, 1, ARRAY['about']) ORDER BY name`, [billing]);
    expect(facts.map((f: any) => f.name)).toEqual(['billing  service owner platform team']);
  });

  it('lineage: where something came from, back to the conversation', async () => {
    const file = await node('file', `${th}:outputs/notes/billing.md`);
    const up = await edges(`SELECT depth, rel, kind FROM memory.lineage($1)`, [file]);
    expect(up.map((u: any) => `${u.depth}:${u.rel ?? '-'}:${u.kind}`)).toEqual(['0:-:file', '1:wrote:step', '2:step_of:run', '3:in_thread:thread']);
    const platform = await node('entity', 'platform team');
    const fromEntity = await edges(`SELECT kind FROM memory.lineage($1)`, [await node('entity', 'billing service')]);
    expect(fromEntity.map((u: any) => u.kind)).toEqual(expect.arrayContaining(['entity', 'fact', 'step', 'run', 'thread']));
    expect(platform).toBeTruthy();
  });

  it('path: how two things are connected', async () => {
    // the note and the fact learned in the same run: the run's two steps
    const oldFact = (await edges(`SELECT fact_id FROM memory.facts WHERE object = '"payments team"'`))[0].fact_id;
    const hops = await edges(`SELECT rel, src_name, dst_name FROM memory.path($1, $2)`, [await node('file', `${th}:outputs/notes/billing.md`), await node('fact', oldFact)]);
    // four hops: the step that wrote it, then through its run (or a decision informed by both steps), to the step that asserted the fact
    expect(hops.map((h: any) => h.rel)).toEqual([...['wrote'], ...[expect.stringMatching(/^(step_of|informed_by)$/), expect.stringMatching(/^(step_of|informed_by)$/)], 'asserted']);
    // a superseded claim doesn't connect things any more: the old owner isn't reachable from the service now
    expect(await edges(`SELECT * FROM memory.path($1, $2, 2)`, [await node('entity', 'billing service'), await node('entity', 'payments team')])).toEqual([]);
  });

  it('tools are shown but not walked through: two runs calling run_python aren\'t related by it', async () => {
    const other = await c.startThread(SUPER_AGENT);
    await turn(other, 'unrelated', [{ name: 'run_python', args: { code: '1 + 1' } }]);
    const tool = await node('tool', 'run_python');
    const fromRun = await edges(`SELECT DISTINCT kind, ref FROM memory.neighbors($1, 4) WHERE kind = 'thread'`, [await node('run', run1)]);
    expect(fromRun.map((r: any) => r.ref)).toEqual([th]);
    expect((await edges(`SELECT count(*)::int AS n FROM memory.neighbors($1, 1, ARRAY['called'])`, [tool]))[0].n).toBeGreaterThanOrEqual(2);
  }, 120000);

  it('backfill rebuilds the graph from what was recorded', async () => {
    const count = async () => (await edges(`SELECT (SELECT count(*) FROM memory.nodes)::int AS n, (SELECT count(*) FROM memory.edges WHERE valid_to IS NULL)::int AS e`))[0];
    const before = await count();
    await c.sql(`DELETE FROM memory.nodes`);
    await c.sql(`SELECT memory.graph_backfill()`);
    expect(await count()).toEqual(before);
  });
});

describe('who sees what', () => {
  let c2: AgentSQL;
  const as = async (who: string | null) => { await c2.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
  beforeAll(async () => {
    c2 = await AgentSQL.open('pglite');
    await c2.createModel('scripted', 'scripted');
    await c2.sql(`SELECT agentsql.set_security_mode('enforced')`);
    for (const p of ['alice', 'bob']) await c2.sql(`SELECT agentsql.create_principal($1)`, [p]);
    await c2.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
    await c2.createTool({ name: 'lookup', kind: 'sql', description: 'x', body: `SELECT 'ok' AS v` });
    await c2.createAgent({ name: 'helper', model: 'scripted', tools: ['lookup'], instructions: 'x' });
    await c2.grant('EXECUTE', { kind: 'tool', name: 'lookup' }, 'PUBLIC');
    await c2.grant('INVOKE', { kind: 'agent', name: 'helper' }, 'alice');
  }, 120000);
  afterAll(async () => { await c2?.close(); });

  it('the graph shows a run and its steps only to those who may see its trace', async () => {
    await as('alice');
    const runId = await c2.run('helper', { q: 'x' });
    const ex = new Executor({ db: c2.db, id: 'x', model: new ScriptedModel({ helper: (s: any) => s.done('lookup') ? { final: { answer: 'ok' } } : { toolCalls: [{ name: 'lookup', args: {} }] } }) as any });
    await as(null); await ex.runUntilIdle(60000); await ex.stop();
    const look = async (who: string) => {
      await as(who);
      const run = (await c2.sql(`SELECT memory.graph_node('run', $1) AS id`, [runId])).rows[0].id;
      const tool = (await c2.sql(`SELECT memory.graph_node('tool', 'lookup') AS id`)).rows[0].id;
      const fromTool = tool ? (await c2.sql(`SELECT kind FROM memory.neighbors($1, 1)`, [tool])).rows.map((r: any) => r.kind) : null;
      const found = (await c2.sql(`SELECT kind FROM memory.graph_search('helper')`)).rows.map((r: any) => r.kind);
      await as(null);
      return { run: !!run, fromTool, found };
    };
    expect(await look('alice')).toEqual({ run: true, fromTool: ['step'], found: ['run'] });
    expect(await look('bob')).toEqual({ run: false, fromTool: [], found: [] });   // the tool is there; who called it isn't
  }, 120000);

  it("a fact is kept only for yourself: nobody keeps or shares one as someone else's", async () => {
    await as('alice');
    await expect(c2.sql(`SELECT memory.require_owner('alice', NULL)`)).resolves.toBeTruthy();
    await expect(c2.sql(`SELECT memory.require_owner('bob', NULL)`)).rejects.toThrow(/only for yourself or a group you're in, not for bob/);
    // nor look through someone else's eyes
    await expect(c2.sql(`SELECT * FROM memory.context('x', NULL, NULL, NULL, 5, 2, 20, NULL, 'bob')`)).rejects.toThrow();
    await as(null);
  });
});
