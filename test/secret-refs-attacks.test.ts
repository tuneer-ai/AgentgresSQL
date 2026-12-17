/**
 * Keys typed into SQL are refused (CLAUDE.md §0): a model's key and a connection's token are given as env:NAME and read
 * where they are used. Each attack below tries to store a real secret in the catalog, where SQL history, logs and Studio
 * would show it; each must fail and store nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSQL } from '../src/client.js';
import { ACTIONS } from '../src/studio.js';
import { openTestDb } from './helpers.js';

let c: AgentSQL;
beforeAll(async () => { c = await openTestDb(); }, 60000);
afterAll(async () => { await c?.close(); });
const stored = async (name: string) => (await c.sql(`SELECT secret_ref FROM agentsql.models WHERE name = $1`, [name])).rows[0]?.secret_ref;

describe('a model\'s key is a reference, never the key', () => {
  it('takes env:NAME, or no reference at all', async () => {
    await c.sql(`SELECT agentsql.create_model('claude', 'anthropic', '{}'::jsonb, 'env:ANTHROPIC_API_KEY')`);
    expect(await stored('claude')).toBe('env:ANTHROPIC_API_KEY');
    await c.sql(`SELECT agentsql.create_model('nova', 'bedrock', '{"region":"us-east-1"}'::jsonb)`);
    expect(await stored('nova')).toBeNull();
  });

  for (const [what, ref] of [
    ['an Anthropic key', 'sk-ant-api03-abcdef'],
    ['an OpenAI-style key', 'sk-proj-123456'],
    ['a reference with a key glued on', 'env:ANTHROPIC_API_KEY sk-ant-api03-abcdef'],
    ['a name that is not a variable', 'env:my-key'],
    ['another scheme the executor cannot read', 'vault://llm/anthropic'],
    ['an empty reference', ''],
  ]) {
    it(`refuses ${what}`, async () => {
      await expect(c.sql(`SELECT agentsql.create_model('leaky', 'anthropic', '{}'::jsonb, $1)`, [ref])).rejects.toThrow(/AS100.*env:NAME/);
      expect(await stored('leaky')).toBeUndefined();
    });
  }

  it('refuses replacing a good reference with a key', async () => {
    await expect(c.createModel('claude', 'anthropic', {}, 'sk-ant-api03-abcdef')).rejects.toThrow(/env:NAME/);
    expect(await stored('claude')).toBe('env:ANTHROPIC_API_KEY');
  });

  it('refuses it through Studio too', async () => {
    await expect(ACTIONS.create_model({ name: 'studio_leak', provider: 'anthropic', secret_ref: 'sk-ant-api03-abcdef' }, { client: c, opts: {} } as any))
      .rejects.toThrow(/env:NAME/);
    expect(await stored('studio_leak')).toBeUndefined();
  });
});

describe('a connection\'s token is a reference, never the token', () => {
  it('still refuses a token typed into SQL, with the same check', async () => {
    await expect(c.sql(`SELECT * FROM agentsql.create_connection('gh', 'github', NULL, '{"token":"ghp_abc123"}'::jsonb)`)).rejects.toThrow(/AS105.*env:NAME/);
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.connections WHERE name = 'gh'`)).rows[0].n).toBe(0);
  });
});
