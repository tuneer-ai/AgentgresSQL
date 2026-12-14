// Vendor views in the conversation, under the run whose tool call they show, and the app pages.
import { useState } from 'react';
import { Crosshair, MessageSquare, PanelRightClose, Send, X } from 'lucide-react';
import { api } from '../api';
import { Badge, Btn, Empty, ErrorBox, Spinner, ago, go, useAction, useQuery } from '../ui';
import { AppFrame, type Picked } from './AppFrame';
import { Thread } from '../pages/Chat';
import { MASCOT_NAME } from '../mascot';

/** The views a finished run's tool calls have (MCP Apps), each fed the call's arguments and its whole result. */
export function RunAppViews({ runId }: { runId: string }) {
  const views = useQuery<any[]>(runId ? 'run_app_views' : null, { id: runId }).data ?? [];
  return <>{views.map((v) => (v.tool_name === 'define_app'
    ? <div key={v.step_id}><AppFrame name={v.app} version={v.version} />
        <div className="small muted" style={{ margin: '-6px 0 8px' }}><a href={`#/apps/app/${v.app}`}>Open the app</a> to use it full size, with this conversation beside it.</div></div>
    : <AppFrame key={v.step_id} name={v.app} input={v.args ?? {}} result={v.ui ?? { content: [{ type: 'text', text: JSON.stringify(v.result) }] }} />))}</>;
}

export function AppsList() {
  const apps = useQuery<any[]>('apps');
  const made = (apps.data ?? []).filter((a) => a.kind !== 'vendor');
  // a service's own views belong to its tools: they show in the conversation when the tool is used, not as apps
  const views = (apps.data ?? []).filter((a) => a.kind === 'vendor');
  const byConn = [...new Set(views.map((v) => v.connection))].map((c) => ({ c, n: views.filter((v) => v.connection === c).length }));
  return <>
    <div className="mb"><Btn kind="primary" onClick={() => go('apps/new')}>New app</Btn></div>
    <ErrorBox error={apps.error} />
    {apps.loading && !apps.data ? <Spinner /> : !made.length
      ? <Empty title="No apps yet"><p className="muted small">Describe one with New app, over the services you've connected.</p></Empty>
      : <div className="grid g3">{made.map((a) => <div key={a.name} className="tile" onClick={() => go(`apps/app/${a.name}`)}>
        <div className="t-head"><span className="ellipsis">{a.title}</span><span className="muted small" style={{ marginLeft: 'auto', fontWeight: 400 }}>v{a.version}</span></div>
        <div className="t-desc">Made in Igloo · calls {a.tools} tool{a.tools === 1 ? '' : 's'}</div>
        <div className="t-foot"><span className="mono small">{a.name}</span>{a.pinned && <Badge>pinned</Badge>}</div>
      </div>)}</div>}
    {byConn.length > 0 && <p className="small muted mt">{byConn.map(({ c, n }) => `${c} ships ${n} view${n === 1 ? '' : 's'} of its own`).join('; ')}: {byConn.length === 1 && byConn[0].n === 1 ? 'it shows' : 'they show'} in the conversation when {MASCOT_NAME} uses those tools, and go when the connection does.</p>}
  </>;
}

export function McpAppDetail({ name, version }: { name: string; version?: string }) {
  const app = useQuery<any>('app', { name, version });
  const { busy, run } = useAction();
  const [manifest, setManifest] = useState(false);
  const reload = () => void app.reload();
  const a = app.data;
  const drafts = (a?.versions ?? []).filter((x: any) => x.status === 'draft');
  const [talk, setTalk] = useState(true);
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [change, setChange] = useState('');
  const thread = a?.thread_id as string | undefined;
  const sendChange = async () => {
    if (!thread || !picked || !change.trim()) return;
    const where = picked.path.length ? picked.path.join(' › ') : 'the part I picked';
    const ok = await run(() => api.a('send_message', { thread_id: thread, text: `In the app ${name}, change ${where}${picked.text ? ` (it shows “${picked.text}”)` : ''}: ${change.trim()}` }), 'Sent: the new version appears beside it');
    if (ok !== undefined) { setPicked(null); setChange(''); setTalk(true); }
  };
  return <div className={`app-split ${thread && talk ? 'with-talk' : ''}`}><div className="page wide app-split-main">
    <ErrorBox error={app.error} />
    <div className="mb" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
      <a className="muted small" href="#/apps">← Apps</a>
      <div className="grow" />
      {a && (a.status === 'current'
        ? (a.pinned
          ? <Btn sm disabled={busy} onClick={() => run(() => api.a('unpin_app', { name }), 'Unpinned').then(reload)}>Unpin</Btn>
          : <Btn sm kind="primary" disabled={busy} onClick={() => run(() => api.a('pin_app', { name }), 'Pinned: new versions wait for you').then(reload)}>Pin this version</Btn>)
        : <Btn sm kind="primary" disabled={busy} onClick={() => run(() => api.a('accept_app', { name, version: a.version }), `Version ${a.version} is now current`).then(() => go(`apps/app/${name}`))}>Use this version</Btn>)}
      {thread && a?.kind === 'generated' && <Btn sm kind={picking ? 'primary' : undefined} onClick={() => { setPicking(!picking); setPicked(null); }}
        title="Pick a part of the app, then say what should change"><Crosshair size={14} /> {picking ? 'Picking… click a part' : 'Point to edit'}</Btn>}
      {thread && <Btn sm onClick={() => setTalk(!talk)}>{talk ? <><PanelRightClose size={14} /> Hide conversation</> : <><MessageSquare size={14} /> Change it with {MASCOT_NAME}</>}</Btn>}
      <a className="btn sm" href={`#/open/${name}`}>Open full screen</a>
      <Btn sm onClick={() => setManifest(!manifest)}>{manifest ? 'Hide what it can do' : 'What it can do'}</Btn>
      {a?.kind === 'generated' && <Btn sm kind="danger" disabled={busy} onClick={() => {
        if (confirm(`Delete the app ${a.title}? Every version goes, with anything it saved. This can't be undone.`))
          void run(() => api.a('drop_app', { name }), 'App deleted').then((r) => { if (r !== undefined) go('apps'); });
      }}>Delete</Btn>}
    </div>
    {a?.kind === 'vendor' && <div className="small muted mb">This is the {a.connection} connection's own view: it shows when {MASCOT_NAME} uses that tool, and goes when the connection does.</div>}
    {drafts.length > 0 && a?.status === 'current' && <div className="card mb" style={{ padding: 12 }}>
      <span className="small">A newer version is waiting: {drafts.map((d: any) => <a key={d.version} href={`#/apps/app/${name}/${d.version}`} style={{ marginRight: 8 }}>v{d.version}</a>)}
        (this one is pinned, so it stays until you switch).</span></div>}
    {manifest && a && <div className="card mb" style={{ padding: 12 }}>
      <div className="small"><b>Tools it can call</b> (each call runs as the person using it, through policies and grants):</div>
      <div className="mono small mt">{(a.manifest?.tools ?? []).join(', ') || 'none'}</div>
      <div className="small mt"><b>Network</b>: {[...(a.meta?.csp?.connectDomains ?? []), ...(a.meta?.csp?.resourceDomains ?? [])].join(', ') || 'none'}
        {a.manifest?.storage ? ' · keeps its own state' : ''}</div>
    </div>}
    {picked && <div className="card mb pick-bar">
      <Crosshair size={15} className="muted" />
      <span className="mono small pick-path">{picked.path.join(' › ') || 'this part'}</span>
      <input className="input grow" autoFocus placeholder="What should change here?" value={change} onChange={(e) => setChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') void sendChange(); if (e.key === 'Escape') setPicked(null); }} />
      <Btn sm kind="primary" disabled={busy || !change.trim()} onClick={() => void sendChange()}><Send size={13} /> Change it</Btn>
      <button className="icon-btn" aria-label="Cancel" onClick={() => setPicked(null)}><X size={14} /></button>
    </div>}
    {a ? <AppFrame name={name} version={version ? Number(version) : undefined} picking={picking}
      onPick={(p) => { setPicked(p); setPicking(false); }} /> : <Spinner />}
    {a?.versions?.length > 1 && <div className="mt">
      <div className="small muted mb">Versions</div>
      <table className="t"><tbody>{a.versions.map((x: any) => <tr key={x.version} className="click" onClick={() => go(`apps/app/${name}/${x.version}`)}>
        <td>v{x.version}</td><td><Badge kind={x.status === 'draft' ? 'warn' : x.status === 'current' ? 'good' : undefined}>{x.status}</Badge></td>
        <td className="small muted">{ago(x.created_at)}</td></tr>)}</tbody></table>
    </div>}
    <AppActivity name={name} />
  </div>
  {thread && talk && <aside className="app-split-talk"><Thread id={thread} /></aside>}
  </div>;
}

/** What people did through the app: each call is a recorded run as the person, so it links to its trace. */
function AppActivity({ name }: { name: string }) {
  const rows = useQuery<any[]>('app_activity', { name }).data ?? [];
  if (!rows.length) return null;
  return <div className="mt">
    <div className="small muted mb">What people did with it</div>
    <table className="t"><tbody>{rows.slice(0, 20).map((r) => <tr key={r.run_id} className="click" onClick={() => go(`runs/${r.run_id}`)}>
      <td className="small">{r.who || 'you'}</td><td className="mono small">{r.tool}</td>
      <td><Badge kind={r.status === 'succeeded' ? 'good' : r.status === 'failed' ? 'bad' : r.status === 'waiting' ? 'warn' : undefined}>{r.status === 'waiting' ? 'waiting for approval' : r.status}</Badge></td>
      <td className="small muted">{ago(r.created_at)}</td></tr>)}</tbody></table>
  </div>;
}

/** #/open/<name>: one app, full screen, without Igloo around it. */
export function McpAppFull({ name }: { name: string }) {
  return <div className="app-full"><AppFrame name={name} fill /></div>;
}
