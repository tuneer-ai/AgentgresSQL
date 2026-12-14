// Vendor views in the conversation, under the run whose tool call they show, and the app pages.
import { useState } from 'react';
import { MessageSquare, PanelRightClose } from 'lucide-react';
import { api } from '../api';
import { Badge, Btn, Empty, ErrorBox, Spinner, ago, go, useAction, useQuery } from '../ui';
import { AppFrame } from './AppFrame';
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
  return <>
    <div className="mb"><Btn kind="primary" onClick={() => go('apps/new')}>New app</Btn></div>
    <ErrorBox error={apps.error} />
    {apps.loading && !apps.data ? <Spinner /> : !apps.data?.length
      ? <Empty title="No apps yet"><p className="muted small">Describe one with New app, over the services you've connected. Services that ship an interface with their MCP server (Asana, Hex, Slack, Box…) add theirs here too.</p></Empty>
      : <div className="grid g3">{apps.data.map((a) => <div key={a.name} className="tile" onClick={() => go(`apps/app/${a.name}`)}>
        <div className="t-head"><span className="ellipsis">{a.title}</span><span className="muted small" style={{ marginLeft: 'auto', fontWeight: 400 }}>v{a.version}</span></div>
        <div className="t-desc">{a.kind === 'vendor' ? `From ${a.connection}` : 'Made in Igloo'} · calls {a.tools} tool{a.tools === 1 ? '' : 's'}</div>
        <div className="t-foot"><span className="mono small">{a.name}</span>{a.pinned && <Badge>pinned</Badge>}<Badge kind={a.kind === 'vendor' ? 'info' : undefined}>{a.kind}</Badge></div>
      </div>)}</div>}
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
  const thread = a?.thread_id as string | undefined;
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
      {thread && <Btn sm onClick={() => setTalk(!talk)}>{talk ? <><PanelRightClose size={14} /> Hide conversation</> : <><MessageSquare size={14} /> Change it with {MASCOT_NAME}</>}</Btn>}
      <a className="btn sm" href={`#/open/${name}`}>Open full screen</a>
      <Btn sm onClick={() => setManifest(!manifest)}>{manifest ? 'Hide what it can do' : 'What it can do'}</Btn>
    </div>
    {drafts.length > 0 && a?.status === 'current' && <div className="card mb" style={{ padding: 12 }}>
      <span className="small">A newer version is waiting: {drafts.map((d: any) => <a key={d.version} href={`#/apps/app/${name}/${d.version}`} style={{ marginRight: 8 }}>v{d.version}</a>)}
        (this one is pinned, so it stays until you switch).</span></div>}
    {manifest && a && <div className="card mb" style={{ padding: 12 }}>
      <div className="small"><b>Tools it can call</b> (each call runs as the person using it, through policies and grants):</div>
      <div className="mono small mt">{(a.manifest?.tools ?? []).join(', ') || 'none'}</div>
      <div className="small mt"><b>Network</b>: {[...(a.meta?.csp?.connectDomains ?? []), ...(a.meta?.csp?.resourceDomains ?? [])].join(', ') || 'none'}
        {a.manifest?.storage ? ' · keeps its own state' : ''}</div>
    </div>}
    {a ? <AppFrame name={name} version={version ? Number(version) : undefined} /> : <Spinner />}
    {a?.versions?.length > 1 && <div className="mt">
      <div className="small muted mb">Versions</div>
      <table className="t"><tbody>{a.versions.map((x: any) => <tr key={x.version} className="click" onClick={() => go(`apps/app/${name}/${x.version}`)}>
        <td>v{x.version}</td><td><Badge kind={x.status === 'draft' ? 'warn' : x.status === 'current' ? 'good' : undefined}>{x.status}</Badge></td>
        <td className="small muted">{ago(x.created_at)}</td></tr>)}</tbody></table>
    </div>}
  </div>
  {thread && talk && <aside className="app-split-talk"><Thread id={thread} /></aside>}
  </div>;
}

/** #/open/<name>: one app, full screen, without Igloo around it. */
export function McpAppFull({ name }: { name: string }) {
  return <div className="app-full"><AppFrame name={name} fill /></div>;
}
