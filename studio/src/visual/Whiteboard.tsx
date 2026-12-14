// An editable whiteboard (Excalidraw) in the chat. Pingu seeds it with sticky-note columns, a Mermaid diagram
// (converted to shapes you can move) or Excalidraw elements; the person edits it in place, opens it full screen,
// exports PNG or SVG, and saves it to the conversation as an .excalidraw file that Pingu can read next turn.
// Excalidraw is large: it is loaded only when a whiteboard is shown.
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Download, Maximize2, Minimize2, Save } from 'lucide-react';
import { api } from '../api';
import { useMode, download, fileName } from './Chart';
import type { Whiteboard } from '@lib/visual-spec';

// fonts are served with Studio (vite.config.ts copies them into the build and serves them in development),
// so whiteboards work offline and in the desktop app
(window as any).EXCALIDRAW_ASSET_PATH = `${location.origin}/excalidraw/`;

const Excalidraw = lazy(async () => {
  await import('@excalidraw/excalidraw/index.css');
  const m = await import('@excalidraw/excalidraw');
  return { default: m.Excalidraw };
});

const STICKY = ['#fff3bf', '#d3f9d8', '#d0ebff', '#ffd8e8', '#e5dbff', '#ffe8cc'];

/** The board's starting elements, as Excalidraw elements. */
async function seed(b: Whiteboard): Promise<{ elements: any[]; files?: any }> {
  const ex = await import('@excalidraw/excalidraw');
  if (b.kind === 'elements') {
    const full = b.elements.every((e: any) => e && typeof e === 'object' && 'seed' in e && 'version' in e);
    return { elements: full ? ex.restoreElements(b.elements as any, null) : ex.convertToExcalidrawElements(b.elements as any, { regenerateIds: false }), files: b.files };
  }
  if (b.kind === 'mermaid') {
    // shapes you can move, for the kinds the converter knows (flowcharts, sequences, classes, ER, states)
    const { parseMermaidToExcalidraw } = await import('@excalidraw/mermaid-to-excalidraw');
    const r = await parseMermaidToExcalidraw(b.mermaid, { themeVariables: { fontSize: '16px' } } as any).catch(() => null);
    const asImage = !r || !r.elements.length || (r.elements.length === 1 && r.elements[0].type === 'image');
    if (!asImage) return { elements: ex.convertToExcalidrawElements(r!.elements as any, { regenerateIds: true }), files: r!.files };
    // anything else (architecture, C4, timelines, or a flowchart it can't take apart) goes on the board as a picture
    // of the diagram, drawn by Studio's Mermaid: the converter's own picture is HTML inside SVG, which browsers
    // refuse to load as an image when a label has a line break
    const { renderMermaid, svgDataUrl } = await import('./mermaid');
    const img = svgDataUrl(await renderMermaid(b.mermaid, 'light'));
    const id = `mermaid-${Date.now().toString(36)}`;
    return {
      elements: ex.convertToExcalidrawElements([{ type: 'image', x: 0, y: 0, width: img.width, height: img.height, fileId: id, status: 'saved' } as any]),
      files: { [id]: { id, mimeType: 'image/svg+xml', dataURL: img.dataURL, created: Date.now() } },
    };
  }
  // sticky notes in columns: a heading per column, notes stacked under it
  const W = 220; const H = 96; const GAP = 20; const sk: any[] = [];
  const top = b.title ? 60 : 0;
  if (b.title) sk.push({ type: 'text', x: 0, y: 0, text: b.title, fontSize: 28, strokeColor: '#1e1e1e' });
  b.columns.forEach(([name, notes], c) => {
    const x = c * (W + GAP * 2);
    if (name) sk.push({ type: 'text', x, y: top, text: name, fontSize: 20, strokeColor: '#1e1e1e' });
    notes.forEach((t, i) => sk.push({ type: 'rectangle', x, y: top + 40 + i * (H + GAP), width: W, height: H, backgroundColor: STICKY[c % STICKY.length],
      fillStyle: 'solid', strokeColor: '#868e96', strokeWidth: 1, roundness: { type: 3 }, label: { text: t.length > 140 ? `${t.slice(0, 139)}…` : t, fontSize: 16, strokeColor: '#1e1e1e' } }));
  });
  return { elements: ex.convertToExcalidrawElements(sk) };
}

export function WhiteboardView({ board, threadId }: { board: Whiteboard; threadId?: string }) {
  const mode = useMode();
  const [init, setInit] = useState<{ elements: any[]; files?: any } | null>(null);
  const [err, setErr] = useState('');
  const [full, setFull] = useState(false);
  const [saved, setSaved] = useState('');
  const apiRef = useRef<any>(null);

  useEffect(() => {
    let live = true;
    seed(board).then((s) => { if (live) setInit(s); }).catch((e) => { if (live) setErr(String(e?.message ?? e).split('\n')[0]); });
    return () => { live = false; };
  }, [board]);
  useEffect(() => {
    if (!full) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setFull(false); };
    addEventListener('keydown', esc);
    return () => removeEventListener('keydown', esc);
  }, [full]);

  // text is measured when the elements are made, before Excalidraw's hand-drawn fonts arrive: measure it again once
  // they have, then fit the board in view
  const ready = async (a: any) => {
    if (apiRef.current === a || !a) return;
    apiRef.current = a;
    const ex = await import('@excalidraw/excalidraw');
    await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1500))]);
    await new Promise((r) => setTimeout(r, 250));
    const els = a.getSceneElements();
    if (els.length) a.updateScene({ elements: ex.restoreElements(els, null, { refreshDimensions: true, repairBindings: true }) });
    a.scrollToContent(undefined, { fitToViewport: true, viewportZoomFactor: 0.8, animate: false });
    a.setActiveTool?.({ type: 'selection' });
  };
  const scene = () => { const a = apiRef.current; return a ? { elements: a.getSceneElements(), appState: a.getAppState(), files: a.getFiles() } : null; };
  const exportAs = async (kind: 'png' | 'svg') => {
    const s = scene(); if (!s) return;
    const ex = await import('@excalidraw/excalidraw');
    const opts = { elements: s.elements, appState: { ...s.appState, exportBackground: true, exportWithDarkMode: mode === 'dark' }, files: s.files };
    if (kind === 'png') {
      const blob = await ex.exportToBlob({ ...opts, mimeType: 'image/png', exportPadding: 24 } as any);
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = fileName(board.title ?? 'whiteboard', 'png'); a.click();
    } else {
      const svg = await ex.exportToSvg({ ...opts, exportPadding: 24 } as any);
      download(fileName(board.title ?? 'whiteboard', 'svg'), new XMLSerializer().serializeToString(svg), 'image/svg+xml');
    }
  };
  const save = async () => {
    const s = scene(); if (!s || !threadId) return;
    const ex = await import('@excalidraw/excalidraw');
    const json = ex.serializeAsJSON(s.elements, s.appState, s.files, 'local');
    const name = fileName(board.title ?? 'whiteboard', 'excalidraw');
    try { const r = await api.upload(threadId, new File([json], name, { type: 'application/json' })); setSaved(r.path); }
    catch (e: any) { setSaved(`not saved: ${e?.message ?? e}`); }
  };

  if (err) return <div className="viz viz-error">The whiteboard couldn't be drawn: {err}</div>;
  return <div className={`viz viz-board ${full ? 'full' : ''}`}>
    <div className="viz-head">
      <div className="viz-titles"><div className="viz-title">{board.title ?? 'Whiteboard'}</div><div className="viz-sub">{saved ? (saved.startsWith('not') ? saved : `Saved to ${saved}: Pingu can read it`) : 'Drag, draw and edit here'}</div></div>
      <div className="viz-tools">
        {threadId && <button className="icon-btn" title="Save to this conversation, as an .excalidraw file Pingu can read" onClick={() => void save()}><Save size={14} /><span className="viz-ext">Save</span></button>}
        <button className="icon-btn" title="Download as PNG" onClick={() => void exportAs('png')}><Download size={14} /><span className="viz-ext">PNG</span></button>
        <button className="icon-btn" title="Download as SVG" onClick={() => void exportAs('svg')}><Download size={14} /><span className="viz-ext">SVG</span></button>
        <button className="icon-btn" title={full ? 'Back to the chat (Esc)' : 'Full screen'} onClick={() => setFull(!full)}>{full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>
      </div>
    </div>
    <div className="viz-canvas">
      {!init ? <div className="viz-wait">Setting up the whiteboard…</div>
        : <Suspense fallback={<div className="viz-wait">Loading the whiteboard…</div>}>
          <Excalidraw excalidrawAPI={(a: any) => void ready(a)} theme={mode}
            initialData={{ elements: init.elements, files: init.files, appState: { viewBackgroundColor: '#ffffff' }   /* Excalidraw's dark theme inverts the canvas */, scrollToContent: true }}
            UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false, export: false, saveAsImage: false } }} />
        </Suspense>}
    </div>
  </div>;
}
