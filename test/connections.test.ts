/**
 * Connections (V0024, src/connections.ts): connect a service from the catalog or by URL, with OAuth (sign-in through
 * the service, tokens kept encrypted and refreshed), an API token, or nothing; its tools become MCP tools agents
 * use through the gate; sharing with some agents only; disconnecting. Against a local fake service.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, systemPrompt } from '../src/models.js';
import { connectionName, connectionToolName, finishConnect, startConnect } from '../src/connections.js';
import { CONNECTORS, connectorById } from '../src/connectors.js';
import { OAUTH_APPS, authorizeUrl, exchangeCode } from '../src/oauth-apps.js';
import { ACTIONS, QUERIES, createStudio } from '../src/studio.js';
import { decryptSecret, encryptSecret } from '../src/secrets.js';
import { fakeService, type FakeService } from './fake-mcp-service.js';
import { openTestDb } from './helpers.js';

const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentgres-key-'));
process.env.AGENTSQL_SECRET_KEY_FILE = path.join(keyDir, 'secret.key');
delete process.env.AGENTSQL_SECRET_KEY;

let c: AgentSQL;
const services: FakeService[] = [];
const ctx = () => ({ client: c, opts: {} } as any);
const redirect = 'http://localhost:7700/oauth/callback';

/** Follow the sign-in link the way the browser would: the fake service approves and redirects back with a code. */
async function signIn(authorizeUrl: string) {
  const r = await fetch(authorizeUrl, { redirect: 'manual' });
  expect(r.status).toBe(302);
  const back = new URL(r.headers.get('location')!);
  expect(back.origin + back.pathname).toBe(redirect);
  return { code: back.searchParams.get('code'), state: back.searchParams.get('state') };
}

/** An agent that calls the given tools in turn, then answers. */
async function runCalls(agent: string, list: { name: string; args: any }[]) {
  const model = new ScriptedModel({ [agent]: (s: any) => {
    const n = s.steps.filter((x: any) => x.kind === 'tool').length;
    return n < list.length ? { toolCalls: [list[n]] } : { final: { answer: 'done' } };
  } } as any);
  const runId = await c.run(agent, 'go', { memory: 'off' });
  const ex = new Executor({ db: c.db, id: 'conn-test', model });
  await ex.runUntilIdle(); await ex.stop();
  return (await c.sql(`SELECT tool_name, status, result, coalesce(error->>'message', policy_result->0->>'message') AS why
    FROM agentsql.steps WHERE run_id = $1 AND kind = 'tool' ORDER BY seq`, [runId])).rows;
}

beforeAll(async () => {
  c = await openTestDb();
  await c.createModel('scripted', 'scripted');
  for (const n of ['helper', 'other']) await c.createAgent({ name: n, model: 'scripted', instructions: 'Help.', tools: [] });
}, 60000);
afterAll(async () => { await c?.close(); for (const s of services) await s.close(); fs.rmSync(keyDir, { recursive: true, force: true }); });

describe('connections', () => {
  it('names connections and their tools within what model APIs accept', () => {
    expect(connectionName('Jira & Confluence')).toBe('jira_confluence');
    expect(connectionName('3D tools!')).toBe('d_tools');
    expect(connectionToolName('github', 'create_pull_request')).toBe('github__create_pull_request');
    const long = connectionToolName('atlassian', 'x'.repeat(80));
    expect(long.length).toBe(64);
    expect(long).toMatch(/^atlassian__x+_[0-9a-f]{6}$/);
    expect(new Set(CONNECTORS.map((k) => k.id)).size).toBe(CONNECTORS.length);
    for (const k of CONNECTORS) expect(k.url, k.id).toMatch(/^https:\/\//);
  });

  it('keeps credentials encrypted with a key the database never sees', () => {
    const sealed = encryptSecret({ token: 'ghp_secret' });
    expect(sealed).toMatch(/^v1:/);
    expect(sealed).not.toContain('ghp_secret');
    expect(decryptSecret(sealed)).toEqual({ token: 'ghp_secret' });
    expect(fs.statSync(process.env.AGENTSQL_SECRET_KEY_FILE!).mode & 0o077).toBe(0);   // only the owner reads the key file
    const tampered = sealed.slice(0, -4) + (sealed.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    expect(() => decryptSecret(tampered)).toThrow(/different secret key/);
  });

  it('OAuth: registers itself, sends the person to sign in, keeps the tokens encrypted, registers the tools', async () => {
    const svc = await fakeService('oauth'); services.push(svc);
    const start = await startConnect(c, { url: svc.url, title: 'Tracker', auth: 'oauth' }, redirect);
    expect(start).toMatchObject({ name: 'tracker', status: 'pending' });
    expect(start.authorize_url).toMatch(/\/authorize\?/);
    expect(new URL(start.authorize_url!).searchParams.get('code_challenge_method')).toBe('S256');
    expect(svc.issued.registrations).toBe(1);

    const back = await signIn(start.authorize_url!);
    const done = await finishConnect(c.db, back);
    expect(done).toEqual({ name: 'tracker', title: 'Tracker', tools: 2 });
    // the reply's state works once
    await expect(finishConnect(c.db, back)).rejects.toThrow(/unknown or was already used/);

    const row = (await c.sql(`SELECT * FROM agentsql.connections WHERE name = 'tracker'`)).rows[0];
    expect(row).toMatchObject({ status: 'connected', auth: 'oauth', oauth_state: null, tools: ['tracker__create_issue', 'tracker__list_issues'] });
    expect(row.secret).toMatch(/^v1:/);
    expect(row.secret).not.toMatch(/access_token|refresh_token/);
    expect(decryptSecret(row.secret).tokens.access_token).toBeTruthy();

    const tools = (await c.sql(`SELECT name, kind, side_effect, idempotency, target, params_schema FROM agentsql.tools WHERE name LIKE 'tracker__%' AND is_current ORDER BY name`)).rows;
    expect(tools.map((t: any) => [t.name, t.kind, t.side_effect, t.idempotency])).toEqual([
      ['tracker__create_issue', 'mcp', 'write', 'none'], ['tracker__list_issues', 'mcp', 'read', 'natural']]);
    expect(tools[0].target).toEqual({ server: 'tracker', tool: 'create_issue' });
    // the server's own schema, nested objects included
    expect(tools[0].params_schema.properties.meta).toEqual({ type: 'object', properties: { priority: { type: 'integer' } } });
  }, 60000);

  it('agents use the tools through the gate; an expired token is refreshed and saved', async () => {
    const svc = services[0];
    const steps = await runCalls('helper', [{ name: 'tracker__create_issue', args: { title: 'Fix login' } }]);
    expect(steps.map((s: any) => [s.tool_name, s.status])).toEqual([['tracker__create_issue', 'committed']]);
    expect(steps[0].result).toEqual({ id: 7, title: 'Fix login' });
    expect(svc.calls.at(-1)).toMatchObject({ tool: 'create_issue', args: { title: 'Fix login' } });

    const before = decryptSecret((await c.sql(`SELECT secret FROM agentsql.connections WHERE name = 'tracker'`)).rows[0].secret).tokens.access_token;
    svc.expireTokens();
    const again = await runCalls('helper', [{ name: 'tracker__list_issues', args: { state: 'open' } }]);
    expect(again.map((s: any) => s.status)).toEqual(['committed']);
    const after = decryptSecret((await c.sql(`SELECT secret FROM agentsql.connections WHERE name = 'tracker'`)).rows[0].secret).tokens.access_token;
    expect(after).not.toBe(before);
    expect(svc.calls.at(-1)?.auth).toBe(`Bearer ${after}`);
  }, 120000);

  it('shares a connection with some agents only', async () => {
    await ACTIONS.set_connection_agents({ name: 'tracker', agents: ['other'] }, ctx());
    // Pingu always has every connection
    expect((await c.sql(`SELECT agents FROM agentsql.connections WHERE name = 'tracker'`)).rows[0].agents).toEqual(['super_agent', 'app_builder', 'other']);
    await c.sql(`UPDATE agentsql.connections SET agents = ARRAY['other'] WHERE name = 'tracker'`);
    expect((await c.sql(`SELECT agents FROM agentsql.connections WHERE name = 'tracker'`)).rows[0].agents).toEqual(['super_agent', 'app_builder', 'other']);
    expect(await c.sql(`SELECT agentsql.connection_tools(agentsql.tenant(), 'super_agent') AS t`).then((r) => r.rows[0].t)).toContain('tracker__list_issues');
    const steps = await runCalls('helper', [{ name: 'tracker__list_issues', args: {} }]);
    expect(steps[0].status).toBe('blocked');
    expect(steps[0].why).toMatch(/not available to agent helper/);
    const ok = await runCalls('other', [{ name: 'tracker__list_issues', args: {} }]);
    expect(ok[0].status).toBe('committed');
    await ACTIONS.set_connection_agents({ name: 'tracker', agents: [] }, ctx());   // every agent again
  }, 120000);

  it('Studio lists a connection\'s tools again; an unknown one is 404, another tenant\'s is not found', async () => {
    expect(await ACTIONS.refresh_connection({ name: 'tracker' }, ctx())).toEqual({ tools: 2 });
    await expect(ACTIONS.refresh_connection({ name: 'nothing_here' }, ctx())).rejects.toMatchObject({ status: 404 });
    await c.sql(`SELECT set_config('agentsql.tenant_id', 'another', false)`);
    try { await expect(ACTIONS.refresh_connection({ name: 'tracker' }, ctx())).rejects.toMatchObject({ status: 404 }); }
    finally { await c.sql(`SELECT set_config('agentsql.tenant_id', '', false)`); }
  }, 60000);

  it('a sign-in the service refuses marks the connection as failed, with the reason', async () => {
    const svc = await fakeService('oauth'); services.push(svc);
    const start = await startConnect(c, { url: svc.url, title: 'Refused', auth: 'oauth' }, redirect);
    const { state } = await signIn(start.authorize_url!);
    await expect(finishConnect(c.db, { code: 'not-the-code', state })).rejects.toThrow();
    expect((await c.sql(`SELECT status, error FROM agentsql.connections WHERE name = 'refused'`)).rows[0]).toMatchObject({ status: 'error', error: expect.any(String) });
    await ACTIONS.disconnect({ name: 'refused' }, ctx());
  }, 60000);

  it('tells the agent which services are connected', () => {
    const p = systemPrompt({ agent: { name: 'helper', instructions: 'Help.' }, skills: [],
      tools: [{ name: 'tracker__list_issues', kind: 'mcp', target: { server: 'tracker', tool: 'list_issues' } }, { name: 'read_file', kind: 'sql' }] } as any);
    expect(p).toContain('Connected services: tracker. Their tools are named <service>__<tool>');
    expect(systemPrompt({ agent: { name: 'helper', instructions: 'Help.' }, skills: [], tools: [] } as any)).not.toContain('Connected services');
  });

  it('API token and open servers connect at once; a wrong token is an error the page shows', async () => {
    const tok = await fakeService('token', { token: 'sk_test_123' }); services.push(tok);
    await expect(startConnect(c, { url: tok.url, title: 'Billing', auth: 'token', token: 'wrong' }, redirect)).rejects.toThrow(/Billing:/);
    expect((await c.sql(`SELECT status, error FROM agentsql.connections WHERE name = 'billing'`)).rows[0]).toMatchObject({ status: 'error' });
    expect(await startConnect(c, { url: tok.url, title: 'Billing', auth: 'token', token: 'sk_test_123' }, redirect)).toMatchObject({ name: 'billing', status: 'connected', tools: 2 });
    const row = (await c.sql(`SELECT secret FROM agentsql.connections WHERE name = 'billing'`)).rows[0];
    expect(row.secret).not.toContain('sk_test_123');
    const steps = await runCalls('helper', [{ name: 'billing__list_issues', args: {} }]);
    expect(steps[0].status).toBe('committed');
    expect(tok.calls.at(-1)?.auth).toBe('Bearer sk_test_123');

    const open = await fakeService('none'); services.push(open);
    expect(await startConnect(c, { url: open.url, title: 'Docs search' }, redirect)).toMatchObject({ name: 'docs_search', status: 'connected', tools: 2 });
  }, 120000);

  it('the Connections page lists the catalog and connections, never their credentials; disconnecting removes the tools', async () => {
    const q = await QUERIES.connections({}, ctx());
    expect(q.catalog.length).toBe(CONNECTORS.length);
    expect(q.connections.map((x: any) => x.name)).toEqual(['billing', 'docs_search', 'tracker']);
    expect(JSON.stringify(q)).not.toMatch(/"secret"|v1:/);
    expect(q.connections.find((x: any) => x.name === 'tracker').calls_30d).toBeGreaterThan(0);
    const d = await QUERIES.connection({ name: 'tracker' }, ctx());
    expect(d.tool_list.map((t: any) => [t.tool, t.side_effect])).toEqual([['create_issue', 'write'], ['list_issues', 'read']]);

    await ACTIONS.disconnect({ name: 'billing' }, ctx());
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.tools WHERE name LIKE 'billing__%' AND is_current`)).rows[0].n).toBe(0);
    const steps = await runCalls('helper', [{ name: 'billing__list_issues', args: {} }]);
    expect(steps[0].status).toBe('blocked');
  }, 120000);

  it('Studio: connect returns the sign-in link; /oauth/callback finishes it and says so', async () => {
    const svc = await fakeService('oauth'); services.push(svc);
    const studio = createStudio({ client: c, token: 'tok' } as any);
    await new Promise<void>((r) => studio.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(studio.address() as any).port}`;
    try {
      const r = await fetch(`${origin}/api/a/connect`, { method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
        body: JSON.stringify({ url: svc.url, title: 'Second tracker', auth: 'oauth', origin }) });
      const body = await r.json();
      expect(body.status).toBe('pending');
      const back = await fetch(body.authorize_url, { redirect: 'manual' });
      const cb = await fetch(back.headers.get('location')!);   // the callback needs no Studio token: the state is the proof
      expect(cb.status).toBe(200);
      expect(await cb.text()).toMatch(/Second tracker is connected: 2 tools added/);
      const bad = await fetch(`${origin}/oauth/callback?code=x&state=nope`);
      expect(bad.status).toBe(400);
      expect(await bad.text()).toMatch(/unknown or was already used/);
    } finally { await new Promise((r) => studio.close(r)); }
  }, 60000);

  it('Google Workspace: signs in with your own OAuth client (no registration), asks for offline access, renews the token', async () => {
    const client = { id: 'agentgres-test.apps.googleusercontent.com', secret: 'gsecret' };
    const svc = await fakeService('oauth', { client }); services.push(svc);
    const env = { AGENTSQL_GOOGLE_AUTH_URL: `${svc.base}/authorize`, AGENTSQL_GOOGLE_TOKEN_URL: `${svc.base}/token` };
    Object.assign(process.env, env);
    try {
      // not set up here: the error says how
      await expect(startConnect(c, { connector: 'gmail', url: svc.url }, redirect)).rejects.toThrow(/AGENTSQL_GOOGLE_CLIENT_ID and AGENTSQL_GOOGLE_CLIENT_SECRET/);
      Object.assign(process.env, { AGENTSQL_GOOGLE_CLIENT_ID: client.id, AGENTSQL_GOOGLE_CLIENT_SECRET: client.secret });

      const start = await startConnect(c, { connector: 'gmail', url: svc.url }, redirect);
      expect(start).toMatchObject({ name: 'gmail', status: 'pending' });
      const q = new URL(start.authorize_url!).searchParams;
      expect(Object.fromEntries(['client_id', 'access_type', 'prompt', 'code_challenge_method', 'redirect_uri'].map((k) => [k, q.get(k)]))).toEqual({
        client_id: client.id, access_type: 'offline', prompt: 'consent', code_challenge_method: 'S256', redirect_uri: redirect });
      expect(q.get('scope')!.split(' ')).toEqual(connectorById('gmail')!.scopes);
      expect(svc.issued.registrations).toBe(0);   // Google doesn't let apps register themselves

      expect(await finishConnect(c.db, await signIn(start.authorize_url!))).toEqual({ name: 'gmail', title: 'Gmail', tools: 2 });
      const row = (await c.sql(`SELECT * FROM agentsql.connections WHERE name = 'gmail'`)).rows[0];
      expect(row).toMatchObject({ status: 'connected', auth: 'oauth', connector: 'gmail' });
      expect(row.secret).not.toMatch(/access_token|gsecret/);   // the client secret is never stored
      const st = decryptSecret<any>(row.secret);
      expect(st).toMatchObject({ app: 'google', tokens: { refresh_token: expect.any(String) } });

      const first = await runCalls('helper', [{ name: 'gmail__list_issues', args: {} }]);
      expect(first[0].status).toBe('committed');
      expect(svc.calls.at(-1)?.auth).toBe(`Bearer ${st.tokens.access_token}`);

      // the access token is about to expire: the next call renews it first (Google keeps the same refresh token)
      await c.sql(`UPDATE agentsql.connections SET secret = $1 WHERE name = 'gmail'`, [encryptSecret({ ...st, tokens: { ...st.tokens, expires_at: Date.now() + 1000 } })]);
      const again = await runCalls('helper', [{ name: 'gmail__list_issues', args: {} }]);
      expect(again[0].status).toBe('committed');
      expect(svc.issued.refresh).toBe(1);
      const st2 = decryptSecret<any>((await c.sql(`SELECT secret FROM agentsql.connections WHERE name = 'gmail'`)).rows[0].secret);
      expect(st2.tokens.access_token).not.toBe(st.tokens.access_token);
      expect(st2.tokens.refresh_token).toBe(st.tokens.refresh_token);
      expect(svc.calls.at(-1)?.auth).toBe(`Bearer ${st2.tokens.access_token}`);
    } finally {
      for (const k of [...Object.keys(env), 'AGENTSQL_GOOGLE_CLIENT_ID', 'AGENTSQL_GOOGLE_CLIENT_SECRET']) delete process.env[k];
    }
  }, 120000);

  it('Microsoft 365: signs in with an app in your Entra tenant, asks for offline access, reads scopes from the server when the catalog has none', async () => {
    const client = { id: '11111111-2222-3333-4444-555555555555', secret: 'msecret' };
    const svc = await fakeService('oauth', { client, scopes: ['e8c77dc2-69b3-43f4-bc51-3213c9d915b4/MCP.Server.Access', 'User.Read'] }); services.push(svc);
    const env = { AGENTSQL_MICROSOFT_AUTH_URL: `${svc.base}/authorize`, AGENTSQL_MICROSOFT_TOKEN_URL: `${svc.base}/token` };
    Object.assign(process.env, env);
    try {
      await expect(startConnect(c, { connector: 'microsoft_365', url: svc.url }, redirect))
        .rejects.toThrow(/AGENTSQL_MICROSOFT_CLIENT_ID and AGENTSQL_MICROSOFT_CLIENT_SECRET \(and AGENTSQL_MICROSOFT_TENANT_ID\)/);
      Object.assign(process.env, { AGENTSQL_MICROSOFT_CLIENT_ID: client.id, AGENTSQL_MICROSOFT_CLIENT_SECRET: client.secret });

      // Work IQ: the scope its metadata publishes, and offline_access for a refresh token
      const start = await startConnect(c, { connector: 'microsoft_365', url: svc.url }, redirect);
      const q = new URL(start.authorize_url!).searchParams;
      expect(q.get('scope')!.split(' ')).toEqual(['fdcc1f02-fc51-4226-8753-f668596af7f7/WorkIQAgent.Ask', 'offline_access']);
      expect(Object.fromEntries(['client_id', 'prompt', 'code_challenge_method'].map((k) => [k, q.get(k)]))).toEqual({
        client_id: client.id, prompt: 'select_account', code_challenge_method: 'S256' });
      expect(await finishConnect(c.db, await signIn(start.authorize_url!))).toEqual({ name: 'microsoft_365', title: 'Microsoft 365', tools: 2 });
      expect(decryptSecret<any>((await c.sql(`SELECT secret FROM agentsql.connections WHERE name = 'microsoft_365'`)).rows[0].secret))
        .toMatchObject({ app: 'microsoft', tokens: { refresh_token: expect.any(String) } });
      expect((await runCalls('helper', [{ name: 'microsoft_365__list_issues', args: {} }]))[0].status).toBe('committed');

      // Entra & Intune lists no scopes: they come from the server's /.well-known/oauth-protected-resource
      const entra = await startConnect(c, { connector: 'microsoft_entra', url: svc.url }, redirect);
      expect(new URL(entra.authorize_url!).searchParams.get('scope')!.split(' '))
        .toEqual(['e8c77dc2-69b3-43f4-bc51-3213c9d915b4/MCP.Server.Access', 'User.Read', 'offline_access']);
    } finally {
      for (const k of [...Object.keys(env), 'AGENTSQL_MICROSOFT_CLIENT_ID', 'AGENTSQL_MICROSOFT_CLIENT_SECRET']) delete process.env[k];
    }
  }, 120000);

  it('Microsoft sign-in goes to your tenant (or any work account without one)', () => {
    const creds = { client_id: 'c', client_secret: 's' };
    const at = () => new URL(authorizeUrl(OAUTH_APPS.microsoft, creds, { redirect: 'http://x/cb', scopes: ['a'], state: 's', challenge: 'c' }));
    expect(at().pathname).toBe('/organizations/oauth2/v2.0/authorize');
    process.env.AGENTSQL_MICROSOFT_TENANT_ID = '9188040d-6c67-4c5b-b112-36a304b66dad';
    try { expect(at().href).toMatch(/^https:\/\/login\.microsoftonline\.com\/9188040d-6c67-4c5b-b112-36a304b66dad\/oauth2\/v2\.0\/authorize\?/); }
    finally { delete process.env.AGENTSQL_MICROSOFT_TENANT_ID; }
    // Google's addresses don't change
    expect(new URL(authorizeUrl(OAUTH_APPS.google, creds, { redirect: 'http://x/cb', scopes: ['a'], state: 's', challenge: 'c' })).host).toBe('accounts.google.com');
  });

  it('the catalog has every Google Workspace server, each with its scopes, signing in with your own client', () => {
    const g = CONNECTORS.filter((k) => k.category === 'Google Workspace');
    expect(g.map((k) => k.id)).toEqual(['gmail', 'google_drive', 'google_calendar', 'google_docs', 'google_sheets', 'google_slides', 'google_chat', 'google_tasks', 'google_contacts']);
    for (const k of g) {
      expect(k, k.id).toMatchObject({ oauth_app: 'google', auth: 'oauth', publisher: 'Google' });
      expect(k.url, k.id).toMatch(/^https:\/\/[a-z]+(mcp)?\.googleapis\.com\/mcp\/v1(self)?$/);
      expect(k.scopes!.length, k.id).toBeGreaterThan(0);
    }
  });

  it('Google Cloud servers sign in with the same Google client; Maps and Developer Knowledge take an API key in their header', () => {
    const g = CONNECTORS.filter((k) => k.category === 'Google Cloud' && k.auth === 'oauth');
    expect(g.length).toBeGreaterThan(10);
    for (const k of g) {
      expect(k, k.id).toMatchObject({ oauth_app: 'google', publisher: 'Google Cloud' });
      expect(k.url, k.id).toMatch(/^https:\/\/[a-z]+\.googleapis\.com\/(storage\/)?mcp$/);
      expect(k.apis![0], k.id).toBe(new URL(k.url).host);
      expect(k.scopes!.length, k.id).toBe(1);
    }
    expect(connectorById('bigquery')!.scopes).toEqual(['https://www.googleapis.com/auth/bigquery']);
    for (const id of ['google_maps', 'google_developer_knowledge']) expect(connectorById(id), id).toMatchObject({ auth: 'token', header: 'X-Goog-Api-Key' });
  });

  it('every app a catalog entry signs in with exists, and lists its scopes unless the server publishes them', () => {
    for (const k of CONNECTORS.filter((c) => c.oauth_app)) {
      expect(OAUTH_APPS[k.oauth_app!], k.id).toBeDefined();
      expect(k.auth, k.id).toBe('oauth');
      if (k.id !== 'microsoft_entra') expect(Array.isArray(k.scopes), k.id).toBe(true);   // Entra's come from its server
    }
    for (const app of ['slack', 'hubspot', 'box', 'dropbox']) expect(OAUTH_APPS[app].setup!.join(' '), app).toContain('{redirect}');
  });

  it('Slack, HubSpot, Box and Dropbox sign in at their own addresses, each the way it expects', () => {
    const creds = { client_id: 'c', client_secret: 's' };
    const at = (app: string, scopes: string[]) => new URL(authorizeUrl(OAUTH_APPS[app], creds, { redirect: 'http://x/cb', scopes, state: 's', challenge: 'c' }));
    const slack = at('slack', connectorById('slack')!.scopes!);
    expect(slack.origin + slack.pathname).toBe('https://slack.com/oauth/v2_user/authorize');
    expect(slack.searchParams.get('scope')).toBe(connectorById('slack')!.scopes!.join(','));   // Slack's are comma separated
    const hubspot = at('hubspot', connectorById('hubspot')!.scopes!);
    expect(hubspot.origin + hubspot.pathname).toBe('https://mcp.hubspot.com/oauth/authorize/user');
    expect(hubspot.searchParams.has('scope')).toBe(false);   // HubSpot decides them from the tools
    expect(hubspot.searchParams.get('code_challenge_method')).toBe('S256');
    expect(at('box', ['root_readwrite', 'ai.readwrite']).searchParams.get('scope')).toBe('root_readwrite ai.readwrite');
    const dropbox = at('dropbox', []);
    expect(dropbox.host).toBe('www.dropbox.com');
    expect(dropbox.searchParams.get('token_access_type')).toBe('offline');
    expect(dropbox.searchParams.has('scope')).toBe(false);
  });

  it('the Integrations page lists every catalog entry', () => {
    const page = fs.readFileSync(new URL('../docs/integrations.md', import.meta.url), 'utf8');
    for (const k of CONNECTORS) expect(page, k.id).toContain(`| \`${k.id}\` |`);
  });

  it('a Slack sign-in exchanges the code at oauth.v2.user.access and keeps the user token', async () => {
    const sent: any[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      sent.push({ url: String(url), body: Object.fromEntries(new URLSearchParams(init.body)) });
      return new Response(JSON.stringify({ ok: true, access_token: 'xoxp-1', token_type: 'user', scope: 'search:read.public' }), { status: 200 });
    }) as any;
    try {
      const t = await exchangeCode(OAUTH_APPS.slack, { client_id: 'c', client_secret: 's' }, { code: 'k', verifier: 'v', redirect: 'http://x/cb' });
      expect(t).toMatchObject({ access_token: 'xoxp-1' });
      expect(sent[0]).toMatchObject({ url: 'https://slack.com/api/oauth.v2.user.access', body: { grant_type: 'authorization_code', code: 'k', client_id: 'c', client_secret: 's' } });
      // Slack answers errors with HTTP 200 and ok: false
      globalThis.fetch = (async () => new Response(JSON.stringify({ ok: false, error: 'invalid_code' }), { status: 200 })) as any;
      await expect(exchangeCode(OAUTH_APPS.slack, { client_id: 'c', client_secret: 's' }, { code: 'k', verifier: 'v', redirect: 'http://x/cb' })).rejects.toThrow(/invalid_code/);
    } finally { globalThis.fetch = real; }
  });
});
