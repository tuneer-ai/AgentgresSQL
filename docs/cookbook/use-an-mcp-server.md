# Use an MCP server you run

**You want** an agent to use tools from an MCP server: one you wrote, or one that runs as a local process.

For hosted services (Notion, GitHub, Linear…), it's easier to [connect them](connect-your-apps.md) on the Connections page. This recipe is for servers the executor starts or reaches with a fixed configuration.

## 1. Tell the executor about the server

```json
// mcp.json
{
  "notify": { "command": "npx", "args": ["tsx", "servers/notify.ts"], "env": { "SLACK_TOKEN": "env:SLACK_TOKEN" } },
  "crm":    { "url": "https://crm.internal/mcp", "headers": { "authorization": "Bearer {{env:CRM_TOKEN}}" } }
}
```

```bash
agentsql executor --db "$DB" --mcp mcp.json
```

A server the executor starts gets only basic variables (PATH, HOME…) plus the `env` you list, never the executor's own environment, so a third-party server never sees your model key.

## 2. Register the tools you want

```sql
CREATE TOOL notify_team KIND mcp
  PARAMS (channel text, message text)
  DESCRIPTION 'Post a message to a team channel'
  TARGET MCP notify.post_message
  WITH (side_effect = write, idempotency = key, idempotency_arg = idempotency_key);
```

`TARGET MCP notify.post_message` is server `notify`, tool `post_message`. The parameters should match the MCP tool's input. `idempotency_arg` passes Agentgres's idempotency key as that argument, so a retried call acts once.

## Limit what servers can be reached

In an enforced tenant, `AGENTSQL_MCP_ALLOW="notify,crm/lookup"` on the executor limits which servers (or server/tool pairs) tools may call.


## Why it works this way

MCP is a common way for services to offer tools to AI agents. If a system already has an MCP server, using it saves you writing a wrapper.

- **Servers started by the executor get only the settings you list,** not the executor's whole environment, so a third-party server never sees your model key or cloud credentials.
- **You register only the tools you want,** with your own descriptions and rules, rather than handing the agent everything the server offers.

See also: [the CREATE TOOL statement](../native-sql.md#tools).
