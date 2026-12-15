# Connections: letting agents work in your other tools

**In one sentence:** sign in to a service like Notion, GitHub, Linear, Jira or Stripe once, and your agents can use it, with every action still checked by your rules.

## Why it exists

Most of a team's work lives in other tools: tasks in Linear, docs in Notion, code in GitHub, payments in Stripe. An assistant that can't reach them can only talk *about* your work, not do it.

The usual ways to connect an AI to these tools have problems:

- **Pasting an API key into a config file** hands over everything the key can do, puts the key on disk in plain text, and is hard to take back.
- **Writing a custom integration for each service** is slow, and each one needs its own security review.

Connections use **MCP** (the Model Context Protocol), a common way for services to offer tools to AI assistants. Many services now run their own MCP server; Agentgres connects to it on your behalf.

**What you get:**

- **Sign-in, not keys.** For most services you sign in on the service's own page and approve what the assistant may do. Agentgres never sees your password, and you can revoke access from the service at any time.
- **Credentials that can't leak from the database.** What Agentgres keeps to stay signed in is encrypted with a key that isn't in the database.
- **The same rules as everything else.** A connected service's tools go through the gate. "Merging a pull request needs approval" is an ordinary policy.
- **Pingu gets everything you connect**, while other agents can be limited to what they need.

## How it works

**1. You pick a service.** Studio's **Connections** page lists hosted MCP servers run by the services themselves (90 in the catalog, including Google Workspace, Microsoft 365 and Google Cloud; see [Integrations](../integrations.md)), grouped by category, plus **Add custom** for any MCP server address.

**2. You sign in, or give a token.**

- **Sign-in (OAuth):** Agentgres registers itself with the service as an app, opens the service's sign-in page in a small window, and you approve. The service sends you back to Studio, which finishes the connection and closes the window.
- **Sign-in with your own client:** Google, Microsoft, Slack, HubSpot, Box and Dropbox don't let apps register themselves, so their services sign in with an OAuth client (app) you create once in the service's console and give to Studio and your executors.
- **API token:** for services that don't offer sign-in to apps (GitHub uses a personal access token), you paste a token.
- **Nothing:** some servers are open (public documentation, for example).

**3. Agentgres stores the credentials, encrypted.** It uses AES-256 with a key from the `AGENTSQL_SECRET_KEY` setting, or a key file Studio creates in your home folder. The database only ever holds scrambled text. Studio never sends credentials to the browser.

**4. The service's tools are added.** Agentgres asks the service which tools it offers and registers each one, named `<connection>__<tool>`: for example `linear__create_issue`, `notion__search`. Each keeps:

- the service's own description of the inputs;
- whether it only **reads** or **changes things** (from the service's own labels), which decides how carefully it's treated;
- its description, with the service's name added.

**5. Agents use them.** Every agent can, unless you limit the connection to some agents (Pingu and `app_builder` always keep every connection). Agents are told which services are connected, so a request about Linear reaches for the Linear tools. Every call passes the gate like any other tool.

**6. Staying signed in.** Sign-ins expire; Agentgres renews them automatically and stores the new ones, encrypted. If you revoke access at the service, calls fail with a message asking you to connect again.

## In Studio

**Connections** shows what's connected, then **Most used** (or **Show all**), with search and categories:

![The Connections page: services to connect, by category, with Most used and Show all](../guide/images/studio-connections.png)

Click a service, then **Sign in and connect** (or paste a token). Once connected, the service shows its tools, each marked *reads* or *changes things*, who can use it, and buttons to **Refresh tools** and **Disconnect**:

![A connected service: its tools, marked reads or changes things, and who can use it (Pingu always can)](../guide/images/studio-connections-detail.png)

Then just ask Pingu: *"What's open in Linear for the auth team?"*, *"Add these notes to the Q4 page in Notion."*

## In SQL

```sql
CREATE CONNECTION notion FROM CATALOG;                                    -- then SHOW CONNECTIONS for the sign-in link
CREATE CONNECTION github FROM CATALOG WITH (token = 'env:GITHUB_TOKEN');   -- the token is read where the connection is made
CREATE CONNECTION wiki URL 'https://mcp.wiki.example.com/mcp' WITH (auth = oauth);

SHOW CONNECTIONS;                                       -- status, tools, who may use it, and the sign-in link when one is needed
SHOW CONNECTION notion;                                 -- its tools
ALTER CONNECTION github SHARE WITH (release_bot);       -- Pingu and app_builder always keep it; ALL AGENTS to share with everyone
REFRESH CONNECTION notion;                              -- pick up new tools
DROP CONNECTION wiki;                                   -- removes its tools and credentials
```

**Why does `CREATE CONNECTION` return before it's connected?** Connecting needs the network and the encryption key, which the database deliberately doesn't have. So the database records the request, and Studio or an executor (which do have them) carries it out a moment later, as you. For sign-in services, the link then appears in `SHOW CONNECTIONS`.

**Why must tokens be `env:NAME`?** A token typed into SQL would be kept in your SQL history and in the server's logs. `env:GITHUB_TOKEN` means "read it from the environment where the connection is made", so the token itself never passes through SQL.

## Add rules to connected tools

Connected tools are ordinary tools, so every kind of policy works:

```sql
CREATE POLICY merge_needs_review ON TOOL github__merge_pull_request
  CHECK (approval_granted()) ELSE REQUIRE APPROVAL FROM engineering
  MESSAGE 'Merging needs an engineer''s approval';

CREATE POLICY few_issues_per_task ON TOOL linear__create_issue
  CHECK (step_count('linear__create_issue') < 5)
  MESSAGE 'At most 5 new issues per task: ask the person before creating more';
```

## Running in production

- **Give Studio and every executor the same `AGENTSQL_SECRET_KEY`.** Executors need it to use the credentials. Without it (or with a different one), calls fail with a message saying so.
- **The sign-in page must be reachable from your browser.** It's Studio's `/oauth/callback` page; set `AGENTSQL_STUDIO_URL` if Studio is behind another address.
- **In an enforced tenant** (with permissions turned on), connecting needs permission to create tools, a connection only shares the tools it created, and only its creator or an admin may change it.

## Common questions

**Where's my password?** Agentgres never sees it: you sign in on the service's own page.

**Can I limit what Pingu can do in a service?** Yes, two ways: approve only limited access when you sign in (if the service offers that), and add policies on its tools.

**A service in the catalog stopped working.** Services sometimes move their MCP address. Check the service's docs; you can add the new address with **Add custom** while the catalog is updated.

**How do I connect Gmail, Drive or Calendar?** They're under **Google Workspace**. Google only lets apps sign in with an OAuth client you create, so you set one up once in your Google Cloud project and give it to Studio and your executors (`AGENTSQL_GOOGLE_CLIENT_ID`, `AGENTSQL_GOOGLE_CLIENT_SECRET`). Studio shows the steps in each Google service's dialog; the details are in the [Google Workspace reference](../connections.md#google-workspace).

**How do I connect Outlook, Teams or SharePoint?** They're under **Microsoft 365**: one service, Work IQ, reaches mail, calendar, Teams, SharePoint, OneDrive and Word. Microsoft only lets apps sign in with an app you register in your Entra tenant, so you register one once and give it to Studio and your executors (`AGENTSQL_MICROSOFT_CLIENT_ID`, `AGENTSQL_MICROSOFT_CLIENT_SECRET`, `AGENTSQL_MICROSOFT_TENANT_ID`). Work IQ also needs Microsoft 365 Copilot licenses. Details: [Microsoft 365 reference](../connections.md#microsoft-365).

**Why isn't Microsoft 365 listed?** The catalog lists services that run their own MCP server that agents can sign in to. Others can be added with **Add custom** when they offer one.

Reference: [Connections](../connections.md) · Recipe: [Connect your apps](../cookbook/connect-your-apps.md)
