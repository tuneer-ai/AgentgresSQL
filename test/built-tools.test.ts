// Agents that build tools (agent option build_tools): sandboxed code tools only, registered in the
// tools catalog and posted to the feed, where any agent's run finds them by meaning (search_feed) and
// uses them; held to the same gate, policies and grants as any tool.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { exportBundle, importBundle } from '../src/bundles.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, toolSchemas, type Script } from '../src/models.js';
import type { ModelProvider, RunContext } from '../src/types.js';
import { ConceptEmbedder } from './helpers.js';
import { QUERIES } from '../src/studio.js';

const WORD_COUNT = { name: 'word_count', description: 'Count the words in text', language: 'python',
  params: [{ name: 'text', type: 'string' }], code: 'len(input["text"].split())' };

// search the feed or build what the input says (JSON), then call the tool with {text: "a b c"} unless told
// otherwise; answer with what happened
const builder: Script = (s) => {
  const spec = JSON.parse(String(s.input));
  const searched = s.last('search_feed');
  if (spec.search && !searched) return { toolCalls: [{ name: 'search_feed', args: { query: spec.search } }] };
  if (spec.search && !spec.call) return { final: { answer: JSON.stringify({ found: searched.result?.found ?? null, message: searched.message ?? null }) } };
  const built = s.last('build_tool');
  if (spec.build && !built) return { toolCalls: [{ name: 'build_tool', args: spec.build }] };
  if (built && built.status !== 'committed') return { final: { answer: JSON.stringify({ build: built.status, message: built.message ?? built.error?.message }) } };
  const tool = spec.call ?? spec.build?.name;
  const called = tool && s.last(tool);
  if (tool && !called) return { toolCalls: [{ name: tool, args: spec.args ?? { text: 'a b c' } }] };
  return { final: { answer: JSON.stringify({ built: built?.result ?? null, found: searched?.result?.found ?? undefined,
    called: called ? { status: called.status, value: called.result?.value, message: called.message } : null }) } };
};

class Recorder implements ModelProvider {
  sent: string[][] = [];
  private inner = new ScriptedModel({ maker: builder, other: builder, plain: builder, secured: builder,
    // three identical calls in one turn, then report what became of each
    dupper: (s) => s.steps.some((x) => x.tool === 'word_count')
      ? { final: { answer: JSON.stringify(s.steps.filter((x) => x.tool === 'word_count').map((x) => ({ status: x.status, value: x.result?.value ?? null, message: x.message }))) } }
      : { toolCalls: [1, 2, 3].map(() => ({ name: 'word_count', args: { text: 'a b' } })) } });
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
const post = async (name: string) => (await c.sql(`SELECT * FROM agentsql.feed_posts WHERE kind = 'tool' AND name = $1`, [name])).rows[0];
const uses = async (name: string) => (await c.sql(`SELECT u.* FROM agentsql.feed_uses u JOIN agentsql.feed_posts f USING (post_id)
  WHERE f.name = $1 ORDER BY u.at`, [name])).rows;

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.createAgent({ name: 'maker', model: 'scripted', instructions: 'help', tools: [], build_tools: true });
  await c.createAgent({ name: 'other', model: 'scripted', instructions: 'help', tools: [], build_tools: true });
  await c.createAgent({ name: 'plain', model: 'scripted', instructions: 'help', tools: [] });
  await c.createAgent({ name: 'dupper', model: 'scripted', instructions: 'help', tools: [] });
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

  it('posts it to the feed: what it does, what it was made for, and each use', async () => {
    const p = await post('word_count');
    expect(p).toMatchObject({ kind: 'tool', version: 1, summary: 'Count the words in text', made_by_agent: 'maker', uses: 1, successes: 1 });
    expect(p.made_for).toContain('word_count');                                   // the building run's goal
    expect(await uses('word_count')).toEqual([expect.objectContaining({ agent_name: 'maker', ok: true, args: { text: 'a b c' }, result: expect.stringContaining('3') })]);
  });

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

  it('any agent finds it in the feed by searching, sees how it was used, and calls it', async () => {
    // not shown until found: the run is offered search_feed
    const r = await run('plain', { search: 'count the words in a text', call: 'word_count', args: { text: 'x y z w' } });
    expect(r.sent[0]).toContain('search_feed');
    expect(r.sent[0]).not.toContain('word_count');
    expect(r.sent[1]).toContain('word_count');                                    // loaded by the search
    expect(r.answer.found[0]).toMatchObject({ kind: 'tool', name: 'word_count', what_it_does: 'Count the words in text', made_by: 'maker',
      recent_uses: expect.arrayContaining([expect.objectContaining({ agent: 'maker', ok: true })]) });
    expect(r.answer.called).toEqual({ status: 'committed', value: 40, message: null });
    expect((await uses('word_count')).at(-1)).toMatchObject({ agent_name: 'plain', ok: true, args: { text: 'x y z w' } });
    // a search that fits nothing
    expect((await run('plain', { search: 'book a flight to Lisbon' })).answer.found).toEqual([]);
  });

  it('counts uses that fail as well, and ranks what usually works higher', async () => {
    const FRAGILE = { name: 'fragile_count', description: 'Count the words in text, badly', language: 'javascript',
      params: [{ name: 'text', type: 'string' }], code: 'null.length' };
    const first = await run('maker', { build: FRAGILE });
    expect(first.answer.called.status).toBe('failed');
    const r = await run('other', { search: 'count words', call: 'fragile_count' });
    expect(r.answer.called.status).toBe('failed');
    expect(await post('fragile_count')).toMatchObject({ uses: 2, successes: 0 });
    expect((await uses('fragile_count')).at(-1)).toMatchObject({ agent_name: 'other', ok: false, result: expect.stringMatching(/null/i) });
    // both count words; the one that works comes first
    expect(r.answer.found.map((f: any) => f.name).slice(0, 2)).toEqual(['word_count', 'fragile_count']);
    await c.sql(`DELETE FROM agentsql.tools WHERE name = 'fragile_count'`);
  });

  it("another agent can't take its name: it is told to call the one in the feed", async () => {
    const taken = await run('other', { build: WORD_COUNT });
    expect(taken.answer).toEqual({ build: 'blocked', message: expect.stringMatching(/agent maker built a tool named word_count \(it is in the feed\); call it if it does what you need/) });
    expect((await tool('word_count')).version).toBe(2);                          // only its builder makes new versions
    expect((await post('word_count')).version).toBe(2);
  });

  it('finds tools by meaning with an embedding model, with no words in common', async () => {
    const ex2 = new Executor({ db: c.db, id: 'ex-feed-meaning', model: rec, embedder: new ConceptEmbedder() });
    try {
      await run('maker', { build: { name: 'invoice_total', description: 'Add up the charges on a bill', language: 'javascript',
        params: [{ name: 'text', type: 'string' }], code: 'input.text.split(" ").length' } });
      await ex2.runUntilIdle();                                                    // embeds the new post
      rec.sent = [];
      const id = await c.run('plain', JSON.stringify({ search: 'sum the payments on an invoice' }));
      await ex2.runUntilIdle();
      const found = JSON.parse((await c.getRun(id)).output.answer).found;
      expect(found[0]).toMatchObject({ name: 'invoice_total', similarity: expect.any(Number) });
    } finally { await ex2.stop(); }
  }, 60000);

  it("shows in Studio's feed on the post of the run that built it, with its uses", async () => {
    const feed = (args: Record<string, string>) => QUERIES.feed(args, { client: c, opts: {} } as any) as Promise<any[]>;
    const made = await feed({ filter: 'made', limit: '50' });
    const wc = made.flatMap((p) => p.made).find((m: any) => m.name === 'word_count');
    expect(wc).toMatchObject({ kind: 'tool', summary: 'Count the words in text', made_by: 'maker', uses: expect.any(Number) });
    expect(wc.used_by).toEqual(expect.arrayContaining(['maker', 'plain']));
    expect(made.every((p) => p.made.length > 0)).toBe(true);
    expect((await feed({ limit: '50' })).length).toBeGreaterThan(made.length);
  });

  it('a deleted tool leaves the feed', async () => {
    await run('maker', { build: { ...WORD_COUNT, name: 'temp_tool' } });
    expect(await post('temp_tool')).toBeDefined();
    await c.sql(`DELETE FROM agentsql.tools WHERE name = 'temp_tool'`);
    expect(await post('temp_tool')).toBeUndefined();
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
      // any other agent reuses it from the feed without a grant on it (it reaches nothing)
      const reuse = await run('plain', { search: 'count words', call: 'sec_count' });
      expect(reuse.answer.called).toEqual({ status: 'committed', value: 3, message: null });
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

  it('refuses a build whose fields are placeholders, like a model copying the parameter types ("string")', async () => {
    const r = await run('maker', { build: { name: 'string', description: 'string', code: 'string' } });
    expect(r.answer).toEqual({ build: 'blocked', message: 'structural: name is "string", which is a placeholder, not a value: write the real name' });
    expect(await tool('string')).toBeUndefined();
    const code = await run('maker', { build: { name: 'count_things', description: 'Count things', code: '<code>' } });
    expect(code.answer.message).toBe('structural: code is "<code>", which is a placeholder, not a value: write the real source code');
    const word = await run('maker', { build: { name: 'count_things', description: 'Count things', code: 'counter' } });
    expect(word.answer.message).toBe("structural: code is just the word counter: write the function's source; the arguments are in input, and the last expression is the result");
    expect(await tool('count_things')).toBeUndefined();
  }, 60000);

  it('stops offering a tool from the feed once it has been used three times and never worked', async () => {
    const broken = { name: 'parse_receipt_total', description: 'Parse the total from a receipt', language: 'python',
      params: [{ name: 'text', type: 'string' }], code: 'raise ValueError("cannot parse")' };
    await run('maker', { build: broken });                                             // built, and called once: fails
    expect((await run('other', { search: 'parse receipt total' })).answer.found.map((f: any) => f.name)).toContain('parse_receipt_total');
    for (let i = 0; i < 2; i++) await run('other', { call: 'parse_receipt_total' });   // two more failures
    expect(await post('parse_receipt_total')).toMatchObject({ uses: 3, successes: 0 });
    const after = await run('other', { search: 'parse receipt total' });
    expect((after.answer.found ?? []).map((f: any) => f.name)).not.toContain('parse_receipt_total');
    expect(await tool('parse_receipt_total')).toBeTruthy();   // still in the catalog: hidden from the feed, not deleted
  }, 120000);

  it('runs an identical call made twice in one turn only once', async () => {
    const r = await run('dupper', null as any);
    expect(r.answer).toEqual([
      { status: 'committed', value: 2, message: null },
      { status: 'blocked', value: null, message: 'duplicate_call: the same word_count call is already in this turn; its result comes once' },
      { status: 'blocked', value: null, message: 'duplicate_call: the same word_count call is already in this turn; its result comes once' }]);
  }, 60000);
});
