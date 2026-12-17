import { describe, expect, it } from 'vitest';
import { askModel, drainJobs, jobContext, replyObject } from '../src/model-job.js';
import { parseProposals, parseVerdict } from '../src/entities.js';
import { parseDecision } from '../src/reuse.js';
import { parseExtraction } from '../src/memory.js';
import { parseReview } from '../src/models.js';
import type { ModelProvider } from '../src/types.js';

const model = { name: 'haiku', provider: 'anthropic', options: {}, secret_ref: null };
const usage = { tokens_in: 1, tokens_out: 1, usd: 0.001 };

describe('replyObject', () => {
  it('reads the object out of prose and code fences', () => {
    expect(replyObject('Sure.\n```json\n{"same": true, "n": {"x": 1}}\n```\nDone')).toEqual({ same: true, n: { x: 1 } });
  });

  it('is undefined when there is no object, it does not parse, or it is not an object', () => {
    expect(replyObject('yes, the same')).toBeUndefined();
    expect(replyObject('{"same": tru')).toBeUndefined();
    expect(replyObject('} before {')).toBeUndefined();
    expect(replyObject('')).toBeUndefined();
  });

  it('keeps braces and fences inside strings', () => {
    expect(replyObject('{"code": "```py\\nprint({})\\n```"}')).toEqual({ code: '```py\nprint({})\n```' });
  });
});

describe('jobContext', () => {
  it('is a one-turn run for the asker, with nothing else in it', () => {
    const ctx = jobContext({ run_id: 'r1', tenant_id: 't1', input: 'hi', name: 'memory', version: 2, instructions: 'Be brief.', memory_scope: 's', model });
    expect(ctx.run).toMatchObject({ run_id: 'r1', tenant_id: 't1', input: 'hi', summary: null, summary_upto_seq: 0 });
    expect(ctx.agent).toMatchObject({ name: 'memory', version: 2, model: 'haiku', instructions: 'Be brief.', memory_scope: 's', memory_mode: 'off', max_steps: 1 });
    expect(ctx.model).toBe(model);
    expect([ctx.tools, ctx.skills, ctx.steps, ctx.plan]).toEqual([[], [], [], null]);
  });

  it('has no memory scope or model when the job names none', () => {
    const ctx = jobContext({ run_id: 'r1', input: '', name: 'x', instructions: '', model: undefined });
    expect(ctx.agent.memory_scope).toBeNull();
    expect(ctx.model).toBeNull();
    expect(ctx.run.tenant_id).toBeUndefined();
  });
});

describe('askModel', () => {
  const ctx = jobContext({ run_id: 'r1', input: '', name: 'x', instructions: '', model });

  it('asks the provider chosen for the job', async () => {
    const seen: string[] = [];
    const p: ModelProvider = { call: async () => { throw new Error('unused'); }, complete: async (_c, purpose, input) => { seen.push(`${purpose}:${input}`); return { text: 'ok', usage }; } };
    expect((await askModel(() => p, ctx, 'reuse', 'the run', 'cannot')).text).toBe('ok');
    expect((await askModel(p, ctx, 'extract', 'again', 'cannot')).text).toBe('ok');
    expect(seen).toEqual(['reuse:the run', 'extract:again']);
  });

  it('says why when the provider cannot answer single-turn requests', () => {
    const p: ModelProvider = { call: async () => { throw new Error('unused'); } };
    expect(() => askModel(p, ctx, 'reuse', '', 'the model provider cannot review runs')).toThrow('the model provider cannot review runs');
  });
});

describe('drainJobs', () => {
  it('runs until none are waiting', async () => {
    const jobs = ['a', 'b'];
    expect(await drainJobs(async () => jobs.shift() ?? null, 10)).toBe(2);
  });

  it('stops at max, and runs none when none wait', async () => {
    let runs = 0;
    expect(await drainJobs(async () => { runs++; return 'done'; }, 3)).toBe(3);
    expect(runs).toBe(3);
    expect(await drainJobs(async () => null, 3)).toBe(0);
  });

  it('counts failed jobs, which are still jobs done', async () => {
    const out = ['failed', 'same', null];
    expect(await drainJobs(async () => out.shift(), 5)).toBe(2);
  });
});

describe('reading the workers\' replies', () => {
  it('a verdict from JSON, else from its first word; unsure is different', () => {
    expect(parseVerdict('```json\n{"same": "true", "reason": "one service"}\n```')).toEqual({ same: true, reason: 'one service' });
    expect(parseVerdict('Yes: both name the billing service')).toMatchObject({ same: true });
    expect(parseVerdict('{"same": maybe}')).toMatchObject({ same: false, reason: '{"same": maybe}' });
  });

  it('proposals keep only lists, and are empty without JSON', () => {
    expect(parseProposals('{"entities": [{"name": "Ledger"}], "relations": "none"}')).toEqual({ entities: [{ name: 'Ledger' }], relations: [], facts: [] });
    expect(parseProposals('nothing to add')).toEqual({ entities: [], relations: [], facts: [] });
  });

  it('a reuse decision needs JSON with a valid make', () => {
    expect(parseDecision('Keep it: {"make": "skill", "args": {"name": "x"}}')).toEqual({ make: 'skill', args: { name: 'x' } });
    expect(() => parseDecision('nothing worth keeping')).toThrow('did not reply with a JSON decision');
    expect(() => parseDecision('{"make": "tool"')).toThrow('did not reply with a JSON decision');
    expect(() => parseDecision('{"make": "app"}')).toThrow('no valid "make"');
  });

  it('a review falls back to its words when it has no JSON', () => {
    expect(parseReview('{"verdict": "revise", "reason": "missing total", "plan": ["add it"]}')).toEqual({ verdict: 'revise', reason: 'missing total', plan: ['add it'] });
    expect(parseReview('Please revise this')).toEqual({ verdict: 'revise', reason: 'Please revise this' });
    expect(parseReview('{"verdict": "adjust"}', 'progress')).toEqual({ verdict: 'adjust', reason: '' });
    expect(parseReview('looks fine', 'progress')).toEqual({ verdict: 'continue', reason: 'looks fine' });
  });

  it('an extraction needs an object with scenarios', () => {
    expect(parseExtraction('```json\n{"title": "T", "scenarios": []}\n```')).toEqual({ title: 'T', scenarios: [] });
    expect(() => parseExtraction('no idea')).toThrow('no JSON object');
    expect(() => parseExtraction('{"title": "T"}')).toThrow('no scenarios array');
  });
});
