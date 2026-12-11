/**
 * The Connections page's catalog: hosted MCP servers their makers run. Connecting one signs in with OAuth
 * (the server registers Agentgres as a client itself), or takes an API token, or needs nothing (open servers).
 * Vendors move these addresses from time to time (Atlassian /v1/sse → /v2/mcp): when one stops working, update
 * its url here. Anything not listed can be added on the page as a custom connector (any MCP URL).
 *
 * Some services take sign-in only from an OAuth client you register yourself (`oauth_app`, src/oauth-apps.ts):
 * Google's Workspace MCP servers are, with the scopes each asks for, and Microsoft's.
 *
 * Tiles show the service's own site icon, loaded by the browser from a favicon service when it's online, and a
 * monogram on the service's color when it isn't (or the icon can't be loaded).
 */
export type ConnectorAuth = 'oauth' | 'token' | 'none' | 'oauth_or_token';

export interface Connector {
  id: string;
  title: string;
  description: string;
  publisher: string;
  category: 'Google Workspace' | 'Microsoft 365' | 'Google Cloud' | 'Productivity' | 'Development' | 'Data' | 'Analytics' | 'Design'
    | 'Payments' | 'Sales & support' | 'Marketing' | 'Meetings' | 'Search & web' | 'Knowledge';
  url: string;
  auth: ConnectorAuth;
  /** for a token: the header it goes in (default Authorization: Bearer …), and where to make one */
  header?: string;
  token_help?: string;
  docs?: string;
  /** the service's website: its icon is shown on the tile when the browser can load it */
  site: string;
  color: string;
  /** shown in "Most used" before anything has been used */
  featured?: number;
  /** sign-in with your own OAuth client for this app (src/oauth-apps.ts), asking for these scopes */
  oauth_app?: 'google' | 'microsoft' | 'slack' | 'hubspot' | 'box' | 'dropbox';
  scopes?: string[];
  /** Google: the Cloud services to turn on for it. Microsoft: the API permissions to add to the app registration.
   * Slack and Box: the scopes to give the app */
  apis?: string[];
}

// Google Workspace's MCP servers (developers.google.com/workspace/guides/configure-mcp-servers). Agentgres doesn't
// answer the servers' form elicitations (their confirmation prompts), so it uses the /mcp/v1self addresses meant for
// such hosts; People has no such address. Scopes as Google lists them for each server.
const G = 'https://www.googleapis.com/auth/';
const PRODUCT_API: Record<string, string> = { gmail: 'gmail.googleapis.com', drive: 'drive.googleapis.com', docs: 'docs.googleapis.com',
  sheets: 'sheets.googleapis.com', slides: 'slides.googleapis.com', calendar: 'calendar-json.googleapis.com', chat: 'chat.googleapis.com' };
const DRIVE_FILES = [`${G}drive.readonly`, `${G}drive.file`];
const google = (id: string, site: string, title: string, description: string, server: string, scopes: string[], color: string, featured?: number): Connector => ({
  id, site, title, description, publisher: 'Google', category: 'Google Workspace',
  url: server === 'people' ? 'https://people.googleapis.com/mcp/v1' : `https://${server}mcp.googleapis.com/mcp/v1self`,
  auth: 'oauth', oauth_app: 'google', scopes,
  apis: server === 'people' ? ['people.googleapis.com'] : [`${server}mcp.googleapis.com`, ...(PRODUCT_API[server] ? [PRODUCT_API[server]] : [])], docs: 'https://developers.google.com/workspace/guides/configure-mcp-servers', color, featured,
});
const GOOGLE: Connector[] = [
  google('gmail', 'mail.google.com', 'Gmail', 'Search and read email, draft messages, and label or archive them', 'gmail',
    [`${G}gmail.readonly`, `${G}gmail.compose`, `${G}gmail.modify`], '#ea4335', 11),
  google('google_drive', 'drive.google.com', 'Google Drive', 'Search and read files in Drive, and create files', 'drive', DRIVE_FILES, '#1fa463', 12),
  google('google_calendar', 'calendar.google.com', 'Google Calendar', 'See calendars and free time, and read, create and update events', 'calendar',
    [`${G}calendar.calendarlist.readonly`, `${G}calendar.events.freebusy`, `${G}calendar.events.readonly`, `${G}calendar.events`], '#4285f4', 13),
  google('google_docs', 'docs.google.com', 'Google Docs', 'Read, create and edit documents', 'docs',
    [...DRIVE_FILES, `${G}documents.readonly`, `${G}documents`], '#4285f4'),
  google('google_sheets', 'sheets.google.com', 'Google Sheets', 'Read, create and edit spreadsheets', 'sheets',
    [...DRIVE_FILES, `${G}spreadsheets.readonly`, `${G}spreadsheets`], '#0f9d58'),
  google('google_slides', 'slides.google.com', 'Google Slides', 'Read, create and edit presentations', 'slides',
    [...DRIVE_FILES, `${G}presentations.readonly`, `${G}presentations`], '#f4b400'),
  google('google_chat', 'chat.google.com', 'Google Chat', 'Read spaces and messages, and send messages (sending needs a Chat app in your project)', 'chat',
    [`${G}chat.spaces.readonly`, `${G}chat.memberships.readonly`, `${G}chat.messages.readonly`, `${G}chat.messages.create`,
      `${G}chat.users.readstate`, `${G}chat.users.spacesettings`], '#00ac47'),
  google('google_tasks', 'tasks.google.com', 'Google Tasks', 'Read and manage task lists and tasks', 'tasks', [`${G}tasks.readonly`, `${G}tasks`], '#2684fc'),
  google('google_contacts', 'contacts.google.com', 'Google Contacts', 'Look people up in your organization\'s directory and your contacts', 'people',
    [`${G}directory.readonly`, `${G}userinfo.profile`, `${G}contacts.readonly`], '#1a73e8'),
];

// Microsoft's hosted MCP servers, signed in with an app registered in your Entra tenant (src/oauth-apps.ts).
// Microsoft 365 is Work IQ: one server for mail, calendar, Teams, SharePoint, OneDrive and Word, and Microsoft 365
// Copilot (Microsoft's per-workload servers are the legacy path). Its scope is the one its protected-resource
// metadata publishes. Entra & Intune is the MCP Server for IT Admins; its scopes are read from the server when
// connecting. It asks for each write through a confirmation Agentgres doesn't answer, so writes are refused: reads only.
const MICROSOFT: Connector[] = [
  { id: 'microsoft_365', site: 'microsoft365.com', title: 'Microsoft 365', publisher: 'Microsoft', category: 'Microsoft 365',
    description: 'Outlook mail and calendar, Teams, SharePoint, OneDrive and Word, and Microsoft 365 Copilot (Work IQ: needs Microsoft 365 Copilot licenses)',
    url: 'https://workiq.svc.cloud.microsoft/mcp', auth: 'oauth', oauth_app: 'microsoft',
    scopes: ['fdcc1f02-fc51-4226-8753-f668596af7f7/WorkIQAgent.Ask'], apis: ['Work IQ: WorkIQAgent.Ask'],
    docs: 'https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/work-iq/mcp/overview', color: '#d83b01', featured: 13 },
  { id: 'microsoft_entra', site: 'entra.microsoft.com', title: 'Microsoft Entra & Intune', publisher: 'Microsoft', category: 'Microsoft 365',
    description: 'Look up users, groups, sign-ins, policies and devices in Microsoft Entra ID and Intune (read only)',
    url: 'https://mcp.svc.cloud.microsoft/admin', auth: 'oauth', oauth_app: 'microsoft',
    apis: ['MCP.Server.Access', 'User.Read', 'and the read permissions the questions need (User.Read.All, Group.Read.All, AuditLog.Read.All, Policy.Read.All, DeviceManagementManagedDevices.Read.All…)'],
    docs: 'https://learn.microsoft.com/en-us/graph/mcp-server/overview', color: '#0078d4' },
];

// Google Cloud's remote MCP servers (docs.cloud.google.com/mcp/supported-products): signed in with the same Google
// OAuth client as Workspace, as the person, within their IAM roles (and roles/mcp.toolUser). Each server is turned on
// per project (gcloud beta services mcp enable <service>). They take the cloud-platform scope, BigQuery its own.
const CLOUD = `${G}cloud-platform`;
const gcloud = (id: string, title: string, description: string, service: string, color: string, o: { path?: string; scopes?: string[]; docs?: string } = {}): Connector => ({
  id, site: 'cloud.google.com', title, description, publisher: 'Google Cloud', category: 'Google Cloud',
  url: `https://${service}${o.path ?? '/mcp'}`, auth: 'oauth', oauth_app: 'google', scopes: o.scopes ?? [CLOUD], apis: [service],
  docs: o.docs ?? 'https://docs.cloud.google.com/mcp/supported-products', color,
});
const GOOGLE_CLOUD: Connector[] = [
  gcloud('bigquery', 'BigQuery', 'List datasets and tables, read schemas, and run SQL queries', 'bigquery.googleapis.com', '#4285f4',
    { scopes: [`${G}bigquery`], docs: 'https://docs.cloud.google.com/bigquery/docs/use-bigquery-mcp' }),
  gcloud('cloud_storage', 'Cloud Storage', 'List buckets and read and write objects', 'storage.googleapis.com', '#4285f4', { path: '/storage/mcp' }),
  gcloud('cloud_sql', 'Cloud SQL', 'Manage Cloud SQL instances and databases, and run queries', 'sqladmin.googleapis.com', '#4285f4'),
  gcloud('alloydb', 'AlloyDB', 'Manage AlloyDB for PostgreSQL clusters and run queries', 'alloydb.googleapis.com', '#4285f4'),
  gcloud('spanner', 'Spanner', 'Manage Spanner instances and databases, and run SQL', 'spanner.googleapis.com', '#4285f4'),
  gcloud('firestore', 'Firestore', 'Read and write Firestore documents and collections', 'firestore.googleapis.com', '#ffa000'),
  gcloud('bigtable', 'Bigtable', 'Manage Bigtable instances and tables', 'bigtableadmin.googleapis.com', '#4285f4'),
  gcloud('knowledge_catalog', 'Knowledge Catalog', 'Search data assets and their metadata across your projects (Dataplex)', 'dataplex.googleapis.com', '#4285f4'),
  gcloud('dataproc', 'Managed Service for Apache Spark', 'Run and manage Spark batches and clusters (Dataproc)', 'dataproc.googleapis.com', '#4285f4'),
  gcloud('pubsub', 'Pub/Sub', 'Manage topics and subscriptions, and publish messages', 'pubsub.googleapis.com', '#4285f4'),
  gcloud('cloud_run', 'Cloud Run', 'Deploy and manage Cloud Run services and jobs', 'run.googleapis.com', '#4285f4'),
  gcloud('gke', 'Google Kubernetes Engine', 'Inspect and manage GKE clusters and workloads', 'container.googleapis.com', '#4285f4'),
  gcloud('compute_engine', 'Compute Engine', 'List and manage VM instances, disks and networks', 'compute.googleapis.com', '#4285f4'),
  gcloud('cloud_logging', 'Cloud Logging', 'Search and read logs', 'logging.googleapis.com', '#4285f4'),
  gcloud('cloud_monitoring', 'Cloud Monitoring', 'Read metrics, dashboards and alerting policies', 'monitoring.googleapis.com', '#4285f4'),
  gcloud('cloud_trace', 'Cloud Trace', 'Find and read traces', 'cloudtrace.googleapis.com', '#4285f4'),
  gcloud('error_reporting', 'Error Reporting', 'List and read grouped application errors', 'clouderrorreporting.googleapis.com', '#4285f4'),
  gcloud('resource_manager', 'Resource Manager', 'List and inspect projects, folders and organizations', 'cloudresourcemanager.googleapis.com', '#4285f4'),
  gcloud('google_cloud_iam', 'Identity and Access Management', 'Inspect IAM policies, roles and service accounts', 'iam.googleapis.com', '#4285f4'),
  // Maps Grounding Lite takes an API key (X-Goog-Api-Key) for the Maps Grounding Lite API: places, weather and routes
  { id: 'google_maps', site: 'maps.google.com', title: 'Google Maps (Grounding Lite)', description: 'Look up places, weather and routes from Google Maps',
    publisher: 'Google', category: 'Google Cloud', url: 'https://mapstools.googleapis.com/mcp', auth: 'token', header: 'X-Goog-Api-Key',
    token_help: 'A Google Cloud API key with the Maps Grounding Lite API enabled on the project and the key', docs: 'https://developers.google.com/maps/ai/grounding-lite', color: '#34a853' },
];

// Signed in with an app you make in the service's own console (src/oauth-apps.ts): their sign-in servers don't let
// clients register themselves. Slack and Box list the scopes the app needs; HubSpot and Dropbox decide them.
const SLACK_SCOPES = ['search:read.public', 'search:read.private', 'search:read.mpim', 'search:read.im', 'search:read.files', 'search:read.users',
  'channels:history', 'groups:history', 'mpim:history', 'im:history', 'channels:read', 'groups:read', 'mpim:read', 'im:read',
  'chat:write', 'files:read', 'users:read', 'users:read.email', 'reactions:read', 'canvases:read', 'canvases:write'];
const OWN_APP: Connector[] = [
  { id: 'slack', site: 'slack.com', title: 'Slack', description: 'Search messages, files and people; read channels and threads; send messages and write canvases',
    publisher: 'Slack', category: 'Productivity', url: 'https://mcp.slack.com/mcp', auth: 'oauth', oauth_app: 'slack', scopes: SLACK_SCOPES, apis: SLACK_SCOPES,
    docs: 'https://docs.slack.dev/ai/slack-mcp-server/', color: '#4a154b', featured: 14 },
  { id: 'hubspot', site: 'hubspot.com', title: 'HubSpot', description: 'Search, create and update contacts, companies, deals, tickets and engagements',
    publisher: 'HubSpot', category: 'Sales & support', url: 'https://mcp.hubspot.com', auth: 'oauth', oauth_app: 'hubspot', scopes: [],
    docs: 'https://developers.hubspot.com/docs/build-with-ai/remote-mcp-server', color: '#ff7a59', featured: 15 },
  { id: 'box', site: 'box.com', title: 'Box', description: 'Search and read files and folders, and ask Box AI about your content',
    publisher: 'Box', category: 'Productivity', url: 'https://mcp.box.com', auth: 'oauth', oauth_app: 'box', scopes: ['root_readwrite', 'ai.readwrite'],
    apis: ['root_readwrite', 'ai.readwrite'], docs: 'https://developer.box.com/guides/box-mcp/', color: '#0061d5' },
  { id: 'dropbox', site: 'dropbox.com', title: 'Dropbox', description: 'Search, read, organize and share files and folders; send documents for signature with Dropbox Sign',
    publisher: 'Dropbox', category: 'Productivity', url: 'https://mcp.dropbox.com/mcp', auth: 'oauth', oauth_app: 'dropbox', scopes: [],
    docs: 'https://help.dropbox.com/integrations/connect-dropbox-mcp-server', color: '#0061fe' },
];

export const CONNECTORS: Connector[] = [
  ...GOOGLE,
  ...MICROSOFT,
  ...GOOGLE_CLOUD,
  ...OWN_APP,
  { id: 'notion', site: 'notion.so', title: 'Notion', description: 'Search, read and update pages and databases in your Notion workspace', publisher: 'Notion', category: 'Productivity',
    url: 'https://mcp.notion.com/mcp', auth: 'oauth', docs: 'https://developers.notion.com/docs/mcp', color: '#191919', featured: 1 },
  { id: 'github', site: 'github.com', title: 'GitHub', description: 'Read code, issues and pull requests; open issues and PRs', publisher: 'GitHub', category: 'Development',
    url: 'https://api.githubcopilot.com/mcp/', auth: 'token', token_help: 'A fine-grained personal access token: github.com/settings/personal-access-tokens',
    docs: 'https://github.com/github/github-mcp-server', color: '#24292f', featured: 2 },
  { id: 'linear', site: 'linear.app', title: 'Linear', description: 'Find, create and update issues, projects and cycles', publisher: 'Linear', category: 'Productivity',
    url: 'https://mcp.linear.app/mcp', auth: 'oauth', docs: 'https://linear.app/docs/mcp', color: '#5e6ad2', featured: 3 },
  { id: 'atlassian', site: 'atlassian.com', title: 'Jira & Confluence', description: 'Search and update Jira issues and Confluence pages', publisher: 'Atlassian', category: 'Productivity',
    url: 'https://mcp.atlassian.com/v2/mcp', auth: 'oauth', docs: 'https://support.atlassian.com/rovo/docs/getting-started-with-the-atlassian-remote-mcp-server/', color: '#0c66e4', featured: 4 },
  { id: 'stripe', site: 'stripe.com', title: 'Stripe', description: 'Look up customers, payments and subscriptions; create products and payment links', publisher: 'Stripe', category: 'Payments',
    url: 'https://mcp.stripe.com', auth: 'oauth_or_token', token_help: 'A restricted API key from the Stripe dashboard (Developers → API keys)', docs: 'https://docs.stripe.com/mcp', color: '#635bff', featured: 5 },
  { id: 'supabase', site: 'supabase.com', title: 'Supabase', description: 'Manage projects, run SQL, read logs and generate types', publisher: 'Supabase', category: 'Data',
    url: 'https://mcp.supabase.com/mcp', auth: 'oauth', docs: 'https://supabase.com/docs/guides/getting-started/mcp', color: '#3ecf8e', featured: 6 },
  { id: 'sentry', site: 'sentry.io', title: 'Sentry', description: 'Investigate errors and performance issues, with stack traces and context', publisher: 'Sentry', category: 'Development',
    url: 'https://mcp.sentry.dev/mcp', auth: 'oauth', docs: 'https://docs.sentry.io/product/sentry-mcp/', color: '#362d59', featured: 7 },
  { id: 'canva', site: 'canva.com', title: 'Canva', description: 'Search, create, autofill and export Canva designs', publisher: 'Canva', category: 'Design',
    url: 'https://mcp.canva.com/mcp', auth: 'oauth', color: '#7d2ae8', featured: 8 },
  { id: 'asana', site: 'asana.com', title: 'Asana', description: 'Track tasks and projects in your Asana workspace', publisher: 'Asana', category: 'Productivity',
    url: 'https://mcp.asana.com/sse', auth: 'oauth', color: '#f06a6a', featured: 9 },
  { id: 'airtable', site: 'airtable.com', title: 'Airtable', description: 'Read and update records in your bases', publisher: 'Airtable', category: 'Data',
    url: 'https://mcp.airtable.com/mcp', auth: 'oauth', color: '#18bfff', featured: 10 },
  { id: 'intercom', site: 'intercom.com', title: 'Intercom', description: 'Read customer conversations, tickets and user data', publisher: 'Intercom', category: 'Sales & support',
    url: 'https://mcp.intercom.com/mcp', auth: 'oauth', color: '#1f8ded' },
  { id: 'attio', site: 'attio.com', title: 'Attio', description: 'Search and update people, companies and deals in your CRM', publisher: 'Attio', category: 'Sales & support',
    url: 'https://mcp.attio.com/mcp', auth: 'oauth', color: '#1a1a1a' },
  { id: 'monday', site: 'monday.com', title: 'monday.com', description: 'Work with boards, items and updates', publisher: 'monday.com', category: 'Productivity',
    url: 'https://mcp.monday.com/sse', auth: 'oauth', color: '#ff3d57' },
  { id: 'todoist', site: 'todoist.com', title: 'Todoist', description: 'Add, find and complete tasks', publisher: 'Doist', category: 'Productivity',
    url: 'https://ai.todoist.net/mcp', auth: 'oauth', color: '#e44332' },
  { id: 'miro', site: 'miro.com', title: 'Miro', description: 'Read and add to Miro boards', publisher: 'Miro', category: 'Design',
    url: 'https://mcp.miro.com/', auth: 'oauth', color: '#ffd02f' },
  { id: 'gamma', site: 'gamma.app', title: 'Gamma', description: 'Make presentations, documents and web pages', publisher: 'Gamma', category: 'Design',
    url: 'https://mcp.gamma.app/mcp', auth: 'oauth', color: '#6c47ff' },
  { id: 'webflow', site: 'webflow.com', title: 'Webflow', description: 'Manage sites, pages and CMS collections', publisher: 'Webflow', category: 'Design',
    url: 'https://mcp.webflow.com/sse', auth: 'oauth', color: '#146ef5' },
  { id: 'vercel', site: 'vercel.com', title: 'Vercel', description: 'Manage projects and deployments; read deployment logs', publisher: 'Vercel', category: 'Development',
    url: 'https://mcp.vercel.com/', auth: 'oauth', color: '#000000' },
  { id: 'netlify', site: 'netlify.com', title: 'Netlify', description: 'Create, deploy and manage sites', publisher: 'Netlify', category: 'Development',
    url: 'https://netlify-mcp.netlify.app/mcp', auth: 'oauth', color: '#00ad9f' },
  { id: 'cloudflare', site: 'cloudflare.com', title: 'Cloudflare', description: 'Workers, DNS, storage and the rest of the Cloudflare API', publisher: 'Cloudflare', category: 'Development',
    url: 'https://mcp.cloudflare.com/mcp', auth: 'oauth_or_token', token_help: 'A Cloudflare API token with the scopes the work needs', color: '#f38020' },
  { id: 'neon', site: 'neon.tech', title: 'Neon', description: 'Create Postgres projects and branches; run SQL', publisher: 'Neon', category: 'Data',
    url: 'https://mcp.neon.tech/mcp', auth: 'oauth', color: '#00e599' },
  { id: 'prisma', site: 'prisma.io', title: 'Prisma Postgres', description: 'Create and manage Prisma Postgres databases', publisher: 'Prisma', category: 'Data',
    url: 'https://mcp.prisma.io/mcp', auth: 'oauth', color: '#2d3748' },
  { id: 'paypal', site: 'paypal.com', title: 'PayPal', description: 'Invoices, orders, disputes and transactions', publisher: 'PayPal', category: 'Payments',
    url: 'https://mcp.paypal.com/sse', auth: 'oauth', color: '#003087' },
  { id: 'square', site: 'squareup.com', title: 'Square', description: 'Payments, orders, catalog and customers', publisher: 'Square', category: 'Payments',
    url: 'https://mcp.squareup.com/sse', auth: 'oauth', color: '#3e4348' },
  { id: 'granola', site: 'granola.ai', title: 'Granola', description: 'Search your meeting notes and transcripts', publisher: 'Granola', category: 'Meetings',
    url: 'https://mcp.granola.ai/mcp', auth: 'oauth', color: '#2f6b4f' },
  { id: 'fireflies', site: 'fireflies.ai', title: 'Fireflies.ai', description: 'Find meetings, transcripts and summaries', publisher: 'Fireflies.ai', category: 'Meetings',
    url: 'https://api.fireflies.ai/mcp', auth: 'oauth', color: '#7b2cbf' },
  { id: 'zoom', site: 'zoom.us', title: 'Zoom', description: 'Meetings, recordings and summaries', publisher: 'Zoom', category: 'Meetings',
    url: 'https://mcp.zoom.us/mcp/zoom/streamable', auth: 'oauth', color: '#0b5cff' },
  { id: 'context7', site: 'context7.com', title: 'Context7', description: 'Up-to-date documentation and code examples for libraries', publisher: 'Upstash', category: 'Knowledge',
    url: 'https://mcp.context7.com/mcp', auth: 'none', color: '#00c58e' },
  { id: 'huggingface', site: 'huggingface.co', title: 'Hugging Face', description: 'Search models, datasets, papers and Spaces', publisher: 'Hugging Face', category: 'Knowledge',
    url: 'https://hf.co/mcp', auth: 'none', color: '#ff9d00' },
  { id: 'microsoft_learn', site: 'learn.microsoft.com', title: 'Microsoft Learn', description: 'Search official Microsoft and Azure documentation', publisher: 'Microsoft', category: 'Knowledge',
    url: 'https://learn.microsoft.com/api/mcp', auth: 'none', color: '#0078d4' },
  { id: 'aws_knowledge', site: 'aws.amazon.com', title: 'AWS Knowledge', description: 'Search AWS documentation, guidance and API references', publisher: 'Amazon Web Services', category: 'Knowledge',
    url: 'https://knowledge-mcp.global.api.aws', auth: 'none', color: '#ff9900' },
  { id: 'deepwiki', site: 'deepwiki.com', title: 'DeepWiki', description: 'Ask questions about public GitHub repositories', publisher: 'Cognition', category: 'Knowledge',
    url: 'https://mcp.deepwiki.com/mcp', auth: 'none', color: '#1e3a8a' },
  { id: 'cloudflare_docs', site: 'developers.cloudflare.com', title: 'Cloudflare Docs', description: 'Search Cloudflare\'s developer documentation', publisher: 'Cloudflare', category: 'Knowledge',
    url: 'https://docs.mcp.cloudflare.com/mcp', auth: 'none', color: '#f38020' },
  { id: 'google_developer_knowledge', site: 'developers.google.com', title: 'Google Developer Knowledge', description: 'Search Google\'s developer documentation: Android, Firebase, Google Cloud, Maps, Workspace and more',
    publisher: 'Google', category: 'Knowledge', url: 'https://developerknowledge.googleapis.com/mcp', auth: 'token', header: 'X-Goog-Api-Key',
    token_help: 'A Google Cloud API key restricted to the Developer Knowledge API', docs: 'https://developers.google.com/knowledge/mcp', color: '#4285f4' },

  // Development
  { id: 'gitlab', site: 'gitlab.com', title: 'GitLab', description: 'Read and search projects, issues, merge requests and pipelines; open issues and merge requests', publisher: 'GitLab', category: 'Development',
    url: 'https://gitlab.com/api/v4/mcp', auth: 'oauth', docs: 'https://docs.gitlab.com/user/gitlab_duo/model_context_protocol/mcp_server/', color: '#fc6d26' },
  { id: 'buildkite', site: 'buildkite.com', title: 'Buildkite', description: 'Read pipelines, builds, jobs and logs; trigger and retry builds', publisher: 'Buildkite', category: 'Development',
    url: 'https://mcp.buildkite.com/mcp', auth: 'oauth', docs: 'https://buildkite.com/docs/apis/mcp-server', color: '#14cc80' },
  { id: 'render', site: 'render.com', title: 'Render', description: 'Create and manage services, read logs and metrics, and query Render Postgres', publisher: 'Render', category: 'Development',
    url: 'https://mcp.render.com/mcp', auth: 'oauth_or_token', token_help: 'A Render API key (Account Settings → API Keys)', docs: 'https://render.com/docs/mcp-server', color: '#000000' },
  { id: 'postman', site: 'postman.com', title: 'Postman', description: 'Work with workspaces, collections, environments, mocks and monitors', publisher: 'Postman', category: 'Development',
    url: 'https://mcp.postman.com/mcp', auth: 'oauth_or_token', token_help: 'A Postman API key (Settings → API keys)', docs: 'https://learning.postman.com/docs/developer/postman-api/postman-mcp-server/', color: '#ff6c37' },
  { id: 'pagerduty', site: 'pagerduty.com', title: 'PagerDuty', description: 'Investigate and manage incidents, on-call schedules, services and escalations', publisher: 'PagerDuty', category: 'Development',
    url: 'https://mcp.pagerduty.com/mcp', auth: 'token', token_help: 'A PagerDuty user API token, entered as: Token token=YOUR_TOKEN (EU accounts: add a custom connection to https://mcp.eu.pagerduty.com/mcp)',
    docs: 'https://support.pagerduty.com/main/docs/pagerduty-mcp-server', color: '#06ac38' },
  { id: 'honeycomb', site: 'honeycomb.io', title: 'Honeycomb', description: 'Query traces and events, run BubbleUp, and investigate production issues', publisher: 'Honeycomb', category: 'Development',
    url: 'https://mcp.honeycomb.io/mcp', auth: 'oauth', docs: 'https://docs.honeycomb.io/integrations/mcp/configuration-guide', color: '#f5a623' },
  { id: 'semgrep', site: 'semgrep.dev', title: 'Semgrep', description: 'Scan code for security issues and read your Semgrep findings', publisher: 'Semgrep', category: 'Development',
    url: 'https://semgrep.dev/api/mcp', auth: 'oauth', docs: 'https://semgrep.dev/solutions/mcp', color: '#1c7c54' },

  // Analytics
  { id: 'amplitude', site: 'amplitude.com', title: 'Amplitude', description: 'Query product analytics, charts, cohorts and experiments', publisher: 'Amplitude', category: 'Analytics',
    url: 'https://mcp.amplitude.com/mcp', auth: 'oauth', docs: 'https://amplitude.com/docs/amplitude-ai/amplitude-mcp', color: '#1e61f0' },
  { id: 'mixpanel', site: 'mixpanel.com', title: 'Mixpanel', description: 'Query events, funnels, retention and cohorts', publisher: 'Mixpanel', category: 'Analytics',
    url: 'https://mcp.mixpanel.com/mcp', auth: 'oauth', docs: 'https://docs.mixpanel.com/docs/mcp', color: '#7856ff' },
  { id: 'posthog', site: 'posthog.com', title: 'PostHog', description: 'Query product analytics with HogQL; manage feature flags, experiments and dashboards', publisher: 'PostHog', category: 'Analytics',
    url: 'https://mcp.posthog.com/mcp', auth: 'oauth_or_token', token_help: 'A PostHog personal API key made with the MCP Server preset', docs: 'https://posthog.com/docs/model-context-protocol', color: '#f54e00' },
  { id: 'hex', site: 'hex.tech', title: 'Hex', description: 'Search and run Hex projects, and ask the Hex agent questions about your data', publisher: 'Hex', category: 'Analytics',
    url: 'https://app.hex.tech/mcp', auth: 'oauth', docs: 'https://learn.hex.tech/docs/administration/mcp-server', color: '#473982' },

  // Productivity
  { id: 'clickup', site: 'clickup.com', title: 'ClickUp', description: 'Search, create and update tasks, docs and lists in your Workspace', publisher: 'ClickUp', category: 'Productivity',
    url: 'https://mcp.clickup.com/mcp', auth: 'oauth', docs: 'https://developer.clickup.com/docs/connect-an-ai-assistant-to-clickups-mcp-server', color: '#7b68ee' },
  { id: 'smartsheet', site: 'smartsheet.com', title: 'Smartsheet', description: 'Read and update sheets, rows and reports', publisher: 'Smartsheet', category: 'Productivity',
    url: 'https://mcp.smartsheet.com', auth: 'token', token_help: 'A Smartsheet API access token (Account → Apps & Integrations → API Access)',
    docs: 'https://developers.smartsheet.com/ai-mcp/smartsheet/install-the-smartsheet-mcp-server', color: '#0073ec' },
  { id: 'calendly', site: 'calendly.com', title: 'Calendly', description: 'See event types and availability, look up bookings, and make scheduling links', publisher: 'Calendly', category: 'Meetings',
    url: 'https://mcp.calendly.com', auth: 'oauth', docs: 'https://developer.calendly.com/calendly-mcp-server', color: '#006bff' },
  { id: 'zapier', site: 'zapier.com', title: 'Zapier', description: 'Run actions in thousands of apps through your Zapier MCP server', publisher: 'Zapier', category: 'Productivity',
    url: 'https://mcp.zapier.com/api/v1/connect', auth: 'oauth_or_token', token_help: 'A connection token from your server at mcp.zapier.com (Settings)', docs: 'https://docs.zapier.com/mcp/home', color: '#ff4f00' },

  // Design, marketing and sites
  { id: 'wix', site: 'wix.com', title: 'Wix', description: 'Manage Wix sites, pages, stores, bookings and CMS collections', publisher: 'Wix', category: 'Design',
    url: 'https://mcp.wix.com/mcp', auth: 'oauth', docs: 'https://dev.wix.com/docs/sdk/articles/use-the-wix-mcp/about-the-wix-mcp', color: '#116dff' },
  { id: 'klaviyo', site: 'klaviyo.com', title: 'Klaviyo', description: 'Report on campaigns and flows, and work with profiles, lists and segments', publisher: 'Klaviyo', category: 'Marketing',
    url: 'https://mcp.klaviyo.com/mcp', auth: 'oauth', docs: 'https://developers.klaviyo.com/en/docs/klaviyo_mcp_server', color: '#232426' },

  // Search & web
  { id: 'exa', site: 'exa.ai', title: 'Exa', description: 'Search the web and fetch pages, built for agents', publisher: 'Exa', category: 'Search & web',
    url: 'https://mcp.exa.ai/mcp', auth: 'oauth_or_token', token_help: 'An Exa API key (dashboard.exa.ai/api-keys)', docs: 'https://exa.ai/docs/reference/exa-mcp', color: '#1f40ed' },
  { id: 'tavily', site: 'tavily.com', title: 'Tavily', description: 'Search, extract, map and crawl the web', publisher: 'Tavily', category: 'Search & web',
    url: 'https://mcp.tavily.com/mcp/', auth: 'oauth_or_token', token_help: 'A Tavily API key (app.tavily.com)', docs: 'https://docs.tavily.com/documentation/mcp', color: '#3d5afe' },
  { id: 'firecrawl', site: 'firecrawl.dev', title: 'Firecrawl', description: 'Scrape, crawl, map and search the web as clean markdown', publisher: 'Firecrawl', category: 'Search & web',
    url: 'https://mcp.firecrawl.dev/v2/mcp', auth: 'token', token_help: 'A Firecrawl API key (fc-…) from firecrawl.dev/app/api-keys', docs: 'https://docs.firecrawl.dev/mcp-server', color: '#ff6b00' },
  { id: 'apify', site: 'apify.com', title: 'Apify', description: 'Run thousands of ready-made scrapers and automations (Actors) and read their results', publisher: 'Apify', category: 'Search & web',
    url: 'https://mcp.apify.com', auth: 'oauth_or_token', token_help: 'An Apify API token (Console → Settings → API & Integrations)', docs: 'https://docs.apify.com/platform/integrations/mcp', color: '#97d700' },
];

export const connectorById = (id: string | null | undefined) => CONNECTORS.find((c) => c.id === id);
