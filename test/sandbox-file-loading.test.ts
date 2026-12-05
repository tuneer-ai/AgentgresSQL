// run_python copies the workspace into the sandbox before each call. A big file (an attached PDF, stored as base64)
// must not keep the others out: the files the code names are loaded first, the rest smallest first, and only what
// doesn't fit is left out, with the code told which file that was and how to get it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

let c: AgentSQL;
beforeAll(async () => { c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' }); }, 120000);
afterAll(async () => { await c?.close(); });

async function run(th: string, codes: string[]) {
  const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
    const done = s.steps.filter((x: any) => x.tool === 'run_python');
    return done.length < codes.length ? { toolCalls: [{ name: 'run_python', args: { code: codes[done.length] } }] } : { final: { answer: JSON.stringify(done.map((x: any) => x.result ?? { error: x.message })) } };
  } } as any);
  const ex = new Executor({ db: c.db, id: 'x', model });
  await c.sendMessage(th, 'check the numbers'); await ex.runUntilIdle(240000); await ex.stop();
  return JSON.parse((await c.sql(`SELECT output FROM agentsql.runs WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1`, [th])).rows[0].output.answer);
}

describe('the files the sandbox gets', () => {
  it('a large attachment doesn\'t keep its text copy (or anything else) out', async () => {
    const th = await c.startThread(SUPER_AGENT);
    // an arXiv-sized PDF (8 MB, 10.7 M characters as base64), its text, and a small CSV that sorts after both
    const pdf = Buffer.alloc(8_000_000, 7).toString('base64');
    await c.sql(`SELECT * FROM workspace.write(agentsql.tenant(), $1, NULL, 'uploads/2609.11148v1.pdf', $2, 'base64')`, [th, pdf]);
    await c.sql(`SELECT * FROM workspace.write(agentsql.tenant(), $1, NULL, 'uploads/2609.11148v1.pdf.txt', 'Table 2: accuracy 91.4%', 'utf8')`, [th]);
    await c.sql(`SELECT * FROM workspace.write(agentsql.tenant(), $1, NULL, 'uploads/zz.csv', 'a,b\n1,2', 'utf8')`, [th]);
    const out = await run(th, [
      "open('uploads/2609.11148v1.pdf.txt').read()",
      "import os\nsorted(os.listdir('uploads'))",
      "len(open('uploads/2609.11148v1.pdf', 'rb').read())",   // named by the code: loaded first, so it fits
    ]);
    expect(out[0].value).toBe('Table 2: accuracy 91.4%');
    expect(out[1].value).toEqual(['2609.11148v1.pdf', '2609.11148v1.pdf.txt', 'zz.csv']);
    expect(out[2].value).toBe(8_000_000);
  }, 300000);

  it('when the files don\'t all fit, one the code reaches without naming it is named in the error', async () => {
    const th = await c.startThread(SUPER_AGENT);
    for (const [name, mb] of [['a', 8], ['b', 9], ['c', 9.5]] as const)
      await c.sql(`SELECT * FROM workspace.write(agentsql.tenant(), $1, NULL, $2, $3, 'base64')`, [th, `uploads/${name}.pdf`, Buffer.alloc(mb * 1_000_000, 1).toString('base64')]);
    const out = await run(th, ["name = 'uploads/' + 'c' + '.pdf'\nlen(open(name, 'rb').read())"]);
    expect(out[0].error).toMatch(/uploads\/c\.pdf is in the workspace, but the workspace's files are too large to load all at once and this call didn't name it, so it was left out\. Write its path in the code/);
  }, 300000);
});
