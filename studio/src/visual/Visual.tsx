// A visual block in an answer: ```chart, ```dashboard, ```whiteboard or ```mermaid drawn in place. While the answer
// is still streaming, an unfinished block waits ("Drawing…"); a finished one that can't be drawn says why and shows
// its source, so nothing is lost.
import { createContext, lazy, Suspense, useContext, useEffect, useMemo, useState } from 'react';
import { Code2, Download, PenTool } from 'lucide-react';
import { ChartView, DashboardView, download, fileName, useMode } from './Chart';
import { renderMermaid, topDown } from './mermaid';
import { DiagramView } from './Diagram';
import { api } from '../api';
import { findSrc, parseVisual, repairMermaid, srcOf, type VisualLang, type Whiteboard } from '@lib/visual-spec';

const WhiteboardView = lazy(() => import('./Whiteboard').then((m) => ({ default: m.WhiteboardView })));

/**
 * Where blocks are drawn: the conversation (to save whiteboards to), the run whose answer it is (its files hold the
 * specs that blocks point to with src), and whether the text is still streaming.
 */
export const VisualContext = createContext<{ threadId?: string; runId?: string; live?: boolean }>({});

export function VisualBlock({ lang, code, fallback }: { lang: VisualLang; code: string; fallback: React.ReactNode }) {
  const { threadId, runId, live } = useContext(VisualContext);
  if (lang === 'mermaid') return <MermaidBlock code={code} threadId={threadId} live={live} fallback={fallback} />;
  const ref = srcOf(lang, code);
  if (ref) return <SrcBlock lang={lang} src={ref.src} extra={ref.extra} runId={runId} threadId={threadId} live={live} fallback={fallback} />;
  return <JsonBlock lang={lang} code={code} threadId={threadId} live={live} fallback={fallback} />;
}

// runs' files, fetched once per run for all the blocks in its answer
const filesOf = new Map<string, Promise<{ path: string; content: string; truncated?: boolean }[]>>();

/** A block whose spec is a file the run wrote ({"src": "work/dashboard.json"}). */
function SrcBlock({ lang, src, extra, runId, threadId, live, fallback }: { lang: Exclude<VisualLang, 'mermaid'>; src: string; extra: Record<string, unknown>;
  runId?: string; threadId?: string; live?: boolean; fallback: React.ReactNode }) {
  const [state, setState] = useState<{ code?: string; error?: string }>({});
  useEffect(() => {
    if (live || !runId) return;
    let on = true;
    if (!filesOf.has(runId)) filesOf.set(runId, api.q('run_files', { id: runId }).catch((e) => { filesOf.delete(runId); throw e; }));
    filesOf.get(runId)!.then((files) => {
      const f = findSrc(files, src);
      if (!on) return;
      if (!f) setState({ error: `there is no file ${src} in this conversation` });
      else if (f.truncated) setState({ error: `${f.path} is too large to draw here` });
      else {
        // the block's own keys (a title, say) override the file's
        let code = f.content;
        if (Object.keys(extra).length) { try { code = JSON.stringify({ ...JSON.parse(f.content), ...extra }); } catch { /* the parse error is reported below */ } }
        setState({ code });
      }
    }).catch((e) => { if (on) setState({ error: String(e?.message ?? e) }); });
    return () => { on = false; };
  }, [runId, src, live, JSON.stringify(extra)]);
  if (live) return <Wait what={lang} />;
  if (!runId) return <Problem what={lang} error={`its data is in ${src}, which can only be read in its conversation`} fallback={fallback} />;
  if (state.error) return <Problem what={lang} error={state.error} fallback={fallback} />;
  if (state.code === undefined) return <Wait what={lang} />;
  return <JsonBlock lang={lang} code={state.code} threadId={threadId} fallback={fallback} />;
}

function Problem({ what, error, fallback }: { what: string; error: string; fallback: React.ReactNode }) {
  return <div className="viz viz-error"><div className="small">The {what} couldn't be drawn: {error}</div>{fallback}</div>;
}
const Wait = ({ what }: { what: string }) => <div className="viz viz-wait-box"><span className="muted small">Drawing the {what}…</span></div>;

function JsonBlock({ lang, code, threadId, live, fallback }: { lang: Exclude<VisualLang, 'mermaid'>; code: string; threadId?: string; live?: boolean; fallback: React.ReactNode }) {
  const parsed = useMemo(() => parseVisual(lang as any, code) as ReturnType<typeof parseVisual> & { value?: any }, [lang, code]);
  if (!parsed.ok) return live ? <Wait what={lang} /> : <Problem what={lang} error={parsed.error} fallback={fallback} />;
  if (live && lang === 'whiteboard') return <Wait what="whiteboard" />;   // don't build a canvas for every streamed token
  if (lang === 'chart') return <ChartView chart={parsed.value as any} />;
  if (lang === 'dashboard') return <DashboardView d={parsed.value as any} />;
  return <Suspense fallback={<Wait what="whiteboard" />}><WhiteboardView board={parsed.value as unknown as Whiteboard} threadId={threadId} /></Suspense>;
}

function MermaidBlock({ code, threadId, live, fallback }: { code: string; threadId?: string; live?: boolean; fallback: React.ReactNode }) {
  const mode = useMode();
  const [svg, setSvg] = useState('');
  const [err, setErr] = useState('');
  const [source, setSource] = useState(false);
  const [board, setBoard] = useState(false);
  const title = /^\s*title:?\s*(.+)$/m.exec(code)?.[1]?.trim() ?? /^\s*---[\s\S]*?title:\s*(.+)$/m.exec(code)?.[1]?.trim();
  useEffect(() => {
    if (live) return;
    let on = true; setErr('');
    renderMermaid(topDown(repairMermaid(code)), mode).then((s) => { if (on) setSvg(s); }).catch((e: unknown) => { if (on) setErr(String((e as Error)?.message ?? e).split('\n')[0]); });
    return () => { on = false; };
  }, [code, mode, live]);
  if (live) return <Wait what="diagram" />;
  if (err) return <Problem what="diagram" error={err} fallback={fallback} />;
  return <div className="viz viz-mermaid">
    <div className="viz-head">
      <div className="viz-titles"><div className="viz-title">{title ?? 'Diagram'}</div></div>
      <div className="viz-tools">
        <button className="icon-btn" title={source ? 'Show the diagram' : 'Show the Mermaid source'} onClick={() => setSource(!source)}><Code2 size={14} /></button>
        <button className="icon-btn" title="Download as SVG" onClick={() => download(fileName(title ?? 'diagram', 'svg'), svg, 'image/svg+xml')} disabled={!svg}><Download size={14} /><span className="viz-ext">SVG</span></button>
        <button className="icon-btn" title="Open on an editable whiteboard" onClick={() => setBoard(!board)}><PenTool size={14} /><span className="viz-ext">{board ? 'Close board' : 'Whiteboard'}</span></button>
      </div>
    </div>
    {source ? fallback : svg ? <DiagramView svg={svg} maxHeight={null} /> : <div className="viz-svg"><span className="muted small">Drawing the diagram…</span></div>}
    {board && <Suspense fallback={<Wait what="whiteboard" />}><WhiteboardView board={{ kind: 'mermaid', title, mermaid: topDown(repairMermaid(code)) }} threadId={threadId} /></Suspense>}
  </div>;
}
