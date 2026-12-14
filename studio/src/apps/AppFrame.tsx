// The host side of MCP Apps. AppBridge runs with no MCP client of its own: every request an app makes is handled here
// and goes to Agentgres, so a tool call is a governed run as the viewer, never a direct call to a service.
import { createContext, useContext, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { AppBridge, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge';
import { iglooTheme } from './host-styles';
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

/** One app in a frame. preview: the view shows a call that hasn't run (an approval), so nothing runs from it.
 *  bare: no title bar or margin (a vendor view placed inside a generated app); onHeight: its height as it changes. */
export type Picked = { path: string[]; text: string };
export function AppFrame({ name, version, input, result, fill, preview, bare, onHeight, picking, onPick }: { name: string; version?: number; input?: Record<string, unknown>;
  result?: unknown; fill?: boolean; preview?: string; bare?: boolean; onHeight?: (h: number) => void; picking?: boolean; onPick?: (p: Picked) => void }) {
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
    }, { hostContext: { theme, ...iglooTheme(), displayMode: 'inline', availableDisplayModes: ['inline', 'fullscreen'], platform: 'web',
      locale: navigator.language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, userAgent: 'Igloo',
      containerDimensions: { width: iframe.clientWidth, maxHeight: fill ? innerHeight : 2000 } } });
    bridge.oncalltool = async (p) => {
      if (preview) return text(preview, true) as any;
      try {
        // the kit keeps app state through two reserved names; everything else is a tool call through the gate
        if (p.name === 'igloo:state.get') return text(JSON.stringify((await api.a('app_state_get', { app: a.name, ...p.arguments })).value ?? null)) as any;
        if (p.name === 'igloo:state.set') { await api.a('app_state_set', { app: a.name, ...p.arguments }); return text('saved') as any; }
        if (p.name === 'igloo:ask') {
          const r = await api.a('app_ask', { app: a.name, version: a.version, question: p.arguments?.question, data: p.arguments?.data ?? {} });
          return (r.error ? text(r.error, true) : r.state !== 'done' ? text('Still writing: try again in a moment', true) : text(r.text ?? '')) as any;
        }
        return callResult(await api.a('app_call', { app: a.name, version: a.version, tool: p.name, args: p.arguments ?? {} })) as any;
      } catch (e: any) { return text(e.message, true) as any; }
    };
    bridge.onreadresource = async (p) => {
      if (p.uri !== a.uri) throw new Error(`${a.name} can read only its own interface`);
      return { contents: [{ uri: a.uri, mimeType: 'text/html;profile=mcp-app', text: a.html }] };
    };
    bridge.onmessage = async (p) => { const t = blocksText(p.content); if (t && host.sendMessage && !preview) host.sendMessage(t); return host.sendMessage && !preview ? {} : { isError: true }; };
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
    bridge.onsizechange = (p) => { if (typeof p.height === 'number') { const h = Math.min(Math.max(p.height, 80), 4000); setHeight(h); onHeight?.(h); } };
    bridge.oninitialized = () => {
      if (input) void bridge.sendToolInput({ arguments: input });
      if (result !== undefined) void bridge.sendToolResult(result as any);
    };
    bridgeRef.current = bridge;
    // the bridge listens before the page loads, so the app's first message isn't missed
    void bridge.connect(new PostMessageTransport(win, win)).then(() => { iframe.srcdoc = doc; });
    return () => { bridgeRef.current = null; void bridge.close(); };
  }, [doc]);

  useEffect(() => { bridgeRef.current?.setHostContext({ theme, ...iglooTheme(), displayMode: mode }); }, [theme, mode]);
  // point to edit (generated apps): the kit outlines parts while picking and names the one clicked
  useEffect(() => { frame.current?.contentWindow?.postMessage({ igloo: 'pick', on: !!picking }, '*'); }, [picking, doc]);
  useEffect(() => {
    if (!onPick) return;
    const on = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || e.data?.igloo !== 'picked' || !Array.isArray(e.data.path)) return;
      onPick({ path: e.data.path.filter((x: unknown) => typeof x === 'string').slice(-8), text: String(e.data.text ?? '').slice(0, 140) });
    };
    addEventListener('message', on);
    return () => removeEventListener('message', on);
  }, [onPick]);
  useEffect(() => {
    if (mode !== 'fullscreen') return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setMode('inline'); };
    addEventListener('keydown', esc);
    return () => removeEventListener('keydown', esc);
  }, [mode]);

  const slots = useSlots(frame, app.data);
  if (app.error) return <div className="viz viz-error"><div className="small">This app can't be shown: {app.error}</div></div>;
  const full = mode === 'fullscreen';
  return <div className={`app-frame ${full ? 'full' : ''} ${fill ? 'fill' : ''} ${bare ? 'bare' : ''} ${app.data?.meta?.prefersBorder === false ? 'borderless' : ''}`}>
    {!fill && !bare && app.data && <div className="app-frame-head">
      <span className="app-frame-title">{app.data.title}</span>
      {app.data.kind === 'vendor' && <span className="app-frame-src">{app.data.connection}</span>}
      <button className="icon-btn" title={full ? 'Back (Esc)' : 'Full screen'} onClick={() => setMode(full ? 'inline' : 'fullscreen')}>{full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>
    </div>}
    <div className="app-frame-stage">
      <iframe ref={frame} title={app.data?.title ?? name} sandbox={APP_SANDBOX} style={full || fill ? undefined : { height }} />
      {slots}
    </div>
  </div>;
}

// ---------------------------------------------------------------- vendor views inside a generated app
// A generated app places a vendor's view with <VendorView app tool args />. The kit reports where (a slot), and Igloo
// draws the view over that spot in its own sandboxed frame. It can't be nested inside the app: a frame inside the app
// would share the app's no-network policy, and widening that would hand the app's code the vendor's network.
type Slot = { id: string; app: string; tool?: string; args?: Record<string, unknown>; rect: { x: number; y: number; w: number; h: number } };

function useSlots(frame: RefObject<HTMLIFrameElement | null>, app: any) {
  const [slots, setSlots] = useState<Record<string, Slot>>({});
  const allowed: string[] = app?.kind === 'generated' ? app.manifest?.views ?? [] : [];
  useEffect(() => {
    if (!allowed.length) return;
    const on = (e: MessageEvent) => {
      const m = e.data;
      if (e.source !== frame.current?.contentWindow || !m || m.igloo !== 'slot' || typeof m.id !== 'string') return;
      setSlots((s) => {
        const n = { ...s };
        if (!m.rect || !allowed.includes(m.app)) delete n[m.id];
        else n[m.id] = { id: m.id, app: m.app, tool: typeof m.tool === 'string' ? m.tool : undefined, args: m.args && typeof m.args === 'object' ? m.args : {},
          rect: { x: +m.rect.x || 0, y: +m.rect.y || 0, w: +m.rect.w || 0, h: +m.rect.h || 0 } };
        return n;
      });
    };
    addEventListener('message', on);
    return () => removeEventListener('message', on);
  }, [app?.name, app?.version, allowed.join()]);
  const height = (id: string) => (h: number) => frame.current?.contentWindow?.postMessage({ igloo: 'slot-size', id, height: h }, '*');
  const list = Object.values(slots);
  if (!list.length) return null;
  return <div className="app-slots">{list.map((s) => <div key={s.id} className="app-slot" style={{ left: s.rect.x, top: s.rect.y, width: s.rect.w, height: s.rect.h }}>
    <SlotView slot={s} onHeight={height(s.id)} /></div>)}</div>;
}

/** A vendor view placed by a generated app: its tool is called as the viewer (a governed run), and the view shows the result. */
function SlotView({ slot, onHeight }: { slot: Slot; onHeight: (h: number) => void }) {
  const [result, setResult] = useState<unknown>();
  const [error, setError] = useState<string>();
  const key = JSON.stringify([slot.app, slot.tool, slot.args]);
  useEffect(() => {
    if (!slot.tool) return;
    setError(undefined);
    api.a('app_call', { app: slot.app, tool: slot.tool, args: slot.args ?? {} })
      .then((r: any) => { const c = callResult(r); setResult(c); if ((c as any).isError) setError(blocksText((c as any).content)); })
      .catch((e: Error) => setError(e.message));
  }, [key]);
  if (error) return <div className="app-slot-error small">{error}</div>;
  if (slot.tool && result === undefined) return <div className="app-slot-error small muted">Loading {slot.app}…</div>;
  return <AppFrame name={slot.app} bare input={slot.args} result={result} onHeight={onHeight} />;
}
