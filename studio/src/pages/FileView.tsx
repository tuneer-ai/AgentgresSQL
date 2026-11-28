import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Braces, ChevronDown, ChevronRight, FileArchive, FileCode2, FileText, Globe, Image as ImageIcon, Table2, Workflow } from 'lucide-react';
import { CodeBlock, Markdown, langOfPath } from '../rich';

/** What a file is, from its name (and, for images saved as text, its content). */
export type FileKind = 'markdown' | 'html' | 'svg' | 'csv' | 'tsv' | 'json' | 'jsonl' | 'mermaid' | 'image' | 'pdf' | 'binary' | 'code' | 'text';
const IMG_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico'];

export function fileKind(path: string, content = '', encoding?: string): FileKind {
  const ext = path.split('/').pop()!.split('.').slice(1).pop()?.toLowerCase() ?? '';
  if (ext === 'pdf') return 'pdf';
  if (encoding === 'base64' && !IMG_EXT.includes(ext)) return 'binary';   // a workbook, a document, an archive
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'markdown';
  if (ext === 'html' || ext === 'htm') return 'html';
  if (ext === 'svg') return 'svg';
  if (ext === 'csv') return 'csv';
  if (ext === 'tsv' || ext === 'tab') return 'tsv';
  if (ext === 'json' || ext === 'geojson') return 'json';
  if (ext === 'jsonl' || ext === 'ndjson') return 'jsonl';
  if (ext === 'mmd' || ext === 'mermaid') return 'mermaid';
  if (IMG_EXT.includes(ext) || /^data:image\//.test(content.slice(0, 20))) return 'image';
  return langOfPath(path) && langOfPath(path) !== 'plaintext' ? 'code' : 'text';
}
/** Kinds with a preview besides their source. */
export const hasPreview = (k: FileKind) => !['code', 'text', 'binary'].includes(k);
/** Kinds whose content is bytes: no source view, no copying as text. */
export const isBinaryKind = (k: FileKind, encoding?: string) => k === 'pdf' || k === 'binary' || encoding === 'base64';

export function FileIcon({ kind, size = 18 }: { kind: FileKind; size?: number }) {
  const I = { markdown: FileText, html: Globe, svg: ImageIcon, image: ImageIcon, pdf: FileText, binary: FileArchive, csv: Table2, tsv: Table2, json: Braces, jsonl: Braces, mermaid: Workflow, code: FileCode2, text: FileText }[kind];
  return <I size={size} />;
}

export const MIME: Record<FileKind, string> = { markdown: 'text/markdown', html: 'text/html', svg: 'image/svg+xml', csv: 'text/csv', tsv: 'text/tab-separated-values',
  json: 'application/json', jsonl: 'application/x-ndjson', mermaid: 'text/plain', image: 'application/octet-stream', pdf: 'application/pdf',
  binary: 'application/octet-stream', code: 'text/plain', text: 'text/plain' };

/** MIME types of binary files by extension, for downloads and previews. */
const BIN_MIME: Record<string, string> = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', zip: 'application/zip' };
/** A file's bytes as a Blob: base64 content decoded, text as UTF-8. */
export function fileBlob(path: string, content: string, encoding?: string, kind: FileKind = fileKind(path, content, encoding)): Blob {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const t = content.trim();
  const b64 = encoding === 'base64' ? t : kind === 'image' && t.startsWith('data:') ? t.slice(t.indexOf(',') + 1)
    : kind === 'image' && /^[A-Za-z0-9+/=\s]+$/.test(t.slice(0, 2000)) ? t : null;
  if (b64 !== null) return new Blob([Uint8Array.from(atob(b64.replace(/\s+/g, '')), (ch) => ch.charCodeAt(0))], { type: BIN_MIME[ext] ?? 'application/octet-stream' });
  return new Blob([content], { type: `${MIME[kind]};charset=utf-8` });
}

/** The file's preview. Falls back to its source with a note when the content isn't what the name says. */
export function FilePreview({ path, content, encoding, bytes }: { path: string; content: string; encoding?: string; bytes?: number }) {
  const kind = fileKind(path, content, encoding);
  switch (kind) {
    case 'pdf': return <PdfPreview blob={fileBlob(path, content, encoding, kind)} />;
    case 'binary': return /\.xlsx$/i.test(path) ? <XlsxPreview blob={fileBlob(path, content, encoding, kind)} path={path} bytes={bytes} /> : <BinaryCard path={path} bytes={bytes} />;
    case 'markdown': return <Markdown className="answer" text={content} />;
    case 'html': return <HtmlPreview html={content} />;
    case 'svg': return <ImagePreview src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`} />;
    case 'image': return <ImagePreview src={imageSrc(path, content, encoding)} fallback={<Source path={path} content={content} />} />;
    case 'csv': case 'tsv': return <TablePreview rows={parseDelimited(content, kind === 'tsv' ? '\t' : sniffDelimiter(content))} />;
    case 'json': return <JsonPreview text={content} path={path} />;
    case 'jsonl': return <JsonlPreview text={content} path={path} />;
    case 'mermaid': return <MermaidPreview code={content} path={path} />;
    default: return <Source path={path} content={content} />;
  }
}

export const Source = ({ path, content }: { path: string; content: string }) => <CodeBlock code={content} lang={langOfPath(path) ?? 'plaintext'} wrap copy={false} />;
const Note = ({ children }: { children: ReactNode }) => <div className="fv-note">{children}</div>;

/* ------------------------------------------------------------------ HTML: a sandboxed page */
function HtmlPreview({ html }: { html: string }) {
  // allow-scripts without allow-same-origin: the page runs in an opaque origin, so it can't read Studio's
  // storage, cookies or token, and it can't navigate Studio; forms, popups and top navigation are off too
  return <iframe className="fv-frame" title="HTML preview" sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={html} />;
}

/* ------------------------------------------------------------------ PDF and other binary files */
function PdfPreview({ blob }: { blob: Blob }) {
  const [url, setUrl] = useState('');
  useEffect(() => { const u = URL.createObjectURL(blob); setUrl(u); return () => URL.revokeObjectURL(u); }, [blob]);
  return url ? <iframe className="fv-frame fv-pdf" title="PDF preview" src={url} /> : null;
}
/** An Excel workbook's sheets as tables, read in the browser: the zip's entries inflated with DecompressionStream,
 *  the sheets' XML read with DOMParser. Values only (no formatting); anything unexpected falls back to the card. */
async function readXlsx(blob: Blob): Promise<{ name: string; rows: string[][] }[]> {
  const buf = new Uint8Array(await blob.arrayBuffer()); const dv = new DataView(buf.buffer);
  let eocd = buf.length - 22; while (eocd >= 0 && dv.getUint32(eocd, true) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('not a zip');
  const entries = new Map<string, { method: number; size: number; at: number }>();
  let p = dv.getUint32(eocd + 16, true);
  for (let n = dv.getUint16(eocd + 10, true); n > 0; n--) {
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true), nameLen = dv.getUint16(p + 28, true);
    const extra = dv.getUint16(p + 30, true), comment = dv.getUint16(p + 32, true), local = dv.getUint32(p + 42, true);
    entries.set(new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nameLen)), { method, size, at: local });
    p += 46 + nameLen + extra + comment;
  }
  const read = async (name: string) => {
    const e = entries.get(name); if (!e) return null;
    const start = e.at + 30 + dv.getUint16(e.at + 26, true) + dv.getUint16(e.at + 28, true);
    const raw = buf.subarray(start, start + e.size);
    if (e.method === 0) return new TextDecoder().decode(raw);
    return new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
  };
  const xml = async (name: string) => { const t = await read(name); return t ? new DOMParser().parseFromString(t, 'application/xml') : null; };
  const shared = [...(await xml('xl/sharedStrings.xml'))?.getElementsByTagName('si') ?? []].map((si) => [...si.getElementsByTagName('t')].map((t) => t.textContent ?? '').join(''));
  const wb = await xml('xl/workbook.xml'); const rels = await xml('xl/_rels/workbook.xml.rels');
  const target = (id: string) => [...rels?.getElementsByTagName('Relationship') ?? []].find((r) => r.getAttribute('Id') === id)?.getAttribute('Target') ?? '';
  const out: { name: string; rows: string[][] }[] = [];
  for (const sh of [...wb?.getElementsByTagName('sheet') ?? []].slice(0, 10)) {
    const t = target(sh.getAttribute('r:id') ?? '');
    const doc = await xml('xl/' + t.replace(/^\/?xl\//, '')); if (!doc) continue;
    const rows: string[][] = [];
    for (const r of [...doc.getElementsByTagName('row')].slice(0, 500)) {
      const row: string[] = [];
      for (const c of r.getElementsByTagName('c')) {
        const ref = c.getAttribute('r') ?? ''; const col = ref.replace(/\d+/g, '').split('').reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1;
        const v = c.getElementsByTagName('v')[0]?.textContent ?? [...c.getElementsByTagName('t')].map((x) => x.textContent).join('');
        row[col >= 0 ? col : row.length] = c.getAttribute('t') === 's' ? shared[Number(v)] ?? '' : c.getAttribute('t') === 'b' ? (v === '1' ? 'TRUE' : 'FALSE') : v ?? '';
      }
      rows.push(Array.from(row, (x) => x ?? ''));
    }
    out.push({ name: sh.getAttribute('name') ?? `Sheet ${out.length + 1}`, rows });
  }
  return out;
}
function XlsxPreview({ blob, path, bytes }: { blob: Blob; path: string; bytes?: number }) {
  const [sheets, setSheets] = useState<{ name: string; rows: string[][] }[] | null | undefined>();
  const [at, setAt] = useState(0);
  useEffect(() => { readXlsx(blob).then(setSheets, () => setSheets(null)); }, [blob]);
  if (sheets === undefined) return <Note>Reading the workbook…</Note>;
  if (!sheets?.length) return <BinaryCard path={path} bytes={bytes} />;
  return <div className="fv-xlsx">
    {sheets.length > 1 && <div className="fv-sheets">{sheets.map((s, i) => <button key={i} className={i === at ? 'on' : ''} onClick={() => setAt(i)}>{s.name}</button>)}</div>}
    <TablePreview rows={sheets[at]?.rows.length ? sheets[at].rows : [['(empty sheet)']]} />
  </div>;
}

export const BIN_LABEL: Record<string, string> = { xlsx: 'Excel workbook', xls: 'Excel workbook', docx: 'Word document', pptx: 'PowerPoint deck', zip: 'ZIP archive' };
function BinaryCard({ path, bytes }: { path: string; bytes?: number }) {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  return <div className="fv-binary"><FileArchive size={36} /><div><b>{BIN_LABEL[ext] ?? `${ext.toUpperCase() || 'Binary'} file`}</b>
    <div className="muted small">{bytes !== undefined ? `${bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`} · ` : ''}Download it to open it.</div></div></div>;
}

/* ------------------------------------------------------------------ images */
function imageSrc(path: string, content: string, encoding?: string) {
  const t = content.trim();
  if (encoding === 'base64') return `data:${BIN_MIME[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'image/png'};base64,${t}`;
  if (t.startsWith('data:image/')) return t;
  const ext = path.split('.').pop()!.toLowerCase();
  const type = ext === 'jpg' ? 'jpeg' : ext === 'ico' ? 'x-icon' : ext;
  return /^[A-Za-z0-9+/=\s]+$/.test(t.slice(0, 2000)) ? `data:image/${type};base64,${t.replace(/\s+/g, '')}` : '';
}
function ImagePreview({ src, fallback }: { src: string; fallback?: ReactNode }) {
  const [bad, setBad] = useState(!src);
  const [size, setSize] = useState<string>('');
  if (bad) return <>{fallback ? <><Note>This doesn't look like an image saved as base64 or a data: URL, so here is its text.</Note>{fallback}</> : <Note>The image couldn't be shown.</Note>}</>;
  return <div className="fv-image">
    <div className="fv-checker"><img src={src} alt="" onError={() => setBad(true)} onLoad={(e) => { const i = e.currentTarget; if (i.naturalWidth) setSize(`${i.naturalWidth} × ${i.naturalHeight}`); }} /></div>
    {size && <div className="muted small">{size} px</div>}
  </div>;
}

/* ------------------------------------------------------------------ CSV / TSV */
function sniffDelimiter(text: string) {
  const line = text.split(/\r?\n/, 1)[0] ?? '';
  const counts = [',', ';', '\t', '|'].map((d) => [d, line.split(d).length] as const).sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 1 ? counts[0][0] : ',';
}
/** RFC 4180: quoted fields may hold the delimiter, quotes ("") and line breaks. */
export function parseDelimited(text: string, delim = ','): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += ch;
    } else if (ch === '"' && field === '') q = true;
    else if (ch === delim) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.length > 1 || r[0] !== '');
}
const isNum = (s: string) => s.trim() !== '' && /^[-+]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?([eE][-+]?\d+)?%?$/.test(s.trim()) && /\d/.test(s);
const num = (s: string) => Number(s.replace(/[,%]/g, ''));
const MAX_ROWS = 2000;

function TablePreview({ rows }: { rows: string[][] }) {
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null);
  const [head, ...body] = rows;
  const width = Math.max(0, ...rows.map((r) => r.length));
  const numeric = useMemo(() => Array.from({ length: width }, (_, c) => { const vals = body.map((r) => r[c] ?? '').filter((v) => v.trim() !== ''); return vals.length > 0 && vals.every(isNum); }), [rows]);
  const sorted = useMemo(() => {
    if (!sort) return body;
    const { col, dir } = sort;
    return [...body].sort((a, b) => {
      const x = a[col] ?? '', y = b[col] ?? '';
      if (x === '' || y === '') return x === y ? 0 : x === '' ? 1 : -1;
      return dir * (numeric[col] ? num(x) - num(y) : x.localeCompare(y, undefined, { numeric: true, sensitivity: 'base' }));
    });
  }, [rows, sort]);
  if (!head) return <Note>The file is empty.</Note>;
  const shown = sorted.slice(0, MAX_ROWS);
  const click = (c: number) => setSort((s) => (s?.col !== c ? { col: c, dir: 1 } : s.dir === 1 ? { col: c, dir: -1 } : null));
  return <div className="fv-table-wrap">
    <div className="fv-meta">{body.length.toLocaleString()} row{body.length === 1 ? '' : 's'} × {width} column{width === 1 ? '' : 's'}{body.length > MAX_ROWS ? ` · showing the first ${MAX_ROWS.toLocaleString()}` : ''}{sort ? ' · sorted' : ''}</div>
    <div className="fv-table-scroll">
      <table className="fv-table">
        <thead><tr><th className="rn">#</th>{Array.from({ length: width }, (_, c) => <th key={c} className={numeric[c] ? 'num' : ''} onClick={() => click(c)} title="Sort">
          <span>{head[c] ?? ''}</span>{sort?.col === c && (sort.dir === 1 ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}</th>)}</tr></thead>
        <tbody>{shown.map((r, i) => <tr key={i}><td className="rn">{i + 1}</td>{Array.from({ length: width }, (_, c) => <td key={c} className={numeric[c] ? 'num' : ''}>{r[c] ?? ''}</td>)}</tr>)}</tbody>
      </table>
    </div>
  </div>;
}

/* ------------------------------------------------------------------ JSON */
function JsonPreview({ text, path }: { text: string; path: string }) {
  const parsed = useMemo(() => { try { return { v: JSON.parse(text) }; } catch (e) { return { err: (e as Error).message }; } }, [text]);
  if ('err' in parsed) return <><Note>Not valid JSON ({parsed.err}); here is its text.</Note><Source path={path} content={text} /></>;
  const v = parsed.v;
  // a list of flat records reads best as a table
  if (Array.isArray(v) && v.length && v.every(isFlatRecord)) return <RecordsTable records={v} />;
  return <div className="jt"><JsonNode v={v} depth={0} /></div>;
}
function JsonlPreview({ text, path }: { text: string; path: string }) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const parsed = useMemo(() => lines.map((l) => { try { return JSON.parse(l); } catch { return undefined; } }), [text]);
  const bad = parsed.filter((p) => p === undefined).length;
  if (bad === lines.length) return <><Note>No line is valid JSON; here is its text.</Note><Source path={path} content={text} /></>;
  const good = parsed.filter((p) => p !== undefined);
  return <>{bad > 0 && <Note>{bad} of {lines.length} lines aren't valid JSON and are left out.</Note>}
    {good.every(isFlatRecord) ? <RecordsTable records={good} /> : <div className="jt"><JsonNode v={good} depth={0} /></div>}</>;
}
const isFlatRecord = (r: unknown) => !!r && typeof r === 'object' && !Array.isArray(r) && Object.values(r as object).every((x) => x === null || typeof x !== 'object');
function RecordsTable({ records }: { records: Record<string, unknown>[] }) {
  const cols = [...new Set(records.flatMap((r) => Object.keys(r)))];
  const cell = (x: unknown) => (x === null || x === undefined ? '' : String(x));
  return <TablePreview rows={[cols, ...records.map((r) => cols.map((c) => cell(r[c])))]} />;
}

function JsonNode({ v, depth, name }: { v: unknown; depth: number; name?: string }) {
  const container = v !== null && typeof v === 'object';
  const [open, setOpen] = useState(depth < 2);
  const label = name !== undefined && <span className="jt-key">{name}: </span>;
  if (!container) return <div className="jt-row" style={{ paddingLeft: depth * 16 + 18 }}>{label}<JsonLeaf v={v} /></div>;
  const entries: [string, unknown][] = Array.isArray(v) ? v.map((x, i) => [String(i), x]) : Object.entries(v as object);
  const [o, c] = Array.isArray(v) ? ['[', ']'] : ['{', '}'];
  return <>
    <div className="jt-row click" style={{ paddingLeft: depth * 16 }} onClick={() => setOpen(!open)}>
      {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}{label}<span className="jt-punct">{o}</span>
      {!open && <span className="jt-sum">{entries.length} {Array.isArray(v) ? (entries.length === 1 ? 'item' : 'items') : (entries.length === 1 ? 'key' : 'keys')}</span>}
      {!open && <span className="jt-punct">{c}</span>}
    </div>
    {open && <>{entries.slice(0, 500).map(([k, x]) => <JsonNode key={k} v={x} depth={depth + 1} name={Array.isArray(v) ? undefined : k} />)}
      {entries.length > 500 && <div className="jt-row muted small" style={{ paddingLeft: (depth + 1) * 16 + 18 }}>… {entries.length - 500} more</div>}
      <div className="jt-row" style={{ paddingLeft: depth * 16 + 18 }}><span className="jt-punct">{c}</span></div></>}
  </>;
}
function JsonLeaf({ v }: { v: unknown }) {
  if (v === null) return <span className="jt-null">null</span>;
  if (typeof v === 'string') return <span className="jt-str">"{v}"</span>;
  if (typeof v === 'number') return <span className="jt-num">{v}</span>;
  if (typeof v === 'boolean') return <span className="jt-bool">{String(v)}</span>;
  return <span>{String(v)}</span>;
}

/* ------------------------------------------------------------------ Mermaid (loaded only when a diagram is opened) */
let mermaidLoad: Promise<any> | null = null;
let mermaidTheme = '';
function MermaidPreview({ code, path }: { code: string; path: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [err, setErr] = useState('');
  const theme = document.documentElement.dataset.theme === 'light' ? 'default' : 'dark';
  useEffect(() => {
    let live = true;
    setErr('');
    (mermaidLoad ??= import('mermaid').then((m) => m.default)).then(async (mermaid) => {
      if (mermaidTheme !== theme) { mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme, fontFamily: 'Cantarell, sans-serif' }); mermaidTheme = theme; }
      const { svg } = await mermaid.render(`mmd-${Math.random().toString(36).slice(2)}`, code);
      if (live && ref.current) ref.current.innerHTML = svg;
    }).catch((e: unknown) => { if (live) setErr(String((e as Error)?.message ?? e).split('\n')[0]); });
    return () => { live = false; };
  }, [code, theme]);
  if (err) return <><Note>The diagram couldn't be drawn: {err}</Note><Source path={path} content={code} /></>;
  return <div className="fv-mermaid" ref={ref}><span className="muted small">Drawing the diagram…</span></div>;
}
