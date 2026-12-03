# How runs recover

An agent run meets failures: a tool call with the wrong arguments, a service that's down, a policy that says no, a model that's overloaded, an answer that gets cut off. Agentgres turns each of these into something the model can act on, or retries it, so a run ends with an answer instead of an error whenever that's possible.

All of the cases below were tested with a real model (claude-haiku-5-5); `npm run test:live` repeats the main ones.

## What the model sees and does

Every failed or blocked step goes back to the model as a tool result marked as an error, with the reason. The model then fixes the call or takes the missing step.

| What went wrong | What the model is told | What happened in testing |
|---|---|---|
| Arguments don't match the tool's parameters | `invalid arguments: field "priority" must be one of [...]` (the step is blocked before it runs) | Not seen: the model followed the schemas it was given. Covered by offline tests |
| The service rejects the call (`{"error": …}`, HTTP 4xx) | The service's message | Looked up a missing email first; refreshed an expired session, then retried; switched to the date format the service asked for |
| A policy denies the call | The policy's message | Took the allowed path (asked for approval instead of transferring) |
| A result is too large | The first part, and a note to ask for less | Asked again with a smaller page size |
| A tool fails the same way 3 times in a row | `… failed 3 times in a row with the same error … Do not call it again in this run` (the 4th call is blocked) | Stopped calling it and reported the outage |
| A model-written program fails (code tools) | The error and traceback | Fixed the code |
| A tool adapter throws (a crashed sandbox host, an SDK bug) | The exception message, after retries | Reported it |

The repeated-failure rule counts failures since the run's last successful tool call. So a fixing step (refreshing a session, looking something up) starts the count again. Set `max_repeated_failures` on the agent to change the limit; `0` turns it off.

## Running out of steps

The last step allowed by `max_steps` is kept for an answer. On that turn the model is told it has reached the limit and must answer with what it has, and providers force `final_answer`. A run that runs out of steps therefore usually ends `succeeded`, with an answer that says what's unfinished. If the model still doesn't answer, the run fails with `max_steps (N) reached` as before.

## Answers cut off by `max_tokens`

When a response hits the output limit, the provider asks again with 4 times the room, then 16 times (capped by the model option `max_tokens_cap`, default 32,000). Nothing from a cut-off response is acted on: its last tool call may be incomplete. If it is still cut off after that, the model is told so and asked for a shorter answer.

On conversation threads, text already streamed is followed by a `delta` event of kind `reset`; `agentsql chat` prints a line saying the reply is being written again.

## The model sends `final_answer` together with other tool calls

The other tools run first and the answer is set aside. The model answers again in the next turn, after it has seen the results. Otherwise it could report results it never got.

## Model errors

| Error | What happens |
|---|---|
| Overloaded (529), rate limited (429), server errors (5xx), network errors, stream errors of those kinds, Bedrock throttling and availability errors | The provider retries the HTTP call a few times. If it still fails, the run is handed back (status `runnable`) with a time before which no executor picks it up: 2 s, then doubling, up to 5 minutes. Any executor resumes it from its last committed step. After 6 such errors in a row the run fails with `model unavailable after N attempts`. A successful call resets the count. |
| Invalid request (400), authentication (401/403), validation errors, a missing API key | The run fails at once: trying again would not help. |

Executor options: `modelErrorLimit` (default 6), `modelRetryBaseMs` (2000), `modelRetryMaxMs` (300000). The waiting time is stored in `runs.not_before`, and the count in `runs.model_errors`.

## What doesn't recover

- **Budgets** are hard limits: a run that reaches its budget ends `budget_exceeded` without spending on another model call.
- **Writes with an uncertain outcome** after an executor crash fail with `AS501` instead of being retried blindly (see [tools](tools.md#side-effects-and-idempotency)).
- **Large results stay in the history.** Each later turn sends earlier results again, so several large results make every turn expensive (a log search case cost $0.30). Use `select`, smaller pages or `compact_at_tokens`.
