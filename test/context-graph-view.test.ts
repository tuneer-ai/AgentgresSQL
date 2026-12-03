// The context graph's knowledge view (docs/design/19-context-graph.md §10): what agents know and made, with steps
// folded into their runs and no tools, decisions or "informed by" lines; where it centers; labels people can read;
// and where to start.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { QUERIES } from '../src/studio.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

let c: AgentSQL; let th: string; let run: string;
const rows = async (sql: string, p: unknown[] = []) => (await c.sql(sql, p)).rows;
const node = async (kind: string, ref: string) => (await rows(`SELECT memory.graph_node($1, $2) AS id`, [kind, ref]))[0].id as string;

beforeAll(async () => {
  c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' });
  th = await c.startThread(SUPER_AGENT);
  const calls = [
    { name: 'update_plan', args: { items: [{ task: 'Note how billing works', status: 'in_progress' }] } },
    { name: 'remember', args: { subject: 'Billing Service', predicate: 'owner', value: 'platform team' } },
    { name: 'remember', args: { subject: 'Billing Service', predicate: 'depends on', value: 'Ledger DB' } },
    { name: 'read_file', args: { path: 'nothing.md' } },
    { name: 'write_file', args: { path: 'notes/billing.md', content: 'Billing Service is owned by the platform team.' } },
  ];
  const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
    const done = s.steps.filter((x: any) => x.kind === 'tool');
    return done.length < calls.length ? { toolCalls: [calls[done.length]] } : { final: { answer: 'Noted.' } };
  } } as any);
  const ex = new Executor({ db: c.db, id: 'x', model });
  await c.sendMessage(th, 'Write down how billing works'); await ex.runUntilIdle(120000); await ex.extractGraph(5); await ex.stop();
  run = (await rows(`SELECT run_id FROM agentsql.runs WHERE thread_id = $1`, [th]))[0].run_id;
}, 180000);
afterAll(async () => { await c?.close(); });

describe('the knowledge view', () => {
  it('around a run: its conversation, the file it made and what it learned about; no steps, tools or decisions', async () => {
    const v = await rows(`SELECT depth, rel, kind, name FROM memory.graph_view($1, 1) ORDER BY rel, name`, [await node('run', run)]);
    expect(v.map((r: any) => `${r.rel}:${r.kind}:${r.name}`)).toEqual([
      'in_thread:thread:conversation with super_agent', 'learned:entity:Billing Service', 'made:file:outputs/notes/billing.md']);
    // a step of the run centers on the run; a fact on its subject
    const step = (await rows(`SELECT memory.graph_node('step', step_id::text) AS id FROM agentsql.steps WHERE run_id = $1 AND tool_name = 'read_file'`, [run]))[0].id;
    expect((await rows(`SELECT memory.view_center($1) AS id`, [step]))[0].id).toBe(await node('run', run));
    const fact = (await rows(`SELECT fact_id FROM memory.facts WHERE predicate = 'owner'`))[0].fact_id;
    expect((await rows(`SELECT memory.view_center($1) AS id`, [await node('fact', fact)]))[0].id).toBe(await node('entity', 'billing service'));
    expect((await rows(`SELECT memory.view_center($1) AS id`, [await node('tool', 'run_python')]))[0].id).toBeNull();
  });

  it('around an entity, two deep: what it relates to (arrows from subject to object), and the run that learned it, labeled by its goal', async () => {
    const v = await rows(`SELECT depth, rel, kind, name, src = $1 AS out FROM memory.graph_view($1, 2) ORDER BY depth, rel, name`, [await node('entity', 'billing service')]);
    expect(v.map((r: any) => `${r.depth}:${r.rel}:${r.kind}:${r.name}:${r.out ? 'out' : 'in'}`)).toEqual([
      '1:depends_on:entity:Ledger DB:out', '1:learned:run:“Write down how billing works”:in', '1:owner:entity:platform team:out',
      '2:in_thread:thread:conversation with super_agent:in', '2:made:file:outputs/notes/billing.md:in']);   // from the run, not the entity
  });

  it('decisions say what they acted on; the activity view leaves out "informed by"', async () => {
    const names = (await rows(`SELECT name FROM memory.nodes WHERE kind = 'decision' ORDER BY name`)).map((r: any) => r.name);
    expect(names).toEqual(expect.arrayContaining(['wrote outputs/notes/billing.md', 'remembered Billing Service — owner', 'changed its plan', 'gave its answer']));
    const all = await rows(`SELECT DISTINCT rel FROM memory.neighbors($1, 2) ORDER BY rel`, [await node('run', run)]);
    const less = await rows(`SELECT DISTINCT rel FROM memory.neighbors($1, 2, NULL, 'both', NULL, 200, ARRAY['informed_by']) ORDER BY rel`, [await node('run', run)]);
    expect(all.map((r: any) => r.rel)).toContain('informed_by');
    expect(less.map((r: any) => r.rel)).not.toContain('informed_by');
  });

  it('Studio: knowledge by default, centered for a step, activity on request; where to start', async () => {
    const ctx = { client: c, opts: {} } as any;
    const step = (await rows(`SELECT step_id FROM agentsql.steps WHERE run_id = $1 AND tool_name = 'write_file'`, [run]))[0].step_id;
    const k = await QUERIES.graph_node({ kind: 'step', ref: step, depth: '1' }, ctx) as any;
    expect(k.view).toBe('knowledge');
    expect(k.center).toMatchObject({ kind: 'run', name: '“Write down how billing works”' });
    expect(k.neighbors.map((n: any) => n.kind).sort()).toEqual(['entity', 'file', 'thread']);
    expect(k.why[0].decision).toBe('wrote outputs/notes/billing.md');
    const a = await QUERIES.graph_node({ kind: 'step', ref: step, depth: '1', view: 'activity' }, ctx) as any;
    expect(a.view).toBe('activity');
    expect(a.neighbors.map((n: any) => n.rel)).not.toContain('informed_by');
    const t = await QUERIES.graph_node({ kind: 'tool', ref: 'write_file' }, ctx) as any;
    expect(t.view).toBe('activity');   // a tool has only the activity view
    const o = await QUERIES.graph_overview({}, ctx) as any;
    expect(o.entities[0]).toMatchObject({ name: 'Billing Service' });
    expect(o.facts.map((f: any) => f.line)).toEqual(expect.arrayContaining(['Billing Service — owner: platform team', 'Billing Service — depends on: Ledger DB']));
    expect(o.facts[0].node_id).toBe(await node('entity', 'billing service'));
    expect(o.files.map((f: any) => f.name)).toEqual(['outputs/notes/billing.md']);
  });
});
