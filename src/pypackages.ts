/**
 * Python packages for the sandbox: Pyodide's prebuilt wheels, kept in a folder on the executor's machine.
 *
 * Packages are fetched by an operator (`agentsql python-packages fetch numpy pandas`), or by the executor the first
 * time code needs an allowed one (fetchOnDemand): each wheel, and every package it depends on, is looked up in the
 * lockfile of the Pyodide release AgentSQL ships with, or in PYPI_WHEELS (pure-Python file libraries pinned here),
 * and kept only if its SHA-256 matches. The sandbox loads packages from that folder before it locks itself down, with
 * the network off: it never downloads anything itself.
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

export interface LockPackage { name: string; version: string; file_name: string; sha256: string; depends: string[]; imports?: string[];
  /** a pure-Python wheel from PyPI (not one of Pyodide's): where it's downloaded from */
  url?: string }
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

/**
 * Pure-Python wheels from PyPI for working with files, which Pyodide doesn't build: Excel, Word, PowerPoint and PDF.
 * Pinned here by version and SHA-256, so they're fetched and checked exactly as Pyodide's own packages are; their
 * compiled dependencies (lxml, Pillow) are Pyodide's.
 */
const PYPI = 'https://files.pythonhosted.org/packages/';
export const PYPI_WHEELS: LockPackage[] = [
  { name: 'openpyxl', version: '3.1.5', file_name: 'openpyxl-3.1.5-py2.py3-none-any.whl', depends: ['et-xmlfile'], imports: ['openpyxl'],
    url: PYPI + 'c0/da/977ded879c29cbd04de313843e76868e6e13408a94ed6b987245dc7c8506/openpyxl-3.1.5-py2.py3-none-any.whl',
    sha256: '5282c12b107bffeef825f4617dc029afaf41d0ea60823bbb665ef3079dc79de2' },
  { name: 'et-xmlfile', version: '2.0.0', file_name: 'et_xmlfile-2.0.0-py3-none-any.whl', depends: [], imports: ['et_xmlfile'],
    url: PYPI + 'c1/8b/5fe2cc11fee489817272089c4203e679c63b570a5aaeb18d852ae3cbba6a/et_xmlfile-2.0.0-py3-none-any.whl',
    sha256: '7a91720bc756843502c3b7504c77b8fe44217c85c537d85037f0f536151b2caa' },
  { name: 'python-docx', version: '1.2.0', file_name: 'python_docx-1.2.0-py3-none-any.whl', depends: ['lxml', 'typing-extensions'], imports: ['docx'],
    url: PYPI + 'd0/00/1e03a4989fa5795da308cd774f05b704ace555a70f9bf9d3be057b680bcf/python_docx-1.2.0-py3-none-any.whl',
    sha256: '3fd478f3250fbbbfd3b94fe1e985955737c145627498896a8a6bf81f4baf66c7' },
  { name: 'python-pptx', version: '1.0.2', file_name: 'python_pptx-1.0.2-py3-none-any.whl', depends: ['pillow', 'xlsxwriter', 'lxml', 'typing-extensions'], imports: ['pptx'],
    url: PYPI + 'd9/4f/00be2196329ebbff56ce564aa94efb0fbc828d00de250b1980de1a34ab49/python_pptx-1.0.2-py3-none-any.whl',
    sha256: '160838e0b8565a8b1f67947675886e9fea18aa5e795db7ae531606d68e785cba' },
  { name: 'pypdf', version: '7.2.0', file_name: 'pypdf-7.2.0-py3-none-any.whl', depends: [], imports: ['pypdf'],
    url: PYPI + '9d/b5/36b52010264f40f35fcd469f62586c0d88753c16682f2e156c42347f884b/pypdf-7.2.0-py3-none-any.whl',
    sha256: '5edb9b033dd55cecead9303370e6854c1a3b979669bde1c46024cde0228405b1' },
  { name: 'xlsxwriter', version: '3.3.4', file_name: 'xlsxwriter-3.3.4-py3-none-any.whl', depends: [], imports: ['xlsxwriter'],
    url: PYPI + 'a4/f4/42d98147a0e3e2ae905a1c51bd6fcac1e551e4223b35fbf5d9769f59ffb6/xlsxwriter-3.3.4-py3-none-any.whl',
    sha256: 'da62fecb24fdd0f003c874c86109b9e1245ae89533052745ab85a085eb2b04d7' },
];

/** The libraries for each kind of file, allowed in every tenant unless an ADMIN disallows one (they're pinned above,
 *  and run in the sandbox like everything else). With their dependencies: agentsql.python_packages_allowed. */
export const FILE_LIBRARIES = ['openpyxl', 'xlsxwriter', 'python-docx', 'python-pptx', 'pypdf', 'pillow', 'lxml'];

/** Code that uses a library without importing it by name: pandas reads and writes Excel with openpyxl. */
export const IMPLIED_IMPORTS: Record<string, RegExp> = {
  openpyxl: /\b(read_excel|to_excel|ExcelWriter|ExcelFile)\b/,
  // filekit's Word and PowerPoint writers
  'python-docx': /\bsave_docx\s*\(/,
  'python-pptx': /\bsave_pptx\s*\(/,
};

let catalogCache: Record<string, LockPackage> | undefined;
/** Every package the sandbox can run: Pyodide's, and the pinned PyPI wheels. */
export function packageCatalog(): Record<string, LockPackage> {
  if (catalogCache) return catalogCache;
  catalogCache = { ...pyodideLock().packages };
  for (const w of PYPI_WHEELS) catalogCache[normalizePackage(w.name)] ??= w;
  return catalogCache;
}

/** The top-level modules code imports (import a, b.c as d; from e.f import g), statement by statement. */
export function importedModules(code: string): Set<string> {
  const out = new Set<string>();
  for (const stmt of code.split(/[\n;]/)) {
    const imp = stmt.match(/^\s*import\s+(.+)/);
    if (imp) for (const part of imp[1].split(',')) { const n = part.trim().split(/\s+/)[0]; if (/^[A-Za-z_][\w.]*$/.test(n)) out.add(n.split('.')[0]); }
    const from = stmt.match(/^\s*from\s+([A-Za-z_][\w.]*)\s+import\b/);
    if (from) out.add(from[1].split('.')[0]);
  }
  return out;
}

/** The package an import name comes from (docx → python-docx), if the sandbox knows it. */
export function packageForImport(module: string): string | undefined {
  const top = module.split('.')[0];
  return Object.values(packageCatalog()).find((p) => (p.imports ?? []).includes(top))?.name;
}

/** Where the executor keeps fetched packages: AGENTSQL_PYTHON_PACKAGES, or one folder per Pyodide release. */
export function defaultPackageDir(): string {
  return process.env.AGENTSQL_PYTHON_PACKAGES || path.join(os.homedir(), '.agentsql', 'python-packages', pyodideLock().version);
}

/** Whether the sandbox can run a package of this name (Pyodide's, or a pinned PyPI wheel). */
export const inPyodide = (name: string) => !!packageCatalog()[normalizePackage(name)];

/** The packages and everything they depend on, in the lockfile's own names; unknown names in `unknown`. */
export function resolvePackages(names: string[]): { packages: LockPackage[]; unknown: string[] } {
  const lock = { packages: packageCatalog() };
  const out = new Map<string, LockPackage>();
  const unknown: string[] = [];
  const visit = (n: string) => {
    const key = normalizePackage(n);
    if (out.has(key)) return;
    const p = lock.packages[key];
    if (!p) { unknown.push(n); return; }
    out.set(key, p);
    p.depends.forEach(visit);
    out.delete(key); out.set(key, p);   // after its dependencies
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
  if (unknown.length) throw new Error(`not a Pyodide package: ${unknown.join(', ')} (only Pyodide's prebuilt packages and the file libraries ${PYPI_WHEELS.map((w) => w.name).join(', ')} run in the sandbox; others need a function tool)`);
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
    const fromRelease = needed.filter((p) => !p.url);   // PyPI wheels come from PyPI (or a folder), never from a Pyodide release
    if (archive && fromRelease.length) {
      // one pass over the archive for all of them (it is a few hundred MB, compressed)
      staged = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-pypkg-'));
      const all = execFileSync('tar', ['-tf', from], { maxBuffer: 64 << 20 }).toString().split('\n');
      for (const p of fromRelease) {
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
      if (archive && !p.url) {
        bytes = fs.readFileSync(path.join(staged!, members.get(p.file_name)!));
      } else if (fs.existsSync(from) && fs.statSync(from).isDirectory() && (!p.url || fs.existsSync(path.join(from, p.file_name)))) {
        const src = path.join(from, p.file_name);
        if (!fs.existsSync(src)) throw new Error(`${p.file_name} is not in ${from}`);
        bytes = fs.readFileSync(src);
      } else {
        const url = p.url ?? from.replace(/\/?$/, '/') + p.file_name;
        const res = await (o.fetch ?? fetch)(url);
        if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
        bytes = Buffer.from(await res.arrayBuffer());
      }
      const got = crypto.createHash('sha256').update(bytes).digest('hex');
      if (got !== p.sha256) throw new Error(`${p.file_name}: SHA-256 ${got} doesn't match ${p.url ? 'the pinned hash' : 'Pyodide\'s lockfile'} (${p.sha256}); not kept`);
      const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.part`;   // two fetches at once don't share a file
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
  return Object.values(packageCatalog()).filter((p) => files.has(p.file_name));
}

const inFlight = new Map<string, Promise<unknown>>();
/**
 * Fetch packages the first time code needs them, on the executor (the sandbox itself has no network). Off with
 * AGENTSQL_PYTHON_FETCH=0, for executors that must use only what an operator fetched; the source is
 * AGENTSQL_PYTHON_PACKAGES_FROM (as --from), else the Pyodide CDN and PyPI. One fetch per package at a time.
 */
export async function fetchOnDemand(names: string[], dir = defaultPackageDir()): Promise<{ ok: string[]; failed: Record<string, string> }> {
  const ok: string[] = []; const failed: Record<string, string> = {};
  if (process.env.AGENTSQL_PYTHON_FETCH === '0') {
    for (const n of names) failed[n] = 'this executor only uses packages fetched beforehand (AGENTSQL_PYTHON_FETCH=0)';
    return { ok, failed };
  }
  await Promise.all(names.map(async (n) => {
    const key = `${dir}|${normalizePackage(n)}`;
    let job = inFlight.get(key);
    if (!job) {
      job = fetchPackages([n], { dir, ...(process.env.AGENTSQL_PYTHON_PACKAGES_FROM ? { from: process.env.AGENTSQL_PYTHON_PACKAGES_FROM } : {}) })
        .finally(() => inFlight.delete(key));
      inFlight.set(key, job);
    }
    try { await job; ok.push(n); } catch (e: any) { failed[n] = String(e?.message ?? e); }
  }));
  return { ok, failed };
}
