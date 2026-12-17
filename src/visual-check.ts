// A block that can't be drawn goes back to the agent like a failed output check, instead of reaching the person as an
// error box. Blocks are read with the chat's own reader, and Mermaid with Mermaid's parser.
import { isVisualLang, mergeSrc, parseVisual, repairMermaid, srcOf, type VisualLang } from './visual-spec.js';
import { errorMessage } from './errors.js';

export interface VisualBlock { lang: VisualLang; code: string; index: number; line: number }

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

// Mermaid's parser runs in Node; only its HTML sanitizer needs a browser, and parsing keeps nothing it would sanitize.
// Both load lazily: Mermaid is large and most answers have no diagram.
let mermaidLoad: Promise<any> | null = null;
function mermaid(): Promise<any> {
  return mermaidLoad ??= (async () => {
    const purify: any = (await import('dompurify')).default;
    for (const k of ['addHook', 'removeHook', 'removeHooks', 'removeAllHooks', 'setConfig', 'clearConfig']) purify[k] ??= () => {};
    if (!purify.isSupported) purify.sanitize = (s: unknown) => String(s);
    const m = (await import('mermaid')).default;
    m.initialize({ startOnLoad: false, securityLevel: 'strict' });
    return m;
  })();
}

const HINTS: [RegExp, string][] = [
  [/No diagram type detected/i, 'start with the diagram type on the first line: flowchart TB, sequenceDiagram, classDiagram, stateDiagram-v2, erDiagram, architecture-beta, gantt, timeline, C4Context'],
  [/Expecting 'SQE'|Expecting 'PE'|Expecting '.*?(SQE|PE|DIAMOND_STOP)/, 'a node label is not closed, or it has brackets, quotes or symbols inside: put the label in double quotes, like A["Label (with) symbols"]'],
  [/Expecting [^\n]*'end'|got 'EOF'|unexpected end/i, 'check that every subgraph, alt, opt, loop, par, critical and rect has its own end'],
];

/** In words the agent can act on; [] when it draws. */
export async function checkVisualBlock(b: VisualBlock, readFile?: (src: string) => Promise<string | undefined>): Promise<string[]> {
  const where = `${b.lang} block ${b.index} (answer line ${b.line})`;
  if (b.lang === 'mermaid') {
    const m = await mermaid();
    try { await m.parse(repairMermaid(b.code)); return []; } catch (e: any) {
      const msg = errorMessage(e).split('\n');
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
    code = mergeSrc(content, ref.extra);
  }
  const r = parseVisual(b.lang as any, code);
  return r.ok ? [] : [`${where}${ref ? ` (from ${ref.src})` : ''}: ${r.error}`];
}

export async function checkVisuals(text: string, readFile?: (src: string) => Promise<string | undefined>): Promise<string[]> {
  const out: string[] = [];
  for (const b of visualBlocks(text).slice(0, 20)) out.push(...await checkVisualBlock(b, readFile));
  return out;
}

/** A string answer, or the prose fields of a structured one. */
export function answerTextOf(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object') {
    const o = output as Record<string, unknown>;
    return ['answer', 'reply', 'text', 'message', 'summary', 'response', 'result'].map((k) => o[k]).filter((v): v is string => typeof v === 'string').join('\n\n');
  }
  return '';
}
