/**
 * SQL-first migrations.
 *
 * The schema lives in plain SQL files, in Flyway's naming convention:
 *
 *   sql/migrations/V0001__baseline.sql     versioned: applied once, in version order, never edited
 *   sql/repeatable/R__03_runtime.sql       repeatable: functions, triggers, views; re-applied when changed
 *
 * Versioned files hold tables, columns, constraints, indexes and data backfills. Once a versioned
 * file has been applied anywhere it must not change: make a new one. Repeatable files hold only
 * CREATE OR REPLACE / DROP … IF EXISTS objects, so they can run again at any time. They run after
 * all versioned files, in file name order, and all of them run again if any one changed (they
 * depend on each other).
 *
 * Each versioned file runs in its own transaction together with its row in
 * agentsql.schema_migrations, so a failed migration leaves nothing behind. An advisory lock
 * serializes concurrent migrators (several executors starting at once).
 *
 * The runner works on PGlite and Postgres through the same Db interface, which is why it is built
 * in rather than an external binary.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.js';

export interface MigrationFile {
  kind: 'versioned' | 'repeatable';
  /** Version for versioned files ("0001"), file name for repeatable ones. */
  version: string;
  description: string;
  file: string;
  sql: string;
  checksum: string;
}

export interface MigrationStatus extends Omit<MigrationFile, 'sql'> {
  state: 'applied' | 'pending' | 'changed';
  appliedAt?: string;
}

export interface MigrateOptions {
  /** Folder holding migrations/ and repeatable/. Defaults to the package's sql folder. */
  dir?: string;
  /** Apply a versioned file older than the newest applied one (normally an error). */
  outOfOrder?: boolean;
  /** Log each file as it is applied. */
  log?: (line: string) => void;
}

export class MigrationError extends Error {
  constructor(message: string, readonly file?: string) { super(message); this.name = 'MigrationError'; }
}

const LOCK = `SELECT pg_advisory_xact_lock(hashtext('agentsql.migrate'));`;
const VERSIONED = /^V(\d+)__(.+)\.sql$/;
const REPEATABLE = /^R__(.+)\.sql$/;

/**
 * Versions of a versioned migration that shipped and were later replaced. A database that applied
 * one of these is treated as having applied the file: what the replaced version added is redone,
 * safely, by a later migration. Only for mistakes already released; never edit a migration on purpose.
 */
const REPLACED: Record<string, string[]> = {
  // V0004 was edited after it shipped; the additions moved to V0006.
  '0004': ['573469b052662f50cd25a3115fbd4b5f2ad8fcd9e6a852a679219248db22ea88'],
};
const isReplaced = (version: string, sum: string) => REPLACED[version]?.includes(sum) ?? false;

const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
const checksum = (sql: string) => crypto.createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');

/** Read the migration files under `dir` (expects migrations/ and repeatable/ subfolders). */
export function readMigrations(dir: string): MigrationFile[] {
  const out: MigrationFile[] = [];
  const read = (sub: string, kind: MigrationFile['kind']) => {
    const d = path.join(dir, sub);
    if (!fs.existsSync(d)) return;
    for (const f of fs.readdirSync(d).filter((f) => f.endsWith('.sql')).sort()) {
      const m = kind === 'versioned' ? VERSIONED.exec(f) : REPEATABLE.exec(f);
      if (!m) throw new MigrationError(`${sub}/${f}: expected ${kind === 'versioned' ? 'V<number>__<name>.sql' : 'R__<name>.sql'}`, f);
      const sql = fs.readFileSync(path.join(d, f), 'utf8');
      out.push({
        kind, file: `${sub}/${f}`, sql, checksum: checksum(sql),
        version: kind === 'versioned' ? m[1] : f,
        description: (kind === 'versioned' ? m[2] : m[1]).replace(/_/g, ' '),
      });
    }
  };
  read('migrations', 'versioned');
  read('repeatable', 'repeatable');
  const seen = new Map<number, string>();
  for (const m of out.filter((m) => m.kind === 'versioned')) {
    const n = Number(m.version);
    if (seen.has(n)) throw new MigrationError(`version ${m.version} is used by both ${seen.get(n)} and ${m.file}`, m.file);
    seen.set(n, m.file);
  }
  return out.sort((a, b) => a.kind !== b.kind ? (a.kind === 'versioned' ? -1 : 1)
    : a.kind === 'versioned' ? Number(a.version) - Number(b.version) : a.version.localeCompare(b.version));
}

async function ensureTable(db: Db) {
  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS agentsql;
    CREATE TABLE IF NOT EXISTS agentsql.schema_migrations (
      kind         text NOT NULL CHECK (kind IN ('versioned','repeatable')),
      version      text NOT NULL,
      description  text NOT NULL,
      checksum     text NOT NULL,
      execution_ms int  NOT NULL DEFAULT 0,
      applied_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (kind, version)
    );`);
}

async function applied(db: Db): Promise<Map<string, { checksum: string; applied_at: string }>> {
  const rows = (await db.query(`SELECT kind, version, checksum, applied_at::text FROM agentsql.schema_migrations`)).rows;
  return new Map(rows.map((r: any) => [`${r.kind}:${r.version}`, r]));
}

/** Compare the files with what the database has applied. */
export async function migrationStatus(db: Db, opts: Pick<MigrateOptions, 'dir'> = {}): Promise<MigrationStatus[]> {
  await ensureTable(db);
  const done = await applied(db);
  return readMigrations(opts.dir ?? defaultDir()).map(({ sql: _sql, ...m }) => {
    const a = done.get(`${m.kind}:${m.version}`);
    const same = a && (a.checksum === m.checksum || (m.kind === 'versioned' && isReplaced(m.version, a.checksum)));
    return { ...m, state: !a ? 'pending' : same ? 'applied' : 'changed', appliedAt: a?.applied_at };
  });
}

/**
 * Bring the database up to date. Safe to call on every start: when nothing changed it runs two
 * small queries. Returns the files it applied.
 */
export async function runMigrations(db: Db, opts: MigrateOptions = {}): Promise<string[]> {
  const files = readMigrations(opts.dir ?? defaultDir());
  await ensureTable(db);
  const ran: string[] = [];
  const record = (m: MigrationFile, ms: number, upsert: boolean) =>
    `INSERT INTO agentsql.schema_migrations (kind, version, description, checksum, execution_ms)
     VALUES (${lit(m.kind)}, ${lit(m.version)}, ${lit(m.description)}, ${lit(m.checksum)}, ${ms})` +
    (upsert ? ` ON CONFLICT (kind, version) DO UPDATE SET checksum = EXCLUDED.checksum, description = EXCLUDED.description,
               execution_ms = EXCLUDED.execution_ms, applied_at = clock_timestamp()` : '') + ';';

  // Versioned: one transaction per file. A multi-statement string without BEGIN/COMMIT runs as a
  // single implicit transaction on both PGlite and Postgres.
  for (const m of files.filter((f) => f.kind === 'versioned')) {
    let done = await applied(db);
    const a = done.get(`versioned:${m.version}`);
    if (a) {
      if (a.checksum !== m.checksum && isReplaced(m.version, a.checksum)) {
        await db.query(`UPDATE agentsql.schema_migrations SET checksum = $1 WHERE kind = 'versioned' AND version = $2`, [m.checksum, m.version]);
        opts.log?.(`${m.file}: recorded the released version of this file`);
        continue;
      }
      if (a.checksum !== m.checksum) {
        throw new MigrationError(`${m.file} was changed after it was applied. Versioned migrations must not be edited: `
          + `restore the file and put the change in a new migration.`, m.file);
      }
      continue;
    }
    const newest = Math.max(-1, ...[...done.keys()].filter((k) => k.startsWith('versioned:')).map((k) => Number(k.slice(10))));
    if (Number(m.version) < newest && !opts.outOfOrder) {
      throw new MigrationError(`${m.file} is older than applied version ${newest}. Renumber it, or pass outOfOrder.`, m.file);
    }
    const t0 = Date.now();
    try {
      await db.exec(`${LOCK}\n${m.sql}\n;\n${record(m, 0, false)}`);
    } catch (e: any) {
      // Another migrator may have applied it while we waited for the lock.
      done = await applied(db);
      if (done.get(`versioned:${m.version}`)?.checksum === m.checksum) continue;
      throw new MigrationError(`${m.file} failed: ${e.message}`, m.file);
    }
    await db.query(`UPDATE agentsql.schema_migrations SET execution_ms = $1 WHERE kind = 'versioned' AND version = $2`, [Date.now() - t0, m.version]);
    ran.push(m.file);
    opts.log?.(`applied ${m.file}`);
  }

  // Repeatable: if any changed, run them all again, in order, in one transaction.
  const reps = files.filter((f) => f.kind === 'repeatable');
  const done = await applied(db);
  const stale = reps.some((m) => done.get(`repeatable:${m.version}`)?.checksum !== m.checksum);
  if (stale) {
    const t0 = Date.now();
    try {
      await db.exec([LOCK, ...reps.map((m) => `${m.sql}\n;`), ...reps.map((m) => record(m, 0, true))].join('\n'));
    } catch (e: any) {
      throw new MigrationError(`repeatable migrations failed: ${e.message}`);
    }
    await db.query(`UPDATE agentsql.schema_migrations SET execution_ms = $1 WHERE kind = 'repeatable'`, [Date.now() - t0]);
    for (const m of reps) { ran.push(m.file); opts.log?.(`applied ${m.file}`); }
  }
  return ran;
}

/** Create the next versioned migration file and return its path. */
export function newMigration(name: string, opts: Pick<MigrateOptions, 'dir'> = {}): string {
  const dir = path.join(opts.dir ?? defaultDir(), 'migrations');
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  if (!slug) throw new MigrationError('migration name is empty');
  const versions = fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => VERSIONED.exec(f)).filter(Boolean).map((m) => Number(m![1])) : [];
  const next = String(Math.max(0, ...versions) + 1).padStart(4, '0');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `V${next}__${slug}.sql`);
  fs.writeFileSync(file, `-- ${name}\n-- Tables, columns, constraints, indexes, backfills. Functions and triggers go in sql/repeatable/.\n\n`, { flag: 'wx' });
  return file;
}

/** The package's sql folder (works from src/ under tsx and from dist/src/ when built). */
export function sqlDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [path.join(here, '..', 'sql'), path.join(here, '..', '..', 'sql')]) {
    if (fs.existsSync(path.join(candidate, 'migrations'))) return candidate;
  }
  throw new Error('Agentgres SQL files not found');
}
const defaultDir = sqlDir;
