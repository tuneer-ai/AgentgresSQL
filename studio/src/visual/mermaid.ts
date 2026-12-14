// Mermaid, loaded only when a diagram is drawn (it and its layout engines are large), themed with Studio.
let load: Promise<any> | null = null;
let themed = '';
let n = 0;

/** Draw a Mermaid diagram as SVG text (securityLevel strict: no scripts, no HTML labels, links sanitized). */
export async function renderMermaid(code: string, mode: 'light' | 'dark'): Promise<string> {
  const mermaid = await (load ??= import('mermaid').then((m) => m.default));
  const theme = mode === 'light' ? 'default' : 'dark';
  if (themed !== theme) {
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme, fontFamily: 'Cantarell, sans-serif',
      flowchart: { htmlLabels: false }, architecture: { iconSize: 48 } });
    themed = theme;
  }
  const { svg } = await mermaid.render(`mmd-${Date.now().toString(36)}-${n++}`, code);
  return svg;
}
