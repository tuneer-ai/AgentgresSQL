// Group memory (docs/design/07-memory.md §8b): a fact or link can belong to a group, and each person sees what's
// shared, their own, and their groups'. Groups come from agentsql.principal_groups (none in AgentSQL itself; a
// directory's with agentsql-managed): here a small table stands in for the directory.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, turnMessages } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

let c: AgentSQL; let me: string;
beforeAll(async () => {
  c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' });
  me = (await c.sql(`SELECT agentsql.principal() AS p`)).rows[0].p;
  await c.sql(`CREATE TABLE public.test_groups (principal text, grp text)`);
  await c.sql(`INSERT INTO public.test_groups VALUES ($1, 'platform'), ('bob', 'platform'), ('dana', 'finance')`, [me]);
  await c.sql(`CREATE OR REPLACE FUNCTION agentsql.principal_groups(p_tenant text, p_principal text) RETURNS text[] LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(grp ORDER BY grp), '{}') FROM public.test_groups WHERE principal = p_principal $$`);
}, 120000);
afterAll(async () => { await c?.close(); });
const rows = async (sql: string, p: unknown[] = []) => (await c.sql(sql, p)).rows;
async function as<T>(who: string, f: () => Promise<T>): Promise<T> {
  await c.sql(`SET agentsql.principal TO '${who}'`);
  try { return await f(); } finally { await c.sql(`RESET agentsql.principal`); }
}
const lines = async (q: string, who?: string) => {
  const get = async () => (await rows(`SELECT line FROM memory.context($1, NULL, NULL, 'super_memory')`, [q])).map((r: any) => r.line.replace(/ \(since \d{4}-\d\d-\d\d(, ([^)]*))?\)$/, (_m: string, _a: string, who: string) => who ? ` (${who})` : ''));
  return who ? as(who, get) : get();
};

/** A Pingu message from `who` (default: this session's person). Returns the first message the model saw and each call's result. */
async function say(text: string, calls: { name: string; args: any }[], who?: string) {
  const th = await c.startThread(SUPER_AGENT);
  const seen: string[] = [];
  const inner = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
    const done = s.steps.filter((x: any) => x.kind === 'tool');
    return done.length < calls.length ? { toolCalls: [calls[done.length]] } : { final: { answer: 'ok' } };
  } } as any);
  const model = { call: (ctx: any) => { const m0 = turnMessages(ctx)[0].content as any; seen.push(typeof m0 === 'string' ? m0 : m0.map((x: any) => x.text ?? '').join('')); return inner.call(ctx); },
    complete: (...a: any[]) => (inner as any).complete(...a) };
  await c.sendMessage(th, text);
  if (who) await c.sql(`UPDATE agentsql.runs SET invoker = $2 WHERE thread_id = $1`, [th, who]);
  const ex = new Executor({ db: c.db, id: 'x', model: model as any });
  await ex.runUntilIdle(120000); await ex.stop();
  const run = (await rows(`SELECT run_id FROM agentsql.runs WHERE thread_id = $1`, [th]))[0].run_id;
  const results = (await rows(`SELECT result, error FROM agentsql.steps WHERE run_id = $1 AND kind = 'tool' ORDER BY seq`, [run]))
    .map((r: any) => r.error ? { error: r.error.message ?? r.error } : r.result);
  return { first: seen[0] ?? '', results };
}

describe('group memory', () => {
  it("a fact kept for a group: its members see it, labelled; nobody else does; only members may keep one", async () => {
    const r = await say('note our on-call', [
      { name: 'remember', args: { subject: 'Billing Service', predicate: 'on call', value: 'Arjun', group: 'platform' } },
      { name: 'remember', args: { subject: 'Billing Service', predicate: 'owner', value: 'Platform team', shared: true } },
    ]);
    expect(r.first).toMatch(/- groups: platform/);                       // Pingu knows which groups it can keep facts for
    expect(await lines('billing service')).toEqual(expect.arrayContaining(['Billing Service — on call: Arjun (platform\'s)', 'Billing Service — owner: Platform team']));
    expect(await lines('billing service', 'bob')).toEqual(expect.arrayContaining(['Billing Service — on call: Arjun (platform\'s)']));
    expect(await lines('billing service', 'carol')).toEqual(['Billing Service — owner: Platform team']);
    const notMine = await say('note it for platform', [{ name: 'remember', args: { subject: 'Ledger DB', predicate: 'on call', value: 'Carol', group: 'platform' } }], 'carol');
    expect(notMine.results[0].error).toMatch(/only for yourself or a group you're in, not for platform/);
  }, 180000);

  it('when a group and everyone disagree, members see both, the group first; recall says whose', async () => {
    await say('our view', [{ name: 'remember', args: { subject: 'Billing Service', predicate: 'owner', value: 'Payments', group: 'platform' } }], 'bob');
    expect(await lines('billing service owner', 'bob')).toEqual(expect.arrayContaining(['Billing Service — owner: Payments (platform\'s)', 'Billing Service — owner: Platform team']));
    const both = (await lines('billing service owner', 'bob')).filter((l) => / owner: /.test(l));
    expect(both[0]).toBe('Billing Service — owner: Payments (platform\'s)');
    const rec = (await say('who owns billing?', [{ name: 'recall', args: { question: 'owner', subject: 'Billing Service' } }], 'bob')).results[0][0].memory;
    expect(rec.facts.map((f: any) => `${f.value}|${f.seen_by}`).sort()).toEqual(['Arjun|the group platform', 'Payments|the group platform', 'Platform team|everyone']);
    expect(rec.about_you).toEqual({ groups: ['platform'] });
  }, 180000);

  it('sharing widens step by step: mine → my group → everyone; never to a group I\'m not in', async () => {
    await say('note', [{ name: 'remember', args: { subject: 'Ledger DB', predicate: 'backup window', value: '02:00 UTC' } }]);
    expect(await lines('ledger db', 'bob')).toEqual([]);
    const toGroup = await say('share it with the team', [{ name: 'share_memory', args: { subject: 'Ledger DB', predicate: 'backup window', with: 'platform' } }]);
    expect(toGroup.results[0][0].result).toEqual({ shared: 'Ledger DB — backup window: 02:00 UTC', seen_by: 'the group platform' });
    expect(await lines('ledger db', 'bob')).toEqual(['Ledger DB — backup window: 02:00 UTC (platform\'s)']);
    expect(await lines('ledger db', 'carol')).toEqual([]);
    const wrong = await say('share with finance', [{ name: 'share_memory', args: { subject: 'Ledger DB', predicate: 'backup window', with: 'finance' } }], 'bob');
    expect(wrong.results[0].error).toMatch(/finance isn't one of this person's groups \(platform\)/);
    // bob, a member, shares the group's fact with everyone (from Studio)
    const fact = (await rows(`SELECT fact_id FROM memory.facts WHERE subject = 'Ledger DB' AND valid_to IS NULL`))[0].fact_id;
    await as('bob', async () => (await import('../src/studio.js')).ACTIONS.share_fact({ fact_id: fact }, { client: c, opts: {} } as any));
    expect(await lines('ledger db', 'carol')).toEqual(['Ledger DB — backup window: 02:00 UTC']);
  }, 180000);

  it('membership is read per transaction: joining a group shows its memory on the next read', async () => {
    expect((await lines('billing service', 'carol')).some((l) => /Arjun/.test(l))).toBe(false);
    await c.sql(`INSERT INTO public.test_groups VALUES ('carol', 'platform')`);
    expect((await lines('billing service', 'carol')).some((l) => /Arjun/.test(l))).toBe(true);
  }, 60000);

  it('two names are linked when one is a person\'s and the other their group\'s; not across groups', async () => {
    await c.sql(`SELECT memory.upsert_fact('super_memory', 'Falcon', 'status', '"draft"', 1, 'manual', NULL, NULL, NULL, $1)`, [me]);
    await c.sql(`SELECT memory.upsert_fact('super_memory', 'Project Falcon', 'sponsor', '"VP Eng"', 1, 'manual', NULL, NULL, NULL, 'platform')`);
    await c.sql(`INSERT INTO public.test_groups VALUES ($1, 'finance')`, [me]);
    await c.sql(`SELECT memory.upsert_fact('super_memory', 'Falcon budget', 'amount', '"2M"', 1, 'manual', NULL, NULL, NULL, 'finance')`);
    const id = async (n: string) => (await rows(`SELECT node_id AS id FROM memory.nodes WHERE kind = 'entity' AND ref = $1`, [n]))[0].id;
    const link = async (a: string, b: string) => (await rows(`SELECT memory.link_owner($1, $2) AS o`, [await id(a), await id(b)]))[0].o;
    expect(await link('falcon', 'project falcon')).toBe(me);           // mine and my group's: mine
    expect(await link('project falcon', 'falcon budget')).toBe('*');   // two groups: no link
  }, 60000);
});
