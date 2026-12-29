/**
 * The Postgres adapter's use of pooled connections (src/db.ts): every kind of query leaves its connection clean for the
 * next one, or drops it. One connection in the pool, so a connection left mid-transaction would fail what follows.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openPostgres, type Db } from '../src/db.js';

const url = process.env.AGENTSQL_TEST_PG;
const table = `probe_${process.pid}`;
let db: Db;
beforeAll(async () => { if (url) { db = await openPostgres(url, {}, 1); await db.query(`CREATE TABLE ${table} (x int)`); } });
afterAll(async () => { await db?.query(`DROP TABLE IF EXISTS ${table}`); await db?.close(); });

describe.skipIf(!url)('Postgres connections', () => {
  it('a script with its own BEGIN that fails is rolled back on its connection', async () => {
    await expect(db.query('BEGIN; SELECT 1/0;')).rejects.toThrow(/division by zero/);
    expect((await db.query('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
    await expect(db.exec('BEGIN; SELECT 1/0;')).rejects.toThrow(/division by zero/);
    expect((await db.query('SELECT 2 AS two')).rows).toEqual([{ two: 2 }]);
  });

  it('a failed plain query keeps the connection and its session settings', async () => {
    await db.query(`SELECT set_config('agentsql.probe', 'kept', false)`);
    await expect(db.query('SELECT 1/0')).rejects.toThrow();
    expect((await db.query(`SELECT current_setting('agentsql.probe', true) AS v`)).rows[0].v).toBe('kept');
  });

  it('a read-only query cannot write, runs one statement, and undoes the settings it changed', async () => {
    await expect(db.queryReadOnly(`INSERT INTO ${table} VALUES (1)`)).rejects.toThrow(/read-only/);
    await expect(db.queryReadOnly('SELECT 1; COMMIT')).rejects.toThrow();
    await db.queryReadOnly(`SELECT set_config('agentsql.probe', 'changed', false)`);
    expect((await db.query(`SELECT current_setting('agentsql.probe', true) AS v`)).rows[0].v).toBe('kept');
    expect((await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(0);
  });

  it('a transaction commits its work, or none of it', async () => {
    await db.transaction(async (q) => { await q(`INSERT INTO ${table} VALUES ($1)`, [1]); await q(`INSERT INTO ${table} VALUES ($1)`, [2]); });
    await expect(db.transaction(async (q) => { await q(`INSERT INTO ${table} VALUES ($1)`, [3]); throw new Error('stop'); })).rejects.toThrow('stop');
    await expect(db.transaction(async (q) => { await q(`INSERT INTO ${table} VALUES (4); COMMIT`); })).rejects.toThrow();
    expect((await db.query(`SELECT array_agg(x ORDER BY x) AS xs FROM ${table}`)).rows[0].xs).toEqual([1, 2]);
    expect(await db.transaction(async (q) => (await q(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, { readOnly: true })).toBe(2);
  });

  it('a system query runs without the session\'s principal, and leaves it set', async () => {
    await db.query(`SELECT set_config('agentsql.principal', 'mal', false)`);
    expect((await db.querySystem!(`SELECT current_setting('agentsql.principal', true) AS p`)).rows[0].p).toBe('');
    expect((await db.query(`SELECT current_setting('agentsql.principal', true) AS p`)).rows[0].p).toBe('mal');
    await expect(db.querySystem!('SELECT 1/0')).rejects.toThrow();
    expect((await db.query('SELECT 3 AS three')).rows).toEqual([{ three: 3 }]);
  });

  it('a connection that dies mid-query is dropped without crashing, and the next query gets a new one', async () => {
    const before = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await expect(db.queryReadOnly('SELECT pg_terminate_backend(pg_backend_pid())')).rejects.toThrow();
    const after = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    expect(after).not.toBe(before);
    await expect(db.query('SELECT pg_terminate_backend(pg_backend_pid())')).rejects.toThrow();
    await expect(db.transaction(async (q) => { await q('SELECT pg_terminate_backend(pg_backend_pid())'); })).rejects.toThrow();
    expect((await db.query('SELECT 4 AS four')).rows).toEqual([{ four: 4 }]);
  });
});
