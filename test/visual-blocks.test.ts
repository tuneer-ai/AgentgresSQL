/** Visual blocks in answers (studio/src/visual/spec.ts): what a model writes in ```chart, ```dashboard and ```whiteboard is read, checked and normalized. */
import { describe, expect, it } from 'vitest';
import { chartCsv, fmt, isVisualLang, niceTicks, parseVisual, readJson } from '../src/visual-spec.js';

describe('visual blocks', () => {
  it('knows which fences are drawn', () => {
    expect(['chart', 'dashboard', 'whiteboard', 'mermaid'].every(isVisualLang)).toBe(true);
    expect(isVisualLang('json')).toBe(false);
    expect(isVisualLang(undefined)).toBe(false);
  });

  it('reads a chart from labels and series', () => {
    const r = parseVisual('chart', '{"type": "bar", "title": "Revenue", "labels": ["Q1", "Q2"], "series": {"2025": [1, 2], "2026": [3, "4"]}, "unit": "$"}');
    expect(r.ok && r.value).toMatchObject({ type: 'bar', title: 'Revenue', labels: ['Q1', 'Q2'], unit: '$',
      series: [{ name: '2025', values: [1, 2] }, { name: '2026', values: [3, 4] }] });
  });

  it('reads a chart from rows, finding x and the number columns', () => {
    const r = parseVisual('chart', JSON.stringify({ type: 'line', data: [{ day: 'Mon', api: 120, db: 40 }, { day: 'Tue', api: 130, db: null }] }));
    expect(r.ok && r.value).toMatchObject({ labels: ['Mon', 'Tue'], series: [{ name: 'api', values: [120, 130] }, { name: 'db', values: [40, null] }] });
  });

  it('accepts a list of series and a bare list of values', () => {
    const a = parseVisual('chart', '{"type": "area", "labels": ["a", "b"], "series": [{"name": "x", "values": [1, 2]}]}');
    expect(a.ok && a.value.series).toEqual([{ name: 'x', values: [1, 2] }]);
    const b = parseVisual('chart', '{"type": "pie", "labels": ["a", "b"], "series": [3, 4]}');
    expect(b.ok && b.value.series[0].values).toEqual([3, 4]);
  });

  it('tolerates trailing commas and comments, and says when JSON is unfinished', () => {
    expect(parseVisual('chart', '{\n// revenue\n"labels": ["a"], "series": {"x": [1],},\n}').ok).toBe(true);
    const r = readJson('{"type": "bar", "labels": ["a"');
    expect(r).toMatchObject({ ok: false, incomplete: true });
  });

  it('says what is wrong with a chart it cannot draw', () => {
    const bad = (s: string) => { const r = parseVisual('chart', s); return r.ok ? '' : r.error; };
    expect(bad('{"type": "radar", "series": [1]}')).toMatch(/type is one of/);
    expect(bad('{"type": "bar", "labels": ["a"]}')).toMatch(/series/);
    expect(bad('{"type": "bar", "series": {"x": ["n/a"]}}')).toMatch(/no numbers/);
    expect(bad('{"type": "scatter", "labels": ["a", "b"], "series": [1, 2]}')).toMatch(/numeric x/);
    expect(bad(JSON.stringify({ series: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`s${i}`, [1]])) }))).toMatch(/at most 8 series/);
  });

  it('reads a dashboard of cards, charts and tables', () => {
    const r = parseVisual('dashboard', JSON.stringify({ title: 'Ops', cards: [{ label: 'Runs', value: 12480, note: '+8%' }, ['Failures', '1.2%']],
      charts: [{ type: 'donut', labels: ['a', 'b'], series: [1, 2] }], tables: [{ title: 'Top', rows: [{ agent: 'pingu', runs: 3 }] }] }));
    expect(r.ok && r.value).toMatchObject({ title: 'Ops', cards: [{ label: 'Runs', value: '12480', note: '+8%' }, { label: 'Failures', value: '1.2%' }],
      charts: [{ type: 'donut' }], tables: [{ title: 'Top', columns: ['agent', 'runs'] }] });
    const bad = parseVisual('dashboard', JSON.stringify({ charts: [{ type: 'bar' }] }));
    expect(!bad.ok && bad.error).toMatch(/^chart 1: /);
  });

  it('reads a whiteboard as columns of notes, a Mermaid diagram, or Excalidraw elements', () => {
    expect(parseVisual('whiteboard', '{"title": "Retro", "columns": {"Went well": ["a", "b"], "Ideas": "c"}}')).toEqual({ ok: true,
      value: { kind: 'columns', title: 'Retro', columns: [['Went well', ['a', 'b']], ['Ideas', ['c']]] } });
    expect(parseVisual('whiteboard', '{"mermaid": "flowchart LR\\n A --> B"}')).toMatchObject({ ok: true, value: { kind: 'mermaid', mermaid: 'flowchart LR\n A --> B' } });
    expect(parseVisual('whiteboard', 'flowchart LR\n  A --> B')).toMatchObject({ ok: true, value: { kind: 'mermaid' } });
    expect(parseVisual('whiteboard', '{"elements": [{"type": "rectangle", "x": 0, "y": 0}]}')).toMatchObject({ ok: true, value: { kind: 'elements' } });
    expect(parseVisual('whiteboard', '{"title": "x"}').ok).toBe(false);
  });

  it('makes tidy axes and readable numbers', () => {
    expect(niceTicks(0, 2.4e6)).toEqual([0, 500000, 1000000, 1500000, 2000000, 2500000]);
    expect(niceTicks(23, 161)[0]).toBeLessThanOrEqual(23);
    expect(niceTicks(5, 5).length).toBeGreaterThan(1);
    expect([fmt(1.5e6, '$'), fmt(-2500, '$'), fmt(12480), fmt(0.125, '%'), fmt(120, ' ms'), fmt(null)]).toEqual(['$1.5M', '-$2500', '12.5K', '0.13%', '120 ms', '—']);
  });

  it('exports a chart as CSV', () => {
    const r = parseVisual('chart', '{"labels": ["a, b", "c"], "series": {"x": [1, null]}, "x_label": "item"}');
    expect(r.ok && chartCsv(r.value)).toBe('item,x\n"a, b",1\nc,');
  });
});

describe('diagrams run top to bottom', () => {
  it('turns left-to-right flowcharts and their subgraphs, and leaves the rest', async () => {
    const { topDown } = await import('../studio/src/visual/mermaid.js');
    expect(topDown('---\ntitle: Ingest\n---\nflowchart LR\n  subgraph A\n    direction LR\n    x --> y\n  end\n  A --> B')).toBe(
      '---\ntitle: Ingest\n---\nflowchart TB\n  subgraph A\n    direction TB\n    x --> y\n  end\n  A --> B');
    expect(topDown('graph RL\n  a --> b')).toBe('graph TB\n  a --> b');
    expect(topDown('flowchart TD\n  a --> b')).toBe('flowchart TD\n  a --> b');
    expect(topDown('stateDiagram-v2\n  direction LR\n  [*] --> A')).toBe('stateDiagram-v2\n  direction TB\n  [*] --> A');
    expect(topDown('sequenceDiagram\n  A->>B: hi')).toBe('sequenceDiagram\n  A->>B: hi');
    expect(topDown('architecture-beta\n  service db(database)[DB]')).toBe('architecture-beta\n  service db(database)[DB]');
    expect(topDown('%%{init: {}}%%\nflowchart LR\n a-->b')).toBe('%%{init: {}}%%\nflowchart TB\n a-->b');
  });
});

describe('blocks that point to a spec file', () => {
  it('reads {"src": …} and finds the file the run wrote', async () => {
    const { srcOf, findSrc } = await import('../src/visual-spec.js');
    expect(srcOf('dashboard', '{"src": "work/dashboard.json"}')).toEqual({ src: 'work/dashboard.json', extra: {} });
    expect(srcOf('chart', '{"src": "./chart.json", "title": "Slowest"}')).toEqual({ src: 'chart.json', extra: { title: 'Slowest' } });
    expect(srcOf('chart', '{"type": "bar", "series": [1]}')).toBeNull();
    expect(srcOf('mermaid', '{"src": "x"}')).toBeNull();
    const files = [{ path: 'outputs/report.md' }, { path: 'work/dashboard.json' }, { path: 'work/deep/chart.json' }];
    expect(findSrc(files, 'work/dashboard.json')?.path).toBe('work/dashboard.json');
    expect(findSrc(files, 'dashboard.json')?.path).toBe('work/dashboard.json');
    expect(findSrc(files, 'chart.json')?.path).toBe('work/deep/chart.json');
    expect(findSrc(files, 'missing.json')).toBeUndefined();
  });
});

describe('a src block with keys of its own', () => {
  it('overrides the file\'s keys, and leaves a file that is not an object alone', async () => {
    const { mergeSrc } = await import('../src/visual-spec.js');
    expect(JSON.parse(mergeSrc('{"title": "A", "series": [1]}', { title: 'B' }))).toEqual({ title: 'B', series: [1] });
    expect(mergeSrc('{"title": "A",}', {})).toBe('{"title": "A",}');
    expect(mergeSrc('not json', { title: 'B' })).toBe('not json');
    expect(mergeSrc('[1, 2]', { title: 'B' })).toBe('[1, 2]');
  });
});
