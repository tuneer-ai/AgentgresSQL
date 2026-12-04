/**
 * Connections: outside services connected from Studio's Connections page (agentsql.connections, V0024).
 *
 * A connection is an MCP server: one from the catalog (src/connectors.ts) or a custom URL. Connecting it
 *   - with OAuth: Agentgres registers itself as a client (dynamic client registration), the person signs in at
 *     the service, the service sends them back to Studio's /oauth/callback with a code, and the tokens are saved;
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
import type { AgentSQL } from './client.js';
import type { Db } from './db.js';
import { connectorById, type Connector } from './connectors.js';
import { decryptSecret, encryptSecret } from './secrets.js';

export interface ConnectionRow {
  tenant_id: string; name: string; connector: string | null; title: string; url: string;
  transport: 'auto' | 'http' | 'sse'; auth: 'none' | 'token' | 'oauth'; header: string | null; secret: string | null;
  oauth_state: string | null; status: 'pending' | 'connected' | 'error'; error: string | null; tools: string[]; agents: string[] | null;
}
interface OAuthSecret { redirect: string; client?: any; tokens?: any; verifier?: string }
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
  if (row.auth === 'token' && creds.token) {
    const h = row.header || 'Authorization';
    headers[h] = /^authorization$/i.test(h) && !/^\w+\s/.test(creds.token) ? `Bearer ${creds.token}` : creds.token;
  }
  const opts: any = { requestInit: { headers }, ...(creds.oauth ? { authProvider: creds.oauth } : {}) };
  const url = new URL(row.url);
  const viaSse = async () => {
    const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js');
    const c = new Client({ name: 'agentgres', version: '1.0.0' });
    await c.connect(new SSEClientTransport(url, opts));
    return c;
  };
  if (row.transport === 'sse' || (row.transport === 'auto' && /\/sse\/?$/.test(url.pathname))) return viaSse();
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const c = new Client({ name: 'agentgres', version: '1.0.0' });
  try {
    await c.connect(new StreamableHTTPClientTransport(url, opts));
    return c;
  } catch (e: any) {
    // an older server speaks only SSE: try that once (not for sign-in problems)
    if (row.transport === 'auto' && !/unauthorized|401|403|sign in/i.test(String(e?.message ?? e)) && !creds.oauth?.authorizeUrl) return viaSse();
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

/** The credentials for a saved connection: a token, or an OAuth provider over its tokens (which it refreshes and saves). */
export function credentialsFor(db: Db, row: ConnectionRow): { token?: string; oauth?: StoredOAuth } {
  if (row.auth === 'token') return { token: decryptSecret<TokenSecret>(row.secret)?.token };
  if (row.auth === 'oauth') {
    const st = decryptSecret<OAuthSecret>(row.secret);
    if (!st?.tokens) throw new Error(`${row.title} is not signed in: connect it on the Connections page`);
    return { oauth: new StoredOAuth(st, (s) => saveSecret(db, row.tenant_id, row.name, s)) };
  }
  return {};
}

export interface ConnectInput {
  connector?: string; name?: string; title?: string; url?: string; transport?: 'auto' | 'http' | 'sse';
  auth?: 'none' | 'token' | 'oauth'; token?: string; header?: string; agents?: string[] | null;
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
export async function finishConnect(client: AgentSQL, q: { code?: string | null; state?: string | null; error?: string | null; error_description?: string | null }):
    Promise<{ name: string; title: string; tools: number }> {
  const db = client.db;
  if (!q.state) throw new Error('the sign-in reply has no state');
  const row: ConnectionRow | undefined = await one(db, `SELECT * FROM agentsql.connections WHERE oauth_state = $1 AND tenant_id = agentsql.tenant()`, [q.state]);
  if (!row) throw new Error('this sign-in link is unknown or was already used: start again from the Connections page');
  await db.query(`UPDATE agentsql.connections SET oauth_state = NULL WHERE tenant_id = $1 AND name = $2`, [row.tenant_id, row.name]);   // single use
  if (q.error || !q.code) {
    const msg = `${row.title}: ${q.error_description || q.error || 'no code in the reply'}`;
    await fail(db, row.tenant_id, row.name, msg);
    throw new Error(msg);
  }
  const st = decryptSecret<OAuthSecret>(row.secret)!;
  const provider = new StoredOAuth(st, (s) => saveSecret(db, row.tenant_id, row.name, s), q.state);
  const { auth: runAuth } = await import('@modelcontextprotocol/sdk/client/auth.js');
  try {
    const r = await runAuth(provider as any, { serverUrl: row.url, authorizationCode: q.code });
    if (r !== 'AUTHORIZED') throw new Error('sign-in did not finish');
  } catch (e) {
    await fail(db, row.tenant_id, row.name, e);
    throw e;
  }
  return { name: row.name, title: row.title, tools: await syncTools(client, (await loadRow(db, row.tenant_id, row.name))!) };
}

const errText = (e: unknown) => String((e as any)?.message ?? e).replace(/^Error: /, '').slice(0, 400);
async function fail(db: Db, tenant: string, name: string, e: unknown) {
  await db.query(`UPDATE agentsql.connections SET status = 'error', error = $3, updated_at = now() WHERE tenant_id = $1 AND name = $2`, [tenant, name, errText(e)]);
}

/**
 * List the server's tools and register them: one MCP tool each, read or write as the server marks them
 * (readOnlyHint), with its input schema. Tools it no longer has stop being offered. Returns how many.
 */
export async function syncTools(client: AgentSQL, row: ConnectionRow): Promise<number> {
  const db = client.db;
  let mcp: any;
  try {
    mcp = await openClient(row, credentialsFor(db, row));
    const tools: any[] = [];
    let cursor: string | undefined;
    do {
      const page: any = await mcp.listTools(cursor ? { cursor } : undefined);
      tools.push(...(page.tools ?? []));
      cursor = page.nextCursor;
    } while (cursor && tools.length < 500);
    const names: string[] = [];
    for (const t of tools) {
      const name = connectionToolName(row.name, t.name);
      const ro = t.annotations?.readOnlyHint === true;
      await client.createTool({
        name, kind: 'mcp', description: `${(t.description || t.title || t.name).trim().slice(0, 1500)} (${row.title})`,
        target: { server: row.name, tool: t.name },
        side_effect: ro ? 'read' : 'write', idempotency: ro || t.annotations?.idempotentHint ? 'natural' : 'none',
        max_result_bytes: 65536,
        input_schema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
      } as any);
      names.push(name);
    }
    const gone = (row.tools ?? []).filter((n) => !names.includes(n));
    if (gone.length) await db.query(`UPDATE agentsql.tools SET is_current = false WHERE tenant_id = $1 AND name = ANY ($2) AND kind = 'mcp'`, [row.tenant_id, gone]);
    await db.query(`UPDATE agentsql.connections SET status = 'connected', error = NULL, tools = $3, updated_at = now() WHERE tenant_id = $1 AND name = $2`,
      [row.tenant_id, row.name, [...names].sort()]);
    return names.length;
  } catch (e) {
    await fail(db, row.tenant_id, row.name, e);
    throw new Error(`${row.title}: ${errText(e)}`);
  } finally {
    try { await mcp?.close(); } catch { /* ignore */ }
  }
}

/** Disconnect: its tools stop being offered and its credentials are deleted. */
export async function disconnect(client: AgentSQL, name: string) {
  const db = client.db;
  const row: ConnectionRow | undefined = await one(db, `SELECT * FROM agentsql.connections WHERE tenant_id = agentsql.tenant() AND name = $1`, [name]);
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
    const row: (ConnectionRow & { updated_at: string }) | undefined = await one(db,
      `SELECT * FROM agentsql.connections WHERE tenant_id = $1 AND name = $2`, [tenant, name]);
    if (!row) return undefined;
    if (row.status !== 'connected') throw new Error(`${row.title} is not connected${row.error ? ` (${row.error})` : ''}: connect it again on the Connections page`);
    return { key: `${tenant}/${name}/${new Date(row.updated_at).getTime()}`, open: () => openClient(row, credentialsFor(db, row)) };
  };
}
