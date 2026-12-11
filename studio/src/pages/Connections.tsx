import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, BadgeCheck, CircleAlert, ExternalLink, KeyRound, Link2, Plus, RefreshCw, Search, Unplug } from 'lucide-react';
import { api } from '../api';
import { Badge, Btn, Empty, ErrorBox, Field, Modal, PageHead, Spinner, ago, useAction, useQuery } from '../ui';
import { MASCOT_NAME } from '../mascot';

/** Pingu's agent: it has every connection (the database adds it to any list of agents a connection is shared with). */
const PINGU = 'super_agent';

/**
 * Connections: outside services Pingu can work with (MCP servers). The catalog's hosted servers connect with a
 * sign-in (OAuth) or an API token; anything else is added by its MCP URL. Each connected service's tools become
 * tools every agent (or the ones it's shared with) can use.
 */
type Conn = { name: string; connector: string | null; title: string; url: string; auth: string; status: string; error?: string; tools: string[];
  agents: string[] | null; calls_30d: number; last_used?: string; updated_at: string };
type Cat = { id: string; site?: string; title: string; description: string; publisher: string; category: string; url: string; auth: string; token_help?: string; docs?: string; color: string; featured?: number;
  /** signs in with your own OAuth client (Google): whether it's set up where Studio runs, and how to set it up */
  app?: { id: string; label: string; ready: boolean; env: string; console: string; docs: string; redirect: string | null; setup?: string[] }; scopes?: string[]; apis?: string[] };
type Entry = Cat & { conn?: Conn; custom?: boolean };

const CATEGORIES = ['All', 'Google Workspace', 'Microsoft 365', 'Google Cloud', 'Productivity', 'Development', 'Data', 'Analytics', 'Design', 'Payments', 'Sales & support',
  'Marketing', 'Meetings', 'Search & web', 'Knowledge'];

/** The site whose icon a connection shows: the catalog's, or a custom server's own domain (mcp.example.com → example.com). */
export const iconSite = (e: { site?: string; url?: string }) => {
  if (e.site) return e.site;
  try {
    const h = new URL(e.url ?? '').hostname;
    if (/^(localhost|127\.|10\.|192\.168\.|\[)/.test(h) || !h.includes('.')) return undefined;
    return h.replace(/^(mcp|api|www)\./, '');
  } catch { return undefined; }
};
/** Icons come from a favicon service, by domain: only the service's domain is sent, nothing about you. */
const iconUrl = (site: string) => `https://www.google.com/s2/favicons?domain=${encodeURIComponent(site)}&sz=128`;
const failed = new Set<string>();

/** The service's own icon when the browser can load it; otherwise a monogram on its color. */
export function ConnectorTile({ title, color, site, size = 44 }: { title: string; color?: string; site?: string; size?: number }) {
  const [broken, setBroken] = useState(!site || failed.has(site));
  const [loaded, setLoaded] = useState(false);
  if (site && !broken) return <span className={`conn-tile icon ${loaded ? 'loaded' : ''}`} style={{ width: size, height: size }}>
    <img src={iconUrl(site)} alt="" width={size} height={size} referrerPolicy="no-referrer" loading="lazy"
      onLoad={(e) => { const i = e.currentTarget; if (i.naturalWidth <= 16) { failed.add(site); setBroken(true); } else setLoaded(true); }}
      onError={() => { failed.add(site); setBroken(true); }} /></span>;
  const words = title.replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  const mono = (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? '?')[0]).toUpperCase();
  const bg = color ?? '#6b7280';
  const light = (() => { const h = bg.replace('#', ''); const n = parseInt(h.length === 3 ? h.split('').map((x) => x + x).join('') : h, 16);
    return ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 > 160; })();
  return <span className="conn-tile" style={{ width: size, height: size, background: bg, color: light ? '#111' : '#fff', fontSize: size * 0.36 }}>{mono}</span>;
}

export function Connections() {
  const { data, loading, error, reload } = useQuery<any>('connections');
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('All');
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<Entry>();
  const [custom, setCustom] = useState(false);
  // the sign-in window says when it's done
  useEffect(() => { const f = (e: MessageEvent) => { if (e.origin === location.origin && e.data?.agentgres === 'connected') void reload(); };
    addEventListener('message', f); return () => removeEventListener('message', f); }, [reload]);

  const entries: Entry[] = useMemo(() => {
    if (!data) return [];
    const byConnector = new Map<string, Conn>((data.connections as Conn[]).filter((c) => c.connector).map((c) => [c.connector!, c]));
    const cat: Entry[] = (data.catalog as Cat[]).map((k) => ({ ...k, conn: byConnector.get(k.id) }));
    const customs: Entry[] = (data.connections as Conn[]).filter((c) => !c.connector).map((c) => ({ id: `custom:${c.name}`, title: c.title,
      description: 'Custom MCP server', publisher: 'you', category: 'Custom', url: c.url, auth: c.auth, color: '#4b5563', conn: c, custom: true }));
    return [...customs, ...cat];
  }, [data]);
  const match = (e: Entry) => (cat === 'All' || e.category === cat) && (!q || `${e.title} ${e.description} ${e.publisher}`.toLowerCase().includes(q.toLowerCase()));
  const connected = entries.filter((e) => e.conn);
  // most used: what's connected, by use, then the catalog's featured ones
  const most = [...entries].filter((e) => !(e.conn && !q && cat === 'All')).sort((a, b) => (b.conn?.calls_30d ?? -1) - (a.conn?.calls_30d ?? -1) || (a.conn ? 0 : 1) - (b.conn ? 0 : 1)
    || (a.featured ?? 99) - (b.featured ?? 99)).slice(0, 12);
  const shown = all || q || cat !== 'All' ? entries.filter(match) : most;
  const current = open && entries.find((e) => e.id === open.id);

  return <div className="page wide connections">
    <PageHead title="Connections" sub={`Services ${MASCOT_NAME} can work with: sign in once, and every agent can use their tools (or only the agents you choose).`}
      actions={<Btn icon={<Plus size={15} />} onClick={() => setCustom(true)}>Add custom</Btn>} />
    <ErrorBox error={error} />
    {data?.key === 'file' && connected.length > 0 && <div className="info-box small">Credentials are encrypted with the key in <span className="mono">{data.key_file}</span>.
      Executors on other machines need the same key: set <span className="mono">AGENTSQL_SECRET_KEY</span> on Studio and on them.</div>}
    <div className="conn-tools">
      <label className="conn-search"><Search size={15} /><input placeholder="Search connections" value={q} onChange={(e) => setQ(e.target.value)} /></label>
      <div className="conn-cats">{CATEGORIES.map((c) => <button key={c} className={`chip-btn ${cat === c ? 'on' : ''}`} onClick={() => setCat(c)}>{c}</button>)}</div>
    </div>
    {loading && !data ? <Spinner /> : <>
      {connected.length > 0 && !q && cat === 'All' && !all && <Section title="Connected">{connected.map((e) => <Row key={e.id} e={e} onOpen={setOpen} />)}</Section>}
      <Section title={all || q || cat !== 'All' ? (cat === 'All' ? 'All connections' : cat) : 'Most used'}
        action={!q && cat === 'All' && <button className="conn-showall" onClick={() => setAll(!all)}>{all ? <><ArrowLeft size={16} />Most used</> : <>Show all<ArrowRight size={16} /></>}</button>}>
        {shown.length ? shown.map((e) => <Row key={e.id} e={e} onOpen={setOpen} />) : <Empty title="Nothing matches">Try another word, or add it as a custom connection by its MCP URL.</Empty>}
      </Section>
    </>}
    {current && <ConnectDialog e={current} onClose={() => setOpen(undefined)} onChanged={reload} />}
    {custom && <CustomDialog onClose={() => setCustom(false)} onChanged={reload} />}
  </div>;
}

function Section({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return <section className="conn-section"><div className="conn-section-head"><h2>{title}</h2>{action}</div><div className="conn-grid">{children}</div></section>;
}

function Row({ e, onOpen }: { e: Entry; onOpen: (e: Entry) => void }) {
  const c = e.conn;
  return <button className="conn-row" onClick={() => onOpen(e)}>
    <ConnectorTile title={e.title} color={e.color} site={iconSite(e)} />
    <span className="conn-body">
      <span className="conn-title">{e.title}{!e.custom && <BadgeCheck size={16} className="conn-official" aria-label="Hosted by its maker" />}
        {c && <Status c={c} />}</span>
      <span className="conn-desc">{e.description}</span>
      <span className="conn-meta">{c ? `${c.tools.length} tool${c.tools.length === 1 ? '' : 's'}${c.calls_30d ? ` · used ${c.calls_30d} time${c.calls_30d === 1 ? '' : 's'} this month` : ''}`
        : `Connector · By ${e.publisher}`}</span>
    </span>
  </button>;
}

const Status = ({ c }: { c: Conn }) => c.status === 'connected' ? <Badge kind="good">Connected</Badge>
  : c.status === 'error' ? <Badge kind="bad">Needs attention</Badge> : <Badge kind="warn">Signing in…</Badge>;

const authLabel = (a: string) => ({ oauth: 'Sign in with your account', token: 'An API token', none: 'No sign-in needed', oauth_or_token: 'Sign in, or an API token' } as Record<string, string>)[a] ?? a;

/** Connect a catalog service, or manage a connected one. */
function ConnectDialog({ e, onClose, onChanged }: { e: Entry; onClose: () => void; onChanged: () => void }) {
  const c = e.conn;
  const detail = useQuery<any>(c?.status === 'connected' ? 'connection' : null, { name: c?.name });
  const agents = useQuery<any[]>('agents').data ?? [];
  const [useToken, setUseToken] = useState(e.auth === 'token');
  const [token, setToken] = useState('');
  const [waiting, setWaiting] = useState(false);
  const { busy, run } = useAction();
  const needsToken = e.auth === 'token' || (e.auth === 'oauth_or_token' && useToken) || (e.custom && c?.auth === 'token');

  const connect = async () => {
    // open the sign-in window now (in the click), so the browser doesn't block it; it's pointed at the service once Studio has the link
    const win = !needsToken && (e.auth === 'oauth' || e.auth === 'oauth_or_token' || c?.auth === 'oauth') ? window.open('about:blank', 'agentgres-signin', 'width=560,height=720') : null;
    const r = await run(() => api.a('connect', { connector: e.custom ? undefined : e.id, name: c?.name, url: e.custom ? e.url : undefined, title: e.custom ? e.title : undefined,
      auth: e.custom ? c?.auth : needsToken ? 'token' : undefined, token: needsToken ? token : undefined, origin: location.origin }));
    if (!r) { win?.close(); return; }
    if (r.authorize_url) {
      if (win) win.location.href = r.authorize_url; else window.open(r.authorize_url, '_blank');
      setWaiting(true);
    } else { win?.close(); setToken(''); }
    onChanged();
  };
  // while the person signs in, look for the result
  useEffect(() => { if (!waiting) return; const t = setInterval(onChanged, 2500); return () => clearInterval(t); }, [waiting, onChanged]);
  useEffect(() => { if (waiting && c?.status !== 'pending') setWaiting(false); }, [c?.status, waiting]);

  const shared = c?.agents ?? null;
  const setAgents = (list: string[] | null) => run(() => api.a('set_connection_agents', { name: c!.name, agents: list ?? [] }), 'Saved').then(onChanged);

  return <Modal wide title={<span className="row" style={{ gap: 12 }}><ConnectorTile title={e.title} color={e.color} site={iconSite(e)} size={36} />{e.title}{c && <Status c={c} />}</span>} onClose={onClose}
    foot={c?.status === 'connected'
      ? <><Btn kind="danger" icon={<Unplug size={15} />} disabled={busy} onClick={() => void run(() => api.a('disconnect', { name: c.name }), `${e.title} disconnected`).then((r) => { if (r) { onChanged(); onClose(); } })}>Disconnect</Btn>
          <span className="grow" /><Btn icon={<RefreshCw size={15} />} disabled={busy} onClick={() => void run(() => api.a('refresh_connection', { name: c.name }), 'Tools updated').then(() => { onChanged(); void detail.reload(); })}>Refresh tools</Btn>
          <Btn kind="primary" onClick={onClose}>Done</Btn></>
      : <><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" icon={<Link2 size={15} />} disabled={busy || (needsToken && !token.trim()) || (!!e.app && !e.app.ready)} onClick={() => void connect()}>
          {c?.status === 'error' ? 'Try again' : needsToken || e.auth === 'none' ? 'Connect' : 'Sign in and connect'}</Btn></>}>
    <div className="stack">
      <div className="muted">{e.description}</div>
      <div className="conn-facts">
        <span>{e.custom ? 'Added by you' : `By ${e.publisher}`}</span><span>{authLabel(c?.auth ?? e.auth)}</span>
        <span className="mono ellipsis" title={e.url}>{e.url}</span>
        {e.docs && <a href={e.docs} target="_blank" rel="noreferrer">Docs <ExternalLink size={12} /></a>}
      </div>
      {c?.status === 'error' && <div className="err"><CircleAlert size={14} style={{ verticalAlign: -2, marginRight: 6 }} />{c.error}</div>}
      {waiting && <div className="info-box">Finish signing in to {e.title} in the window that opened. This updates when you're done.</div>}

      {c?.status !== 'connected' && <>
        {e.auth === 'oauth_or_token' && <div className="seg-row"><button className={`chip-btn ${!useToken ? 'on' : ''}`} onClick={() => setUseToken(false)}>Sign in</button>
          <button className={`chip-btn ${useToken ? 'on' : ''}`} onClick={() => setUseToken(true)}>Use an API token</button></div>}
        {needsToken && <Field label={<><KeyRound size={13} style={{ verticalAlign: -2 }} /> API token</>} hint={e.token_help ?? 'It is stored encrypted; agents never see it.'}>
          <input className="input mono" type="password" autoComplete="off" value={token} onChange={(x) => setToken(x.target.value)} placeholder="Paste the token" /></Field>}
        {e.app && !e.app.ready && <AppSetup e={e} />}
        {e.app?.ready && e.scopes && <div className="muted small">It asks for: {e.scopes.map(scopeName).join(', ')}.</div>}
        {!needsToken && e.auth !== 'none' && (!e.app || e.app.ready) && <div className="muted small">You'll sign in at {e.publisher} and approve access. {MASCOT_NAME} only gets what you approve there; you can disconnect at any time.</div>}
      </>}

      {c?.status === 'connected' && <>
        <Field label="Who can use it" hint={`${MASCOT_NAME} always can. Every other agent too, or only the ones you pick. Calls still go through your policies.`}>
          <div className="seg-row"><button className={`chip-btn ${!shared ? 'on' : ''}`} onClick={() => void setAgents(null)}>All agents</button>
            {agents.filter((a) => a.name === PINGU).map((a) => <button key={a.name} className="chip-btn on" disabled title={`${MASCOT_NAME} has every connection`}>{MASCOT_NAME} (always)</button>)}
            {agents.filter((a) => a.name !== PINGU).map((a) => { const on = !!shared?.includes(a.name);
              return <button key={a.name} className={`chip-btn ${on ? 'on' : ''}`} onClick={() => void setAgents(on ? shared!.filter((x) => x !== a.name) : [...(shared ?? [PINGU]), a.name])}>{a.name}</button>; })}</div>
        </Field>
        <div>
          <div className="conn-subhead">{detail.data?.tool_list?.length ?? c.tools.length} tools{c.last_used ? ` · last used ${ago(c.last_used)}` : ''}</div>
          {!detail.data ? <Spinner /> : <div className="conn-toollist">{detail.data.tool_list.map((t: any) => <div key={t.name} className="conn-tool">
            <span className="mono">{t.tool}</span><Badge kind={t.side_effect === 'read' ? undefined : 'warn'}>{t.side_effect === 'read' ? 'reads' : 'changes things'}</Badge>
            {t.calls_30d > 0 && <span className="muted small">{t.calls_30d}×</span>}
            <div className="muted small conn-tool-desc">{t.description}</div></div>)}</div>}
        </div>
      </>}
    </div>
  </Modal>;
}

/** A scope as its console shows it: Google's without the address, Microsoft's without the API's id. */
const scopeName = (s: string) => s.replace('https://www.googleapis.com/auth/', '').replace(/^[0-9a-f-]{36}\//, '');

/** How to set up your own OAuth client for a service that only signs in with one (Google, Microsoft, Slack, HubSpot, Box, Dropbox). */
function AppSetup({ e }: { e: Entry }) {
  const a = e.app!;
  const redirect = a.redirect ?? `${location.origin}/oauth/callback`;
  if (a.id === 'microsoft') return <div className="info-box small stack" style={{ gap: 6 }}>
    <b>{e.title} needs an app registered in your Microsoft Entra tenant (once, for every Microsoft service).</b>
    <ol style={{ margin: 0, paddingLeft: 18 }}>
      <li><a href={a.console} target="_blank" rel="noreferrer">Register an app</a> for your organization only, with a <b>Web</b> redirect URI <span className="mono">{redirect}</span>.</li>
      <li>Under <b>Certificates &amp; secrets</b>, make a client secret.</li>
      <li>Under <b>API permissions</b>, add the delegated permissions {e.apis?.map((x, i) => <span key={x}>{i ? ', ' : ''}<span className="mono">{x}</span></span>)}, and grant admin consent.</li>
      <li>Set <span className="mono">{a.env}_CLIENT_ID</span>, <span className="mono">{a.env}_CLIENT_SECRET</span> and <span className="mono">{a.env}_TENANT_ID</span> (the directory ID) where Studio and your executors run, and restart them.</li>
    </ol>
    {e.id === 'microsoft_365' && <div className="muted">Work IQ needs Microsoft 365 Copilot licenses, and its tenant set up by an admin.</div>}
    <a href={e.docs ?? a.docs} target="_blank" rel="noreferrer">Microsoft's guide <ExternalLink size={12} /></a>
  </div>;
  // Slack, HubSpot, Box, Dropbox: the app's own steps, then the scopes it needs (if the catalog lists them)
  if (a.setup) return <div className="info-box small stack" style={{ gap: 6 }}>
    <b>{e.title} needs a {a.label} app of your own (once).</b>
    <ol style={{ margin: 0, paddingLeft: 18 }}>
      {a.setup.map((s, i) => <li key={i}>{s.replaceAll('{redirect}', redirect).replaceAll('{env}', a.env)}</li>)}
    </ol>
    {!!e.apis?.length && <div>Scopes: <span className="mono">{e.apis.join(', ')}</span></div>}
    <a href={a.console} target="_blank" rel="noreferrer">Open {a.label} <ExternalLink size={12} /></a>
    <a href={e.docs ?? a.docs} target="_blank" rel="noreferrer">{a.label}'s guide <ExternalLink size={12} /></a>
  </div>;
  const cloud = e.category === 'Google Cloud';
  return <div className="info-box small stack" style={{ gap: 6 }}>
    <b>{e.title} needs a {a.label} OAuth client of your own (once, for every {a.label} service).</b>
    <ol style={{ margin: 0, paddingLeft: 18 }}>
      {cloud
        ? <li>In your Google Cloud project, turn on the {e.apis?.map((x) => <span key={x} className="mono">{x}</span>)} API and its MCP server
          (<span className="mono">gcloud beta services mcp enable {e.apis?.[0]}</span>), and give the people who'll use it the MCP Tool User role.</li>
        : <li>In your Google Cloud project, turn on {e.apis?.map((x, i) => <span key={x}>{i ? ' and ' : ''}<span className="mono">{x}</span></span>)}.</li>}
      <li>Set up the OAuth consent screen (Internal if you can) and add these scopes: <span className="mono">{(e.scopes ?? []).map(scopeName).join(', ')}</span>.</li>
      <li><a href={a.console} target="_blank" rel="noreferrer">Create a client</a> of type <b>Web application</b>, tick <b>Use this client for an AI-powered agent</b>,
        and add the redirect URI <span className="mono">{redirect}</span>.</li>
      <li>Set <span className="mono">{a.env}_CLIENT_ID</span> and <span className="mono">{a.env}_CLIENT_SECRET</span> where Studio and your executors run, and restart them.</li>
    </ol>
    <a href={a.docs} target="_blank" rel="noreferrer">Google's guide <ExternalLink size={12} /></a>
  </div>;
}

/** Any MCP server, by its URL. */
function CustomDialog({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [f, setF] = useState({ title: '', url: '', auth: 'oauth', token: '', header: '' });
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  const { busy, run } = useAction();
  const go2 = async () => {
    const win = f.auth === 'oauth' ? window.open('about:blank', 'agentgres-signin', 'width=560,height=720') : null;
    const r = await run(() => api.a('connect', { title: f.title || undefined, url: f.url, auth: f.auth, token: f.auth === 'token' ? f.token : undefined,
      header: f.auth === 'token' ? f.header || undefined : undefined, origin: location.origin }));
    if (!r) { win?.close(); return; }
    if (r.authorize_url) { if (win) win.location.href = r.authorize_url; else window.open(r.authorize_url, '_blank'); } else win?.close();
    onChanged(); onClose();
  };
  return <Modal title="Add a custom connection" onClose={onClose}
    foot={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy || !/^https?:\/\//.test(f.url) || (f.auth === 'token' && !f.token)} onClick={() => void go2()}>Connect</Btn></>}>
    <div className="stack">
      <div className="muted small">Any remote MCP server (Streamable HTTP or SSE). Its tools become tools your agents can use.</div>
      <Field label="Name"><input className="input" value={f.title} onChange={set('title')} placeholder="e.g. Internal wiki" /></Field>
      <Field label="MCP server URL"><input className="input" value={f.url} onChange={set('url')} placeholder="https://mcp.example.com/mcp" /></Field>
      <Field label="Sign-in"><select className="select" value={f.auth} onChange={set('auth')}>
        <option value="oauth">Sign in (OAuth)</option><option value="token">API token</option><option value="none">None</option></select></Field>
      {f.auth === 'token' && <>
        <Field label="Token" hint="Stored encrypted; agents never see it."><input className="input mono" type="password" autoComplete="off" value={f.token} onChange={set('token')} /></Field>
        <Field label="Header" hint="Default: Authorization: Bearer <token>"><input className="input" value={f.header} onChange={set('header')} placeholder="Authorization" /></Field>
      </>}
    </div>
  </Modal>;
}
