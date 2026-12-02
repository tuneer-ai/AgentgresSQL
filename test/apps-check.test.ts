// Pingu's spec and checker for apps: the build-app skill's reference/surface.schema.json is the published
// form of src/app-schema.ts, its examples pass the database's checker, and validate_app (check_app) checks
// surfaces, entities, views, actions and automations exactly as saving would, saving nothing.
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { SURFACE_SPEC_SCHEMA } from '../src/app-schema.js';
import { openTestDb } from './helpers.js';

const REF = new URL('../examples/skills/build-app/reference/', import.meta.url);
let c: AgentSQL;
const check = async (kind: string, definition: unknown, options: unknown = {}) =>
  (await c.sql(`SELECT agentsql.validate_app($1, $2::jsonb, $3::jsonb) AS r`, [kind, JSON.stringify(definition), JSON.stringify(options)])).rows[0].r;
beforeAll(async () => {
  c = await openTestDb();
  await c.sql(`SELECT agentsql.create_entity('ticket', '[{"name":"title","type":"text","not_null":true},{"name":"status","type":"text","default":"open","check_in":["open","in_progress","closed"]}]', 'A ticket', 'apps', 'true', 'true')`);
  await c.sql(`SELECT agentsql.create_action('all_tickets', 'ticket', 'entity', '[]', 'All', NULL, '{"op":"list"}')`);
}, 60000);
afterAll(async () => { await c?.close(); });

describe('the spec Pingu reads', () => {
  it('reference/surface.schema.json is src/app-schema.ts', () => {
    expect(JSON.parse(fs.readFileSync(new URL('surface.schema.json', REF), 'utf8'))).toEqual(JSON.parse(JSON.stringify(SURFACE_SPEC_SCHEMA)));
  });

  it('every example passes the checker (structure)', async () => {
    const dir = new URL('examples/', REF);
    const files = fs.readdirSync(dir);
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const f of files) {
      const r = await check('surface', JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8')), { shape_only: true });
      expect(r, `${f}: ${JSON.stringify(r.problems)}`).toMatchObject({ ok: true });
    }
  });

  it('every component type the checker knows is in the schema, and no other', async () => {
    const src = fs.readFileSync(new URL('../sql/repeatable/R__15_surfaces.sql', import.meta.url), 'utf8');
    const known = /known constant text\[\] := ARRAY\[([^\]]+)\]/.exec(src)![1].match(/'([a-z]+)'/g)!.map((x) => x.slice(1, -1)).sort();
    const inSchema = (SURFACE_SPEC_SCHEMA.$defs.component.oneOf as any[]).map((x) => x.properties.type.const).sort();
    expect(inSchema).toEqual(known);
  });
});

describe('check_app', () => {
  it('surfaces: every problem at once; shape_only before the actions exist; nothing is saved', async () => {
    const spec = { title: 'T', pages: { a: { title: 'A', root: { type: 'table', rows: 'zz', columns: [{ field: 'x' }] } }, b: { title: 'B', root: { type: 'nope' } } } };
    const r = await check('surface', { name: 't', description: 'x', spec });
    expect(r.ok).toBe(false);
    expect(r.problems).toHaveLength(2);
    expect(r.problems[0]).toMatch(/^page a: table shows rows/);
    expect(r.problems[1]).toMatch(/^page b: unknown component type 'nope'/);
    const later = { title: 'T', data: { t: { action: 'not_yet' } }, root: { type: 'button', label: 'Go', action: 'also_not_yet' } };
    expect((await check('surface', later)).problems[0]).toMatch(/no action 'not_yet'/);
    expect(await check('surface', later, { shape_only: true })).toMatchObject({ ok: true, actions: ['not_yet', 'also_not_yet'] });
    expect(await check('surface', { name: 'ok', description: 'x', spec: { data: { t: { action: 'all_tickets' } }, root: { type: 'table', rows: 't', columns: [{ field: 'title' }] } } }))
      .toMatchObject({ ok: true });
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.surfaces`)).rows[0].n).toBe(0);
  });

  it('entities and views: made and rolled back', async () => {
    expect(await check('entity', { name: 'lead', description: 'A lead', columns: [{ name: 'name', type: 'text', required: true }, { name: 'score', type: 'integer', min: 0, max: 100 }] }))
      .toMatchObject({ ok: true });
    expect((await check('entity', { name: 'lead', description: 'A lead', columns: [{ name: 'name', type: 'string[][]' }] })).problems[0]).toMatch(/unsupported column type/);
    expect((await check('entity', { name: 'lead', description: 'x', access: 'custom', columns: [{ name: 'a', type: 'text' }], who_can_see: 'pg_sleep(1) > 0' })).problems[0]).toMatch(/calls pg_sleep/);
    expect(await check('entity', { name: 'by_status', description: 'Counts', view: { from: 'ticket', fields: [{ name: 'status', column: 'ticket.status' }, { name: 'n', agg: 'count' }] } }))
      .toMatchObject({ ok: true });
    expect((await check('entity', { name: 'v', description: 'x', view: { from: 'ticket', fields: [{ name: 'a', column: 'ticket.nope' }] } })).problems[0]).toMatch(/has no column nope/);
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.entities WHERE name <> 'ticket'`)).rows[0].n).toBe(0);
    expect((await c.sql(`SELECT to_regclass('apps.by_status') IS NULL AND to_regnamespace('agentsql_check') IS NULL AS gone`)).rows[0].gone).toBe(true);
  });

  it('actions and automations, with the parameters define_action would add', async () => {
    const r = await check('action', { name: 'close', description: 'Close', entity: 'ticket', op: 'update', when: { status: 'open' }, set: { status: ':status' } });
    expect(r).toMatchObject({ ok: true, params: [{ name: 'id' }, { name: 'status', type: 'string' }] });
    expect((await check('action', { name: 'x', description: 'x', entity: 'ticket', op: 'update', set: { nope: 1 } })).problems[0]).toMatch(/has no column nope/);
    expect((await check('action', { name: 'x', description: 'x', entity: 'nope', op: 'list' })).problems[0]).toMatch(/no entity "nope"/);
    expect((await check('automation', { name: 'a', description: 'x', entity: 'ticket', event: 'insert', action: 'nope' })).ok).toBe(false);
    expect((await c.sql(`SELECT count(*)::int AS n FROM agentsql.tools WHERE name LIKE 'checked_%' OR name = 'close'`)).rows[0].n).toBe(0);
  });
});
