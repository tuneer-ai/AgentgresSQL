import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { AnthropicModel, ScriptedModel, buildMessages, providerRegistry } from '../src/models.js';
import { openTestDb } from './helpers.js';

let client: AgentSQL;
let server: http.Server;
let port = 0;
const received: any[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received.push({ url: req.url, method: req.method, headers: req.headers, body: body ? JSON.parse(body) : null });
      if (req.url?.startsWith('/flaky') && received.filter((r) => r.url?.startsWith('/flaky')).length < 2) { res.statusCode = 503; res.end('busy'); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
  });
  await new Promise<void>((r) => server.listen(0, () => r()));
  port = (server.address() as any).port;
  client = await openTestDb();
  await client.createModel('scripted', 'scripted');
}, 60000);
afterAll(async () => { server.close(); await client.close(); });

describe('HTTP tools', () => {
  it('fills templates, sends an idempotency key, and retries 5xx', async () => {
    await client.createTool({
      name: 'notify', kind: 'http', description: 'Send a notification', params: [{ name: 'ticket', type: 'string' }, { name: 'msg', type: 'string' }],
      target: { method: 'POST', url: `http://127.0.0.1:${port}/flaky/{{ticket}}`, body: { text: '{{msg}}' } },
      side_effect: 'write', idempotency: 'key', retry: { max_attempts: 3, base_ms: 10 },
    });
    await client.createAgent({ name: 'notifier', model: 'scripted', tools: ['notify'], instructions: 'notify' });
    const ex = new Executor({
      db: client.db,
      model: new ScriptedModel({
        notifier: (c) => c.done('notify') ? { final: { answer: 'sent' } } : { toolCalls: [{ name: 'notify', args: { ticket: 'T-9', msg: 'hello' } }] },
      }),
    });
    const id = await client.run('notifier', 'go');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    const calls = received.filter((r) => r.url === '/flaky/T-9');
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toEqual({ text: 'hello' });
    expect(calls[0].headers['idempotency-key']).toBe(calls[1].headers['idempotency-key']);
    expect(run.steps.find((s: any) => s.tool_name === 'notify').result).toMatchObject({ ok: true });
  });
});

describe('Anthropic provider', () => {
  it('sends tools, plan hints and tool results in Messages format and parses tool_use', async () => {
    const requests: any[] = [];
    const replies = [
      { content: [{ type: 'text', text: 'checking' }, { type: 'tool_use', id: 'x', name: 'lookup', input: { q: 'a' } }], usage: { input_tokens: 100, output_tokens: 20 } },
      { content: [{ type: 'tool_use', id: 'y', name: 'final_answer', input: { answer: 'done' } }], usage: { input_tokens: 150, output_tokens: 10 } },
    ];
    const fakeFetch = (async (_url: string, init: any) => {
      requests.push(JSON.parse(init.body));
      return new Response(JSON.stringify(replies[requests.length - 1]), { status: 200 });
    }) as any;
    await client.createModel('claude', 'anthropic', { name: 'claude-sonnet-5-5', price_in_per_mtok: 3, price_out_per_mtok: 15 }, 'env:FAKE_KEY');
    await client.createTool({ name: 'lookup', kind: 'sql', description: 'Look up', params: [{ name: 'q', type: 'string' }], body: `SELECT :q::text AS q` });
    await client.createAgent({ name: 'claude_agent', model: 'claude', tools: ['lookup'], instructions: 'Be brief.' });
    process.env.FAKE_KEY = 'test-key';
    const ex = new Executor({
      db: client.db,
      model: providerRegistry({ anthropic: new AnthropicModel({ fetchImpl: fakeFetch }), scripted: new ScriptedModel({}) }),
    });
    const id = await client.run('claude_agent', 'find a');
    await ex.runUntilIdle();
    const run = await client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(run.output).toEqual({ answer: 'done' });
    expect(requests[0].tools.map((t: any) => t.name)).toEqual(['lookup', 'final_answer']);
    // cached: the system prompt, the last tool and the conversation so far are marked for prompt caching
    expect(requests[0].system).toEqual([{ type: 'text', text: expect.stringMatching(/^Be brief\.\n\nWho you are: you are Pingu/), cache_control: { type: 'ephemeral' } }]);
    expect(requests[0].tools.at(-1).cache_control).toEqual({ type: 'ephemeral' });
    expect(requests[1].messages.at(-1).content.at(-1).cache_control).toEqual({ type: 'ephemeral' });
    expect(requests[1].messages[1].content.at(-1).cache_control).toBeUndefined();
    const second = requests[1].messages;
    expect(second[1].content.find((c: any) => c.type === 'tool_use').name).toBe('lookup');
    expect(second[2].content[0].type).toBe('tool_result');
    expect(JSON.parse(second[2].content[0].content)).toEqual([{ q: 'a' }]);
    expect(Number(run.cost_usd)).toBeCloseTo((250 * 3 + 30 * 15) / 1e6, 8);
  });

  it('puts identical plan hints in the first message as a checklist', () => {
    const msgs = buildMessages({
      run: { input: 'Order A-1 broken' } as any, agent: {} as any, tools: [], steps: [], model: null,
      plan: { plan_id: 'p', source: 'identical', plan: {}, gherkin: 'Scenario: step 1 uses get_order', score: 0.9 },
    });
    expect(msgs[0].content[0].text).toContain('follow its approach unless a condition fails');
    expect(msgs[0].content[0].text).toContain('Scenario: step 1 uses get_order');
    expect(msgs[0].content[0].text).toContain('its files, agents and results are not here');
  });

  it('shows a remembered plan as its approach: steps this run can\'t take left out, that run\'s values as "…"', () => {
    const t = (name: string, side_effect: string, kind = 'sql') => ({ name, kind, side_effect, description: name, params_schema: { type: 'object', properties: {} } });
    const plan = { version: 2, nodes: [
      { group: 1, tool: 'web_search', args: { query: { value: 'US median home price' } } },
      { group: 2, tool: 'housing_dashboard_researcher', args: { task: { value: 'Build the dashboard' } } },   // a made agent, since deleted
      { group: 3, tool: 'write_file', args: { path: { value: 'notes/sources.md' }, content: { from: 'input' } } },
      { group: 4, tool: 'edit_file', args: { path: { value: 'notes/sources.md' }, old_text: { value: 'a' }, new_text: { value: 'b' } } },
      { group: 5, kind: 'answer', fields: {} }] };
    const msgs = buildMessages({
      run: { input: 'Housing dashboard' } as any, agent: { options: {} } as any, steps: [], model: null,
      tools: [t('web_search', 'read'), t('write_file', 'write'), t('edit_file', 'write')] as any,
      plan: { plan_id: 'p', source: 'identical', plan, gherkin: '', score: 0.9 },
    });
    const text = msgs[0].content[0].text;
    expect(text).toContain('1. web_search(query = "US median home price")\n2. write_file(path = …, content ← request)\n3. edit_file(path = …, old_text = …, new_text = …)\n4. answer');
    expect(text).not.toContain('housing_dashboard_researcher');
    expect(text).not.toContain('notes/sources.md');
  });

  it('hides the files and ids an earlier run read: a new conversation doesn\'t have them', () => {
    const t = (name: string, side_effect: string) => ({ name, kind: 'sql', side_effect, description: name, params_schema: { type: 'object', properties: {} } });
    const plan = { version: 2, nodes: [
      { group: 1, tool: 'list_files', args: {} },
      { group: 2, tool: 'read_file', args: { path: { value: 'outputs/docs/document-2-2.md' } } },
      { group: 3, tool: 'read_chat', args: { thread_id: { value: '0f8c1e2a-3b4c-4d5e-8f60-718293a4b5c6' } } },
      { group: 4, tool: 'web_fetch', args: { url: { value: 'https://example.com/report.pdf' } } },
      { group: 5, kind: 'answer', fields: {} }] };
    const msgs = buildMessages({
      run: { input: 'Summarize the PRD' } as any, agent: { options: {} } as any, steps: [], model: null,
      tools: [t('list_files', 'read'), t('read_file', 'read'), t('read_chat', 'read'), t('web_fetch', 'read')] as any,
      plan: { plan_id: 'p', source: 'identical', plan, gherkin: '', score: 0.9 },
    });
    const text = msgs[0].content[0].text;
    expect(text).toContain('2. read_file(path = …)\n3. read_chat(thread_id = …)\n4. web_fetch(url = "https://example.com/report.pdf")');
    expect(text).not.toContain('document-2-2');
  });
});
