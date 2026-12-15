# Connect your apps: Notion, GitHub, Linear, Jira, Stripe…

**You want** Pingu (and your other agents) to work in the tools your team already uses.

## In Studio

1. Open **Connections**. Find the service, by name or by category.
2. Click it, then **Sign in and connect**. A window opens at the service. Approve access, and it closes itself. Some services take an API token instead (GitHub uses a personal access token).
3. The service is **Connected**, with its tools listed (each marked *reads* or *changes things*).

![The Connections page: a catalog of services to connect, by category](../guide/images/studio-connections.png)

Now ask Pingu: *"What's open in Linear for the auth team?"* or *"Add these notes to the Q4 page in Notion."*

Not in the catalog? **Add custom** takes any MCP server URL, with sign-in, a token, or nothing.

## In SQL

```sql
CREATE CONNECTION notion FROM CATALOG;                                    -- then SHOW CONNECTIONS for the sign-in link
CREATE CONNECTION github FROM CATALOG WITH (token = 'env:GITHUB_TOKEN');   -- the token is read where the connection is made
CREATE CONNECTION wiki URL 'https://mcp.wiki.example.com/mcp' WITH (auth = oauth);

SHOW CONNECTIONS;                     -- status, tools, who can use it, and the sign-in link while one is needed
SHOW CONNECTION notion;               -- its tools
REFRESH CONNECTION notion;            -- pick up tools the service added
DROP CONNECTION wiki;
```

`CREATE` returns at once. Studio or an executor connects the service a moment later, as you. For a sign-in, the link appears in `SHOW CONNECTIONS`: open it, approve, and the connection goes live. Tokens must be given as `env:NAME`; a token typed into SQL would stay in your history and the server's logs, so it's refused.

## Choose who can use it

Every agent can, by default. To limit it:

```sql
ALTER CONNECTION github SHARE WITH (triage_bot, release_bot);   -- Pingu and app_builder always keep every connection
ALTER CONNECTION github SHARE WITH ALL AGENTS;
```

Or in Studio, on the connection: **Who can use it**.

## Keep it safe

- Every call still passes the gate. Write a policy on a connected tool like any other, e.g. require approval for `github__merge_pull_request`.
- Credentials are encrypted in the database with a key it doesn't hold (`AGENTSQL_SECRET_KEY`, or a key file Studio creates). Executors need the same key.
- Disconnecting removes the tools and deletes the credentials.


## Why it works this way

- **Signing in once, through the service's own page,** means you give the agent exactly the access you approve there, and you can revoke it from the service at any time. Agentgres never sees your password.
- **Credentials are encrypted with a key the database doesn't hold,** so a database backup or someone reading tables can't use them.
- **The connected service's tools go through the same gate as everything else,** so the rules you'd want ("merging a pull request needs approval") work the same way.
- **Pingu and `app_builder` always have every connection**: Pingu is the assistant people talk to, and `app_builder` builds apps over connections for it. Specialists get only what they need.

See also: [Connections reference](../connections.md).
