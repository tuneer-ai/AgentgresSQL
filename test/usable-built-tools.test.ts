// Every tool an agent built was attached to every run, whatever its record: a "string" tool DeepSeek built
// (it copied a parameter's type into code) failed 100+ times across runs, and a sales tool was handed housing
// data again and again. Now a built tool that worked less than half the time over three or more uses is no
// longer attached (and is refused by name), as the feed already stopped offering it.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, toolSchemas } from '../src/models.js';

describe('built tools with a bad record', () => {
  it('stop being attached to runs after failing most of three or more uses', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await c.createAgent({ name: 'maker', model: 'scripted', instructions: 'x', tools: [], build_tools: true } as any);
    await c.createAgent({ name: 'user', model: 'scripted', instructions: 'x', tools: [], feed: true } as any);
    let offered: string[] = [];
    const inner = new ScriptedModel({
      maker: (s: any) => s.last('build_tool') ? { final: { answer: s.last('build_tool').status } }
        : { toolCalls: [{ name: 'build_tool', args: { name: 'string_tool', description: 'Formats a string', language: 'python',
            params: [{ name: 'text', type: 'string' }], code: 'string.capwords(input["text"])' } }] },
      user: (s: any) => s.last('string_tool') ? { final: { answer: { status: s.last('string_tool').status, message: s.last('string_tool').message ?? null } } }
        : { toolCalls: [{ name: 'string_tool', args: { text: 'a b' } }] },
    } as any);
    const ex = new Executor({ db: c.db, id: 'x', model: { call: (ctx: any) => { offered = toolSchemas(ctx).map((t) => t.name); return inner.call(ctx); },
      complete: (...a: any[]) => (inner as any).complete(...a) } as any });
    const run = async (agent: string) => { const id = await c.run(agent, 'go'); await ex.runUntilIdle(); return (await c.getRun(id)).output.answer; };
    expect(await run('maker')).toBe('committed');
    for (let i = 0; i < 3; i++) expect((await run('user')).status).toBe('failed');   // NameError: name 'string' is not defined
    // three uses, none worked: not attached, and refused if called by name
    expect(await run('user')).toEqual({ status: 'blocked', message: expect.stringMatching(/string_tool/) });
    expect(offered).not.toContain('string_tool');
    await c.close();
  }, 120000);

  for (const [label, opts] of [['feed: false', { feed: false }], ['no feed option (the default)', {}]] as const)
  it(`an agent with ${label} gets none of what other agents made`, async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await c.createAgent({ name: 'maker', model: 'scripted', instructions: 'x', tools: [], build_tools: true } as any);
    await c.createAgent({ name: 'lean', model: 'scripted', instructions: 'x', tools: [], ...opts } as any);
    let offered: string[] = [];
    const inner = new ScriptedModel({
      maker: (s: any) => s.last('build_tool') ? { final: { answer: s.last('build_tool').status } }
        : { toolCalls: [{ name: 'build_tool', args: { name: 'word_count', description: 'Count words', language: 'python',
            params: [{ name: 'text', type: 'string' }], code: 'len(input["text"].split())' } }] },
      lean: (s: any) => s.last('word_count') ? { final: { answer: { status: s.last('word_count').status, message: s.last('word_count').message ?? null } } }
        : { toolCalls: [{ name: 'word_count', args: { text: 'a b' } }] },
    } as any);
    const ex = new Executor({ db: c.db, id: 'x', model: { call: (ctx: any) => { offered = toolSchemas(ctx).map((t) => t.name); return inner.call(ctx); },
      complete: (...a: any[]) => (inner as any).complete(...a) } as any });
    const run = async (agent: string) => { const id = await c.run(agent, 'go'); await ex.runUntilIdle(); return (await c.getRun(id)).output.answer; };
    expect(await run('maker')).toBe('committed');
    expect(await run('lean')).toEqual({ status: 'blocked', message: expect.stringMatching(/word_count/) });
    expect(offered).not.toContain('search_feed');
    await c.close();
  }, 120000);
});
