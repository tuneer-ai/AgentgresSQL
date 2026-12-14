/** Agentgres Apps (docs/apps.md): surfaces people use, and the entities and actions under them. */
import { useState } from 'react';
import { api } from '../api';
import { Badge, Btn, Code, Empty, ErrorBox, PageHead, Spinner, Tabs, ago, go, useAction, useQuery } from '../ui';
import { SurfaceView } from '../surface';
import { AppsList } from '../apps/AppViews';

export function Apps() {
  const [tab, setTab] = useState<'apps' | 'surfaces' | 'entities'>('apps');
  const surfaces = useQuery<any[]>('surfaces');
  const entities = useQuery<any[]>('entities');
  return <div className="page wide">
    <PageHead title="Apps" sub="Apps (interfaces that act only through governed tool calls), screens (surfaces) and the records and actions under them (entities)." />
    <div className="mb"><Tabs value={tab} onChange={setTab} tabs={[{ value: 'apps', label: 'Apps' }, { value: 'surfaces', label: `Surfaces ${surfaces.data?.length ?? ''}` }, { value: 'entities', label: `Entities ${entities.data?.length ?? ''}` }]} /></div>
    {tab === 'apps' ? <AppsList /> : tab === 'surfaces' ? <>
      <ErrorBox error={surfaces.error} />
      {surfaces.loading && !surfaces.data ? <Spinner /> : !surfaces.data?.length
        ? <Empty title="No surfaces yet"><p className="muted small">Ask an agent with build_apps in chat, for example "make me a ticket triage queue", or use CREATE SURFACE in the SQL console.</p></Empty>
        : <div className="grid g3">{surfaces.data.map((s) => <div key={s.name} className="tile" onClick={() => go(`apps/${s.name}`)}>
          <div className="t-head"><span className="ellipsis">{s.title}</span><span className="muted small" style={{ marginLeft: 'auto', fontWeight: 400 }}>v{s.version}</span></div>
          <div className="t-desc">{s.description}</div>
          <div className="t-foot"><span className="mono small">{s.name}</span>{s.pinned && <Badge>pinned</Badge>}{s.drafts > 0 && <Badge kind="warn">{s.drafts} draft{s.drafts > 1 ? 's' : ''}</Badge>}
            {s.made_by_agent && <Badge kind="info">made by {s.made_by_agent}</Badge>}</div>
        </div>)}</div>}
    </> : <>
      <ErrorBox error={entities.error} />
      {entities.loading && !entities.data ? <Spinner /> : !entities.data?.length ? <Empty title="No entities yet" /> :
        <table className="t"><thead><tr><th>Entity</th><th>Table</th><th>Columns</th><th>Who sees which rows</th><th>Actions</th></tr></thead>
          <tbody>{entities.data.map((e) => <tr key={e.name}>
            <td><div className="mono">{e.name}</div><div className="muted small">{e.description}</div></td>
            <td className="mono small">{e.schema_name}.{e.table_name}</td>
            <td className="small">{e.columns.map((c: any) => c.name).join(', ')}</td>
            <td className="mono small"><div>read: {e.read_using}</div><div>write: {e.write_using ?? '(nobody)'}</div></td>
            <td className="small">{e.actions.map((a: string) => <a key={a} className="mono" href={`#/tools/${a}`} style={{ marginRight: 8 }}>{a}</a>)}</td>
          </tr>)}</tbody></table>}
    </>}
  </div>;
}

export function AppDetail({ name, version }: { name: string; version?: string }) {
  const s = useQuery<any>('surface', { name, version });
  const versions = useQuery<any[]>('surface_versions', { name });
  const { busy, run } = useAction();
  const [spec, setSpec] = useState(false);
  const reload = () => { void s.reload(); void versions.reload(); };
  const cur = versions.data?.find((v) => v.status === 'current');
  const v = version ? Number(version) : undefined;
  return <div className="page wide">
    <ErrorBox error={s.error} />
    <div className="row-between mb" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
      <a className="muted small" href="#/apps">← Apps</a>
      <div className="grow" />
      {s.data && (s.data.status === 'current'
        ? (s.data.pinned
          ? <Btn sm disabled={busy} onClick={() => run(() => api.a('unpin_surface', { name }), 'Unpinned').then(reload)}>Unpin</Btn>
          : <Btn sm kind="primary" disabled={busy} onClick={() => run(() => api.a('pin_surface', { name }), 'Pinned: new versions wait for you').then(reload)}>Pin this version</Btn>)
        : <Btn sm kind="primary" disabled={busy} onClick={() => run(() => api.a('accept_surface', { name, version: s.data.version }), `Version ${s.data.version} is now current`).then(() => go(`apps/${name}`))}>Use this version</Btn>)}
      <a className="btn sm" href={`#/app/${name}`} title="Just the app, full screen (for a phone)">Open full screen</a>
      <Btn sm onClick={() => setSpec(!spec)}>{spec ? 'Hide spec' : 'Spec'}</Btn>
    </div>
    {s.data?.drafts?.length > 0 && s.data.status === 'current' && <div className="card mb" style={{ padding: 12 }}>
      <span className="small">A newer version is waiting: {s.data.drafts.map((d: number) => <a key={d} href={`#/apps/${name}/${d}`} style={{ marginRight: 8 }}>v{d}</a>)}
        (this one is pinned, so it stays until you switch).</span></div>}
    {spec && s.data && <div className="mb"><Code lang="json" sql={JSON.stringify(s.data.spec, null, 2)} /></div>}
    <SurfaceView name={name} version={v} />
    {versions.data && versions.data.length > 1 && <div className="mt">
      <div className="small muted mb">Versions</div>
      <table className="t"><tbody>{versions.data.map((x) => <tr key={x.version} className="click" onClick={() => go(x.version === cur?.version ? `apps/${name}` : `apps/${name}/${x.version}`)}>
        <td>v{x.version}</td><td>{x.title}</td><td><Badge kind={x.status === 'draft' ? 'warn' : x.status === 'current' ? 'good' : undefined}>{x.status}</Badge>{x.pinned && <Badge>pinned</Badge>}</td>
        <td className="small muted">{x.made_by_agent ? `by ${x.made_by_agent}` : ''}</td><td className="small muted">{ago(x.created_at)}</td></tr>)}</tbody></table>
    </div>}
  </div>;
}
