import { readDocx, readPptx, readXlsx, type DocBlock, type Slide } from '../office';
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Braces, ChevronDown, ChevronRight, FileArchive, FileCode2, FileText, Globe, Image as ImageIcon, Table2, Workflow } from 'lucide-react';
import { CodeBlock, Markdown, langOfPath } from '../rich';
import { renderMermaid, topDown } from '../visual/mermaid';
import { DiagramView } from '../visual/Diagram';
import { repairMermaid, toWhiteboard } from '@lib/visual-spec';
import { errorMessage } from '@lib/errors';

const WhiteboardView = lazy(() => import('../visual/Whiteboard').then((m) => ({ default: m.WhiteboardView })));

/** What a file is, from its name (and, for images saved as text, its content). */
export type FileKind = 'markdown' | 'html' | 'svg' | 'csv' | 'tsv' | 'json' | 'jsonl' | 'mermaid' | 'whiteboard' | 'image' | 'pdf' | 'binary' | 'code' | 'text';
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
  if (ext === 'excalidraw') return 'whiteboard';
  if (IMG_EXT.includes(ext) || /^data:image\//.test(content.slice(0, 20))) return 'image';
  return langOfPath(path) && langOfPath(path) !== 'plaintext' ? 'code' : 'text';
}
/** Kinds with a preview besides their source. */
export const hasPreview = (k: FileKind) => !['code', 'text', 'binary'].includes(k);
/** Kinds whose content is bytes: no source view, no copying as text. */
export const isBinaryKind = (k: FileKind, encoding?: string) => k === 'pdf' || k === 'binary' || encoding === 'base64';

export function FileIcon({ kind, size = 18 }: { kind: FileKind; size?: number }) {
  const I = { markdown: FileText, html: Globe, svg: ImageIcon, image: ImageIcon, pdf: FileText, binary: FileArchive, csv: Table2, tsv: Table2, json: Braces, jsonl: Braces, mermaid: Workflow, whiteboard: Workflow, code: FileCode2, text: FileText }[kind];
  return <I size={size} />;
}

export const MIME: Record<FileKind, string> = { markdown: 'text/markdown', html: 'text/html', svg: 'image/svg+xml', csv: 'text/csv', tsv: 'text/tab-separated-values',
  json: 'application/json', jsonl: 'application/x-ndjson', mermaid: 'text/plain', whiteboard: 'application/json', image: 'application/octet-stream', pdf: 'application/pdf',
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
    case 'binary': {
      const Office = /\.xlsx$/i.test(path) ? XlsxPreview : /\.docx$/i.test(path) ? DocxPreview : /\.pptx$/i.test(path) ? PptxPreview : null;
      return Office ? <Office blob={fileBlob(path, content, encoding, kind)} path={path} bytes={bytes} /> : <BinaryCard path={path} bytes={bytes} />;
    }
    case 'markdown': return <Markdown className="answer" text={content} />;
    case 'html': return <HtmlPreview html={content} />;
    case 'svg': return <ImagePreview src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`} />;
    case 'image': return <ImagePreview src={imageSrc(path, content, encoding)} fallback={<Source path={path} content={content} />} />;
    case 'csv': case 'tsv': return <TablePreview rows={parseDelimited(content, kind === 'tsv' ? '\t' : sniffDelimiter(content))} />;
    case 'json': return <JsonPreview text={content} path={path} />;
    case 'jsonl': return <JsonlPreview text={content} path={path} />;
    case 'mermaid': return <MermaidPreview code={content} path={path} />;
    case 'whiteboard': return <BoardPreview content={content} path={path} />;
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
function DocxPreview({ blob, path, bytes }: { blob: Blob; path: string; bytes?: number }) {
  const [blocks, setBlocks] = useState<DocBlock[] | null | undefined>();
  useEffect(() => { readDocx(blob).then(setBlocks, () => setBlocks(null)); }, [blob]);
  if (blocks === undefined) return <Note>Reading the document…</Note>;
  if (!blocks?.length) return <BinaryCard path={path} bytes={bytes} />;
  return <div className="fv-md fv-office">{blocks.map((b, i) => b.kind === 'h' ? (b.level <= 1 ? <h1 key={i}>{b.text}</h1> : b.level === 2 ? <h2 key={i}>{b.text}</h2> : <h3 key={i}>{b.text}</h3>)
    : b.kind === 'li' ? <ul key={i}><li>{b.text}</li></ul> : b.kind === 'p' ? <p key={i}>{b.text}</p> : b.kind === 'table' ? <TablePreview key={i} rows={b.rows} /> : null)}</div>;
}

function PptxPreview({ blob, path, bytes }: { blob: Blob; path: string; bytes?: number }) {
  const [slides, setSlides] = useState<Slide[] | null | undefined>();
  useEffect(() => { readPptx(blob).then(setSlides, () => setSlides(null)); }, [blob]);
  if (slides === undefined) return <Note>Reading the deck…</Note>;
  if (!slides?.length) return <BinaryCard path={path} bytes={bytes} />;
  return <div className="fv-slides">{slides.map((sl, i) => <section key={i} className="fv-slide">
    <div className="fv-slide-n">{i + 1}</div>
    <h3>{sl.title || <span className="muted">(no title)</span>}</h3>
    {sl.lines.length > 0 && <ul>{sl.lines.map((l, k) => <li key={k}>{l.replace(/^[\u2022\u2013]\s*/, '')}</li>)}</ul>}
    {(sl.chart || sl.picture || sl.table) && <div className="muted">{[sl.chart && 'chart', sl.picture && 'picture', sl.table && 'table'].filter(Boolean).join(' · ')}</div>}
    {sl.notes && <div className="fv-slide-notes">Notes: {sl.notes}</div>}
  </section>)}</div>;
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
/* An .excalidraw file (a whiteboard saved from the chat, or one an agent wrote): editable, like in the chat */
function BoardPreview({ content, path }: { content: string; path: string }) {
  const board = useMemo(() => { try { const r = toWhiteboard({ ...JSON.parse(content), title: path.split('/').pop() }, content); return r.ok ? r.value : null; } catch { return null; } }, [content, path]);
  if (!board) return <><Note>This isn't a whiteboard Excalidraw can open.</Note><Source path={path} content={content} /></>;
  return <Suspense fallback={<span className="muted small">Loading the whiteboard…</span>}><WhiteboardView board={board} /></Suspense>;
}

function MermaidPreview({ code, path }: { code: string; path: string }) {
  const [svg, setSvg] = useState('');
  const [err, setErr] = useState('');
  const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  useEffect(() => {
    let live = true;
    setErr('');
    renderMermaid(topDown(repairMermaid(code)), theme).then((s) => { if (live) setSvg(s); }).catch((e: unknown) => { if (live) setErr(errorMessage(e).split('\n')[0]); });
    return () => { live = false; };
  }, [code, theme]);
  if (err) return <><Note>The diagram couldn't be drawn: {err}</Note><Source path={path} content={code} /></>;
  return svg ? <DiagramView svg={svg} maxHeight={null} /> : <span className="muted small">Drawing the diagram…</span>;
}

/**
 * Which of a run's files to show as its results: the ones the answer names (by path or file name), first and in
 * the answer's order; if it names none, the files outside work/. The rest (working files under work/, and what the
 * answer doesn't name) wait behind "Show N more files".
 */
export function resultFiles<T extends { path: string }>(files: T[], answer: string): { shown: T[]; more: T[] } {
  const work = (f: T) => f.path.startsWith('work/');
  const at = (f: T) => {
    const name = f.path.split('/').pop()!;
    const i = answer.indexOf(f.path);
    if (i >= 0) return i;
    // a bare file name counts only as a whole word (report.md, not my-report.md)
    const m = new RegExp(`(^|[^A-Za-z0-9_./-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`).exec(answer);
    return m ? m.index + m[1].length : -1;
  };
  const named = files.filter((f) => at(f) >= 0).sort((a, b) => at(a) - at(b));
  const shown = named.length ? named : files.filter((f) => !work(f)).slice(0, 6);
  return { shown, more: files.filter((f) => !shown.includes(f)) };
}
