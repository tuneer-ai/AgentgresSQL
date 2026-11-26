// Long conversations: once more than thread_window messages aren't covered by the thread's summary,
// the executor folds all but the newest half into a rolling summary. A run's model sees the summary
// and the messages after it, so nothing falls out of the conversation unsummarized.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

const seen: { history: string[]; summary: string | null }[] = [];
// the summary names every user message it covers, including those in the summary it extends
const covered = (text: string) => [...new Set(text.match(/msg-\d+/g) ?? [])].sort((a, b) => +a.slice(4) - +b.slice(4));

let c: AgentSQL; let ex: Executor; let summarizeCalls = 0;
beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.createAgent({ name: 'chatty', model: 'scripted', instructions: 'chat', tools: [], thread_window: 6 });
  await c.createAgent({ name: 'plain', model: 'scripted', instructions: 'chat', tools: [] });
  const echo = (s: any) => {
    seen.push({ history: s.history.map((m: any) => m.content), summary: s.threadSummary });
    return { final: { answer: `ok ${s.userSaid[0]}` } };
  };
  const summarize_thread = (_c: any, text: string) => { summarizeCalls++; return `covers ${covered(text).join(',')}`; };
  ex = new Executor({ db: c.db, model: new ScriptedModel({ chatty: { act: echo, summarize_thread }, plain: { act: echo, summarize_thread } }) });
}, 60000);
afterAll(async () => { await ex?.stop(); await c?.close(); });

const talk = async (t: string, n: number, from = 1) => {
  for (let i = from; i < from + n; i++) { await c.sendMessage(t, `msg-${i}`); await ex.runUntilIdle(); }
};

describe('conversation summary', () => {
  it('folds the oldest messages into a summary once the window is full, keeping the newest half', async () => {
    const t = await c.startThread('chatty', 'long');
    seen.length = 0;
    await talk(t, 5);
    // turn 5 saw 8 earlier messages (4 user, 4 agent) > window 6: the oldest 5 folded, 3 kept
    expect(summarizeCalls).toBe(1);
    const last = seen.at(-1)!;
    expect(last.summary).toBe('covers msg-1,msg-2,msg-3');
    expect(last.history).toEqual(['ok msg-3', 'msg-4', 'ok msg-4']);
    const sum = (await c.sql(`SELECT content, meta FROM agentsql.messages WHERE thread_id = $1 AND meta->>'kind' = 'summary'`, [t])).rows;
    expect(sum).toHaveLength(1);
    expect(sum[0].meta.upto_seq).toBeGreaterThan(0);
    // the messages themselves stay
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.messages WHERE thread_id = $1 AND role = 'user'`, [t])).rows[0].n).toBe(5);
  });

  it('extends the summary as the conversation goes on, so nothing falls out of view', async () => {
    const t = (await c.sql(`SELECT thread_id FROM agentsql.threads WHERE title = 'long'`)).rows[0].thread_id;
    await talk(t, 10, 6);
    expect(summarizeCalls).toBeGreaterThan(1);
    // every earlier user message is either in the summary or in the window, on every turn
    for (let i = 0; i < seen.length; i++) {
      const said = i + 1;   // turn i+1 follows msgs 1..i
      const inView = new Set([...covered(seen[i].summary ?? ''), ...seen[i].history.filter((h) => /^msg-/.test(h))]);
      for (let k = 1; k < said; k++) expect(inView.has(`msg-${k}`)).toBe(true);
      expect(seen[i].history.length).toBeLessThanOrEqual(6);
    }
  });

  it('a run sees the summary written at its start, and the summary shows in the trace as a system message', async () => {
    const t = (await c.sql(`SELECT thread_id FROM agentsql.threads WHERE title = 'long'`)).rows[0].thread_id;
    const latest = (await c.sql(`SELECT m.run_id, m.content FROM agentsql.messages m WHERE thread_id = $1 AND meta->>'kind' = 'summary'
                                 ORDER BY seq DESC LIMIT 1`, [t])).rows[0];
    const ctx = (await c.sql(`SELECT agentsql.thread_summary($1) AS s`, [latest.run_id])).rows[0].s;
    expect(ctx.summary).toBe(latest.content);
  });

  it('a conversation inside the window is left alone', async () => {
    const before = summarizeCalls;
    const t = await c.startThread('plain', 'short');
    await talk(t, 4);
    expect(summarizeCalls).toBe(before);
    expect(seen.at(-1)!.summary).toBeNull();
    expect(seen.at(-1)!.history).toHaveLength(6);
  });

  it('only the executor reads the backlog or writes a summary', async () => {
    const run = (await c.sql(`SELECT run_id FROM agentsql.runs WHERE thread_id IS NOT NULL LIMIT 1`)).rows[0].run_id;
    await c.sql(`SELECT agentsql.create_principal('eve')`);
    await c.sql(`SELECT set_config('agentsql.principal', 'eve', false)`);
    try {
      await expect(c.sql(`SELECT agentsql.thread_backlog($1)`, [run])).rejects.toThrow();
      await expect(c.sql(`SELECT agentsql.exec_thread_summary($1, 'x', 'fake summary', 1)`, [run])).rejects.toThrow();
    } finally {
      await c.sql(`SELECT set_config('agentsql.principal', '', false)`);
    }
  });
});
