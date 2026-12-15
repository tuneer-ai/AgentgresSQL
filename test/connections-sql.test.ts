/**
 * The connection statements (docs/connections.md): SHOW / CREATE / ALTER … SHARE WITH / REFRESH / DROP CONNECTION.
 * Each statement runs as the SQL the proxy turns it into (from the real proxy when it's built, else the same calls);
 * CREATE and REFRESH are carried out by the ConnectionWorker, as the person who asked, and a sign-in finishes at
 * Studio's callback or at the executor's own.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { ConnectionWorker, finishConnect } from '../src/connections.js';
import { CONNECTORS } from '../src/connectors.js';
import { decryptSecret } from '../src/secrets.js';
import { connectorCatalogSql } from '../scripts/build-connector-catalog.js';
import { fakeService, type FakeService } from './fake-mcp-service.js';
import { openTestDb } from './helpers.js';

const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentgres-key-'));
process.env.AGENTSQL_SECRET_KEY_FILE = path.join(keyDir, 'secret.key');
delete process.env.AGENTSQL_SECRET_KEY;
delete process.env.AGENTSQL_OAUTH_REDIRECT;

const bin = process.env.AGENTSQL_PROXY_BIN ?? new URL('../proxy/target/release/agentsql-proxy', import.meta.url).pathname;
const haveProxy = fs.existsSync(bin);
const FALLBACK: [RegExp, (m: RegExpMatchArray) => string][] = [   // the proxy's output, for runs without a built proxy
  [/^SHOW CONNECTIONS$/i, () => 'SELECT * FROM agentsql.show_connections()'],
  [/^SHOW CONNECTION (\w+)$/i, (m) => `SELECT * FROM agentsql.show_connection('${m[1]}')`],
  [/^REFRESH CONNECTION (\w+)$/i, (m) => `SELECT * FROM agentsql.refresh_connection('${m[1]}')`],
  [/^DROP CONNECTION (IF EXISTS )?(\w+)$/i, (m) => `SELECT agentsql.drop_connection('${m[2]}', ${!!m[1]}) AS dropped`],
  [/^ALTER CONNECTION (\w+) SHARE WITH \((.*)\)$/i, (m) => `SELECT agentsql.share_connection('${m[1]}', ARRAY[${m[2].split(',').map((a) => `'${a.trim()}'`).join(', ')}]::text[]) AS shared_with`],
  [/^CREATE CONNECTION (\w+) URL '([^']+)'(?: WITH \((.*)\))?$/i, (m) => `SELECT * FROM agentsql.create_connection('${m[1]}', NULL, '${m[2]}', '${opts(m[3])}'::jsonb)`],
  [/^CREATE CONNECTION (\w+) FROM CATALOG(?: (\w+))?(?: WITH \((.*)\))?$/i, (m) => `SELECT * FROM agentsql.create_connection('${m[1]}', '${m[2] ?? m[1]}', NULL, '${opts(m[3])}'::jsonb)`],
];
function opts(s?: string) {
  return JSON.stringify(Object.fromEntries((s ?? '').split(',').filter(Boolean).map((kv) => kv.split('=').map((x) => x.trim().replace(/^'|'$/g, '')))));
}
const translate = (sql: string) => haveProxy ? execFileSync(bin, ['translate', sql], { encoding: 'utf8' }).trim()
  : (() => { for (const [re, f] of FALLBACK) { const m = sql.match(re); if (m) return f(m); } throw new Error(`no fallback for ${sql}`); })();

let c: AgentSQL;
const run = async (sql: string) => (await c.sql(translate(sql))).rows;
const services: FakeService[] = [];
const redirect = 'http://localhost:7700/oauth/callback';
const worker = () => new ConnectionWorker(c.db, { id: 'test', redirect: () => redirect });

async function follow(link: string) {
  const r = await fetch(link, { redirect: 'manual' });
  const back = new URL(r.headers.get('location')!);
  return { back, code: back.searchParams.get('code'), state: back.searchParams.get('state') };
}
const freePort = () => new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });

beforeAll(async () => {
  c = await openTestDb();
  await c.createModel('scripted', 'scripted');
  for (const n of ['super_agent', 'helper']) await c.createAgent({ name: n, model: 'scripted', instructions: 'x', tools: [] });
}, 60000);
afterAll(async () => { await c?.close(); for (const s of services) await s.close(); fs.rmSync(keyDir, { recursive: true, force: true }); });

describe('connection statements', () => {
  it('the catalog in SQL is the one in src/connectors.ts', async () => {
    expect(fs.readFileSync(new URL('../sql/repeatable/R__21_connector_catalog.sql', import.meta.url), 'utf8'), 'run npm run build:connectors').toBe(connectorCatalogSql());
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.connector_catalog`)).rows[0].n).toBe(CONNECTORS.length);
  });

  it('CREATE CONNECTION … URL with sign-in: queued, the worker prepares the link, the callback finishes it', async () => {
    const svc = await fakeService('oauth'); services.push(svc);
    const [r] = await run(`CREATE CONNECTION tracker URL '${svc.url}' WITH (auth = oauth, title = 'Tracker')`);
    expect(r).toMatchObject({ name: 'tracker', status: 'pending' });
    expect(r.note).toMatch(/SHOW CONNECTIONS shows the link/);
    expect((await run('SHOW CONNECTIONS'))[0]).toMatchObject({ name: 'tracker', status: 'connecting', sign_in: null });

    expect(await worker().drain()).toBe(1);
    const shown = (await run('SHOW CONNECTIONS'))[0];
    expect(shown).toMatchObject({ name: 'tracker', title: 'Tracker', status: 'pending', auth: 'oauth', shared_with: 'all agents' });
    expect(shown.sign_in).toMatch(/\/authorize\?/);
    expect(await worker().drain()).toBe(0);   // nothing left to do

    const { back, code, state } = await follow(shown.sign_in);
    expect(back.origin + back.pathname).toBe(redirect);
    expect(await finishConnect(c.db, { code, state })).toEqual({ name: 'tracker', title: 'Tracker', tools: 2 });
    expect((await run('SHOW CONNECTIONS'))[0]).toMatchObject({ status: 'connected', tools: 2, sign_in: null, error: null });
    expect(await run('SHOW CONNECTION tracker')).toEqual([
      { tool: 'tracker__create_issue', does: 'changes things', description: 'Open an issue (Tracker)' },
      { tool: 'tracker__list_issues', does: 'reads', description: 'List open issues (Tracker)' }]);
  }, 60000);

  it('tokens come from the environment of whatever connects, never from the SQL', async () => {
    const tok = await fakeService('token', { token: 'sk_test_42' }); services.push(tok);
    await expect(run(`CREATE CONNECTION billing URL '${tok.url}' WITH (token = 'sk_test_42')`)).rejects.toThrow(/give the token as env:NAME/);
    delete process.env.TEST_BILLING_TOKEN;
    await run(`CREATE CONNECTION billing URL '${tok.url}' WITH (token = 'env:TEST_BILLING_TOKEN')`);
    await worker().drain();
    expect((await run('SHOW CONNECTIONS')).find((x: any) => x.name === 'billing')).toMatchObject({ status: 'error', error: expect.stringMatching(/TEST_BILLING_TOKEN is not set where the connection is made/) });
    process.env.TEST_BILLING_TOKEN = 'sk_test_42';
    await run(`CREATE CONNECTION billing URL '${tok.url}' WITH (token = 'env:TEST_BILLING_TOKEN')`);
    await worker().drain();
    expect((await run('SHOW CONNECTIONS')).find((x: any) => x.name === 'billing')).toMatchObject({ status: 'connected', tools: 2, auth: 'token' });
    const row = (await c.sql(`SELECT secret, request FROM agentsql.connections WHERE name = 'billing'`)).rows[0];
    expect(row.request).toBeNull();
    expect(row.secret).not.toContain('sk_test_42');
    expect(decryptSecret(row.secret)).toEqual({ token: 'sk_test_42' });
  }, 60000);

  it('FROM CATALOG knows the catalog, and what each entry needs', async () => {
    await expect(run('CREATE CONNECTION nope FROM CATALOG')).rejects.toThrow(/no "nope" in the connector catalog/);
    await expect(run('CREATE CONNECTION github FROM CATALOG')).rejects.toThrow(/GitHub needs a token: WITH \(token = 'env:NAME'\)/);
    const [r] = await run(`CREATE CONNECTION gh FROM CATALOG github WITH (token = 'env:SOME_PAT')`);
    expect(r.status).toBe('pending');
    expect((await c.sql(`SELECT connector, url, auth FROM agentsql.connections WHERE name = 'gh'`)).rows[0])
      .toEqual({ connector: 'github', url: 'https://api.githubcopilot.com/mcp/', auth: 'token' });
    await run('DROP CONNECTION gh');
  });

  it('ALTER … SHARE WITH keeps Pingu; REFRESH lists the tools again; DROP removes them', async () => {
    expect((await run('ALTER CONNECTION tracker SHARE WITH (helper)'))[0].shared_with).toEqual(['super_agent', 'app_builder', 'helper']);
    expect((await run('SHOW CONNECTIONS')).find((x: any) => x.name === 'tracker').shared_with).toBe('super_agent, app_builder, helper');
    const [r] = await run('REFRESH CONNECTION tracker');
    expect(r).toMatchObject({ name: 'tracker', status: 'refreshing' });
    expect((await run('SHOW CONNECTIONS')).find((x: any) => x.name === 'tracker').status).toBe('refreshing');
    await worker().drain();
    expect((await run('SHOW CONNECTIONS')).find((x: any) => x.name === 'tracker')).toMatchObject({ status: 'connected', tools: 2 });
    expect((await run('DROP CONNECTION tracker'))[0].dropped).toBe(true);
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.tools WHERE name LIKE 'tracker__%' AND is_current`)).rows[0].n).toBe(0);
    expect((await run('DROP CONNECTION IF EXISTS tracker'))[0].dropped).toBe(false);
    await expect(run('DROP CONNECTION tracker')).rejects.toThrow(/no connection tracker/);
    await expect(run('REFRESH CONNECTION tracker')).rejects.toThrow(/no connection tracker/);
  }, 60000);

  it("an executor with no Studio around finishes the sign-in at its own callback", async () => {
    const svc = await fakeService('oauth'); services.push(svc);
    const port = await freePort();
    process.env.AGENTSQL_OAUTH_PORT = String(port);
    try {
      await run(`CREATE CONNECTION desk URL '${svc.url}' WITH (auth = oauth)`);
      await new ConnectionWorker(c.db, { id: 'executor' }).drain();
      const link = (await run('SHOW CONNECTIONS')).find((x: any) => x.name === 'desk').sign_in;
      const { back } = await follow(link);
      expect(back.origin).toBe(`http://127.0.0.1:${port}`);
      const page = await fetch(back);
      expect(page.status).toBe(200);
      expect(await page.text()).toMatch(/is connected: 2 tools added/);
      expect((await run('SHOW CONNECTIONS')).find((x: any) => x.name === 'desk')).toMatchObject({ status: 'connected', tools: 2 });
    } finally { delete process.env.AGENTSQL_OAUTH_PORT; }
  }, 60000);
});
