# Connections

The **Connections** page in Studio lets you connect outside services, such as Notion, GitHub, Linear, Jira and Stripe, so Pingu and your other agents can use them. You sign in once. After that, the service's tools are available to every agent, or only to the agents you choose. Every call still goes through your policies.

A connection is a remote [MCP](https://modelcontextprotocol.io) server. The catalog lists hosted servers run by the services themselves; [Integrations](integrations.md) lists all of them, the ones you connect by address, and the ones that can't be connected yet. To connect anything else, use **Add custom** and give its MCP URL.

## Connecting

| The service uses | What happens |
|---|---|
| **Sign-in (OAuth)** | Agentgres registers itself with the service as a client. A window opens where you sign in and approve access. The service sends you back to Studio at `/oauth/callback`, and the window closes. |
| **Sign-in with your own client** | For services that don't let apps register themselves (Google, Microsoft, Slack, HubSpot, Box, Dropbox): you make a client once in the service's console and set its ID and secret where Studio and executors run. Then it's the same sign-in window. |
| **An API token** | You paste the token. It's tested, then saved. |
| **Nothing** (open servers) | It connects right away. |

Once connected, the server's tools are listed. Each one is registered as an MCP tool named `<connection>__<tool>`, for example `notion__search` or `github__create_issue`. Each tool keeps:

- **Its input schema:** the server's own JSON Schema, nested objects included.
- **What it does:** a tool the server marks read-only (`readOnlyHint`) is a *read*; anything else is a *write*, so policies that look at writes apply to it.
- **Its description,** with the service's name added.

Agents are told which services are connected. When an agent has enough tools that tool search is on, it finds a service's tools with `search_tools`.

**Refresh tools** picks up tools the service added and stops offering ones it removed. **Disconnect** removes the tools and deletes the credentials.

## Who can use a connection

By default, every agent can. On the connection, pick specific agents to share it with only them.

**Pingu (`super_agent`) and `app_builder` always have every connection.** Both ship with Agentgres and work for whoever asks: Pingu is the assistant people talk to, and `app_builder` builds the apps Pingu hands it. Sharing with chosen agents adds them alongside these two; the database adds them to any list, whether it was set from the page or with SQL.

The gate allows a connected service's tools for the agents it's shared with, the same way it allows an agent's own tools. Policies still apply to every call: approvals, argument checks and budgets.

In an enforced tenant, a connection can only share what its maker could share anyway:

- **Connecting** needs `CREATE TOOL:mcp`.
- **The row records who made it,** whatever a direct `INSERT` says.
- **It gives agents only its own tools:** MCP tools that target the connection and are owned by its maker. A row written by hand that lists someone else's tool, or a server from the executor's `--mcp` file, gives no one anything.
- **Changing or removing a connection** is for its maker or an ADMIN.

## Credentials

Tokens are stored encrypted in `agentsql.connections` with AES-256-GCM. The encryption key is never stored in the database, so reading that table gives no one a usable token. Studio never sends credentials to the browser.

| Key | Where |
|---|---|
| `AGENTSQL_SECRET_KEY` | Any string, set on Studio and on every executor that uses the connections. Recommended when executors run on other machines. |
| A key file | Without the variable, Studio creates `~/.agentgres/secret.key` (mode 0600) on first use. Override the path with `AGENTSQL_SECRET_KEY_FILE`. This works when Studio and the executor run on the same machine. |

If an executor has no key, or a different one, its calls fail with a message that says so. Losing the key only means connecting again.

OAuth tokens are refreshed when they expire, and the new tokens are saved back, encrypted. If a refresh is refused (for example, because you revoked access at the service), the call fails and asks you to connect again.

## Executors

Executors find the servers in two places. They check the `--mcp` file first. Any name not in it is looked up in the run's tenant's connections. Clients are cached per tenant and connection, and are reopened when the connection changes.

A connection that isn't connected, or is signed out, fails right away with a clear message. These failures are not retried like network errors.

## SQL

Through [agentsql-proxy](native-sql.md):

```sql
SHOW CONNECTIONS;
CREATE CONNECTION notion FROM CATALOG;                                    -- returns at once; SHOW CONNECTIONS shows the sign-in link
CREATE CONNECTION github FROM CATALOG WITH (token = 'env:GITHUB_TOKEN');   -- the token from the environment where the connection is made
CREATE CONNECTION wiki URL 'https://mcp.wiki.example.com/mcp' WITH (auth = oauth);
ALTER CONNECTION github SHARE WITH (release_bot);                         -- Pingu and app_builder always keep it
SHOW CONNECTION notion;                                                   -- its tools
REFRESH CONNECTION notion;
DROP CONNECTION github;
```

| Statement | What happens |
|---|---|
| `SHOW CONNECTIONS` / `SHOW CONNECTION` | Read from the database. |
| `ALTER … SHARE WITH`, `DROP` | Done in the database, at once. |
| `CREATE`, `REFRESH` | Recorded as a request on the connection. Studio, or any executor (unless started with Studio, which runs its own), carries it out within a second or two, as the person who issued the statement. |

The worker that carries out a request needs three things:

- **The secret key.**
- **Network access** to the service.
- **For a sign-in, a callback address your browser can reach.** It tries these in order: `AGENTSQL_OAUTH_REDIRECT`; Studio's own `/oauth/callback` (or `AGENTSQL_STUDIO_URL`); or a small page the executor serves at `http://127.0.0.1:7701/oauth/callback` (port `AGENTSQL_OAUTH_PORT`).

In an enforced tenant, the worker acts for the person who issued the statement, so its database user must be an ADMIN there.

Tokens must be given as `env:NAME`. The worker reads that variable from its own environment. A token typed into SQL would be kept in your client's history and the server's logs, so it's refused.

```sql
SELECT name, title, url, auth, status, error, tools, agents FROM agentsql.connections;   -- never select secret: it's ciphertext
SHOW CONNECTION TOOLS FOR AGENT super_agent;                                            -- the tools an agent gets from connections
SELECT id, title, auth FROM agentsql.connector_catalog;                                -- what FROM CATALOG knows
```

A connection's tools are ordinary rows in `agentsql.tools` (kind `mcp`, target `{"server": "<connection>", "tool": "<name>"}`).

## Google Workspace

Gmail, Google Drive, Google Calendar, Google Docs, Google Sheets, Google Slides, Google Chat, Google Tasks and Google Contacts (the People API) are in the catalog, under **Google Workspace**. They're Google's own hosted MCP servers ([Google's guide](https://developers.google.com/workspace/guides/configure-mcp-servers)).

Google doesn't let apps register themselves for sign-in, so these use **an OAuth client you make once** in your Google Cloud project, shared by every Google service:

1. **Turn on each product's MCP service and API** in the project. For Gmail that's `gmailmcp.googleapis.com` and `gmail.googleapis.com`; for Drive it's `drivemcp.googleapis.com` and `drive.googleapis.com`, and so on. Studio shows the exact names for each service.
2. **Set up the OAuth consent screen.** Choose Internal if you can; otherwise add test users. Add the scopes of the services you'll use (Studio lists them).
3. **Create an OAuth client** of type **Web application**, and tick **Use this client for an AI-powered agent**. Add Studio's `/oauth/callback` address as a redirect URI, for example `https://studio.example.com/oauth/callback`, or `http://localhost:7700/oauth/callback` on your own machine.
4. **Set `AGENTSQL_GOOGLE_CLIENT_ID` and `AGENTSQL_GOOGLE_CLIENT_SECRET`** where Studio and your executors run, and restart them.

Then connect each service as usual. Until the client is set up, the service's dialog shows these steps instead of a sign-in button.

- **Kept signed in.** Agentgres asks Google for offline access, so it gets a refresh token. It renews the hour-long access token before it expires and saves the new one, encrypted.
- **The client secret is never stored.** It's read from the environment. Executors need it too, to renew tokens.
- **Each service asks only for its own scopes,** as Google lists them. Signing in to Docs doesn't grant Gmail.
- **Confirmations.** Google's servers can ask the person to confirm sensitive actions, such as sending an email or trashing a file, through MCP elicitation. Agentgres doesn't answer those prompts, so it uses the `/mcp/v1self` addresses that Google provides for such clients. Use Agentgres policies and approvals to decide which actions need a person. Google Contacts has no such address and uses `/mcp/v1`.
- **Google Chat:** sending messages needs a Chat app configured in the same project.
- **Endpoints:** `AGENTSQL_GOOGLE_AUTH_URL` and `AGENTSQL_GOOGLE_TOKEN_URL` override Google's sign-in and token addresses (for a proxy).

In SQL it's the same as any catalog service, once the client is set up where the connection is made:

```sql
CREATE CONNECTION gmail FROM CATALOG;        -- then SHOW CONNECTIONS for the sign-in link
CREATE CONNECTION google_calendar FROM CATALOG;
```

Google's sign-in and MCP servers were built against Google's published documentation and tested with a stand-in server. They haven't been tried against a live Google account yet.

## Microsoft 365

Two of Microsoft's hosted MCP servers are in the catalog, under **Microsoft 365**:

| Service | What it reaches | Server |
|---|---|---|
| **Microsoft 365** | Outlook mail and calendar, Teams chats and channels, SharePoint, OneDrive and Word, and Microsoft 365 Copilot | Work IQ, `https://workiq.svc.cloud.microsoft/mcp` ([Microsoft's guide](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/work-iq/mcp/overview)) |
| **Microsoft Entra & Intune** | Users, groups, sign-ins, policies and devices (read only) | MCP Server for IT Admins, `https://mcp.svc.cloud.microsoft/admin` ([Microsoft's guide](https://learn.microsoft.com/en-us/graph/mcp-server/overview)) |

Work IQ is one server for all of Microsoft 365. It works with Microsoft 365 data by path (`fetch /me/messages`), and can ask Microsoft 365 Copilot. Microsoft's separate Mail, Calendar and Teams servers are its legacy path, so they're not in the catalog.

Like Google, Microsoft doesn't let apps register themselves for sign-in. These use **an app you register once** in your Microsoft Entra tenant, shared by both services:

1. **Register an app** in the Entra admin center (App registrations), for your organization only. Add a **Web** redirect URI: Studio's `/oauth/callback` address, for example `https://studio.example.com/oauth/callback`, or `http://localhost:7700/oauth/callback` on your own machine.
2. **Make a client secret** under Certificates & secrets.
3. **Add delegated API permissions, and grant admin consent:**
   - for Microsoft 365, `WorkIQAgent.Ask` under **Work IQ** (APIs my organization uses);
   - for Entra & Intune, `MCP.Server.Access` and `User.Read`, plus the read permissions your questions need, such as `User.Read.All`, `Group.Read.All`, `AuditLog.Read.All`, `Policy.Read.All` or `DeviceManagementManagedDevices.Read.All`.
4. **Set `AGENTSQL_MICROSOFT_CLIENT_ID`, `AGENTSQL_MICROSOFT_CLIENT_SECRET` and `AGENTSQL_MICROSOFT_TENANT_ID`** (the directory ID) where Studio and your executors run, and restart them.

Then connect each service as usual. Until the app is set up, the service's dialog shows these steps instead of a sign-in button.

- **What Work IQ needs from Microsoft.** Each person using it needs a Microsoft 365 Copilot license. Work IQ calls are billed as Copilot Credits, so your tenant needs a usage-based billing plan in Copilot Studio with the people assigned to it. An admin enables the tenant for Work IQ once ([Microsoft's steps](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/work-iq/enable-work-iq)).
- **Each person signs in as themselves.** Work IQ and Entra act as the signed-in person, within their Microsoft 365 permissions, sensitivity labels and Entra roles.
- **Kept signed in.** Agentgres asks for `offline_access`, so it gets a refresh token, and renews the access token before it expires.
- **Scopes.** Microsoft 365 asks for `WorkIQAgent.Ask`, the scope Work IQ publishes. Entra & Intune asks for what its server publishes, read when you connect.
- **Entra & Intune is read only here.** The server asks the person to confirm each change through MCP elicitation, which Agentgres doesn't answer, so changes are refused. Use Agentgres policies and approvals for what needs a person.
- **Tenant.** Without `AGENTSQL_MICROSOFT_TENANT_ID`, sign-in goes to Microsoft's `organizations` endpoint, which only works for apps registered for any organization. `AGENTSQL_MICROSOFT_AUTH_URL` and `AGENTSQL_MICROSOFT_TOKEN_URL` override the addresses (for a proxy).

In SQL:

```sql
CREATE CONNECTION microsoft_365 FROM CATALOG;     -- then SHOW CONNECTIONS for the sign-in link
CREATE CONNECTION microsoft_entra FROM CATALOG;
```

Microsoft's sign-in and MCP servers were built against Microsoft's published documentation and each server's own metadata, and tested with a stand-in server. They haven't been tried against a live Microsoft 365 tenant yet.

## Google Cloud

Google Cloud's remote MCP servers are in the catalog, under **Google Cloud**: BigQuery, Cloud Storage, Cloud SQL, AlloyDB, Spanner, Firestore, Bigtable, Knowledge Catalog (Dataplex), Managed Service for Apache Spark (Dataproc), Pub/Sub, Cloud Run, GKE, Compute Engine, Cloud Logging, Cloud Monitoring, Cloud Trace, Error Reporting, Resource Manager and IAM ([Google's list](https://docs.cloud.google.com/mcp/supported-products)).

They sign in with **the same Google OAuth client as Google Workspace** (`AGENTSQL_GOOGLE_CLIENT_ID` and `AGENTSQL_GOOGLE_CLIENT_SECRET`), as the person who connects, so agents act within that person's IAM roles. For each service:

1. **Turn on the API and its MCP server** in the project: `gcloud beta services mcp enable bigquery.googleapis.com --project=PROJECT_ID` (Studio shows the service name).
2. **Grant the people who'll use it the MCP Tool User role** (`roles/mcp.toolUser`), plus the roles the work needs, such as BigQuery Job User.
3. **Add the scope to the consent screen.** BigQuery asks for `https://www.googleapis.com/auth/bigquery`; the others ask for `https://www.googleapis.com/auth/cloud-platform`.

```sql
CREATE CONNECTION bigquery FROM CATALOG;
CREATE CONNECTION cloud_logging FROM CATALOG;
```

Two Google servers take an API key instead, sent in the `X-Goog-Api-Key` header: **Google Maps (Grounding Lite)**, for places, weather and routes, and **Google Developer Knowledge**, which searches Google's developer documentation. Restrict the key to that one API.

```sql
CREATE CONNECTION google_maps FROM CATALOG WITH (token = 'env:MAPS_API_KEY');
```

## Slack, HubSpot, Box and Dropbox

These services don't let apps register themselves either, so each signs in with **an app you make once** in its own console. Studio shows the steps for each, with your redirect address filled in.

| Service | Make | Set | Notes |
|---|---|---|---|
| **Slack** | A Slack app for your workspace ([api.slack.com/apps](https://api.slack.com/apps)), with the redirect URL Studio's `/oauth/callback` and the user token scopes Studio lists. Turn on its MCP server under **Agents & AI Apps** and install it. | `AGENTSQL_SLACK_CLIENT_ID`, `AGENTSQL_SLACK_CLIENT_SECRET` | Slack only lets internal or Marketplace apps use its MCP server. Sign-in uses Slack's user sign-in (`oauth/v2_user`), so agents act as the person who connected. Leave token rotation off: the user token then doesn't expire. |
| **HubSpot** | An MCP auth app in your HubSpot account (**Development → MCP Auth Apps**), with the redirect URL. | `AGENTSQL_HUBSPOT_CLIENT_ID`, `AGENTSQL_HUBSPOT_CLIENT_SECRET` | HubSpot decides the scopes from its tools, so none are asked for. Sign-in and tokens go through `mcp.hubspot.com` itself, with PKCE. |
| **Box** | Integration credentials on the **Box MCP server** integration in the Box Admin Console, with the redirect URI and the scopes `root_readwrite` and `ai.readwrite`. | `AGENTSQL_BOX_CLIENT_ID`, `AGENTSQL_BOX_CLIENT_SECRET` | A Box admin enables MCP for the enterprise first. People still only reach content they can open in Box. |
| **Dropbox** | A Dropbox app ([dropbox.com/developers/apps](https://www.dropbox.com/developers/apps)), scoped access, with the redirect URI and the permissions your agents need. | `AGENTSQL_DROPBOX_CLIENT_ID` (app key), `AGENTSQL_DROPBOX_CLIENT_SECRET` (app secret) | Agentgres asks for offline access, so it gets a refresh token: Dropbox's access tokens last a few hours. |

Like Google and Microsoft, the client secret is read from the environment and never stored, and `AGENTSQL_<APP>_AUTH_URL` and `AGENTSQL_<APP>_TOKEN_URL` override the sign-in and token addresses (for a proxy). These sign-ins were built against each service's published documentation and tested with a stand-in server; they haven't been tried against live accounts yet.

```sql
CREATE CONNECTION slack FROM CATALOG;      -- then SHOW CONNECTIONS for the sign-in link
CREATE CONNECTION hubspot FROM CATALOG;
```

## The catalog

The catalog is in `src/connectors.ts`. Each entry has a URL, an auth type, the service's website and a color.

Tiles show the service's own site icon. The browser loads it from Google's favicon service using only the service's domain; nothing about you or your connections is sent. When the browser is offline, or the icon can't be loaded, the tile shows a monogram on the service's color instead. A custom connection uses its server's domain (`mcp.example.com` becomes `example.com`). One running on this machine gets a monogram. The services change their addresses from time to time (Atlassian moved from `/v1/sse` to `/v2/mcp`). When one stops working, update its URL there, or add it as a custom connection in the meantime.

Some services don't let clients register themselves for OAuth. GitHub is one; it's in the catalog with an API token instead, as are PagerDuty, Smartsheet and Firecrawl. Google, Microsoft, Slack, HubSpot, Box and Dropbox are others; their services sign in with a client you register (see [Google Workspace](#google-workspace), [Microsoft 365](#microsoft-365), [Google Cloud](#google-cloud) and [Slack, HubSpot, Box and Dropbox](#slack-hubspot-box-and-dropbox)). A token sent in a header other than `Authorization` (Google's API keys use `X-Goog-Api-Key`) is set by the entry's `header`.

The full list, by category, is on [Integrations](integrations.md).
