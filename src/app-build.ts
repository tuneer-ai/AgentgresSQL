// Building an app an agent wrote (define_app): TSX files compiled against Igloo's UI kit into one page. The kit and
// React come from Studio at run time (%IGLOO_KIT% in the page), so an app is small and every app shares one look.
// Problems come back as messages the agent can act on: the file and line, or the tool it calls but didn't list.
import { build, type Plugin } from 'esbuild';
import { KIT_PLACEHOLDER } from './app-kit-placeholder.js';
import { errorMessage } from './errors.js';
const GLOBALS: Record<string, string> = { react: 'window.IglooKit.React', igloo: 'window.IglooKit', 'react/jsx-runtime': 'window.IglooKit.jsxRuntime' };
const MAX_FILES = 20;
const MAX_BYTES = 200_000;

export interface AppSource { files: Record<string, string>; tools: string[]; storage?: boolean; views?: string[]; asks?: boolean }
export type Built = { ok: true; html: string; bytes: number } | { ok: false; problems: string[] };

/** Static checks first (files, imports, tools the code calls), then a compile; all problems at once. */
export async function buildApp(src: AppSource): Promise<Built> {
  const problems = checkSource(src);
  if (problems.length) return { ok: false, problems };
  const files = Object.fromEntries(Object.entries(src.files).map(([k, v]) => [k.replace(/^\.?\//, ''), v]));
  const memory: Plugin = {
    name: 'app-files',
    setup(b) {
      b.onResolve({ filter: /^(react|igloo|react\/jsx-runtime)$/ }, (a) => ({ path: a.path, namespace: 'kit' }));
      b.onLoad({ filter: /.*/, namespace: 'kit' }, (a) => ({ contents: `module.exports = ${GLOBALS[a.path]};`, loader: 'js' }));
      b.onResolve({ filter: /^\.\.?\// }, (a) => ({ path: resolve(a.importer === '<entry>' ? '' : a.importer, a.path, files), namespace: 'app' }));
      b.onResolve({ filter: /^<entry>$/ }, () => ({ path: '<entry>', namespace: 'app' }));
      b.onLoad({ filter: /.*/, namespace: 'app' }, (a) => (a.path === '<entry>'
        ? { contents: "import App from './App.tsx';\nwindow.IglooKit.mount(App);\n", loader: 'tsx' }
        : { contents: files[a.path], loader: a.path.endsWith('.ts') ? 'ts' : 'tsx' }));
    },
  };
  try {
    const r = await build({ entryPoints: ['<entry>'], bundle: true, write: false, format: 'iife', target: 'es2022', minify: true, keepNames: true,   // component names stay, so pointing at a part names it (point to edit)
      jsx: 'automatic', plugins: [memory], logLevel: 'silent', legalComments: 'none' });
    const js = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
      + `<link rel="stylesheet" href="${KIT_PLACEHOLDER}/kit.css"><script src="${KIT_PLACEHOLDER}/kit.js"></script></head>`
      + `<body><div id="root"></div><script>${js}</script></body></html>`;
    return { ok: true, html, bytes: html.length };
  } catch (e: any) {
    const errs = (e.errors ?? []) as { text: string; location?: { file: string; line: number; column: number; lineText: string } }[];
    return { ok: false, problems: errs.length ? errs.slice(0, 10).map((x) => x.location
      ? `${x.location.file.replace(/^app:/, '')}:${x.location.line}:${x.location.column}: ${x.text} (${x.location.lineText.trim().slice(0, 120)})` : x.text)
      : [errorMessage(e)] };
  }
}

function resolve(importer: string, spec: string, files: Record<string, string>): string {
  const base = importer.includes('/') ? importer.slice(0, importer.lastIndexOf('/') + 1) : '';
  const parts: string[] = [];
  for (const seg of (base + spec).split('/')) { if (seg === '..') parts.pop(); else if (seg && seg !== '.') parts.push(seg); }
  const p = parts.join('/');
  return [p, `${p}.tsx`, `${p}.ts`, `${p}/index.tsx`].find((x) => x in files) ?? p;
}

/** Tool names an app's code calls with a literal: useTool('x'), useAction("x"), callTool('x'). */
export function calledTools(code: string): string[] {
  return [...new Set([...code.matchAll(/\b(?:useTool|useAction|callTool)\s*\(\s*['"`]([A-Za-z0-9_.:-]+)['"`]/g)].map((m) => m[1]))];
}

/** Vendor views an app's code places with a literal name: <VendorView app="x" />. */
export function placedViews(code: string): string[] {
  return [...new Set([...code.matchAll(/<VendorView\b[^>]*?\bapp\s*=\s*(?:\{\s*)?['"`]([A-Za-z0-9_.:-]+)['"`]/g)].map((m) => m[1]))];
}

export function checkSource(src: AppSource): string[] {
  const out: string[] = [];
  const files = src.files && typeof src.files === 'object' ? src.files : {};
  const names = Object.keys(files).map((k) => k.replace(/^\.?\//, ''));
  if (!names.includes('App.tsx')) out.push('files needs App.tsx, whose default export is the app');
  if (names.length > MAX_FILES) out.push(`at most ${MAX_FILES} files`);
  const bytes = Object.values(files).reduce((a, v) => a + String(v ?? '').length, 0);
  if (bytes > MAX_BYTES) out.push(`the files are ${bytes} characters; at most ${MAX_BYTES}`);
  for (const [name, code] of Object.entries(files)) {
    if (typeof code !== 'string') { out.push(`${name}: the file's content is text`); continue; }
    if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*\.(tsx|ts)$/.test(name.replace(/^\.?\//, '')) || name.includes('..')) out.push(`${name}: files are .tsx or .ts paths inside the app`);
    for (const m of code.matchAll(/(?:^|\n)\s*import\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g)) {
      if (!/^(react|igloo|\.\.?\/.*)$/.test(m[1])) out.push(`${name}: import from 'igloo' (the UI kit) or 'react' only, not '${m[1]}'`);
    }
    if (/\b(fetch|XMLHttpRequest|WebSocket|EventSource)\s*\(/.test(code)) out.push(`${name}: apps have no network; read and change data with useTool and useAction`);
    for (const t of calledTools(code)) {
      if (!t.startsWith('igloo:') && !src.tools.includes(t)) out.push(`${name} calls ${t}, which tools doesn't list`);
    }
    if (!src.asks && /\b(useBrief|useAnswer)\s*\(/.test(code)) out.push(`${name} writes with a model (useBrief or useAnswer): set asks: true`);
    if (!src.storage && /\buseAppState\s*\(/.test(code)) out.push(`${name} keeps state (useAppState): set storage: true`);
    for (const v of placedViews(code)) {
      if (!(src.views ?? []).includes(v)) out.push(`${name} places the view ${v}, which views doesn't list`);
    }
  }
  return out;
}

export type AppEdit = { file: string; find: string; replace: string };

/** Changes to an app's files, each an exact find (once in its file) and its replacement; an empty find adds a new file.
 *  All apply or none do, so a bad edit changes nothing. */
export function applyEdits(files: Record<string, string>, edits: AppEdit[]): { ok: true; files: Record<string, string> } | { ok: false; problems: string[] } {
  const out = { ...files };
  const problems: string[] = [];
  if (!edits.length) problems.push('edits is empty: list at least one {file, find, replace}');
  edits.forEach((e, i) => {
    const where = `edit ${i + 1} (${e?.file ?? 'no file'})`;
    if (!e || typeof e.file !== 'string' || typeof e.find !== 'string' || typeof e.replace !== 'string') { problems.push(`${where}: needs file, find and replace as text`); return; }
    if (e.find === '') {
      if (e.file in out) problems.push(`${where}: find is empty, which adds a file, but ${e.file} exists: give the text to replace`);
      else out[e.file] = e.replace;
      return;
    }
    if (!(e.file in out)) { problems.push(`${where}: no file ${e.file} (the app has ${Object.keys(out).join(', ')})`); return; }
    const n = out[e.file]!.split(e.find).length - 1;
    if (n !== 1) { problems.push(`${where}: find occurs ${n} times in ${e.file}; it must occur exactly once (copy it from read_app, with enough around it to be unique)`); return; }
    out[e.file] = out[e.file]!.replace(e.find, () => e.replace);
  });
  return problems.length ? { ok: false, problems } : { ok: true, files: out };
}
