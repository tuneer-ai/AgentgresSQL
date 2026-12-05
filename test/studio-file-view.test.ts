// The chat's file pane: which viewer a file gets, and the CSV parser behind the table view.
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FilePreview, fileKind, hasPreview, parseDelimited, resultFiles } from '../studio/src/pages/FileView';

describe('file pane', () => {
  it('picks a viewer by file name (and content, for images saved as text)', () => {
    const kinds = Object.fromEntries(['a.md', 'b.html', 'c.htm', 'd.svg', 'e.csv', 'f.tsv', 'g.json', 'h.jsonl', 'i.mmd', 'j.png', 'k.py', 'l.sql', 'm.log', 'README']
      .map((p) => [p, fileKind(p)]));
    expect(kinds).toEqual({ 'a.md': 'markdown', 'b.html': 'html', 'c.htm': 'html', 'd.svg': 'svg', 'e.csv': 'csv', 'f.tsv': 'tsv', 'g.json': 'json', 'h.jsonl': 'jsonl',
      'i.mmd': 'mermaid', 'j.png': 'image', 'k.py': 'code', 'l.sql': 'code', 'm.log': 'text', README: 'text' });
    expect(fileKind('chart.txt', 'data:image/png;base64,iVBOR')).toBe('image');
    expect(hasPreview('csv')).toBe(true);
    expect(hasPreview('code')).toBe(false);
  });

  it('parses CSV with quoted commas, doubled quotes, line breaks and CRLF', () => {
    expect(parseDelimited('id,note\r\n1,"a, b"\r\n2,"say ""hi"""\n3,"two\nlines"\n4,\n')).toEqual([['id', 'note'], ['1', 'a, b'], ['2', 'say "hi"'], ['3', 'two\nlines'], ['4', '']]);
    expect(parseDelimited('a\tb\n1\t2', '\t')).toEqual([['a', 'b'], ['1', '2']]);
    expect(parseDelimited('')).toEqual([]);
  });

  it('renders HTML in a sandbox that can run scripts but not reach Studio', () => {
    const out = renderToStaticMarkup(h(FilePreview, { path: 'page.html', content: '<script>alert(1)</script><p>x</p>' }));
    expect(out).toMatch(/<iframe[^>]*sandbox="allow-scripts"/);
    expect(out).not.toMatch(/allow-same-origin/);
    expect(out).toMatch(/srcDoc="&lt;script&gt;alert\(1\)&lt;\/script&gt;&lt;p&gt;x&lt;\/p&gt;"|srcdoc=/i);
  });

  it('renders CSV as a table, JSON records as a table and other JSON as a tree, and says when JSON is broken', () => {
    const csv = renderToStaticMarkup(h(FilePreview, { path: 'd.csv', content: 'name,amount\nA,10\nB,2.5\n' }));
    expect(csv).toContain('2 rows × 2 columns');
    expect(csv).toMatch(/<th class="num"[^>]*><span>amount<\/span>/);
    expect(renderToStaticMarkup(h(FilePreview, { path: 'r.json', content: '[{"a":1,"b":"x"},{"a":2,"b":"y"}]' }))).toContain('2 rows × 2 columns');
    expect(renderToStaticMarkup(h(FilePreview, { path: 't.json', content: '{"a":{"b":[1,2]}}' }))).toContain('class="jt"');
    expect(renderToStaticMarkup(h(FilePreview, { path: 'bad.json', content: '{"a":' }))).toContain('Not valid JSON');
    expect(renderToStaticMarkup(h(FilePreview, { path: 'e.jsonl', content: '{"a":1}\nnope\n{"a":2}\n' }))).toContain('1 of 3 lines');
  });
});

describe('which files a chat answer shows', () => {
  const f = (...p: string[]) => p.map((path) => ({ path }));
  const files = f('outputs/Semantic_Data_Catalog_Design.md', 'outputs/docs/document-2.md', 'outputs/docs/document-review.md',
    'work/chunks/part-1.md', 'work/chunks/part-2.md', 'outputs/notes.md');
  it('shows the files the answer names, in its order; the rest wait behind "more"', () => {
    const r = resultFiles(files, 'Done. The design is saved at outputs/Semantic_Data_Catalog_Design.md, and notes.md has the open questions.');
    expect(r.shown.map((x) => x.path)).toEqual(['outputs/Semantic_Data_Catalog_Design.md', 'outputs/notes.md']);
    expect(r.more).toHaveLength(4);
  });
  it('a bare name counts only as a whole word', () => {
    expect(resultFiles(f('outputs/report.md', 'outputs/my-report.md'), 'See my-report.md').shown.map((x) => x.path)).toEqual(['outputs/my-report.md']);
  });
  it('when the answer names none, shows what isn\'t a working file', () => {
    const r = resultFiles(files, 'All done.');
    expect(r.shown.every((x) => !x.path.startsWith('work/'))).toBe(true);
    expect(r.more.map((x) => x.path)).toEqual(['work/chunks/part-1.md', 'work/chunks/part-2.md']);
  });
});
