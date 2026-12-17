import { useEffect, useState } from 'react';
import { repairMermaid } from '@lib/visual-spec';
import { errorMessage } from '@lib/errors';

// Mermaid loads only when a diagram is drawn: it and its layout engines are large.
let load: Promise<any> | null = null;
let themed = '';
let n = 0;
let queue: Promise<unknown> = Promise.resolve();

/** A diagram as a model or a person wrote it, repaired and laid out top-down, ready to draw. */
export const drawable = (code: string): string => topDown(repairMermaid(code));

/** A diagram as a model or a person wrote it, drawn top-down as SVG; or the first line of why it couldn't be. Nothing while `skip`. */
export function useMermaidSvg(code: string, mode: 'light' | 'dark', skip = false): { svg: string; err: string } {
  const [svg, setSvg] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => {
    if (skip) return;
    let live = true;
    setErr('');
    renderMermaid(drawable(code), mode).then((s) => { if (live) setSvg(s); }).catch((e: unknown) => { if (live) setErr(errorMessage(e).split('\n')[0]); });
    return () => { live = false; };
  }, [code, mode, skip]);
  return { svg, err };
}

/** Labels are SVG text, not HTML, so the SVG is valid XML and works as an image. One render at a time: Mermaid's theme is global. */
export function renderMermaid(code: string, mode: 'light' | 'dark'): Promise<string> {
  const run = queue.then(async () => {
    const mermaid = await (load ??= import('mermaid').then((m) => m.default));
    const theme = mode === 'light' ? 'default' : 'dark';
    if (themed !== theme) {
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme, fontFamily: 'Cantarell, sans-serif',
        htmlLabels: false, flowchart: { htmlLabels: false }, architecture: { iconSize: 48 } });
      themed = theme;
    }
    const { svg } = await mermaid.render(`mmd-${Date.now().toString(36)}-${n++}`, code);
    return svg as string;
  });
  queue = run.catch(() => undefined);
  return run;
}

/** From the viewBox: Mermaid sets width 100% and a max-width instead of a size. */
export function svgSize(svg: string): { width: number; height: number } | null {
  const vb = /viewBox="\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*"/.exec(svg);
  if (vb) return { width: Number(vb[1]), height: Number(vb[2]) };
  const w = /\swidth="([\d.]+)(px)?"/.exec(svg); const h = /\sheight="([\d.]+)(px)?"/.exec(svg);
  return w && h ? { width: Number(w[1]), height: Number(h[1]) } : null;
}

/** An <img> loads SVG only if it parses as XML: HTML inside it (an unclosed <br> in a label) makes a broken image. */
export function svgDataUrl(svg: string): { dataURL: string; width: number; height: number } {
  let doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  if (doc.querySelector('parsererror')) {   // not XML: let the HTML parser repair it, then write it out as XML
    const html = new DOMParser().parseFromString(`<body>${svg}</body>`, 'text/html');
    const el = html.querySelector('svg');
    doc = new DOMParser().parseFromString(el ? new XMLSerializer().serializeToString(el) : '<svg xmlns="http://www.w3.org/2000/svg"/>', 'image/svg+xml');
  }
  const root = doc.documentElement;
  const size = svgSize(new XMLSerializer().serializeToString(root)) ?? { width: 800, height: 600 };
  root.setAttribute('width', String(size.width)); root.setAttribute('height', String(size.height));
  root.removeAttribute('style');
  if (!root.getAttribute('xmlns')) root.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  const xml = new XMLSerializer().serializeToString(root);
  return { dataURL: `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(xml)))}`, ...size };
}

/** Left-to-right diagrams turned top to bottom, so they grow down the chat's column instead of sideways. */
export function topDown(code: string): string {
  const lines = code.split('\n');
  const head = lines.findIndex((l) => /^\s*(flowchart|graph|stateDiagram|classDiagram|sequenceDiagram|erDiagram|architecture|C4|gantt|timeline|mindmap|journey|pie|xychart|quadrantChart|gitGraph|block|sankey|packet|kanban|requirementDiagram)\b/.test(l));
  if (head < 0) return code;
  const kind = /^\s*(flowchart|graph|stateDiagram(?:-v2)?|classDiagram(?:-v2)?)\b/.exec(lines[head])?.[1];
  if (!kind) return code;
  return lines.map((l, i) => {
    if (i === head) return l.replace(/^(\s*(?:flowchart|graph)\s+)(LR|RL)\b/, '$1TB');
    return l.replace(/^(\s*direction\s+)(LR|RL)\b/, '$1TB');
  }).join('\n');
}
