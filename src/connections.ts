/**
 * Connections: outside services connected from Studio's Connections page (agentsql.connections, V0024).
 *
 * A connection is an MCP server: one from the catalog (src/connectors.ts) or a custom URL. Connecting it
 *   - with OAuth: Agentgres registers itself as a client (dynamic client registration), the person signs in at
 *     the service, the service sends them back to Studio's /oauth/callback with a code, and the tokens are saved;
 *     for services that only take a client you registered yourself (Google Workspace), with that client instead
 *     (src/oauth-apps.ts);
 *   - with an API token: the token is saved and sent in a header;
 *   - with no sign-in (open servers): nothing is saved.
 * Credentials are encrypted (src/secrets.ts). Then the server's tools are listed and each is registered as an
 * MCP tool named <connection>__<tool>, with the server's own input schema; the agents the connection is shared
 * with (all, unless it names some) are offered them, and calls go through the gate like any tool's.
 *
 * Executors reach the servers through the same rows (McpToolAdapter with a resolver): a server not in the
 * --mcp file is looked up here, its tokens decrypted and refreshed when they expire, the new ones saved back.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { AgentSQL } from './client.js';
import { systemDb, type Db } from './db.js';
import { connectorById, type Connector } from './connectors.js';
import { decryptSecret, encryptSecret } from './secrets.js';
import { MCP_CLIENT_CAPABILITIES, syncAppViews, toolUi, type ToolUi } from './mcp-apps.js';
import { OAUTH_APPS, appCredentials, authorizeUrl, exchangeCode, freshTokens, pkce, setupMessage, type AppTokens, type OAuthApp } from './oauth-apps.js';
import { errorMessage } from './errors.js';

export interface ConnectionRow {
  tenant_id: string; name: string; connector: string | null; title: string; url: string;
  transport: 'auto' | 'http' | 'sse'; auth: 'none' | 'token' | 'oauth'; header: string | null; secret: string | null;
  oauth_state: string | null; status: 'pending' | 'connected' | 'error'; error: string | null; tools: string[]; agents: string[] | null;
}
/** `app`: signed in with our own client for that app (oauth-apps.ts), not the MCP SDK's flow */
interface OAuthSecret { redirect: string; client?: any; tokens?: any; verifier?: string; app?: string }
interface TokenSecret { token: string }

const NAME = /^[a-z][a-z0-9_]{0,31}$/;
export function connectionName(s: string): string {
  const n = s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+/, '').replace(/_+$/, '').slice(0, 32).replace(/_+$/, '');
  return n || 'service';
}

/** The tool name for a server's tool: <connection>__<tool>, within the 64 characters model APIs allow. */
export function connectionToolName(conn: string, tool: string): string {
  const t = tool.replace(/[^A-Za-z0-9_-]+/g, '_');
  const full = `${conn}__${t}`;
  if (full.length <= 64) return full;
  const h = crypto.createHash('sha256').update(tool).digest('hex').slice(0, 6);
  return `${full.slice(0, 57)}_${h}`;
}

/** An OAuth client whose registration and tokens live, encrypted, in the connection's row. */
export class StoredOAuth {
  authorizeUrl?: URL;
  constructor(private st: OAuthSecret, private save: (st: OAuthSecret) => Promise<void>, private stateValue?: string) {}
  get redirectUrl() { return this.st.redirect; }
  get clientMetadata() {
    return { client_name: 'Agentgres', redirect_uris: [this.st.redirect], grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'], token_endpoint_auth_method: 'none' } as any;
  }
  state() { return this.stateValue ?? crypto.randomBytes(16).toString('hex'); }
  clientInformation() { return this.st.client; }
  async saveClientInformation(c: any) { this.st.client = c; await this.save(this.st); }
  tokens() { return this.st.tokens; }
  async saveTokens(t: any) { this.st.tokens = t; await this.save(this.st); }
  redirectToAuthorization(u: URL) { this.authorizeUrl = u; }
  async saveCodeVerifier(v: string) { this.st.verifier = v; await this.save(this.st); }
  codeVerifier() { if (!this.st.verifier) throw new Error('sign-in was not started here: connect again'); return this.st.verifier; }
  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier') {
    if (scope === 'all' || scope === 'client') this.st.client = undefined;
    if (scope === 'all' || scope === 'tokens') this.st.tokens = undefined;
    if (scope === 'all' || scope === 'verifier') this.st.verifier = undefined;
    await this.save(this.st);
  }
}

/** Open an MCP client for a connection. `oauth` is the provider to use (signing in, or tokens to refresh). */
export async function openClient(row: Pick<ConnectionRow, 'url' | 'transport' | 'auth' | 'header' | 'name'>, creds: { token?: string; oauth?: StoredOAuth }) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const headers: Record<string, string> = {};
  if (creds.token) {   // an API token, or the access token of an app sign-in
    const h = row.header || 'Authorization';
    headers[h] = /^authorization$/i.test(h) && !/^\w+\s/.test(creds.token) ? `Bearer ${creds.token}` : creds.token;
  }
  const opts: any = { requestInit: { headers }, ...(creds.oauth ? { authProvider: creds.oauth } : {}) };
  const url = new URL(row.url);
  const viaSse = async () => {
    const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js');
    const c = new Client({ name: 'agentgres', version: '1.0.0' }, { capabilities: MCP_CLIENT_CAPABILITIES });
    await c.connect(new SSEClientTransport(url, opts));
    return c;
  };
  if (row.transport === 'sse' || (row.transport === 'auto' && /\/sse\/?$/.test(url.pathname))) return viaSse();
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const c = new Client({ name: 'agentgres', version: '1.0.0' }, { capabilities: MCP_CLIENT_CAPABILITIES });
  try {
    await c.connect(new StreamableHTTPClientTransport(url, opts));
    return c;
  } catch (e: any) {
    // an older server speaks only SSE: try that once (not for sign-in problems)
    if (row.transport === 'auto' && !/unauthorized|401|403|sign in/i.test(errorMessage(e)) && !creds.oauth?.authorizeUrl) return viaSse();
    throw e;
  }
}

const one = async (db: Db, sql: string, p: unknown[]) => (await db.query(sql, p)).rows[0];

async function loadRow(db: Db, tenant: string, name: string): Promise<ConnectionRow | undefined> {
  return one(db, `SELECT * FROM agentsql.connections WHERE tenant_id = $1 AND name = $2`, [tenant, name]);
}
async function saveSecret(db: Db, tenant: string, name: string, value: unknown) {
  await db.query(`UPDATE agentsql.connections SET secret = $3, updated_at = now() WHERE tenant_id = $1 AND name = $2`, [tenant, name, encryptSecret(value)]);
}

/** The app a connection signs in with its own client for, and that client here (an error says how to set it up). */
function appFor(row: Pick<ConnectionRow, 'connector' | 'title'>, st?: OAuthSecret): { app: OAuthApp; creds: ReturnType<typeof appCredentials> } | undefined {
  const id = st?.app ?? connectorById(row.connector)?.oauth_app;
  const app = id ? OAUTH_APPS[id] : undefined;
  return app ? { app, creds: appCredentials(app) } : undefined;
}

/**
 * The credentials for a saved connection: a token; an OAuth provider over its tokens (which it refreshes and saves);
 * or, for an app sign-in, a current access token (renewed here, and saved, when it's about to expire).
 */
export async function credentialsFor(db: Db, row: ConnectionRow): Promise<{ token?: string; oauth?: StoredOAuth }> {
  if (row.auth === 'token') return { token: decryptSecret<TokenSecret>(row.secret)?.token };
  if (row.auth === 'oauth') {
    const st = decryptSecret<OAuthSecret>(row.secret);
    if (!st?.tokens) throw new Error(`${row.title} is not signed in: connect it on the Connections page`);
    const a = appFor(row, st);
    if (a) {
      if (!a.creds) throw new Error(setupMessage(a.app, row.title));
      const { tokens, refreshed } = await freshTokens(a.app, a.creds, st.tokens as AppTokens);
      if (refreshed) await saveSecret(db, row.tenant_id, row.name, { ...st, tokens });
      return { token: tokens.access_token };
    }
    return { oauth: new StoredOAuth(st, (s) => saveSecret(db, row.tenant_id, row.name, s)) };
  }
  return {};
}

export interface ConnectInput {
  connector?: string; name?: string; title?: string; url?: string; transport?: 'auto' | 'http' | 'sse';
  auth?: 'none' | 'token' | 'oauth'; token?: string; header?: string; agents?: string[] | null;
}

/**
 * The scopes an MCP server asks for, from its protected-resource metadata (RFC 9728): for a catalog service that signs
 * in with your own client but whose scopes it doesn't list, so the request matches what the server publishes.
 */
export async function serverScopes(url: string): Promise<string[]> {
  const u = new URL(url);
  const path = u.pathname.replace(/\/$/, '');
  for (const at of [...(path && path !== '/' ? [`${u.origin}/.well-known/oauth-protected-resource${path}`] : []), `${u.origin}/.well-known/oauth-protected-resource`]) {
    try {
      const r = await fetch(at, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
      if (!r.ok) continue;
      const m: any = await r.json();
      if (Array.isArray(m.scopes_supported) && m.scopes_supported.length) return m.scopes_supported.filter((x: unknown) => typeof x === 'string');
    } catch { /* try the next address */ }
  }
  throw new Error(`${u.host} doesn't say which permissions it needs (no scopes in its /.well-known/oauth-protected-resource)`);
}

/**
 * Start (or finish) connecting. OAuth: returns the address to send the person to; after they sign in, the service
 * sends them to /oauth/callback (finishConnect). A token or an open server: connects now and registers the tools.
 * `redirect` is Studio's /oauth/callback address as the browser sees it.
 */
export async function startConnect(client: AgentSQL, input: ConnectInput, redirect: string): Promise<{ name: string; status: string; authorize_url?: string; tools?: number }> {
  const db = client.db;
  const tenant = (await one(db, 'SELECT agentsql.tenant() AS t', [])).t as string;
  const cat: Connector | undefined = connectorById(input.connector);
  if (input.connector && !cat) throw new Error(`no connector "${input.connector}" in the catalog`);
  const url = (input.url || cat?.url || '').trim();
  if (!/^https?:\/\//.test(url)) throw new Error('an MCP server URL (https://…) is required');
  if (/^http:\/\//.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(url)) throw new Error('use https: a plain http address is only allowed on this machine (localhost)');
  const title = (input.title || cat?.title || new URL(url).hostname).trim().slice(0, 80);
  const name = input.name ? input.name : connectionName(cat?.id ?? title);
  if (!NAME.test(name)) throw new Error('a connection name is lowercase letters, digits and _ (starting with a letter), up to 32');
  const auth = input.auth ?? (cat ? (cat.auth === 'oauth_or_token' ? (input.token ? 'token' : 'oauth') : cat.auth === 'token' ? 'token' : cat.auth) : (input.token ? 'token' : 'none'));
  if (auth === 'token' && !input.token?.trim()) throw new Error(`${title} needs an API token`);
  const exists = await loadRow(db, tenant, name);
  if (exists && exists.connector !== (cat?.id ?? null)) throw new Error(`a connection named ${name} already exists: choose another name`);
  const state = auth === 'oauth' ? crypto.randomBytes(24).toString('base64url') : null;
  const secret = auth === 'token' ? encryptSecret({ token: input.token!.trim() } satisfies TokenSecret)
    : auth === 'oauth' ? encryptSecret({ redirect } satisfies OAuthSecret) : null;
  await db.query(`INSERT INTO agentsql.connections (name, connector, title, url, transport, auth, header, secret, oauth_state, status, error, agents, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', NULL, $10, agentsql.principal())
      ON CONFLICT (tenant_id, name) DO UPDATE SET title = EXCLUDED.title, url = EXCLUDED.url, transport = EXCLUDED.transport, auth = EXCLUDED.auth,
        header = EXCLUDED.header, secret = EXCLUDED.secret, oauth_state = EXCLUDED.oauth_state, status = 'pending', error = NULL,
        agents = coalesce(EXCLUDED.agents, agentsql.connections.agents), updated_at = now()`,
    [name, cat?.id ?? null, title, url, input.transport ?? 'auto', auth, input.header?.trim() || cat?.header || null, secret, state, input.agents ?? null]);
  const row = (await loadRow(db, tenant, name))!;
  if (auth !== 'oauth') return { name, status: 'connected', tools: await syncTools(client, row) };

  // a service that takes only a client you registered (Google, Microsoft): sign in with it, PKCE, asking for its
  // scopes (the catalog's, or what the server publishes)
  const a = appFor({ connector: cat?.id ?? null, title });
  if (a) {
    if (!a.creds) { const msg = setupMessage(a.app, title); await fail(db, tenant, name, msg); throw new Error(msg); }
    let scopes = cat?.scopes;
    if (!scopes) scopes = await failsTheConnection(db, tenant, name, () => serverScopes(url));
    const { verifier, challenge } = pkce();
    await saveSecret(db, tenant, name, { redirect, verifier, app: a.app.id } satisfies OAuthSecret);
    return { name, status: 'pending', authorize_url: authorizeUrl(a.app, a.creds, { redirect, scopes, state: state!, challenge }) };
  }

  const st: OAuthSecret = { redirect };
  const provider = new StoredOAuth(st, (s) => saveSecret(db, tenant, name, s), state!);
  const { auth: runAuth } = await import('@modelcontextprotocol/sdk/client/auth.js');
  try {
    const r = await runAuth(provider as any, { serverUrl: url });
    if (r === 'AUTHORIZED') return { name, status: 'connected', tools: await syncTools(client, (await loadRow(db, tenant, name))!) };
  } catch (e: any) {
    await fail(db, tenant, name, e);
    throw new Error(`${title} doesn't offer sign-in that Agentgres can use (${errText(e)}).${cat?.auth === 'oauth_or_token' || !cat ? ' Connect it with an API token instead.' : ''}`);
  }
  if (!provider.authorizeUrl) throw new Error(`${title} did not give a sign-in address`);
  return { name, status: 'pending', authorize_url: provider.authorizeUrl.toString() };
}

/** The service sent the person back with a code: exchange it for tokens, then register the tools. */
export async function finishConnect(anyDb: Db, q: { code?: string | null; state?: string | null; error?: string | null; error_description?: string | null }):
    Promise<{ name: string; title: string; tools: number }> {
  // the state is unguessable and single use: it names the connection, in whichever tenant started the sign-in,
  // and the rest is done as the person who started it
  const sys = systemDb(anyDb);
  if (!q.state) throw new Error('the sign-in reply has no state');
  const found: (ConnectionRow & { created_by: string | null }) | undefined = await one(sys, `SELECT * FROM agentsql.connections WHERE oauth_state = $1`, [q.state]);
  const db = found ? actingAs(sys, found.tenant_id, found.created_by) : sys;
  const client = new AgentSQL(db);
  const row: ConnectionRow | undefined = found;
  if (!row) throw new Error('this sign-in link is unknown or was already used: start again from the Connections page');
  await db.query(`UPDATE agentsql.connections SET oauth_state = NULL WHERE tenant_id = $1 AND name = $2`, [row.tenant_id, row.name]);   // single use
  if (q.error || !q.code) {
    const msg = `${row.title}: ${q.error_description || q.error || 'no code in the reply'}`;
    await fail(db, row.tenant_id, row.name, msg);
    throw new Error(msg);
  }
  const code = q.code, state = q.state;
  const st = decryptSecret<OAuthSecret>(row.secret)!;
  const a = appFor(row, st);
  await failsTheConnection(db, row.tenant_id, row.name, async () => {
    if (a) {
      if (!a.creds) throw new Error(setupMessage(a.app, row.title));
      if (!st.verifier) throw new Error('sign-in was not started here: connect again');
      const tokens = await exchangeCode(a.app, a.creds, { code, verifier: st.verifier, redirect: st.redirect });
      await saveSecret(db, row.tenant_id, row.name, { redirect: st.redirect, app: st.app, tokens } satisfies OAuthSecret);
      return;
    }
    const provider = new StoredOAuth(st, (s) => saveSecret(db, row.tenant_id, row.name, s), state);
    const { auth: runAuth } = await import('@modelcontextprotocol/sdk/client/auth.js');
    if (await runAuth(provider as any, { serverUrl: row.url, authorizationCode: code }) !== 'AUTHORIZED') throw new Error('sign-in did not finish');
  });
  return { name: row.name, title: row.title, tools: await syncTools(client, (await loadRow(db, row.tenant_id, row.name))!) };
}

const errText = (e: unknown) => errorMessage(e).replace(/^Error: /, '').slice(0, 400);
async function fail(db: Db, tenant: string, name: string, e: unknown) {
  await db.query(`UPDATE agentsql.connections SET status = 'error', error = $3, request = NULL, sign_in = NULL, updated_at = now() WHERE tenant_id = $1 AND name = $2`, [tenant, name, errText(e)]);
}
async function failsTheConnection<T>(db: Db, tenant: string, name: string, work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (e) { await fail(db, tenant, name, e); throw e; }
}

/**
 * List the server's tools and register them: one MCP tool each, read or write as the server marks them
 * (readOnlyHint), with its input schema. Tools it no longer has stop being offered. Returns how many.
 */
export async function syncTools(client: AgentSQL, row: ConnectionRow): Promise<number> {
  const db = client.db;
  let mcp: any;
  try {
    mcp = await openClient(row, await credentialsFor(db, row));
    const tools: any[] = [];
    let cursor: string | undefined;
    do {
      const page: any = await mcp.listTools(cursor ? { cursor } : undefined);
      tools.push(...(page.tools ?? []));
      cursor = page.nextCursor;
    } while (cursor && tools.length < 500);
    const names: string[] = [];
    const withUi: { name: string; ui?: ToolUi }[] = [];
    for (const t of tools) {
      const name = connectionToolName(row.name, t.name);
      const ro = t.annotations?.readOnlyHint === true;
      const ui = toolUi(t._meta);
      withUi.push({ name, ui });
      await client.createTool({
        name, kind: 'mcp', description: `${(t.description || t.title || t.name).trim().slice(0, 1500)} (${row.title})`,
        target: { server: row.name, tool: t.name },
        side_effect: ro ? 'read' : 'write', idempotency: ro || t.annotations?.idempotentHint ? 'natural' : 'none',
        max_result_bytes: 65536,
        input_schema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
        ...(ui ? { ui } : {}),
      } as any);
      names.push(name);
    }
    await syncAppViews(client, row.name, mcp, withUi);
    const gone = (row.tools ?? []).filter((n) => !names.includes(n));
    if (gone.length) await db.query(`UPDATE agentsql.tools SET is_current = false WHERE tenant_id = $1 AND name = ANY ($2) AND kind = 'mcp'`, [row.tenant_id, gone]);
    await db.query(`UPDATE agentsql.connections SET status = 'connected', error = NULL, sign_in = NULL, request = NULL, tools = $3, updated_at = now() WHERE tenant_id = $1 AND name = $2`,
      [row.tenant_id, row.name, [...names].sort()]);
    return names.length;
  } catch (e) {
    await fail(db, row.tenant_id, row.name, e);
    throw new Error(`${row.title}: ${errText(e)}`);
  } finally {
    try { await mcp?.close(); } catch { /* ignore */ }
  }
}

function ownRow(db: Db, name: string): Promise<ConnectionRow | undefined> {
  return one(db, `SELECT * FROM agentsql.connections WHERE tenant_id = agentsql.tenant() AND name = $1`, [name]);
}

/** List a connection's tools again, after the service added or removed some; undefined when there is no such connection. */
export async function refreshConnection(client: AgentSQL, name: string): Promise<number | undefined> {
  const row = await ownRow(client.db, name);
  return row && syncTools(client, row);
}

/** Disconnect: its tools stop being offered and its credentials are deleted. */
export async function disconnect(client: AgentSQL, name: string) {
  const db = client.db;
  const row = await ownRow(db, name);
  if (!row) throw new Error(`no connection ${name}`);
  if (row.tools?.length) await db.query(`UPDATE agentsql.tools SET is_current = false WHERE tenant_id = $1 AND name = ANY ($2) AND kind = 'mcp'`, [row.tenant_id, row.tools]);
  await db.query(`DELETE FROM agentsql.connections WHERE tenant_id = $1 AND name = $2`, [row.tenant_id, name]);
}

/**
 * For executors: the MCP server named in a tool's target, from the connection of that name in the run's tenant
 * (when it isn't in the --mcp file). Cached per tenant and connection until the row changes.
 */
export function connectionResolver(db: Db) {
  return async (tenant: string, name: string): Promise<{ key: string; open: () => Promise<any> } | undefined> => {
    const row = await loadRow(db, tenant, name) as (ConnectionRow & { updated_at: string }) | undefined;
    if (!row) return undefined;
    if (row.status !== 'connected') throw new Error(`${row.title} is not connected${row.error ? ` (${row.error})` : ''}: connect it again on the Connections page`);
    // an app sign-in's access token goes in a header for the life of the client: once it's about to expire, a new
    // key makes the adapter open a new client, which renews the token first
    let due = '';
    if (row.auth === 'oauth' && connectorById(row.connector)?.oauth_app) {
      const exp = decryptSecret<OAuthSecret>(row.secret)?.tokens?.expires_at;
      if (exp && exp - 60_000 <= Date.now()) due = `/renew-${exp}`;
    }
    return { key: `${tenant}/${name}/${new Date(row.updated_at).getTime()}${due}`, open: async () => openClient(row, await credentialsFor(db, row)) };
  };
}

/**
 * A Db that acts as `principal` in `tenant`: each query in its own transaction with both set for it. The work a
 * SQL statement asked for (CREATE CONNECTION) is done as whoever asked, so the tools are theirs and every check is
 * theirs too. In an enforced tenant this needs the worker's database user to be an ADMIN there (it acts for someone).
 */
export function actingAs(db: Db, tenant: string, principal: string | null): Db {
  if (!db.transaction) throw new Error('this database connection cannot act for someone else');
  return { ...db, query: (sql, params) => db.transaction!(async (q) => {
    await q(`SELECT set_config('agentsql.tenant_id', $1, true), set_config('agentsql.principal', $2, true)`, [tenant, principal ?? '']);
    return q(sql, params);
  }) } as Db;
}

/**
 * Does what CREATE / REFRESH CONNECTION asked for (the request on a connection row): Studio and executors run it.
 * It needs the secret key, network access to the service, and, for a sign-in, a callback address the person's
 * browser can reach: AGENTSQL_OAUTH_REDIRECT, else Studio's own /oauth/callback, else (an executor) a small listener
 * on 127.0.0.1:AGENTSQL_OAUTH_PORT (7701).
 */
export class ConnectionWorker {
  private db: Db;
  private listener?: Promise<string>;
  constructor(db: Db, private opts: { id?: string; redirect?: () => string | undefined; onEvent?: (e: any) => void } = {}) {
    this.db = systemDb(db);
  }

  private async redirect(): Promise<string> {
    const env = process.env.AGENTSQL_OAUTH_REDIRECT;
    if (env) return env;
    const own = this.opts.redirect?.();
    if (own) return own;
    return (this.listener ??= this.listen());
  }

  /** The executor's own callback page, for sign-ins started from SQL when no Studio is in the picture. */
  private listen(): Promise<string> {
    const port = Number(process.env.AGENTSQL_OAUTH_PORT || 7701);
    const url = `http://127.0.0.1:${port}/oauth/callback`;
    return new Promise((resolve) => {
      const srv = http.createServer(async (rq, res) => {
        const u = new URL(rq.url ?? '/', url);
        if (u.pathname !== '/oauth/callback') { res.writeHead(404); res.end(); return; }
        let ok = true; let msg: string;
        try {
          const r = await finishConnect(this.db, { code: u.searchParams.get('code'), state: u.searchParams.get('state'),
            error: u.searchParams.get('error'), error_description: u.searchParams.get('error_description') });
          msg = `${r.title} is connected: ${r.tools} tool${r.tools === 1 ? '' : 's'} added. You can close this window.`;
        } catch (e) { ok = false; msg = errText(e); }
        res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><meta charset="utf-8"><title>Agentgres</title><body style="font:15px system-ui;margin:15vh auto;max-width:440px;text-align:center">`
          + `<h2>${ok ? 'Connected' : 'Could not connect'}</h2><p>${msg.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}</p></body>`);
      });
      srv.unref();
      // already taken (another executor, or Studio's): whoever holds it finishes the sign-in through the database
      srv.once('error', () => resolve(url));
      srv.listen(port, '127.0.0.1', () => resolve(url));
    });
  }

  /** Claim and do up to `max` requests. Returns how many were handled. */
  async drain(max = 5): Promise<number> {
    const rows: (ConnectionRow & { request: any; created_by: string | null })[] = (await this.db.query(
      `UPDATE agentsql.connections c SET request = c.request || jsonb_build_object('claimed_at', now(), 'claimed_by', $1::text)
       WHERE (c.tenant_id, c.name) IN (SELECT x.tenant_id, x.name FROM agentsql.connections x WHERE x.request IS NOT NULL
         AND (x.request->>'claimed_at' IS NULL OR (x.request->>'claimed_at')::timestamptz < now() - interval '2 minutes')
         ORDER BY x.updated_at LIMIT $2 FOR UPDATE SKIP LOCKED)
       RETURNING c.*`, [this.opts.id ?? 'worker', max])).rows;
    for (const row of rows) {
      try {
        const db = actingAs(this.db, row.tenant_id, row.created_by);
        const client = new AgentSQL(db);
        if (row.request.op === 'refresh') {
          await syncTools(client, row);
        } else {
          const ref = row.request.token_ref as string | undefined;
          const token = ref ? process.env[ref.slice(4)] : undefined;
          if (ref && !token) throw new Error(`${ref.slice(4)} is not set where the connection is made (Igloo or the executor): set it there and run CREATE CONNECTION again`);
          const r = await startConnect(client, { connector: row.connector ?? undefined, name: row.name, url: row.connector ? undefined : row.url, title: row.title,
            auth: row.auth, token, header: row.header ?? undefined, transport: row.transport }, await this.redirect());
          await this.db.query(`UPDATE agentsql.connections SET request = NULL, sign_in = $3, updated_at = now() WHERE tenant_id = $1 AND name = $2`,
            [row.tenant_id, row.name, r.authorize_url ?? null]);
        }
        this.opts.onEvent?.({ type: 'connection', name: row.name, tenant: row.tenant_id, op: row.request.op });
      } catch (e) {
        await fail(this.db, row.tenant_id, row.name, e).catch(() => undefined);
      }
    }
    return rows.length;
  }
}
