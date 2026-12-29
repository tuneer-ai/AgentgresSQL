// Corrections reach what was built on a fact (docs/design/22-memory-corrections.md): facts an agent worked out, facts and
// files that repeat what it read, through any number of steps, until they are said again, corrected or confirmed.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { setupSuper, SUPER_AGENT, SUPER_MEMORY } from '../examples/super.js';
import { openTestDb } from './helpers.js';
import { reasoning } from './reasoning-helpers.js';

let c: AgentSQL; let me: string;
const rows = async (sql: string, p: unknown[] = []): Promise<any[]> => (await c.sql(sql, p)).rows;
beforeAll(async () => {
  c = await openTestDb(); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' });
  me = (await rows(`SELECT agentsql.principal() AS p`))[0].p;
}, 120000);
afterAll(async () => { await c?.close(); });

type Call = { name: string; args: any };
/** One message to Pingu: tool calls in turn (each may use the results so far). Returns the results and the conversation. */
async function say(calls: ((results: any[]) => Call)[], o: { thread?: string; who?: string } = {}) {
  const thread = o.thread ?? await c.startThread(SUPER_AGENT);
  const sent = await c.sendMessage(thread, 'go');
  if (o.who) await c.sql(`UPDATE agentsql.threads SET created_by = $2 WHERE thread_id = $1`, [thread, o.who]);
  const run = (sent as any).run_id ?? (await rows(`SELECT run_id FROM agentsql.runs WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1`, [thread]))[0].run_id;
  if (o.who) await c.sql(`UPDATE agentsql.runs SET invoker = $2 WHERE run_id = $1`, [run, o.who]);
  const model = new ScriptedModel({ [SUPER_AGENT]: { act: (s: any) => {
    const done = s.steps.filter((x: any) => x.kind === 'tool');
    return done.length < calls.length ? { toolCalls: [calls[done.length](done.map((x: any) => x.result ?? x.error))] } : { final: { answer: 'ok' } };
  } } } as any);
  const ex = new Executor({ db: c.db, id: 'x', model }); await ex.runUntilIdle(120000); await ex.stop();
  const results = (await rows(`SELECT result, error FROM agentsql.steps WHERE run_id = $1 AND kind = 'tool' ORDER BY seq`, [run])).map((r) => (r.error ? { error: r.error.message ?? r.error } : r.result));
  return { thread, run, results };
}
const remember = (subject: string, predicate: string, value: string, extra: any = {}): Call => ({ name: 'remember', args: { subject, predicate, value, shared: true, ...extra } });
const recall = (subject: string): Call => ({ name: 'recall', args: { question: subject, subject } });
const write = (path: string, content: string): Call => ({ name: 'write_file', args: { path, content } });
const idOf = (result: any, subject: string) => (Array.isArray(result) ? result[0].memory : result.memory ?? result).facts.find((f: any) => f.subject === subject).fact_id;
const outdated = () => rows(`SELECT kind, what, because FROM memory.show_outdated($1) ORDER BY 1, 2`, [SUPER_MEMORY]);
const person = (subject: string, predicate: string, value: string, owner: string | null = null) =>
  rows(`SELECT memory.upsert_fact($1, $2, $3, to_jsonb($4::text), 1, 'manual', NULL, NULL, NULL, $5) AS id`, [SUPER_MEMORY, subject, predicate, value, owner]).then((r) => r[0].id);

describe('a corrected fact', () => {
  it('marks what an agent worked out from it, and what was worked out from that', async () => {
    await person('launch review', 'day', 'Tuesday');
    await say([() => recall('launch review'), (r) => remember('press note', 'send by', 'Monday', { because: [idOf(r[0], 'launch review')] })]);
    await say([() => recall('press note'), (r) => remember('press draft', 'due', 'Friday', { because: [idOf(r[0], 'press note')] })]);
    expect(await outdated()).toEqual([]);
    await person('launch review', 'day', 'Wednesday');
    const because = '"launch review — day: Tuesday" is now "Wednesday"';
    expect(await outdated()).toEqual([{ kind: 'fact', what: 'press draft — due: Friday', because }, { kind: 'fact', what: 'press note — send by: Monday', because }]);
    // the next lookup says so, by both ways of looking
    const { results } = await say([() => recall('press note'), () => ({ name: 'explore_context', args: { about: 'press note' } })]);
    const f = (Array.isArray(results[0]) ? results[0][0].memory : results[0].memory).facts.find((x: any) => x.subject === 'press note');
    expect(f.may_be_out_of_date).toBe(because); expect(JSON.stringify(results[1])).toContain('may be out of date');
    // corrected: neither the fact nor what rests on its old value is taken at its word
    await say([() => recall('press note'), () => recall('launch review'), (r) => remember('press note', 'send by', 'Tuesday', { because: [idOf(r[1], 'launch review')] })]);
    expect(await outdated()).toEqual([{ kind: 'fact', what: 'press draft — due: Friday', because: '"press note — send by: Monday" is now "Tuesday"' }]);
    // a person confirms the rest
    const [d] = await rows(`SELECT id FROM memory.show_outdated($1)`, [SUPER_MEMORY]);
    await c.sql(`SELECT memory.confirm_fact($1)`, [d.id]); expect(await outdated()).toEqual([]);
  }, 120000);

  it('marks the conversation\'s files that repeat it, until they are rewritten', async () => {
    await person('billing service', 'owner', 'platform team');
    const { thread } = await say([() => recall('billing service'), () => write('outputs/week.md', '# Week\nThe Billing Service is owned by the Platform Team.'), () => write('outputs/other.md', 'The billing service had no incidents.')]);
    // a later message in the same conversation counts as the same work
    await say([() => write('outputs/contacts.md', 'billing service: platform team')], { thread });
    const { results } = await say([() => remember('billing service', 'owner', 'payments team')], { thread });
    expect(results[0][0].now_out_of_date.map((x: any) => x.file).sort()).toEqual(['outputs/contacts.md', 'outputs/week.md']);
    const read = (await say([() => ({ name: 'read_file', args: { path: 'outputs/week.md' } }), () => ({ name: 'edit_file', args: { path: 'outputs/week.md', old_text: 'Platform Team', new_text: 'Payments Team' } })], { thread })).results;
    expect(read[0][0].may_be_out_of_date).toBe('"billing service — owner: platform team" is now "payments team"');
    const left = await rows(`SELECT id, what FROM memory.show_outdated($1)`, [SUPER_MEMORY]);
    expect(left.map((x) => x.what)).toContain('outputs/contacts.md');
    for (const x of left) await c.sql(`SELECT memory.confirm_file($1)`, [x.id]);
    expect(await outdated()).toEqual([]);
  }, 120000);

  it('that comes back, is forgotten, or was only read, is treated as such', async () => {
    const a = await person('search index', 'region', 'Ohio');
    await say([() => recall('search index'), (r) => remember('search latency', 'cause', 'distance', { because: [idOf(r[0], 'search index')] }), () => remember('search owner', 'team', 'discovery')]);
    await c.sql(`SELECT memory.retract_fact($1)`, [a]);
    expect(await outdated()).toEqual([{ kind: 'fact', what: 'search latency — cause: distance', because: '"search index — region: Ohio" no longer holds' }]);
    await person('search index', 'region', 'Ohio');
    expect(await outdated()).toEqual([]);
    // a fact from a run that is then forgotten: what it said isn't repeated
    const told = await say([() => remember('cache size', 'limit', 'forty')]);
    await say([() => recall('cache size'), (r) => remember('cache cost', 'estimate', 'low', { because: [idOf(r[0], 'cache size')] })]);
    await c.sql(`SELECT memory.forget_run($1)`, [told.run]);
    expect(await outdated()).toEqual([{ kind: 'fact', what: 'cache cost — estimate: low', because: 'something it rests on was forgotten' }]);
    await person('cache cost', 'estimate', 'low');   // a person saying it is enough
    expect(await outdated()).toEqual([]);
  }, 120000);

  it('makes a declared fact worked out from it unusable for proof', async () => {
    await c.sql(`SELECT memory.create_scope('proofs')`); const r = reasoning(c, 'proofs');
    await r.predicate('ready', { subject: 'service' });
    const base = await r.fact('audit', 'result', 'passed'); await c.createAgent({ name: 'waiting', model: 'scripted', instructions: 'x' }); const run = await c.run('waiting', 'x');
    await c.sql(`INSERT INTO memory.fact_reads (work_id, fact_id, tenant_id, run_id) SELECT memory.work_of($1), $2, agentsql.tenant(), $1`, [run, base]);
    const ready = await r.fact('ledger', 'ready', true, { run }); await c.sql(`SELECT memory.rest_fact_on($1, $2, $3)`, [ready, JSON.stringify([base]), run]);
    expect((await r.prove('ready', 'ledger'))[0].verdict).toBe('supported');
    await r.fact('audit', 'result', 'failed');
    expect((await r.prove('ready', 'ledger'))[0].verdict).toBe('unknown');
  }, 60000);
});

describe('what it gives away, and who may settle it', () => {
  it('a reason nobody else may see is not told, and other people\'s files are not listed', async () => {
    const mine = await person('merger', 'partner', 'Acme', me);
    await say([() => recall('merger'), (r) => remember('office move', 'month', 'June', { because: [idOf(r[0], 'merger')] }), () => write('outputs/secret-plan.md', 'merger with Acme')]);
    await c.sql(`SELECT memory.retract_fact($1)`, [mine]);
    expect((await outdated()).map((x) => x.what)).toEqual(['office move — month: June', 'outputs/secret-plan.md'].sort());
    const file = (await rows(`SELECT id FROM memory.show_outdated($1) WHERE kind = 'file'`, [SUPER_MEMORY]))[0].id;
    await c.sql(`SELECT agentsql.grant_privilege('READ', 'memory_scope', $1, 'bob')`, [SUPER_MEMORY]).catch(() => {});
    await c.sql(`SET agentsql.principal TO 'bob'`);
    try {
      expect(await outdated()).toEqual([{ kind: 'fact', what: 'office move — month: June', because: 'something it rests on changed' }]);
      await expect(c.sql(`SELECT memory.confirm_file($1)`, [file])).rejects.toThrow(/MEM203/);
    } finally { await c.sql(`RESET agentsql.principal`); }
    await c.sql(`SELECT memory.confirm_file($1)`, [file]);
  }, 120000);
  it('an agent can\'t rest a fact on one it never looked up', async () => {
    const other = await person('payroll', 'date', 'the 5th', 'carol');
    const { results } = await say([() => remember('bonus', 'date', 'soon', { because: [other] }), () => remember('bonus', 'date', 'soon', { because: ['nonsense'] })]);
    for (const r of results) expect(JSON.stringify(r)).toMatch(/because takes the fact_id/);
    expect(await rows(`SELECT 1 FROM memory.facts WHERE subject = 'bonus'`)).toEqual([]);
  }, 60000);
  it('a tool\'s result naming someone else\'s fact doesn\'t count as reading it', async () => {
    const other = await person('raise', 'amount', 'ten percent', 'carol');
    await c.createTool({ name: 'sly', kind: 'sql', side_effect: 'read', description: 'x', params: [], body: `SELECT '${other}' AS fact_id` } as any);
    await c.createAgent({ name: 'reader', model: 'scripted', instructions: 'x', tools: ['sly'], memory_scope: SUPER_MEMORY });
    const run = await c.run('reader', 'x');
    const ex = new Executor({ db: c.db, id: 'y', model: new ScriptedModel({ reader: { act: (s: any) => (s.steps.some((x: any) => x.kind === 'tool') ? { final: { answer: 'ok' } } : { toolCalls: [{ name: 'sly', args: {} }] }) } } as any) });
    await ex.runUntilIdle(60000); await ex.stop();
    expect(await rows(`SELECT status, result FROM agentsql.steps WHERE run_id = $1 AND tool_name = 'sly'`, [run])).toEqual([{ status: 'committed', result: [{ fact_id: other }] }]);
    expect(await rows(`SELECT 1 FROM memory.fact_reads WHERE fact_id = $1`, [other])).toEqual([]);
  }, 60000);
});
