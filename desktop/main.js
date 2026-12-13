/**
 * Agentgres for the desktop: Studio and an executor in one app, on an embedded PGlite database kept in a folder on
 * this computer. Nothing to install first: no Node, no Postgres.
 *
 * Where things are kept (the app's data folder: ~/Library/Application Support/Agentgres on a Mac,
 * %APPDATA%\Agentgres on Windows, ~/.config/Agentgres on Linux):
 *   db/            the database (PGlite). Only one process can open it, so the app runs one instance.
 *   files/         workspace files too big for the database
 *   secret.key     the key that encrypts connection credentials
 *   keys.json      the API keys entered in API keys… (encrypted with the system keychain when it's available)
 */
import { app, BrowserWindow, Menu, dialog, ipcMain, safeStorage, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 7700;   // a fixed port keeps Studio's address, its saved settings and OAuth redirect addresses the same each launch

// The keys people can enter. They're put in the environment, where the model providers and sign-ins read them.
const KEYS = [
  { name: 'ANTHROPIC_API_KEY', label: 'Anthropic API key (or an OpenRouter key)', group: 'Models', secret: true },
  { name: 'ANTHROPIC_BASE_URL', label: 'Anthropic-compatible address (OpenRouter: https://openrouter.ai/api)', group: 'Models', placeholder: 'https://api.anthropic.com' },
  { name: 'AWS_ACCESS_KEY_ID', label: 'AWS access key ID (Amazon Bedrock)', group: 'Models' },
  { name: 'AWS_SECRET_ACCESS_KEY', label: 'AWS secret access key', group: 'Models', secret: true },
  { name: 'AWS_REGION', label: 'AWS region', group: 'Models', placeholder: 'us-east-1' },
  { name: 'AGENTSQL_GOOGLE_CLIENT_ID', label: 'Google OAuth client ID', group: 'Sign-in apps' },
  { name: 'AGENTSQL_GOOGLE_CLIENT_SECRET', label: 'Google OAuth client secret', group: 'Sign-in apps', secret: true },
  { name: 'AGENTSQL_MICROSOFT_CLIENT_ID', label: 'Microsoft (Entra) client ID', group: 'Sign-in apps' },
  { name: 'AGENTSQL_MICROSOFT_CLIENT_SECRET', label: 'Microsoft (Entra) client secret', group: 'Sign-in apps', secret: true },
  { name: 'AGENTSQL_SLACK_CLIENT_ID', label: 'Slack client ID', group: 'Sign-in apps' },
  { name: 'AGENTSQL_SLACK_CLIENT_SECRET', label: 'Slack client secret', group: 'Sign-in apps', secret: true },
];

app.setName('Agentgres');   // the data folder's name, in development too
if (!app.requestSingleInstanceLock()) app.exit(0);   // a second launch hands over to the first (below) and quits

const data = () => app.getPath('userData');
const keysFile = () => path.join(data(), 'keys.json');

/** The saved keys: { NAME: value }. Stored encrypted with the system keychain when there is one. */
async function readKeys() {
  try {
    const f = JSON.parse(fs.readFileSync(keysFile(), 'utf8'));
    if (f.encrypted) return JSON.parse((await safeStorage.decryptStringAsync(Buffer.from(f.encrypted, 'base64'))).result);
    return f.plain ?? {};
  } catch { return {}; }
}
async function writeKeys(keys) {
  const clean = Object.fromEntries(Object.entries(keys).filter(([k, v]) => KEYS.some((d) => d.name === k) && typeof v === 'string' && v.trim()).map(([k, v]) => [k, v.trim()]));
  const body = await safeStorage.isAsyncEncryptionAvailable()
    ? { encrypted: (await safeStorage.encryptStringAsync(JSON.stringify(clean))).toString('base64') } : { plain: clean };
  fs.mkdirSync(data(), { recursive: true });
  fs.writeFileSync(keysFile(), JSON.stringify(body), { mode: 0o600 });
  // apply now: the providers read the environment on every call, so a new key works without a restart
  for (const d of KEYS) { if (clean[d.name]) process.env[d.name] = clean[d.name]; else delete process.env[d.name]; }
  return clean;
}
const hasModelKey = () => !!(process.env.ANTHROPIC_API_KEY || (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY));

let main, keysWin, running;

function openKeys(first = false) {
  if (keysWin) { keysWin.focus(); return; }
  keysWin = new BrowserWindow({ width: 560, height: 640, title: 'API keys', parent: main, modal: !!main, show: false, autoHideMenuBar: true,
    webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, sandbox: true } });
  keysWin.loadFile(path.join(here, 'keys.html'), { query: first ? { first: '1' } : {} });
  keysWin.once('ready-to-show', () => keysWin.show());
  keysWin.on('closed', () => { keysWin = undefined; });
}
ipcMain.handle('keys:get', async () => ({ defs: KEYS, values: await readKeys(), encrypted: await safeStorage.isAsyncEncryptionAvailable() }));
ipcMain.handle('keys:save', async (_e, values) => { await writeKeys(values); keysWin?.close(); return true; });

/** Studio on 127.0.0.1:7700 (or a free port if that's taken), with the executor in the same process. */
async function start() {
  // the data folder holds everything; set before the modules that read these load
  process.env.AGENTSQL_SECRET_KEY_FILE ??= path.join(data(), 'secret.key');
  process.env.AGENTSQL_FILE_STORE ??= path.join(data(), 'files');
  process.env.AGENTSQL_PYTHON_PACKAGES ??= path.join(data(), 'python-packages');
  const { AgentSQL } = await import('../dist/src/client.js');
  const { createStudio } = await import('../dist/src/studio.js');
  const { localExecutor } = await import('../dist/src/runtime.js');

  const client = await AgentSQL.open(`pglite:${path.join(data(), 'db')}`);   // made and migrated on first launch, upgraded on later ones
  const flags = { id: 'desktop', quiet: 'true', connection_worker: 'off' };   // Studio runs the sign-in worker (its page is the callback)
  const executor = localExecutor(client, flags);
  executor.start();
  const token = crypto.randomBytes(12).toString('hex');
  const server = createStudio({ client, token, executor, makeExecutor: () => localExecutor(client, flags) });
  const port = await new Promise((resolve, reject) => {
    server.once('error', (e) => e.code === 'EADDRINUSE' ? server.listen(0, '127.0.0.1') : reject(e));
    server.on('listening', () => resolve(server.address().port));
    server.listen(PORT, '127.0.0.1');
  });
  process.env.AGENTSQL_STUDIO_URL ??= `http://127.0.0.1:${port}`;
  return { client, executor, server, url: `http://127.0.0.1:${port}/?token=${token}` };
}

function createWindow(url) {
  main = new BrowserWindow({ width: 1360, height: 880, minWidth: 900, minHeight: 600, title: 'Agentgres', show: false,
    backgroundColor: '#0f1115', webPreferences: { contextIsolation: true, sandbox: true } });
  main.loadURL(url);
  main.once('ready-to-show', () => main.show());
  const local = (u) => { try { return new URL(u).host === new URL(url).host; } catch { return false; } };
  // a sign-in window Studio opens (window.open with a size) stays in the app, so it can report back to Studio;
  // ordinary links open in the browser
  main.webContents.setWindowOpenHandler(({ url: u, disposition }) => {
    if (disposition === 'new-window' || local(u)) return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true } };
    if (/^https?:/.test(u)) void shell.openExternal(u);
    return { action: 'deny' };
  });
  main.webContents.on('will-navigate', (e, u) => { if (!local(u)) { e.preventDefault(); if (/^https?:/.test(u)) void shell.openExternal(u); } });
  main.on('closed', () => { main = undefined; });
}

function menu(url) {
  const mac = process.platform === 'darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ role: 'appMenu' }] : []),
    { label: 'File', submenu: [
      { label: 'API keys…', accelerator: 'CmdOrCtrl+,', click: () => openKeys() },
      { label: 'Open Studio in browser', click: () => shell.openExternal(url) },
      { label: 'Show data folder', click: () => shell.openPath(data()) },
      { type: 'separator' }, mac ? { role: 'close' } : { role: 'quit' },
    ] },
    { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
    { role: 'help', submenu: [{ label: 'Documentation', click: () => shell.openExternal('https://tuneer-ai.github.io/agentgresSQL/') }] },
  ]));
}

async function checkForUpdates() {
  if (!app.isPackaged || process.env.AGENTGRES_NO_UPDATES) return;
  try {
    const { default: updater } = await import('electron-updater');
    await updater.autoUpdater.checkForUpdatesAndNotify();   // downloads in the background; installs on the next quit
  } catch (e) { console.error('update check failed:', e?.message ?? e); }
}

app.on('second-instance', () => { if (main) { if (main.isMinimized()) main.restore(); main.focus(); } });

app.whenReady().then(async () => {
  Object.assign(process.env, await readKeys());
  try {
    running = await start();
  } catch (e) {
    dialog.showErrorBox('Agentgres couldn’t start', `${e?.message ?? e}\n\nData folder: ${data()}`);
    app.exit(1);
    return;
  }
  menu(running.url);
  createWindow(running.url);
  if (!hasModelKey()) openKeys(true);   // first launch: a model key, so Pingu can answer
  void checkForUpdates();
  app.on('activate', () => { if (!main) createWindow(running.url); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

// stop cleanly, so the database is closed before the process ends
let stopping = false;
app.on('before-quit', (e) => {
  if (!running || stopping) return;
  e.preventDefault();
  stopping = true;
  const { server, executor, client } = running;
  server.close();
  Promise.resolve(executor.stop()).catch(() => {}).then(() => client.close()).catch(() => {}).finally(() => app.exit(0));
});
