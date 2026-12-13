/**
 * Python for code tools, with Pyodide (CPython compiled to WebAssembly) in a separate Node process.
 *
 * Layers of isolation:
 *  1. The process runs under Node's permission model: it can read only Pyodide's own files and its
 *     runner script; no file writes, child processes, worker threads, native addons or WASI.
 *  2. Before Python loads, Node's network APIs (fetch, net, tls, dgram, dns, http, https) are disabled
 *     in that process. (Node 22's permission model doesn't cover the network, so this is done in-process.)
 *  3. Pyodide gets an empty `js` module, and the modules that bridge to JavaScript are removed and
 *     blocked from being imported again.
 *  4. Every call runs with fresh globals; a call that runs past its time limit kills the process.
 *
 * The standard library is available; extra packages are not. Code that needs packages or the network
 * belongs in a `function` tool.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FILEKIT_PY } from './filekit.js';

/** A file passed in or out: text, or {base64} for a binary file (a PDF, an image, a workbook). */
export type SandboxFile = string | { base64: string };
/** files: with files passed in, those the code created or changed, and ones too large to bring back. */
export interface PythonResult { value: unknown; logs: string[]; files?: { changed: Record<string, SandboxFile>; skipped: string[] } }
export class PythonError extends Error {
  constructor(message: string, readonly kind: 'timeout' | 'code_error' | 'sandbox_error') { super(message); }
}

const RUNNER = String.raw`
import net from 'node:net'; import tls from 'node:tls'; import dgram from 'node:dgram'; import dns from 'node:dns';
import http from 'node:http'; import https from 'node:https'; import readline from 'node:readline';
const deny = () => { throw new Error('network access is disabled in the Python sandbox'); };
net.connect = net.createConnection = deny; net.Socket.prototype.connect = deny; net.createServer = deny;
tls.connect = deny; dgram.createSocket = deny;
for (const k of ['lookup', 'resolve', 'resolve4', 'resolve6', 'lookupService']) { dns[k] = deny; dns.promises[k] = deny; }
// a Resolver of one's own can name its servers: close that too
for (const R of [dns.Resolver, dns.promises.Resolver]) {
  for (const k of Object.getOwnPropertyNames(R.prototype)) { if (k !== 'constructor' && typeof R.prototype[k] === 'function') R.prototype[k] = deny; }
}
let h2 = null; try { h2 = await import('node:http2'); h2.connect = deny; } catch {}
for (const k of ['send', 'bind', 'connect']) dgram.Socket.prototype[k] = deny;
http.request = http.get = https.request = https.get = deny;
// locked, so code that reaches JavaScript (Python escaping to the host) can't put them back: the module
// objects frozen; on the socket prototypes only the connecting methods (stdout is a socket too)
const lock = (o, k) => Object.defineProperty(o, k, { value: deny, writable: false, configurable: false });
lock(net.Socket.prototype, 'connect');
for (const k of ['send', 'bind', 'connect']) lock(dgram.Socket.prototype, k);
for (const o of [net, tls, dgram, dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype, http, https, h2 && (h2.default ?? h2)]) {
  try { if (o) Object.freeze(o); } catch {}
}
for (const k of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']) { try { delete globalThis[k]; } catch {} }
// no signals to other processes (the executor that started this one)
process.kill = process._kill = () => { throw new Error('signals are disabled in the Python sandbox'); };

// Pyodide's NODEFS reads file-flag constants through process.binding, which the permission model denies
import fsmod from 'node:fs'; import osmod from 'node:os';
process.binding = (name) => {
  if (name === 'constants') return { fs: fsmod.constants, os: osmod.constants };
  throw new Error('process.binding is disabled in the Python sandbox');
};
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
let logs = [];
const { loadPyodide } = await import(process.env.AGENTSQL_PYODIDE_MJS);
const packages = JSON.parse(process.env.AGENTSQL_PY_PACKAGES || '[]');
const py = await loadPyodide({
  indexURL: process.env.AGENTSQL_PYODIDE_DIR + '/',
  // packages come only from this folder (fetched and checked against Pyodide's lockfile beforehand);
  // with the network off, a missing one fails instead of being downloaded
  ...(packages.length ? { packageCacheDir: process.env.AGENTSQL_PY_PACKAGE_DIR + '/' } : {}),
  jsglobals: {},
  stdout: (l) => logs.push(l), stderr: (l) => logs.push(l),
});
// loaded before the lockdown below, which blocks the modules Pyodide installs packages with
if (packages.length) {
  const errors = [];
  await py.loadPackage(packages, { messageCallback: () => {}, errorCallback: (m) => errors.push(m), checkIntegrity: true });
  // names as Python packaging compares them: the lockfile says Pillow, the package is pillow
  const norm = (n) => String(n).toLowerCase().replace(/[-_.]+/g, '-');
  const loaded = new Set(Object.keys(py.loadedPackages || {}).map(norm));
  const missing = packages.filter((p) => !loaded.has(norm(p)));
  if (missing.length) { send({ fatal: 'could not load ' + missing.join(', ') + (errors.length ? ': ' + errors.join('; ') : '') }); process.exit(3); }
}
// pure-Python wheels from PyPI (the file libraries): checked against their pinned SHA-256 again here, then
// unpacked into site-packages, dependencies first
const wheels = JSON.parse(process.env.AGENTSQL_PY_WHEELS || '[]');
if (wheels.length) try {
  const { createHash } = await import('node:crypto');
  const site = py.runPython("import sysconfig; sysconfig.get_paths()['purelib']");
  for (const w of wheels) {
    const bytes = fsmod.readFileSync(process.env.AGENTSQL_PY_PACKAGE_DIR + '/' + w.file);
    if (createHash('sha256').update(bytes).digest('hex') !== w.sha256) { send({ fatal: w.file + " doesn't match its pinned SHA-256" }); process.exit(3); }
    py.unpackArchive(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), 'wheel', { extractDir: site });
  }
  py.runPython('import importlib; importlib.invalidate_caches()');
} catch (e) { send({ fatal: 'could not install ' + wheels.map((w) => w.file).join(', ') + ': ' + String(e && e.message || e).slice(0, 500) }); process.exit(3); }
// filekit (PDF and Excel with the standard library), importable by the code
py.FS.mkdirTree('/agentsql_lib');
py.FS.writeFile('/agentsql_lib/filekit.py', ` + JSON.stringify(FILEKIT_PY) + String.raw`);
py.runPython(String.raw` + '`' + String.raw`
import sys, json, importlib.abc
sys.path.insert(0, '/agentsql_lib')
_BLOCKED = ('js', 'pyodide', '_pyodide', 'pyodide_js', 'micropip', 'pyodide_http')
def _blocked(name):
    top = name.split('.')[0]
    return top in _BLOCKED or top.startswith('_pyodide') or top.startswith('pyodide')
for _m in list(sys.modules):
    if _blocked(_m):
        del sys.modules[_m]
sys.meta_path[:] = [f for f in sys.meta_path if 'Js' not in type(f).__name__]
class _Block(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path=None, target=None):
        if _blocked(name):
            raise ImportError(f"module {name!r} is not available in the sandbox")
        return None
sys.meta_path.insert(0, _Block())
# matplotlib's default backend here draws into a browser page through the blocked modules: plots go to files
import os as _os0
_os0.environ['MPLBACKEND'] = 'Agg'
# writing a file in a folder that isn't there yet creates the folder (open('results/x.csv', 'w'), savefig,
# filekit): models write to new folders all the time, and FileNotFoundError taught them nothing useful
import builtins as _bi, io as _io0
_open0 = _bi.open
def _open(file, mode='r', *a, **k):
    if isinstance(file, (str, bytes, _os0.PathLike)) and any(m in mode for m in 'wax'):
        d = _os0.path.dirname(_os0.fspath(file))
        if d and not _os0.path.isdir(d):
            try: _os0.makedirs(d, exist_ok=True)
            except OSError: pass
    return _open0(file, mode, *a, **k)
_bi.open = _open; _io0.open = _open
# pandas.read_excel needs openpyxl, which this Python doesn't have: when it's missing, Excel files are read with
# filekit (models reach for pd.read_excel as soon as an .xlsx is attached)
import importlib.util as _ilu
class _PandasExcel(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path=None, target=None):
        if name != 'pandas': return None
        sys.meta_path.remove(self)
        try: spec = _ilu.find_spec('pandas')
        finally: sys.meta_path.insert(1, self)
        if spec is None or spec.loader is None: return None
        run = spec.loader.exec_module
        def exec_module(module):
            run(module)
            if _ilu.find_spec('openpyxl') is None:
                def read_excel(io, sheet_name=0, **kw):
                    import filekit
                    rows = filekit.read_table(io, None if isinstance(sheet_name, int) else sheet_name)
                    return module.DataFrame(rows)
                module.read_excel = read_excel
        spec.loader.exec_module = exec_module
        return spec
sys.meta_path.insert(1, _PandasExcel())
def __agentsql_json(v):
    return json.dumps(v, default=str)
import os as _os, shutil as _shutil, base64 as _b64
_MAX_OUT = 200 * 1024 * 1024   # a file larger than this isn't saved (the workspace's file store takes up to 1 GB)
_files_state = {}
def __agentsql_files_in(files):
    # the task's files, in a folder of their own that the code runs in: text, or {"base64": ...} for binary. Each
    # file's size, modification time and kind are noted, so afterwards only the files the code created or changed
    # are read back (a workspace with a large PDF isn't re-encoded on every call)
    _shutil.rmtree('/work', ignore_errors=True)
    _os.makedirs('/work')
    _files_state.clear()
    for p, c in json.loads(files).items():
        full = _os.path.join('/work', p)
        _os.makedirs(_os.path.dirname(full), exist_ok=True)
        binary = isinstance(c, dict)
        with open(full, 'wb') as f:
            f.write(_b64.b64decode(c['base64']) if binary else c.encode('utf-8'))
        st = _os.stat(full)
        _files_state[p] = (st.st_size, st.st_mtime_ns, binary)
    _os.chdir('/work')
def __agentsql_files_out():
    # files the code created or changed (binary ones as base64; a file that came in as binary stays binary),
    # then the folder is cleared for the next call
    changed = {}; skipped = []
    for root, _, names in _os.walk('/work'):
        for n in names:
            full = _os.path.join(root, n); rel = _os.path.relpath(full, '/work')
            st = _os.stat(full); was = _files_state.get(rel)
            if was and was[0] == st.st_size and was[1] == st.st_mtime_ns:
                continue
            if st.st_size > _MAX_OUT:
                skipped.append(rel); continue
            with open(full, 'rb') as f:
                data = f.read()
            v = None
            # text: valid UTF-8 with no NUL bytes (zeros decode as UTF-8, but no text file has them)
            if not (was and was[2]) and b'\x00' not in data[:65536]:
                try:
                    v = data.decode('utf-8')
                except UnicodeDecodeError:
                    pass
            changed[rel] = v if v is not None else {'base64': _b64.b64encode(data).decode('ascii')}
    _os.chdir('/')
    _shutil.rmtree('/work', ignore_errors=True)
    _files_state.clear()
    return json.dumps({'changed': changed, 'skipped': skipped})
` + '`' + String.raw`);
const toJson = py.globals.get('__agentsql_json');
const filesIn = py.globals.get('__agentsql_files_in');
const filesOut = py.globals.get('__agentsql_files_out');
const dict = py.globals.get('dict');
for (const k of ['__agentsql_json', '__agentsql_files_in', '__agentsql_files_out']) py.globals.delete(k);
send({ ready: true });

// One set of globals for the process, and the process is one run's: what a call defines, the next can use,
// as models expect from a notebook (each call starting blank failed with NameError on the second call).
const g = dict();
g.set('__name__', '__main__');   // scripts guarded by if __name__ == "__main__": run
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  const req = JSON.parse(line);
  logs = [];
  const files = req.files ? JSON.stringify(req.files) : null;
  let out = null;
  try {
    if (files) filesIn(files);
    const input = py.toPy(req.input ?? null);
    g.set('input', input); g.set('args', input);
    let r;
    try { r = py.runPython(req.code, { globals: g }); }
    catch (e) {
      // a script body ending in "return result" (models write them as if inside a function): run it as one
      if (!/'return' outside function/.test(String(e && e.message))) throw e;
      const body = req.code.split('\n').map((l) => '    ' + l).join('\n');
      r = py.runPython('def __agentsql_main():\n' + body + '\n__agentsql_main()', { globals: g });
    }
    const json = toJson(r);
    if (r && typeof r.destroy === 'function') r.destroy();
    if (files) out = JSON.parse(filesOut());
    send({ id: req.id, ok: true, value: JSON.parse(json), logs, ...(out ? { files: out } : {}) });
  } catch (e) {
    const msg = String(e && e.message || e).trim().split('\n').filter(Boolean);
    // sys.exit() / exit() with no code or 0: the script finished
    if (msg.some((l) => /^SystemExit(: (0|None))?$/.test(l.trim()))) {
      if (files && !out) { try { out = JSON.parse(filesOut()); } catch {} }
      send({ id: req.id, ok: true, value: null, logs, ...(out ? { files: out } : {}) });
      continue;
    }
    // files written before the error are kept too: a long script that fails at the end shouldn't lose them
    if (files && !out) { try { out = JSON.parse(filesOut()); } catch {} }
    // the error's own line: Pyodide adds advice after some ("See https://pyodide.org/...", how to install a
    // package) that doesn't apply in the sandbox and would send a model the wrong way
    const errLine = [...msg].reverse().find((l) => /^\w*(Error|Exception)\b/.test(l)) ?? msg[msg.length - 1] ?? 'error';
    send({ id: req.id, ok: false, error: errLine, detail: msg.slice(-6).join('\n'), logs, ...(out ? { files: out } : {}) });
  }
}
`;

/** The line of a Node crash that says why (not the stack trace or the version line after it). */
export function crashReason(stderr: string): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  const why = lines.find((l) => /^(\w*Error|Error \[|code: )/.test(l)) ?? lines.find((l) => /ERR_|denied|cannot|not found/i.test(l));
  const code = lines.find((l) => /^code: /.test(l));
  return [why, code && code !== why ? code : ''].filter(Boolean).join(' ') || lines.slice(-3).join(' ');
}

/** One sandbox process, reused across calls; restarted after a timeout or a crash. */
export class PythonSandbox {
  private proc?: ChildProcessWithoutNullStreams;
  private ready?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  private seq = 0;

  constructor(private opts: { heapMb?: number; startTimeoutMs?: number; packages?: string[]; wheels?: { file: string; sha256: string }[]; packageDir?: string } = {}) {}

  private start() {
    const require = createRequire(import.meta.url);
    // real paths: Node's permission model checks the resolved path, and on macOS the temp folder
    // (/var/folders/...) is a symlink to /private/var/folders/...; so is node_modules under pnpm
    // in the desktop app Pyodide is unpacked next to the app's archive (app.asar.unpacked), where a child process can read it
    const dir = fs.realpathSync(path.dirname(require.resolve('pyodide/package.json')).replace(/([/\\])app\.asar([/\\])/, '$1app.asar.unpacked$2'));
    const runner = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-py-'))), 'runner.mjs');
    fs.writeFileSync(runner, RUNNER);
    const pkgs = this.opts.packages ?? [];
    const wheels = this.opts.wheels ?? [];
    const pkgDir = pkgs.length || wheels.length ? fs.realpathSync(this.opts.packageDir ?? '') : '';
    const proc = spawn(process.execPath, [
      '--permission', `--allow-fs-read=${dir}`, `--allow-fs-read=${runner}`, ...(pkgDir ? [`--allow-fs-read=${pkgDir}`] : []),
      // a ceiling, not an allocation: room for a large file (a 300 MB dataset travels as one JSON line)
      `--max-old-space-size=${this.opts.heapMb ?? 2048}`, runner,
    ], {
      env: { AGENTSQL_PYODIDE_DIR: dir, AGENTSQL_PYODIDE_MJS: pathToFileURL(path.join(dir, 'pyodide.mjs')).href, PATH: '',
             // in the desktop app process.execPath is Electron: this makes it run the sandbox as plain Node
             ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
             ...(pkgDir ? { AGENTSQL_PY_PACKAGES: JSON.stringify(pkgs), AGENTSQL_PY_WHEELS: JSON.stringify(wheels), AGENTSQL_PY_PACKAGE_DIR: pkgDir } : {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    this.ready = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new PythonError('Python sandbox did not start in time', 'sandbox_error')), this.opts.startTimeoutMs ?? 30000);
      const onLine = (line: string) => {
        if (line.includes('"ready":true')) { clearTimeout(t); resolve(); }
        else if (line.startsWith('{"fatal"')) { clearTimeout(t); reject(new PythonError(JSON.parse(line).fatal, 'sandbox_error')); }
      };
      this.lines(proc, onLine);
      proc.once('exit', (code) => { clearTimeout(t); reject(new PythonError(`Python sandbox exited (${code}): ${crashReason(stderr)}`, 'sandbox_error')); });
    });
    proc.once('exit', () => {
      if (this.proc === proc) { this.proc = undefined; this.ready = undefined; }
      fs.rmSync(path.dirname(runner), { recursive: true, force: true });   // its temporary folder, with the runner script
    });
  }

  private listeners = new Map<number, (m: any) => void>();
  private lines(proc: ChildProcessWithoutNullStreams, first: (l: string) => void) {
    let buf = '';
    proc.stdout.on('data', (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        first(line);
        try {
          const m = JSON.parse(line);
          if (m.id !== undefined) this.listeners.get(m.id)?.(m);
        } catch { /* not a protocol line */ }
      }
    });
  }

  /** Run code with `input` (and its alias `args`) set; the value of the last expression is returned. With files,
   *  the code runs in a folder holding them, and the files it creates or changes come back. */
  run(code: string, input: unknown, timeoutMs = 5000, files?: Record<string, SandboxFile>): Promise<PythonResult> {
    const job = this.queue.then(() => this.runNow(code, input, timeoutMs, files));
    this.queue = job.catch(() => undefined);
    return job;
  }

  private async runNow(code: string, input: unknown, timeoutMs: number, files?: Record<string, SandboxFile>): Promise<PythonResult> {
    if (!this.proc) this.start();
    await this.ready;
    const proc = this.proc!;
    const id = ++this.seq;
    return new Promise<PythonResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(id);
        proc.off('exit', onExit);
        if (this.proc === proc) { this.proc = undefined; this.ready = undefined; }
        proc.kill('SIGKILL');   // the only reliable way to stop a busy interpreter; the next call starts a fresh one
        reject(new PythonError(`timed out after ${timeoutMs} ms`, 'timeout'));
      }, timeoutMs);
      const onExit = () => { clearTimeout(timer); this.listeners.delete(id); reject(new PythonError('Python sandbox stopped unexpectedly', 'sandbox_error')); };
      proc.once('exit', onExit);
      this.listeners.set(id, (m) => {
        clearTimeout(timer);
        proc.off('exit', onExit);
        this.listeners.delete(id);
        if (m.ok) resolve({ value: m.value, logs: m.logs, ...(m.files ? { files: m.files } : {}) });
        else reject(Object.assign(new PythonError(m.error, 'code_error'), { detail: m.detail, logs: m.logs, files: m.files }));
      });
      proc.stdin.write(JSON.stringify({ id, code, input, ...(files ? { files } : {}) }) + '\n');
    });
  }

  close() {
    this.proc?.kill('SIGKILL');
    this.proc = undefined;
  }
}
