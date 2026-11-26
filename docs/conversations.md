# Conversations

Talk to an agent in a thread: send a message, watch the reply being written and the tool calls as they happen, answer the agent's questions, and keep going. The conversation lives in the database (`agentsql.threads`, `agentsql.messages`), so every governance feature still applies: each tool call passes the policy gate, approvals pause the run, budgets cap the cost, and every message and step is queryable.

## Try it

```bash
npx tsx src/cli.ts chat --demo
```

This starts `support_agent` (from `examples/support.ts`) on an in-memory database with a scripted model; no keys are needed. Try "my order arrived broken", then `A-1042`. For an order over $500 (`A-2001`), the refund waits for approval; type `/approve` or `/deny <reason>`.

```
you> my order arrived broken
support_agent> Sorry to hear that! What is your order number? It looks like A-1042.
you> A-1042
  ✓ get_order(order_id=A-1042)
    ✓ fraud_signals(order_id=A-1042)
  ✓ fraud_check(order_id=A-1042)
  ✓ issue_refund(amount=42, order_id=A-1042)
support_agent> Done — I refunded $42.00 for order A-1042. It should reach your card in 3–5 days.
```

On your own database:

```bash
agentsql chat support_agent --db postgres://…            # runs an executor in this process
agentsql chat support_agent --db postgres://… --no-executor   # executors elsewhere do the work
agentsql chat --thread <id> --db postgres://…             # pick up an existing thread
```

## From SQL

```sql
SELECT agentsql.start_thread('support_agent', 'Refund for Ada');            -- → thread_id
SELECT agentsql.send_message('<thread_id>', 'My parcel arrived broken');
-- {"delivered": "new_run", "run_id": "…", "message_id": "…"}

SELECT seq, role, content FROM agentsql.thread_messages('<thread_id>');
--  1 | user  | My parcel arrived broken
--  2 | agent | Sorry to hear that! What is your order number?

SELECT agentsql.send_message('<thread_id>', 'A-1042');
-- {"delivered": "answer", "run_id": "<same run>"}
```

`send_message` delivers a message in one of four ways:

| `delivered` | When | What happens |
|---|---|---|
| `answer` | A run on the thread is waiting on an `ask_user` question | The message is the answer; the question step completes and the run resumes |
| `queued` | A run on the thread is working | The agent sees it at the start of its next turn, as a `message` step ("New message from the user: …") |
| `next_run` | A run on the thread is working, and the agent has `plan_approval` | The message waits; it starts the next run (with its own plan sign-off) when this one ends |
| `new_run` | Nothing is running | A new run starts with the message as input and the thread so far as history |

**Long conversations.** A run sees up to `thread_window` earlier messages word for word (an agent option, default 30), each cut to 2,000 characters. When more than that have built up since the conversation's last summary, the executor asks the model to fold all but the newest half into a rolling summary, which extends the previous one. The run then sees the summary followed by the messages after it. The summary is stored in the thread as a `system` message with `meta.kind = 'summary'` and `meta.upto_seq`, and charged to the run's budget like other summaries. `agentsql.thread_summary(run_id)` returns the summary a run sees.

When a top-level run finishes, its answer is posted to the thread as an `agent` message: the output's `reply`, `answer`, `message` or `reason` field, or the JSON. If it stops for another reason (failed, budget, timed out, cancelled) a `system` message says so. An approval request is announced as a `system` message with the `approval_id` in `meta`.

### Asking the user

Runs on a thread get a built-in `ask_user(question, options?)` tool. The question is posted to the thread, the run parks (status `waiting`, holding no lease, like an approval) and resumes when the answer arrives. A subagent can ask too; the question shows up in the parent's thread.

Runs without a thread can use it when the agent has the option `ask_user: true`; answer them with `agentsql.answer_question(run_id, text)`. Otherwise the gate blocks the call with a message the agent sees. `ask_user` passes through the gate like any tool, so policies can limit it (for example, at most two questions per run).

## Live events

Everything is published with Postgres `NOTIFY` when it commits. `LISTEN agentsql_events` for all of them, or `LISTEN agentsql_thread_<thread id without dashes>` for one thread (`agentsql.thread_channel(id)` gives the name). Each payload is JSON:

| `type` | Fields | When |
|---|---|---|
| `message` | thread_id, message_id, seq, role, content, run_id, meta | A message is added |
| `step` | run_id, thread_id, step_id, seq, depth, kind, tool, status, args, message, error | A step of a conversation run is proposed, decided or finishes |
| `run` | run_id, thread_id, status, reason, agent, depth | A conversation run changes status |
| `delta` | run_id, thread_id, depth, kind (`reply`, `text` or `reset`), text | The model is writing (see below) |

```sql
LISTEN agentsql_thread_3f1c9a…;   -- in psql, notifications print after each command
```

In TypeScript: `const stop = await client.subscribe(threadId, (e) => …)`. This works on PGlite and Postgres.

### The reply as it is written

Executors stream model output for conversation runs. Agents answer through the `final_answer` tool, so the text arrives as partial JSON; the executor pulls the growing `reply` (or `answer` / `message`) field out of it and sends it as `delta` events with `kind: 'reply'`. Other prose the model writes is `kind: 'text'`. A `kind: 'reset'` delta means the reply was cut off by the output limit and is being written again: discard what was shown for it. Deltas are batched (about every 60 ms) and sent with `NOTIFY` on the thread's channel only; they are **not stored**, and the final message is the record. Anthropic uses the Messages API with `stream: true`; Bedrock uses `ConverseStream`. Set `streaming: false` on the executor to turn it off.

On Anthropic, streamed requests send `anthropic-beta: fine-grained-tool-streaming-2025-05-14`. Without it the API holds back a tool's input until the whole value is written, so the reply (which travels inside `final_answer`) would arrive in one piece at the end. Measured with claude-haiku-5-5: without the header a reply came as 1 delta; with it, as 7–9 chunks over about 170 ms. Override with the model option `stream_betas` (a list, `[]` to send none) or `new AnthropicModel({ streamBetas })`. With this beta the API does not validate the tool JSON as it streams; a turn cut off by `max_tokens` is retried with more room (a `reset` delta comes first), as described in [recovery](recovery.md).

## HTTP gateway

```bash
agentsql serve --db postgres://… --port 8080 --token "$TOKEN" --executor
```

| Method and path | Body | Returns |
|---|---|---|
| `POST /v1/threads` | `{agent, title?, options?}` | `{thread_id}` |
| `POST /v1/threads/:id/messages` | `{text}` | `{message_id, delivered, run_id}` |
| `GET /v1/threads/:id/messages?after=N` | | `{messages}` |
| `GET /v1/threads/:id/events?after=N` | | Server-Sent Events: messages after N, then live `message`, `step`, `run` and `delta` events |
| `POST /v1/runs/:id/answer` | `{text}` | `{answered}` |
| `POST /v1/approvals/:id` | `{decision: "approve" or "deny", reason?}` | `{ok}` |
| `GET /health` | | `{ok}` |

Authentication is one bearer token (`--token`, or `AGENTSQL_GATEWAY_TOKEN`; sent as `Authorization: Bearer …`, or `?token=` for browser `EventSource`). Without a token, the gateway accepts every request. Message events carry `id: <seq>`, so a reconnecting `EventSource` resumes where it left off (`Last-Event-ID`). `--cors <origin>` allows a browser app. `--host` sets the address to bind to (default `127.0.0.1`). `--executor` runs an executor in the same process; without it, any executor on the database answers.

```js
const es = new EventSource(`/v1/threads/${id}/events?token=${token}`);
es.addEventListener('delta', (e) => append(JSON.parse(e.data).text));
es.addEventListener('message', (e) => show(JSON.parse(e.data)));
```

## Limits in this version

- One gateway serves one tenant (its database session). Per-user authentication is a Phase 4 item.
- Executors still poll for work (200 ms by default); `NOTIFY` is used for events, not yet for waking executors.
- An agent can't wait for a time or an external event yet, and threads can't be scheduled.
- The gateway has no chat page of its own; [Studio](studio.md) has one, and serves the gateway under `/v1/*`.
- Questions wait until the run's `timeout` (default 1 hour); then the run times out and the thread says so.
