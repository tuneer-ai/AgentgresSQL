# 20 — Generative UI over connections, and MCP Apps

Status: proposed (Dec 2026). Builds on [18-apps.md](18-apps.md) (entities, actions, surfaces), connections ([../connections.md](../connections.md)) and the visual blocks in answers (PRs #136–#139).

## What we're building

Two ways for Pingu to put a working screen in front of a person, both governed by Agentgres the same way:

1. **MCP Apps (vendor UIs).** Many services ship their own interface with their MCP server (Asana timelines, Hex charts, Slack message drafts, Box previews, Figma diagrams). Igloo renders it inline in the chat, and every click inside it is a governed run.
2. **Generative UI over connections.** Most services ship only tools. Pingu builds the screen itself (a dashboard, a to-do board, a triage queue) from the data those tools return, as a surface, without making entities first.

Pingu picks between the two: the vendor's view when there is one, a generated surface when there isn't, and both side by side when a screen needs several services.

**What sets this apart:** other hosts pass a view's tool calls straight to the vendor's server. Here every call from a view or a surface passes the gate: it runs as the viewer, under grants, policies, approvals and budgets, and is recorded as a run. Recorded interactions become traces that memory and the feed learn from. This is the core thesis (guarantees live in the database, not in the model or the harness) applied to UIs.

## What exists today

| Piece | Where | State |
|---|---|---|
| Surfaces: JSON spec, fixed component kit, data sources and buttons call actions as the viewer through the `surface` direct agent | `sql/repeatable/R__15_surfaces.sql`, `studio/src/surface.tsx`, `src/studio.ts` (`surface_data`, `surface_call`) | Works for entity actions and tools marked `app` |
| Connections: OAuth or token sign-in to hosted MCP servers; each server tool registered as an `mcp` tool owned by whoever connected | `src/connections.ts` (`syncTools`), `R__20_connections.sql` | Works. Tool `_meta` is dropped; the MCP client declares no capabilities |
| MCP tool calls, on executors | `src/tools.ts` (`McpToolAdapter.execute`) | Keeps `structuredContent`, or else the text (JSON-parsed when it parses). Drops other content blocks and `_meta` |
| Visual blocks in answers: chart, dashboard, whiteboard, Mermaid; checked before an answer is accepted | `studio/src/visual/`, `src/visual-spec.ts`, `src/visual-check.ts` | Merged (#136, #137) |
| Gate, grants, policies, approvals, budgets, runs | core | Works for every tool call |

What's missing: surfaces can't name connection tools; MCP results aren't rows; there are no chart or kanban components in surfaces; nothing keeps or renders `ui://` resources; the MCP client doesn't negotiate the Apps extension.

## Principles

1. **Every call is a run.** A view's or surface's tool call goes through the `surface` direct agent as the viewer: gate, grants, policies, approvals, budget, recorded. No UI calls a server directly.
2. **The UI adds no rights.** A view or surface can call only the tools it is bound to, and only what its viewer could call anyway.
3. **Numbers come from tools.** Screens read data through tool calls (or files code wrote), never from values a model typed.
4. **Reviewable and pinnable.** Third-party HTML and generated specs are catalog objects with versions and hashes. A pinned one isn't replaced; a new version waits as a draft.
5. **Degrade, don't break.** A host or server without Apps support still gets the tool's text result. A view that can't load falls back to the result. A screen that can't be built is an answer in words.

## Workstream A — Shared foundations

**A1. Keep the whole MCP result.** `McpToolAdapter` returns `content` (all blocks), `structuredContent` and `_meta`. The tool's `result` stays what agents see today (structured or text), so nothing changes for models. The full envelope is stored with the step for UIs (`steps.ui_result`, capped like other results).

**A2. Negotiate the Apps extension.** The connection and executor MCP clients advertise `io.modelcontextprotocol/ui` with `mimeTypes: ["text/html;profile=mcp-app"]`. Servers that check for support (per the spec, a UI-enabled tool must still return meaningful text) then send UIs.

**A3. Connection tools in surfaces.** Surfaces, and the `surface` and `apps` direct agents, may name a connection's tools. Read tools (`readOnlyHint`) may be data sources; write tools are buttons and forms. The checks in `R__15` and the direct-agent clause in `exec_context` widen from "entity or `app`" to "entity, `app`, or a connection tool".

**A4. Whose credentials.** A connection uses the tokens of whoever connected it. In open-source Agentgres, a surface or view that calls a connection's tools runs only for the connection's owner (or an ADMIN). Anyone else gets "this screen reads Alice's Linear connection". Per-viewer connections, where each person signs in once and screens use their own tokens, belong to AgentSQL-managed (open-core split).

**A5. Results as rows.** A surface data source may add `pick` (a path into the result: `"issues"`, `"data.items"`) and `fields` (rename or flatten: `{"title": "name", "owner": "assignee.displayName"}`). JSON in a text block is parsed, as today.

## Workstream B — MCP Apps host (vendor UIs in the chat)

**B1. App views in the catalog.** When a connection syncs, every tool whose `_meta.ui.resourceUri` (or the legacy flat key `ui/resourceUri`) names a `ui://` resource has that resource fetched with `resources/read` and stored as an **app view**:

```
agentsql.app_views (tenant_id, connection, uri, version, sha256, html, csp jsonb, permissions jsonb,
                    domain, prefers_border, tools text[], status ('current'|'draft'|'old'), pinned, fetched_at)
```

A changed hash is a new version. If the view is pinned, the new version waits as a draft until someone accepts it. Studio's connection page lists each connection's views with their CSP domains and permissions, so a person can review what will run.

**B2. Rendering.** When a step's tool has an app view and the step committed, the chat shows the view under that step (inline by default, fullscreen or picture-in-picture on request). The host side is `AppBridge` from `@modelcontextprotocol/ext-apps` (`/app-bridge`), created with no MCP client: every request goes to our own handlers (B3). It receives the tool input, partial input while the agent streams, and the result, as the spec's notifications.

**B3. Bridge handlers: the governed part.**

| View request | What Agentgres does |
|---|---|
| `tools/call` | A direct run of the tenant's `surface` agent as the viewer, tagged with the view and its step: gate, grants, policies, approvals, budget. Only the connection's tools. App-only tools (`visibility: ["app"]`) are callable here and never offered to models |
| `resources/read` | Only `ui://` resources of the same connection, from the catalog |
| `ui/message` | A user message in the conversation ("Pingu, schedule these"), shown as sent from the view |
| `ui/update-model-context` | Context for the thread's next turn, and an input to the run's trace |
| `ui/open-link` | Opens after a confirmation that shows the full URL |
| `ui/download-file` | Saved to the conversation's workspace, then offered as a download |
| `ui/request-display-mode` | Igloo decides: inline, fullscreen or pip |
| sampling | Off. A vendor view can't spend the person's model budget without a policy for it |

**B4. Sandbox.** Views run in a sandboxed iframe on a **separate origin**, so a vendor's HTML can never reach Studio's cookies, storage or API: a second port (`--app-view-port`, default Studio port + 1) for the web console, and a custom protocol in the desktop app. That origin serves a small sandbox proxy page. It applies the resource's CSP (`connectDomains`, `resourceDomains`, `frameDomains`, `baseUriDomains`; nothing declared means no network) as response headers and hosts the view in an inner frame. Permissions (camera, microphone, clipboard) are denied unless the resource asks and an ADMIN allows them for that connection.

**B5. Grants and policies.** `GRANT VIEW ON APP VIEW <connection>.<view> TO …` (a connection's views are viewable by its owner by default). Tool policies apply to view calls unchanged, so `APPROVAL FROM leads` on a Slack send also holds for the Send button inside Slack's view.

**B6. Learning from interactions.** A view's calls are steps of runs tagged `via: app_view`, so the person's demonstrations (the timeline they built by hand in Asana's view) are traces: plan memory can reuse the path next time without the UI, and the feed shows what the view did.

## Workstream C — Generative UI over connections

**C1. Surface spec additions.** Data sources over connection tools (A3, A5), and reload `every` N seconds for them (they don't notify).

**C2. Components.**
- `chart`: the chat's chart (`ChartView`) over a data source (`x`, `y`, `type`, `agg`).
- `kanban`: columns from a field's values, in a given order; cards are rows; moving a card calls a write tool with `$row.<field>` and `$to`.
- `app_view`: embeds a connection's app view inside a surface, with the arguments to call it with, so one screen can combine vendor views with generated parts.

**C3. Pingu's `build-ui` skill.** Asked for a dashboard, board or tracker over data that lives in a connected service:
1. List the connections' read tools.
2. Call the likely ones once to see what they return.
3. Choose `pick` and `fields`.
4. Write the spec with `define_surface`.
5. Load it as the person would (every source returns rows; every button's tool exists and is allowed).
6. Answer with the screen inline.

If a tool has an app view that already shows what was asked, it uses the view instead.

**C4. Routing.** `build-app` (entities) only when the data has no home in a connected service, or the app is two-sided with row-level rules, or it needs automations. Otherwise `build-ui`. The super-agent instructions say this in one line each.

**C5. Pinning and drafts.** As for surfaces today: the person pins a screen they like, and Pingu's later changes wait as drafts.

## Native SQL

```sql
SHOW APP VIEWS [FOR CONNECTION linear];               -- views, versions, CSP domains, status
SHOW APP VIEW asana.timeline;                          -- its tools, permissions, versions
PIN APP VIEW asana.timeline;  ACCEPT APP VIEW asana.timeline VERSION 3;
GRANT VIEW ON APP VIEW asana.timeline TO GROUP pm;
ALTER CONNECTION asana ALLOW VIEW PERMISSIONS (clipboard_write);   -- ADMIN
CREATE SURFACE triage DESCRIPTION '…' AS $${ "data": { "issues": { "action": "linear__list_issues", "pick": "issues", "every": 30 } }, … }$$;
```

## Phases

| Phase | Scope | Done when | Size |
|---|---|---|---|
| **0. Spike** | A1, A2; render one view in chat via AppBridge with `srcdoc` (no separate origin yet); `tools/call` through the gate | The ext-apps `basic-server` and one catalog vendor (Asana or Hex) render in Igloo, and a click inside runs as a recorded run. **Also answers:** do vendors send UIs to any client that negotiates, or only to partner hosts? | 2–3 days |
| **1. MCP Apps, safely** | B1 catalog and review, B4 separate origin and CSP, B3 all handlers, B5 grants | Views stored, versioned and pinned; separate origin; policies hold on view calls (test: an approval policy on a write tool stops the button) | 1–1.5 weeks |
| **2. Generative UI** | A3, A4, A5, C1, C2 (`chart`, `kanban`), C3 skill, C4 routing | "Make a board of my open Linear issues" gives a live kanban whose card moves change Linear, as the viewer, recorded | 1–1.5 weeks |
| **3. Compose and learn** | C2 `app_view` in surfaces, B6 traces, approvals that preview the vendor view | A screen combines a vendor view and generated parts; view interactions appear in memory and the feed | 1 week |

Phase 0 decides the rest. If vendors gate their UIs to partner hosts, Phase 1 builds against the ext-apps examples and the vendors that don't, and Phase 2 carries more weight.

## Tests

- **Unit:** `pick`/`fields` mapping; view-meta parsing (both key forms); CSP header building; spec checks for the new components.
- **Integration (pglite, fake MCP server in `test/fake-mcp-service.ts` extended with a `ui://` resource):** sync stores views and versions; a pinned view's new version is a draft; `tools/call` from a view runs as the viewer and is recorded; an app-only tool can't be offered to a model; an approval policy holds on a view call; a non-owner can't use another person's connection through a view or surface.
- **Grants attacks**, in the style of `grants-attacks-*.test.ts`: a view calling another connection's tools, reading another connection's `ui://` resources, a surface naming a tool its viewer can't execute, a view escalating through `ui/message`.
- **Browser (Playwright, as in this week's checks):** view renders; the separate origin can't read Studio storage; CSP blocks an undeclared host; display-mode switching.

## Open decisions

1. **Publish Igloo screens outward.** Agentgres could also be an MCP Apps server: surfaces exposed as `ui://` resources would render in Claude, ChatGPT, VS Code and Copilot, with every call still coming back through the gate. This reverses the earlier decision that surfaces render only in Igloo. It is a large distribution channel. Proposed: decide after Phase 2.
2. **Per-viewer connections in open source** (A4). Proposed: owner-only in open source; per-viewer in managed.
3. **Pingu-generated HTML views.** Beyond the fixed kit, Pingu could write HTML views that run in the same sandbox and bridge. More flexible, harder to review. Proposed: not now; the kit plus vendor views first.
4. **Entities stay** as the store for data with no home, two-sided rules and automations (routing in C4). Generative UI changes the default, not the foundation.
5. **Sampling from views.** Proposed: off, until a policy kind exists for it.

## Out of scope

Pingu-written HTML views; offline caching of vendor views; MCP Apps on mobile; the Agentgres-as-Apps-server direction (decision 1).
