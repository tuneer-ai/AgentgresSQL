// Pingu's files: attachments under uploads/, never changed; everything it makes under outputs/; a file an earlier
// message made is never overwritten (the new one gets a name of its own), while writing again within one task
// updates that task's file.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

let c: AgentSQL; let th: string;
beforeAll(async () => {
  c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' });
  th = await c.startThread(SUPER_AGENT);
  // an attachment, as Studio saves it (no step)
  await c.sql(`SELECT * FROM workspace.write(agentsql.tenant(), $1, NULL, 'uploads/sales.csv', 'region,amount\nnorth,1\n')`, [th]);
}, 120000);
afterAll(async () => { await c?.close(); });

const rows = async (sql: string, p: unknown[] = []) => (await c.sql(sql, p)).rows;
const files = async () => Object.fromEntries((await rows(`SELECT path, content FROM workspace.files WHERE root_run_id = $1 ORDER BY path`, [th])).map((r: any) => [r.path, r.content]));

/** One message to Pingu: the tool calls in order, then an answer. Returns each call's result (or error). */
async function turn(text: string, calls: { name: string; args: any }[]) {
  const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
    const done = s.steps.filter((x: any) => x.kind === 'tool');
    return done.length < calls.length ? { toolCalls: [calls[done.length]] } : { final: { answer: 'ok' } };
  } } as any);
  const ex = new Executor({ db: c.db, id: 'x', model });
  await c.sendMessage(th, text); await ex.runUntilIdle(120000); await ex.stop();
  const run = (await rows(`SELECT run_id FROM agentsql.runs WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1`, [th]))[0].run_id;
  return (await rows(`SELECT result, error FROM agentsql.steps WHERE run_id = $1 AND kind = 'tool' ORDER BY seq`, [run]))
    .map((r: any) => r.error ? { error: r.error.message ?? r.error } : r.result);
}

describe("Pingu's file folders and names", () => {
  it('what it writes goes under outputs/, and writing again in the same task updates that file', async () => {
    const r = await turn('write notes', [
      { name: 'write_file', args: { path: 'notes.md', content: 'v1' } },
      { name: 'write_file', args: { path: 'notes.md', content: 'v2' } },
      { name: 'write_file', args: { path: 'outputs/plan.md', content: 'plan' } },
    ]);
    expect(r.map((x: any) => x[0].path)).toEqual(['outputs/notes.md', 'outputs/notes.md', 'outputs/plan.md']);
    expect(await files()).toMatchObject({ 'outputs/notes.md': 'v2', 'outputs/plan.md': 'plan' });
  }, 120000);

  it('working files stay under work/ (not shown as results), and read back by that path', async () => {
    const r = await turn('draft in chunks', [
      { name: 'write_file', args: { path: 'work/chunks/part-1.md', content: 'chunk one' } },
      { name: 'read_file', args: { path: 'work/chunks/part-1.md' } },
    ]);
    expect(r[0][0].path).toBe('work/chunks/part-1.md');
    expect(r[1][0]).toMatchObject({ path: 'work/chunks/part-1.md', content: 'chunk one' });
    expect(await files()).toMatchObject({ 'work/chunks/part-1.md': 'chunk one' });
  }, 120000);

  it('a later message never overwrites an earlier file: the new one gets a name of its own, and keeps it within its task', async () => {
    const r = await turn('write them again', [
      { name: 'write_file', args: { path: 'notes.md', content: 'second' } },
      { name: 'write_file', args: { path: 'outputs/notes.md', content: 'second, revised' } },
      { name: 'read_file', args: { path: 'notes.md' } },
    ]);
    expect(r.slice(0, 2).map((x: any) => x[0].path)).toEqual(['outputs/notes-2.md', 'outputs/notes-2.md']);
    expect(r[2][0]).toMatchObject({ path: 'outputs/notes-2.md', content: 'second, revised' });   // the path as asked: this task's file
    const f = await files();
    expect(f['outputs/notes.md']).toBe('v2');
    expect(f['outputs/notes-2.md']).toBe('second, revised');
    // and a third message: -3
    expect((await turn('again', [{ name: 'write_file', args: { path: 'notes.md', content: 'third' } }]))[0][0].path).toBe('outputs/notes-3.md');
  }, 120000);

  it('attachments are never changed: writing or editing one saves a copy under outputs/', async () => {
    const r = await turn('fix the attachment', [
      { name: 'edit_file', args: { path: 'uploads/sales.csv', old_text: 'north,1', new_text: 'north,2' } },
      { name: 'write_file', args: { path: 'uploads/sales.csv', content: 'replaced' } },
    ]);
    expect(r[0][0].path).toBe('outputs/sales.csv');
    expect(r[1][0].path).toBe('outputs/sales.csv');   // same task, same name asked: its own copy
    const f = await files();
    expect(f['uploads/sales.csv']).toBe('region,amount\nnorth,1\n');
    expect(f['outputs/sales.csv']).toBe('replaced');
  }, 120000);

  it("editing an earlier message's file saves the edit as a new file; editing this task's own changes it in place", async () => {
    const r = await turn('edit notes', [
      { name: 'edit_file', args: { path: 'outputs/notes.md', old_text: 'v2', new_text: 'v2, edited' } },
      { name: 'write_file', args: { path: 'draft.md', content: 'one two' } },
      { name: 'edit_file', args: { path: 'draft.md', old_text: 'two', new_text: 'three' } },
    ]);
    expect(r[0][0].path).toBe('outputs/notes-4.md');
    expect(r[2][0].path).toBe('outputs/draft.md');
    const f = await files();
    expect(f['outputs/notes.md']).toBe('v2');
    expect(f['outputs/notes-4.md']).toBe('v2, edited');
    expect(f['outputs/draft.md']).toBe('one three');
  }, 120000);

  it('code finds a file by the name the agent gave it, and a change to an earlier message\'s file is saved as a new one', async () => {
    const [w, py] = await turn('total the data', [
      { name: 'write_file', args: { path: 'data/x.csv', content: 'a\n1\n2\n' } },
      { name: 'run_python', args: { code: "rows = open('data/x.csv').read().split()[1:]\nopen('data/x.csv', 'a').write('3\\n')\nsum(map(int, rows))" } },
    ]);
    expect(w[0].path).toBe('outputs/data/x.csv');
    expect(py.value).toBe(3);
    expect(py.files_saved.map((x: any) => x.path)).toEqual(['outputs/data/x.csv']);   // this task's file, updated
    // the next message: the same name now means that file, and changing it makes a new one
    const [py2] = await turn('add a row', [{ name: 'run_python', args: { code: "open('data/x.csv', 'a').write('4\\n')\nopen('data/x.csv').read()" } }]);
    expect(py2.value).toBe('a\n1\n2\n3\n4\n');
    expect(py2.files_saved.map((x: any) => x.path)).toEqual(['outputs/data/x-2.csv']);
    expect((await files())['outputs/data/x.csv']).toBe('a\n1\n2\n3\n');
  }, 180000);

  it('run_python: the files it writes or changes are saved under outputs/, with the names they got', async () => {
    const r = await turn('make a chart', [{ name: 'run_python', args: { code: [
      "open('summary.txt', 'w').write('total 1')",
      "open('outputs/notes.md', 'w').write('from python')",
      "open('uploads/sales.csv', 'a').write('south,5\\n')",
      "'done'"].join('\n') } }]);
    expect(r[0].files_saved.map((x: any) => x.path).sort()).toEqual(['outputs/notes-5.md', 'outputs/sales-2.csv', 'outputs/summary.txt']);
    const f = await files();
    expect(f['uploads/sales.csv']).toBe('region,amount\nnorth,1\n');
    expect(f['outputs/sales-2.csv']).toBe('region,amount\nnorth,1\nsouth,5\n');
    expect(f['outputs/notes.md']).toBe('v2');
  }, 180000);
});
