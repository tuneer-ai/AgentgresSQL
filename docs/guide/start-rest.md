# Get started with the REST API

Use this when a website, mobile app, chatbot widget or another service needs to talk to your agents. Everything here is plain HTTP with JSON, so it works from any language; the examples use `curl`.

Agentgres has two HTTP APIs:

| API | For | Served by |
|---|---|---|
| **Conversation API** (`/v1/…`) | Your app's users: start a conversation, send messages, get the reply as it's written, answer questions, approve | `agentsql serve`, and Studio |
| **Studio's API** (`/api/…`) | Your scripts and admin tools: create tools, agents and rules, run agents, read runs | Studio |

**Why two?** The conversation API is the small, stable surface you give to an app: it can talk to agents, but it can't redefine them. Studio's API can do everything Studio can, so keep its token for your own tooling.

## 1. Start the servers

```bash
agentsql studio --db "$DB" --executor --token "$STUDIO_TOKEN"     # Studio's API (and the conversation API) on :7700
agentsql serve  --db "$DB" --port 8080 --token "$APP_TOKEN"       # the conversation API alone, for your app
```

Every request carries the token: `Authorization: Bearer <token>`.

```bash
export STUDIO=http://127.0.0.1:7700  APP=http://127.0.0.1:8080
H_STUDIO="Authorization: Bearer $STUDIO_TOKEN"; H_APP="Authorization: Bearer $APP_TOKEN"
```

## 2. Set up the agent (Studio's API)

Create sample data, one statement per call:

```bash
sql() { curl -s "$STUDIO/api/sql" -H "$H_STUDIO" -H 'content-type: application/json' -d "$(jq -n --arg q "$1" '{sql: $q}')"; }
sql "CREATE TABLE orders (id text PRIMARY KEY, customer text, amount numeric, status text DEFAULT 'delivered')"
sql "CREATE TABLE refunds (id serial PRIMARY KEY, order_id text, amount numeric, reason text)"
sql "INSERT INTO orders VALUES ('A-1042', 'Ada', 42), ('A-2001', 'Ada', 900)"
```

Two tools: one that reads, one that changes something.

```bash
curl -s "$STUDIO/api/a/create_tool" -H "$H_STUDIO" -H 'content-type: application/json' -d '{
  "name": "get_order", "kind": "sql", "description": "Look up an order: customer, amount, status",
  "params": [{"name": "order_id", "type": "string"}],
  "body": "SELECT id, customer, amount, status FROM orders WHERE id = :order_id"}'

curl -s "$STUDIO/api/a/create_tool" -H "$H_STUDIO" -H 'content-type: application/json' -d '{
  "name": "issue_refund", "kind": "sql", "description": "Refund an order", "side_effect": "write",
  "params": [{"name": "order_id", "type": "string"}, {"name": "amount", "type": "number"}, {"name": "reason", "type": "string"}],
  "body": "INSERT INTO refunds (order_id, amount, reason) VALUES (:order_id, :amount, :reason) RETURNING id"}'
```

**Why tools?** The agent can only do these two things, and only fills in the values; it never writes queries. **Why `side_effect: write`?** Changes are handled with extra care: not really done in tests, never repeated after a crash.

The agent:

```bash
curl -s "$STUDIO/api/a/create_agent" -H "$H_STUDIO" -H 'content-type: application/json' -d '{
  "name": "support", "model": "claude", "tools": ["get_order", "issue_refund"],
  "instructions": "You help customers with their orders. Look the order up first. Refund damaged or missing orders in full.",
  "output_schema": {"type": "object", "required": ["decision", "reply"], "properties": {
     "decision": {"type": "string", "enum": ["refunded", "declined", "need_info"]}, "reply": {"type": "string"}}},
  "max_steps": 10, "budget_usd": 0.25}'
```

(`claude` is the model you added in Studio's Settings.) **Why `output_schema`?** The final answer is checked against it, so your app can rely on `decision` being one of three values; `reply` is what conversations show.

The rule:

```bash
curl -s "$STUDIO/api/a/create_policy" -H "$H_STUDIO" -H 'content-type: application/json' -d '{
  "name": "refund_cap", "target": {"kind": "tool", "name": "issue_refund"}, "phase": "before_tool", "phase_tool": "issue_refund",
  "check": ":amount <= 500 OR approval_granted()", "on_fail": "require_approval",
  "approver_role": "finance", "message": "Refunds over $500 need finance approval"}'
```

**Why a rule and not an instruction?** The database checks it every time the agent tries to refund, before anything happens, so it always holds.

## 3. Talk to it (the conversation API)

Start a conversation, and send a message:

```bash
THREAD=$(curl -s "$APP/v1/threads" -H "$H_APP" -H 'content-type: application/json' -d '{"agent": "support"}' | jq -r .thread_id)

curl -s "$APP/v1/threads/$THREAD/messages" -H "$H_APP" -H 'content-type: application/json' \
  -d '{"text": "Order A-1042 arrived broken, can I get a refund?"}'
# {"message_id": "…", "delivered": "new_run", "run_id": "…"}
```

Watch the reply arrive, as Server-Sent Events:

```bash
curl -N "$APP/v1/threads/$THREAD/events" -H "$H_APP"
# event: step     {"tool": "get_order", "status": "committed", …}
# event: delta    {"kind": "reply", "text": "I've refunded"}
# event: message  {"role": "agent", "content": "I've refunded $42 for order A-1042…"}
```

Or read the conversation when it's done:

```bash
curl -s "$APP/v1/threads/$THREAD/messages" -H "$H_APP"
```

In a browser:

```js
const es = new EventSource(`${APP}/v1/threads/${thread}/events?token=${appToken}`);
es.addEventListener('delta', (e) => appendToReply(JSON.parse(e.data).text));   // the reply as it's written
es.addEventListener('message', (e) => showMessage(JSON.parse(e.data)));
```

**Why streaming events?** People shouldn't stare at a spinner: they see each step and the reply as it's written. A reconnecting `EventSource` picks up where it left off.

## 4. Approve a big refund

```bash
curl -s "$APP/v1/threads/$THREAD/messages" -H "$H_APP" -H 'content-type: application/json' -d '{"text": "Order A-2001 never arrived."}'
```

The agent tries to refund $900 and the rule holds it; the conversation gets a message saying an approval is needed. List what's waiting, then decide:

```bash
curl -s "$STUDIO/api/q/approvals" -H "$H_STUDIO"            # approval_id, policy, the proposed arguments
curl -s "$APP/v1/approvals/<approval_id>" -H "$H_APP" -H 'content-type: application/json' \
  -d '{"decision": "approve", "reason": "Carrier confirmed the loss"}'
```

**Why it can wait:** while waiting, nothing runs and nothing costs money, so the approval can come minutes or hours later.

If the agent asks your user a question, the answer is just the next message, or `POST /v1/runs/<run_id>/answer {"text": …}`.

## 5. See what happened

```bash
curl -s "$STUDIO/api/q/runs?agent=support" -H "$H_STUDIO"     # recent runs: status, cost
curl -s "$STUDIO/api/q/run?id=<run_id>" -H "$H_STUDIO"         # every step, approvals, sub-runs
```

## Run an agent without a conversation

For background jobs (classify a ticket, summarize a document), start a run directly:

```bash
curl -s "$STUDIO/api/a/run_agent" -H "$H_STUDIO" -H 'content-type: application/json' \
  -d '{"agent": "support", "input": "Order A-1042 arrived broken"}'
# {"run_id": "…"}  — then GET /api/q/run?id=… until status is succeeded
```

## Good to know

- **Errors** come back as `{"error": "…", "code": "AS105"}`: 400 for a bad request or a rule, 401 without the token, 404 for something missing.
- **Browser apps:** `agentsql serve --cors https://your.site`.
- **One token per server, for now:** the conversation API serves one workspace (tenant). Per-user sign-in is on the roadmap; until then, put it behind your app's own login and pass the user's identity in your backend.
- The full lists: [the conversation API](../conversations.md#http-gateway) and [Studio's API](../studio.md#http-api).
