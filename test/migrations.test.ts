import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openPGlite, type Db } from '../src/db.js';
import { MigrationError, migrationStatus, newMigration, readMigrations, runMigrations, sqlDir } from '../src/migrations.js';
import { openTestDb } from './helpers.js';

function tmpDir(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-mig-'));
  for (const [f, sql] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), sql);
  }
  return dir;
}
const write = (dir: string, f: string, sql: string) => fs.writeFileSync(path.join(dir, f), sql);
const count = async (db: Db, sql: string) => Number((await db.query(sql)).rows[0].n);

describe('migrations', () => {
  it('applies the AgentSQL schema once and then does nothing', async () => {
    const client = await openTestDb();   // already migrated
    const st = await migrationStatus(client.db);
    expect(st.length).toBe(readMigrations(sqlDir()).length);
    expect(st.every((m) => m.state === 'applied')).toBe(true);
    expect(await runMigrations(client.db)).toEqual([]);
    await client.close();
  });

  it('adopts a database built by the old loader (all files run directly)', async () => {
    const db = await openPGlite();
    // the old loader ran what is now the baseline plus the function files of its day; later versioned
    // files, and function files that need them (R__09 grants needs V0004), are new
    for (const m of readMigrations(sqlDir()).filter((m) => (m.kind === 'repeatable' && m.version < 'R__09') || m.version === '0001')) await db.exec(m.sql);
    const ran = await runMigrations(db);
    expect(ran[0]).toBe('migrations/V0001__baseline.sql');
    expect(ran).toContain('migrations/V0002__tool_result_size_limit.sql');
    expect((await migrationStatus(db)).every((m) => m.state === 'applied')).toBe(true);
    await db.close();
  });

  it('runs versioned files in order, each once, and repeatables after them', async () => {
    const dir = tmpDir({
      'migrations/V1__t.sql': 'CREATE TABLE t (id int);',
      'migrations/V2__col.sql': 'ALTER TABLE t ADD COLUMN name text;',
      'repeatable/R__f.sql': `CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT count(*)::int FROM t $$;`,
    });
    const db = await openPGlite();
    expect(await runMigrations(db, { dir })).toEqual(['migrations/V1__t.sql', 'migrations/V2__col.sql', 'repeatable/R__f.sql']);
    expect(await runMigrations(db, { dir })).toEqual([]);

    write(dir, 'migrations/V3__idx.sql', 'CREATE INDEX t_name ON t (name);');
    expect(await runMigrations(db, { dir })).toEqual(['migrations/V3__idx.sql']);

    write(dir, 'repeatable/R__f.sql', `CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 42 $$;`);
    expect(await runMigrations(db, { dir })).toEqual(['repeatable/R__f.sql']);
    expect((await db.query('SELECT f() AS v')).rows[0].v).toBe(42);
    await db.close();
  });

  it('refuses an edited versioned file and an out-of-order one', async () => {
    const dir = tmpDir({ 'migrations/V1__t.sql': 'CREATE TABLE t (id int);', 'migrations/V3__u.sql': 'CREATE TABLE u (id int);' });
    const db = await openPGlite();
    await runMigrations(db, { dir });

    write(dir, 'migrations/V1__t.sql', 'CREATE TABLE t (id bigint);');
    await expect(runMigrations(db, { dir })).rejects.toThrow(/changed after it was applied/);
    expect((await migrationStatus(db, { dir })).find((m) => m.version === '1')?.state).toBe('changed');
    write(dir, 'migrations/V1__t.sql', 'CREATE TABLE t (id int);');

    write(dir, 'migrations/V2__late.sql', 'CREATE TABLE late (id int);');
    await expect(runMigrations(db, { dir })).rejects.toBeInstanceOf(MigrationError);
    expect(await runMigrations(db, { dir, outOfOrder: true })).toEqual(['migrations/V2__late.sql']);
    await db.close();
  });

  it('rolls back a failed migration completely', async () => {
    const dir = tmpDir({ 'migrations/V1__bad.sql': 'CREATE TABLE a (id int);\nCREATE TABLE b (id int REFERENCES nope);' });
    const db = await openPGlite();
    await expect(runMigrations(db, { dir })).rejects.toThrow(/V1__bad.sql failed/);
    expect(await count(db, `SELECT count(*) AS n FROM pg_tables WHERE tablename = 'a'`)).toBe(0);
    expect(await count(db, `SELECT count(*) AS n FROM agentsql.schema_migrations`)).toBe(0);

    write(dir, 'migrations/V1__bad.sql', 'CREATE TABLE a (id int);');
    expect(await runMigrations(db, { dir })).toEqual(['migrations/V1__bad.sql']);
    await db.close();
  });

  it('rejects bad file names and duplicate versions', () => {
    expect(() => readMigrations(tmpDir({ 'migrations/001_x.sql': '' }))).toThrow(/V<number>__<name>/);
    expect(() => readMigrations(tmpDir({ 'migrations/V1__a.sql': '', 'migrations/V01__b.sql': '' }))).toThrow(/used by both/);
  });

  it('creates the next migration file', () => {
    const dir = tmpDir({ 'migrations/V0007__x.sql': '' });
    const f = newMigration('Add thread tags', { dir });
    expect(path.basename(f)).toBe('V0008__add_thread_tags.sql');
  });

  it('lets only one of several concurrent migrators apply each file', async () => {
    const dir = tmpDir({
      'migrations/V1__t.sql': 'CREATE TABLE t (id int);',   // not idempotent: a second run would fail
      'repeatable/R__f.sql': 'CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;',
    });
    const client = await openTestDb();
    if (client.db.kind !== 'postgres') { await client.close(); return; }   // PGlite has one connection
    await client.sql('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await client.sql(`DELETE FROM agentsql.schema_migrations`);
    await Promise.all([1, 2, 3, 4].map(() => runMigrations(client.db, { dir })));
    expect(await count(client.db, `SELECT count(*) AS n FROM agentsql.schema_migrations`)).toBe(2);
    await client.close();
  });

  // Released versioned migrations are frozen: a database that applied one refuses to start if the
  // file changes. To change the schema, add a new migration and its checksum here.
  it('keeps released versioned migrations unchanged', () => {
    const released: Record<string, string> = {
      '0001': 'd0cbc6326e99f956f6f6797e7e8efa60a389aef101fbe5744c1d3ff75b89fcca',
      '0002': 'db30aecc2d4a2b2eab5f61e2269392e23c5f01805d033d2900c016fb314e42e9',
      '0003': 'f97c06f994efd338f921f0cf251b5f93114e51fae69ca4f86be5b838288d0232',
      '0004': '128b434e39cbc79e969c4c3f06b68bc13777a3164103d8160b656a583d9ccbf4',
      '0005': '2fa9fc93895c1feef70c6da0816f7f030ef33aa7ecd5fa0ad2acea57f08028be',
      '0006': '53bcafffe691cc48adeb6002f099593d6fdbe5a569128d4c0be7de772595698a',
      '0007': 'dc29a762d5ce4876c979cbb06d851f9cd70cb295bc40618bca1ce422502a77ae',
      '0008': '9e85af64b656c295ff08fda8fe46488820808288e47a7cb70111dee3302cfae9',
      '0009': '7f2ed0a9046c9bfe498909075135c8304cae7a7e2536ed9277e8c9241401cd77',
      '0010': '9ee1d50130a42e71dd4aa6c0e8018a535acfec25844725ce55935803eb717c4e',
      '0011': 'a1ad16f8ceb6ff3bea3e36868543bc05c0a2288654aeec00cf44e963671a857c',
      '0012': '1220861db0b5a882c887665309ed787511aa0aeed64b6f84827444da484f6701',
      '0013': '636e0a2bb76b813a0da4b086a21e754b3052db8ab8a7cc673e4330003109773b',
      '0014': 'a9568630fd0ca70558b595ca348278a4c5719af222c2637a87954037424213db',
      '0015': 'e983a193afe669760aacd0fd2dd28b03e027fb20df6a5f8799f5d8cc1fac211c',
      '0016': '0a8341fd51e103041df340c4453e2c609cd007399581d9a2e6faca8938e47898',
      '0017': 'd6c81942d8be1f6467b4a8f61075744070fb04ae1063b14bc5ff6bbf1492fcee',
      '0018': '26259e0cdda14f20c22de2be70b2777f5b87418c0b755c1149217ba7d81ddbc1',
      '0019': '27f2f3906cdabd8e8c42f5cc6c531f8a2224ba2f39d936dad6249c7329c038aa',
      '0020': 'f4f14112dca6dac4ae18aed60d651ad09cb771ae4c5d768a6394464ba08e1f45',
      '0021': 'afea79742f113f32030351e6ec2ea44b80e89758b75cebdb02b9a0ab5437b811',
      '0022': '9d7e5f866d678b286beec0623d9d50bc093044702eb543d300dfcfd3a7f6d94a',
      '0023': '482eba271bdfa83706fec6cc0c1c86a85eb67f5b904c32a308225ada31fdcc53',
      '0024': 'c667a9f0e90ba392db897cadbd5870765720c54d81bad36517f0012272ad9ce4',
      '0025': '946032d08361a3e72c5ee0a9e43b1b29f7a620a83b8e2be4b80bcd67a3960182',
      '0026': '7aaadbfa15eebcade727c84dfb5ae5fb1d31d72de44aeba337aeffc7ea5cc493',
      '0027': 'bbce73061cd71328a115d6014b1420ab334164a7d886ae66c5d59b3af710b0cf',
      '0028': '421fd4f9c223eaf0ced63e3224d42932378631b082a4aafbba995ecfc0917e89',
      '0029': '9a9fd5db2112953ea81a43d58ed076d1b83c42a721430a67d5739d9128c624cf',
    };
    const files = readMigrations(sqlDir()).filter((m) => m.kind === 'versioned');
    for (const m of files) {
      expect(released[m.version], `${m.file} is new: add its checksum to this test`).toBeDefined();
      expect(m.checksum, `${m.file} was edited after release; put the change in a new migration`).toBe(released[m.version]);
    }
  });

  describe('V0004, edited after release', () => {
    const versionedUpTo5 = (v4: string) => {
      const files: Record<string, string> = {};
      for (const m of readMigrations(sqlDir()).filter((m) => m.kind === 'versioned' && m.version <= '0005')) {
        files[m.file] = m.version === '0004' ? v4 : m.sql;
      }
      return tmpDir(files);
    };
    const schemaHasFollowup = async (db: Db) => {
      const cols = (await db.query(`SELECT table_name || '.' || column_name AS c FROM information_schema.columns
        WHERE (table_name, column_name) IN (('grants','bundle_root'),('eval_runs','started_by'),('budgets','created_by'))`)).rows.map((r: any) => r.c).sort();
      expect(cols).toEqual(['budgets.created_by', 'eval_runs.started_by', 'grants.bundle_root']);
      const idx = (await db.query(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'agentsql'
        AND indexname IN ('grants_unique','grants_bundle','runs_idempotency')`)).rows;
      expect(idx.map((r: any) => r.indexname).sort()).toEqual(['grants_bundle', 'grants_unique', 'runs_idempotency']);
      expect(idx.find((r: any) => r.indexname === 'grants_unique').indexdef).toMatch(/COALESCE\(bundle_id/i);
      expect(await count(db, `SELECT count(*) AS n FROM pg_constraint WHERE conname = 'runs_tenant_id_idempotency_key_key'`)).toBe(0);
      expect((await migrationStatus(db)).every((m) => m.state === 'applied')).toBe(true);
      expect(await runMigrations(db)).toEqual([]);
    };

    it('a database that applied the released V0004 gets the later changes from V0006', async () => {
      const db = await openPGlite();
      const v4 = readMigrations(sqlDir()).find((m) => m.version === '0004')!.sql;
      await runMigrations(db, { dir: versionedUpTo5(v4) });
      const ran = await runMigrations(db);
      expect(ran).toContain('migrations/V0006__grants_followup.sql');
      await schemaHasFollowup(db);
      await db.close();
    });

    it('a database that applied the edited V0004 starts, and V0006 changes nothing it lacks', async () => {
      const db = await openPGlite();
      const edited = fs.readFileSync(new URL('./fixtures/migrations/V0004-as-edited.sql', import.meta.url), 'utf8');
      await runMigrations(db, { dir: versionedUpTo5(edited) });
      const log: string[] = [];
      const ran = await runMigrations(db, { log: (l) => log.push(l) });
      expect(ran).toContain('migrations/V0006__grants_followup.sql');
      expect(log).toContain('migrations/V0004__principals_grants.sql: recorded the released version of this file');
      await schemaHasFollowup(db);
      await db.close();
    });

    it('any other edit to V0004 is still refused', async () => {
      const db = await openPGlite();
      const v4 = readMigrations(sqlDir()).find((m) => m.version === '0004')!.sql;
      await runMigrations(db, { dir: versionedUpTo5(v4 + '\n-- edited\n') });
      await expect(runMigrations(db)).rejects.toThrow(/V0004__principals_grants.sql was changed after it was applied/);
      await db.close();
    });
  });
});
