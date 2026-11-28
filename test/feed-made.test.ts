// Skills and agents that agents make (agent options write_skills and create_agents): registered in the
// catalog and posted to the feed, where any agent's run finds them (search_feed), loads the skill or
// calls the agent, and each use is recorded on the post.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, toolSchemas, type Script } from '../src/models.js';
import type { ModelProvider, RunContext } from '../src/types.js';
import { QUERIES } from '../src/studio.js';

// The input (JSON) says what to do, in order: make something, search the feed, load a skill, call a tool.
const doer: Script = (s) => {
  const spec = JSON.parse(String(s.input));
  const steps: [string, any][] = [];
  if (spec.build) steps.push(['build_tool', spec.build]);
  if (spec.write) steps.push(['write_skill', spec.write]);
  if (spec.create) steps.push(['create_agent', spec.create]);
  if (spec.search) steps.push(['search_feed', { query: spec.search, ...(spec.kind ? { kind: spec.kind } : {}) }]);
  if (spec.load) steps.push(['load_skill', { name: spec.load }]);
  if (spec.call) steps.push([spec.call, spec.args ?? { text: 'a b c' }]);
  const out: Record<string, any> = {};
  for (const [name, args] of steps) {
    const st = s.last(name);
    if (!st) return { toolCalls: [{ name, args }] };
    out[name] = { status: st.status, result: st.result, message: st.message ?? st.error?.message ?? null };
    if (st.status !== 'committed') break;
  }
  return { final: { answer: JSON.stringify(out) } };
};
// the agent the creator makes: answers with the task it was given and the tools it was sent
const helper: Script = (s) => ({ final: { answer: `helped with: ${(s.input as any)?.task ?? s.input}` } });

class Recorder implements ModelProvider {
  sent: string[][] = []; prompts: string[] = [];
  private inner = new ScriptedModel({ writer: doer, creator: doer, plain: doer, builder: doer, tally_helper: helper, tally_helper2: helper });
  async call(ctx: RunContext) {
    if (['writer', 'creator', 'plain', 'builder'].includes(ctx.agent.name)) {
      this.sent.push(toolSchemas(ctx).map((t) => t.name));
      this.prompts.push(JSON.stringify(ctx.skills));
    }
    return this.inner.call(ctx);
  }
  async complete(ctx: RunContext, p: any, purpose: any) { return (this.inner as any).complete(ctx, p, purpose); }
}

let c: AgentSQL; let ex: Executor; const rec = new Recorder();
const run = async (agent: string, spec: unknown) => {
  rec.sent = []; rec.prompts = [];
  const id = await c.run(agent, JSON.stringify(spec)); await ex.runUntilIdle();
  const r = await c.getRun(id);
  return { id, status: r.status, out: r.output?.answer ? JSON.parse(r.output.answer) : null, sent: [...rec.sent], skills: [...rec.prompts] };
};
const post = async (kind: string, name: string) => (await c.sql(`SELECT * FROM agentsql.feed_posts WHERE kind = $1 AND name = $2`, [kind, name])).rows[0];
const uses = async (kind: string, name: string) => (await c.sql(`SELECT u.* FROM agentsql.feed_uses u JOIN agentsql.feed_posts f USING (post_id)
  WHERE f.kind = $1 AND f.name = $2 ORDER BY u.at`, [kind, name])).rows;

const TALLY = { name: 'tally', description: 'Count the words in text', language: 'javascript', params: [{ name: 'text', type: 'string' }],
  code: 'input.text.split(/\\s+/).filter(Boolean).length' };
const SKILL = { name: 'word-audit', description: 'Audit a text: count its words and report whether it is under a limit',
  instructions: '# Word audit\n\n1. Call `tally` with the text.\n2. Compare with the limit; say over or under.', tools: ['tally'] };
const AGENT = { name: 'tally_helper', description: 'Counts and audits words in a text; give it the text and the limit',
  instructions: 'You audit word counts.', tools: ['tally'], skills: ['word-audit'] };

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.createAgent({ name: 'builder', model: 'scripted', instructions: 'help', tools: [], build_tools: true });
  await c.createAgent({ name: 'writer', model: 'scripted', instructions: 'help', tools: [], write_skills: true });
  await c.createAgent({ name: 'creator', model: 'scripted', instructions: 'help', tools: [], create_agents: true });
  await c.createAgent({ name: 'plain', model: 'scripted', instructions: 'help', tools: [], feed: true } as any);
  ex = new Executor({ db: c.db, id: 'ex-made', model: rec });
  await run('builder', { build: TALLY });
}, 60000);
afterAll(async () => { await ex?.stop(); await c?.close(); });

describe('skills agents write', () => {
  it('is off unless the agent has write_skills', async () => {
    const r = await run('plain', { write: SKILL });
    expect(r.sent[0]).not.toContain('write_skill');
    expect(r.out.write_skill.message).toMatch(/agent plain can't write skills \(agent option write_skills is off\)/);
  });

  it('writes a skill, registered in the catalog and posted to the feed', async () => {
    const r = await run('writer', { write: SKILL });
    expect(r.sent[0]).toContain('write_skill');
    expect(r.out.write_skill).toMatchObject({ status: 'committed', result: { name: 'word-audit', version: 1, unlocks_tools: ['tally'], posted_to_feed: true } });
    const k = (await c.sql(`SELECT * FROM agentsql.skills WHERE name = 'word-audit' AND is_current`)).rows[0];
    expect(k).toMatchObject({ built_by_agent: 'writer', built_in_run: r.id, owner: 'agent:writer', status: 'active', tools: ['tally'] });
    expect(await post('skill', 'word-audit')).toMatchObject({ summary: SKILL.description, made_by_agent: 'writer', uses: 0 });
  });

  it('can unlock only tools agents built: others are named in its instructions', async () => {
    await c.createTool({ name: 'refund', kind: 'sql', description: 'Refund', params: [], body: 'SELECT 1 AS x' });
    const r = await run('writer', { write: { ...SKILL, name: 'refunds', tools: ['refund'] } });
    expect(r.out.write_skill.message).toMatch(/a skill you write can unlock only tools agents built \(refund isn't one\)/);
  });

  it('any agent finds it in the feed, loads it (it unlocks the built tool) and the load is recorded', async () => {
    // not listed before it's found
    const r = await run('plain', { search: 'audit the word count of a text', kind: 'skill', load: 'word-audit', call: 'tally', args: { text: 'one two three four' } });
    expect(r.skills[0]).not.toContain('word-audit');
    expect(r.sent[0]).not.toContain('load_skill');
    expect(r.out.search_feed.result.found[0]).toMatchObject({ kind: 'skill', name: 'word-audit', made_by: 'writer' });
    expect(r.skills[1]).toContain('word-audit');
    expect(r.sent[1]).toContain('load_skill');
    expect(r.out.load_skill.result).toMatchObject({ name: 'word-audit', unlocks_tools: ['tally'], instructions: expect.stringContaining('Word audit') });
    expect(r.out.tally).toMatchObject({ status: 'committed', result: { value: 4 } });
    expect(await post('skill', 'word-audit')).toMatchObject({ uses: 1, successes: 1 });
    expect((await uses('skill', 'word-audit'))[0]).toMatchObject({ agent_name: 'plain', ok: true });
  });

  it("another agent can't take its name; a person's skill name isn't free either", async () => {
    await c.createAgent({ name: 'writer2', model: 'scripted', instructions: 'help', tools: [], write_skills: true });
    (rec as any).inner.scripts.writer2 = doer;
    const r = await run('writer2', { write: SKILL });
    expect(r.out.write_skill.message).toMatch(/agent writer wrote a skill named word-audit \(it is in the feed\); load it if it fits/);
    await c.createSkill({ name: 'house-style', description: 'House style', body: '# Style' });
    expect((await run('writer2', { write: { ...SKILL, name: 'house-style' } })).out.write_skill.message).toMatch(/already exists and isn't one you wrote/);
  });
});

describe('agents agents create', () => {
  it('is off unless the agent has create_agents', async () => {
    expect((await run('plain', { create: AGENT })).out.create_agent.message).toMatch(/can't create agents \(agent option create_agents is off\)/);
  });

  it('creates an agent with tools and skills from the catalog, and the tool that calls it; posted to the feed', async () => {
    const r = await run('creator', { create: AGENT, call: 'tally_helper', args: { task: 'audit "a b c" against 5' } });
    expect(r.out.create_agent).toMatchObject({ status: 'committed', result: { name: 'tally_helper', version: 1, call_with: 'tally_helper', posted_to_feed: true } });
    expect(r.sent[1]).toContain('tally_helper');                                  // its creator sees it from the next turn
    expect(r.out.tally_helper).toMatchObject({ status: 'committed' });
    expect(JSON.stringify(r.out.tally_helper.result)).toContain('helped with: audit');
    const a = (await c.sql(`SELECT * FROM agentsql.agents WHERE name = 'tally_helper' AND is_current`)).rows[0];
    expect(a).toMatchObject({ built_by_agent: 'creator', owner: 'agent:creator', model: 'scripted', tools: ['tally'], skills: ['word-audit'] });
    const t = (await c.sql(`SELECT * FROM agentsql.tools WHERE name = 'tally_helper' AND is_current`)).rows[0];
    expect(t).toMatchObject({ kind: 'agent', target: { agent: 'tally_helper' }, built_by_agent: 'creator' });
    expect(await post('agent', 'tally_helper')).toMatchObject({ summary: AGENT.description, made_by_agent: 'creator', uses: 1, successes: 1 });
  });

  it('any agent finds it in the feed and calls it as a subagent', async () => {
    const r = await run('plain', { search: 'audit how many words a text has', kind: 'agent', call: 'tally_helper', args: { task: 'audit "x y"' } });
    expect(r.sent[0]).not.toContain('tally_helper');
    expect(r.out.search_feed.result.found[0]).toMatchObject({ kind: 'agent', name: 'tally_helper', made_by: 'creator' });
    expect(r.sent[1]).toContain('tally_helper');
    expect(r.out.tally_helper.status).toBe('committed');
    expect((await uses('agent', 'tally_helper')).at(-1)).toMatchObject({ agent_name: 'plain', ok: true });
  });

  it('checks what it creates', async () => {
    const tries: [Record<string, unknown>, RegExp][] = [
      [{ ...AGENT, name: 'Bad' }, /name: 2 to 63 lower-case/],
      [{ ...AGENT, name: 'creator' }, /can't create a new version of itself/],
      [{ ...AGENT, name: 'x2', tools: ['nope'] }, /there is no tool named nope/],
      [{ ...AGENT, name: 'x3', skills: ['nope'] }, /there is no active skill named nope/],
      [{ ...AGENT, name: 'x4', model: 'nope' }, /there is no model named nope/],
      [{ ...AGENT, name: 'plain' }, /an agent named plain already exists and isn't one you created/],
      [{ ...AGENT, name: 'tally', tools: [] }, /a tool named tally already exists/],
      [{ ...AGENT, name: 'x5', instructions: ' ' }, /instructions: what the agent is/],
    ];
    for (const [spec, re] of tries) expect((await run('creator', { create: spec })).out.create_agent.message).toMatch(re);
  });

  it('only its creator changes it', async () => {
    await c.createAgent({ name: 'creator2', model: 'scripted', instructions: 'help', tools: [], create_agents: true });
    (rec as any).inner.scripts.creator2 = doer;
    expect((await run('creator2', { create: AGENT })).out.create_agent.message).toMatch(/agent creator created an agent named tally_helper \(it is in the feed\)/);
    const r = await run('creator', { create: { ...AGENT, instructions: 'You audit word counts carefully.' } });
    expect(r.out.create_agent.result.version).toBe(2);
    expect((await post('agent', 'tally_helper')).version).toBe(2);
  });

  it('with grants enforced: creating needs CREATE AGENT, and calling it still needs INVOKE', async () => {
    await c.setSecurityMode('enforced');
    try {
      const AG2 = { ...AGENT, name: 'tally_helper2', skills: [] };
      expect((await run('creator', { create: AG2 })).out.create_agent.message).toMatch(/agent creator lacks CREATE AGENT, which create_agent needs/);
      expect((await run('writer', { write: { ...SKILL, name: 'word-audit-2' } })).out.write_skill.message).toMatch(/agent writer lacks CREATE SKILL/);
      await c.grant('CREATE AGENT', { kind: 'tenant', name: '*' }, 'agent:creator');
      expect((await run('creator', { create: AG2 })).out.create_agent.status).toBe('committed');
      const denied = await run('plain', { search: 'audit words', kind: 'agent', call: 'tally_helper2', args: { task: 'x' } });
      expect(denied.out.tally_helper2.message).toMatch(/agent plain lacks INVOKE on agent tally_helper2/);
      await c.grant('INVOKE', { kind: 'agent', name: 'tally_helper2' }, 'agent:plain');
      expect((await run('plain', { search: 'audit words', kind: 'agent', call: 'tally_helper2', args: { task: 'x' } })).out.tally_helper2.status).toBe('committed');
      // a written skill loads without a USE grant: it unlocks only tools agents built
      expect((await run('plain', { search: 'word audit', kind: 'skill', load: 'word-audit' })).out.load_skill.status).toBe('committed');
    } finally { await c.setSecurityMode('open'); }
  }, 60000);
});

describe('the feed in Studio, and deleting', () => {
  it("shows each run's skills and agents on its post", async () => {
    const made = await (QUERIES.feed({ filter: 'made', limit: '50' }, { client: c, opts: {} } as any) as Promise<any[]>);
    const all = made.flatMap((p) => p.made);
    expect(all.find((m: any) => m.kind === 'skill' && m.name === 'word-audit')).toMatchObject({ made_by: 'writer', used_by: expect.arrayContaining(['plain']) });
    expect(all.find((m: any) => m.kind === 'agent' && m.name === 'tally_helper')).toMatchObject({ made_by: 'creator' });
  });

  it('a deleted skill or agent leaves the feed', async () => {
    await c.sql(`DELETE FROM agentsql.skills WHERE name = 'word-audit'`);
    expect(await post('skill', 'word-audit')).toBeUndefined();
    await c.sql(`DELETE FROM agentsql.agents WHERE name = 'tally_helper2'`);
    expect(await post('agent', 'tally_helper2')).toBeUndefined();
  });
});
