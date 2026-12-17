// Tool search: with many tools (or skills), the model is sent a few and finds the rest with
// search_tools. What it may call never changes: the gate checks every call, and search only returns
// tools this run may use.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor, SEARCH_TOOLS_TOOL } from '../src/executor.js';
import { ScriptedModel, systemPrompt, toolSchemas, type Script } from '../src/models.js';
import type { ModelProvider, RunContext } from '../src/types.js';
import { ConceptEmbedder } from './helpers.js';

const TOOLS: [string, string][] = [
  ['get_invoice', 'Look up an invoice by its number'],
  ['create_invoice', 'Bill a customer for an order'],
  ['refund_payment', 'Refund a payment to the card it came from'],
  ['list_orders', 'List a customer\'s recent orders'],
  ['send_email', 'Send an email to a customer'],
  ['create_ticket', 'Open a support ticket'],
  ['close_ticket', 'Close a support ticket with a resolution'],
  ['get_shipment', 'Track a shipment by tracking number'],
  ['update_address', 'Change a customer\'s shipping address'],
  ['apply_coupon', 'Apply a discount coupon to a cart'],
  ['check_stock', 'Check how many units of a product are in stock'],
  ['reserve_stock', 'Hold units of a product for an order'],
  ['cancel_order', 'Cancel an order that has not shipped'],
  ['get_customer', 'Look up a customer by email'],
  ['merge_customers', 'Merge two duplicate customer records'],
  ['export_report', 'Export a sales report as CSV'],
  ['schedule_call', 'Book a phone call with a customer'],
  ['translate_text', 'Translate text into another language'],
];

/** Records what each model call was sent, and plays a script. */
class Recorder implements ModelProvider {
  sent: { tools: string[]; prompt: string }[] = [];
  private inner: ScriptedModel;
  constructor(scripts: Record<string, Script>) { this.inner = new ScriptedModel(scripts); }
  async call(ctx: RunContext) {
    this.sent.push({ tools: toolSchemas(ctx).map((t) => t.name), prompt: systemPrompt(ctx) });
    return this.inner.call(ctx);
  }
  async complete(ctx: RunContext, p: any, purpose: any) { return (this.inner as any).complete(ctx, p, purpose); }
}

// search for what the input asks, call the first tool found, answer with what happened
const searcher: Script = (s) => {
  const found = s.done('search_tools');
  const [query, names] = String(s.input).split('|');
  if (!found) {
    const last = s.last('search_tools');
    if (last) return { final: { answer: JSON.stringify({ blocked: last.message }) } };
    return { toolCalls: [{ name: 'search_tools', args: names ? { names: names.split(',') } : { query } }] };
  }
  const r = found.result as any;
  const first = r.loaded[0]?.name;
  if (first && !s.last(first)) return { toolCalls: [{ name: first, args: {} }] };
  return { final: { answer: JSON.stringify({ loaded: r.loaded.map((x: any) => x.name), skills: r.skills.map((x: any) => x.name), not_found: r.not_found, by: r.matched_by, called: first ? s.last(first)?.status : null }) } };
};

let c: AgentSQL;
const rec = new Recorder({ many: searcher, few: searcher, always: searcher, off: searcher, skilled: searcher, core: searcher, allcore: searcher,
  appy: searcher,
  // searches three times for a tool nobody has, then reports each answer's note
  lost: (s) => {
    const done = s.steps.filter((x) => x.tool === 'search_tools');
    if (done.length < 3) return { toolCalls: [{ name: 'search_tools', args: { query: ['teleport the warehouse', 'warp drive', 'beam me up'][done.length] } }] };
    return { final: { answer: JSON.stringify(done.map((x: any) => x.result.note)) } };
  } });
let ex: Executor; let exMeaning: Executor;
const run = async (agent: string, input: string, e = ex) => {
  rec.sent = [];
  const id = await c.run(agent, input); await e.runUntilIdle();
  const r = await c.getRun(id);
  return { run: r, answer: r.output?.answer ? JSON.parse(r.output.answer) : null, sent: [...rec.sent] };
};

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  for (const [name, description] of TOOLS) await c.createTool({ name, kind: 'sql', description, params: [], body: `SELECT '${name}' AS did` });
  const all = TOOLS.map(([n]) => n);
  await c.createAgent({ name: 'many', model: 'scripted', instructions: 'help', tools: all });
  await c.createAgent({ name: 'few', model: 'scripted', instructions: 'help', tools: all.slice(0, 4) });
  await c.createAgent({ name: 'always', model: 'scripted', instructions: 'help', tools: all.slice(0, 4), tool_search: 'always' });
  await c.createAgent({ name: 'off', model: 'scripted', instructions: 'help', tools: all, tool_search: 'off' });
  await c.createAgent({ name: 'core', model: 'scripted', instructions: 'help', tools: all, tool_search_core: ['get_customer'] });
  await c.createAgent({ name: 'appy', model: 'scripted', instructions: 'help', tools: [], build_apps: true, tool_search: 'always' } as any);
  await c.createAgent({ name: 'lost', model: 'scripted', instructions: 'help', tools: all.slice(0, 4), tool_search: 'always' });
  await c.createAgent({ name: 'allcore', model: 'scripted', instructions: 'help', tools: all, tool_search_core: all });
  for (let i = 0; i < 16; i++) {
    await c.createSkill({ name: i === 7 ? 'refund-policy' : `skill-${i}`, description: i === 7 ? 'How to handle refund requests and when to say no' : `Notes on topic number ${i}`,
      body: 'Follow the policy.', tools: i === 7 ? ['refund_payment'] : [] });
  }
  await c.createAgent({ name: 'skilled', model: 'scripted', instructions: 'help', tools: ['get_invoice'], skills: [...Array(16)].map((_, i) => (i === 7 ? 'refund-policy' : `skill-${i}`)) });
  ex = new Executor({ db: c.db, id: 'ex-words', model: rec });
  exMeaning = new Executor({ db: c.db, id: 'ex-meaning', model: rec, embedder: new ConceptEmbedder() });
}, 60000);
afterAll(async () => { await ex?.stop(); await exMeaning?.stop(); await c?.close(); });

describe('tool search', () => {
  it('stays out of the way for an agent with few tools: all are sent, no search', async () => {
    const { sent } = await run('few', 'whatever');
    expect(sent[0].tools.sort()).toEqual(['create_invoice', 'final_answer', 'get_invoice', 'list_orders', 'refund_payment']);
    expect(sent[0].prompt).not.toMatch(/search_tools/);
  });

  it('with many tools sends none of them at first, says how many more there are, and loads what a search finds', async () => {
    const { sent, answer, run: r } = await run('many', 'refund the payment');
    expect(sent[0].tools).toEqual(['search_tools', 'final_answer']);
    expect(sent[0].prompt).toMatch(/You have 18 more tools than shown\. Before saying you can't do something, use search_tools/);
    expect(answer).toMatchObject({ loaded: ['refund_payment'], by: 'words', called: 'committed' });
    expect(sent[1].tools).toEqual(['refund_payment', 'search_tools', 'final_answer']);     // loaded for the rest of the run
    expect(sent[1].prompt).toMatch(/17 more tools/);
    expect(r.status).toBe('succeeded');
  });

  it('finds by meaning with an embedding model, where words alone find nothing', async () => {
    const byWords = await run('many', 'charge the client');
    expect(byWords.answer).toMatchObject({ loaded: [], by: 'words' });
    const byMeaning = await run('many', 'charge the client', exMeaning);
    expect(byMeaning.answer.by).toBe('meaning and words');
    expect(byMeaning.answer.loaded[0]).toBe('create_invoice');                             // "Bill a customer for an order"
  });

  it('loads tools by name, and says which names it has no such tool for', async () => {
    const { answer } = await run('many', '|send_email,launch_rocket');
    expect(answer).toMatchObject({ loaded: ['send_email'], not_found: ['launch_rocket'], by: 'name', called: 'committed' });
  });

  it('keeps core tools in view, always', async () => {
    const { sent } = await run('core', 'refund');
    expect(sent[0].tools).toEqual(['get_customer', 'search_tools', 'final_answer']);
  });

  it("tool_search: always hides even a few tools; off sends all and the gate refuses search_tools", async () => {
    expect((await run('always', 'invoice')).sent[0].tools).toEqual(['search_tools', 'final_answer']);
    const off = await run('off', 'refund');
    expect(off.sent[0].tools).toHaveLength(TOOLS.length + 1);
    expect(off.answer.blocked).toMatch(/has tool search turned off/);
  });

  it('a hidden tool the model calls by name still works: search changes what is sent, not what is allowed', async () => {
    const direct: Script = (s) => (s.done('export_report') ? { final: { answer: '"ok"' } } : { toolCalls: [{ name: 'export_report', args: {} }] });
    const e = new Executor({ db: c.db, id: 'ex-direct', model: new ScriptedModel({ many: direct }) });
    const id = await c.run('many', 'x'); await e.runUntilIdle();
    expect((await c.getRun(id)).status).toBe('succeeded');
  });

  it('many tools that are all kept in view: no search_tools, since there is nothing to find', async () => {
    const { sent } = await run('allcore', 'whatever');
    expect(sent[0].tools).toHaveLength(TOOLS.length + 1);
    expect(sent[0].tools).not.toContain('search_tools');
    expect(sent[0].prompt).not.toMatch(/search_tools|more tools than shown/);
  });

  // app_builder searched "list the saved apps" turn after turn: built-ins weren't searched, so read_app was never found
  it('finds the built-ins it already has, such as read_app for listing apps', async () => {
    const { answer } = await run('appy', 'list the saved apps made with define_app');
    expect(answer.loaded).toContain('read_app');
  });

  it('after a search that found nothing, the next one says to stop searching', async () => {
    const { answer, run: r } = await run('lost', '');
    expect(r.status, JSON.stringify(r.error ?? r.status_reason)).toBe('succeeded');
    expect(answer).toEqual(['Nothing fits. Do without it, or try other words once.',
      'Nothing fits again: you have no tool for this. Stop searching, and do without it or ask_user.',
      'Nothing fits again: you have no tool for this. Stop searching, and do without it or ask_user.']);
  });

  it('with many skills lists only loaded ones; search finds a skill, and loading it unlocks its tools', async () => {
    const { sent, answer } = await run('skilled', 'handle a refund request');
    expect(sent[0].prompt).not.toMatch(/skill-3/);
    expect(sent[0].prompt).toMatch(/You have 16 more skills than shown/);
    expect(sent[0].tools).toEqual(['get_invoice', 'load_skill', 'read_skill_file', 'search_tools', 'final_answer']);
    expect(answer.skills).toEqual(['refund-policy']);
    // load it: its tool is sent from then on
    const loader: Script = (s) => (s.done('load_skill') ? { final: { answer: '"ok"' } } : { toolCalls: [{ name: 'load_skill', args: { name: 'refund-policy' } }] });
    const r2 = new Recorder({ skilled: loader });
    const e = new Executor({ db: c.db, id: 'ex-skill', model: r2 });
    const id = await c.run('skilled', 'x'); await e.runUntilIdle();
    expect(r2.sent[1].tools).toContain('refund_payment');
    expect(r2.sent[1].prompt).toMatch(/refund-policy \(loaded\)/);
  });

  it('never returns a tool the gate would refuse this run', async () => {
    await c.setSecurityMode('enforced');
    try {
      await c.revoke('EXECUTE', { kind: 'tool', name: 'refund_payment' }, 'agent:many');
      const { answer } = await run('many', 'refund the payment');
      expect(answer.loaded).not.toContain('refund_payment');
      const byName = await run('many', '|refund_payment');
      expect(byName.answer).toMatchObject({ loaded: [], not_found: ['refund_payment'] });
    } finally {
      await c.grant('EXECUTE', { kind: 'tool', name: 'refund_payment' }, 'agent:many');
      await c.setSecurityMode('open');
    }
  });

  it('is a reserved name, and not part of what memory learns', async () => {
    await expect(c.createTool({ name: 'search_tools', kind: 'sql', description: 'x', params: [], body: 'SELECT 1' })).rejects.toThrow(/name of a built-in tool/);
    expect(SEARCH_TOOLS_TOOL.kind).toBe('builtin');
    await c.createMemoryScope('ts_memory');
    await c.createAgent({ name: 'remembers', model: 'scripted', instructions: 'help', tools: TOOLS.map(([n]) => n), memory_scope: 'ts_memory' });
    const e = new Executor({ db: c.db, id: 'ex-mem', model: new ScriptedModel({ remembers: searcher }) });
    const id = await c.run('remembers', 'refund the payment'); await e.runUntilIdle();
    expect((await c.getRun(id)).status).toBe('succeeded');
    const nodes = (await c.sql(`SELECT plan->'nodes' AS n FROM memory.plans WHERE scope = 'ts_memory'`)).rows[0].n;
    expect(nodes.map((n: any) => n.tool ?? n.kind)).toEqual(['refund_payment', 'answer']);
    // the next run follows the remembered plan: its tool is sent from the start
    rec.sent = [];
    const e2 = new Executor({ db: c.db, id: 'ex-mem2', model: rec });
    (rec as any).inner = new ScriptedModel({ remembers: searcher });
    const id2 = await c.run('remembers', 'refund the payment'); await e2.runUntilIdle();
    expect((await c.sql('SELECT plan_source FROM agentsql.runs WHERE run_id = $1', [id2])).rows[0].plan_source).toBe('identical');
    expect(rec.sent[0].tools).toContain('refund_payment');
  });
});
