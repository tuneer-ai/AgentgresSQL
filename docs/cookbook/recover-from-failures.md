# What happens when things go wrong

**You want** to know how agents cope with failing tools, overloaded models and crashing workers, and what to set.

Most of it needs no setup. In testing with a real model, these recovered on their own:

| Situation | What happens |
|---|---|
| A tool returns an error ("unknown assignee; use find_user") | The model reads it and takes the missing step |
| A policy blocks a call | The model sees the policy's message and takes the allowed path |
| A tool keeps failing the same way | After 3 identical failures it's stopped; the model finishes with what it has |
| The run reaches `max_steps` | The last turn is kept for an answer, so it still says what it found |
| An answer is cut off by `max_tokens` | Retried with 4×, then 16× the room |
| The model API is overloaded or rate-limited | The run is handed back and resumed later (2 s, doubling up to 5 minutes) |
| An executor crashes | Another executor resumes from the last finished step; writes keep the same idempotency key |

## Make writes safe to retry

For every tool that changes something:

```sql
CREATE TOOL charge_card KIND function PARAMS (customer_id text, amount numeric)
  TARGET HTTP POST 'https://billing.internal/charge'
  WITH (side_effect = write, idempotency = key);
```

and de-duplicate on the idempotency key in your endpoint. The key is the same across retries of the same step, so a retried call acts once. A write that isn't idempotent and was cut off by a crash is marked `AS501 uncertain outcome` instead of being repeated: check it by hand.

## Settings worth choosing

`max_steps`, `budget_usd`, `timeout`, `max_repeated_failures`, `review_on_error` (a quick rethink after a failure), and `self_check` or `checks` for answers that must be right.


## Why it works this way

At any scale, something always fails somewhere: a model is overloaded, an API times out, a server restarts.

- **Work is saved after every step,** so a failure loses at most the step in progress, and any worker can carry on.
- **Errors go to the model as information,** so it can adapt (try another tool, ask, explain) instead of crashing.
- **Repeated identical failures are stopped,** so an agent doesn't burn money retrying something that won't work.
- **Writes that might have happened aren't blindly repeated:** with an idempotency key they're safe to retry; without one, a person is asked to check.

See also: [Recovery reference](../recovery.md).
