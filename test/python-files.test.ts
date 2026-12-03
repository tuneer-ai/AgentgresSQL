// run_python couldn't touch the task's files, so a page the code built had to come back to the model and be
// copied, in full, into write_file. Opus and DeepSeek alike went round in circles re-running the code to get it
// out ("# Regenerate the html variable (need to pass it to write_file)"). A code tool can now say how to load and
// save the task's files (sandbox.files); Python runs among them, and what it writes is saved.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { setupSuper } from '../examples/super.js';

let c: AgentSQL;
beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await setupSuper(c, { model: 'scripted' });
}, 120000);
afterAll(async () => { await c?.close(); });

const files = async (root: string) => (await c.sql(`SELECT path, content FROM workspace.files WHERE root_run_id = $1 ORDER BY path`, [root])).rows;

describe('run_python among the task\'s files', () => {
  it('reads workspace files and saves the files it writes; the result names them instead of carrying them', async () => {
    const model = new ScriptedModel({ super_agent: (s: any) => {
      if (!s.last('write_file')) return { toolCalls: [{ name: 'write_file', args: { path: 'data/prices.csv', content: 'year,price\n2024,410\n2025,415\n' } }] };
      if (!s.last('run_python')) return { toolCalls: [{ name: 'run_python', args: { code: [
        'import csv',
        "rows = list(csv.DictReader(open('data/prices.csv')))",
        "html = '<table>' + ''.join(f\"<tr><td>{r['year']}</td><td>{r['price']}</td></tr>\" for r in rows) + '</table>'",
        "open('dashboard.html', 'w').write(html)",
        'len(rows)'].join('\n') } }] };
      return { final: { answer: s.last('run_python').result } };
    } } as any);
    await c.createAgent({ name: 'super_agent', model: 'scripted', instructions: 'x', tools: ['write_file', 'run_python'] } as any);
    const ex = new Executor({ db: c.db, id: 'x', model });
    const id = await c.run('super_agent', 'build a dashboard'); await ex.runUntilIdle(); await ex.stop();
    const r = await c.getRun(id);
    expect(r.status).toBe('succeeded');
    expect(r.output.answer).toMatchObject({ value: 2, files_saved: [{ path: 'outputs/dashboard.html', bytes: 83 }] });
    expect(r.output.answer.files).toBeUndefined();
    expect(await files(id)).toEqual([
      { path: 'outputs/dashboard.html', content: '<table><tr><td>2024</td><td>410</td></tr><tr><td>2025</td><td>415</td></tr></table>' },
      { path: 'outputs/data/prices.csv', content: 'year,price\n2024,410\n2025,415\n' }]);
  }, 120000);

  it('a path the workspace refuses is reported, and the rest are saved', async () => {
    const model = new ScriptedModel({ super_agent: (s: any) => s.last('run_python') ? { final: { answer: s.last('run_python').result } }
      : { toolCalls: [{ name: 'run_python', args: { code: "open('ok.txt','w').write('fine'); open('.hidden','w').write('x'); 1" } }] } } as any);
    const ex = new Executor({ db: c.db, id: 'y', model });
    const id = await c.run('super_agent', 'files'); await ex.runUntilIdle(); await ex.stop();
    const out = (await c.getRun(id)).output.answer;
    expect(out.files_saved).toEqual([{ path: 'outputs/ok.txt', bytes: 4 }]);
    expect(out.files_not_saved[0].path).toBe('.hidden');
  }, 120000);
});
