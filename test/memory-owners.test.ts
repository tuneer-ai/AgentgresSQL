// Personal and shared memory (docs/design/07-memory.md §8b, 19-context-graph.md §11): what an agent remembers is the
// person's own unless it's about the work and marked shared; what extraction noticed in someone's conversation is
// theirs; each person sees what's shared and their own, in recall, memory.context, the graph and Studio; sharing
// moves something personal into what everyone sees.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { QUERIES } from '../src/studio.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

let c: AgentSQL; let me: string;
beforeAll(async () => {
  c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' });
  me = (await c.sql(`SELECT agentsql.principal() AS p`)).rows[0].p;
}, 120000);
afterAll(async () => { await c?.close(); });
const rows = async (sql: string, p: unknown[] = []) => (await c.sql(sql, p)).rows;
/** SQL as another person (outside any run) */
async function as<T>(who: string, f: () => Promise<T>): Promise<T> {
  await c.sql(`SET agentsql.principal TO '${who}'`);
  try { return await f(); } finally { await c.sql(`RESET agentsql.principal`); }
}
const lines = async (q: string, who?: string) => {
  const get = async () => (await rows(`SELECT line FROM memory.context($1, NULL, NULL, 'super_memory')`, [q])).map((r: any) => r.line.replace(/ \((since|noticed)[^)]*\)$/, (m: string) => m.includes('yours') ? ' (yours)' : m.includes('noticed') ? ' (noticed)' : ''));
  return who ? as(who, get) : get();
};

/** A Pingu message from `who` (default: this session's person): tool calls, then an answer; extraction answers with `extract`. */
async function say(text: string, calls: { name: string; args: any }[], who?: string, extract?: any) {
  const th = await c.startThread(SUPER_AGENT);
  const model = new ScriptedModel({ [SUPER_AGENT]: { act: (s: any) => {
    const done = s.steps.filter((x: any) => x.kind === 'tool');
    return done.length < calls.length ? { toolCalls: [calls[done.length]] } : { final: { answer: 'ok' } };
  }, extract_graph: extract ? () => extract : undefined } } as any);
  await c.sendMessage(th, text);
  if (who) await c.sql(`UPDATE agentsql.runs SET invoker = $2 WHERE thread_id = $1`, [th, who]);
  const ex = new Executor({ db: c.db, id: 'x', model });
  await ex.runUntilIdle(120000); await ex.extractGraph(5); await ex.stop();
  const run = (await rows(`SELECT run_id FROM agentsql.runs WHERE thread_id = $1`, [th]))[0].run_id;
  return (await rows(`SELECT result, error FROM agentsql.steps WHERE run_id = $1 AND kind = 'tool' ORDER BY seq`, [run]))
    .map((r: any) => r.error ? { error: r.error.message ?? r.error } : r.result);
}

describe('personal and shared memory', () => {
  it("remember keeps a fact as the person's own unless it's shared: each sees what's shared and their own", async () => {
    await say('note these', [
      { name: 'remember', args: { subject: 'Project Falcon', predicate: 'deadline', value: 'March' } },                       // personal (default)
      { name: 'remember', args: { subject: 'Billing Service', predicate: 'owner', value: 'Platform team', shared: true } },  // about the work
    ]);
    expect(await lines('project falcon and billing service')).toEqual(expect.arrayContaining(['Project Falcon — deadline: March (yours)', 'Billing Service — owner: Platform team']));
    expect(await lines('project falcon and billing service', 'bob')).toEqual(['Billing Service — owner: Platform team']);
    // bob's own note on the same subject and predicate doesn't replace the shared fact, or mine
    await say('note mine', [{ name: 'remember', args: { subject: 'Billing Service', predicate: 'owner', value: 'Finance' } }], 'bob');
    expect(await lines('billing service', 'bob')).toEqual(expect.arrayContaining(['Billing Service — owner: Finance (yours)', 'Billing Service — owner: Platform team']));
    expect(await lines('billing service')).toEqual(['Billing Service — owner: Platform team']);
    // recall, as each person
    const r = (await say('what is falcon?', [{ name: 'recall', args: { question: 'Project Falcon', subject: 'Project Falcon' } }], 'bob'))[0][0].memory;
    expect(r.facts).toEqual([]);
    const mine = (await say('what is falcon?', [{ name: 'recall', args: { question: 'Project Falcon', subject: 'Project Falcon' } }]))[0][0].memory;
    expect(mine.facts).toEqual([expect.objectContaining({ subject: 'Project Falcon', value: 'March', seen_by: 'only this person' })]);
  }, 240000);

  it('what extraction notices in a conversation is that person\'s: nobody else sees the link or even the name', async () => {
    await say('Falcon depends on the Acme deal', [], undefined, { entities: [{ name: 'Acme deal', sources: ['goal'] }],
      relations: [{ subject: 'Project Falcon', relation: 'depends on', object: 'Acme deal', source: 'goal' }] });
    expect((await rows(`SELECT DISTINCT owner FROM memory.edges WHERE props->>'method' = 'extraction'`)).map((x: any) => x.owner)).toEqual([me]);
    expect(await lines('project falcon')).toEqual(expect.arrayContaining(['Project Falcon — depends on: Acme deal (noticed)']));
    expect(await lines('project falcon', 'bob')).toEqual([]);
    // the graph: bob can't find the names, or reach them
    const acme = (await rows(`SELECT memory.graph_node('entity', 'acme deal') AS id`))[0].id;
    expect((await rows(`SELECT count(*)::int AS n FROM memory.graph_search('acme', NULL, 10)`))[0].n).toBe(1);
    expect(await as('bob', async () => (await rows(`SELECT count(*)::int AS n FROM memory.graph_search('acme', NULL, 10)`))[0].n)).toBe(0);
    expect(await as('bob', async () => (await rows(`SELECT count(*)::int AS n FROM memory.graph_view($1, 2)`, [acme]))[0].n)).toBe(0);
    expect(await as('bob', async () => (await rows(`SELECT count(*)::int AS n FROM memory.neighbors(memory.graph_node('entity', 'project falcon'), 2)`))[0].n)).toBe(0);
    // Studio's memory page: bob sees the shared fact and his own, never mine
    const ctx = { client: c, opts: {} } as any;
    const bobs = await as('bob', () => QUERIES.memory_facts({ scope: 'super_memory' }, ctx)) as any[];
    expect(bobs.map((f) => `${f.subject}|${f.object}|${f.personal}`).sort()).toEqual(['Billing Service|Finance|true', 'Billing Service|Platform team|false']);
  }, 180000);

  it('sharing makes it everyone\'s: a fact (from Pingu, once the person agrees, or Studio), and a noticed link', async () => {
    const r = await say('yes, share the falcon deadline', [{ name: 'share_memory', args: { subject: 'project falcon', predicate: 'deadline' } }]);
    expect(r[0][0].result).toEqual({ shared: 'Project Falcon — deadline: March', seen_by: 'everyone who uses this agent' });
    expect(await lines('project falcon', 'bob')).toEqual(['Project Falcon — deadline: March']);
    const edge = (await rows(`SELECT edge_id FROM memory.edges WHERE rel = 'depends_on' AND props->>'method' = 'extraction'`))[0].edge_id;
    await (await import('../src/studio.js')).ACTIONS.share_edge({ edge_id: edge }, { client: c, opts: {} } as any);
    expect(await lines('project falcon', 'bob')).toEqual(expect.arrayContaining(['Project Falcon — depends on: Acme deal (noticed)']));
  }, 180000);

  it('what someone says about themselves stays theirs and can\'t be shared', async () => {
    await say('I am Mahesh', [{ name: 'remember_about_user', args: { what: 'name', value: 'Mahesh' } }]);
    const r = await say('share my name', [{ name: 'share_memory', args: { subject: 'me', predicate: 'name' } }]);
    expect(r[0].error).toMatch(/stays theirs/);
    expect(await lines('who am I? me')).toEqual([]);   // "me" is too short a name to seed context; the profile is shown separately
    expect((await rows(`SELECT owner FROM memory.facts WHERE subject = 'me'`)).map((x: any) => x.owner)).toEqual([me]);
  }, 120000);

  it('two names are linked only when that shows nobody anything new', async () => {
    const id = async (n: string) => (await rows(`SELECT node_id AS id FROM memory.nodes WHERE kind = 'entity' AND ref = $1`, [n]))[0].id;   // graph_node would hide bob's
    // Billing Service and Project Falcon have shared facts; Finance is only bob's (his note on the owner); Mahesh only mine
    expect((await rows(`SELECT memory.link_owner($1, $2) AS o`, [await id('billing service'), await id('project falcon')]))[0].o).toBeNull();
    expect((await rows(`SELECT memory.link_owner($1, $2) AS o`, [await id('finance'), await id('billing service')]))[0].o).toBe('bob');
    expect((await rows(`SELECT memory.link_owner($1, $2) AS o`, [await id('finance'), await id('mahesh')]))[0].o).toBe('*');
  });
});
