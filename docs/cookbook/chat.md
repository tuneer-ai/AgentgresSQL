# Chat with an agent, in Studio, the terminal, SQL or your app

**You want** a conversation: send a message, see the reply as it's written and the tools as they're called, answer the agent's questions, and keep going.

## Studio

Pick the agent on the home page and ask. Each answer shows its steps; approvals and questions appear in the chat.

## Terminal

```bash
agentsql chat support --db "$DB"                  # runs an executor in this process
agentsql chat support --db "$DB" --no-executor    # executors elsewhere do the work
```

`/approve`, `/deny <reason>`, `/history`, `/new` work in the chat.

## SQL

```sql
SELECT agentsql.start_thread('support', 'Refund for Ada');           -- → thread_id
SELECT agentsql.send_message('<thread_id>', 'My parcel arrived broken');
SELECT seq, role, content FROM agentsql.thread_messages('<thread_id>');
```

A message is the answer to the agent's open question, is queued for the run in progress, or starts a new run with the conversation as history. Live events are `NOTIFY`d on `agentsql_thread_<thread id without dashes>`.

## Your app (HTTP)

```bash
agentsql serve --db "$DB" --port 8080 --token "$TOKEN"
```

| Request | Does |
|---|---|
| `POST /v1/threads` `{agent}` | Start a conversation → `{thread_id}` |
| `POST /v1/threads/:id/messages` `{text}` | Send a message |
| `GET /v1/threads/:id/events` | Server-Sent Events: messages, steps, run status, and the reply as it's written |
| `POST /v1/runs/:id/answer` `{text}` | Answer a question the agent asked |
| `POST /v1/approvals/:id` `{decision, reason}` | Approve or deny |

```js
const es = new EventSource(`/v1/threads/${id}/events?token=${token}`);
es.addEventListener('delta', (e) => append(JSON.parse(e.data).text));    // the reply, as it's written
es.addEventListener('message', (e) => show(JSON.parse(e.data)));
```

## Make it chat well

- Give the agent's `OUTPUT` a `reply` field: that's what the conversation shows and streams.
- Agents in a chat can ask you questions (`ask_user`), and wait for the answer without holding an executor.
- Long conversations are summarized as they grow (`thread_window`, default 30 messages kept word for word).


## Why it works this way

- **The conversation is stored in the database,** so the same rules, approvals, budgets and records apply to chat as to anything else, and a conversation can pick up later from any device.
- **Messages sent while the agent works are queued for it,** so you can add "oh, and also…" without starting over.
- **Live updates are pushed as they happen,** so you see the answer being written and each tool being called, rather than waiting in silence.

See also: [Conversations](../conversations.md).
