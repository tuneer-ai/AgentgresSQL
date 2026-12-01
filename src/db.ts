import { runMigrations, type MigrateOptions } from './migrations.js';

/** Minimal database interface shared by PGlite and node-postgres. */
export interface Db {
  kind: 'pglite' | 'postgres';
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** Run one statement in a READ ONLY transaction: any write fails. */
  queryReadOnly<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<void>;
  /**
   * Run one statement as the system: in its own transaction, with the asserted principal cleared for
   * that transaction only. The executor and the memory worker use it, so a connection a caller has
   * asserted a principal on (the CLI's --principal, say) still works for them, and so executor-only
   * functions can refuse callers acting as a principal. Custom Db implementations may leave it out.
   */
  querySystem?<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /**
   * Run several statements in one transaction on one connection: committed when `fn` returns, rolled
   * back when it throws (or always, with readOnly). Entity tools use it to switch to the agentsql_app
   * role for their statements only. Custom Db implementations may leave it out.
   */
  transaction?<T>(fn: (q: TxQuery) => Promise<T>, opts?: { readOnly?: boolean }): Promise<T>;
  close(): Promise<void>;
  /**
   * LISTEN on a channel; the callback gets each NOTIFY payload. Returns an unsubscribe function.
   * PGlite and Postgres both support it; custom Db implementations may leave it out.
   */
  listen?(channel: string, onPayload: (payload: string) => void): Promise<() => Promise<void>>;
}

/** A query inside Db.transaction. */
export type TxQuery = <T = any>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>;

const ident = (c: string) => `"${c.replace(/"/g, '""')}"`;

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

/**
 * Postgres can't store a NUL character: in text it's an error, and in JSON "\u0000" fails with "unsupported Unicode
 * escape sequence". Tool results (a fetched page or PDF, a file) and model output can contain one, and a single NUL
 * would fail the whole run. So each string parameter loses its NULs: the raw character always, and the JSON escape
 * when the string is JSON (an even number of backslashes before it, so the text "\\u0000" is left alone).
 */
export function pgSafe(v: unknown): unknown {
  if (typeof v !== 'string' || (!v.includes('\0') && !v.includes('\\u0000'))) return v;
  let s = v.replace(/\0/g, '');
  if (/^\s*[[{"]/.test(s)) s = s.replace(/(?<=(?:^|[^\\])(?:\\\\)*)\\u0000/g, '');
  return s;
}
const safeParams = (params?: unknown[]) => params?.map(pgSafe);

/** Open an embedded PGlite database (in memory, or persisted to `dataDir`). */
export async function openPGlite(dataDir?: string, settings: SessionSettings = {}): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = dataDir ? await PGlite.create(dataDir) : await PGlite.create();
  const s = settingsSql(settings);
  if (s) await pg.exec(s);
  return {
    kind: 'pglite',
    query: async (sql, params) => {
      const r = await pg.query(sql, safeParams(params) as any[]);
      return { rows: r.rows as any[] };
    },
    // read-only work ends in ROLLBACK: nothing to keep, and session settings it changed are undone
    queryReadOnly: async (sql, params) => pg.transaction(async (tx) => {
      await tx.exec('SET TRANSACTION READ ONLY');
      const r = await tx.query(sql, safeParams(params) as any[]);
      await tx.rollback();
      return { rows: r.rows as any[] };
    }),
    querySystem: async (sql, params) => pg.transaction(async (tx) => {
      await tx.query(`SELECT set_config('agentsql.principal', '', true)`);
      const r = await tx.query(sql, safeParams(params) as any[]);
      return { rows: r.rows as any[] };
    }),
    transaction: async (fn, opts = {}) => pg.transaction(async (tx) => {
      if (opts.readOnly) await tx.exec('SET TRANSACTION READ ONLY');
      const out = await fn(async (sql, params) => ({ rows: (await tx.query(sql, safeParams(params) as any[])).rows as any[] }));
      if (opts.readOnly) await tx.rollback();
      return out;
    }),
    exec: async (sql) => {
      // A script with its own BEGIN that fails leaves the session in an aborted transaction: roll back
      // so the next query works. (Outside a transaction ROLLBACK is a no-op with a warning.)
      try { await pg.exec(sql); } catch (e) { await pg.exec('ROLLBACK').catch(() => {}); throw e; }
    },
    close: async () => {
      await pg.close();
    },
    listen: async (channel, onPayload) => pg.listen(channel, onPayload),
  };
}

/**
 * TLS for Postgres connections. `true` encrypts and verifies against the system CAs; pass `ca` (PEM
 * text, e.g. the Amazon RDS global bundle) to verify against your own. libpq-style URL parameters
 * (`?sslmode=verify-full&sslrootcert=/path/bundle.pem`) work as well.
 */
export type PgSsl = boolean | { ca?: string; rejectUnauthorized?: boolean; servername?: string };

export interface PoolOptions {
  max?: number;
  ssl?: PgSsl;
  /** Idle connections are closed after this long (ms). Short values suit Lambda. */
  idleTimeoutMs?: number;
}

/** Several statements in one query give one result each: return the last one's rows. */
const lastRows = (r: any) => ((Array.isArray(r) ? r[r.length - 1] : r)?.rows ?? []);

/**
 * Whether an error means the connection can't be reused: no SQLSTATE (a socket error), a connection
 * exception (08), an operator intervention such as a server shutdown (57), or a system error (58).
 */
function connectionLost(e: any): boolean {
  const code: unknown = e?.code;
  return typeof code !== 'string' || code.length !== 5 || /^(08|57|58|XX)/.test(code);
}

/** Open a PostgreSQL connection pool. */
export async function openPostgres(url: string, settings: SessionSettings = {}, pool_: number | PoolOptions = 10): Promise<Db> {
  const pgmod = await import('pg');
  const Pool = (pgmod as any).default?.Pool ?? (pgmod as any).Pool;
  const o: PoolOptions = typeof pool_ === 'number' ? { max: pool_ } : pool_;
  const pool = new Pool({
    connectionString: url, max: o.max ?? 10,
    ...(o.ssl !== undefined ? { ssl: o.ssl } : {}),
    ...(o.idleTimeoutMs !== undefined ? { idleTimeoutMillis: o.idleTimeoutMs } : {}),
  });
  // An idle connection that breaks (the server restarted, say) is dropped by the pool; without a
  // listener its 'error' event would crash the process.
  pool.on('error', () => {});
  const s = settingsSql(settings);
  // if the session settings (tenant, principal) can't be applied, close the connection rather than
  // let a query run under the wrong tenant
  if (s) pool.on('connect', (c: any) => { c.query(s).catch(() => c.end().catch(() => {})); });
  // One dedicated connection (outside the pool) carries every LISTEN of this Db.
  const subs = new Map<string, Set<(p: string) => void>>();
  let listener: Promise<any> | undefined;
  const listenerClient = () => listener ??= (async () => {
    const Client = (pgmod as any).default?.Client ?? (pgmod as any).Client;
    const c = new Client({ connectionString: url, ...(o.ssl !== undefined ? { ssl: o.ssl } : {}) });
    await c.connect();
    c.on('notification', (m: any) => subs.get(m.channel)?.forEach((f) => f(m.payload ?? '')));
    c.on('error', () => { listener = undefined; });
    return c;
  })();
  return {
    kind: 'postgres',
    query: async (sql, params) => {
      if (!params?.length && /\b(BEGIN|START\s+TRANSACTION)\b/i.test(sql)) {
        // a script that opens its own transaction (the SQL console, say): roll back on the same
        // connection if it fails, so the pool never gets it back mid-transaction
        const c = await pool.connect();
        let broken = false;
        try { return { rows: lastRows(await c.query(sql)) }; }
        catch (e) { await c.query('ROLLBACK').catch(() => { broken = true; }); throw e; }
        finally { c.release(broken); }
      }
      // pool.query would drop the connection on any error, and the session's settings (the principal
      // a caller asserted, say) with it: keep it unless the error says the connection itself is gone
      const c = await pool.connect();
      let gone: unknown;
      try { return { rows: lastRows(await c.query(sql, safeParams(params) as any[])) }; }
      catch (e) { if (connectionLost(e)) gone = e; throw e; }
      finally { c.release(gone as any); }
    },
    // One statement (the extended protocol, so "COMMIT; …" can't end the read-only transaction), ended
    // with ROLLBACK, which also undoes any session setting the statement changed.
    queryReadOnly: async (sql, params) => {
      const c = await pool.connect();
      let gone: unknown;
      try {
        await c.query('BEGIN READ ONLY');
        const r = await c.query({ text: sql, values: (safeParams(params) ?? []) as any[], queryMode: 'extended' } as any);
        await c.query('ROLLBACK');
        return { rows: r.rows };
      } catch (e) {
        await c.query('ROLLBACK').catch((x: unknown) => { gone = x; });
        throw e;
      } finally {
        c.release(gone as any);
      }
    },
    querySystem: async (sql, params) => {
      const c = await pool.connect();
      let gone: unknown;
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('agentsql.principal', '', true)`);
        const r = await c.query(sql, safeParams(params) as any[]);
        await c.query('COMMIT');
        return { rows: lastRows(r) };
      } catch (e) {
        await c.query('ROLLBACK').catch((x: unknown) => { gone = x; });
        if (connectionLost(e)) gone = e;
        throw e;
      } finally {
        c.release(gone as any);
      }
    },
    transaction: async (fn, opts = {}) => {
      const c = await pool.connect();
      let gone: unknown;
      try {
        await c.query(opts.readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
        // the extended protocol: one statement per query, so no statement can end the transaction early
        const out = await fn(async (sql, params) =>
          ({ rows: (await c.query({ text: sql, values: (safeParams(params) ?? []) as any[], queryMode: 'extended' } as any)).rows }));
        await c.query(opts.readOnly ? 'ROLLBACK' : 'COMMIT');
        return out;
      } catch (e) {
        await c.query('ROLLBACK').catch((x: unknown) => { gone = x; });
        if (connectionLost(e)) gone = e;
        throw e;
      } finally {
        c.release(gone as any);
      }
    },
    exec: async (sql) => {
      // Same connection for the rollback: a script with its own BEGIN that fails must not go back to
      // the pool in an aborted transaction.
      const c = await pool.connect();
      let broken = false;
      try { await c.query(sql); }
      catch (e) { await c.query('ROLLBACK').catch(() => { broken = true; }); throw e; }
      finally { c.release(broken); }
    },
    close: async () => {
      if (listener) await (await listener).end().catch(() => {});
      await pool.end();
    },
    listen: async (channel, onPayload) => {
      const c = await listenerClient();
      if (!subs.has(channel)) { subs.set(channel, new Set()); await c.query(`LISTEN ${ident(channel)}`); }
      subs.get(channel)!.add(onPayload);
      return async () => {
        const set = subs.get(channel);
        set?.delete(onPayload);
        if (set && !set.size) { subs.delete(channel); await c.query(`UNLISTEN ${ident(channel)}`).catch(() => {}); }
      };
    },
  };
}

/** `pglite`, `pglite:./data`, or a `postgres://` URL. */
export async function openDb(spec: string | undefined, settings: SessionSettings = {}, pool: PoolOptions = {}): Promise<Db> {
  if (!spec || spec === 'pglite' || spec === 'memory') return openPGlite(undefined, settings);
  if (spec.startsWith('pglite:')) return openPGlite(spec.slice('pglite:'.length), settings);
  return openPostgres(spec, settings, pool);
}

export { sqlDir } from './migrations.js';

/**
 * Bring the AgentSQL schema up to date (see src/migrations.ts). Safe to run on every start.
 * Returns the migration files it applied.
 */
export async function migrate(db: Db, opts: MigrateOptions = {}): Promise<string[]> {
  return runMigrations(db, opts);
}

/** The same database, with every query run as the system (querySystem), where the Db supports it. */
export function systemDb(db: Db): Db {
  if (!db.querySystem || (db as any).__system) return db;
  const sys: Db = { ...db, query: (sql, params) => db.querySystem!(sql, params) };
  (sys as any).__system = true;
  return sys;
}
