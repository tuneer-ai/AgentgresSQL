import { useState } from 'react';
import { Bot, CloudUpload, LayoutTemplate, Shield, Sparkles } from 'lucide-react';
import { api } from '../api';
import { Badge, Btn, Code, Empty, ErrorBox, KindIcon, Modal, PageHead, Spinner, go, useAction, useQuery } from '../ui';
import { readUpload, type ZipContent } from '../bundle';
import { SkillImport } from './Skills';

export function Templates() {
  const { data, loading, error } = useQuery<any[]>('templates');
  const [open, setOpen] = useState<string>();
  const [zip, setZip] = useState(false);
  return <div className="page wide">
    <PageHead title="Templates" sub="Complete agents to start from: tools, skills, policies and sample data, ready to run and change."
      actions={<Btn icon={<CloudUpload size={15} />} onClick={() => setZip(true)}>Import from a .zip file</Btn>} />
    <ErrorBox error={error} />
    {loading && !data ? <Spinner /> : !data?.length ? <Empty title="No templates found">Templates ship with the studio build (studio/public/templates).</Empty> :
      <div className="grid g2">{data.map((t) => <div key={t.file} className="tile" onClick={() => setOpen(t.file)}>
        <div className="t-head"><span className="ic-box"><LayoutTemplate size={17} /></span>{t.name}</div>
        <div className="t-desc" style={{ WebkitLineClamp: 4 }}>{t.description}</div>
        <div className="t-foot">{t.agents.map((a: string) => <Badge key={a}><Bot size={11} />{a}</Badge>)}{t.skills.map((s: string) => <Badge key={s} kind="info"><Sparkles size={11} />{s}</Badge>)}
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
  const go2 = async () => { const r = await run(() => api.a('import_bundle', { bundle: b, overwrite, run_setup: setup }), 'Imported'); if (r) setResult(r); };
  const main = b?.agents?.[b.agents.length - 1]?.name;
  return <Modal wide title={b ? `Use “${b.name}”` : 'Loading…'} onClose={onClose} foot={result
    ? <><Btn onClick={onClose}>Close</Btn>{main && <Btn kind="primary" onClick={() => { onClose(); go(`agents/${main}`); }}>Open {main}</Btn>}</>
    : <><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy || !b} onClick={() => void go2()}>Import</Btn></>}>
    {!b ? <Spinner /> : result ? <div className="stack">
      <div className="ok-box">Created {result.created.filter((c: any) => c.kind !== 'setup').length} objects{result.skipped.filter((c: any) => c.kind !== 'setup').length ? `; kept ${result.skipped.filter((c: any) => c.kind !== 'setup').length} that already existed` : ''}.</div>
      {result.skipped.some((c: any) => c.kind === 'setup') && <div className="info-box">The setup SQL was skipped: its tables are already in this database (from an earlier import). Your existing data was left as it is.</div>}
      {result.notes && <div className="info-box"><b>Before you run it:</b> {result.notes}</div>}
      <table className="t"><tbody>{result.created.map((c: any, i: number) => <tr key={i}><td className="muted">{c.kind}</td><td className="mono">{c.name}</td><td className="muted">{c.version ? `v${c.version}` : ''}</td></tr>)}
        {result.skipped.map((c: any, i: number) => <tr key={`s${i}`}><td className="muted">{c.kind}</td><td className="mono">{c.name}</td><td className="muted">kept ({c.reason})</td></tr>)}</tbody></table>
    </div> : <div className="stack">
      <div className="muted">{b.description}</div>
      {b.notes && <div className="info-box"><b>Needs:</b> {b.notes}</div>}
      <div className="grid g2">
        <div><h3>Agents</h3>{b.agents.map((a: any) => <div key={a.name} className="row small" style={{ marginBottom: 4 }}><Bot size={14} /><span className="mono">{a.name}</span><span className="muted">· {a.model} · {a.tools?.length ?? 0} tools</span></div>)}
          <h3 className="mt">Tools</h3>{b.tools.map((t: any) => <div key={t.name} className="row small" style={{ marginBottom: 4 }}><KindIcon kind={t.kind} size={14} /><span className="mono">{t.name}</span>{t.side_effect === 'write' && <Badge kind="warn">write</Badge>}</div>)}</div>
        <div><h3>Policies</h3>{b.policies.map((p: any) => <div key={p.name} className="small" style={{ marginBottom: 4 }}><Shield size={13} style={{ verticalAlign: -2 }} /> <span className="mono">{p.name}</span> <span className="muted">{p.message ?? ''}</span></div>)}
          {b.skills?.length > 0 && <><h3 className="mt">Skills</h3>{b.skills.map((s: any) => <div key={s.name} className="small"><Sparkles size={13} style={{ verticalAlign: -2 }} /> {s.name}</div>)}</>}
          <h3 className="mt">Models</h3>{b.models.map((m: any) => <div key={m.name} className="small mono">{m.name} · {m.provider} {m.secret_ref ? `· ${m.secret_ref}` : ''}</div>)}</div>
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
  return <Modal title="Import from a .zip file" onClose={onClose}>
    <p className="muted">Either an agent bundle exported from a studio (it contains <span className="mono">agentsql.json</span>), or a skill folder in the Agent Skills format (it contains <span className="mono">SKILL.md</span>). A bundle can also be a <span className="mono">.json</span> file.</p>
    <ErrorBox error={err} />
    <label className="btn primary" style={{ marginTop: 8 }}><CloudUpload size={15} />Choose a file<input type="file" accept=".zip,.json" hidden onChange={(e) => void pick(e.target.files?.[0])} /></label>
  </Modal>;
}
