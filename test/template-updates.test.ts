// "A new version of Pingu is available": Studio compares the templates it ships with what was installed
// (agentsql.bundle_installs, recorded by every import) and updates on request, keeping the agent's model.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { bundleFingerprint, importBundle } from '../src/bundles.js';
import { ACTIONS, QUERIES } from '../src/studio.js';

const shipped = JSON.parse(fs.readFileSync(new URL('../studio/public/templates/super.json', import.meta.url), 'utf8'));
let c: AgentSQL; let dir: string;
const ctx = () => ({ client: c, opts: { staticDir: dir } }) as any;
const ship = (b: any) => fs.writeFileSync(path.join(dir, 'templates', 'super.json'), JSON.stringify(b));

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('mine', 'scripted');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentgres-studio-'));
  fs.mkdirSync(path.join(dir, 'templates'));
  ship(shipped);
}, 120000);
afterAll(async () => { await c?.close(); });

describe('template updates', () => {
  it('a template that isn\'t installed never shows an update', async () => {
    expect(await QUERIES.template_updates({}, ctx())).toEqual([]);
  });

  it('the shipped fingerprint is the content\'s, and an import records it', async () => {
    expect(bundleFingerprint(shipped)).toBe(shipped.fingerprint);
    expect(bundleFingerprint({ ...shipped, description: 'other words', notes: 'x' })).toBe(shipped.fingerprint);   // not the prose
    await importBundle(c, shipped, { model: 'mine' });
    expect((await c.sql(`SELECT fingerprint, released, agents FROM agentsql.bundle_installs`)).rows)
      .toEqual([{ fingerprint: shipped.fingerprint, released: shipped.released, agents: ['app_builder', 'super_agent'] }]);
    expect(await QUERIES.template_updates({}, ctx())).toEqual([]);   // up to date
  }, 120000);

  it('a newer version shipped: shown, and Update installs it on the model Pingu uses', async () => {
    const next = JSON.parse(JSON.stringify(shipped));
    next.agents[next.agents.length - 1].instructions += '\n- Be brief.';
    next.fingerprint = bundleFingerprint(next); next.released = '2099-01-01';
    ship(next);
    const ups = await QUERIES.template_updates({}, ctx()) as any[];
    expect(ups).toEqual([expect.objectContaining({ file: 'super.json', agent: 'super_agent', model: 'mine', released: '2099-01-01', installed_released: shipped.released })]);
    const before = (await c.sql(`SELECT version FROM agentsql.agents WHERE name = 'super_agent' AND is_current`)).rows[0].version;
    await ACTIONS.update_template({ file: 'super.json' }, ctx());
    const after = (await c.sql(`SELECT version, model, instructions FROM agentsql.agents WHERE name = 'super_agent' AND is_current`)).rows[0];
    expect(after.version).toBe(before + 1);
    expect(after.model).toBe('mine');
    expect(after.instructions).toMatch(/Be brief\.$/);
    expect(await QUERIES.template_updates({}, ctx())).toEqual([]);
  }, 120000);

  it('installed before versions were recorded: shown as out of date', async () => {
    await c.sql(`DELETE FROM agentsql.bundle_installs`);
    expect((await QUERIES.template_updates({}, ctx()) as any[]).map((u) => [u.agent, u.installed_released])).toEqual([['super_agent', null]]);
  });
});
