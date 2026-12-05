// In a conversation each message is a run of its own, and the workspace was keyed by the run: a follow-up
// ("edit the dashboard title", "now as a PDF") found no files, and edit_file / read_file failed. Now a
// conversation's messages share one workspace; outside a conversation it stays per task. Also: tool arguments
// sent as a JSON string (some models do) are read as the object they encode.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, toolArgs } from '../src/models.js';
import { QUERIES } from '../src/studio.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

describe('a conversation\'s workspace', () => {
  it('is shared by its messages, not by other conversations; each message lists the files it wrote', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await setupSuper(c, { model: 'scripted' });
    const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
      const last = s.userSaid.at(-1);
      if (last.startsWith('make') && !s.last('write_file')) return { toolCalls: [{ name: 'write_file', args: { path: 'dashboard.html', content: '<h1>v1</h1>' } }] };
      if (last.startsWith('edit') && !s.last('edit_file')) return { toolCalls: [{ name: 'edit_file', args: { path: 'dashboard.html', old_text: 'v1', new_text: 'v2' } }] };
      if (last.startsWith('list') && !s.last('list_files')) return { toolCalls: [{ name: 'list_files', args: {} }] };
      return { final: { answer: s.last('list_files')?.result?.map((f: any) => f.path).join(', ') ?? s.last('edit_file')?.status ?? 'written' } };
    } } as any) });
    const say = async (th: string, text: string) => { await c.sendMessage(th, text); await ex.runUntilIdle();
      return (await c.sql(`SELECT run_id, output FROM agentsql.runs WHERE thread_id = $1 AND parent_run_id IS NULL ORDER BY created_at DESC LIMIT 1`, [th])).rows[0]; };
    const th = await c.startThread(SUPER_AGENT);
    const first = await say(th, 'make a dashboard');
    const second = await say(th, 'edit the dashboard title');
    expect(second.output).toEqual({ answer: 'committed' });
    // the edit is a new file: the first message's dashboard is kept
    expect((await c.sql(`SELECT path, content FROM workspace.files ORDER BY path`)).rows).toEqual([
      { path: 'outputs/dashboard-2.html', content: '<h1>v2</h1>' }, { path: 'outputs/dashboard.html', content: '<h1>v1</h1>' }]);
    // another conversation starts empty
    const other = await c.startThread(SUPER_AGENT);
    expect((await say(other, 'list files')).output).toEqual({ answer: '' });
    // Studio: each message shows the file it made: the first its dashboard, the second the edited copy
    const files = async (run: string) => (await QUERIES.run_files({ id: run }, { client: c, opts: {} } as any)).map((f: any) => f.path);
    expect(await files(second.run_id)).toEqual(['outputs/dashboard-2.html']);
    expect(await files(first.run_id)).toEqual(['outputs/dashboard.html']);
    await c.close();
  }, 120000);
});

describe("Pingu's next steps", () => {
  it('ends with next steps, kept with the answer for Studio to show as buttons', async () => {
    const c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted');
    await setupSuper(c, { model: 'scripted' });
    const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({ [SUPER_AGENT]: () =>
      ({ final: { answer: 'Done.', next_steps: ['Turn this into slides', 'Add last quarter'] } }) } as any) });
    const th = await c.startThread(SUPER_AGENT);
    await c.sendMessage(th, 'summarize it'); await ex.runUntilIdle(); await ex.stop();
    const m = (await c.sql(`SELECT content, meta FROM agentsql.messages WHERE thread_id = $1 AND role = 'agent' ORDER BY seq DESC LIMIT 1`, [th])).rows[0];
    expect(m.content).toBe('Done.');   // the answer is the message; the next steps ride along
    expect(m.meta.output.next_steps).toEqual(['Turn this into slides', 'Add last quarter']);
    // and the final_answer tool tells the model about them
    const schema = (await c.sql(`SELECT output_schema FROM agentsql.agents WHERE name = $1 AND is_current`, [SUPER_AGENT])).rows[0].output_schema;
    expect(schema.properties.next_steps).toMatchObject({ type: 'array', items: { type: 'string' } });
    // its own tools stay in view however many connected or built tools there are (tool search never hides them)
    const ag = (await c.sql(`SELECT tools, options FROM agentsql.agents WHERE name = $1 AND is_current`, [SUPER_AGENT])).rows[0];
    expect(ag.options.tool_search_core).toEqual(ag.tools);
    await c.close();
  }, 120000);
});

describe('tool arguments', () => {
  it('sent as a JSON string, even twice encoded, are read as the object', () => {
    expect(toolArgs({ path: 'a.md' })).toEqual({ path: 'a.md' });
    expect(toolArgs('{"path": "a.md"}')).toEqual({ path: 'a.md' });
    expect(toolArgs(JSON.stringify(JSON.stringify({ path: 'a.md' })))).toEqual({ path: 'a.md' });
    expect(toolArgs('not json')).toBe('not json');
    expect(toolArgs(undefined)).toEqual({});
  });
});
