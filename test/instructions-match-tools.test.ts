// The data-analysis skill still said Python had "no files" and that data reaches it "through input": a model
// following it retyped an attached CSV into write_file (empty content, the same call again and again) and pasted
// a script into run_python. Instructions drift from what the tools can do; this keeps them in step.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { APP_BUILDER, APP_BUILDER_INSTRUCTIONS, APP_BUILDER_SKILLS, setupSuper, SUPER_AGENT, SUPER_INSTRUCTIONS, SUPER_SKILLS } from '../examples/super.js';
import { DEFINE_ACTION_TOOL, DEFINE_AUTOMATION_TOOL, DEFINE_APP_TOOL, DEFINE_CONNECTOR_TOOL, DEFINE_ENTITY_TOOL, DEFINE_SURFACE_TOOL, READ_APP_TOOL } from '../src/executor.js';

const SKILLS = path.join(__dirname, '..', 'examples', 'skills');
const texts: [string, string][] = [['instructions', SUPER_INSTRUCTIONS], ['app_builder instructions', APP_BUILDER_INSTRUCTIONS]];
for (const k of [...SUPER_SKILLS, ...APP_BUILDER_SKILLS]) texts.push([`skill ${k}`, readFileSync(path.join(SKILLS, k, 'SKILL.md'), 'utf8')]);

// sayings that tell a model to move data by copying it, or claim limits the sandbox no longer has
const STALE: [RegExp, string][] = [
  [/no files/i, 'Python opens workspace files'],
  [/through `?input`?/i, 'data reaches Python by file path, not through input'],
  [/(content|contents|text)[^.]*\bas `?input`?/i, 'pass a path, not contents, as input'],
  [/no packages|no pandas/i, 'optional packages (matplotlib, pandas) load when set up'],
  [/no search key/i, 'web search is SearXNG, no key'],
  [/passing the script as `?code`?/i, 'run scripts by reference (script: skill:<name>/<path>)'],
];

let c: AgentSQL; let tools: { name: string; description: string; params_schema: any }[] = [];
beforeAll(async () => {
  c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' });
  const agentTools: string[] = (await c.sql(`SELECT array_agg(DISTINCT x) AS t FROM agentsql.agents, unnest(tools) x WHERE name = ANY ($1) AND is_current`, [[SUPER_AGENT, APP_BUILDER]])).rows[0].t;
  tools = (await c.sql(`SELECT name, description, params_schema FROM agentsql.tools WHERE is_current AND name = ANY ($1)`, [agentTools])).rows;
  // build_apps: the define_* built-ins
  tools.push(...[DEFINE_ENTITY_TOOL, DEFINE_ACTION_TOOL, DEFINE_SURFACE_TOOL, DEFINE_AUTOMATION_TOOL, DEFINE_CONNECTOR_TOOL, DEFINE_APP_TOOL, READ_APP_TOOL]
    .map((t) => ({ name: t.name, description: t.description, params_schema: t.params_schema })));
  for (const t of tools) texts.push([`tool ${t.name}`, t.description]);
}, 120000);
afterAll(async () => { await c?.close(); });

describe('instructions match what the tools can do', () => {
  it('nothing tells the model to copy data into a call, or claims a limit the sandbox doesn\'t have', () => {
    const found = texts.flatMap(([where, t]) => STALE.filter(([re]) => re.test(t)).map(([re, why]) => `${where}: ${re} (${why})`));
    expect(found).toEqual([]);
  });

  it('every tool (or tool parameter) named in the instructions and skills exists', () => {
    const builtins = ['load_skill', 'read_skill_file', 'update_plan', 'ask_user', 'final_answer', 'recall', 'remember', 'search_chats', 'read_chat'];
    const filekit = ['save_pdf', 'save_xlsx', 'read_table'];
    const params = tools.flatMap((t) => [...Object.keys(t.params_schema?.properties ?? {}),   // e.g. web_fetch's save_as
      ...Object.values<any>(t.params_schema?.properties ?? {}).flatMap((p) => [...Object.keys(p.items?.properties ?? {}), ...(p.enum ?? [])])]);
    const known = new Set([...tools.map((t) => t.name), ...params, ...builtins, ...filekit]);
    const named = texts.flatMap(([where, t]) => [...t.matchAll(/`([a-z]+_[a-z_]+)(?:\(|`)/g)].map((m) => [where, m[1]] as const));
    expect(named.filter(([, n]) => !known.has(n)).map(([w, n]) => `${w}: ${n}`)).toEqual([]);
  });

  it('every skill script referenced as skill:<name>/<path> exists', () => {
    const refs = texts.flatMap(([where, t]) => [...t.matchAll(/skill:([a-z-]+)\/([\w./-]+\.py)/g)].map((m) => [where, m[1], m[2]] as const));
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.filter(([, k, p]) => !existsSync(path.join(SKILLS, k, p))).map(([w, k, p]) => `${w}: ${k}/${p}`)).toEqual([]);
  });
});
