/**
 * Checking an answer's visual blocks (```chart, ```dashboard, ```whiteboard, ```mermaid) before it is accepted, the
 * way the chat will read them: a block that can't be drawn goes back to the agent with what is wrong, like a failed
 * output check, instead of reaching the person as an error box.
 *
 * Charts, dashboards and whiteboards are checked with the chat's own reader (visual-spec.ts). Mermaid is parsed by
 * Mermaid itself (a dependency for this; the desktop app ships only its core build). If it can't be loaded, Mermaid
 * blocks pass unchecked rather than failing answers. A block that points to a file ({"src": "work/dashboard.json"}) is checked against that file.
 */
import { isVisualLang, parseVisual, repairMermaid, srcOf, type VisualLang } from './visual-spec.js';

export interface VisualBlock { lang: VisualLang; code: string; index: number; line: number }

/** The visual blocks in Markdown text, in order. */
export function visualBlocks(text: string): VisualBlock[] {
  const out: VisualBlock[] = [];
  const re = /^([ \t]*)(`{3,}|~{3,})[ \t]*([A-Za-z-]+)[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*$/gm;
  let m: RegExpExecArray | null; let n = 0;
  while ((m = re.exec(text))) {
    const lang = m[3].toLowerCase();
    if (!isVisualLang(lang)) continue;
    out.push({ lang, code: m[4], index: ++n, line: text.slice(0, m.index).split('\n').length });
  }
  return out;
}

// Mermaid's parser runs in Node; only its HTML sanitizer needs a browser, and parsing sanitizes nothing it keeps
let mermaidLoad: Promise<any | null> | null = null;
async function mermaid(): Promise<any | null> {
  return mermaidLoad ??= (async () => {
    try {
      const purify: any = (await import('dompurify' as string)).default;
      for (const k of ['addHook', 'removeHook', 'removeHooks', 'removeAllHooks', 'setConfig', 'clearConfig']) purify[k] ??= () => {};
      if (!purify.isSupported) purify.sanitize = (s: unknown) => String(s);
      const m = (await import('mermaid' as string)).default;
      m.initialize({ startOnLoad: false, securityLevel: 'strict' });
      return m;
    } catch { return null; }
  })();
}

const HINTS: [RegExp, string][] = [
  [/No diagram type detected/i, 'start with the diagram type on the first line: flowchart TB, sequenceDiagram, classDiagram, stateDiagram-v2, erDiagram, architecture-beta, gantt, timeline, C4Context'],
  [/Expecting 'SQE'|Expecting 'PE'|Expecting '.*?(SQE|PE|DIAMOND_STOP)/, 'a node label is not closed, or it has brackets, quotes or symbols inside: put the label in double quotes, like A["Label (with) symbols"]'],
  [/Expecting [^\n]*'end'|got 'EOF'|unexpected end/i, 'check that every subgraph, alt, opt, loop, par, critical and rect has its own end'],
];

/** Problems with one block, in words the agent can act on; [] when it draws. */
export async function checkVisualBlock(b: VisualBlock, readFile?: (src: string) => Promise<string | undefined>): Promise<string[]> {
  const where = `${b.lang} block ${b.index} (answer line ${b.line})`;
  if (b.lang === 'mermaid') {
    const m = await mermaid();
    if (!m) return [];
    try { await m.parse(repairMermaid(b.code)); return []; } catch (e: any) {
      const msg = String(e?.message ?? e).split('\n');
      const lineNo = /line (\d+)/i.exec(msg[0])?.[1];
      // Mermaid counts a line past the end when the input stops short (an unclosed label or block): show the last one
      const lines = b.code.replace(/\s+$/, '').split('\n');
      const bad = lineNo ? lines[Math.min(Number(lineNo), lines.length) - 1]?.trim() : undefined;
      const hint = HINTS.find(([re]) => re.test(msg.join(' ')))?.[1];
      return [`${where}: Mermaid can't draw it: ${msg[0]}${bad ? ` at "${bad.slice(0, 160)}"` : ''}${msg[1] ? ` (${msg.slice(1, 3).join(' ').trim()})` : ''}${hint ? `. Hint: ${hint}` : ''}`];
    }
  }
  const ref = srcOf(b.lang, b.code);
  let code = b.code;
  if (ref) {
    if (!readFile) return [];
    const content = await readFile(ref.src);
    if (content === undefined) return [`${where}: it points to ${ref.src}, but the conversation has no such file: save it first (filekit with a .json path), or put the spec in the block`];
    code = content;
    if (Object.keys(ref.extra).length) { try { code = JSON.stringify({ ...JSON.parse(content), ...ref.extra }); } catch { /* reported below */ } }
  }
  const r = parseVisual(b.lang as any, code);
  return r.ok ? [] : [`${where}${ref ? ` (from ${ref.src})` : ''}: ${r.error}`];
}

/** Problems with every visual block in an answer. */
export async function checkVisuals(text: string, readFile?: (src: string) => Promise<string | undefined>): Promise<string[]> {
  const out: string[] = [];
  for (const b of visualBlocks(text).slice(0, 20)) out.push(...await checkVisualBlock(b, readFile));
  return out;
}

/** The answer's text: a string, or the prose field of a structured answer. */
export function answerTextOf(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object') {
    const o = output as Record<string, unknown>;
    return ['answer', 'reply', 'text', 'message', 'summary', 'response', 'result'].map((k) => o[k]).filter((v): v is string => typeof v === 'string').join('\n\n');
  }
  return '';
}
