// A memo took Pingu twenty round trips: the write-document skill fixed the file's name (document.md), drafted
// section by section with edit_file, and read the file back to review it. It now writes the document whole and
// checks it without reading it back, so a memo is three turns.
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

const skill = fs.readFileSync(new URL('../examples/skills/write-document/SKILL.md', import.meta.url), 'utf8');
const MEMO = '# Move the 9am report to streaming\n\nBatch loads miss it twice a week; streaming fixes that for $2k a month.\n\n## Next steps\nData team, by March.';

let c: AgentSQL;
beforeAll(async () => { c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' }); }, 120000);
afterAll(async () => { await c?.close(); });

describe('write-document', () => {
  it('writes a memo in three turns: load the skill, write it whole (and tick the plan in the same turn), answer', async () => {
    let turns = 0; let installed = '';
    const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
      turns++;
      const loaded = s.last('load_skill');
      if (!loaded) return { toolCalls: [{ name: 'load_skill', args: { name: 'write-document' } }] };
      installed = loaded.result.plan_installed;
      if (!s.last('write_file')) {
        const items = loaded.result.plan.map((p: any, i: number) => ({ task: p.task, status: i === 0 ? 'done' : i === 1 ? 'dropped' : 'in_progress', ...(p.output ? { output: p.output } : {}) }));
        return { toolCalls: [{ name: 'write_file', args: { path: 'outputs/streaming-memo.md', content: MEMO } }, { name: 'update_plan', args: { items } }] };
      }
      return { final: { answer: 'The memo proposes streaming the 9am report: outputs/streaming-memo.md' } };
    } } as any);
    const ex = new Executor({ db: c.db, id: 'x', model });
    await c.sendMessage(await c.startThread(SUPER_AGENT), 'Write a memo proposing we stream the 9am report');
    await ex.runUntilIdle(60000); await ex.stop();
    const run = (await c.sql(`SELECT run_id, status FROM agentsql.runs WHERE agent_name = $1 ORDER BY created_at DESC LIMIT 1`, [SUPER_AGENT])).rows[0];
    expect(run.status).toBe('succeeded');
    expect(turns).toBe(3);
    const tools = (await c.sql(`SELECT tool_name, status FROM agentsql.steps WHERE run_id = $1 AND kind = 'tool' ORDER BY seq`, [run.run_id])).rows;
    expect(tools.map((t: any) => t.tool_name)).toEqual(['load_skill', 'write_file', 'update_plan']);
    expect(tools.every((t: any) => t.status === 'committed')).toBe(true);
    expect(installed).toMatch(/in the same turn as the calls that finish them/);
  }, 120000);

  it('names no file for the document, and never sends the model back to read or draft piece by piece', () => {
    const plan = skill.slice(0, skill.indexOf('\n---', 4));
    expect(plan.match(/output: (.+)/g)).toEqual(['output: answer']);
    expect(skill).toMatch(/Write it whole, in one `write_file` call/);
    expect(skill).toMatch(/Check it once, without reading it back/);
    expect(skill).not.toMatch(/section by section|read it once with `read_file`|document\.md/);
  });
});
