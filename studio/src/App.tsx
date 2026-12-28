import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Activity, GitBranch, Brain, Building2, ChartColumn, ChevronDown, ChevronRight, ChevronsUpDown, CloudUpload, Database, FileCode2, FlaskConical, History, Inbox as InboxIcon,
  LayoutGrid, LayoutTemplate, Menu, Plug, MessageSquare, Monitor, Moon, PanelLeft, Plus, Puzzle, Rss, Search, Settings as SettingsIcon, Scale, Shield, Sun, Terminal } from 'lucide-react';
import { BACKGROUNDS, useTheme } from './theme';
import { MASCOT_NAME, Mascot } from './mascot';
import { api, auth } from './api';
import { AgentAvatar, Btn, ErrorBox, Seg, InfoContext, KindIcon, ToastProvider, go, short, useInfo, useQuery, useRoute } from './ui';
import { Home, Thread } from './pages/Chat';
import { Inbox } from './pages/Inbox';
import { Feed } from './pages/Feed';
import { AgentBuilder, AgentDetail, Agents } from './pages/Agents';
import { ToolBuilder, Tools } from './pages/Tools';
import { Skills } from './pages/Skills';
import { ImportZip, Templates } from './pages/Templates';
import { RunDetail, Runs } from './pages/Runs';
import { Memory } from './pages/Memory';
import { Graph } from './pages/Graph';
import { Evals } from './pages/Evals';
import { Policies } from './pages/Policies';
import { Rules } from './pages/Rules';
import { SqlConsole } from './pages/Sql';
import { Usage } from './pages/Usage';
import { Settings } from './pages/Settings';
import { AppDetail, Apps } from './pages/Apps';
import { McpAppDetail, McpAppFull } from './apps/AppViews';
import { NewApp } from './apps/NewApp';
import { Connections } from './pages/Connections';
import { SurfaceView } from './surface';
import { UpdateBanner } from './update';

// pages laid out as a conversation (the default route is the home page)
const KNOWN = new Set(['inbox', 'feed', 'apps', 'connections', 'agents', 'templates', 'tools', 'skills', 'runs', 'memory', 'graph', 'evals', 'policies', 'rules', 'sql', 'usage', 'settings']);

export function App() {
  const [info, setInfo] = useState<any>();
  const [error, setError] = useState<string>();
  const [needToken, setNeedToken] = useState(false);
  const load = () => api.info().then((i) => { setInfo(i); setNeedToken(false); setError(undefined); })
    .catch((e) => (e.status === 401 ? setNeedToken(true) : setError(e.message)));
  useEffect(() => { void load(); }, []);
  if (needToken) return <Login onDone={load} />;
  if (error) return <div className="login"><ErrorBox error={`Can't reach agentsql studio: ${error}`} /></div>;
  if (!info) return null;
  return <ToastProvider><InfoContext.Provider value={info}><Root /></InfoContext.Provider></ToastProvider>;
}

/** #/app/<name>: one app, full screen, without the studio around it (for phones and for sharing a screen). */
function Root() {
  const route = useRoute();
  if (route[0] === 'app' && route[1]) return <div className="app-full"><SurfaceView name={route[1]} fullScreen /></div>;
  if (route[0] === 'open' && route[1]) return <McpAppFull name={route[1]} />;
  return <Shell />;
}

function Login({ onDone }: { onDone: () => void }) {
  const [t, setT] = useState('');
  return <div className="login card">
    <div className="login-brand"><img src="/favicon.svg" alt="" width="44" height="44" /><h2>Igloo</h2></div>
    <p className="muted small">Paste the access token that <code>agentsql studio</code> printed when it started (or open the link it printed).</p>
    <input className="input mono" autoFocus value={t} onChange={(e) => setT(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && (auth.set(t.trim()), onDone())} placeholder="token" />
    <div className="mt"><Btn kind="primary" onClick={() => { auth.set(t.trim()); onDone(); }}>Open</Btn></div>
  </div>;
}

function Shell() {
  const route = useRoute();
  const [collapsed, setCollapsed] = useState(false);
  const [mobile, setMobile] = useState(false);
  const [palette, setPalette] = useState(false);
  const [zip, setZip] = useState(false);
  useEffect(() => {
    const f = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((p) => !p); } };
    addEventListener('keydown', f); return () => removeEventListener('keydown', f);
  }, []);
  useEffect(() => setMobile(false), [route.join('/')]);
  const [page, a, b, c] = route;
  let body: ReactNode;
  switch (page) {
    case 'home': body = <Home />; break;
    case 'chat': body = <Thread id={a} />; break;
    case 'inbox': body = <Inbox />; break;
    case 'feed': body = <Feed />; break;
    case 'apps': body = a === 'new' && !b ? <NewApp /> : a === 'app' && b ? <McpAppDetail name={b} version={c} /> : a ? <AppDetail name={a} version={b} /> : <Apps />; break;
    case 'agents': body = a === 'new' ? <AgentBuilder /> : a ? (b === 'edit' ? <AgentBuilder name={a} /> : <AgentDetail name={a} />) : <Agents />; break;
    case 'templates': body = <Templates />; break;
    case 'connections': body = <Connections />; break;
    case 'tools': body = a === 'new' ? <ToolBuilder kind={b} /> : a ? <ToolBuilder name={a} /> : <Tools />; break;
    case 'skills': body = <Skills name={a} />; break;
    case 'runs': body = a ? <RunDetail id={a} /> : <Runs />; break;
    case 'memory': body = <Memory scope={a} />; break;
    case 'graph': body = <Graph id={a} depth={b} />; break;
    case 'evals': body = <Evals view={a} name={b} />; break;
    case 'policies': body = <Policies name={a} />; break;
    case 'rules': body = <Rules scope={a} />; break;
    case 'sql': body = <SqlConsole />; break;
    case 'usage': body = <Usage />; break;
    case 'settings': body = <Settings />; break;
    default: body = <Home />;
  }
  return <div className={`app ${collapsed ? 'collapsed' : ''} ${mobile ? 'mobile-open' : ''}`}>
    <Sidebar page={page} onCollapse={() => setCollapsed(true)} onSearch={() => setPalette(true)} onZip={() => setZip(true)} />
    <main className={`main ${['home', 'chat'].includes(page) || !KNOWN.has(page) ? 'convo' : ''}`}>
      <div className="topbar">
        {(collapsed) && <button className="icon-btn" onClick={() => setCollapsed(false)} title="Show sidebar"><PanelLeft size={18} /></button>}
        <button className="icon-btn mobile-only" onClick={() => setMobile((m) => !m)} title="Menu"><Menu size={20} /></button>
        <Crumbs route={route} />
        <div className="right">
          <button className="icon-btn" onClick={() => setPalette(true)} title="Search (⌘K)"><Search size={17} /></button>
          <ThemeButton />
        </div>
      </div>
      <UpdateBanner />
      {body}
    </main>
    {palette && <Palette onClose={() => setPalette(false)} />}
    {zip && <ImportZip onClose={() => setZip(false)} />}
  </div>;
}

function Sidebar({ page, onCollapse, onSearch, onZip }: { page: string; onCollapse: () => void; onSearch: () => void; onZip: () => void }) {
  const info = useQuery<any>('overview', {}, { poll: 15000 }).data;
  const questions = useQuery<any[]>('questions', {}, { poll: 15000 }).data ?? [];
  const threads = useQuery<any[]>('threads', {}, { poll: 20000 }).data ?? [];
  const inbox = (info?.counts?.pending_approvals ?? 0) + questions.length;
  const [explore, setExplore] = useState(true);
  const [operate, setOperate] = useState(true);
  const [recent, setRecent] = useState(true);
  const tenant = useInfoTenant();
  const Item = ({ to, icon, label, count, warn }: { to: string; icon: ReactNode; label: string; count?: number; warn?: boolean }) =>
    <a className={`nav-item ${page === to.split('/')[0] ? 'active' : ''}`} href={`#/${to}`}>{icon}<span>{label}</span>{count ? <span className={`count ${warn ? 'warn' : ''}`}>{count}</span> : null}</a>;
  return <aside className="sidebar">
    <div className="side-head">
      <div className="brand"><img className="brand-mark" src="/favicon.svg" alt="" width="28" height="28" /><div className="brand-name">Igloo</div></div>
      <button className="icon-btn" onClick={onCollapse} title="Hide sidebar"><PanelLeft size={17} /></button>
    </div>
    <div className="ws" title="Workspace"><div className="avatar">{tenant.slice(0, 1).toUpperCase()}</div><span className="grow ellipsis">{tenant === 'default' ? 'Personal workspace' : tenant}</span><ChevronsUpDown size={14} className="muted" /></div>
    <div className="side-scroll">
      <button className="search-box" onClick={onSearch}><Search size={15} /><span className="grow" style={{ textAlign: 'left' }}>Search</span><span className="kbd">⌘K</span></button>
      <button className="new-btn" onClick={() => go('agents/new')}><Plus size={15} strokeWidth={2.5} />New agent</button>
      <Item to="home" icon={<Mascot state="idle" size={20} animate={false} />} label={MASCOT_NAME} />
      <Item to="inbox" icon={<InboxIcon size={17} />} label="Inbox" count={inbox} warn />
      <Item to="feed" icon={<Rss size={17} />} label="Feed" />
      <Item to="apps" icon={<LayoutGrid size={17} />} label="Apps" />
      <Item to="connections" icon={<Plug size={17} />} label="Connections" />
      <div className="nav-label toggle" onClick={() => setExplore(!explore)}>{explore ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Build</div>
      {explore && <>
        <Item to="agents" icon={<Building2 size={17} />} label="Agents" />
        <Item to="templates" icon={<LayoutTemplate size={17} />} label="Templates" />
        <Item to="tools" icon={<Puzzle size={17} />} label="Tools & integrations" />
        <Item to="skills" icon={<FileCode2 size={17} />} label="Skills" />
        <button className="nav-item" onClick={onZip}><CloudUpload size={17} /><span>Import an agent</span></button>
      </>}
      <div className="nav-label toggle" onClick={() => setOperate(!operate)}>{operate ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Operate</div>
      {operate && <>
        <Item to="runs" icon={<History size={17} />} label="Runs" count={info?.counts?.active_runs} />
        <Item to="memory" icon={<Brain size={17} />} label="Memory" />
        <Item to="graph" icon={<GitBranch size={17} />} label="Context graph" />
        <Item to="evals" icon={<FlaskConical size={17} />} label="Evals" />
        <Item to="policies" icon={<Shield size={17} />} label="Policies" />
        <Item to="rules" icon={<Scale size={17} />} label="Rules" />
        <Item to="sql" icon={<Terminal size={17} />} label="SQL console" />
      </>}
      {threads.length > 0 && <>
        <div className="nav-label toggle" onClick={() => setRecent(!recent)}>{recent ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Recent chats</div>
        {recent && threads.slice(0, 8).map((t) => <a key={t.thread_id} className="nav-item small" href={`#/chat/${t.thread_id}`}>
          <MessageSquare size={15} /><span className="ellipsis">{t.title || t.last_message || t.agent_name}</span></a>)}
      </>}
    </div>
    <div className="side-foot">
      <Item to="usage" icon={<ChartColumn size={17} />} label="Usage" />
      <a className={`nav-item ${page === 'settings' ? 'active' : ''}`} href="#/settings"><SettingsIcon size={17} /><span>Settings</span></a>
      <div className="user-row"><div className="avatar round">{(useInfoPrincipal().slice(0, 1) || 'U').toUpperCase()}</div><span className="grow ellipsis">{useInfoPrincipal()}</span></div>
    </div>
  </aside>;
}

function ThemeButton() {
  const { choice, theme, bg, set, setBg } = useTheme();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const f = (e: MouseEvent) => { if (!(e.target as HTMLElement).closest('.appearance')) setOpen(false); };
    const k = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    addEventListener('mousedown', f); addEventListener('keydown', k);
    return () => { removeEventListener('mousedown', f); removeEventListener('keydown', k); };
  }, [open]);
  return <div className="appearance">
    <button className="icon-btn" onClick={() => setOpen(!open)} title="Appearance">
      {choice === 'light' ? <Sun size={17} /> : choice === 'dark' ? <Moon size={17} /> : <Monitor size={17} />}</button>
    {open && <div className="app-menu">
      <div className="ai-label">Theme</div>
      <Seg value={choice} onChange={set} options={[
        { value: 'system', label: <><Monitor size={14} />System</> }, { value: 'light', label: <><Sun size={14} />Light</> }, { value: 'dark', label: <><Moon size={14} />Dark</> }]} />
      <div className="ai-label" style={{ marginTop: 16 }}>Background · {theme}</div>
      <div className="swatches">{BACKGROUNDS[theme].map((o) => <button key={o.id} className={`swatch ${o.id === bg ? 'on' : ''}`} onClick={() => setBg(o.id)} title={o.label}>
        <span className="chip-c" style={{ background: o.bg, ['--sw-side' as any]: o.side }} />{o.label}</button>)}</div>
    </div>}
  </div>;
}

const TITLES: Record<string, string> = Object.fromEntries([
  ['home', MASCOT_NAME], ['chat', 'Chat'], ['inbox', 'Inbox'], ['feed', 'Feed'], ['apps', 'Apps'], ['connections', 'Connections'], ['agents', 'Agents'], ['templates', 'Templates'], ['tools', 'Tools & integrations'],
  ['skills', 'Skills'], ['runs', 'Runs'], ['memory', 'Memory'], ['graph', 'Context graph'], ['evals', 'Evals'], ['policies', 'Policies'], ['rules', 'Rules'], ['sql', 'SQL console'], ['usage', 'Usage'], ['settings', 'Settings'],
]);
const GROUP: Record<string, string> = { agents: 'Build', templates: 'Build', tools: 'Build', skills: 'Build', runs: 'Operate', memory: 'Operate', graph: 'Operate', evals: 'Operate', policies: 'Operate', rules: 'Operate', sql: 'Operate' };

function Crumbs({ route }: { route: string[] }) {
  const [page, a, b] = route;
  const title = TITLES[page] ?? MASCOT_NAME;
  const parts: { label: string; to?: string }[] = [];
  if (GROUP[page]) parts.push({ label: GROUP[page] });
  if (page === 'chat') parts.push({ label: 'Chats' });
  else parts.push({ label: title, to: a ? page : undefined });
  if (a && page !== 'chat') parts.push({ label: a === 'new' ? `New ${b ?? ''}`.trim() : page === 'runs' ? short(a) : a, to: b && b !== 'edit' ? `${page}/${a}` : undefined });
  if (b === 'edit') parts.push({ label: 'Edit' });
  return <nav className="crumbs">{parts.map((p, i) => <span key={i} className="row" style={{ gap: 6 }}>
    {i > 0 && <ChevronRight size={13} />}
    {p.to && i < parts.length - 1 ? <a href={`#/${p.to}`}>{p.label}</a> : <span className={i === parts.length - 1 ? 'here ellipsis' : ''}>{p.label}</span>}
  </span>)}</nav>;
}

const useInfoTenant = () => String(useInfo()?.tenant ?? 'default');
const useInfoPrincipal = () => String(useInfo()?.principal ?? 'you');

const PAGES = [
  ['home', MASCOT_NAME], ['inbox', 'Inbox'], ['feed', 'Feed'], ['connections', 'Connections'], ['agents', 'Agents'], ['agents/new', 'New agent'], ['templates', 'Templates'],
  ['tools', 'Tools & integrations'], ['tools/new', 'New tool'], ['skills', 'Skills'], ['runs', 'Runs'], ['memory', 'Memory'], ['graph', 'Context graph'], ['evals', 'Evals'],
  ['policies', 'Policies'], ['policies/new', 'New policy'], ['rules', 'Rules'], ['sql', 'SQL console'], ['usage', 'Usage'], ['settings', 'Settings'],
];

function Palette({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const agents = useQuery<any[]>('agents').data ?? [];
  const tools = useQuery<any[]>('tools').data ?? [];
  const skills = useQuery<any[]>('skills').data ?? [];
  const policies = useQuery<any[]>('policies').data ?? [];
  const runs = useQuery<any[]>('runs', { q: q.length >= 2 ? q : undefined, limit: 8 }).data ?? [];
  const items = useMemo(() => {
    const m = (s: string) => s.toLowerCase().includes(q.toLowerCase());
    const out: { group: string; label: string; to: string; icon: ReactNode; meta?: string }[] = [];
    for (const [to, label] of PAGES) if (m(label)) out.push({ group: 'Go to', label, to, icon: <Activity size={15} /> });
    for (const a of agents) if (m(a.name) || m(a.instructions ?? '')) out.push({ group: 'Agents', label: a.name, to: `agents/${a.name}`, icon: <AgentAvatar name={a.name} size={18} />, meta: a.model });
    for (const t of tools) if (m(t.name) || m(t.description ?? '')) out.push({ group: 'Tools', label: t.name, to: `tools/${t.name}`, icon: <KindIcon kind={t.kind} size={15} />, meta: t.kind });
    for (const s of skills) if (m(s.name)) out.push({ group: 'Skills', label: s.name, to: `skills/${s.name}`, icon: <FileCode2 size={15} /> });
    for (const p of policies) if (m(p.name)) out.push({ group: 'Policies', label: p.name, to: `policies/${p.name}`, icon: <Shield size={15} /> });
    for (const r of runs) out.push({ group: 'Runs', label: `${r.agent_name} · ${short(r.run_id)}`, to: `runs/${r.run_id}`, icon: <Database size={15} />, meta: (r.input ?? '').slice(0, 60) });
    return out.slice(0, 60);
  }, [q, agents, tools, skills, policies, runs]);
  useEffect(() => setSel(0), [q]);
  const open = (i: number) => { const it = items[i]; if (it) { go(it.to); onClose(); } };
  return <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
    <div className="palette">
      <input autoFocus value={q} placeholder="Search agents, tools, skills, policies, runs, pages…" onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') onClose(); if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(items.length - 1, s + 1)); }
          if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); } if (e.key === 'Enter') open(sel); }} />
      <div className="list">
        {items.length === 0 && <div className="empty small">Nothing matches.</div>}
        {items.map((it, i) => <div key={`${it.group}${it.to}${i}`}>
          {(i === 0 || items[i - 1].group !== it.group) && <div className="group">{it.group}</div>}
          <div className={`item ${i === sel ? 'sel' : ''}`} onMouseEnter={() => setSel(i)} onClick={() => open(i)}>{it.icon}<span className="grow ellipsis">{it.label}</span>{it.meta && <span className="muted small ellipsis" style={{ maxWidth: 260 }}>{it.meta}</span>}</div>
        </div>)}
      </div>
    </div>
  </div>;
}
