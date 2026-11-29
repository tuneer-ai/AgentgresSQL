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
/** Every package the sandbox can run: Pyodide's, the pinned PyPI wheels, and (with a folder) the PyPI packages
 *  resolved into it before (resolved.json: pinned on first use, like a lockfile). */
export function packageCatalog(dir?: string): Record<string, LockPackage> {
  if (!catalogCache) {
    catalogCache = { ...pyodideLock().packages };
    for (const w of PYPI_WHEELS) catalogCache[normalizePackage(w.name)] ??= w;
  }
  if (!dir) return catalogCache;
  const resolved = readResolved(dir);
  return Object.keys(resolved).length ? { ...resolved, ...catalogCache } : catalogCache;
}

const RESOLVED = 'resolved.json';
function readResolved(dir: string): Record<string, LockPackage> {
  try { return JSON.parse(fs.readFileSync(path.join(dir, RESOLVED), 'utf8')); } catch { return {}; }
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
export function resolvePackages(names: string[], dir?: string): { packages: LockPackage[]; unknown: string[] } {
  const lock = { packages: packageCatalog(dir) };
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
  const { packages, unknown } = resolvePackages(names, dir);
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
  const { packages, unknown } = resolvePackages(names, o.dir ?? defaultPackageDir());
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
  return Object.values(packageCatalog(dir)).filter((p) => files.has(p.file_name));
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
    try { await job; ok.push(n); } catch (e: any) {
      const why = String(e?.cause?.code ?? e?.cause?.message ?? e?.message ?? e);
      failed[n] = /SHA-256|not a Pyodide package|is not in/.test(why) ? why : `couldn't download it (${why})`;
    }
  }));
  return { ok, failed };
}

// ---------------------------------------------------------------- any pure-Python package from PyPI

/** The environment Python runs in, for evaluating dependency markers (PEP 508). */
const ENV: Record<string, string> = { python_version: '3.14', python_full_version: '3.14.2', sys_platform: 'emscripten', platform_system: 'Emscripten',
  os_name: 'posix', implementation_name: 'cpython', platform_python_implementation: 'CPython', platform_machine: 'wasm32', extra: '' };

const vcmp = (a: string, b: string) => {
  const pa = a.split(/[.+-]/).map((x) => parseInt(x, 10) || 0), pb = b.split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] ?? 0) - (pb[i] ?? 0); if (d) return Math.sign(d); }
  return 0;
};

/** Whether a dependency marker holds here (python_version >= "3.8" and sys_platform != "win32", extra == "x", ...). */
export function markerHolds(marker: string): boolean {
  const toks = marker.match(/\(|\)|"[^"]*"|'[^']*'|not in|===|==|!=|~=|<=|>=|<|>|\bin\b|\band\b|\bor\b|[A-Za-z_][\w.]*/g) ?? [];
  let i = 0;
  const val = (t: string) => /^["']/.test(t) ? t.slice(1, -1) : (ENV[t] ?? t);
  const isVer = (t: string) => /version/.test(t);
  const cmp = (): boolean => {
    if (toks[i] === '(') { i++; const v = or(); i++; return v; }
    const l = toks[i++], op = toks[i++], r = toks[i++];
    const a = val(l), b = val(r), ver = isVer(l) || isVer(r);
    switch (op) {
      case '==': case '===': return ver ? vcmp(a, b.replace(/\.\*$/, '')) === 0 || (b.endsWith('.*') && a.startsWith(b.slice(0, -1))) : a === b;
      case '!=': return ver ? vcmp(a, b) !== 0 : a !== b;
      case '<': return vcmp(a, b) < 0; case '<=': return vcmp(a, b) <= 0;
      case '>': return vcmp(a, b) > 0; case '>=': return vcmp(a, b) >= 0;
      case '~=': return vcmp(a, b) >= 0;
      case 'in': return b.includes(a); case 'not in': return !b.includes(a);
      default: return false;
    }
  };
  const and = (): boolean => { let v = cmp(); while (toks[i] === 'and') { i++; const w = cmp(); v = v && w; } return v; };
  const or = (): boolean => { let v = and(); while (toks[i] === 'or') { i++; const w = and(); v = v || w; } return v; };
  try { return or(); } catch { return true; }
}

/** A requirement as written ("pandas", "Jinja2==3.1.4", "requests>=2; python_version>'3'"): its name, an exact
 *  version if pinned, and whether its marker holds here. */
export function parseRequirement(req: string): { name: string; version?: string; applies: boolean } | undefined {
  const [spec, marker] = req.split(';');
  const m = spec.trim().match(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*\(?\s*(?:===?\s*([\w.]+))?/);
  if (!m) return undefined;
  return { name: m[1], ...(m[2] ? { version: m[2] } : {}), applies: marker ? markerHolds(marker) : true };
}

/**
 * Resolve packages that aren't Pyodide's or pinned here from PyPI: the pure-Python wheel (py3-none-any) of the
 * latest version (or the one pinned with ==), its SHA-256 as PyPI publishes it, and its dependencies (by their
 * markers, for this Python), recursively. Each resolution is kept in the folder (resolved.json), so a package
 * stays at the version first resolved, as in a lockfile. A package with no pure-Python wheel can't run in the
 * sandbox (compiled code needs a Pyodide build) and is reported.
 */
export async function resolveFromPyPI(names: string[], dir = defaultPackageDir(), o: { fetch?: typeof fetch; index?: string } = {}): Promise<{ resolved: string[]; failed: Record<string, string> }> {
  const index = (o.index ?? process.env.AGENTSQL_PYPI_INDEX ?? 'https://pypi.org/pypi').replace(/\/$/, '');
  const get = o.fetch ?? fetch;
  const resolved = readResolved(dir); const base = packageCatalog();
  const failed: Record<string, string> = {}; const done: string[] = [];
  const visit = async (req: string, root: string): Promise<boolean> => {
    const r = parseRequirement(req);
    if (!r || !r.applies) return true;
    const key = normalizePackage(r.name);
    if (base[key] || resolved[key]) return true;
    const res = await get(`${index}/${encodeURIComponent(r.name)}${r.version ? '/' + encodeURIComponent(r.version) : ''}/json`);
    if (res.status === 404) { failed[root] = `${r.name} isn't on PyPI`; return false; }
    if (!res.ok) { failed[root] = `PyPI: HTTP ${res.status} for ${r.name}`; return false; }
    let meta: any = await res.json();
    const pure = (files: any[]) => files.find((f) => /-py3-none-any\.whl$/.test(f.filename)) ?? files.find((f) => /-py2\.py3-none-any\.whl$/.test(f.filename));
    let whl = pure(meta.urls ?? []);
    if (!whl && !r.version && meta.releases) {
      // the latest release has no pure-Python wheel: the newest that does
      const v = Object.keys(meta.releases).filter((x) => /^[\d.]+$/.test(x) && pure(meta.releases[x])).sort(vcmp).pop();
      if (v) {
        const again = await get(`${index}/${encodeURIComponent(r.name)}/${encodeURIComponent(v)}/json`);
        if (again.ok) { meta = await again.json(); whl = pure(meta.urls ?? []); }
      }
    }
    if (!whl) {
      const sdistOnly = (meta.urls ?? []).length && (meta.urls ?? []).every((f: any) => !f.filename.endsWith('.whl'));
      failed[root] = sdistOnly ? `${r.name} ${meta.info?.version ?? ''} is published only as source, with no wheel the sandbox can install`
        : `${r.name} ${meta.info?.version ?? ''} has no pure-Python wheel: it needs compiled code, which the sandbox can only run for Pyodide's own packages`;
      return false;
    }
    const deps = ((meta.info?.requires_dist ?? []) as string[]).map(parseRequirement).filter((d): d is NonNullable<typeof d> => !!d && d.applies);
    resolved[key] = { name: meta.info?.name ?? r.name, version: meta.info?.version, file_name: whl.filename, sha256: whl.digests.sha256, url: whl.url,
      depends: deps.map((d) => normalizePackage(d.name)), imports: [] };
    for (const d of deps) if (!(await visit(d.name + (d.version ? '==' + d.version : ''), root))) { delete resolved[key]; return false; }
    return true;
  };
  for (const n of names) {
    const root = parseRequirement(n)?.name ?? n;
    try { if (await visit(n, root)) done.push(root); } catch (e: any) { failed[root] = `PyPI: ${e?.message ?? e}`; }
  }
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${RESOLVED}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmp, JSON.stringify({ ...readResolved(dir), ...resolved }, null, 1)); fs.renameSync(tmp, path.join(dir, RESOLVED));
  return { resolved: done, failed };
}

/**
 * Set up a task's Python environment: resolve each requirement (Pyodide's packages, the pinned file libraries,
 * else PyPI) and fetch what isn't on this machine. Like creating a virtual environment and installing into it,
 * except that it happens on the executor and the code later runs in the sandbox, offline.
 */
export async function installRequirements(reqs: string[], dir = defaultPackageDir()): Promise<{ ready: string[]; failed: Record<string, string> }> {
  const names = reqs.map((r) => parseRequirement(r)?.name ?? r);
  const unknown = names.filter((n) => resolvePackages([n], dir).unknown.length);
  const failed: Record<string, string> = {};
  if (unknown.length) {
    if (process.env.AGENTSQL_PYTHON_FETCH === '0') for (const n of unknown) failed[n] = 'not one of the sandbox\'s packages, and this executor doesn\'t fetch others (AGENTSQL_PYTHON_FETCH=0)';
    else Object.assign(failed, (await resolveFromPyPI(reqs.filter((r, k) => unknown.includes(names[k])), dir)).failed);
  }
  const toFetch = names.filter((n) => !failed[n] && missingPackages([n], dir).length);
  if (toFetch.length) Object.assign(failed, (await fetchOnDemand(toFetch, dir)).failed);
  return { ready: names.filter((n) => !failed[n] && !missingPackages([n], dir).length), failed };
}

// ---------------------------------------------------------------- the environment a task needs

/** Python's standard library (and filekit, built into the sandbox): never installed. */
const STDLIB = new Set([
  'abc annotationlib antigravity argparse array ast asyncio atexit base64 bdb binascii bisect builtins bz2',
  'cProfile calendar cmath cmd code codecs codeop collections colorsys compileall compression concurrent',
  'configparser contextlib contextvars copy copyreg csv ctypes curses dataclasses datetime dbm decimal difflib',
  'dis doctest email encodings ensurepip enum errno faulthandler fcntl filecmp fileinput fnmatch fractions ftplib',
  'functools gc genericpath getopt getpass gettext glob graphlib grp gzip hashlib heapq hmac html http idlelib',
  'imaplib importlib inspect io ipaddress itertools json keyword linecache locale logging lzma mailbox marshal',
  'math mimetypes mmap modulefinder msvcrt multiprocessing netrc nt ntpath nturl2path numbers opcode operator',
  'optparse os pathlib pdb pickle pickletools pkgutil platform plistlib poplib posix posixpath pprint profile',
  'pstats pty pwd py_compile pyclbr pydoc pydoc_data pyexpat queue quopri random re readline reprlib resource',
  'rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtplib socket socketserver',
  'sqlite3 sre_compile sre_constants sre_parse ssl stat statistics string stringprep struct subprocess symtable',
  'sys sysconfig syslog tabnanny tarfile tempfile termios textwrap this threading time timeit tkinter token',
  'tokenize tomllib trace traceback tracemalloc tty turtle turtledemo types typing unicodedata unittest urllib',
  'uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xml xmlrpc zipapp zipfile zipimport zlib',
  'zoneinfo',
].join(' ').split(' ').concat(['filekit']));

/** Import names whose package is named differently (and isn't in Pyodide's import table). */
const IMPORT_ALIASES: Record<string, string> = {
  sklearn: 'scikit-learn', yaml: 'pyyaml', bs4: 'beautifulsoup4', PIL: 'pillow', cv2: 'opencv-python', dateutil: 'python-dateutil',
  docx: 'python-docx', pptx: 'python-pptx', skimage: 'scikit-image', Crypto: 'pycryptodome', jwt: 'pyjwt', dotenv: 'python-dotenv',
  magic: 'python-magic', serial: 'pyserial', attr: 'attrs', google: 'protobuf', fitz: 'pymupdf',
};

/** The package that provides an import (seaborn → seaborn, sklearn → scikit-learn, docx → python-docx), or undefined
 *  for the standard library. Unknown names are taken to be the package's own name, as they usually are. */
export function packageForModule(module: string, dir?: string): string | undefined {
  const top = module.split('.')[0];
  if (!top || STDLIB.has(top) || top.startsWith('_')) return undefined;
  const cat = packageCatalog(dir);
  const known = Object.values(cat).find((p) => (p.imports ?? []).includes(top));
  if (known) return known.name;
  return IMPORT_ALIASES[top] ?? top;
}

/** Modules of the sandbox itself, which no package provides (and which are blocked). */
const SANDBOX_MODULES = new Set(['js', 'pyodide', 'pyodide_js', 'micropip', 'pyodide_http']);

/** Whether a package is known without asking PyPI by name: Pyodide's, the pinned file libraries, one resolved here
 *  before, or a common library under another import name. Code that imports anything else gets it only by
 *  listing it in requirements, so a typo (import pandsa) never installs whatever PyPI has under that name. */
export function knownPackage(name: string, dir?: string): boolean {
  const n = normalizePackage(name);
  return !!packageCatalog(dir)[n] || Object.values(IMPORT_ALIASES).some((a) => normalizePackage(a) === n)
    || Object.values(NAMED_LIBRARIES).some((a) => normalizePackage(a) === n);
}

/** The packages code needs: what it imports, beyond the standard library, the sandbox's own modules and the
 *  workspace's own modules (localFiles: helpers.py is imported as helpers). Only known packages (see knownPackage);
 *  the others are in unknown. */
export function packagesForCode(code: string, dir?: string, localFiles: string[] = []): string[] & { unknown?: string[] } {
  const local = new Set(localFiles.map((f) => f.replace(/\/__init__\.py$/, '').replace(/\.py$/, '').split('/')[0]));
  const out = new Set<string>(); const unknown: string[] = [];
  for (const m of importedModules(code)) {
    if (SANDBOX_MODULES.has(m) || local.has(m)) continue;
    const p = packageForModule(m, dir);
    if (!p) continue;
    if (knownPackage(p, dir)) out.add(p); else unknown.push(p);
  }
  return Object.assign([...out], { unknown });
}

/** The libraries for files of each kind: attaching one means the task will open it. */
const FILE_TYPE_PACKAGES: Record<string, string[]> = {
  xlsx: ['openpyxl'], xlsm: ['openpyxl'], docx: ['python-docx'], pptx: ['python-pptx'], pdf: ['pypdf'],
  parquet: ['pandas', 'pyarrow'], png: ['pillow'], jpg: ['pillow'], jpeg: ['pillow'],
};
/** Libraries a request can name outright ("plot it with matplotlib", "a pandas pivot"): words, not guesses. */
const NAMED_LIBRARIES: Record<string, string> = {
  pandas: 'pandas', numpy: 'numpy', scipy: 'scipy', matplotlib: 'matplotlib', seaborn: 'seaborn', sklearn: 'scikit-learn',
  'scikit-learn': 'scikit-learn', statsmodels: 'statsmodels', sympy: 'sympy', networkx: 'networkx', openpyxl: 'openpyxl',
  'python-docx': 'python-docx', 'python-pptx': 'python-pptx', pypdf: 'pypdf', beautifulsoup: 'beautifulsoup4', bs4: 'beautifulsoup4',
  pyarrow: 'pyarrow', plotly: 'plotly', tabulate: 'tabulate', xlsxwriter: 'xlsxwriter', shapely: 'shapely', 'pyyaml': 'pyyaml',
};

/** The packages a task's use case calls for, from its request and its files: the libraries for the kinds of files it
 *  has (an attached workbook needs openpyxl) and the libraries the request names. */
export function packagesForUseCase(request: string, files: string[]): string[] {
  const out = new Set<string>();
  for (const f of files) for (const p of FILE_TYPE_PACKAGES[f.split('.').pop()?.toLowerCase() ?? ''] ?? []) out.add(p);
  for (const w of request.toLowerCase().match(/[a-z][a-z0-9-]+/g) ?? []) if (NAMED_LIBRARIES[w]) out.add(NAMED_LIBRARIES[w]);
  return [...out];
}
