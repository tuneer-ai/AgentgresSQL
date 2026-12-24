// Studio's Markdown and highlighting, rendered to HTML on the server.
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Answer, CodeBlock, Markdown, Value, answerText, guessLang, langOfPath, markClaims, withoutClaimMarks } from '../studio/src/rich';

const html = (el: any) => renderToStaticMarkup(el);

describe('studio Markdown and highlighting', () => {
  it('renders Markdown: emphasis, inline code, tables, task lists and fenced code with its language', () => {
    const out = html(h(Markdown, { text: 'A **bold** `x`\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] done\n\n```python\nimport os\n```' }));
    expect(out).toContain('<strong>bold</strong>');
    expect(out).toContain('<code class="md-code">x</code>');
    expect(out).toMatch(/<table>.*<th>a<\/th>.*<td>2<\/td>/s);
    expect(out).toMatch(/<input[^>]*checked/);
    expect(out).toContain('<span class="hljs-keyword">import</span> os');
    expect(out).toContain('<div class="code-head"><span>python</span>');
  });

  it("doesn't let model output run in the page", () => {
    const out = html(h(Markdown, { text: '<img src=x onerror=alert(1)> <script>alert(2)</script> [click](javascript:alert(3))' }));
    expect(out).not.toMatch(/<img|<script/);
    expect(out).not.toContain('javascript:');
    const code = html(h(CodeBlock, { code: '</span><script>alert(1)</script>', lang: 'javascript' }));
    expect(code).not.toContain('<script>');
  });

  it("highlights AgentSQL's SQL, including its own statements and :params", () => {
    const out = html(h(CodeBlock, { code: "CREATE TOOL t KIND sql AS SELECT * FROM s WHERE name = :name -- note\n", lang: 'sql' }));
    for (const k of ['CREATE', 'TOOL', 'KIND', 'SELECT', 'FROM', 'WHERE']) expect(out).toContain(`<span class="kw">${k}</span>`);
    expect(out).toContain('<span class="var">:name</span>');
    expect(out).toContain('<span class="cm">-- note</span>');
    // lower case: plain SQL keywords yes, AgentSQL words (often column names) no
    const low = html(h(CodeBlock, { code: 'select tool, input from runs', lang: 'sql' }));
    expect(low).toContain('<span class="kw">select</span> tool, input <span class="kw">from</span> runs');
  });

  it('picks languages from file names and content', () => {
    expect(langOfPath('scripts/profile.py')).toBe('python');
    expect(langOfPath('a/b.SQL')).toBe('sql');
    expect(langOfPath('notes')).toBeUndefined();
    expect(guessLang('{"a": 1}')).toBe('json');
    expect(guessLang('Feature: x\n  Scenario: y\n    Given z')).toBe('gherkin');
    expect(guessLang('The service is healthy and the queue is empty.')).toBeUndefined();
  });

  it('shows tool arguments with long strings pulled out and highlighted by file name or field', () => {
    const out = html(h(Value, { v: { path: 'scripts/t.py', content: 'def f(x):\n    return x\n' } }));
    expect(out).toContain('&quot;path&quot;');
    expect(out).toContain('<span class="hljs-keyword">def</span>');
    const py = html(h(Value, { v: { code: 'xs = [1, 2]\nsum(xs)' }, tool: 'run_python' }));
    expect(py).toContain('<div class="code-head"><span>python</span>');
  });

  it('takes the prose out of an answer and keeps its short fields', () => {
    expect(answerText('{"answer": "**hi**", "decision": "approve"}')).toEqual({ text: '**hi**', json: false, fields: [['decision', 'approve']] });
    expect(answerText({ rows: [1, 2] })?.json).toBe(true);
    const out = html(h(Answer, { v: { answer: 'Total is **42**' } }));
    expect(out).toContain('<strong>42</strong>');
  });
});

describe('the marks of an answer\'s checked claims', () => {
  it('become links where they are said, not in code or for claims it doesn\'t list', () => {
    expect(markClaims('It is at risk [c1], maybe [c2].', ['c1'])).toBe('It is at risk [c1](#claim-c1), maybe [c2].');
    expect(markClaims('`[c1]` and\n```\n[c1]\n```\n[c1](https://x)', ['c1'])).toBe('`[c1]` and\n```\n[c1]\n```\n[c1](https://x)');
    expect(markClaims('No claims [c1]', [])).toBe('No claims [c1]');
  });
  it('are left out of a copied answer', () => {
    expect(withoutClaimMarks('It is at risk [c1], so wait.[c2] See [3].', [{ id: 'c1' }, { id: 'c2' }])).toBe('It is at risk, so wait. See [3].');
    expect(withoutClaimMarks('Plain [c1]')).toBe('Plain [c1]');
  });
});
