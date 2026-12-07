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
  category: 'Google Workspace' | 'Microsoft 365' | 'Productivity' | 'Development' | 'Data' | 'Design' | 'Payments' | 'Sales & support' | 'Meetings' | 'Knowledge';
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
  oauth_app?: 'google' | 'microsoft';
  scopes?: string[];
  /** Google: the Cloud services to turn on for it. Microsoft: the API permissions to add to the app registration */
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

export const CONNECTORS: Connector[] = [
  ...GOOGLE,
  ...MICROSOFT,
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
];

export const connectorById = (id: string | null | undefined) => CONNECTORS.find((c) => c.id === id);
