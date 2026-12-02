/** AgentSQL Apps (docs/apps.md): surfaces people use, and the entities and actions under them. */
import { useEffect, useState } from 'react';
import { api } from '../api';
import { Badge, Btn, Empty, ErrorBox, PageHead, Spinner, Tabs, ago, go, useAction, useQuery } from '../ui';
import { SurfaceView } from '../surface';

export function Apps() {
  const [tab, setTab] = useState<'surfaces' | 'entities'>('surfaces');
  const surfaces = useQuery<any[]>('surfaces');
  const entities = useQuery<any[]>('entities');
  return <div className="page wide">
    <PageHead title="Apps" sub="Screens people use (surfaces) and the records and actions under them (entities). Agents with build_apps make them from a request in chat." />
    <div className="mb"><Tabs value={tab} onChange={setTab} tabs={[{ value: 'surfaces', label: `Surfaces ${surfaces.data?.length ?? ''}` }, { value: 'entities', label: `Entities ${entities.data?.length ?? ''}` }]} /></div>
    {tab === 'surfaces' ? <>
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
  const [panel, setPanel] = useState<'none' | 'customize' | 'spec'>('none');
  const [seq, setSeq] = useState(0);   // remounts the preview after a change
  const reload = () => { void s.reload(); void versions.reload(); setSeq((n) => n + 1); };
  const cur = versions.data?.find((v) => v.status === 'current');
  const v = version ? Number(version) : undefined;
  const isDraft = s.data?.status === 'draft';
  return <div className="page wide">
    <ErrorBox error={s.error} />
    <div className="row-between mb" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
      <a className="muted small" href="#/apps">← Apps</a>
      <div className="grow" />
      {s.data && (s.data.status === 'current'
        ? (s.data.pinned
          ? <Btn sm disabled={busy} onClick={() => run(() => api.a('unpin_surface', { name }), 'Unpinned').then(reload)}>Unpin</Btn>
          : <Btn sm disabled={busy} onClick={() => run(() => api.a('pin_surface', { name }), 'Pinned: new versions wait for you').then(reload)}>Pin this version</Btn>)
        : <Btn sm kind="primary" disabled={busy} onClick={() => run(() => api.a('accept_surface', { name, version: s.data.version }), `Version ${s.data.version} is now current`).then(() => go(`apps/${name}`))}>Use this version</Btn>)}
      {isDraft && <Btn sm kind="ghost" disabled={busy} onClick={() => run(() => api.a('discard_surface', { name, version: s.data.version }), 'Draft discarded').then(() => go(`apps/${name}`))}>Discard draft</Btn>}
      <a className="btn sm" href={`#/app/${name}`} title="Just the app, full screen (for a phone)">Open full screen</a>
      <Btn sm kind={panel === 'customize' ? 'primary' : undefined} onClick={() => setPanel(panel === 'customize' ? 'none' : 'customize')}>Customize</Btn>
      <Btn sm kind={panel === 'spec' ? 'primary' : undefined} onClick={() => setPanel(panel === 'spec' ? 'none' : 'spec')}>Spec</Btn>
    </div>
    {isDraft && <div className="card mb sf-draftbar">
      <span className="small">You are previewing <b>draft v{s.data.version}</b>{s.data.made_by_agent ? ` by ${s.data.made_by_agent}` : ''}. Try it here; nothing changes for others until you use it.</span>
      {cur && <a className="small" href={`#/apps/${name}`}>Compare with the current version (v{cur.version})</a>}
    </div>}
    {s.data?.drafts?.length > 0 && s.data.status === 'current' && <div className="card mb" style={{ padding: 12 }}>
      <span className="small">A newer version is waiting: {s.data.drafts.map((d: number) => <a key={d} href={`#/apps/${name}/${d}`} style={{ marginRight: 8 }}>preview v{d}</a>)}
        {s.data.pinned ? '(this one is pinned, so it stays until you switch).' : ''}</span></div>}
    {panel === 'customize' && s.data && <Customize s={s.data} onSaved={(ver) => { reload(); if (ver) go(`apps/${name}/${ver}`); }} />}
    {panel === 'spec' && s.data && <SpecEditor s={s.data} onSaved={(ver) => { reload(); if (ver) go(`apps/${name}/${ver}`); }} />}
    <SurfaceView key={seq} name={name} version={v} />
    {versions.data && versions.data.length > 1 && <div className="mt">
      <div className="small muted mb">Versions</div>
      <table className="t"><tbody>{versions.data.map((x) => <tr key={x.version} className="click" onClick={() => go(x.version === cur?.version ? `apps/${name}` : `apps/${name}/${x.version}`)}>
        <td>v{x.version}</td><td>{x.title}</td><td><Badge kind={x.status === 'draft' ? 'warn' : x.status === 'current' ? 'good' : undefined}>{x.status}</Badge>{x.pinned && <Badge>pinned</Badge>}</td>
        <td className="small muted">{x.made_by_agent ? `by ${x.made_by_agent}` : ''}</td><td className="small muted">{ago(x.created_at)}</td></tr>)}</tbody></table>
    </div>}
  </div>;
}

const SUGGESTIONS = ['Use a dark theme with a teal accent', 'Make it work well on a phone, with bottom navigation', 'Add a search box to the main list',
  'Show the totals as a chart', 'Turn the list into a board grouped by status', 'Add a page with the details of one item'];

/** Change an app: ask the agent in words (it saves a draft to preview), or set the theme yourself. */
function Customize({ s, onSaved }: { s: any; onSaved: (version?: number) => void }) {
  const { busy, run } = useAction();
  const [text, setText] = useState('');
  const [job, setJob] = useState<{ thread_id: string; run_id: string; agent: string } | null>(null);
  const [state, setState] = useState<string>('');
  const theme = s.spec.theme ?? {};
  const [t, setT] = useState<Record<string, any>>(theme);
  useEffect(() => {
    if (!job) return;
    let stop = false;
    const tick = async () => {
      const r = await api.q<any>('run', { id: job.run_id }).catch(() => null);
      const st = r?.run?.status ?? r?.status;
      if (stop) return;
      setState(st ?? '');
      if (['succeeded', 'failed', 'cancelled', 'budget_exceeded', 'timed_out', 'waiting'].includes(st)) {
        const d = await api.q<any>('surface', { name: s.name }).catch(() => null);
        const newest = d?.drafts?.length ? Math.max(...d.drafts) : undefined;
        onSaved(st === 'succeeded' ? newest : undefined);
        setJob(null);
        return;
      }
      setTimeout(tick, 1200);
    };
    void tick();
    return () => { stop = true; };
  }, [job]);
  const ask = async (req: string) => {
    if (!req.trim()) return;
    const r = await run(() => api.a<any>('customize_app', { name: s.name, request: req }));
    if (r) { setJob(r); setText(''); }
  };
  const saveTheme = async () => {
    const spec = { ...s.spec, theme: Object.fromEntries(Object.entries(t).filter(([, v]) => v !== '' && v !== undefined)) };
    const r = await run(() => api.a<any>('create_surface', { name: s.name, spec, description: s.description }), 'Saved');
    if (r) onSaved(r.status === 'draft' ? r.version : undefined);
  };
  const sel = (k: string, opts: string[]) => <label className="sf-field"><span className="small muted">{k[0].toUpperCase() + k.slice(1)}</span>
    <select className="input" value={t[k] ?? ''} onChange={(e) => setT({ ...t, [k]: e.target.value || undefined })}><option value="">default</option>{opts.map((o) => <option key={o}>{o}</option>)}</select></label>;
  const color = (k: string) => <label className="sf-field"><span className="small muted">{k[0].toUpperCase() + k.slice(1)}</span>
    <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="color" style={t[k] ? undefined : { opacity: .3 }} title={t[k] ? t[k] : "default"} value={t[k] ?? '#7c6cf2'} onChange={(e) => setT({ ...t, [k]: e.target.value })} />
      {t[k] && <button className="icon-btn small" onClick={() => setT({ ...t, [k]: undefined })} title="Default">×</button>}</span></label>;
  return <div className="card mb customize">
    <div className="sf-card-title">Ask for a change</div>
    <p className="muted small" style={{ margin: '0 0 8px' }}>Describe what you want. {job ? `${job.agent} is working on it (${state || 'starting'})…` : 'An agent makes it as a draft you can try before using it.'}
      {job && <> <a href={`#/chat/${job.thread_id}`}>Follow in chat</a></>}</p>
    <div style={{ display: 'flex', gap: 8 }}>
      <textarea className="input grow" rows={2} value={text} disabled={!!job} placeholder="e.g. add a page for each order with its lines, and a board of orders by status"
        onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void ask(text); }} />
      <Btn kind="primary" disabled={busy || !!job || !text.trim()} onClick={() => void ask(text)}>{job ? 'Working…' : 'Ask'}</Btn>
    </div>
    {!job && <div className="chips">{SUGGESTIONS.map((x) => <button key={x} className="chip" onClick={() => void ask(x)}>{x}</button>)}</div>}
    <div className="sf-card-title" style={{ marginTop: 14 }}>Theme</div>
    <div className="customize-grid">
      {color('accent')}{color('background')}{color('surface')}{color('text')}
      {sel('mode', ['light', 'dark', 'auto'])}{sel('radius', ['none', 'sm', 'md', 'lg', 'xl'])}{sel('density', ['compact', 'comfortable', 'spacious'])}
      {sel('font', ['system', 'sans', 'serif', 'mono', 'rounded'])}{sel('width', ['narrow', 'medium', 'wide', 'full'])}
      <label className="sf-field"><span className="small muted">Logo</span><input className="input" maxLength={4} value={t.logo ?? ''} onChange={(e) => setT({ ...t, logo: e.target.value || undefined })} /></label>
      <label className="sf-field"><span className="small muted">Subtitle</span><input className="input" value={t.subtitle ?? ''} onChange={(e) => setT({ ...t, subtitle: e.target.value || undefined })} /></label>
    </div>
    <div className="mt"><Btn sm kind="primary" disabled={busy} onClick={() => void saveTheme()}>Save theme</Btn>
      <span className="muted small" style={{ marginLeft: 8 }}>{s.pinned ? 'This app is pinned: your change is saved as a draft.' : 'Saved as a new version.'}</span></div>
  </div>;
}

/** The spec as JSON, checked when saved: the whole app, for those who'd rather edit it directly. */
function SpecEditor({ s, onSaved }: { s: any; onSaved: (version?: number) => void }) {
  const { busy, run } = useAction();
  const [text, setText] = useState(() => JSON.stringify(s.spec, null, 2));
  const [err, setErr] = useState<string>();
  const save = async (draft: boolean) => {
    let spec: unknown;
    try { spec = JSON.parse(text); setErr(undefined); } catch (e: any) { setErr(`Not valid JSON: ${e.message}`); return; }
    const r = await run(() => api.a<any>('create_surface', { name: s.name, spec, description: s.description, draft }), draft ? 'Saved as a draft' : 'Saved');
    if (r) onSaved(r.status === 'draft' ? r.version : undefined);
  };
  return <div className="card mb">
    <div className="sf-card-title">Spec (v{s.version})</div>
    <p className="muted small" style={{ margin: '0 0 8px' }}>Everything about the app: its pages, data, components and theme. It is checked when you save. The field reference is in docs/apps.md.</p>
    <textarea className="input mono" rows={18} spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} style={{ width: '100%', fontSize: 12.5 }} />
    <ErrorBox error={err} />
    <div className="mt" style={{ display: 'flex', gap: 8 }}>
      <Btn sm kind="primary" disabled={busy} onClick={() => void save(false)}>Save</Btn>
      <Btn sm disabled={busy} onClick={() => void save(true)}>Save as draft</Btn>
      <Btn sm kind="ghost" onClick={() => setText(JSON.stringify(s.spec, null, 2))}>Reset</Btn>
    </div>
  </div>;
}
