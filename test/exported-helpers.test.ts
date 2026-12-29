/** The small pure helpers modules export: each on its own, with its edge cases. */
import { describe, expect, it } from 'vitest';
import { checkSource } from '../src/app-build.js';
import { bindNamed } from '../src/apps.js';
import { dropEmptyOptional, parseTemplate, resolveResultArgs } from '../src/executor.js';
import { lambdaAllowed } from '../src/functions.js';
import { checkVisualBlock } from '../src/visual-check.js';
import { toDashboard } from '../src/visual-spec.js';

describe('checkSource (an app before it is built)', () => {
  const app = (files: Record<string, unknown>, more: Record<string, unknown> = {}) => checkSource({ files, tools: ['list_rides'], ...more } as any);

  it('accepts an app that keeps to its tools and the kit', () => {
    expect(app({ 'App.tsx': "import { Table } from 'igloo';\nimport x from './x';\nexport default () => useTool('list_rides')", 'x.ts': 'export default 1' })).toEqual([]);
  });

  it('names each problem: no App.tsx, imports, network, unlisted tools, asks and storage', () => {
    const p = app({ 'main.tsx': "import axios from 'axios';\nfetch('/x'); useTool('delete_all'); useBrief(); useAppState()" });
    expect(p).toContain('files needs App.tsx, whose default export is the app');
    expect(p.join('\n')).toMatch(/import from 'igloo'.*not 'axios'/);
    expect(p.join('\n')).toMatch(/apps have no network/);
    expect(p.join('\n')).toMatch(/calls delete_all, which tools doesn't list/);
    expect(p.join('\n')).toMatch(/set asks: true/);
    expect(p.join('\n')).toMatch(/set storage: true/);
  });

  it('refuses paths outside the app, files that are not text, and placed views it does not list', () => {
    const p = app({ 'App.tsx': '<VendorView app="slack_draft" />', '../secret.ts': 'x', 'data.json': '{}', 'b.tsx': 42 });
    expect(p.join('\n')).toMatch(/\.\.\/secret\.ts: files are \.tsx or \.ts paths/);
    expect(p.join('\n')).toMatch(/data\.json: files are \.tsx or \.ts paths/);
    expect(p.join('\n')).toMatch(/b\.tsx: the file's content is text/);
    expect(p.join('\n')).toMatch(/places the view slack_draft, which views doesn't list/);
    expect(app({ 'App.tsx': '<VendorView app="slack_draft" />' }, { views: ['slack_draft'] })).toEqual([]);
  });

  it('limits how many files and how much code', () => {
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [i ? `f${i}.ts` : 'App.tsx', '']));
    expect(app(many)).toContain('at most 20 files');
    expect(app({ 'App.tsx': 'x'.repeat(200_001) }).join('\n')).toMatch(/at most 200000/);
  });

  it('copes with no files at all', () => {
    expect(checkSource({ tools: [] } as any)).toEqual(['files needs App.tsx, whose default export is the app']);
  });
});

describe('bindNamed (:name placeholders to $n)', () => {
  it('numbers each name once, in order, and passes objects as JSON', () => {
    const r = bindNamed('SELECT :a, :b, :a, :c', (n) => ({ a: 1, b: { x: [1] }, c: undefined } as any)[n]);
    expect(r).toEqual({ sql: 'SELECT $1, $2, $1, $3', params: [1, '{"x":[1]}', null] });
  });

  it('leaves casts and text without placeholders alone', () => {
    expect(bindNamed("SELECT :n::int, '2024-01-01'::date", () => 5)).toEqual({ sql: "SELECT $1::int, '2024-01-01'::date", params: [5] });
    expect(bindNamed('SELECT 1', () => 1)).toEqual({ sql: 'SELECT 1', params: [] });
  });
});

describe('resolveResultArgs ($result in a planned call)', () => {
  const result = { owner: { email: 'a@b.co' }, items: [{ id: 7 }, { id: 8 }] };

  it('takes the whole result, a path, or an array index', () => {
    expect(resolveResultArgs({ all: '$result', who: '$result.owner.email', second: '$result.items.1.id', n: 3 }, result))
      .toEqual({ all: result, who: 'a@b.co', second: 8, n: 3 });
  });

  it('reads a field of the first item when a path meets an array', () => {
    expect(resolveResultArgs({ id: '$result.items.id' }, result)).toEqual({ id: 7 });
  });

  it('is null where the path leads nowhere, and leaves other strings alone', () => {
    expect(resolveResultArgs({ x: '$result.nope.deeper', y: '$results', z: 'plain' }, result)).toEqual({ x: null, y: '$results', z: 'plain' });
    expect(resolveResultArgs({ x: '$result.a' }, null)).toEqual({ x: null });
  });
});

describe('parseTemplate (a skill\'s plan template)', () => {
  it('turns strings and {task} steps into to-do items', () => {
    expect(parseTemplate(['Read the data', { task: 'Chart it', output: 'chart.png', inputs: ['data.csv', 2], check: 'has axes' }])).toEqual([
      { task: 'Read the data', status: 'pending' },
      { task: 'Chart it', status: 'pending', output: 'chart.png', inputs: ['data.csv', '2'], check: 'has axes' },
    ]);
  });

  it('drops what is not a step, and is empty for what is not a list', () => {
    expect(parseTemplate([{ title: 'no task' }, null, 3, { task: 'ok' }])).toEqual([{ task: 'ok', status: 'pending' }]);
    expect(parseTemplate('do it')).toEqual([]);
    expect(parseTemplate(undefined)).toEqual([]);
  });
});

describe('dropEmptyOptional (placeholders models put in optional arguments)', () => {
  const tool = { params_schema: { type: 'object', required: ['id'], properties: { id: {}, note: {}, limit: {} } } };

  it('drops optional arguments given as null, "None", "undefined" or blank', () => {
    expect(dropEmptyOptional({ id: 'A-1', note: 'None', limit: null }, tool)).toEqual({ id: 'A-1' });
    expect(dropEmptyOptional({ id: 'A-1', note: '  ', limit: 'nil' }, tool)).toEqual({ id: 'A-1' });
  });

  it('keeps real values, and leaves required ones for the gate', () => {
    expect(dropEmptyOptional({ id: 'null', note: 'nullable field', limit: 0 }, tool)).toEqual({ id: 'null', note: 'nullable field', limit: 0 });
  });

  it('passes through what it cannot judge', () => {
    expect(dropEmptyOptional(['x'], tool)).toEqual(['x']);
    expect(dropEmptyOptional({ a: null }, undefined)).toEqual({ a: null });
    expect(dropEmptyOptional(null, tool)).toBeNull();
  });
});

describe('lambdaAllowed (the operator\'s list of Lambda functions)', () => {
  it('allows nothing without a list', () => {
    expect(lambdaAllowed('arn:aws:lambda:us-east-1:1:function:x', undefined)).toBe(false);
    expect(lambdaAllowed('x', '  ')).toBe(false);
  });

  it('matches exact names and prefixes ending in *', () => {
    const list = 'arn:aws:lambda:us-east-1:1:function:agentsql-tool-*, score_claim';
    expect(lambdaAllowed('arn:aws:lambda:us-east-1:1:function:agentsql-tool-enrich', list)).toBe(true);
    expect(lambdaAllowed('score_claim', list)).toBe(true);
    expect(lambdaAllowed('score_claim_v2', list)).toBe(false);
    expect(lambdaAllowed('arn:aws:lambda:us-east-1:1:function:other', list)).toBe(false);
  });

  it('does not let * in the middle or a bare * through by accident', () => {
    expect(lambdaAllowed('anything', 'agentsql-*-tool')).toBe(false);
    expect(lambdaAllowed('anything', '*')).toBe(true);
  });
});

describe('checkVisualBlock', () => {
  it('says why a diagram cannot be drawn, with a hint, and is empty when it can', async () => {
    expect(await checkVisualBlock({ lang: 'mermaid', code: 'flowchart LR\n  A --> B', index: 1, line: 3 } as any)).toEqual([]);
    const bad = await checkVisualBlock({ lang: 'mermaid', code: 'A --> B', index: 2, line: 9 } as any);
    expect(bad[0]).toMatch(/^mermaid block 2 \(answer line 9\): Mermaid can't draw it/);
    expect(bad[0]).toMatch(/Hint: start with the diagram type/);
  });

  it('reads a spec from a file it points to, and says when the file is missing', async () => {
    const block = { lang: 'chart', code: '{"src": "charts/q3.json"}', index: 1, line: 1 } as any;
    expect(await checkVisualBlock(block)).toEqual([]);
    expect((await checkVisualBlock(block, async () => undefined))[0]).toMatch(/points to charts\/q3\.json, but the conversation has no such file/);
    const chart = JSON.stringify({ type: 'bar', labels: ['Q1'], series: { sales: [1] } });
    expect(await checkVisualBlock(block, async () => chart)).toEqual([]);
  });
});

describe('toDashboard', () => {
  it('reads cards (objects or [label, value, note]), charts and tables', () => {
    const r = toDashboard({ title: 'Q3', cards: [['Revenue', '$4M', 'up'], { label: 'Users', value: 12 }],
      charts: [{ type: 'bar', labels: ['A'], series: { s: [1] } }], tables: [{ rows: [{ a: 1 }, [2, 3]] }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.cards).toEqual([{ label: 'Revenue', value: '$4M', note: 'up' }, { label: 'Users', value: '12', note: undefined }]);
    expect(r.value.charts).toHaveLength(1);
    expect(r.value.tables[0].columns).toEqual(['a', '1', '2']);
  });

  it('refuses what is not a dashboard, an empty one, and a broken chart', () => {
    expect(toDashboard([])).toMatchObject({ ok: false });
    expect(toDashboard({ title: 'Empty' })).toEqual({ ok: false, error: 'a dashboard needs cards, charts, tables or text' });
    expect(toDashboard({ charts: [{ type: 'bar' }] })).toMatchObject({ ok: false, error: expect.stringMatching(/^chart 1: /) });
  });

  it('keeps at most 12 cards', () => {
    const r = toDashboard({ cards: Array.from({ length: 20 }, (_, i) => [`c${i}`, i]) });
    expect(r.ok && r.value.cards.length).toBe(12);
  });
});
