/**
 * A stand-in for a hosted MCP service, for the Connections tests: an MCP server (streamable HTTP, stateless) with
 * two tools, behind one of three kinds of sign-in:
 *   oauth: an OAuth 2.1 authorization server in front (protected-resource and server metadata, dynamic client
 *          registration, authorization code with PKCE S256, refresh tokens), as hosted MCP servers do;
 *   token: a fixed API token in Authorization: Bearer;
 *   none:  open.
 * GET /authorize approves at once (the person signing in) and redirects back with a code.
 * With `client`, the server takes only that client (its id and secret), as Google's does: no registration.
 * With `apps`, it serves an MCP Apps interface: list_issues shows in ui://tracker/board (whose HTML `appHtml` sets), and
 * move_issue is for that interface only (visibility ["app"]).
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export interface FakeService {
  url: string; base: string; close(): Promise<void>;
  calls: { tool: string; args: any; auth?: string }[];
  /** expire every access token now (the next call must refresh) */
  expireTokens(): void;
  issued: { access: number; refresh: number; registrations: number };
  /** the query of the last sign-in address */
  lastAuthorize?: URLSearchParams;
  /** what the last client said it supports when it connected */
  lastClientCapabilities?: any;
  /** the interface's page (apps): change it to publish a new version */
  appHtml: string;
}

export async function fakeService(mode: 'oauth' | 'token' | 'none', opts: { token?: string; client?: { id: string; secret: string }; scopes?: string[]; apps?: boolean } = {}): Promise<FakeService> {
  const calls: FakeService['calls'] = [];
  const issued = { access: 0, refresh: 0, registrations: 0 };
  const clients = new Map<string, any>();
  let lastAuthorize: URLSearchParams | undefined;
  let lastClientCapabilities: any;
  const app = { html: '<!doctype html><html><body><h1>Board</h1></body></html>' };
  const codes = new Map<string, { challenge: string; client_id: string; redirect: string }>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  let base = '';
  const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body));
  };
  const readBody = async (rq: http.IncomingMessage) => { let b = ''; for await (const ch of rq) b += ch; return b; };
  const newTokens = () => {
    const a = crypto.randomBytes(12).toString('hex'), r = crypto.randomBytes(12).toString('hex');
    access.add(a); refresh.add(r); issued.access++;
    return { access_token: a, token_type: 'Bearer', expires_in: 3600, refresh_token: r };
  };

  const mcpServer = () => {
    const s = new Server({ name: 'fake-tracker', version: '1.0.0' }, { capabilities: { tools: {}, ...(opts.apps ? { resources: {} } : {}) } });
    const board = opts.apps ? { _meta: { ui: { resourceUri: 'ui://tracker/board' } } } : {};
    s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
      { name: 'list_issues', description: 'List open issues', annotations: { readOnlyHint: true }, ...board,
        inputSchema: { type: 'object', properties: { state: { type: 'string', enum: ['open', 'closed'] } } } },
      { name: 'create_issue', description: 'Open an issue',
        inputSchema: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, labels: { type: 'array', items: { type: 'string' } },
          meta: { type: 'object', properties: { priority: { type: 'integer' } } } } } },
      ...(opts.apps ? [{ name: 'move_issue', description: 'Move an issue to a column', _meta: { ui: { resourceUri: 'ui://tracker/board', visibility: ['app'] } },
        inputSchema: { type: 'object', required: ['id', 'to'], properties: { id: { type: 'integer' }, to: { type: 'string' } } } }] : []),
    ] }));
    if (opts.apps) s.setRequestHandler(ReadResourceRequestSchema, async (rq) => {
      if (rq.params.uri !== 'ui://tracker/board') throw new Error(`no resource ${rq.params.uri}`);
      return { contents: [{ uri: rq.params.uri, mimeType: 'text/html;profile=mcp-app', text: app.html,
        _meta: { ui: { csp: { connectDomains: ['https://api.tracker.example'], resourceDomains: ['https://cdn.tracker.example'] }, prefersBorder: true } } }] };
    });
    s.setRequestHandler(CallToolRequestSchema, async (rq, extra: any) => {
      calls.push({ tool: rq.params.name, args: rq.params.arguments, auth: extra?.requestInfo?.headers?.authorization });
      if (rq.params.name === 'create_issue') return { content: [{ type: 'text', text: JSON.stringify({ id: 7, title: (rq.params.arguments as any)?.title }) }] };
      if (rq.params.name === 'move_issue') return { content: [{ type: 'text', text: 'moved' }], structuredContent: { id: (rq.params.arguments as any)?.id, column: (rq.params.arguments as any)?.to } };
      if (opts.apps) return { content: [{ type: 'text', text: '1 open issue' }], structuredContent: { issues: [{ id: 1, title: 'Login page broken', column: 'todo' }] } };
      return { content: [{ type: 'text', text: JSON.stringify([{ id: 1, title: 'Login page broken' }]) }] };
    });
    return s;
  };

  const server = http.createServer(async (rq, res) => {
    const u = new URL(rq.url ?? '/', base);
    try {
      if (mode === 'oauth') {
        if (u.pathname.startsWith('/.well-known/oauth-protected-resource')) return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base], ...(opts.scopes ? { scopes_supported: opts.scopes } : {}) });
        if (u.pathname === '/.well-known/oauth-authorization-server') return json(res, 200, {
          issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
          response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'] });
        if (u.pathname === '/register' && rq.method === 'POST') {
          const meta = JSON.parse(await readBody(rq));
          const client_id = `client-${++issued.registrations}`;
          clients.set(client_id, meta);
          return json(res, 201, { ...meta, client_id, client_id_issued_at: Math.floor(Date.now() / 1000) });
        }
        if (u.pathname === '/authorize') {
          const q = u.searchParams; lastAuthorize = q;
          const ok = opts.client ? q.get('client_id') === opts.client.id : clients.get(q.get('client_id') ?? '')?.redirect_uris.includes(q.get('redirect_uri'));
          if (!ok || q.get('code_challenge_method') !== 'S256') return json(res, 400, { error: 'invalid_request' });
          const code = crypto.randomBytes(8).toString('hex');
          codes.set(code, { challenge: q.get('code_challenge')!, client_id: q.get('client_id')!, redirect: q.get('redirect_uri')! });
          res.writeHead(302, { location: `${q.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(q.get('state') ?? '')}` }); res.end(); return;
        }
        if (u.pathname === '/token' && rq.method === 'POST') {
          const f = new URLSearchParams(await readBody(rq));
          if (opts.client && (f.get('client_id') !== opts.client.id || f.get('client_secret') !== opts.client.secret)) return json(res, 401, { error: 'invalid_client' });
          if (f.get('grant_type') === 'authorization_code') {
            const c = codes.get(f.get('code') ?? ''); codes.delete(f.get('code') ?? '');
            const ok = c && c.client_id === f.get('client_id') && c.redirect === f.get('redirect_uri')
              && crypto.createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') === c.challenge;
            return ok ? json(res, 200, newTokens()) : json(res, 400, { error: 'invalid_grant' });
          }
          if (f.get('grant_type') === 'refresh_token' && refresh.delete(f.get('refresh_token') ?? '')) {
            issued.refresh++;
            const t = newTokens();
            if (opts.client) { refresh.add(f.get('refresh_token')!); return json(res, 200, { ...t, refresh_token: undefined }); }   // Google keeps the refresh token
            return json(res, 200, t);
          }
          return json(res, 400, { error: 'invalid_grant' });
        }
      }
      if (u.pathname === '/mcp') {
        const got = String(rq.headers.authorization ?? '').replace(/^Bearer /, '');
        const allowed = mode === 'none' || (mode === 'token' ? got === opts.token : access.has(got));
        if (!allowed) {
          res.writeHead(401, { 'content-type': 'application/json',
            ...(mode === 'oauth' ? { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` } : {}) });
          res.end(JSON.stringify({ error: 'unauthorized' })); return;
        }
        const body = rq.method === 'POST' ? JSON.parse(await readBody(rq)) : undefined;
        if (body?.method === 'initialize') lastClientCapabilities = body.params?.capabilities;
        const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        const s = mcpServer();
        res.on('close', () => { void t.close(); void s.close(); });
        await s.connect(t);
        await t.handleRequest(rq as any, res, body);
        return;
      }
      json(res, 404, { error: 'not found' });
    } catch (e: any) {
      if (!res.headersSent) json(res, 500, { error: String(e?.message ?? e) });
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `${base}/mcp`, base, calls, issued, get lastAuthorize() { return lastAuthorize; }, get lastClientCapabilities() { return lastClientCapabilities; },
    get appHtml() { return app.html; }, set appHtml(h: string) { app.html = h; },
    expireTokens: () => access.clear(),
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
