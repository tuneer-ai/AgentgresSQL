import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { verifySignature } from '../src/functions.js';
import { ScriptedModel } from '../src/models.js';
import { openTestDb } from './helpers.js';

let client: AgentSQL;
beforeAll(async () => {
  client = await openTestDb();
  await client.createModel('scripted', 'scripted');
}, 60000);
afterAll(async () => { await client.close(); });

/** An agent that calls the given tool calls once, then answers with what came back. */
async function runCalls(name: string, tools: string[], calls: { name: string; args: any }[], exOpts: any = {}) {
  await client.createAgent({ name, model: 'scripted', tools, instructions: 'x' });
  const ex = new Executor({ db: client.db, model: new ScriptedModel({
    [name]: (c) => c.steps.some((s) => s.kind === 'tool') ? { final: { answer: 'done' } } : { toolCalls: calls },
  }), ...exOpts });
  const id = await client.run(name, 'go');
  await ex.runUntilIdle(60000);
  await ex.stop();
  const run = await client.getRun(id);
  return run.steps.filter((s: any) => s.kind === 'tool');
}

describe('Python code tools (Pyodide sandbox)', () => {
  it('runs fixed and model-written Python with the standard library, isolated, with time limits', async () => {
    await client.createTool({ name: 'py_stats', kind: 'code', description: 'Mean and spread', params: [{ name: 'xs', type: 'array' }],
      body: 'import statistics\nprint("computing")\n{"mean": statistics.mean(args["xs"]), "stdev": round(statistics.stdev(input["xs"]), 3)}',
      sandbox: { language: 'python', timeout_ms: 5000 } });
    await client.createTool({ name: 'run_python', kind: 'code', description: 'Run Python; `input` holds the input; the last expression is the result',
      params: [{ name: 'code', type: 'string' }, { name: 'input', type: 'object', required: false }], sandbox: { language: 'python', timeout_ms: 1500 } });
    const steps = await runCalls('py_agent', ['py_stats', 'run_python'], [
      { name: 'py_stats', args: { xs: [2, 4, 4, 4, 5, 5, 7, 9] } },
      { name: 'run_python', args: { code: 'import json, re\nsorted(re.findall(r"\\d+", input["s"]), key=int)', input: { s: 'a10b2c33' } } },
      { name: 'run_python', args: { code: 'import socket\ns = socket.socket()\ns.connect(("127.0.0.1", 5432))' } },
      { name: 'run_python', args: { code: 'import js' } },
      { name: 'run_python', args: { code: 'open("/etc/passwd").read()' } },
      { name: 'run_python', args: { code: 'while True:\n    pass' } },
      { name: 'run_python', args: { code: 'from datetime import date\ndate(2026, 11, 21)' } },
    ]);
    expect(steps[0].result).toEqual({ value: { mean: 5, stdev: 2.138 }, logs: ['computing'] });
    expect(steps[1].result.value).toEqual(['2', '10', '33']);
    expect(steps[2]).toMatchObject({ status: 'failed', error: { class: 'code_error' } });
    expect(steps[2].error.message).toMatch(/unreachable|not permitted|disabled/i);
    expect(steps[3].error.message).toMatch(/not available in the sandbox/);
    expect(steps[4].error.message).toMatch(/No such file/);
    expect(steps[5]).toMatchObject({ status: 'failed', error: { class: 'timeout' } });
    expect(steps[6].result.value).toBe('2026-11-21');   // non-JSON values come back as strings
  }, 120000);
});

describe('function tools', () => {
  it('rejects a function tool without exactly one target', async () => {
    await expect(client.createTool({ name: 'bad_fn', kind: 'function', description: 'x', params: [] })).rejects.toThrow(/AS104/);
    await expect(client.createTool({ name: 'bad_fn', kind: 'function', description: 'x', params: [], target: { lambda: 'a', command: 'b' } })).rejects.toThrow(/AS104/);
  });

  it('invokes a Lambda function with the standard request and reads its reply', async () => {
    const sent: any[] = [];
    let throttles = 1;
    const lambda = {
      async send(cmd: any) {
        const req = JSON.parse(Buffer.from(cmd.input.Payload).toString());
        sent.push({ fn: cmd.input.FunctionName, type: cmd.input.InvocationType, req });
        const reply = (p: unknown, extra: any = {}) => ({ StatusCode: 200, Payload: Buffer.from(JSON.stringify(p)), ...extra });
        if (cmd.input.FunctionName === 'score') return reply({ result: { score: req.args.claim_id === 'C-1' ? 0.2 : 0.9 } });
        if (cmd.input.FunctionName === 'plain') return reply([1, 2, 3]);
        if (cmd.input.FunctionName === 'refuses') return reply({ error: { message: 'claim is closed', code: 'CLOSED' } });
        if (cmd.input.FunctionName === 'crashes') return reply({ errorType: 'KeyError', errorMessage: "'amount'" }, { FunctionError: 'Unhandled' });
        if (cmd.input.FunctionName === 'busy' && throttles-- > 0) throw Object.assign(new Error('Rate exceeded'), { name: 'TooManyRequestsException' });
        if (cmd.input.FunctionName === 'busy') return reply({ result: 'ok after retry' });
        throw Object.assign(new Error('Function not found'), { name: 'ResourceNotFoundException' });
      },
    };
    for (const [name, fn] of [['fn_score', 'score'], ['fn_plain', 'plain'], ['fn_refuses', 'refuses'], ['fn_crashes', 'crashes'], ['fn_busy', 'busy'], ['fn_missing', 'missing']]) {
      await client.createTool({ name, kind: 'function', description: name, params: [{ name: 'claim_id', type: 'string', required: false }],
        target: { lambda: fn }, retry: { max_attempts: 3, base_ms: 10 } } as any);
    }
    const steps = await runCalls('lambda_agent', ['fn_score', 'fn_plain', 'fn_refuses', 'fn_crashes', 'fn_busy', 'fn_missing'], [
      { name: 'fn_score', args: { claim_id: 'C-1' } }, { name: 'fn_plain', args: {} }, { name: 'fn_refuses', args: {} },
      { name: 'fn_crashes', args: {} }, { name: 'fn_busy', args: {} }, { name: 'fn_missing', args: {} },
    ], { functions: { lambda } });

    expect(steps[0].result).toEqual({ score: 0.2 });
    expect(steps[1].result).toEqual([1, 2, 3]);
    expect(steps[2]).toMatchObject({ status: 'failed', error: { class: 'tool_error', message: 'claim is closed', code: 'CLOSED' } });
    expect(steps[3]).toMatchObject({ status: 'failed', error: { class: 'function_error', message: "KeyError: 'amount'" } });
    expect(steps[4]).toMatchObject({ status: 'committed', result: 'ok after retry' });
    expect(steps[5]).toMatchObject({ status: 'failed', error: { class: 'config' } });

    const first = sent.find((s) => s.fn === 'score');
    expect(first.type).toBe('RequestResponse');
    expect(first.req).toMatchObject({ tool: 'fn_score', version: 1, args: { claim_id: 'C-1' }, sandbox: 'live' });
    expect(first.req.run_id).toBe(steps[0].run_id);
    expect(first.req.step_id).toBe(steps[0].step_id);
    expect(first.req.idempotency_key).toMatch(/^[0-9a-f]{32}$/);
    expect(sent.filter((s) => s.fn === 'busy')).toHaveLength(2);      // throttled once, retried
    expect(sent.filter((s) => s.fn === 'missing')).toHaveLength(1);   // configuration errors aren't retried
  });

  it('calls an HTTP endpoint with a signed request; retries 5xx, not 4xx', async () => {
    process.env.TEST_FN_KEY = 'shh';
    const seen: { path: string; valid: boolean; body: any }[] = [];
    let fails = 1;
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        seen.push({ path: req.url!, valid: verifySignature(body, req.headers['x-agentsql-signature'] as string, 'shh'), body: JSON.parse(body) });
        res.setHeader('content-type', 'application/json');
        if (req.url === '/flaky' && fails-- > 0) { res.statusCode = 503; res.end('{"error":{"message":"warming up"}}'); return; }
        if (req.url === '/bad') { res.statusCode = 422; res.end('{"error":{"message":"email is invalid"}}'); return; }
        res.end(JSON.stringify({ result: { echoed: JSON.parse(body).args } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    for (const p of ['ok', 'flaky', 'bad']) {
      await client.createTool({ name: `http_${p}`, kind: 'function', description: p, params: [{ name: 'email', type: 'string' }],
        target: { http: { url: `${base}/${p}`, signing_secret: 'env:TEST_FN_KEY' } }, retry: { max_attempts: 3, base_ms: 10 } } as any);
    }
    const steps = await runCalls('http_fn_agent', ['http_ok', 'http_flaky', 'http_bad'], [
      { name: 'http_ok', args: { email: 'a@x.com' } }, { name: 'http_flaky', args: { email: 'b@x.com' } }, { name: 'http_bad', args: { email: 'nope' } },
    ]);
    server.close();
    expect(steps[0].result).toEqual({ echoed: { email: 'a@x.com' } });
    expect(steps[1]).toMatchObject({ status: 'committed', result: { echoed: { email: 'b@x.com' } } });
    expect(steps[2]).toMatchObject({ status: 'failed', error: { class: 'tool_error', message: 'HTTP 422: email is invalid' } });
    expect(seen.every((s) => s.valid)).toBe(true);
    expect(seen.filter((s) => s.path === '/flaky')).toHaveLength(2);
    expect(seen.filter((s) => s.path === '/bad')).toHaveLength(1);
    // the three calls run concurrently, so requests can arrive in any order
    expect(seen.find((s) => s.path === '/ok')?.body).toMatchObject({ tool: 'http_ok', args: { email: 'a@x.com' } });
  });

  it('runs a local command only when allowed (development)', async () => {
    await client.createTool({ name: 'local_fn', kind: 'function', description: 'local', params: [{ name: 'n', type: 'number' }],
      target: { command: `python3 -c "import sys, json; r = json.load(sys.stdin); print(json.dumps({'result': r['args']['n'] * 2}))"` } } as any);
    let steps = await runCalls('local_off', ['local_fn'], [{ name: 'local_fn', args: { n: 21 } }]);
    expect(steps[0]).toMatchObject({ status: 'failed', error: { class: 'config' } });
    steps = await runCalls('local_on', ['local_fn'], [{ name: 'local_fn', args: { n: 21 } }], { functions: { allowLocalCommands: true } });
    expect(steps[0]).toMatchObject({ status: 'committed', result: 42 });
  });
});
