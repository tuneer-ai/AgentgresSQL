// What a person tells Pingu about themselves (their name, role, employer) is kept for them alone and shown at the
// start of each of their tasks, so "who is Mahesh?" in a new conversation is answered from what Mahesh said before.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, turnMessages } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

let c: AgentSQL;
beforeAll(async () => { c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' }); }, 120000);
afterAll(async () => { await c?.close(); });
const rows = async (sql: string, p: unknown[] = []) => (await c.sql(sql, p)).rows;

/** A message in a new conversation, as `who`: the tool calls in order, then an answer. Returns what the model saw first and each call's result. */
async function say(text: string, calls: { name: string; args: any }[], who?: string) {
  const th = await c.startThread(SUPER_AGENT);
  const seen: string[] = [];
  const inner = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
    const done = s.steps.filter((x: any) => x.kind === 'tool');
    return done.length < calls.length ? { toolCalls: [calls[done.length]] } : { final: { answer: 'ok' } };
  } } as any);
  const model = { call: (ctx: any) => { const m0 = turnMessages(ctx)[0].content as any; seen.push(typeof m0 === 'string' ? m0 : m0.map((x: any) => x.text ?? '').join('')); return inner.call(ctx); }, complete: (...a: any[]) => (inner as any).complete(...a) };
  await c.sendMessage(th, text);
  if (who) await c.sql(`UPDATE agentsql.runs SET invoker = $2 WHERE thread_id = $1`, [th, who]);
  const ex = new Executor({ db: c.db, id: 'x', model: model as any });
  await ex.runUntilIdle(120000); await ex.stop();
  const run = (await rows(`SELECT run_id FROM agentsql.runs WHERE thread_id = $1`, [th]))[0].run_id;
  const results = (await rows(`SELECT result, error FROM agentsql.steps WHERE run_id = $1 AND kind = 'tool' ORDER BY seq`, [run]))
    .map((r: any) => r.error ? { error: r.error.message ?? r.error } : r.result);
  return { first: seen[0] ?? '', results };
}

describe('Pingu knows who it is working with', () => {
  it('what you tell it about yourself is saved for you, and in the first message of your next task', async () => {
    const me = (await rows(`SELECT agentsql.principal() AS p`))[0].p;
    const r = await say('My name is Mahesh, I am VP of AI Products at Cloudera. Remember that.', [
      { name: 'remember_about_user', args: { what: 'name', value: 'Mahesh' } },
      { name: 'remember_about_user', args: { what: 'role', value: 'VP of AI Products' } },
      { name: 'remember_about_user', args: { what: 'employer', value: 'Cloudera' } },
    ]);
    expect(r.results[0][0].result).toEqual({ saved: 'name', value: 'Mahesh', seen_by: 'only this person' });
    const next = await say('who is Mahesh?', [{ name: 'recall', args: { question: 'who is Mahesh?' } }]);
    expect(next.first).toMatch(/About the person you're working with \(what they told you earlier\):\n- name: Mahesh\n- role: VP of AI Products\n- employer: Cloudera/);
    expect(next.results[0][0].memory.about_you).toEqual({ name: 'Mahesh', role: 'VP of AI Products', employer: 'Cloudera' });
    expect((await rows(`SELECT owner FROM memory.facts WHERE subject = 'me' AND valid_to IS NULL GROUP BY owner`)).map((x: any) => x.owner)).toEqual([me]);
  }, 180000);

  it('saying it again replaces it; another person sees none of it; forgetting removes it', async () => {
    await say('Actually I moved to the platform team', [{ name: 'remember_about_user', args: { what: 'Role', value: 'Platform lead' } }]);
    const bob = await say('who am I?', [{ name: 'recall', args: { question: 'who am I?' } }], 'bob');
    expect(bob.first).not.toMatch(/About the person|Mahesh/);
    expect(bob.results[0][0].memory.about_you).toEqual({});
    const after = await say('hello', [{ name: 'forget_about_user', args: { what: 'employer' } }]);
    expect(after.first).toMatch(/- name: Mahesh\n- employer: Cloudera\n- Role: Platform lead/);   // as it stood when the task began, latest change last
    expect(after.results[0][0].result).toEqual({ forgotten: 1 });
    expect((await rows(`SELECT predicate, object #>> '{}' AS value FROM memory.facts WHERE subject = 'me' AND valid_to IS NULL ORDER BY valid_from`)).map((x: any) => `${x.predicate}: ${x.value}`))
      .toEqual(['name: Mahesh', 'Role: Platform lead']);
  }, 180000);

  it('never keeps contact details, ID numbers or secrets', async () => {
    const r = await say('my email is mahesh@example.com', [{ name: 'remember_about_user', args: { what: 'email', value: 'mahesh@example.com' } }]);
    expect(r.results[0].error).toMatch(/never keeps/);
    expect((await rows(`SELECT count(*)::int AS n FROM memory.facts WHERE subject = 'me' AND predicate = 'email'`))[0].n).toBe(0);
  }, 120000);
});
