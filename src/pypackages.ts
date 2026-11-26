/**
 * Python packages for the sandbox: Pyodide's prebuilt wheels, kept in a folder on the executor's machine.
 *
 * Nothing is installed while an agent runs. An operator fetches the packages beforehand
 * (`agentsql python-packages fetch numpy pandas`): each wheel, and every package it depends on, is
 * looked up in the lockfile of the Pyodide release AgentSQL ships with and kept only if its SHA-256
 * matches. The sandbox loads packages from that folder before it locks itself down, with the network
 * off, so a package that isn't there fails instead of being downloaded.
 *
 * Which packages a tenant's tools may use is a separate decision, made in the database by an ADMIN
 * (agentsql.allow_python_package); the executor checks both before a tool runs.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

export interface LockPackage { name: string; version: string; file_name: string; sha256: string; depends: string[]; imports?: string[] }
export interface PyodideLock { version: string; packages: Record<string, LockPackage> }

/** A package name as Python packaging compares them (PEP 503): lower case, runs of -_. as one -. */
export const normalizePackage = (n: string) => n.trim().toLowerCase().replace(/[-_.]+/g, '-');

let lockCache: PyodideLock | undefined;
/** The lockfile of the Pyodide release AgentSQL runs. */
export function pyodideLock(): PyodideLock {
  if (lockCache) return lockCache;
  const require = createRequire(import.meta.url);
  const dir = path.dirname(require.resolve('pyodide/package.json'));
  const version = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'pyodide-lock.json'), 'utf8'));
  const packages: Record<string, LockPackage> = {};
  for (const [k, v] of Object.entries<any>(raw.packages ?? {})) {
    packages[normalizePackage(k)] = { name: k, version: v.version, file_name: v.file_name, sha256: v.sha256, depends: v.depends ?? [], imports: v.imports };
  }
  lockCache = { version, packages };
  return lockCache;
}

/** Where the executor keeps fetched packages: AGENTSQL_PYTHON_PACKAGES, or one folder per Pyodide release. */
export function defaultPackageDir(): string {
  return process.env.AGENTSQL_PYTHON_PACKAGES || path.join(os.homedir(), '.agentsql', 'python-packages', pyodideLock().version);
}

/** Whether Pyodide has a prebuilt package of this name (only those can run in the sandbox). */
export const inPyodide = (name: string) => !!pyodideLock().packages[normalizePackage(name)];

/** The packages and everything they depend on, in the lockfile's own names; unknown names in `unknown`. */
export function resolvePackages(names: string[]): { packages: LockPackage[]; unknown: string[] } {
  const lock = pyodideLock();
  const out = new Map<string, LockPackage>();
  const unknown: string[] = [];
  const visit = (n: string) => {
    const key = normalizePackage(n);
    if (out.has(key)) return;
    const p = lock.packages[key];
    if (!p) { unknown.push(n); return; }
    out.set(key, p);
    p.depends.forEach(visit);
  };
  names.forEach(visit);
  return { packages: [...out.values()], unknown };
}

const sha256 = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** The wheels for these packages (and their dependencies) that aren't in the folder, or whose contents don't match. */
export function missingPackages(names: string[], dir = defaultPackageDir(), { verify = false } = {}): string[] {
  const { packages, unknown } = resolvePackages(names);
  return [...unknown, ...packages.filter((p) => {
    const f = path.join(dir, p.file_name);
    return !fs.existsSync(f) || (verify && sha256(f) !== p.sha256);
  }).map((p) => p.name)];
}

export interface FetchOptions {
  dir?: string;
  /**
   * Where wheels come from: a base URL (default: the Pyodide CDN for this release), a folder holding
   * them, or a Pyodide release archive (pyodide-<version>.tar.bz2).
   */
  from?: string;
  fetch?: typeof fetch;
  log?: (s: string) => void;
}

/** Fetch packages and their dependencies into the folder, keeping a wheel only if its SHA-256 matches the lockfile. */
export async function fetchPackages(names: string[], o: FetchOptions = {}): Promise<{ fetched: string[]; present: string[] }> {
  const { packages, unknown } = resolvePackages(names);
  if (unknown.length) throw new Error(`not a Pyodide package: ${unknown.join(', ')} (only Pyodide's prebuilt packages run in the sandbox; others need a function tool)`);
  const dir = o.dir ?? defaultPackageDir();
  const log = o.log ?? (() => {});
  fs.mkdirSync(dir, { recursive: true });
  const from = o.from ?? `https://cdn.jsdelivr.net/pyodide/v${pyodideLock().version}/full/`;
  const archive = /\.tar\.(bz2|gz|xz)$|\.tgz$/.test(from) && fs.existsSync(from);
  const fetched: string[] = []; const present: string[] = [];
  let staged: string | undefined;
  const members = new Map<string, string>();
  try {
    const needed = packages.filter((p) => { const d = path.join(dir, p.file_name); return !(fs.existsSync(d) && sha256(d) === p.sha256); });
    if (archive && needed.length) {
      // one pass over the archive for all of them (it is a few hundred MB, compressed)
      staged = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-pypkg-'));
      const all = execFileSync('tar', ['-tf', from], { maxBuffer: 64 << 20 }).toString().split('\n');
      for (const p of needed) {
        const m = all.find((x) => x === p.file_name || x.endsWith('/' + p.file_name));
        if (!m) throw new Error(`${p.file_name} is not in ${from}`);
        members.set(p.file_name, m);
      }
      execFileSync('tar', ['-xf', from, '-C', staged, ...members.values()]);
    }
    for (const p of packages) {
      const dest = path.join(dir, p.file_name);
      if (!needed.includes(p)) { present.push(p.name); continue; }
      let bytes: Buffer;
      if (archive) {
        bytes = fs.readFileSync(path.join(staged!, members.get(p.file_name)!));
      } else if (fs.existsSync(from) && fs.statSync(from).isDirectory()) {
        const src = path.join(from, p.file_name);
        if (!fs.existsSync(src)) throw new Error(`${p.file_name} is not in ${from}`);
        bytes = fs.readFileSync(src);
      } else {
        const url = from.replace(/\/?$/, '/') + p.file_name;
        const res = await (o.fetch ?? fetch)(url);
        if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
        bytes = Buffer.from(await res.arrayBuffer());
      }
      const got = crypto.createHash('sha256').update(bytes).digest('hex');
      if (got !== p.sha256) throw new Error(`${p.file_name}: SHA-256 ${got} doesn't match Pyodide's lockfile (${p.sha256}); not kept`);
      const tmp = dest + '.part';
      fs.writeFileSync(tmp, bytes);
      fs.renameSync(tmp, dest);
      fetched.push(p.name);
      log(`${p.name} ${p.version}`);
    }
  } finally {
    if (staged) fs.rmSync(staged, { recursive: true, force: true });
  }
  return { fetched, present };
}

/** The packages in the folder whose wheels match the lockfile. */
export function installedPackages(dir = defaultPackageDir()): LockPackage[] {
  if (!fs.existsSync(dir)) return [];
  const files = new Set(fs.readdirSync(dir));
  return Object.values(pyodideLock().packages).filter((p) => files.has(p.file_name));
}
