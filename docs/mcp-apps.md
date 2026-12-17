# Apps: interfaces that act only through governed tool calls

Many services ship their own interface with their MCP server: an Asana timeline, a Hex chart, a Slack message draft. Agentgres shows them in the conversation, under the tool call they belong to, as [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview). Design: [design/20-generative-ui-and-mcp-apps.md](design/20-generative-ui-and-mcp-apps.md).

What's different from other hosts: **an app never calls a service directly.** Every tool call it makes is a run of the tenant's `apps` agent as the person using it. Grants, policies, approvals and budgets apply as if they had called the tool themselves, and the call is recorded as a run.

## Where apps come from

When you connect a service ([connections.md](connections.md)), Agentgres tells its server that it supports MCP Apps. If a tool points to an interface (`_meta.ui.resourceUri`, a `ui://` resource), the interface is fetched and kept as an **app**:

- **Its manifest** lists the tools it may call: its own server's tools and no others.
- **Its network** is what the resource declares (`connectDomains`, `resourceDomains`, …): nothing else is reachable.
- **Versions:** when the service changes the interface, the new one is a new version. If you've pinned the app, the new version waits as a draft until you accept it. `SHOW APP name` shows every version with its hash.
- **Interface-only tools** (`visibility: ["app"]`) can be called from the app but are never offered to a model.

## In the conversation

When an agent calls a tool that has an interface, the app appears under that step. It gets the call's arguments and its whole result (content, `structuredContent`). Igloo hosts it with the MCP Apps bridge, with no connection to the service of its own:

| The app asks to | What happens |
|---|---|
| call a tool | A direct run as you, through the gate. A tool that needs an approval waits in Inbox, and the app is told so |
| send a message | It's sent in the conversation, as from you |
| update what the agent knows | It goes with your next message: `[What Tracker board shows: …]` |
| open a link | You're asked first, with the full address |
| download a file | Your browser downloads it |
| go full screen | Igloo switches; Esc comes back |

## The sandbox

Apps run in an iframe sandboxed without `allow-same-origin`. They have an opaque origin, so they can't read Igloo's cookies, storage or API, or the page around them. A Content-Security-Policy placed before anything in the page allows only the domains the interface declared. Forms can't be submitted anywhere, popups and top-level navigation are blocked, and links go through Igloo.

## Who can use an app

With grants enforced:

- **Seeing an app** needs `VIEW` on it. Whoever connected the service owns its apps.
- **Each call** needs `EXECUTE` on the tool, as for any direct call (surfaces work the same way). A connection's tools are its owner's, so someone else uses them only if granted. Per-person sign-in is in AgentSQL-managed.
- **App state:** an app whose manifest has `storage` keeps state per person, or shared. Writing shared state needs `ALTER` on the app.

```sql
GRANT VIEW ON APP tracker__tracker_board TO alice;
GRANT INVOKE ON AGENT apps TO alice;
GRANT EXECUTE ON TOOL tracker__list_issues TO alice;
```

## Apps from a sentence

Pick one or more connections and say what you want: "a board of my open Linear issues by state, drag to move", "Stripe revenue this month next to failed payments I can retry". In Igloo that's **Apps → New app**, or just ask Pingu in a conversation.

Pingu hands the request to `app_builder`, the app builder that ships with it. `app_builder` runs as you, has every connection, and follows the `build-ui` skill:

1. It lists the connections' tools.
2. It calls each read once to see the real shape of the data.
3. It writes the app in TSX on **Igloo's UI kit**.
4. It saves it with `define_app`.

The app appears in the conversation as it's made. **Open the app** shows it full size, with the conversation beside it, so you can keep asking for changes.

`define_app` compiles the files and checks them before anything is saved:

- `App.tsx` is required, at most 20 files and 200 KB.
- Imports may only be `react`, `igloo` or the app's own files.
- No `fetch`, `XMLHttpRequest`, `WebSocket` or `EventSource`.
- Every tool the code names must be in the `tools` it lists.

Problems go back to the agent as `file:line:col: what's wrong`, and it fixes them and calls again. The tools must be actions, connectors or connected services' tools that the person can use. Nothing else can be called.

A generated app is an app like any other:

- **Versions:** the same files give the same version. A change makes a new one, which waits as a draft if the app is pinned.
- **Owner:** the agent that made it owns it. The person it was made for can open it, and others need `VIEW`.
- **Calls:** every call runs as whoever is using it.
- **State:** apps that remember things (a chosen view, notes) list `storage` and use `useAppState`.

**The kit** (`studio/src/kit`, served at `/appkit/kit.js` and `kit.css`) is designed so a generated app leads with what needs the person, not with a grid of boxes:

- **A brief.** One or two sentences written from the app's data, such as "$341k closes this month across five deals, and $22k is already won. *Globex is the one to move*…". Figures are picked out and the one thing to act on is marked.
- **Needs you.** The few items that need a decision, each with its reason and one suggested action. An action that sends or changes something previews it first, often in the service's own view.
- **What changed** since you last looked.
- **The main list.** Ordered by what needs you, without boxes. Each row's second line says what matters about it. Values can be edited in place, and you can select rows to act on them together or ask Pingu about them; the answer appears on the page.
- **Everything else:** boards, tables, sheets, dialogs, a ⌘K command bar, toasts and charts. Motion is gentle and is turned off for people who ask for reduced motion.

An app looks like Igloo: Igloo sends its colours and fonts in the MCP Apps standard theme variables (`hostContext.styles`), and the kit takes every colour from them, in light and dark. Vendor views that follow the standard match Igloo too. The full API and the quality bar Pingu builds to are in `examples/skills/build-ui/SKILL.md`.

**Words written from data.** Apps have no model of their own. A `Brief`, or a question about selected rows, is a run of the tenant's `app_writer` agent as the person:

- **What it sees:** only the data the app passes, which the person has already read through the app's governed calls. It has no tools.
- **Where it's recorded:** in the runs, and on the app's page under what people did with it.
- **Repeats:** the same question about the same data within 30 minutes reuses the answer.
- **Opting in:** an app declares this with `asks` in its manifest (`define_app`'s `asks: true`). Without it, the app can't make these calls.
- **Which model:** `app_writer` is created on first use with Pingu's model. Change its model like any agent's.

## Changing an app

Ask in the app's conversation, or use **Point to edit**. Pingu hands the change to `app_builder`, which skips the build steps:
1. It reads the saved app with `read_app`. Called with no name, `read_app` lists the apps the person may view (made for them, or granted) and the connected services' views; a name that isn't there gets that list in its error. An agent that builds apps also starts with that list in its first message: each app with the conversation it was made in, when it last changed and what was asked, this conversation's first. So "change my Jira board" from another conversation finds the app at once. Reading an app always needs the person's `VIEW`: running the agent that made it isn't enough.
2. It sends `define_app` only the edits, as exact text to find and its replacement. Everything else (title, tools, views, state, writing) stays as saved.
3. The edits apply to the newest version, a draft included, so changes made one after another build on each other.

An edit that doesn't match, or a version that doesn't build, saves nothing and goes back to Pingu to fix. An agent can read or change only an app that the person it works for can see. It may change what it made, and what the agent that called it made: so `app_builder`, called by Pingu, changes apps Pingu made before it shipped. Called by any other agent, or on its own, it can't.

## Composing and changing apps

- **A service's own view inside an app.** A generated app can place a connected service's interface (Slack's draft, an Asana task) with `<VendorView app tool args />`, if it lists it in `views`. Igloo draws the view over that spot in its own sandbox. It isn't nested inside the app, which would give the app's code the vendor's network. The view's tool is called as the person, under the vendor view's own manifest.
- **Point to edit.** On an app's page, **Point to edit** outlines the part under the pointer. Click it and say what should change. The request goes to the conversation the app came from, with the part's component path (for example `DealDesk › Card › DealRow › Badge`) and what it shows.
- **Approvals show the vendor's view.** When a call to a tool with an interface waits for approval, the approval shows the call in that interface, fed the pending arguments. It's a preview: nothing the view asks for runs from there.
- **What people did with it.** An app's page lists the calls made through it: who, which tool, and how each went. Each links to its run. Whoever may change the app (`ALTER`) sees everyone's calls; others see their own.

## Not yet

- Learning from app use: calls through apps are recorded runs, but they don't yet feed memory or the feed as reusable plans.
- A quality loop that renders a generated app headless before showing it (load errors, accessibility, a screenshot review). Today the build checks only the source and the compile.
- Sampling from apps (an app asking for model completions): off until a policy kind exists for it.
