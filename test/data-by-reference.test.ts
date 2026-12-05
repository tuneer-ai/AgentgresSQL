// Data has to move between tools by file path, never by a model copying it: an attached CSV retyped into
// write_file, a skill's script pasted into run_python, a fetched page kept in context and summarised away.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { HttpToolAdapter } from '../src/tools.js';
import { ACTIONS } from '../src/studio.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

let c: AgentSQL;
beforeAll(async () => { c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' }); }, 120000);
afterAll(async () => { await c?.close(); });

const turn = async (th: string, calls: any[], fetchImpl?: typeof fetch) => {
  const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
    const done = s.steps.filter((x: any) => calls.some((k) => k.name === x.tool));
    return done.length < calls.length ? { toolCalls: [calls[done.length]] } : { final: { answer: JSON.stringify(done.map((x: any) => x.result ?? { error: x.error?.message ?? x.message })) } };
  } } as any);
  const ex = new Executor({ db: c.db, id: 'x', model, ...(fetchImpl ? { adapters: { http: new HttpToolAdapter(fetchImpl) } } : {}) } as any);
  await c.sendMessage(th, 'go'); await ex.runUntilIdle(); await ex.stop();
  return JSON.parse((await c.sql(`SELECT output FROM agentsql.runs WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1`, [th])).rows[0].output.answer);
};

describe('data by reference', () => {
  it('runs a skill\'s script by reference on an attached file (Excel too)', async () => {
    const th = await c.startThread(SUPER_AGENT);
    const ctx = { client: c, opts: {} } as any;
    await ACTIONS.attach_file({ thread_id: th, name: 'sales.csv', content: 'region,total\nWest,10\nEast,30\n' }, ctx);
    const out = await turn(th, [
      { name: 'run_python', args: { script: 'skill:data-analysis/scripts/profile.py', input: 'uploads/sales.csv' } },
      { name: 'run_python', args: { code: "import filekit; filekit.save_xlsx('s.xlsx', [['region','total'],['West',10]]); filekit.read_table('s.xlsx')" } },
    ]);
    expect(out[0].value).toMatchObject({ rows: 2, columns: { region: { type: 'text' }, total: { type: 'number', sum: 40 } } });
    expect(out[1].value).toEqual([{ region: 'West', total: 10 }]);
  }, 180000);

  it('a script reference that doesn\'t exist says what does', async () => {
    const th = await c.startThread(SUPER_AGENT);
    const out = await turn(th, [{ name: 'run_python', args: { script: 'skill:data-analysis/profile.py' } }]);
    expect(out[0].error).toBe('no file profile.py in skill data-analysis (its files: scripts/profile.py)');
  }, 120000);

  it('web_fetch with save_as puts the page in a file and returns the path and a preview; read_file previews a large file', async () => {
    const th = await c.startThread(SUPER_AGENT);
    const big = 'year,price\n' + Array.from({ length: 3000 }, (_, i) => `${1000 + i},${i * 10}`).join('\n');
    const fetchImpl = (async () => new Response(big, { status: 200, headers: { 'content-type': 'text/csv' } })) as any;
    const out = await turn(th, [{ name: 'web_fetch', args: { url: 'https://example.com/prices.csv', save_as: 'data/prices.csv' } },
      { name: 'read_file', args: { path: 'data/prices.csv' } }], fetchImpl);
    expect(out[0]).toMatchObject({ saved: 'outputs/data/prices.csv', bytes: big.length });
    expect(out[0].preview).toHaveLength(1500);
    expect(out[1][0].content).toMatch(/\(the first 20,000 of \d+ characters: work on the whole file in run_python/);
    expect((await c.sql(`SELECT length(content) AS n FROM workspace.files WHERE root_run_id = $1 AND path = 'outputs/data/prices.csv'`, [th])).rows[0].n).toBe(big.length);
  }, 120000);
});
