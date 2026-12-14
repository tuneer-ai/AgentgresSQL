// The host side of MCP Apps. AppBridge runs with no MCP client of its own: every request an app makes is handled here
// and goes to Agentgres, so a tool call is a governed run as the viewer, never a direct call to a service.
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { AppBridge, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge';
import { APP_SANDBOX, appDocument } from '@lib/app-sandbox';
import { KIT_PLACEHOLDER } from '@lib/app-kit-placeholder';
import { api } from '../api';
import { useQuery } from '../ui';
import { useMode } from '../visual/Chart';

/** What the conversation around an app does with what the app sends it. */
export const AppHostContext = createContext<{ sendMessage?: (text: string) => void; addContext?: (app: string, text: string) => void }>({});

type CallResult = { content: { type: 'text'; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
const text = (t: string, isError = false): CallResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });
const blocksText = (blocks: unknown): string => (Array.isArray(blocks) ? blocks : []).map((b: any) => (b?.type === 'text' ? b.text : '')).filter(Boolean).join('\n');

/** A direct run's answer as the CallToolResult the app expects. */
export function callResult(r: any): CallResult {
  if (r.state === 'waiting') return text('This needs an approval first: it is waiting in Inbox.', true);
  if (r.state !== 'done') return text('No executor ran this in time. Is Igloo running with --executor?', true);
  if (!r.ok) return text(r.message || r.error || 'The call failed', true);
  if (r.ui) return r.ui;
  const structured = r.result && typeof r.result === 'object' && !Array.isArray(r.result) ? r.result : undefined;
  return { ...text(typeof r.result === 'string' ? r.result : JSON.stringify(r.result ?? null)), ...(structured ? { structuredContent: structured } : {}) };
}

function download(name: string, blob: Blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const KIT = `${location.origin}/appkit`;

export function AppFrame({ name, version, input, result, fill }: { name: string; version?: number; input?: Record<string, unknown>; result?: unknown; fill?: boolean }) {
  const app = useQuery<any>('app', { name, version });
  const host = useContext(AppHostContext);
  const theme = useMode();
  const frame = useRef<HTMLIFrameElement>(null);
  const bridgeRef = useRef<AppBridge | null>(null);
  const [height, setHeight] = useState(360);
  const [mode, setMode] = useState<'inline' | 'fullscreen'>('inline');
  // a generated app loads Igloo's UI kit (and React) from Studio; a vendor's view only what it declared
  const doc = useMemo(() => (!app.data ? '' : app.data.kind === 'generated'
    ? appDocument(app.data.html.split(KIT_PLACEHOLDER).join(KIT), undefined, [location.origin])
    : appDocument(app.data.html, app.data.meta?.csp)), [app.data]);

  useEffect(() => {
    const iframe = frame.current; const a = app.data;
    if (!iframe?.contentWindow || !doc || !a) return;
    const win = iframe.contentWindow;
    const bridge = new AppBridge(null, { name: 'Igloo', version: '1.0.0' }, {
      openLinks: {}, downloadFile: {}, serverTools: {}, serverResources: {}, logging: {},
      message: { text: {} }, updateModelContext: { text: {}, structuredContent: {} },
    }, { hostContext: { theme, displayMode: 'inline', availableDisplayModes: ['inline', 'fullscreen'], platform: 'web',
      locale: navigator.language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, userAgent: 'Igloo',
      containerDimensions: { width: iframe.clientWidth, maxHeight: fill ? innerHeight : 2000 } } });
    bridge.oncalltool = async (p) => {
      try {
        // the kit keeps app state through two reserved names; everything else is a tool call through the gate
        if (p.name === 'igloo:state.get') return text(JSON.stringify((await api.a('app_state_get', { app: a.name, ...p.arguments })).value ?? null)) as any;
        if (p.name === 'igloo:state.set') { await api.a('app_state_set', { app: a.name, ...p.arguments }); return text('saved') as any; }
        return callResult(await api.a('app_call', { app: a.name, version: a.version, tool: p.name, args: p.arguments ?? {} })) as any;
      } catch (e: any) { return text(e.message, true) as any; }
    };
    bridge.onreadresource = async (p) => {
      if (p.uri !== a.uri) throw new Error(`${a.name} can read only its own interface`);
      return { contents: [{ uri: a.uri, mimeType: 'text/html;profile=mcp-app', text: a.html }] };
    };
    bridge.onmessage = async (p) => { const t = blocksText(p.content); if (t && host.sendMessage) host.sendMessage(t); return host.sendMessage ? {} : { isError: true }; };
    bridge.onupdatemodelcontext = async (p) => {
      const t = [blocksText(p.content), p.structuredContent ? JSON.stringify(p.structuredContent) : ''].filter(Boolean).join('\n');
      if (t) host.addContext?.(a.title || a.name, t);
      return {};
    };
    bridge.onopenlink = async (p) => {
      if (!/^https?:\/\//i.test(p.url) || !confirm(`${a.title || a.name} wants to open:\n\n${p.url}`)) return { isError: true };
      open(p.url, '_blank', 'noopener,noreferrer');
      return {};
    };
    bridge.ondownloadfile = async (p) => {
      for (const c of p.contents as any[]) {
        const res = c.resource;
        if (!res) continue;
        const file = String(res.uri ?? 'download').split('/').pop() || 'download';
        download(file, typeof res.blob === 'string' ? new Blob([Uint8Array.from(atob(res.blob), (ch) => ch.charCodeAt(0))], { type: res.mimeType })
          : new Blob([res.text ?? ''], { type: res.mimeType ?? 'text/plain' }));
      }
      return {};
    };
    bridge.onrequestdisplaymode = async (p) => {
      const m = p.mode === 'fullscreen' ? 'fullscreen' : 'inline';
      setMode(m);
      return { mode: m };
    };
    bridge.onsizechange = (p) => { if (typeof p.height === 'number') setHeight(Math.min(Math.max(p.height, 80), 4000)); };
    bridge.oninitialized = () => {
      if (input) void bridge.sendToolInput({ arguments: input });
      if (result !== undefined) void bridge.sendToolResult(result as any);
    };
    bridgeRef.current = bridge;
    // the bridge listens before the page loads, so the app's first message isn't missed
    void bridge.connect(new PostMessageTransport(win, win)).then(() => { iframe.srcdoc = doc; });
    return () => { bridgeRef.current = null; void bridge.close(); };
  }, [doc]);

  useEffect(() => { bridgeRef.current?.setHostContext({ theme, displayMode: mode }); }, [theme, mode]);
  useEffect(() => {
    if (mode !== 'fullscreen') return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setMode('inline'); };
    addEventListener('keydown', esc);
    return () => removeEventListener('keydown', esc);
  }, [mode]);

  if (app.error) return <div className="viz viz-error"><div className="small">This app can't be shown: {app.error}</div></div>;
  const full = mode === 'fullscreen';
  return <div className={`app-frame ${full ? 'full' : ''} ${fill ? 'fill' : ''} ${app.data?.meta?.prefersBorder === false ? 'borderless' : ''}`}>
    {!fill && app.data && <div className="app-frame-head">
      <span className="app-frame-title">{app.data.title}</span>
      {app.data.kind === 'vendor' && <span className="app-frame-src">{app.data.connection}</span>}
      <button className="icon-btn" title={full ? 'Back (Esc)' : 'Full screen'} onClick={() => setMode(full ? 'inline' : 'fullscreen')}>{full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>
    </div>}
    <iframe ref={frame} title={app.data?.title ?? name} sandbox={APP_SANDBOX} style={full || fill ? undefined : { height }} />
  </div>;
}
