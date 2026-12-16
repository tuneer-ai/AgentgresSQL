// "Read this doc and write interview questions" took Pingu several turns: read the file, then often a whole document
// workflow. The attached files' text now comes in the first message (agent option attachments_sql), so a question
// about a document is one turn, and a result that fits in the chat is answered there.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, turnMessages } from '../src/models.js';
import { ACTIONS } from '../src/studio.js';
import { setupSuper, SUPER_AGENT, SUPER_INSTRUCTIONS } from '../examples/super.js';

let c: AgentSQL;
beforeAll(async () => { c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); }, 120000);
afterAll(async () => { await c?.close(); });

/** Runs one message; the model answers on its first turn. Returns what it saw first and how many turns it took. */
async function ask(agent: string, thread: string, text: string) {
  const seen: string[] = [];
  const inner = new ScriptedModel({ [agent]: () => ({ final: { answer: 'ok' } }) } as any);
  const model = { call: (ctx: any) => { const m0 = turnMessages(ctx)[0].content as any; seen.push(m0.map((x: any) => x.text ?? '').join('')); return inner.call(ctx); },
    complete: (...a: any[]) => (inner as any).complete(...a) };
  await c.sendMessage(thread, text);
  const ex = new Executor({ db: c.db, id: 'x', model: model as any });
  await ex.runUntilIdle(120000); await ex.stop();
  const run = (await c.sql(`SELECT run_id, status FROM agentsql.runs WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1`, [thread])).rows[0];
  return { first: seen[0] ?? '', turns: seen.length, status: run.status, run_id: run.run_id };
}

describe('attachments_sql', () => {
  it('puts the text it returns in the first message, cut to attachments_chars with a note, and not again as a step', async () => {
    await c.createAgent({ name: 'reader', model: 'scripted', tools: ['read_file'] as any, instructions: 'x', attachments_chars: 30,
      attachments_sql: `SELECT * FROM (VALUES ('uploads/a.txt', 'alpha ' || :input), ('uploads/empty.txt', ''), ('uploads/b.md', repeat('b', 40))) v(path, text)` } as any);
    const r = await ask('reader', await c.startThread('reader'), 'hi');
    expect(r.status).toBe('succeeded');
    expect(r.first).toContain('The text of the attached files is below: work from it, without reading them again.');
    expect(r.first).toContain('--- uploads/a.txt\nalpha hi');
    expect(r.first).not.toContain('uploads/empty.txt');
    expect(r.first).toContain('--- uploads/b.md (the first 22 of 40 characters: read_file or run_python for the rest)\n' + 'b'.repeat(22));
    expect(r.first.match(/--- uploads\/b\.md/g)).toHaveLength(1);
  });

  it('an agent without it, or SQL that returns nothing, gets no attachments section; SQL that fails leaves the run going', async () => {
    await c.createAgent({ name: 'plain', model: 'scripted', tools: [], instructions: 'x' } as any);
    expect((await ask('plain', await c.startThread('plain'), 'hi')).first).not.toContain('attached files');
    await c.createAgent({ name: 'none', model: 'scripted', tools: [], instructions: 'x', attachments_sql: `SELECT 'a' AS path, NULL AS text WHERE false` } as any);
    expect((await ask('none', await c.startThread('none'), 'hi')).first).not.toContain('attached files');
    await c.createAgent({ name: 'broken', model: 'scripted', tools: [], instructions: 'x', attachments_sql: 'SELECT * FROM no_such_table' } as any);
    const b = await ask('broken', await c.startThread('broken'), 'hi');
    expect(b.status).toBe('succeeded');
    expect(b.first).not.toContain('attached files');
  });
});

describe('Pingu with an attached document', () => {
  it('sees the document\'s text in its first message and answers in one turn', async () => {
    await setupSuper(c, { model: 'scripted' });
    const th = await c.startThread(SUPER_AGENT);
    const ctx = { client: c, opts: {} } as any;
    await ACTIONS.attach_file({ thread_id: th, name: 'job.md', content: '# Staff engineer\nOwns the query planner.' }, ctx);
    await ACTIONS.attach_file({ thread_id: th, name: 'notes.pdf', content: Buffer.from('%PDF-1.4').toString('base64'), encoding: 'base64' }, ctx);
    await c.sql(`SELECT * FROM workspace.write(agentsql.tenant(), $1, NULL, 'uploads/notes.pdf.txt', 'Candidate notes: strong on Rust.', 'utf8')`, [th]);
    await ACTIONS.attach_file({ thread_id: th, name: 'logo.png', content: Buffer.from([0x89, 0x50]).toString('base64'), encoding: 'base64' }, ctx);
    await ACTIONS.attach_file({ thread_id: th, name: 'other.md', content: 'not attached to this message' }, ctx);

    const r = await ask(SUPER_AGENT, th, 'Write interview questions from these.\n\n[Attached files, in the workspace: uploads/job.md, '
      + 'uploads/notes.pdf (its text: uploads/notes.pdf.txt), uploads/logo.png]');
    expect(r).toMatchObject({ status: 'succeeded', turns: 1 });
    expect(r.first).toContain('--- uploads/job.md\n# Staff engineer\nOwns the query planner.');
    expect(r.first).toContain('--- uploads/notes.pdf\nCandidate notes: strong on Rust.');
    expect(r.first).not.toMatch(/--- uploads\/notes\.pdf\.txt|--- uploads\/logo\.png|not attached to this message/);
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.steps WHERE run_id = $1 AND kind = 'tool'`, [r.run_id])).rows[0].n).toBe(0);
  }, 180000);

  it('a later message with no attachment shows none, and another person\'s conversation shows nothing of this one', async () => {
    const th = await c.startThread(SUPER_AGENT);
    await ACTIONS.attach_file({ thread_id: th, name: 'secret.md', content: 'only in this conversation' }, { client: c, opts: {} } as any);
    const other = await c.startThread(SUPER_AGENT);
    const r = await ask(SUPER_AGENT, other, 'Summarize.\n\n[Attached files, in the workspace: uploads/secret.md]');
    expect(r.first).not.toContain('only in this conversation');
    const later = await ask(SUPER_AGENT, th, 'thanks');
    expect(later.first).not.toContain('The text of the attached files');
  }, 180000);

  it('is told to answer chat-sized results directly and not to read attachments again', () => {
    expect(SUPER_INSTRUCTIONS).toMatch(/straight into final_answer, with no skill, plan, file or lookup[^\n]*interview questions/);
    expect(SUPER_INSTRUCTIONS).toMatch(/Its text is in the message[^\n]*without reading it again/);
  });
});
