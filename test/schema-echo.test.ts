// A weak model required to call a tool, with no real next step, called every workspace tool with its parameter
// types: write_file(path: "string"), run_python(code: "string", input: "string (optional)"). Each call was
// refused, and the model sent the same batch again. Now such a turn runs nothing and gets one note; two in a
// row and the next turn is the answer. Also: a skill's file can be read without loading the skill first.
import { describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor, isSchemaEcho } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

const ECHO = [{ name: 'write_file', args: { path: 'string', content: 'string' } }, { name: 'read_file', args: { path: 'string' } },
  { name: 'run_python', args: { code: 'string', input: 'string (optional)' } }];

describe('tools called with their types instead of values', () => {
  it('is recognised', () => {
    expect(isSchemaEcho({ path: 'string', content: 'String' })).toBe(true);
    expect(isSchemaEcho({ code: 'string', input: 'string (optional)' })).toBe(true);
    expect(isSchemaEcho({ q: '{{query}}', count: 5 })).toBe(true);
    expect(isSchemaEcho({ path: 'notes.md', content: 'string' })).toBe(false);
    expect(isSchemaEcho({})).toBe(false);
  });

  it('runs nothing, gets one note a turn, and after two such turns the next is the answer', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await setupSuper(c, { model: 'scripted' });
    const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({ [SUPER_AGENT]: (s: any) =>
      s.finalOnly ? { final: { answer: 'Here is what I found.' } } : { toolCalls: ECHO } } as any) });
    const id = await c.run(SUPER_AGENT, 'write a report'); await ex.runUntilIdle();
    const r = await c.getRun(id);
    expect([r.status, r.output]).toEqual(['succeeded', { answer: 'Here is what I found.' }]);
    const steps = (await c.sql(`SELECT kind, status, args->>'reason' AS reason FROM agentsql.steps WHERE run_id = $1 AND kind <> 'plan' ORDER BY seq`, [id])).rows;
    expect(steps.filter((x: any) => x.kind === 'tool')).toEqual([]);   // not one blocked call
    expect(steps.filter((x: any) => x.reason === 'schema_echo')).toHaveLength(2);
    await c.close();
  }, 120000);

  it('"string (optional)" mixed into a real turn is refused like "string"; a skill file is read without loading the skill', async () => {
    const c = await AgentSQL.open('pglite');
    await c.createModel('scripted', 'scripted');
    await setupSuper(c, { model: 'scripted' });
    const ex = new Executor({ db: c.db, id: 'x', model: new ScriptedModel({ [SUPER_AGENT]: (s: any) => s.last('read_skill_file')
      ? { final: { answer: JSON.stringify([s.last('read_skill_file').status, s.last('run_python').message]) } }
      : { toolCalls: [{ name: 'read_skill_file', args: { name: 'research-report', path: 'references/source-quality.md' } },
                      { name: 'run_python', args: { code: 'print(1)', input: 'string (optional)' } }] } } as any) });
    const id = await c.run(SUPER_AGENT, 'outline'); await ex.runUntilIdle();
    expect(JSON.parse((await c.getRun(id)).output.answer)).toEqual(['committed',
      'placeholder_args: input is "string (optional)", the parameter\'s type or a placeholder, not a value: call run_python again with the real input']);
    await c.close();
  }, 120000);
});
