import { useEffect, useState } from 'react';
import { CloudUpload, LayoutTemplate, Shield, Sparkles } from 'lucide-react';
import { api } from '../api';
import { Badge, Btn, Markdown, Code, Empty, ErrorBox, KindIcon, Modal, PageHead, Spinner, go, useAction, useQuery, AgentAvatar } from '../ui';
import { readUpload, type ZipContent } from '../bundle';
import { SkillImport } from './Skills';
import { SqlImport } from './Transfer';
import { lastModel } from './Chat';
import { UPDATED } from '../update';

export function Templates() {
  const { data, loading, error } = useQuery<any[]>('templates');
  const upq = useQuery<any[]>('template_updates', {});
  useEffect(() => { const f = () => void upq.reload(); window.addEventListener(UPDATED, f); return () => window.removeEventListener(UPDATED, f); }, [upq.reload]);
  const updates = new Set((upq.data ?? []).map((u) => u.file));
  const [open, setOpen] = useState<string>();
  const [zip, setZip] = useState(false);
  return <div className="page wide">
    <PageHead title="Templates" sub="Complete agents to start from: tools, skills, policies and sample data, ready to run and change."
      actions={<Btn icon={<CloudUpload size={15} />} onClick={() => setZip(true)}>Import an agent</Btn>} />
    <ErrorBox error={error} />
    {loading && !data ? <Spinner /> : !data?.length ? <Empty title="No templates found">Templates ship with the studio build (studio/public/templates).</Empty> :
      <div className="grid g2">{data.map((t) => <div key={t.file} className="tile" onClick={() => setOpen(t.file)}>
        <div className="t-head"><span className="ic-box"><LayoutTemplate size={17} /></span>{t.name}{updates.has(t.file) && <Badge kind="info">New version</Badge>}</div>
        <div className="t-desc" style={{ WebkitLineClamp: 4 }}>{t.description}</div>
        <div className="t-foot">{t.agents.map((a: string) => <Badge key={a}><AgentAvatar name={a} size={14} />{a}</Badge>)}{t.skills.map((s: string) => <Badge key={s} kind="info"><Sparkles size={11} />{s}</Badge>)}
          <Badge><Shield size={11} />{t.policies} policies</Badge><span>{t.tools.length} tools</span></div>
      </div>)}</div>}
    {open && <BundleImport source={{ template: open }} onClose={() => setOpen(undefined)} />}
    {zip && <ImportZip onClose={() => setZip(false)} />}
  </div>;
}

/** Preview a bundle (from a template or an upload) and import it. */
export function BundleImport({ source, onClose }: { source: { template?: string; bundle?: any }; onClose: () => void }) {
  const fetched = useQuery<any>(source.template ? 'template' : null, { file: source.template });
  const b = source.bundle ?? fetched.data;
  const [setup, setSetup] = useState(true);
  const [overwrite, setOverwrite] = useState(false);
  const [result, setResult] = useState<any>();
  const { busy, run } = useAction();
  // run the bundle's agents on a registered model; with none registered, the bundle's own models are created
  const models = useQuery<any[]>('models').data ?? [];
  const [model, setModel] = useState<string>();
  useEffect(() => { if (!model && models.length) setModel(lastModel.get(models) ?? (models.find((m) => m.provider !== 'scripted') ?? models[0]).name); }, [models, model]);
  const go2 = async () => { const r = await run(() => api.a('import_bundle', { bundle: b, overwrite, run_setup: setup, model }), 'Imported'); if (r) { if (model) lastModel.set(model); setResult(r); } };
  const main = b?.agents?.[b.agents.length - 1]?.name;
  return <Modal wide title={b ? `Use “${b.name}”` : 'Loading…'} onClose={onClose} foot={result
    ? <><Btn onClick={onClose}>Close</Btn>{main && <Btn kind="primary" onClick={() => { onClose(); go(`agents/${main}`); }}>Open {main}</Btn>}</>
    : <><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy || !b} onClick={() => void go2()}>Import</Btn></>}>
    {!b ? <Spinner /> : result ? <div className="stack">
      <div className="ok-box">Created {result.created.filter((c: any) => c.kind !== 'setup').length} objects{result.skipped.filter((c: any) => c.kind !== 'setup').length ? `; kept ${result.skipped.filter((c: any) => c.kind !== 'setup').length} that already existed` : ''}.</div>
      {result.skipped.some((c: any) => c.kind === 'setup') && <div className="info-box">The setup SQL was skipped: its tables are already in this database (from an earlier import). Your existing data was left as it is.</div>}
      {result.notes && <div className="info-box"><b>Before you run it:</b> <Markdown text={result.notes} /></div>}
      <table className="t"><tbody>{result.created.map((c: any, i: number) => <tr key={i}><td className="muted">{c.kind}</td><td className="mono">{c.name}</td><td className="muted">{c.version ? `v${c.version}` : ''}</td></tr>)}
        {result.skipped.map((c: any, i: number) => <tr key={`s${i}`}><td className="muted">{c.kind}</td><td className="mono">{c.name}</td><td className="muted">kept ({c.reason})</td></tr>)}</tbody></table>
    </div> : <div className="stack">
      <div className="muted">{b.description}</div>
      {b.notes && <div className="info-box"><b>Needs:</b> {b.notes}</div>}
      <div className="grid g2">
        <div><h3>Agents</h3>{b.agents.map((a: any) => <div key={a.name} className="row small" style={{ marginBottom: 4 }}><AgentAvatar name={a.name} size={16} /><span className="mono">{a.name}</span><span className="muted">· {models.length ? model : a.model} · {a.tools?.length ?? 0} tools</span></div>)}
          <h3 className="mt">Tools</h3>{b.tools.map((t: any) => <div key={t.name} className="row small" style={{ marginBottom: 4 }}><KindIcon kind={t.kind} size={14} /><span className="mono">{t.name}</span>{t.side_effect === 'write' && <Badge kind="warn">write</Badge>}</div>)}</div>
        <div><h3>Policies</h3>{b.policies.map((p: any) => <div key={p.name} className="small" style={{ marginBottom: 4 }}><Shield size={13} style={{ verticalAlign: -2 }} /> <span className="mono">{p.name}</span> <span className="muted">{p.message ?? ''}</span></div>)}
          {b.skills?.length > 0 && <><h3 className="mt">Skills</h3>{b.skills.map((s: any) => <div key={s.name} className="small"><Sparkles size={13} style={{ verticalAlign: -2 }} /> {s.name}</div>)}</>}
          <h3 className="mt">Model</h3>{models.length
            ? <select className="select" value={model ?? ''} onChange={(e) => setModel(e.target.value)}>{models.map((m) => <option key={m.name} value={m.name}>{m.name}</option>)}</select>
            : b.models.map((m: any) => <div key={m.name} className="small mono">{m.name} · {m.provider} {m.secret_ref ? `· ${m.secret_ref}` : ''}</div>)}</div>
      </div>
      {b.setup_sql && <details><summary className="small">Sample data (setup SQL)</summary><Code sql={b.setup_sql} /></details>}
      <div>
        {b.setup_sql && <label className="check"><input type="checkbox" checked={setup} onChange={(e) => setSetup(e.target.checked)} /><span>Run the setup SQL<div className="h">Creates the tables and sample rows the tools use.</div></span></label>}
        <label className="check"><input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} /><span>Replace models and memory scopes with the same names<div className="h">Otherwise existing ones are kept. Tools, agents, policies and skills always get new versions.</div></span></label>
      </div>
    </div>}
  </Modal>;
}

export function ImportZip({ onClose }: { onClose: () => void }) {
  const [content, setContent] = useState<ZipContent>();
  const [err, setErr] = useState<string>();
  const pick = async (file?: File) => { if (!file) return; try { setContent(await readUpload(file)); setErr(undefined); } catch (e: any) { setErr(e.message); } };
  if (content?.kind === 'bundle') return <BundleImport source={{ bundle: content.bundle }} onClose={onClose} />;
  if (content?.kind === 'skill') return <SkillImport initial={content} onClose={onClose} onDone={(n) => { onClose(); go(`skills/${n}`); }} />;
  if (content?.kind === 'sql') return <SqlImport sql={content.sql} file={content.file} onClose={onClose} />;
  return <Modal title="Import an agent" onClose={onClose}>
    <p className="muted">Any of these, exported from another Agentgres database:</p>
    <ul className="muted small" style={{ marginTop: 0 }}>
      <li>a <b>SQL script</b> (<span className="mono">.sql</span>), plain or native, from Export or <span className="mono">agentsql export</span>;</li>
      <li>a <b>bundle</b>: a <span className="mono">.zip</span> with <span className="mono">agentsql.json</span>, or the <span className="mono">.json</span> itself;</li>
      <li>a <b>skill folder</b> in the Agent Skills format, zipped (it contains <span className="mono">SKILL.md</span>).</li>
    </ul>
    <ErrorBox error={err} />
    <label className="btn primary" style={{ marginTop: 8 }}><CloudUpload size={15} />Choose a file<input type="file" accept=".sql,.zip,.json" hidden onChange={(e) => void pick(e.target.files?.[0])} /></label>
  </Modal>;
}
