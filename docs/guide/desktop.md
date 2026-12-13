# The desktop app

Agentgres for the desktop is Studio, an executor and an embedded database in one app. Download it, install it, open it, and talk to Pingu. You don't need Node, Postgres or a terminal.

## Download

Get the installer for your computer from the [latest release](https://github.com/tuneer-ai/agentgresSQL/releases/latest):

| Computer | File |
|---|---|
| Mac with Apple silicon (M1 or later) | `Agentgres-<version>-mac-arm64.dmg` |
| Mac with an Intel processor | `Agentgres-<version>-mac-x64.dmg` |
| Windows | `Agentgres-<version>-windows-x64.exe` |
| Linux | `Agentgres-<version>-linux-x86_64.AppImage`, or the `.deb` for Debian and Ubuntu (`arm64` builds too) |

- **Mac:** open the `.dmg` and drag Agentgres to Applications.
- **Windows:** run the `.exe` and follow the installer.
- **Linux:** make the AppImage executable (`chmod +x Agentgres-*.AppImage`) and run it, or install the `.deb` (`sudo apt install ./Agentgres-*.deb`).

::: warning Unsigned builds
Until the installers are signed, macOS says the app "can't be opened" (right-click it, choose **Open**, then **Open**), and Windows shows "Windows protected your PC" (**More info → Run anyway**).
:::

## First launch

1. Agentgres creates its database and opens Studio in its own window.
2. **API keys** opens: enter an Anthropic API key, or AWS credentials for Amazon Bedrock, and **Save**. You can change keys any time from **File → API keys** (**Cmd+,** or **Ctrl+,**).
3. In Studio, choose **Start from a template** and pick **Pingu**, then ask away.

**OpenRouter:** put your OpenRouter key in **Anthropic API key** and `https://openrouter.ai/api` in **Anthropic-compatible address**, then register models in Studio under their OpenRouter names (`anthropic/claude-sonnet-4.5`, for example). Other services with an Anthropic-compatible API work the same way.

Keys take effect right away; there's no restart. The same window holds the OAuth clients that Google, Microsoft and Slack sign-ins need (see [Connections](../connections.md)).

## Where your data is

Everything stays on your computer, in the app's data folder (**File → Show data folder**):

| System | Folder |
|---|---|
| macOS | `~/Library/Application Support/Agentgres` |
| Windows | `%APPDATA%\Agentgres` |
| Linux | `~/.config/Agentgres` |

| In it | What it is |
|---|---|
| `db/` | The database (PGlite: Postgres compiled to WebAssembly). Agents, runs, memory, connections, everything. |
| `files/` | Workspace files too large to keep in the database. |
| `secret.key` | The key that encrypts connection credentials. Back it up with `db/`: without it, connections have to be made again. |
| `keys.json` | Your API keys, encrypted with the system keychain where there is one (Keychain on macOS, DPAPI on Windows, libsecret on Linux). |
| `python-packages/` | Python packages agents have used, fetched once. |

**Back up** by quitting Agentgres and copying the folder. **Start over** by quitting and deleting it.

Only one copy of the app runs at a time, because only one process can open the database: launching it again brings the open window forward.

## Updates

The app checks GitHub Releases when it starts, downloads a new version in the background, and installs it the next time you quit. Your data folder is kept, and the database is upgraded (its migrations run) the first time the new version opens it. On macOS, updates need a signed build.

## Studio in a browser

**File → Open Studio in browser** opens the same Studio at `http://127.0.0.1:7700` (or another free port if 7700 is taken). It's only reachable from this computer, and the link carries the session's token.

## For maintainers: building and releasing

The app is in `desktop/`: `main.js` (the Electron main process), `keys.html` and `keys.js` (the API keys window), `preload.cjs`, and `build/` (the icon and macOS entitlements). It imports the compiled library from `dist/`, so it's the same code as the CLI's `agentsql studio --db pglite:<dir> --executor`.

```bash
npm run desktop        # build, then run the app from the repository
npm run desktop:dist   # build the installers for this computer into release/
```

**Releasing:** set the version in `package.json`, then tag it:

```bash
git tag v0.4.0 && git push origin v0.4.0
```

`.github/workflows/desktop.yml` builds on macOS (Apple silicon and Intel), Windows and Linux (x64 and arm64), and publishes the installers, with the files the updater reads, to the release for that tag. Running the workflow by hand builds without publishing and attaches the installers to the run.

**Signing:** add these repository secrets, and the next release is signed (without them, the installers are unsigned):

| Secret | For |
|---|---|
| `MAC_CERT_P12`, `MAC_CERT_PASSWORD` | A **Developer ID Application** certificate, exported as `.p12` and base64-encoded |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | Notarization, so macOS opens the app without a warning |
| `WIN_CERT_P12`, `WIN_CERT_PASSWORD` | A Windows code-signing certificate (`.pfx`, base64) |

**What's inside:** Electron runs Studio's server and an executor in the main process, on PGlite in the data folder. PGlite, Pyodide (for `run_python`) and QuickJS load WebAssembly from disk, and the local embedding model is native code, so those packages are unpacked next to the app's archive (`asarUnpack` in `electron-builder.yml`). Python code runs in a child process: Electron's own binary, run as plain Node.
