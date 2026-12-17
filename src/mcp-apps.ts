// MCP Apps (docs/design/20-generative-ui-and-mcp-apps.md): what Agentgres's MCP clients say they support, and how a
// connected server's interfaces become apps in the catalog. Servers only send interfaces to clients that negotiate
// the extension, and a UI-enabled tool still returns text for those that don't.
import type { AgentSQL } from './client.js';

export const UI_EXTENSION = 'io.modelcontextprotocol/ui';
export const APP_MIME = 'text/html;profile=mcp-app';
export const MCP_CLIENT_CAPABILITIES = { extensions: { [UI_EXTENSION]: { mimeTypes: [APP_MIME] } } };

export interface ToolUi { resourceUri: string; visibility?: ('model' | 'app')[] }

/** Accepts the spec's `_meta.ui` and the earlier flat key `ui/resourceUri`. */
export function toolUi(meta: unknown): ToolUi | undefined {
  const m = (meta && typeof meta === 'object' ? meta : {}) as Record<string, any>;
  const ui = m.ui && typeof m.ui === 'object' ? m.ui : {};
  const uri = typeof ui.resourceUri === 'string' ? ui.resourceUri : typeof m['ui/resourceUri'] === 'string' ? m['ui/resourceUri'] : undefined;
  if (!uri?.startsWith('ui://')) return undefined;
  const visibility = Array.isArray(ui.visibility) ? ui.visibility.filter((v: unknown): v is 'model' | 'app' => v === 'model' || v === 'app') : undefined;
  return { resourceUri: uri, ...(visibility?.length ? { visibility } : {}) };
}

const UI_RESULT_LIMIT = 256 * 1024;

/** What an interface needs from a tool result (content blocks, structuredContent, _meta); null when it is too large to keep. */
export function uiEnvelope(res: { content?: unknown; structuredContent?: unknown; _meta?: unknown; isError?: boolean }): Record<string, unknown> | null {
  const env = { content: res.content ?? [], ...(res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
    ...(res._meta !== undefined ? { _meta: res._meta } : {}), ...(res.isError ? { isError: true } : {}) };
  return JSON.stringify(env).length <= UI_RESULT_LIMIT ? env : null;
}

/**
 * Fetch the interfaces a connection's tools point to and save each as a vendor app. Its manifest lists the
 * connection's tools: a view may call any of its own server's tools, never another's. Returns how many changed.
 */
/** What an MCP server answers to resources/read: the resource's contents, text or base64 bytes. */
interface ReadResource {
  contents?: { text?: string; blob?: string; mimeType?: string; title?: string; name?: string; _meta?: { ui?: unknown } }[];
  _meta?: { ui?: unknown };
}

export async function syncAppViews(client: AgentSQL, connection: string, mcp: { readResource(p: { uri: string }): Promise<ReadResource> },
                                   tools: { name: string; ui?: ToolUi }[]): Promise<number> {
  const uris = [...new Set(tools.map((t) => t.ui?.resourceUri).filter((u): u is string => !!u))];
  let changed = 0;
  for (const uri of uris) {
    const res = await mcp.readResource({ uri });
    const item = (res.contents ?? []).find((c) => typeof c.text === 'string' || typeof c.blob === 'string');
    if (!item) throw new Error(`${connection}: ${uri} has no content`);
    if (item.mimeType && !String(item.mimeType).startsWith('text/html')) throw new Error(`${connection}: ${uri} is ${item.mimeType}, not an HTML interface`);
    const html = typeof item.text === 'string' ? item.text : Buffer.from(item.blob ?? '', 'base64').toString('utf8');
    const meta = item._meta?.ui ?? res._meta?.ui ?? {};
    const name = (await client.sql('SELECT agentsql.vendor_app_name($1, $2) AS n', [connection, uri])).rows[0].n;
    const saved = (await client.sql('SELECT agentsql.save_app($1) AS r', [JSON.stringify({
      name, kind: 'vendor', title: item.title ?? item.name ?? uri.replace(/^ui:\/\//, ''), description: `${connection}'s interface (${uri})`,
      connection, uri, html, meta, manifest: { tools: tools.map((t) => t.name) },
    })])).rows[0].r;
    if (saved.status !== 'unchanged') changed++;
  }
  return changed;
}
