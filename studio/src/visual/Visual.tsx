// A visual block in an answer: ```chart, ```dashboard, ```whiteboard or ```mermaid drawn in place. While the answer
// is still streaming, an unfinished block waits ("Drawing…"); a finished one that can't be drawn says why and shows
// its source, so nothing is lost.
import { createContext, lazy, Suspense, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Code2, Download, PenTool } from 'lucide-react';
import { ChartView, DashboardView, download, fileName, useMode } from './Chart';
import { renderMermaid } from './mermaid';
import { parseVisual, type VisualLang, type Whiteboard } from './spec';

const WhiteboardView = lazy(() => import('./Whiteboard').then((m) => ({ default: m.WhiteboardView })));

/** Where blocks are drawn: the conversation (to save whiteboards to) and whether the text is still streaming. */
export const VisualContext = createContext<{ threadId?: string; live?: boolean }>({});

export function VisualBlock({ lang, code, fallback }: { lang: VisualLang; code: string; fallback: React.ReactNode }) {
  const { threadId, live } = useContext(VisualContext);
  if (lang === 'mermaid') return <MermaidBlock code={code} threadId={threadId} live={live} fallback={fallback} />;
  return <JsonBlock lang={lang} code={code} threadId={threadId} live={live} fallback={fallback} />;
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
  const ref = useRef<HTMLDivElement>(null);
  const [svg, setSvg] = useState('');
  const [err, setErr] = useState('');
  const [source, setSource] = useState(false);
  const [board, setBoard] = useState(false);
  const title = /^\s*title:?\s*(.+)$/m.exec(code)?.[1]?.trim() ?? /^\s*---[\s\S]*?title:\s*(.+)$/m.exec(code)?.[1]?.trim();
  useEffect(() => {
    if (live) return;
    let on = true; setErr('');
    renderMermaid(code, mode).then((s) => { if (on) setSvg(s); }).catch((e: unknown) => { if (on) setErr(String((e as Error)?.message ?? e).split('\n')[0]); });
    return () => { on = false; };
  }, [code, mode, live]);
  // the SVG comes from Mermaid in strict mode (no scripts or HTML labels); it is set as markup to keep its styles
  useEffect(() => { if (ref.current && svg) ref.current.innerHTML = svg; }, [svg, source]);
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
    {source ? fallback : <div className="viz-svg" ref={ref}>{!svg && <span className="muted small">Drawing the diagram…</span>}</div>}
    {board && <Suspense fallback={<Wait what="whiteboard" />}><WhiteboardView board={{ kind: 'mermaid', title, mermaid: code }} threadId={threadId} /></Suspense>}
  </div>;
}
