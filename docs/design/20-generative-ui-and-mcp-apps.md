# 20 — Apps from a sentence: generative UI over connections, and MCP Apps

Status: proposed (Dec 2026). Builds on [18-apps.md](18-apps.md) (entities, actions, surfaces), connections ([../connections.md](../connections.md)) and the visual blocks in answers (PRs #136–#139).

## The experience

**Pick one or more connections, say what you want, and get a working app built for 2026, not 1996.**

1. **New app** in Igloo (or just ask in a chat): choose connections as chips (Linear, GitHub, HubSpot, Gmail, Stripe…) and describe the app in a sentence or a paragraph.
2. Pingu builds it. The app appears in a split view, with the live app as the main canvas and the conversation beside it. You watch it come together.
3. Change it by talking ("group by assignee", "add a burndown chart", "make the cards denser") or by pointing: select something in the app and say what to do with it.
4. Use it. It reads and changes your real data in those services, as you, with every action governed and recorded.
5. Pin the version you like, share it with people or groups, and open it full screen. Pingu's later changes wait as drafts.

Some examples:

| You pick | You say | You get |
|---|---|---|
| Linear, GitHub | "An engineering command center: my team's open issues as a board by status, PRs waiting on review, and what shipped this week" | A kanban you drag cards across (updates Linear), a review queue with one-click "request changes", a shipped-this-week timeline |
| HubSpot, Gmail | "A deal desk: deals closing this month, the last email on each, and a draft follow-up I can send" | A pipeline with inline stage edits, a side sheet per deal with the thread, an AI-drafted reply you edit and send (send passes the approval policy) |
| Stripe, Intercom | "Customer health: who's paying, who's unhappy, who's at risk" | A sortable account table with MRR, open conversations and a risk score; a chart of churn risk by plan; a detail panel per account |
| Google Calendar, Todoist | "Plan my week" | A week view with meetings and tasks, drag tasks into free slots (creates calendar holds), a focus-time meter |

## The quality bar (what "2026/27" means here)

Generated apps meet this bar, and it is checked before you see them:

- **Designed, not assembled:** Igloo's design system (type, spacing, color, light/dark), real hierarchy, no default-looking tables of everything.
- **Direct manipulation:** drag and drop, inline editing, multi-select with bulk actions, optimistic updates with undo.
- **Keyboard-first:** ⌘K command bar, shortcuts, focus states.
- **Alive:** skeleton loading, live refresh, subtle motion, toasts, empty states that suggest the next action.
- **Detail without leaving:** side sheets and popovers instead of page hops.
- **Real charts:** interactive, accessible, with a table view.
- **AI inside the app:** an "Ask Pingu about this view" affordance that sends the person's question, with what they're looking at, to the conversation.
- **Works everywhere:** responsive down to a phone; WCAG AA.

## Two kinds of app UI, one runtime

1. **Generated apps.** Pingu writes the app's code (React and TSX on Igloo's UI kit), from the person's description and the connected tools.
2. **Vendor views (MCP Apps).** Services that ship their own interface with their MCP server (Asana, Hex, Slack, Box, Figma) render inline, as is.

Both run the same way: as **MCP Apps** in a sandbox, talking to Igloo only through the MCP Apps bridge. A generated app is a first-party MCP App. Pingu picks the vendor's view when it already shows what's asked, generates an app otherwise, and can put vendor views inside a generated app.

**The difference from every other host:** a UI's tool calls never go straight to a service. Every call goes through the gate as the viewer: grants, policies, approvals and budgets apply, and the call is recorded as a run. The UI's code can be anything; its rights can't. That's what makes it safe to let a model write rich UI code: governance doesn't depend on reading the code. It is the core thesis (guarantees live in the database, not in the model or the harness) applied to UIs. Recorded interactions also become traces that memory and the feed learn from.

## What exists today

| Piece | Where | State |
|---|---|---|
| Surfaces: JSON spec, fixed component kit, calls as the viewer through the `surface` direct agent | `R__15_surfaces.sql`, `studio/src/surface.tsx`, `src/studio.ts` (`surface_data`, `surface_call`) | Works for entity actions and tools marked `app`. The look is dated |
| Connections: hosted MCP servers, OAuth or token; each tool registered as an `mcp` tool owned by whoever connected | `src/connections.ts` (`syncTools`), `R__20_connections.sql` | Works. Tool `_meta` dropped; no client capabilities declared |
| MCP tool calls, on executors | `src/tools.ts` (`McpToolAdapter.execute`) | Keeps `structuredContent` or the text; drops other content and `_meta` |
| Visual blocks in answers, checked before an answer is accepted | `studio/src/visual/`, `src/visual-spec.ts`, `src/visual-check.ts` | Merged (#136, #137). Its chart is the start of the UI kit's charts |
| Gate, grants, policies, approvals, budgets, runs | core | Works for every tool call |

## Architecture

```
 Igloo (studio origin)                         App sandbox (separate origin, CSP: no network)
 ┌──────────────────────────────┐              ┌──────────────────────────────────────────┐
 │ chat / app canvas            │  postMessage │  generated app bundle  or  vendor ui://  │
 │ AppBridge (host, no client) ◄├──────────────┤►  App (ext-apps)  +  Igloo UI kit         │
 │  oncalltool ──► /api/app_call│              └──────────────────────────────────────────┘
 └──────────────┬───────────────┘
                ▼
   surface direct agent, as the viewer ──► gate: grants · policies · approvals · budget ──► run, recorded
                ▼
   executor ──► MCP server (connection's tokens) / entity action / app storage
```

- **Host:** `AppBridge` from `@modelcontextprotocol/ext-apps` (`/app-bridge`), created with no MCP client. Every request goes to Igloo's handlers (table below).
- **Sandbox:** a separate origin (a second port for the web console, a custom protocol in the desktop app) serving a small proxy page. It sets the CSP and hosts the app in an inner frame. Generated apps get no network at all. Vendor views get exactly the domains their resource declares (`connectDomains`, `resourceDomains`, `frameDomains`, `baseUriDomains`). Permissions (camera, microphone, clipboard) are denied unless the resource asks and an ADMIN allows them.
- **Manifest:** every app declares the tools it may call (from the chosen connections, entity actions, or both) and whether it uses app storage. The bridge rejects anything outside the manifest. Grants and policies decide the rest. People review **the manifest** (what the app can touch), not the code.

| App request | What Agentgres does |
|---|---|
| `tools/call` | A direct run of the tenant's `surface` agent as the viewer, tagged with the app and version: gate, grants, policies, approvals, budget, recorded. Only tools in the manifest (a vendor view: its connection's tools; app-only tools, `visibility: ["app"]`, are callable here and never offered to models) |
| `resources/read` | Only `ui://` resources of the same connection |
| `ui/message` | A message in the conversation ("Ask Pingu about this view"), shown as sent from the app |
| `ui/update-model-context` | Context for the thread's next turn, and an input to the run's trace |
| `ui/open-link` | Opens after a confirmation showing the full URL |
| `ui/download-file` | Saved to the conversation's workspace, then offered as a download |
| `ui/request-display-mode` | Igloo decides: inline, fullscreen or pip |
| app storage (generated apps) | `agentsql.app_state`: per app, per viewer or shared, read and written as the viewer |
| sampling | Off, until a policy kind exists for it |

## Workstreams

### A — Foundations (shared)

- **A1. Keep the whole MCP result.** `McpToolAdapter` also returns `content` (all blocks), `structuredContent` and `_meta`, stored with the step for UIs (`steps.ui_result`). What models see doesn't change.
- **A2. Negotiate the Apps extension.** The connection and executor MCP clients advertise `io.modelcontextprotocol/ui` with `mimeTypes: ["text/html;profile=mcp-app"]`.
- **A3. Connection tools callable from apps.** The direct agents may call a connection's tools when an app's manifest names them (`exec_context` widens from "entity or `app`" to include them).
- **A4. Whose credentials.** A connection uses its owner's tokens. In open source, an app calling a connection's tools runs only for that connection's owner (or an ADMIN); anyone else is told whose connection it is. Per-viewer connections (each person signs in once and apps use their own tokens) are in AgentSQL-managed (open-core split).

### B — Runtime and vendor views

- **B1. App catalog.**
  - `agentsql.apps`: name, version, kind (`generated` or `vendor`), source, bundle, sha256, manifest, status (`current`, `draft`, `old`), pinned, owner, made by agent and run.
  - Vendor views are synced from connections: tools whose `_meta.ui.resourceUri` (or the legacy flat `ui/resourceUri`) names a `ui://` resource. A changed hash is a new version, and a draft while pinned.
- **B2. Sandbox origin and proxy page, CSP and permissions** (above).
- **B3. Bridge handlers** (table above).
- **B4. Rendering.**
  - **Vendor views:** in the chat, under the step whose tool has a view.
  - **Generated apps:** in the split view, in the chat (compact), and full screen (`#/apps/<name>`).
- **B5. Grants.** `GRANT VIEW ON APP …`, `GRANT ALTER ON APP …`. Tool policies hold for calls from apps unchanged: `APPROVAL FROM leads` on a Slack send also holds for a Send button inside an app.

### C — Generated apps

- **C1. Igloo UI kit.** A component library preloaded in the sandbox, so generated code composes designed parts instead of hand-rolling CSS. It's one prebuilt bundle served from the sandbox origin.
  - Components in the style of shadcn/ui, built on Radix primitives with Igloo's design tokens (light/dark).
  - Data table (TanStack Table), kanban and drag and drop (dnd-kit), charts (the visual blocks' charts, grown), command bar, sheets and dialogs, toasts, date and time pickers, icons (lucide), motion.
  - `useTool(name, args)` and `useAction(name)` hooks over the bridge, with loading, error and optimistic-update states built in; `useAppState(key)` for app storage.
- **C2. Build and store.** Pingu writes TSX files. Agentgres compiles them with esbuild against the kit (no npm installs; the kit is the dependency set) and stores source, bundle and manifest as a new app version.
- **C3. App storage.** For what the services don't hold: layouts, saved views, notes, local lists. Real records with sharing rules still go to entities.
- **C4. Pingu's `build-ui` skill.**
  1. Read the chosen connections' tools.
  2. Call the read tools once to see real shapes.
  3. Pick the layout pattern for the kind of app (board, queue, dashboard, planner, CRM, inbox).
  4. Write the app on the kit.
  5. Run the quality loop (C5).
  6. Show it.
- **C5. Quality loop**, before the person sees a version (like the visual-blocks check). Each failure goes back to Pingu with what's wrong:
  - It compiles.
  - It loads in a headless browser with the data from step 2: no console errors, every call in the manifest.
  - Accessibility lint (axe).
  - A screenshot review against the request and the quality bar (the model looks at it).
- **C6. The New app experience.**
  - A composer with the connection picker.
  - The split view, with build progress streaming in.
  - Point to edit: selecting an element sends its component path with the request.
  - Versions, pin and share.
- **C7. Surfaces.** The JSON surfaces stay for quick inline screens and for compatibility, re-skinned with the kit's styles. New apps are generated apps.

## Native SQL

```sql
SHOW APPS;  SHOW APP deal_desk;                         -- versions, manifest, who can view
PIN APP deal_desk;  ACCEPT APP deal_desk VERSION 4;
GRANT VIEW ON APP deal_desk TO GROUP sales;
SHOW APP VIEWS [FOR CONNECTION asana];                   -- vendor views, their CSP domains and permissions
ALTER CONNECTION asana ALLOW VIEW PERMISSIONS (clipboard_write);   -- ADMIN
```

## Phases

| Phase | Scope | Done when | Size |
|---|---|---|---|
| **0. Spike** | A1, A2; AppBridge host in the chat (`srcdoc`, no separate origin yet); `tools/call` through the gate; one vendor view and one hand-written app on a first cut of the kit | The ext-apps example and one catalog vendor (Asana or Hex) render; a hand-written Linear board moves a card as a recorded run as the viewer. **Also answers:** do vendors send UIs to any client that negotiates, or only to partner hosts? | 3–4 days |
| **1. Safe runtime** | B1 catalog and versions, B2 separate origin and CSP, B3 all handlers and manifest enforcement, B5 grants, C3 storage, A3, A4 | An app can't call outside its manifest or reach the network; an approval policy stops a button; non-owners can't use another person's connection | 1–1.5 weeks |
| **2. Apps from a sentence** | C1 kit, C2 build, C4 skill, C5 quality loop, C6 composer and split view | Picking Linear + GitHub and typing the command-center sentence produces a working app meeting the quality bar, without a person touching code | 2–3 weeks |
| **3. Compose and learn** | Vendor views inside generated apps, point to edit, traces from app interactions into memory and the feed, approvals that preview the vendor view | A deal desk combines HubSpot data with Slack's draft view; demonstrations in an app show up as reusable plans | 1–1.5 weeks |

Phase 0 decides the vendor-view half: if vendors gate their UIs to partner hosts, generated apps carry the load.

## Tests

- **Unit:** manifest parsing and enforcement; view-meta parsing (both key forms); CSP header building; esbuild compile errors reported with file and line.
- **Integration (pglite; `test/fake-mcp-service.ts` extended with a `ui://` resource):**
  - Sync stores views and versions; a pinned app's new version is a draft.
  - A call from an app runs as the viewer and is recorded.
  - An app-only tool is never offered to a model.
  - An approval policy holds on an app's call.
  - A non-owner can't use another person's connection through an app.
- **Grants attacks**, in the style of `grants-attacks-*.test.ts`. An app:
  - calling a tool outside its manifest
  - reading another connection's resources
  - writing another viewer's app state
  - escalating through `ui/message`
  - a generated app's code trying the network
- **Browser (Playwright):**
  - the sandbox origin can't read Studio storage
  - CSP blocks undeclared hosts
  - the quality loop catches a console error and an axe failure
  - display modes work

## Open decisions

1. **Publish Igloo apps outward.** Agentgres could also be an MCP Apps server: apps exposed as `ui://` resources would render in Claude, ChatGPT, VS Code and Copilot, with every call still coming back through the gate. This reverses the earlier decision that screens render only in Igloo. It's a large distribution channel. Proposed: decide after Phase 2.
2. **Per-viewer connections in open source** (A4). Proposed: owner-only in open source, per-viewer in managed.
3. **Kit base.** Proposed: Radix primitives with Igloo tokens, Tailwind compiled into the kit at build time. Generated code uses the kit's components and a fixed set of utility classes, so no CSS toolchain runs at app-build time.
4. **Entities stay** as the store for data with no home, two-sided rules and automations. Generative UI changes the default, not the foundation.
5. **Sampling from apps.** Proposed: off, until a policy kind exists for it.

## Out of scope

Apps on mobile as native apps (they are responsive web); offline use of vendor views; apps that call arbitrary web APIs directly (they go through connections or connectors, which are governed).
