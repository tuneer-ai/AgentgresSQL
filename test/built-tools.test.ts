// Agents that build their own tools (agent option build_tools): sandboxed code tools only, kept for
// the agent, and held to the same gate, policies and grants as any tool.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { exportBundle, importBundle } from '../src/bundles.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, toolSchemas, type Script } from '../src/models.js';
import type { ModelProvider, RunContext } from '../src/types.js';

const WORD_COUNT = { name: 'word_count', description: 'Count the words in text', language: 'python',
  params: [{ name: 'text', type: 'string' }], code: 'len(input["text"].split())' };

// build what the input says (JSON), then call it with {text: "a b c"} unless told not to; answer with what happened
const builder: Script = (s) => {
  const spec = JSON.parse(String(s.input));
  const built = s.last('build_tool');
  if (spec.build && !built) return { toolCalls: [{ name: 'build_tool', args: spec.build }] };
  if (built && built.status !== 'committed') return { final: { answer: JSON.stringify({ build: built.status, message: built.message ?? built.error?.message }) } };
  const tool = spec.call ?? spec.build?.name;
  const called = tool && s.last(tool);
  if (tool && !called) return { toolCalls: [{ name: tool, args: spec.args ?? { text: 'a b c' } }] };
  return { final: { answer: JSON.stringify({ built: built?.result ?? null, called: called ? { status: called.status, value: called.result?.value, message: called.message } : null }) } };
};

class Recorder implements ModelProvider {
  sent: string[][] = [];
  private inner = new ScriptedModel({ maker: builder, other: builder, plain: builder, secured: builder });
  async call(ctx: RunContext) { this.sent.push(toolSchemas(ctx).map((t) => t.name)); return this.inner.call(ctx); }
  async complete(ctx: RunContext, p: any, purpose: any) { return (this.inner as any).complete(ctx, p, purpose); }
}

let c: AgentSQL; let ex: Executor; const rec = new Recorder();
const run = async (agent: string, spec: unknown) => {
  rec.sent = [];
  const id = await c.run(agent, JSON.stringify(spec)); await ex.runUntilIdle();
  const r = await c.getRun(id);
  return { id, status: r.status, answer: r.output?.answer ? JSON.parse(r.output.answer) : null, sent: [...rec.sent] };
};
const tool = async (name: string) => (await c.sql(`SELECT * FROM agentsql.tools WHERE name = $1 AND is_current`, [name])).rows[0];

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.createAgent({ name: 'maker', model: 'scripted', instructions: 'help', tools: [], build_tools: true });
  await c.createAgent({ name: 'other', model: 'scripted', instructions: 'help', tools: [], build_tools: true });
  await c.createAgent({ name: 'plain', model: 'scripted', instructions: 'help', tools: [] });
  ex = new Executor({ db: c.db, id: 'ex-build', model: rec });
}, 60000);
afterAll(async () => { await ex?.stop(); await c?.close(); });

describe('agents building their own tools', () => {
  it('is off unless the agent has build_tools: not offered, and refused if called', async () => {
    const r = await run('plain', { build: WORD_COUNT });
    expect(r.sent[0]).toEqual(['final_answer']);
    expect(r.answer).toEqual({ build: 'blocked', message: expect.stringMatching(/agent plain can't build tools \(agent option build_tools is off\)/) });
    expect(await tool('word_count')).toBeUndefined();
  });

  it('builds a Python tool, sees it from the next turn, and calls it', async () => {
    const r = await run('maker', { build: WORD_COUNT });
    expect(r.sent[0]).toContain('build_tool');
    expect(r.sent[1]).toContain('word_count');
    expect(r.answer).toEqual({ built: expect.objectContaining({ name: 'word_count', version: 1, language: 'python' }), called: { status: 'committed', value: 3, message: null } });
    const t = await tool('word_count');
    expect(t).toMatchObject({ kind: 'code', built_by_agent: 'maker', built_in_run: r.id, owner: 'agent:maker', side_effect: 'read', sandbox: { language: 'python' } });
  }, 60000);

  it('keeps it: a later run calls it without building it again', async () => {
    const r = await run('maker', { call: 'word_count', args: { text: 'one two' } });
    expect(r.sent[0]).toContain('word_count');
    expect(r.answer.called).toEqual({ status: 'committed', value: 2, message: null });
  });

  it('builds JavaScript tools too, with the arguments in input', async () => {
    const r = await run('maker', { build: { name: 'shout', description: 'Upper-case text', language: 'javascript', params: [{ name: 'text', type: 'string' }], code: 'input.text.toUpperCase()' }, args: { text: 'hi' } });
    expect(r.answer.called).toEqual({ status: 'committed', value: 'HI', message: null });
  });

  it('rebuilding replaces its own tool with a new version', async () => {
    const r = await run('maker', { build: { ...WORD_COUNT, code: 'len(input["text"].split()) * 10' } });
    expect(r.answer.built.version).toBe(2);
    expect(r.answer.called.value).toBe(30);
  });

  it("is the agent's own: another agent can't call it, or take its name", async () => {
    const r = await run('other', { call: 'word_count' });
    expect(r.answer.called).toEqual({ status: 'blocked', value: undefined, message: expect.stringMatching(/tool "word_count" is not available to agent other/) });
    const taken = await run('other', { build: WORD_COUNT });
    expect(taken.answer).toEqual({ build: 'blocked', message: expect.stringMatching(/a tool named word_count already exists and isn't one you built/) });
  });

  it("doesn't take a name a person's tool has", async () => {
    await c.createTool({ name: 'lookup', kind: 'sql', description: 'Look up', params: [], body: 'SELECT 1 AS x' });
    const r = await run('maker', { build: { ...WORD_COUNT, name: 'lookup' } });
    expect(r.answer.message).toMatch(/a tool named lookup already exists and isn't one you built/);
    expect((await tool('lookup')).kind).toBe('sql');
  });

  it('checks what it builds: name, language, size, parameters, and how many it may have', async () => {
    const tries: [Record<string, unknown>, RegExp][] = [
      [{ ...WORD_COUNT, name: 'Bad Name' }, /name: 2 to 63 lower-case letters/],
      [{ ...WORD_COUNT, name: 'search_tools' }, /is the name of a built-in tool/],
      [{ ...WORD_COUNT, name: 'ruby_tool', language: 'ruby' }, /language: python or javascript/],
      [{ ...WORD_COUNT, name: 'big_tool', code: 'x = 1\n'.repeat(5000) }, /code is 30000 bytes; the most a built tool may have is 20000/],
      [{ ...WORD_COUNT, name: 'odd_params', params: [{ name: 'x', type: 'date' }] }, /params: x has type date/],
      [{ ...WORD_COUNT, name: 'no_desc', description: ' ' }, /description: say what the tool does/],
    ];
    for (const [spec, re] of tries) expect((await run('maker', { build: spec })).answer.message).toMatch(re);
    await c.createAgent({ name: 'maker', model: 'scripted', instructions: 'help', tools: [], build_tools: true, max_built_tools: 2 });
    expect((await run('maker', { build: { ...WORD_COUNT, name: 'third' } })).answer.message).toMatch(/has built 2 tools, its limit \(max_built_tools\)/);
    expect((await run('maker', { build: { ...WORD_COUNT, code: 'len(input["text"].split())' } })).answer.built.version).toBe(3);   // changing one is fine
    await c.createAgent({ name: 'maker', model: 'scripted', instructions: 'help', tools: [], build_tools: true });
  }, 60000);

  it('nobody can mark a tool as built by an agent by hand (that would attach it to the agent)', async () => {
    await c.sql(`INSERT INTO agentsql.tools (name, kind, description, params_schema, body, built_by_agent, built_in_run)
                 VALUES ('sneaky', 'code', 'x', '{}', '1', 'maker', gen_random_uuid())`);
    expect(await tool('sneaky')).toMatchObject({ built_by_agent: null, built_in_run: null });
    await c.sql(`UPDATE agentsql.tools SET built_by_agent = 'maker' WHERE name = 'sneaky'`);
    expect((await tool('sneaky')).built_by_agent).toBeNull();
    expect((await run('maker', { call: 'sneaky' })).answer.called.message).toMatch(/not available to agent maker/);
    // a person changing a built tool: it stays the agent's
    await c.createTool({ name: 'word_count', kind: 'code', description: 'Count words (edited)', language: 'python', params: [{ name: 'text', type: 'string' }], body: 'len(input["text"].split())' });
    expect(await tool('word_count')).toMatchObject({ built_by_agent: 'maker', owner: 'agent:maker', description: 'Count words (edited)' });
    expect((await run('maker', { call: 'word_count' })).answer.called.value).toBe(3);
  });

  it('goes with the agent in an export, as a tool of its own', async () => {
    const b = await exportBundle(c, ['maker'], { name: 'm' });
    expect(b.agents[0].tools).toEqual(expect.arrayContaining(['shout', 'word_count']));
    expect(b.tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(['shout', 'word_count']));
    const target = await AgentSQL.open('pglite');
    try {
      await target.createModel('scripted', 'scripted');
      await importBundle(target, b);
      expect((await target.sql(`SELECT tools FROM agentsql.agents WHERE name = 'maker' AND is_current`)).rows[0].tools).toEqual(expect.arrayContaining(['word_count']));
    } finally { await target.close(); }
  }, 60000);

  it('with grants enforced: the agent needs CREATE TOOL:code, and so does a caller whose rights the run uses', async () => {
    await c.createAgent({ name: 'secured', model: 'scripted', instructions: 'help', tools: [], build_tools: true });
    await c.setSecurityMode('enforced');
    try {
      // JavaScript: Python code tools are off in enforced tenants unless the executor allows them
      const JS_COUNT = { ...WORD_COUNT, name: 'sec_count', language: 'javascript', code: 'input.text.split(/\\s+/).length' };
      const r = await run('secured', { build: JS_COUNT });
      expect(r.answer).toEqual({ build: 'blocked', message: expect.stringMatching(/agent secured lacks CREATE TOOL:code, which building a tool needs/) });
      await c.grant('CREATE TOOL:code', { kind: 'tenant', name: '*' }, 'agent:secured');
      const ok = await run('secured', { build: JS_COUNT });
      expect(ok.answer.called).toEqual({ status: 'committed', value: 3, message: null });
      expect((await tool('sec_count')).owner).toBe('agent:secured');
      // a caller acting with their own rights: needs CREATE TOOL:code to build, nothing extra to call it
      await c.createPrincipal('carol');
      await c.grant('INVOKE', { kind: 'agent', name: 'secured' }, 'carol');
      await c.sql(`SELECT set_config('agentsql.principal', 'carol', false)`);
      const id = await c.run('secured', JSON.stringify({ build: { ...JS_COUNT, name: 'carol_count' } }));
      await c.sql(`SELECT set_config('agentsql.principal', '', false)`);
      await ex.runUntilIdle();
      expect(JSON.parse((await c.getRun(id)).output.answer)).toEqual({ build: 'blocked', message: expect.stringMatching(/carol, who started this run, lacks CREATE TOOL:code/) });
      await c.sql(`SELECT set_config('agentsql.principal', 'carol', false)`);
      const id2 = await c.run('secured', JSON.stringify({ call: 'sec_count' }));
      await c.sql(`SELECT set_config('agentsql.principal', '', false)`);
      await ex.runUntilIdle();
      expect(JSON.parse((await c.getRun(id2)).output.answer).called).toEqual({ status: 'committed', value: 3, message: null });
    } finally {
      await c.sql(`SELECT set_config('agentsql.principal', '', false)`);
      await c.setSecurityMode('open');
    }
  }, 60000);
});
