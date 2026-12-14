/**
 * An answer's charts, dashboards, whiteboards and Mermaid diagrams must draw (src/visual-check.ts): a broken one goes
 * back to the agent with what is wrong, before the person sees an error box. A sequence diagram with a ";" in a
 * message ("Persist plan; state = PLANNED") reached the chat as "Parse error on line 28".
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';
import { repairMermaid } from '../src/visual-spec.js';
import { checkVisuals, visualBlocks } from '../src/visual-check.js';

const fence = (lang: string, body: string) => '```' + lang + '\n' + body + '\n```';

describe('repairs and checks', () => {
  it('writes a ";" inside a sequence message or note as #59;, and leaves everything else alone', () => {
    expect(repairMermaid('sequenceDiagram\n  QC->>MDB: Persist plan; state = PLANNED\n  Note over A,B: a; b\n  A->>B: ok'))
      .toBe('sequenceDiagram\n  QC->>MDB: Persist plan#59; state = PLANNED\n  Note over A,B: a#59; b\n  A->>B: ok');
    expect(repairMermaid('flowchart TB\n  a --> b; b --> c')).toBe('flowchart TB\n  a --> b; b --> c');
  });

  it('finds the visual blocks in an answer', () => {
    const text = `Intro\n\n${fence('chart', '{"series": [1]}')}\n\n${fence('python', 'x = 1')}\n\n~~~mermaid\nflowchart TB\n  a --> b\n~~~\n`;
    expect(visualBlocks(text).map((b) => [b.lang, b.index, b.line])).toEqual([['chart', 1, 3], ['mermaid', 2, 11]]);
  });

  it('passes blocks that draw, including a sequence diagram with a ";" in a message', async () => {
    const ok = [fence('chart', '{"type": "bar", "labels": ["a"], "series": {"x": [1]}}'), fence('mermaid', 'flowchart TB\n  a["A (x)"] --> b'),
      fence('mermaid', 'sequenceDiagram\n  QC->>MDB: Persist plan; state = PLANNED\n  alt ok\n    A->>B: x\n  end'),
      fence('whiteboard', '{"columns": {"Ideas": ["a"]}}')].join('\n\n');
    expect(await checkVisuals(ok)).toEqual([]);
  });

  it('says what is wrong, where, and how to fix it', async () => {
    const [mermaid] = await checkVisuals(`Text\n\n${fence('mermaid', 'flowchart TB\n  a[x --> b')}`);
    expect(mermaid).toMatch(/^mermaid block 1 \(answer line 3\): Mermaid can.t draw it: Parse error on line \d/);
    expect(mermaid).toMatch(/at "a\[x --> b"/);
    expect(mermaid).toMatch(/Hint: .*double quotes/);
    const [unclosed] = await checkVisuals(fence('mermaid', 'sequenceDiagram\n  alt ok\n    A->>B: x'));
    expect(unclosed).toMatch(/has its own end/);
    const [chart] = await checkVisuals(fence('chart', '{"type": "radar", "series": [1]}'));
    expect(chart).toMatch(/^chart block 1 .*type is one of/);
  });

  it('checks a block that points to a file against the file', async () => {
    const files: Record<string, string> = { 'work/dashboard.json': '{"cards": [{"label": "Runs", "value": 3}]}', 'work/bad.json': '{"charts": [{"type": "bar"}]}' };
    const read = async (src: string) => files[src] ?? files[`work/${src}`];
    expect(await checkVisuals(fence('dashboard', '{"src": "work/dashboard.json"}'), read)).toEqual([]);
    expect((await checkVisuals(fence('dashboard', '{"src": "bad.json"}'), read))[0]).toMatch(/\(from bad\.json\): chart 1: series/);
    expect((await checkVisuals(fence('chart', '{"src": "work/none.json"}'), read))[0]).toMatch(/no such file: save it first/);
  });
});

describe('the executor sends a broken block back', () => {
  let c: AgentSQL; let ex: Executor;
  const broken = fence('mermaid', 'flowchart TB\n  a[x --> b');
  const fixed = fence('mermaid', 'flowchart TB\n  a[x] --> b');
  // answers with a broken diagram, then with the diagram fixed once it is told what's wrong
  const fixer: Script = (s) => ({ final: { answer: s.revision ? `Here it is.\n\n${fixed}` : `Here it is.\n\n${broken}` } });
  const stubborn: Script = () => ({ final: { answer: `Here it is.\n\n${broken}` } });
  beforeAll(async () => {
    c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await c.createAgent({ name: 'drawer', model: 'scripted', tools: [], instructions: 'x' });
    await c.createAgent({ name: 'stubborn', model: 'scripted', tools: [], instructions: 'x' });
    await c.createAgent({ name: 'unchecked', model: 'scripted', tools: [], instructions: 'x', check_visuals: false } as any);
    ex = new Executor({ db: c.db, model: new ScriptedModel({ drawer: fixer, stubborn, unchecked: stubborn }) });
  }, 120000);
  afterAll(async () => { await ex?.stop(); await c?.close(); });
  const result = async (agent: string) => {
    const id = await c.run(agent, 'draw it');
    await ex.runUntilIdle();
    const run = (await c.sql(`SELECT status, output FROM agentsql.runs WHERE run_id = $1`, [id])).rows[0];
    const checks = (await c.sql(`SELECT args FROM agentsql.steps WHERE run_id = $1 AND kind = 'check' ORDER BY seq`, [id])).rows.map((r: any) => r.args);
    return { run, checks };
  };

  it('fixes it on the next turn', async () => {
    const { run, checks } = await result('drawer');
    expect(run.status).toBe('succeeded');
    expect(run.output.answer).toContain('a[x] --> b');
    expect(checks).toHaveLength(1);
    expect(checks[0].verdict).toBe('revise');
    expect(checks[0].reason).toMatch(/visual_blocks: mermaid block 1 .*Parse error.*Fix the block and answer again/);
  });

  it('after two tries the answer goes through (the chat shows the error), and the run does not fail', async () => {
    const { run, checks } = await result('stubborn');
    expect(run.status).toBe('succeeded');
    expect(checks.filter((k: any) => k.verdict === 'revise')).toHaveLength(2);
  });

  it('check_visuals: false turns it off', async () => {
    const { run, checks } = await result('unchecked');
    expect(run.status).toBe('succeeded');
    expect(checks).toHaveLength(0);
  });
});
