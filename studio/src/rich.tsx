// Markdown and syntax highlighting for Studio: model answers, thoughts and notes render as Markdown;
// code, SQL, JSON and files are highlighted, and code inputs are highlighted as you type.
import { Children, createContext, isValidElement, useContext, useState, type CSSProperties, type ReactElement, type ReactNode, type Ref, type TextareaHTMLAttributes } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import gherkin from 'highlight.js/lib/languages/gherkin';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import plaintext from 'highlight.js/lib/languages/plaintext';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import shell from 'highlight.js/lib/languages/shell';
import sqlLang from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { Check, Copy } from 'lucide-react';
import { VisualBlock } from './visual/Visual';
import { isVisualLang } from '@lib/visual-spec';

for (const [name, lang] of Object.entries({ bash, css, diff, gherkin, go, ini, java, javascript, json, markdown, plaintext, python, rust, shell, sql: sqlLang, typescript, xml, yaml })) hljs.registerLanguage(name, lang);
hljs.registerAliases(['csv', 'tsv', 'text', 'txt'], { languageName: 'plaintext' });
hljs.registerAliases(['feature'], { languageName: 'gherkin' });
hljs.registerAliases(['toml', 'env'], { languageName: 'ini' });

// ---------------------------------------------------------------- languages
const EXT: Record<string, string> = {
  py: 'python', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', mts: 'typescript',
  json: 'json', jsonl: 'json', sql: 'sql', md: 'markdown', markdown: 'markdown', sh: 'bash', bash: 'bash', zsh: 'bash', yml: 'yaml', yaml: 'yaml',
  html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', css: 'css', diff: 'diff', patch: 'diff', feature: 'gherkin', rs: 'rust', go: 'go', java: 'java',
  toml: 'ini', ini: 'ini', cfg: 'ini', env: 'ini', csv: 'plaintext', tsv: 'plaintext', txt: 'plaintext', log: 'plaintext',
};
/** The language of a file, from its name. */
export const langOfPath = (path?: string) => (path ? EXT[path.split('.').pop()?.toLowerCase() ?? ''] : undefined);

const AUTO = ['json', 'python', 'javascript', 'typescript', 'sql', 'bash', 'yaml', 'xml', 'css', 'diff', 'markdown', 'gherkin'];
/** Best guess at a string's language, or undefined when it reads as prose. */
export function guessLang(s: string): string | undefined {
  const t = s.trim();
  if (/^[{[]/.test(t)) { try { JSON.parse(t); return 'json'; } catch { /* not JSON */ } }
  if (/^(Feature|Scenario|Given|When|Then)\b/m.test(t) && /^\s*(Given|When|Then|And)\b/m.test(t)) return 'gherkin';
  const r = hljs.highlightAuto(t.slice(0, 4000), AUTO);
  return r.relevance >= 8 ? r.language : undefined;
}

// ---------------------------------------------------------------- Agentgres's SQL (the dialect has its own statements)
const SQL_UP = 'CREATE|TOOL|AGENT|AGENTS|MODEL|POLICY|PROVIDER|KIND|PARAMS|DESCRIPTION|AS|TARGET|HTTP|MCP|LAMBDA|COMMAND|WITH|TOOLS|SKILLS|SKILL|INSTRUCTIONS|OUTPUT|OPTIONAL|CHECK|IN|ON|ALL|BEFORE|CALL|OF|RUN|START|ELSE|DENY|WARN|REQUIRE|APPROVAL|FROM|WITHIN|MESSAGE|PRIORITY|SECRET|ADD|TEST|TO|CONTEXT|EXPECT|PASS|FAIL|INPUT|APPROVE|BECAUSE|BY|ATTACH|DETACH|CANCEL|REPLAY|SELECT|JSON|GET|POST|PUT|PATCH|DELETE|NOT|AND|OR|NULL|ARRAY|SHOW|RUNS|APPROVALS|WHERE|ORDER|LIMIT|JOIN|LEFT|RIGHT|INNER|OUTER|GROUP|HAVING|INSERT|INTO|VALUES|UPDATE|SET|RETURNING|TABLE|INDEX|UNIQUE|PRIMARY|KEY|REFERENCES|ALTER|DROP|IF|EXISTS|CASE|WHEN|THEN|END|DISTINCT|UNION|COALESCE|COUNT|SUM|AVG|MIN|MAX|BEGIN|COMMIT|ROLLBACK|GRANT|REVOKE|USING|IS|LIKE|ILIKE|BETWEEN|ASC|DESC|DEFAULT|TRUE|FALSE|INTERVAL|OVER|PARTITION|FUNCTION|RETURNS|LANGUAGE|TRIGGER|EXECUTE|SCHEMA|VIEW|EXPLAIN|ANALYZE|CONFLICT|NOTHING|LATERAL|FILTER';
// lower case only for plain SQL keywords: Agentgres's words (tool, run, input, …) are often column names
const SQL_LOW = 'select|from|where|join|left|inner|outer|on|group|order|by|having|limit|offset|insert|into|values|update|set|delete|returning|with|as|and|or|not|null|is|in|like|ilike|between|exists|case|when|then|else|end|distinct|union|create|table|alter|drop|if|true|false|asc|desc|coalesce|count|sum|avg|min|max|interval|lateral|filter|over|partition|conflict|nothing|do';
const SQL_KW = new RegExp(`\\b(${SQL_UP}|${SQL_LOW})\\b`, 'g');
function sqlNodes(sql: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(--[^\n]*)|('(?:[^']|'')*')|(\$[a-z0-9_]*\$[\s\S]*?\$[a-z0-9_]*\$)|\b(\d+(?:\.\d+)?)\b|(:[a-z_][a-z0-9_]*)/gi;
  let last = 0; let m: RegExpExecArray | null; let i = 0;
  const kw = (s: string) => s.split(SQL_KW).map((part, k) => (k % 2 ? <span key={`${i}-${k}`} className="kw">{part}</span> : part));
  while ((m = re.exec(sql))) {
    out.push(...kw(sql.slice(last, m.index)));
    i++;
    out.push(<span key={`m${i}`} className={m[1] ? 'cm' : m[4] ? 'num' : m[5] ? 'var' : 'str'}>{m[0]}</span>);
    last = m.index + m[0].length;
  }
  out.push(...kw(sql.slice(last)));
  return out;
}

/** Highlighted code as the children of a <pre> or <code>. */
export function Highlighted({ code, lang }: { code: string; lang?: string }) {
  if (lang === 'sql') return <>{sqlNodes(code)}</>;
  if (!lang || !hljs.getLanguage(lang)) return <>{code}</>;
  return <span dangerouslySetInnerHTML={{ __html: hljs.highlight(code, { language: lang, ignoreIllegals: true }).value }} />;
}

function CopyBtn({ text, style }: { text: string; style?: CSSProperties }) {
  const [done, setDone] = useState(false);
  return <button className="icon-btn copy" style={style} title="Copy" onClick={() => { void navigator.clipboard?.writeText(text); setDone(true); setTimeout(() => setDone(false), 1200); }}>{done ? <Check size={14} /> : <Copy size={14} />}</button>;
}

/** A highlighted block of code with a copy button and, optionally, the language shown. */
export function CodeBlock({ code, lang, wrap, copy = true, title, label, maxHeight }: { code: string; lang?: string; wrap?: boolean; copy?: boolean; title?: ReactNode; label?: boolean; maxHeight?: number }) {
  const pre = (cls: string) => <pre className={`code hl ${wrap ? 'wrap' : ''} ${cls}`} style={maxHeight ? { maxHeight } : undefined}><Highlighted code={code} lang={lang} /></pre>;
  // labelled blocks (code in answers and tool values) get a header with the language and the copy button
  if (label) return <div className="code-box labeled">
    {title && <div className="row small muted" style={{ marginBottom: 6 }}>{title}</div>}
    <div className="code-head"><span>{lang && lang !== 'plaintext' ? lang : 'text'}</span>{copy && <CopyBtn text={code} />}</div>
    {pre('')}
  </div>;
  return <div className="code-box">
    {title && <div className="row small muted" style={{ marginBottom: 6 }}>{title}</div>}
    {pre(copy ? 'has-copy' : '')}
    {copy && <CopyBtn text={code} style={title ? { top: 30 } : undefined} />}
  </div>;
}

/** Highlighted SQL inline, for a short check in a table. */
export const InlineSql = ({ sql }: { sql: string }) => <code className="hl-inline"><Highlighted code={sql} lang="sql" /></code>;

// ---------------------------------------------------------------- Markdown
const textOf = (n: ReactNode): string => Children.toArray(n).map((c) => (typeof c === 'string' || typeof c === 'number' ? String(c) : isValidElement(c) ? textOf((c.props as any).children) : '')).join('');

export type ClaimVerdict = 'proven' | 'supported' | 'contradicted' | 'unknown' | 'invalid';
/** The checked claims of the answer being shown, for its [c1] marks. */
export const ClaimContext = createContext<{ verdicts: Record<string, ClaimVerdict>; open: (id: string) => void }>({ verdicts: {}, open: () => {} });
const MARK: Record<ClaimVerdict, string> = { proven: '✓ proven', supported: 'not verified', contradicted: 'contradicted', unknown: 'not known', invalid: 'unchecked' };
function ClaimMark({ id }: { id: string }) {
  const { verdicts, open } = useContext(ClaimContext);
  const v = verdicts[id];
  return v ? <button className={`claim-mark ${v}`} title="See why" onClick={() => open(id)}>{MARK[v]}</button> : null;
}
/** [c1] in an answer's prose becomes a link that is drawn as the claim's mark; code is left alone. */
export const markClaims = (text: string, ids: string[]) => (ids.length
  ? text.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/).map((part, i) => (i % 2 ? part : part.replace(/\[(c\d+)\](?!\()/g, (m, id) => (ids.includes(id) ? `[${id}](#claim-${id})` : m)))).join('') : text);
/** An answer to paste elsewhere: without the marks, which mean nothing there. */
export const withoutClaimMarks = (text: string, claims?: { id?: string }[]) => (claims ?? []).reduce((t, c) => (c.id ? t.replaceAll(` [${c.id}]`, '').replaceAll(`[${c.id}]`, '') : t), text);

const MD: Components = {
  pre: ({ children }) => {
    const c = Children.toArray(children)[0] as ReactElement<any> | undefined;
    const lang = /language-([\w+#-]+)/.exec(c?.props?.className ?? '')?.[1]?.toLowerCase();
    const code = textOf(c?.props?.children).replace(/\n$/, '');
    // charts, dashboards, whiteboards and Mermaid diagrams are drawn; their source stays one click away
    if (isVisualLang(lang)) return <VisualBlock lang={lang} code={code} fallback={<CodeBlock code={code} lang={lang === 'mermaid' ? undefined : 'json'} label />} />;
    return <CodeBlock code={code} lang={lang ? (hljs.getLanguage(lang) || lang === 'sql' ? lang : undefined) : guessLang(code)} label />;
  },
  code: ({ children }) => <code className="md-code">{children}</code>,
  a: ({ href, children }) => (href?.startsWith('#claim-') ? <ClaimMark id={href.slice(7)} /> : <a href={href} target={href?.startsWith('#') ? undefined : '_blank'} rel="noreferrer noopener">{children}</a>),
  table: ({ children }) => <div className="md-table"><table>{children}</table></div>,
  img: ({ src, alt }) => <img src={typeof src === 'string' ? src : undefined} alt={alt ?? ''} loading="lazy" />,
};

/** Text written by a model or a person, rendered as Markdown (GitHub flavour; raw HTML is shown as text). */
export function Markdown({ text, className = '' }: { text: string; className?: string }) {
  const claims = Object.keys(useContext(ClaimContext).verdicts);
  return <div className={`md ${className}`}><ReactMarkdown remarkPlugins={[remarkGfm]} components={MD}>{markClaims(text, claims)}</ReactMarkdown></div>;
}

// ---------------------------------------------------------------- values (run input/output, tool arguments and results)
/**
 * What to show from an answer. A string is prose. For an object, a prose field (answer, reason, …) is
 * the text and its other short fields (decision: approve · amount: 42) go on a line under it; an
 * object with nothing like that is JSON.
 */
const PROSE = ['answer', 'reply', 'text', 'message', 'summary', 'response', 'result', 'reason', 'explanation'];
export function answerText(out: unknown): { text: string; json: boolean; fields: [string, string][] } | null {
  if (out === null || out === undefined || out === '') return null;
  const plain = (text: string) => ({ text, json: false, fields: [] as [string, string][] });
  let v: any = out;
  if (typeof out === 'string') {
    const s = out.trim();
    if (!s.startsWith('{') && !s.startsWith('[')) return plain(s);
    try { v = JSON.parse(s); } catch { return plain(s); }
  }
  if (typeof v === 'string') return plain(v);
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const key = PROSE.find((k) => typeof v[k] === 'string' && v[k].trim());
    const fields = Object.entries(v).filter(([k, x]) => k !== key && (typeof x === 'number' || typeof x === 'boolean' || (typeof x === 'string' && x.length <= 40)))
      .map(([k, x]) => [k.replace(/_/g, ' '), String(x)] as [string, string]);
    const rest = Object.keys(v).length - fields.length - (key ? 1 : 0);
    if (key && rest === 0) return { text: v[key], json: false, fields };
  }
  return { text: JSON.stringify(v, null, 2), json: true, fields: [] };
}

/** An answer: Markdown for prose (with its short fields under it), highlighted JSON otherwise. */
export function Answer({ v }: { v: unknown }) {
  const a = answerText(v);
  if (!a) return null;
  if (a.json) return <CodeBlock code={a.text} lang="json" wrap maxHeight={360} />;
  return <div><Markdown text={a.text} />{a.fields.length > 0 && <div className="post-fields">{a.fields.map(([k, x]) => <span key={k}><span className="muted">{k}</span> {x}</span>)}</div>}</div>;
}

const CODE_KEYS: Record<string, string | undefined> = { sql: 'sql', query: 'sql', check_sql: 'sql', body: undefined, code: undefined, script: undefined, source: undefined, content: undefined, input: undefined, patch: 'diff', diff: 'diff' };

function langFor(key: string, s: string, ctx: { path?: string; tool?: string; language?: string }): string | undefined {
  if (CODE_KEYS[key]) return CODE_KEYS[key];
  if (key === 'code' || key === 'script') {
    if (ctx.language) return ctx.language === 'js' ? 'javascript' : ctx.language;
    if (ctx.tool && /python|py\b/.test(ctx.tool)) return 'python';
    if (ctx.tool && /\bjs|javascript|node/.test(ctx.tool)) return 'javascript';
  }
  if ((key === 'content' || key === 'text' || key === 'new_string' || key === 'old_string') && ctx.path) return langOfPath(ctx.path);
  return guessLang(s);
}

/**
 * Tool arguments or a result: short fields as JSON; long or multi-line strings pulled out and shown
 * as highlighted code (by file name, field name or content) or as text.
 */
export function Value({ v, tool, max = 6000 }: { v: unknown; tool?: string; max?: number }) {
  if (v === undefined) return null;
  const clip = (s: string) => (s.length > max ? s.slice(0, max) + '\n…' : s);
  if (typeof v === 'string') {
    const lang = guessLang(v);
    return lang ? <CodeBlock code={clip(v)} lang={lang} wrap maxHeight={420} /> : <pre className="json">{clip(v)}</pre>;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return <CodeBlock code={clip(JSON.stringify(v, null, 2))} lang="json" wrap copy={false} maxHeight={420} />;
  const o = v as Record<string, unknown>;
  const ctx = { path: typeof o.path === 'string' ? o.path : typeof o.file === 'string' ? o.file : undefined, tool, language: typeof o.language === 'string' ? o.language : undefined };
  const long = Object.entries(o).filter(([k, x]) => typeof x === 'string' && (x.includes('\n') || x.length > 160 || (k in CODE_KEYS && x.length > 40)));
  const short = Object.fromEntries(Object.entries(o).filter(([k]) => !long.some(([l]) => l === k)));
  return <div className="stack-sm">
    {Object.keys(short).length > 0 && <CodeBlock code={clip(JSON.stringify(short, null, 2))} lang="json" wrap copy={false} maxHeight={420} />}
    {long.map(([k, x]) => { const s = x as string; const lang = langFor(k, s, ctx);
      return <div key={k}><div className="muted small mono">{k}</div>{lang ? <CodeBlock code={clip(s)} lang={lang} wrap maxHeight={420} label /> : <pre className="json">{clip(s)}</pre>}</div>; })}
  </div>;
}

// ---------------------------------------------------------------- an editor that highlights as you type
type EditorProps = { value: string; onChange: (v: string) => void; lang: string; ref?: Ref<HTMLTextAreaElement>; style?: CSSProperties }
  & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange' | 'style'>;
/** A code input: a plain textarea over a highlighted copy of its text, so typing, undo and paste work as usual. */
export function CodeEditor({ value, onChange, lang, ref, style, className = '', ...rest }: EditorProps) {
  return <div className={`editor ${className}`} style={style}>
    <pre aria-hidden="true"><Highlighted code={value} lang={lang} />{'\n'}</pre>
    <textarea ref={ref} spellCheck={false} autoCapitalize="off" autoCorrect="off" value={value} onChange={(e) => onChange(e.target.value)} {...rest} />
  </div>;
}
