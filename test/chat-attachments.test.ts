// People couldn't give the agent a file in chat ("analyze this spreadsheet"). Now Studio saves attached files to
// the conversation's workspace under uploads/, where the agent's file tools and run_python find them.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { ACTIONS } from '../src/studio.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

describe('chat attachments', () => {
  it('are saved to the conversation\'s workspace under uploads/, with safe and distinct names', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await setupSuper(c, { model: 'scripted' });
    const ctx = { client: c, opts: {} } as any;
    const th = await c.startThread(SUPER_AGENT);
    const put = (name: string, content: string, encoding?: string) => ACTIONS.attach_file({ thread_id: th, name, content, encoding }, ctx);
    expect(await put('Q3 sales (final).csv', 'region,total\nWest,10\n')).toEqual({ path: 'uploads/Q3_sales_final_.csv', bytes: 21 });
    expect(await put('Q3 sales (final).csv', 'region,total\n')).toEqual({ path: 'uploads/Q3_sales_final_-2.csv', bytes: 13 });
    expect(await put('../../etc/passwd', 'x')).toEqual({ path: 'uploads/passwd', bytes: 1 });
    expect(await put('logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'), 'base64')).toEqual({ path: 'uploads/logo.png', bytes: 4 });
    const files = (await c.sql(`SELECT path, encoding FROM workspace.files WHERE root_run_id = $1 ORDER BY path`, [th])).rows;
    expect(files).toEqual([
      { path: 'uploads/Q3_sales_final_-2.csv', encoding: 'utf8' }, { path: 'uploads/Q3_sales_final_.csv', encoding: 'utf8' },
      { path: 'uploads/logo.png', encoding: 'base64' }, { path: 'uploads/passwd', encoding: 'utf8' }]);
    await expect(ACTIONS.attach_file({ thread_id: '00000000-0000-0000-0000-000000000000', name: 'a.txt', content: 'x' }, ctx)).rejects.toThrow(/conversation not found/);
    await c.close();
  }, 120000);
});
