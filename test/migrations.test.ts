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
});
