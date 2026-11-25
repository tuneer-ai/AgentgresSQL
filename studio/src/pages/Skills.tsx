import { useState } from 'react';
import { FileCode2, Plus, Sparkles, Upload } from 'lucide-react';
import { api } from '../api';
import { nativeSql } from '@lib/native-sql';
import { Badge, Btn, Code, CodeBlock, CodeEditor, Empty, ErrorBox, Field, Markdown, Modal, PageHead, Seg, Spinner, Status, Tabs, go, href, useAction, useQuery } from '../ui';
import { langOfPath } from '../rich';
import { readUpload } from '../bundle';

export function Skills({ name }: { name?: string }) {
  const list = useQuery<any[]>('skills');
  const [importing, setImporting] = useState(false);
  if (name) return <SkillDetail name={name} onChanged={() => void list.reload()} />;
  return <div className="page wide">
    <PageHead title="Skills" sub="Know-how an agent loads when a task calls for it: instructions, reference files, and tools it unlocks. Open Agent Skills format (a folder with SKILL.md)."
      actions={<Btn kind="primary" icon={<Plus size={15} />} onClick={() => setImporting(true)}>Add a skill</Btn>} />
    <ErrorBox error={list.error} />
    {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty title="No skills yet">Add one by pasting a SKILL.md or uploading a skill folder as a .zip.</Empty> :
      <div className="grid g3">{list.data.map((s) => <div key={s.name} className="tile" onClick={() => go(`skills/${s.name}`)}>
        <div className="t-head"><span className="ic-box code"><Sparkles size={16} /></span><span className="ellipsis">{s.name}</span>{s.status !== 'active' && <Status s={s.status} />}<span className="muted small" style={{ marginLeft: 'auto', fontWeight: 400 }}>v{s.version}</span></div>
        <div className="t-desc">{s.description}</div>
        <div className="t-foot">{s.tools?.length ? <span>unlocks {s.tools.join(', ')}</span> : <span>no tools</span>}<span>· {s.files?.length ?? 0} files</span>
          <span style={{ marginLeft: 'auto' }}>{s.attached_to?.length ? `on ${s.attached_to.join(', ')}` : 'not attached'}</span></div>
      </div>)}</div>}
    {importing && <SkillImport onClose={() => setImporting(false)} onDone={(n) => { setImporting(false); go(`skills/${n}`); }} />}
  </div>;
}

function SkillDetail({ name, onChanged }: { name: string; onChanged: () => void }) {
  const skill = useQuery<any>('skill', { name });
  const list = useQuery<any[]>('skills');
  const agents = useQuery<any[]>('agents').data ?? [];
  const [tab, setTab] = useState<string>('SKILL.md');
  const [attach, setAttach] = useState('');
  const { busy, run } = useAction();
  const meta = list.data?.find((s) => s.name === name);
  const s = skill.data;
  if (skill.loading && !s) return <Spinner />;
  if (!s) return <div className="page"><Empty title={`No skill called ${name}`} /></div>;
  const files = Object.keys(s.files ?? {});
  const reload = () => { void skill.reload(); void list.reload(); onChanged(); };
  return <div className="page wide">
    <PageHead title={<span className="row"><Sparkles size={20} />{s.name}<span className="muted" style={{ fontWeight: 400, fontSize: 15 }}>v{s.version}</span><Status s={s.status} /></span>} sub={s.description}
      actions={<>{s.status === 'draft' && <Btn kind="primary" disabled={busy} onClick={() => void run(() => api.a('publish_skill', { name, version: s.version }), 'Published').then(reload)}>Publish</Btn>}
        {s.status === 'active' && <Btn kind="danger" disabled={busy} onClick={() => void run(() => api.a('retire_skill', { name }), 'Retired').then(reload)}>Retire</Btn>}</>} />
    <div className="split">
      <div className="card">
        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'SKILL.md', label: 'SKILL.md' }, ...files.map((f) => ({ value: f, label: f }))]} />
        <SkillFile path={tab} text={(tab === 'SKILL.md' ? s.body : s.files[tab]) ?? ''} />
      </div>
      <div className="sticky stack">
        <div className="card"><h3>Unlocks tools</h3>{s.tools?.length ? <div className="row wrap">{s.tools.map((t: string) => <a key={t} href={href(`tools/${t}`)}><Badge mono>{t}</Badge></a>)}</div> : <div className="muted small">None.</div>}
          <div className="muted small mt">These tools are callable only after an agent loads this skill in a run. Policies targeted at the skill apply to those runs only.</div></div>
        <div className="card"><h3>Attached to</h3>
          {meta?.attached_to?.length ? meta.attached_to.map((a: string) => <div key={a} className="row" style={{ marginBottom: 6 }}><a className="grow" href={href(`agents/${a}`)}>{a}</a>
            <Btn sm kind="ghost" disabled={busy} onClick={() => void run(() => api.a('detach_skill', { agent: a, skill: name }), 'Detached').then(reload)}>Detach</Btn></div>) : <div className="muted small mb">No agents.</div>}
          <div className="row mt"><select className="select" value={attach} onChange={(e) => setAttach(e.target.value)}><option value="">Attach to an agent…</option>{agents.filter((a) => !meta?.attached_to?.includes(a.name)).map((a) => <option key={a.name}>{a.name}</option>)}</select>
            <Btn disabled={!attach || busy} onClick={() => void run(() => api.a('attach_skill', { agent: attach, skill: name }), `Attached to ${attach}`).then(() => { setAttach(''); reload(); })}>Attach</Btn></div>
          {attach && <div className="mt"><Code sql={nativeSql.attachSkill(name, attach)} /></div>}
        </div>
      </div>
    </div>
  </div>;
}

export function SkillImport({ onClose, onDone, initial }: { onClose: () => void; onDone: (name: string) => void; initial?: { skillMd: string; files: Record<string, string> } }) {
  const [md, setMd] = useState(initial?.skillMd ?? '---\nname: my-skill\ndescription: What this skill is for, and when to use it.\nallowed-tools: \n---\n\n# Steps\n\n1. …\n');
  const [files, setFiles] = useState<Record<string, string>>(initial?.files ?? {});
  const [draft, setDraft] = useState(false);
  const [err, setErr] = useState<string>();
  const { busy, run } = useAction();
  const upload = async (file?: File) => {
    if (!file) return;
    try { const c = await readUpload(file); if (c.kind !== 'skill') throw new Error('That file is an agent export; use Import an agent instead.'); setMd(c.skillMd); setFiles(c.files); setErr(undefined); }
    catch (e: any) { setErr(e.message); }
  };
  const save = async () => { const r = await run(() => api.a('import_skill', { skill_md: md, files, draft }), 'Skill saved'); if (r) onDone(r.name); };
  return <Modal wide title="Add a skill" onClose={onClose} foot={<><label className="check" style={{ marginRight: 'auto' }}><input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} />Save as a draft (agents can't load it until it's published)</label>
    <Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy} onClick={() => void save()}>Save skill</Btn></>}>
    <div className="row mb"><label className="btn"><Upload size={15} />Upload a skill folder (.zip)<input type="file" accept=".zip" hidden onChange={(e) => void upload(e.target.files?.[0])} /></label>
      <span className="muted small">or paste SKILL.md below. <span className="mono">allowed-tools</span> lists tools the skill unlocks.</span></div>
    <ErrorBox error={err} />
    <Field label="SKILL.md"><CodeEditor lang="markdown" style={{ minHeight: 300 }} value={md} onChange={setMd} /></Field>
    {Object.keys(files).length > 0 && <div><h3>Bundled files</h3><div className="row wrap">{Object.keys(files).map((f) => <Badge key={f} mono><FileCode2 size={11} />{f}</Badge>)}</div></div>}
  </Modal>;
}

/** A skill's file: Markdown shown rendered (or as source), anything else highlighted by its extension. */
function SkillFile({ path, text }: { path: string; text: string }) {
  const [view, setView] = useState<'preview' | 'source'>('preview');
  const md = langOfPath(path) === 'markdown';
  return <div>
    {md && <div className="row mb"><Seg value={view} onChange={setView} options={[{ value: 'preview', label: 'Preview' }, { value: 'source', label: 'Source' }]} /></div>}
    {md && view === 'preview' ? <Markdown className="skill-md" text={text} /> : <CodeBlock code={text} lang={langOfPath(path) ?? 'plaintext'} wrap maxHeight={640} />}
  </div>;
}
