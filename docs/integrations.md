# Integrations

Agentgres connects to any service that runs a remote [MCP](https://modelcontextprotocol.io) server. This page lists every service you can connect today, how each one signs in, the services you can connect by address, and the ones that can't be connected yet and why.

To connect one, open **Connections** in Studio, or use SQL:

```sql
CREATE CONNECTION linear FROM CATALOG;                                     -- sign-in: SHOW CONNECTIONS has the link
CREATE CONNECTION firecrawl FROM CATALOG WITH (token = 'env:FIRECRAWL_API_KEY');
CREATE CONNECTION snowflake URL 'https://<account>.snowflakecomputing.com/api/v2/databases/<db>/schemas/<schema>/mcp-servers/<name>' WITH (auth = oauth);
```

How connecting works, and how credentials are kept, is in [Connections](connections.md).

## How each service signs in

| Connects with | What you do |
|---|---|
| **Sign-in** | Nothing ahead of time. Agentgres registers itself with the service (dynamic client registration) and you approve access on the service's page. |
| **Sign-in or API token** | Sign in, or paste a key if the service's sign-in doesn't take Agentgres, or for an unattended setup. |
| **API token** | Paste a key from the service (`env:NAME` in SQL). It's sent as `Authorization: Bearer …` unless the table names another header. |
| **Your … client / app** | The service doesn't let apps register themselves, so you make an OAuth client once in its console and set its ID and secret where Studio and your executors run. See [Google Workspace](connections.md#google-workspace), [Microsoft 365](connections.md#microsoft-365), [Google Cloud](connections.md#google-cloud) and [Slack, HubSpot, Box and Dropbox](connections.md#slack-hubspot-box-and-dropbox). |
| **Nothing** | Open servers, such as public documentation. |

Some sign-ins were built from the service's published documentation and tested against a stand-in server. If a service has moved its address, connect it with **Add custom** (or `CREATE CONNECTION … URL`) until the catalog is updated.

## The catalog

### Google Workspace

| Service | `FROM CATALOG` name | Connects with | What agents can do |
|---|---|---|---|
| Gmail | `gmail` | Your Google client | Search and read email, draft messages, and label or archive them |
| Google Drive | `google_drive` | Your Google client | Search and read files in Drive, and create files |
| Google Calendar | `google_calendar` | Your Google client | See calendars and free time, and read, create and update events |
| Google Docs | `google_docs` | Your Google client | Read, create and edit documents |
| Google Sheets | `google_sheets` | Your Google client | Read, create and edit spreadsheets |
| Google Slides | `google_slides` | Your Google client | Read, create and edit presentations |
| Google Chat | `google_chat` | Your Google client | Read spaces and messages, and send messages (sending needs a Chat app in your project) |
| Google Tasks | `google_tasks` | Your Google client | Read and manage task lists and tasks |
| Google Contacts | `google_contacts` | Your Google client | Look people up in your organization's directory and your contacts |

### Microsoft 365

| Service | `FROM CATALOG` name | Connects with | What agents can do |
|---|---|---|---|
| Microsoft 365 | `microsoft_365` | Your Entra app | Outlook mail and calendar, Teams, SharePoint, OneDrive and Word, and Microsoft 365 Copilot (Work IQ: needs Microsoft 365 Copilot licenses) |
| Microsoft Entra & Intune | `microsoft_entra` | Your Entra app | Look up users, groups, sign-ins, policies and devices in Microsoft Entra ID and Intune (read only) |

### Google Cloud

| Service | `FROM CATALOG` name | Connects with | What agents can do |
|---|---|---|---|
| BigQuery | `bigquery` | Your Google client | List datasets and tables, read schemas, and run SQL queries |
| Cloud Storage | `cloud_storage` | Your Google client | List buckets and read and write objects |
| Cloud SQL | `cloud_sql` | Your Google client | Manage Cloud SQL instances and databases, and run queries |
| AlloyDB | `alloydb` | Your Google client | Manage AlloyDB for PostgreSQL clusters and run queries |
| Spanner | `spanner` | Your Google client | Manage Spanner instances and databases, and run SQL |
| Firestore | `firestore` | Your Google client | Read and write Firestore documents and collections |
| Bigtable | `bigtable` | Your Google client | Manage Bigtable instances and tables |
| Knowledge Catalog | `knowledge_catalog` | Your Google client | Search data assets and their metadata across your projects (Dataplex) |
| Managed Service for Apache Spark | `dataproc` | Your Google client | Run and manage Spark batches and clusters (Dataproc) |
| Pub/Sub | `pubsub` | Your Google client | Manage topics and subscriptions, and publish messages |
| Cloud Run | `cloud_run` | Your Google client | Deploy and manage Cloud Run services and jobs |
| Google Kubernetes Engine | `gke` | Your Google client | Inspect and manage GKE clusters and workloads |
| Compute Engine | `compute_engine` | Your Google client | List and manage VM instances, disks and networks |
| Cloud Logging | `cloud_logging` | Your Google client | Search and read logs |
| Cloud Monitoring | `cloud_monitoring` | Your Google client | Read metrics, dashboards and alerting policies |
| Cloud Trace | `cloud_trace` | Your Google client | Find and read traces |
| Error Reporting | `error_reporting` | Your Google client | List and read grouped application errors |
| Resource Manager | `resource_manager` | Your Google client | List and inspect projects, folders and organizations |
| Identity and Access Management | `google_cloud_iam` | Your Google client | Inspect IAM policies, roles and service accounts |
| Google Maps (Grounding Lite) | `google_maps` | API token (`X-Goog-Api-Key`) | Look up places, weather and routes from Google Maps |

### Productivity

| Service | `FROM CATALOG` name | Connects with | What agents can do |
|---|---|---|---|
| Slack | `slack` | Your Slack app | Search messages, files and people; read channels and threads; send messages and write canvases |
| Box | `box` | Your Box integration credentials | Search and read files and folders, and ask Box AI about your content |
| Dropbox | `dropbox` | Your Dropbox app | Search, read, organize and share files and folders; send documents for signature with Dropbox Sign |
| Notion | `notion` | Sign-in | Search, read and update pages and databases in your Notion workspace |
| Linear | `linear` | Sign-in | Find, create and update issues, projects and cycles |
| Jira & Confluence | `atlassian` | Sign-in | Search and update Jira issues and Confluence pages |
| Asana | `asana` | Sign-in | Track tasks and projects in your Asana workspace |
| monday.com | `monday` | Sign-in | Work with boards, items and updates |
| Todoist | `todoist` | Sign-in | Add, find and complete tasks |
| ClickUp | `clickup` | Sign-in | Search, create and update tasks, docs and lists in your Workspace |
| Smartsheet | `smartsheet` | API token | Read and update sheets, rows and reports |
| Zapier | `zapier` | Sign-in or API token | Run actions in thousands of apps through your Zapier MCP server |

### Development

| Service | `FROM CATALOG` name | Connects with | What agents can do |
|---|---|---|---|
| GitHub | `github` | API token | Read code, issues and pull requests; open issues and PRs |
| Sentry | `sentry` | Sign-in | Investigate errors and performance issues, with stack traces and context |
| Vercel | `vercel` | Sign-in | Manage projects and deployments; read deployment logs |
| Netlify | `netlify` | Sign-in | Create, deploy and manage sites |
| Cloudflare | `cloudflare` | Sign-in or API token | Workers, DNS, storage and the rest of the Cloudflare API |
| GitLab | `gitlab` | Sign-in | Read and search projects, issues, merge requests and pipelines; open issues and merge requests |
| Buildkite | `buildkite` | Sign-in | Read pipelines, builds, jobs and logs; trigger and retry builds |
| Render | `render` | Sign-in or API token | Create and manage services, read logs and metrics, and query Render Postgres |
| Postman | `postman` | Sign-in or API token | Work with workspaces, collections, environments, mocks and monitors |
| PagerDuty | `pagerduty` | API token | Investigate and manage incidents, on-call schedules, services and escalations |
| Honeycomb | `honeycomb` | Sign-in | Query traces and events, run BubbleUp, and investigate production issues |
| Semgrep | `semgrep` | Sign-in | Scan code for security issues and read your Semgrep findings |

### Data

| Service | `FROM CATALOG` name | Connects with | What agents can do |
|---|---|---|---|
| Supabase | `supabase` | Sign-in | Manage projects, run SQL, read logs and generate types |
| Airtable | `airtable` | Sign-in | Read and update records in your bases |
| Neon | `neon` | Sign-in | Create Postgres projects and branches; run SQL |
| Prisma Postgres | `prisma` | Sign-in | Create and manage Prisma Postgres databases |

### Analytics

| Service | `FROM CATALOG` name | Connects with | What agents can do |
|---|---|---|---|
| Amplitude | `amplitude` | Sign-in | Query product analytics, charts, cohorts and experiments |
| Mixpanel | `mixpanel` | Sign-in | Query events, funnels, retention and cohorts |
| PostHog | `posthog` | Sign-in or API token | Query product analytics with HogQL; manage feature flags, experiments and dashboards |
| Hex | `hex` | Sign-in | Search and run Hex projects, and ask the Hex agent questions about your data |

### Design

| Service | `FROM CATALOG` name | Connects with | What agents can do |
|---|---|---|---|
| Canva | `canva` | Sign-in | Search, create, autofill and export Canva designs |
| Miro | `miro` | Sign-in | Read and add to Miro boards |
| Gamma | `gamma` | Sign-in | Make presentations, documents and web pages |
| Webflow | `webflow` | Sign-in | Manage sites, pages and CMS collections |
| Wix | `wix` | Sign-in | Manage Wix sites, pages, stores, bookings and CMS collections |

### Payments

| Service | `FROM CATALOG` name | Connects with | What agents can do |
|---|---|---|---|
| Stripe | `stripe` | Sign-in or API token | Look up customers, payments and subscriptions; create products and payment links |
| PayPal | `paypal` | Sign-in | Invoices, orders, disputes and transactions |
| Square | `square` | Sign-in | Payments, orders, catalog and customers |

### Sales & support

| Service | `FROM CATALOG` name | Connects with | What agents can do |
|---|---|---|---|
| HubSpot | `hubspot` | Your HubSpot MCP auth app | Search, create and update contacts, companies, deals, tickets and engagements |
| Intercom | `intercom` | Sign-in | Read customer conversations, tickets and user data |
| Attio | `attio` | Sign-in | Search and update people, companies and deals in your CRM |

### Marketing

| Service | `FROM CATALOG` name | Connects with | What agents can do |
|---|---|---|---|
| Klaviyo | `klaviyo` | Sign-in | Report on campaigns and flows, and work with profiles, lists and segments |

### Meetings

| Service | `FROM CATALOG` name | Connects with | What agents can do |
|---|---|---|---|
| Granola | `granola` | Sign-in | Search your meeting notes and transcripts |
| Fireflies.ai | `fireflies` | Sign-in | Find meetings, transcripts and summaries |
| Zoom | `zoom` | Sign-in | Meetings, recordings and summaries |
| Calendly | `calendly` | Sign-in | See event types and availability, look up bookings, and make scheduling links |

### Search & web

| Service | `FROM CATALOG` name | Connects with | What agents can do |
|---|---|---|---|
| Exa | `exa` | Sign-in or API token | Search the web and fetch pages, built for agents |
| Tavily | `tavily` | Sign-in or API token | Search, extract, map and crawl the web |
| Firecrawl | `firecrawl` | API token | Scrape, crawl, map and search the web as clean markdown |
| Apify | `apify` | Sign-in or API token | Run thousands of ready-made scrapers and automations (Actors) and read their results |

### Knowledge

| Service | `FROM CATALOG` name | Connects with | What agents can do |
|---|---|---|---|
| Context7 | `context7` | Nothing | Up-to-date documentation and code examples for libraries |
| Hugging Face | `huggingface` | Nothing | Search models, datasets, papers and Spaces |
| Microsoft Learn | `microsoft_learn` | Nothing | Search official Microsoft and Azure documentation |
| AWS Knowledge | `aws_knowledge` | Nothing | Search AWS documentation, guidance and API references |
| DeepWiki | `deepwiki` | Nothing | Ask questions about public GitHub repositories |
| Cloudflare Docs | `cloudflare_docs` | Nothing | Search Cloudflare's developer documentation |
| Google Developer Knowledge | `google_developer_knowledge` | API token (`X-Goog-Api-Key`) | Search Google's developer documentation: Android, Firebase, Google Cloud, Maps, Workspace and more |

## Connect by address

These services run official MCP servers, but each customer's address is different, so they aren't in the catalog. Connect them with **Add custom** in Studio, or `CREATE CONNECTION <name> URL '<address>'`.

| Service | Address | Connects with |
|---|---|---|
| Snowflake | `https://<account>.snowflakecomputing.com/api/v2/databases/<db>/schemas/<schema>/mcp-servers/<name>` (an MCP server object you create) | Sign-in with a Snowflake OAuth security integration, or a programmatic access token |
| Databricks | Your workspace's managed MCP servers (Unity Catalog functions, Genie spaces, Vector Search), under `https://<workspace>/api/2.0/mcp/…` | A personal access token, or sign-in |
| Salesforce | Your org's hosted MCP server address (Setup → MCP Servers) | Sign-in with a Salesforce connected app |
| Datadog | The MCP endpoint for your Datadog site (US1, US3, US5, EU, AP1, AP2, UK1) | Sign-in |
| GitLab Self-Managed | `https://<your-gitlab>/api/v4/mcp` | Sign-in |
| Hex (EU, single-tenant, HIPAA) | `https://<your-hex-host>/mcp` | Sign-in |
| PagerDuty EU | `https://mcp.eu.pagerduty.com/mcp` | API token (`Token token=…`) |
| Amplitude EU | `https://mcp.eu.amplitude.com/mcp` | Sign-in |
| Mixpanel EU / India | `https://mcp-eu.mixpanel.com/mcp`, `https://mcp-in.mixpanel.com/mcp` | Sign-in |
| Honeycomb EU | `https://mcp.eu1.honeycomb.io/mcp` | Sign-in |
| PostHog EU | `https://mcp-eu.posthog.com/mcp` | Sign-in or API token |
| Smartsheet EU / Australia | `https://mcp.smartsheet.eu`, `https://mcp.smartsheet.au` | API token |
| Postman EU | `https://mcp.eu.postman.com/mcp` | API token |
| Any MCP server you run | Its address, `http://localhost…` on the same machine | Whatever it uses |

## Not connectable yet

| Service | Why | What to do instead |
|---|---|---|
| **Figma** | Figma's remote MCP server only accepts clients on its allowlist, and has paused adding new ones. | Run Figma's desktop MCP server and add it as a server you run. |
| **Ramp** | Ramp allowlists each client's redirect address before it can sign in. | Ask Ramp to allowlist Studio's `/oauth/callback` address, then add `https://mcp.ramp.com/mcp` with **Add custom**. |
| **AWS MCP Server** (`aws-mcp.us-east-1.api.aws`) | It signs requests with AWS SigV4, not OAuth or a bearer token. | Use AWS Knowledge (in the catalog) for documentation; give agents AWS access through tools that run with your AWS credentials. |
| **Shopify** | Each store's MCP server is per store and per app. | Add the store's server with **Add custom** once you have it. |
