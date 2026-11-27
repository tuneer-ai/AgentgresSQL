import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { pgSafe } from '../src/db.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { HttpToolAdapter } from '../src/tools.js';

describe('NUL characters never reach Postgres', () => {
  it('strips them from string parameters: raw always, the JSON escape only in JSON', () => {
    expect(pgSafe('a\u0000b')).toBe('ab');
    expect(JSON.parse(pgSafe(JSON.stringify({ t: 'a\u0000b', u: ['\u0000\u0000x'] })) as string)).toEqual({ t: 'ab', u: ['x'] });
    // the text "\u0000" (an escaped backslash) is content, not a NUL
    expect(JSON.parse(pgSafe(JSON.stringify({ t: 'literal \\u0000 text' })) as string)).toEqual({ t: 'literal \\u0000 text' });
    expect(pgSafe('see \\u0000 here')).toBe('see \\u0000 here');
    expect(pgSafe(5)).toBe(5);
    expect(pgSafe(null)).toBe(null);
    expect(pgSafe('{"a":1}')).toBe('{"a":1}');
  });

  it('a tool result with a NUL in it no longer fails the run ("unsupported Unicode escape sequence")', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createTool({ name: 'nul_fetch', kind: 'http', side_effect: 'read', idempotency: 'natural', description: 'fetch', params: [{ name: 'url', type: 'string' }],
      target: { url: '{{url}}', method: 'GET', as_text: true } } as any);
    await c.createAgent({ name: 'nul_agent', model: 'scripted', instructions: 'x', tools: ['nul_fetch'] } as any);
    const model = new ScriptedModel({ nul_agent: (ctx: any) => {
      const d = ctx.done('nul_fetch');
      return d ? { final: { answer: `got: ${d.result}` } } : { toolCalls: [{ name: 'nul_fetch', args: { url: 'https://example.org/' } }] };
    } } as any);
    const page = 'Title\u0000 with a NUL\u0000 inside';
    const ex = new Executor({ db: (c as any).db, id: 'x', model,
      adapters: { http: new HttpToolAdapter((async () => new Response(page, { status: 200, headers: { 'content-type': 'text/plain' } })) as any) } } as any);
    const run = await c.run('nul_agent', 'fetch it');
    await ex.runUntilIdle();
    const r = (await (c as any).db.query('SELECT status, status_reason, output FROM agentsql.runs WHERE run_id = $1', [run])).rows[0];
    expect(r).toEqual({ status: 'succeeded', status_reason: null, output: { answer: 'got: Title with a NUL inside' } });
  }, 60000);
});
