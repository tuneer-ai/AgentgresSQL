/**
 * Sign-in with an OAuth client you register yourself, for services whose sign-in server doesn't let apps register
 * themselves (no dynamic client registration). Google is one: its Workspace MCP servers (Gmail, Drive, Docs, Sheets,
 * Slides, Calendar, Chat, Tasks, People) take tokens from a client made in your Google Cloud project. Microsoft is
 * another: Microsoft 365 (Work IQ) and Entra take tokens from an app registered in your Entra tenant
 * (AGENTSQL_MICROSOFT_TENANT_ID names the tenant; without it, any work or school account's). Slack, HubSpot, Box and
 * Dropbox are others: each takes a client (app) you make in its own console.
 *
 * The client ID and secret come from the environment where connections are made and used (Studio and executors):
 * AGENTSQL_<APP>_CLIENT_ID and AGENTSQL_<APP>_CLIENT_SECRET. They're never stored in the database. Sign-in is the
 * authorization code flow with PKCE (S256), asking for offline access so the connection stays signed in; access
 * tokens are refreshed before they expire. AGENTSQL_<APP>_AUTH_URL and AGENTSQL_<APP>_TOKEN_URL override the
 * endpoints (for a proxy, or tests).
 */
import crypto from 'node:crypto';

export interface OAuthApp {
  id: string;
  label: string;
  env: string;
  authorize: string;
  token: string;
  /** added to every sign-in address */
  params: Record<string, string>;
  /** asked for with every service's own scopes (Microsoft: offline_access, for a refresh token) */
  scopes?: string[];
  /** the endpoints name a tenant ({tenant}), from <env>_TENANT_ID, else this */
  tenant?: string;
  /** how the scopes are joined in the sign-in address (Slack takes commas) */
  scopeSeparator?: string;
  /** where to make the client, and the guide */
  console: string;
  docs: string;
  /** the steps to make the client, shown on the Connections page ({redirect} and {env} are filled in); Google's and
   * Microsoft's have their own */
  setup?: string[];
}

export const OAUTH_APPS: Record<string, OAuthApp> = {
  google: {
    id: 'google', label: 'Google', env: 'AGENTSQL_GOOGLE',
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token',
    // offline access gives a refresh token; consent makes Google give one again when someone connects a second time
    params: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
    console: 'https://console.cloud.google.com/auth/clients',
    docs: 'https://developers.google.com/workspace/guides/configure-mcp-servers',
  },
  microsoft: {
    id: 'microsoft', label: 'Microsoft', env: 'AGENTSQL_MICROSOFT',
    authorize: 'https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize', token: 'https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token',
    // a single-tenant app (the usual registration) only gets tokens from its own tenant's endpoints
    tenant: 'organizations', scopes: ['offline_access'], params: { prompt: 'select_account' },
    console: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
    docs: 'https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/work-iq/mcp/overview',
  },
  // Slack's MCP server takes user tokens from a Slack app you register (no dynamic registration), through its user
  // sign-in (oauth/v2_user), which returns the user token at the top level. Scopes are comma separated.
  slack: {
    id: 'slack', label: 'Slack', env: 'AGENTSQL_SLACK',
    authorize: 'https://slack.com/oauth/v2_user/authorize', token: 'https://slack.com/api/oauth.v2.user.access',
    scopeSeparator: ',', params: {},
    console: 'https://api.slack.com/apps', docs: 'https://docs.slack.dev/ai/slack-mcp-server/',
    setup: [
      'Create a Slack app at api.slack.com/apps for your workspace (an internal app: Slack only lets Marketplace or internal apps use its MCP server).',
      'Under OAuth & Permissions, add the redirect URL {redirect} and the user token scopes listed below. Leave token rotation off.',
      'Under Agents & AI Apps, turn on the MCP server for the app, and install it to your workspace.',
      'Set {env}_CLIENT_ID and {env}_CLIENT_SECRET (Basic Information) where Studio and your executors run, and restart them.',
    ],
  },
  // HubSpot's remote MCP server signs in through itself (mcp.hubspot.com/oauth), with an MCP auth app you create in
  // your HubSpot account. It decides the scopes from the tools, so none are asked for.
  hubspot: {
    id: 'hubspot', label: 'HubSpot', env: 'AGENTSQL_HUBSPOT',
    authorize: 'https://mcp.hubspot.com/oauth/authorize/user', token: 'https://mcp.hubspot.com/oauth/v3/token', params: {},
    console: 'https://app.hubspot.com/l/mcp-auth-apps/',
    docs: 'https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server',
    setup: [
      'In HubSpot, go to Development → MCP Auth Apps (MCP Connectors) and create one.',
      'Add the redirect URL {redirect}.',
      'Set {env}_CLIENT_ID and {env}_CLIENT_SECRET from the app’s details where Studio and your executors run, and restart them.',
    ],
  },
  // Box's MCP server takes tokens from integration credentials a Box admin adds to the Box MCP server integration.
  box: {
    id: 'box', label: 'Box', env: 'AGENTSQL_BOX',
    authorize: 'https://account.box.com/api/oauth2/authorize', token: 'https://api.box.com/oauth2/token', params: {},
    console: 'https://app.box.com/master/integrations', docs: 'https://developer.box.com/guides/box-mcp/remote/',
    setup: [
      'In the Box Admin Console, open Integrations, find Box MCP server and click Configure.',
      'Under Additional Configuration, add Integration Credentials, with the redirect URI {redirect} and the scopes listed below.',
      'Set {env}_CLIENT_ID and {env}_CLIENT_SECRET where Studio and your executors run, and restart them.',
    ],
  },
  // Dropbox's MCP server registers only some clients itself; any other connects with a token from a Dropbox app you
  // make. Offline access gives a refresh token (Dropbox's access tokens last hours).
  dropbox: {
    id: 'dropbox', label: 'Dropbox', env: 'AGENTSQL_DROPBOX',
    authorize: 'https://www.dropbox.com/oauth2/authorize', token: 'https://api.dropboxapi.com/oauth2/token',
    params: { token_access_type: 'offline' },
    console: 'https://www.dropbox.com/developers/apps', docs: 'https://help.dropbox.com/integrations/connect-dropbox-mcp-server',
    setup: [
      'Create an app at dropbox.com/developers/apps (Scoped access, Full Dropbox), and give it the permissions your agents need.',
      'Under OAuth 2, add the redirect URI {redirect}.',
      'Set {env}_CLIENT_ID (App key) and {env}_CLIENT_SECRET (App secret) where Studio and your executors run, and restart them.',
    ],
  },
};

export interface AppCredentials { client_id: string; client_secret: string }

/** The client for an app, from the environment; undefined when it isn't set up here. */
export function appCredentials(app: OAuthApp): AppCredentials | undefined {
  const id = process.env[`${app.env}_CLIENT_ID`]?.trim(), secret = process.env[`${app.env}_CLIENT_SECRET`]?.trim();
  return id && secret ? { client_id: id, client_secret: secret } : undefined;
}

const endpoint = (app: OAuthApp, which: 'authorize' | 'token') =>
  process.env[`${app.env}_${which === 'authorize' ? 'AUTH' : 'TOKEN'}_URL`]
  || app[which].replace('{tenant}', encodeURIComponent(process.env[`${app.env}_TENANT_ID`]?.trim() || app.tenant || 'common'));

/** What to tell someone when the app's client isn't set up where the connection is made. */
export function setupMessage(app: OAuthApp, title: string): string {
  return `${title} signs in with your own ${app.label} OAuth client: set ${app.env}_CLIENT_ID and ${app.env}_CLIENT_SECRET`
    + `${app.tenant ? ` (and ${app.env}_TENANT_ID)` : ''} where Studio and executors run (make the client at ${app.console}; guide: ${app.docs})`;
}

export function pkce(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

/** The address that sends the person to sign in. */
export function authorizeUrl(app: OAuthApp, creds: AppCredentials, o: { redirect: string; scopes: string[]; state: string; challenge: string }): string {
  const u = new URL(endpoint(app, 'authorize'));
  const scopes = [...new Set([...o.scopes, ...(app.scopes ?? [])])];
  // a service that decides the scopes itself (HubSpot, Dropbox's app permissions) is asked for none
  const q = { client_id: creds.client_id, redirect_uri: o.redirect, response_type: 'code', ...(scopes.length ? { scope: scopes.join(app.scopeSeparator ?? ' ') } : {}),
    state: o.state, code_challenge: o.challenge, code_challenge_method: 'S256', ...app.params };
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  return u.toString();
}

export interface AppTokens { access_token: string; refresh_token?: string; expires_at?: number; scope?: string }

async function tokenRequest(app: OAuthApp, creds: AppCredentials, form: Record<string, string>): Promise<AppTokens> {
  const r = await fetch(endpoint(app, 'token'), {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ ...form, client_id: creds.client_id, client_secret: creds.client_secret }),
  });
  const body: any = await r.json().catch(() => ({}));
  if (!r.ok || !body.access_token) throw new Error(`${app.label} sign-in failed: ${body.error_description || body.error || `HTTP ${r.status}`}`);
  return { access_token: body.access_token, refresh_token: body.refresh_token, scope: body.scope,
    expires_at: body.expires_in ? Date.now() + Number(body.expires_in) * 1000 : undefined };
}

/** The code from the sign-in reply, for tokens. */
export function exchangeCode(app: OAuthApp, creds: AppCredentials, o: { code: string; verifier: string; redirect: string }): Promise<AppTokens> {
  return tokenRequest(app, creds, { grant_type: 'authorization_code', code: o.code, code_verifier: o.verifier, redirect_uri: o.redirect });
}

/** Tokens that are good for at least another minute: the same ones, or new ones from the refresh token. */
export async function freshTokens(app: OAuthApp, creds: AppCredentials, t: AppTokens): Promise<{ tokens: AppTokens; refreshed: boolean }> {
  if (!t.expires_at || t.expires_at - 60_000 > Date.now()) return { tokens: t, refreshed: false };
  if (!t.refresh_token) throw new Error(`the ${app.label} sign-in expired and can't be renewed: connect it again`);
  const n = await tokenRequest(app, creds, { grant_type: 'refresh_token', refresh_token: t.refresh_token });
  return { tokens: { ...n, refresh_token: n.refresh_token ?? t.refresh_token }, refreshed: true };   // Google keeps the refresh token; Microsoft sends a new one
}
