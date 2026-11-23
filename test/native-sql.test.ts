/**
 * Native SQL end to end: schema migration, the executor and the client all connect through
 * agentsql-proxy, and the agent is defined, run and approved with native statements.
 * Needs AGENTSQL_TEST_PG (a postgres:// URL) and AGENTSQL_PROXY_BIN (the built proxy binary).
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

const pgUrl = process.env.AGENTSQL_TEST_PG;
const bin = process.env.AGENTSQL_PROXY_BIN;

async function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => res(p));
    });
  });
}
async function waitForPort(port: number, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await new Promise<boolean>((res) => {
      const c = net.connect(port, '127.0.0.1', () => { c.end(); res(true); }).on('error', () => res(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('proxy did not start');
}

describe.skipIf(!pgUrl || !bin)('native SQL through agentsql-proxy', () => {
  let proxy: ChildProcess;
  let client: AgentSQL;
  let dbUrl: string;

  beforeAll(async () => {
    const name = `agentsql_native_${Date.now()}`;
    const admin = await AgentSQL.open(pgUrl!, {}, { migrate: false });
    await admin.sql(`CREATE DATABASE ${name}`);
    await admin.close();
    const up = new URL(pgUrl!);
    const port = await freePort();
    proxy = spawn(bin!, ['--listen', `127.0.0.1:${port}`, '--upstream', `${up.hostname}:${up.port || 5432}`], { stdio: 'ignore' });
    await waitForPort(port);
    const via = new URL(pgUrl!);
    via.hostname = '127.0.0.1';
    via.port = String(port);
    via.pathname = `/${name}`;
    dbUrl = via.toString();
    client = await AgentSQL.open(dbUrl);   // the schema migration itself goes through the proxy
  }, 60000);
  afterAll(async () => { await client?.close(); proxy?.kill(); });

  it('defines, runs, signs off and governs an agent in native SQL', async () => {
    await client.db.exec(`
      CREATE TABLE orders (id text PRIMARY KEY, amount numeric);
      INSERT INTO orders VALUES ('A-1042', 42), ('A-2001', 900);

      CREATE MODEL scripted PROVIDER scripted;

      CREATE TOOL get_order KIND sql PARAMS (order_id text DESCRIPTION 'Order ID like A-1042')
        DESCRIPTION 'Fetch an order'
        AS $$SELECT id, amount::float8 AS amount FROM orders WHERE id = :order_id$$;

      CREATE TOOL refund_calc KIND code PARAMS (amount numeric) DESCRIPTION 'Refund after the 10% restocking fee'
        AS 'Math.round(input.amount * 0.9 * 100) / 100';

      CREATE AGENT refund_agent MODEL scripted TOOLS (get_order, refund_calc)
        INSTRUCTIONS 'Look up the order and work out the refund.'
        OUTPUT (decision text CHECK IN ('approve', 'deny'), amount numeric)
        WITH (plan_approval, max_steps = 10);

      CREATE POLICY refund_limit ON TOOL refund_calc BEFORE CALL
        CHECK (:amount <= 500) ELSE DENY MESSAGE 'Refunds over $500 are not automatic';
    `);

    const ex = new Executor({ db: client.db, model: new ScriptedModel({
      refund_agent: {
        plan: () => '1. get_order\n2. refund_calc\n3. answer',
        act: (c) => {
          const id = String(c.input).match(/[A-Z]-\d+/)![0];
          const order = c.done('get_order')?.result[0];
          if (!order) return { toolCalls: [{ name: 'get_order', args: { order_id: id } }] };
          const calc = c.last('refund_calc');
          if (!calc) return { toolCalls: [{ name: 'refund_calc', args: { amount: order.amount } }] };
          return calc.status === 'committed'
            ? { final: { decision: 'approve', amount: calc.result.value } }
            : { final: { decision: 'deny', amount: 0 } };
        },
      },
    }) });

    // run with a bind parameter: node-postgres uses the extended protocol
    const runA = (await client.sql('RUN AGENT refund_agent WITH INPUT $1', ['Order A-1042 arrived broken'])).rows[0].run_id;
    await ex.runUntilIdle();
    expect(await client.status(runA)).toBe('waiting');   // plan needs sign-off
    const pending = (await client.sql('SHOW APPROVALS')).rows;
    expect(pending.map((p: any) => p.policy_name)).toEqual(['plan_approval']);

    await client.sql('APPROVE PLAN FOR RUN $1 BECAUSE $2 BY $3', [runA, 'fine', 'lead@acme']);
    await ex.runUntilIdle();
    const a = await client.getRun(runA);
    expect(a.status).toBe('succeeded');
    expect(a.output).toEqual({ decision: 'approve', amount: 37.8 });

    // the policy written in native SQL blocks the large refund
    const runB = (await client.sql(`RUN AGENT refund_agent INPUT 'Order A-2001 arrived broken'`)).rows[0].run_id;
    await ex.runUntilIdle();
    await client.sql(`APPROVE PLAN FOR RUN '${runB}'`);
    await ex.runUntilIdle();
    const b = await client.getRun(runB);
    expect(b.output).toEqual({ decision: 'deny', amount: 0 });
    const calc = b.steps.find((s: any) => s.tool_name === 'refund_calc');
    expect(calc.status).toBe('blocked');
    expect(calc.policy_result.at(-1).message).toBe('Refunds over $500 are not automatic');

    const steps = (await client.sql('SHOW RUN $1', [runA])).rows;
    expect(steps.map((s: any) => s.kind)).toEqual(['plan', 'tool', 'tool', 'output']);
    await ex.stop();
  });

  it('passes the tool and agent options added for external tools and recovery', async () => {
    await client.db.exec(`
      CREATE TOOL gh_releases KIND http PARAMS (owner text, repo text) DESCRIPTION 'Releases'
        TARGET HTTP GET 'https://api.github.com/repos/{{owner}}/{{repo}}/releases'
        WITH (headers = JSON '{"authorization": "Bearer {{env:GITHUB_TOKEN}}"}', select = ('tag_name', 'author.login'),
              max_result_bytes = 0, retry = JSON '{"max_attempts": 3, "max_wait_ms": 5000}');
      CREATE TOOL py_native KIND code PARAMS (code text) DESCRIPTION 'Run Python' WITH (language = python, timeout_ms = 3000);
      CREATE TOOL cmd_native KIND function PARAMS (t text) DESCRIPTION 'x' TARGET COMMAND 'python3 h.py'
        WITH (cwd = '/tmp', env = JSON '{"TOKEN": "env:MY_TOKEN"}');
      CREATE AGENT recovering MODEL scripted TOOLS (gh_releases, py_native) INSTRUCTIONS 'x' WITH (max_repeated_failures = 5);
    `);
    const t = Object.fromEntries((await client.sql(`SELECT name, target, sandbox, retry, max_result_bytes FROM agentsql.tools
      WHERE name IN ('gh_releases', 'py_native', 'cmd_native') AND is_current`)).rows.map((r: any) => [r.name, r]));
    expect(t.gh_releases.target).toMatchObject({ method: 'GET', select: ['tag_name', 'author.login'], headers: { authorization: 'Bearer {{env:GITHUB_TOKEN}}' } });
    expect(t.gh_releases).toMatchObject({ max_result_bytes: 0, retry: { max_attempts: 3, max_wait_ms: 5000 } });
    expect(t.py_native.sandbox).toEqual({ language: 'python', timeout_ms: 3000 });
    expect(t.cmd_native.target).toEqual({ command: 'python3 h.py', cwd: '/tmp', env: { TOKEN: 'env:MY_TOKEN' } });
    expect((await client.sql(`SELECT options FROM agentsql.agents WHERE name = 'recovering'`)).rows[0].options).toMatchObject({ max_repeated_failures: 5 });
    await expect(client.db.exec(`CREATE TOOL typo KIND code PARAMS (code text) WITH (langauge = python)`)).rejects.toThrow(/AS105.*langauge/);
    await expect(client.db.exec(`CREATE TOOL misplaced KIND http TARGET HTTP GET 'https://x' WITH (language = python)`)).rejects.toThrow(/code tools only/);
  });

  it('grants and revokes in native SQL', async () => {
    await client.db.exec(`
      CREATE TABLE tool (id int);                                   -- a Postgres table called tool
      GRANT SELECT ON tool TO PUBLIC;                               -- Postgres's GRANT, passed through
      SET SECURITY MODE enforced;
      CREATE PRINCIPAL "alice@acme.com";
      CREATE PRINCIPAL bob;
      GRANT INVOKE ON AGENT refund_agent TO "alice@acme.com" WITH TOOLS;
      GRANT CREATE AGENT, CREATE TOOL OF KIND sql TO bob;
      GRANT APPROVE ON POLICY refund_limit TO bob WITH GRANT OPTION;
    `);
    expect((await client.sql('SHOW SECURITY MODE')).rows[0].security_mode).toBe('enforced');
    const alice = (await client.sql(`SHOW GRANTS FOR "alice@acme.com"`)).rows.map((r: any) => `${r.object_kind}:${r.object_name}:${r.privilege}`);
    expect(alice).toEqual(expect.arrayContaining(['agent:refund_agent:INVOKE', 'tool:get_order:EXECUTE', 'tool:refund_calc:EXECUTE']));
    const onPolicy = (await client.sql('SHOW GRANTS ON POLICY refund_limit')).rows.find((r: any) => r.grantee === 'bob');
    expect(onPolicy).toMatchObject({ privilege: 'APPROVE', grant_option: true });
    expect((await client.sql(`SELECT has_table_privilege('public', 'tool', 'SELECT') AS ok`)).rows[0].ok).toBe(true);

    await client.db.exec(`REVOKE INVOKE ON AGENT refund_agent FROM "alice@acme.com" WITH TOOLS`);
    expect((await client.sql(`SHOW GRANTS FOR "alice@acme.com"`)).rows.filter((r: any) => r.object_name === 'refund_agent')).toEqual([]);

    await client.db.exec(`ALTER AGENT refund_agent OWNER TO bob`);
    expect((await client.sql(`SELECT owner FROM agentsql.agents WHERE name = 'refund_agent' AND is_current`)).rows[0].owner).toBe('bob');
    await expect(client.db.exec(`GRANT FLY ON AGENT refund_agent TO bob`)).rejects.toThrow(/unknown privilege FLY/);
    await client.db.exec(`SET SECURITY MODE open`);
  });

  it('connects over TLS when the proxy requires it', async () => {
    // a self-signed certificate for localhost (openssl ships with macOS and the CI runners)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-tls-'));
    const crt = path.join(dir, 'server.crt'), key = path.join(dir, 'server.key');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', crt], { stdio: 'ignore' });
    const up = new URL(pgUrl!);
    const port = await freePort();
    const p = spawn(bin!, ['--listen', `127.0.0.1:${port}`, '--upstream', `${up.hostname}:${up.port || 5432}`,
      '--tls-cert', crt, '--tls-key', key, '--require-tls'], { stdio: 'ignore' });
    try {
      await waitForPort(port);
      const u = new URL(dbUrl);
      u.hostname = 'localhost';
      u.port = String(port);
      // verified against the certificate we just made
      const secure = await AgentSQL.open(u.toString(), {}, { migrate: false, pool: { ssl: { ca: fs.readFileSync(crt, 'utf8') } } });
      expect((await secure.sql('SHOW AGENTS')).rows.map((r: any) => r.name)).toContain('refund_agent');
      await secure.close();
      // without TLS the proxy refuses the connection
      const plain = await AgentSQL.open(u.toString(), {}, { migrate: false, pool: { ssl: false } });
      await expect(plain.sql('SELECT 1')).rejects.toThrow(/requires TLS/);
      await plain.close();
    } finally {
      p.kill();
    }
  });
});
