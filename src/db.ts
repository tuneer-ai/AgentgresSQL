import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Minimal database interface shared by PGlite and node-postgres. */
export interface Db {
  kind: 'pglite' | 'postgres';
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** Run one statement in a READ ONLY transaction: any write fails. */
  queryReadOnly<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export interface SessionSettings {
  tenant?: string;
  principal?: string;
}

function settingsSql(s: SessionSettings): string {
  const parts: string[] = [];
  if (s.tenant) parts.push(`SELECT set_config('agentsql.tenant_id', ${lit(s.tenant)}, false);`);
  if (s.principal) parts.push(`SELECT set_config('agentsql.principal', ${lit(s.principal)}, false);`);
  return parts.join('\n');
}
function lit(v: string) {
  return `'${v.replace(/'/g, "''")}'`;
}

/** Open an embedded PGlite database (in memory, or persisted to `dataDir`). */
export async function openPGlite(dataDir?: string, settings: SessionSettings = {}): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = dataDir ? await PGlite.create(dataDir) : await PGlite.create();
  const s = settingsSql(settings);
  if (s) await pg.exec(s);
  return {
    kind: 'pglite',
    query: async (sql, params) => {
      const r = await pg.query(sql, params as any[]);
      return { rows: r.rows as any[] };
    },
    queryReadOnly: async (sql, params) => pg.transaction(async (tx) => {
      await tx.exec('SET TRANSACTION READ ONLY');
      const r = await tx.query(sql, params as any[]);
      return { rows: r.rows as any[] };
    }),
    exec: async (sql) => {
      await pg.exec(sql);
    },
    close: async () => {
      await pg.close();
    },
  };
}

/** Open a PostgreSQL connection pool. */
export async function openPostgres(url: string, settings: SessionSettings = {}, poolSize = 10): Promise<Db> {
  const pgmod = await import('pg');
  const Pool = (pgmod as any).default?.Pool ?? (pgmod as any).Pool;
  const pool = new Pool({ connectionString: url, max: poolSize });
  const s = settingsSql(settings);
  if (s) pool.on('connect', (c: any) => c.query(s));
  return {
    kind: 'postgres',
    query: async (sql, params) => {
      const r = await pool.query(sql, params as any[]);
      return { rows: r.rows };
    },
    queryReadOnly: async (sql, params) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN READ ONLY');
        const r = await c.query(sql, params as any[]);
        await c.query('COMMIT');
        return { rows: r.rows };
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    },
    exec: async (sql) => {
      await pool.query(sql);
    },
    close: async () => {
      await pool.end();
    },
  };
}

/** `pglite`, `pglite:./data`, or a `postgres://` URL. */
export async function openDb(spec: string | undefined, settings: SessionSettings = {}): Promise<Db> {
  if (!spec || spec === 'pglite' || spec === 'memory') return openPGlite(undefined, settings);
  if (spec.startsWith('pglite:')) return openPGlite(spec.slice('pglite:'.length), settings);
  return openPostgres(spec, settings);
}

export function sqlDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [path.join(here, '..', 'sql'), path.join(here, '..', '..', 'sql')]) {
    if (fs.existsSync(path.join(candidate, '01_schema.sql'))) return candidate;
  }
  throw new Error('AgentSQL SQL files not found');
}

/** Apply the AgentSQL schema and functions. Safe to run repeatedly. */
export async function migrate(db: Db): Promise<void> {
  const dir = sqlDir();
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
  }
}
