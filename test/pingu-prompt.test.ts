// Pingu sends its instructions and every tool's schema on each turn, so what it says has to earn its place. This holds
// the size where a review left it, and keeps out tools it can't use well: search_tools with nothing to find, and
// map_agent with only app_builder to run.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, systemPrompt, toolSchemas } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

let c: AgentSQL;
let sent: { system: string; tools: any[] } | undefined;
beforeAll(async () => {
  c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' });
  const inner = new ScriptedModel({ [SUPER_AGENT]: () => ({ final: { answer: 'ok' } }) } as any);
  const model = { call: (ctx: any) => { sent ??= { system: systemPrompt(ctx), tools: toolSchemas(ctx) }; return inner.call(ctx); },
    complete: (...a: any[]) => (inner as any).complete(...a) };
  await c.sendMessage(await c.startThread(SUPER_AGENT), 'hello');
  const ex = new Executor({ db: c.db, id: 'x', model: model as any }); await ex.runUntilIdle(60000); await ex.stop();
}, 120000);
afterAll(async () => { await c?.close(); });

describe('what Pingu sends each turn', () => {
  it('stays small: instructions under 8,500 characters, tool schemas under 14,500', () => {
    expect(sent!.system.length).toBeLessThan(8500);
    expect(JSON.stringify(sent!.tools).length).toBeLessThan(14500);
  });

  it('has no tool it has no use for', () => {
    const names = sent!.tools.map((t) => t.name);
    expect(names).not.toContain('search_tools');
    expect(names).not.toContain('map_agent');
    expect(names).toEqual(expect.arrayContaining(['app_builder', 'run_python', 'final_answer', 'load_skill']));
  });

  it('says each thing once: no instruction line repeats another', () => {
    const lines = sent!.system.split('\n').map((l) => l.trim()).filter((l) => l.length > 40);
    expect(lines.filter((l, i) => lines.indexOf(l) !== i)).toEqual([]);
  });
});
