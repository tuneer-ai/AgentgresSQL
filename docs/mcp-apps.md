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

## Not yet

- Apps generated from a description over your connections (phase 2 of the design).
- Embedding vendor views inside generated apps; approvals that preview the vendor view (phase 3).
- Sampling from apps (an app asking for model completions): off until a policy kind exists for it.
