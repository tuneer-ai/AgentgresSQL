import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportSkill, importSkill, parseSkillMd } from '../src/skills.js';
import { systemPrompt } from '../src/models.js';
import { makeEnv } from './helpers.js';

type Env = Awaited<ReturnType<typeof makeEnv>>;
let env: Env;
beforeAll(async () => { env = await makeEnv(); }, 60000);
afterAll(async () => { await env?.close(); });

const tools = (run: any) => run.steps.filter((s: any) => ['tool', 'subagent', 'output'].includes(s.kind)).map((s: any) => `${s.tool_name}:${s.status}`);

describe('Skills', () => {
  it('imports an Agent Skills folder with its frontmatter, files and unlocked tools', async () => {
    const sk = await env.client.getSkill('refund-procedure');
    expect(sk.version).toBe(1);
    expect(sk.source).toBe('imported');
    expect(sk.unlocks_tools).toEqual(['issue_refund']);
    expect(sk.files).toEqual(['references/refund-policy.md']);
    expect(sk.frontmatter.metadata.owner).toBe('payments-team');
    expect(sk.instructions).toContain('# Refund procedure');
  });

  it('shows only names and descriptions until a skill is loaded', async () => {
    const prompt = systemPrompt({ agent: { instructions: 'Help.' }, skills: [{ name: 'refund-procedure', description: 'How to refund', loaded: false }] } as any);
    expect(prompt).toContain('- refund-procedure: How to refund');
  });

  it('loads a skill, reads its reference file, and uses the tool the skill unlocks', async () => {
    const id = await env.client.run('skilled_refund_agent', 'Order A-1042 arrived broken');
    await env.executor.runUntilIdle();
    const run = await env.client.getRun(id);
    expect(run.status).toBe('succeeded');
    expect(tools(run)).toEqual(['load_skill:committed', 'read_skill_file:committed', 'get_order:committed', 'fraud_check:committed', 'issue_refund:committed', 'final_answer:committed']);
    const load = run.steps.find((s: any) => s.tool_name === 'load_skill');
    expect(load.result.version).toBe(1);
    expect(load.result.unlocks_tools).toEqual(['issue_refund']);
    expect(run.steps.find((s: any) => s.tool_name === 'read_skill_file').result.content).toContain('Refunds above $800');
  });

  it('blocks a skill-unlocked tool until the skill is loaded, and tells the agent which skill to load', async () => {
    const id = await env.client.run('skilled_refund_agent', 'Order A-1043 arrived broken [eager]');
    await env.executor.runUntilIdle();
    const run = await env.client.getRun(id);
    const first = run.steps.find((s: any) => s.tool_name === 'issue_refund');
    expect(first.status).toBe('blocked');
    expect(first.policy_result[0].message).toContain('unlocked by skill refund-procedure');
    expect(run.status).toBe('succeeded');
    expect(run.output.decision).toBe('approve');
  });

  it('applies skill-scoped policies only to runs that loaded the skill', async () => {
    await env.client.sql(`INSERT INTO orders VALUES ('A-5000', 'c3', 850.00, 'delivered') ON CONFLICT DO NOTHING`);
    const skilled = await env.client.run('skilled_refund_agent', 'Order A-5000 is damaged');
    const plain = await env.client.run('refund_agent', 'Order A-5000 is damaged', { memory: 'off' });
    await env.executor.runUntilIdle();
    const s = await env.client.getRun(skilled);
    expect(s.output.decision).toBe('escalate');
    const blocked = s.steps.find((x: any) => x.tool_name === 'issue_refund');
    expect(blocked.policy_result.at(-1).policy).toBe('refund_skill_limit');
    // the agent without the skill is governed by refund_cap only: it waits for approval instead
    expect(await env.client.status(plain)).toBe('waiting');
    const p = await env.client.getRun(plain);
    expect(p.steps.find((x: any) => x.tool_name === 'issue_refund').policy_result.map((r: any) => r.policy)).not.toContain('refund_skill_limit');
    await env.client.cancel(plain);
  });

  it('refuses to load a skill that is not attached', async () => {
    await env.client.sql(`SELECT agentsql.create_skill('payments-admin', 'Admin operations', 'Do admin things.')`);
    const run = await env.client.run('skilled_refund_agent', 'Order A-1042 arrived broken', { sandbox: 'stub', mocks: [] });
    // propose directly through the executor functions to test the gate
    await env.client.sql(`SELECT * FROM agentsql.exec_claim_runs('gate-test', 50, 60)`);
    const r = await env.client.sql(`SELECT agentsql.exec_propose_steps($1, 'gate-test', '[{"tool":"load_skill","args":{"name":"payments-admin"}}]') AS s`, [run]);
    expect(r.rows[0].s[0].status).toBe('blocked');
    expect(r.rows[0].s[0].policy_result[0].message).toContain('not attached');
    await env.client.cancel(run);
    await env.client.sql(`UPDATE agentsql.runs SET status = 'runnable', lease_owner = NULL WHERE status = 'running' AND lease_owner = 'gate-test'`);
    await env.executor.runUntilIdle();
  });

  it('validates skill names', async () => {
    await expect(env.client.createSkill({ name: 'Bad_Name', description: 'x', body: 'x' })).rejects.toThrow(/AS103/);
  });

  it('drafts a skill from a learned plan, publishes it after review, and exports it as SKILL.md', async () => {
    // build a plan in memory
    await env.client.run('refund_agent', 'Order A-1042 arrived broken');
    await env.executor.runUntilIdle();
    const plan = (await env.client.sql(`SELECT plan_id FROM memory.plans WHERE scope = 'refund_memory' ORDER BY uses DESC LIMIT 1`)).rows[0];
    const v = await env.client.draftSkillFromPlan(plan.plan_id, 'learned-refund');
    expect(await env.client.getSkill('learned-refund')).toBeNull();          // drafts are invisible to agents
    const draft = await env.client.getSkill('learned-refund', v);
    expect(draft.status).toBe('draft');
    expect(draft.source).toBe('learned');
    expect(draft.instructions).toContain('## Procedure');
    expect(draft.instructions).toContain('`issue_refund`');
    await env.client.publishSkill('learned-refund', v);
    expect((await env.client.getSkill('learned-refund')).status).toBe('active');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-'));
    const out = await exportSkill(env.client, 'learned-refund', dir);
    const md = parseSkillMd(fs.readFileSync(path.join(out, 'SKILL.md'), 'utf8'));
    expect(md.frontmatter.name).toBe('learned-refund');
    expect(md.frontmatter.metadata.source).toBe('agentsql-memory');

    // round trip: export the imported skill and import it again as a new version
    const out2 = await exportSkill(env.client, 'refund-procedure', dir);
    expect(fs.readFileSync(path.join(out2, 'references', 'refund-policy.md'), 'utf8')).toContain('$800');
    const again = await importSkill(env.client, out2);
    expect(again.version).toBe(2);
    expect((await env.client.getSkill('refund-procedure')).unlocks_tools).toEqual(['issue_refund']);
  });
});
