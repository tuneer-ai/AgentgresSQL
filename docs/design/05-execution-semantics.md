# 05 — Execution Semantics

## 1. Unit of work
- The **claim unit is a run**: at most one executor holds a run's lease at a time. This keeps step ordering simple and deterministic.
- **Parallelism** comes from (a) many runs in parallel, (b) child runs (subagents) and (c) parallel tool calls inside one model turn (`group_seq`), which the lease holder executes concurrently.
- Every state transition is a short database transaction. Model and tool calls happen **between** transactions.

## 2. Run state machine

```
            create
              │
           pending ──on_run_start policy deny──► failed
              │ (policies pass)
              ▼
  ┌──────► runnable ◄───────────── wait resolved ──────────┐
  │           │ claim (lease)                               │
  │           ▼                                             │
  │        running ──needs approval/timer/event/children──► waiting
  │           │  │  │
  │ lease     │  │  └─ budget exhausted ──► budget_exceeded
  │ expired   │  └──── deadline passed ───► timed_out
  └───────────┤
              ├─ output accepted ─► succeeded
              ├─ unrecoverable ───► failed
              └─ cancel ──────────► cancelled   (from any non-terminal state)
```

| From | To | Trigger |
|---|---|---|
| pending | runnable | `on_run_start` policies pass, budget reservation ok |
| pending | failed | `on_run_start` denies |
| runnable | running | executor claims (lease set) |
| running | runnable | lease expires (reaper) or executor yields (e.g., after N steps for fairness) |
| running | waiting | approval/timer/event/child wait created |
| waiting | runnable | wait resolved |
| running | succeeded | output passes schema + `before_output` policies |
| running | failed | max steps, retries exhausted, unrecoverable error, output rejected repeatedly |
| any non-terminal | cancelled | `cancel_run` (cascades to children if requested) |
| any non-terminal | budget_exceeded | budget check fails with `deny` |
| any non-terminal | timed_out | `deadline_at` passed (reaper) |

Terminal: `succeeded`, `failed`, `cancelled`, `budget_exceeded`, `timed_out`. Terminal runs are immutable.

## 3. Step state machine

```
 proposed ──(policy trigger)──► allowed ──► running ──► executed ──► committed
     │                            │            │            │
     ├──► blocked                 │            └──► failed ─┘ (retry → running, same idempotency key)
     │                            │
     └──► awaiting_approval ──approve──► allowed
                 │
                 └──deny/expire──► blocked

 committed ──(saga rollback)──► compensated
 any non-terminal ──cancel──► cancelled
```

| From | To | Who |
|---|---|---|
| (insert) | proposed | executor |
| proposed | allowed / blocked / awaiting_approval | **policy trigger only** (06) |
| awaiting_approval | allowed / blocked | trigger, after `decide_approval` or expiry |
| allowed | running | executor (records `started_at`, attempt++) |
| running | executed | executor (result written) |
| running | failed | executor (error, timeout) |
| failed | running | executor retry (same `idempotency_key`) |
| executed | committed | executor, after post-checks (output/judge as applicable) |
| committed | compensated | executor during saga rollback |

`note` and `compaction` steps go straight from `proposed` to `committed` (no side effects; policies may still apply to their content).

## 4. Executor loop

```ts
while (running) {
  const runs = await db.claimRuns({ executorId, limit: concurrency, lease: '60s' });
  for (const run of runs) spawn(processRun(run));
}

async function processRun(run) {
  heartbeat(run, every: '20s');                       // extends lease
  const ctx = await buildContext(run);                // agent, pinned versions, history, summary
  if (run.memory_mode !== 'off' && run.step_count === 0)
    ctx.planHints = await memory.matchPlan(run);      // identical_then_closest
  while (true) {
    if (await budgetOrDeadlineHit(run)) return finish(run);
    if (needsCompaction(ctx)) await compact(run, ctx);
    const turn = await modelGateway.call(ctx);        // outside any DB txn
    const steps = await db.proposeSteps(run, turn);   // INSERT ... status='proposed' → trigger decides
    const decided = await db.readDecisions(steps);
    if (decided.some(s => s.status === 'awaiting_approval')) return yieldToWait(run);
    for (const s of decided.filter(s => s.status === 'blocked'))
      ctx.feedback(s, s.policy_result);               // model sees why and re-plans
    const allowed = decided.filter(s => s.status === 'allowed');
    await Promise.all(allowed.map(s => execute(run, s))); // tools / subagents / judges
    if (allowed.some(isSubagentWait)) return yieldToWait(run);
    if (turn.isFinalOutput) {
      const ok = await db.proposeOutput(run, turn.output); // schema + before_output policies
      if (ok) return db.succeed(run);
      ctx.feedback('output rejected', ok.reason);
    }
    if (run.step_count >= agent.max_steps) return db.fail(run, 'max_steps');
  }
}
```

### 4.1 Claim query (Postgres)
```sql
WITH c AS (
  SELECT run_id FROM agentsql.runs
  WHERE status = 'runnable'
  ORDER BY (priority = 'interactive') DESC, created_at
  FOR UPDATE SKIP LOCKED
  LIMIT $limit
)
UPDATE agentsql.runs r
SET status = 'running', lease_owner = $executor, lease_expires_at = now() + $lease,
    attempt = attempt + 1, started_at = coalesce(started_at, now())
FROM c WHERE r.run_id = c.run_id
RETURNING r.*;
```
PGlite (single connection): one executor per database; it subscribes with a live query on `status = 'runnable'` instead of polling.

### 4.2 Lease, heartbeat and reaper
- Lease default 60 s; heartbeat every 20 s extends it.
- **Reaper** (any executor, every 10 s, or `pg_cron`): `running` runs with `lease_expires_at < now()` → `runnable` (attempt counter kept); open timers due → resolve; expired approvals → `expired` (step → `blocked`); runs past `deadline_at` → `timed_out`.
- An executor that loses its lease MUST stop work on that run; all its writes are fenced by `WHERE lease_owner = $me AND lease_expires_at > now()`.

### 4.3 Recovery rules
| Crash point | Recovery |
|---|---|
| After model call, before proposing steps | Model call is repeated (cost incurred twice; acceptable). Optionally cached by prompt hash |
| Step `allowed`, tool not started | New executor starts it |
| Step `running` (tool in flight) | New executor retries with the **same idempotency key**; non-idempotent write tools are marked `failed` with `uncertain_outcome` and the model/approver is asked |
| Step `executed`, not `committed` | New executor runs post-checks and commits |

## 5. Idempotency and retries
- `steps.idempotency_key = hash(run_id, seq, group_seq, canonical(args))` for `side_effect = 'write'` tools; passed to the tool (HTTP header `Idempotency-Key`, MCP meta, SQL session var).
- Tools with `idempotency = 'none'` and `side_effect = 'write'` are allowed but flagged; policies MAY forbid them (`CHECK (tool_idempotent(:tool))`).
- Retry policy per tool (`retry` jsonb): `max_attempts`, `backoff` (`fixed|exponential`), `base_ms`, `max_ms`, `retry_on` (error classes: `timeout`, `rate_limited`, `5xx`, `network`).
- Run creation is idempotent via `runs.idempotency_key` (caller-supplied).

## 6. Context assembly and compaction
Context for each model call, in order:
1. Agent instructions (pinned version) + tool schemas (pinned) + output schema.
2. Plan hints from memory (identical plan as a checklist, or up to k closest plans as examples).
3. Run summary (`runs.summary`) if compaction has happened.
4. The last N committed steps verbatim (window from `context_opts.history_window`, default 12).
5. Policy feedback from blocked steps and rejected outputs.
6. Input.

**Compaction:** when the estimated context exceeds `context_opts.compact_at_tokens` (default 60% of model window), the executor asks the cheap model to summarize older steps, writes a `compaction` step and updates `runs.summary`. The full history stays in `steps`; only the model's view shrinks.

## 7. Subagents
- A tool of kind `agent` creates a **child run**: `parent_run_id`, `parent_step_id`, `root_run_id`, `depth = parent.depth + 1`, same tenant and invoker (or the agent principal if configured).
- **Policy inheritance:** child runs inherit all parent policies with `inherit = true`, plus their own. Children can only **narrow** (add policies), never remove inherited ones.
- **Budget share:** child budget = min(child agent budget, parent remaining × `share` (default 1.0)). Spend rolls up the tree; checks lock the **root** run row to avoid races (06 §5).
- **Limits:** `max_depth` (default 3) and `max_fanout` (default 10 children per step) enforced by the trigger.
- **Fan-out/join:** a single model turn can request several subagent calls (`group_seq`). The parent creates a `child_runs` wait with `mode`:
  - `all`: resume when all children are terminal;
  - `any`: resume on first success (others cancelled unless `keep_others`);
  - `n`: resume after n successes.
- Child outputs (or errors) become the parent step's `result`.
- **Cancellation** of a parent with `CASCADE` cancels the subtree.
- **Shared memory:** children read their own scope plus the parent's scope if `share_memory = true`; they write to their own scope only.

## 8. Waits and long-running runs
| Wait kind | Created by | Resolved by |
|---|---|---|
| `approval` | Policy trigger (`require_approval`) | `decide_approval` or expiry (reaper) |
| `timer` | Tool `agentsql.sleep(interval)` or model action "check again later" | Reaper when `fire_at <= now()` |
| `event` | Tool `agentsql.wait_for_event(topic, match jsonb, timeout)` | Insert into `agentsql.events` matching topic + predicate (trigger) |
| `child_runs` | Subagent fan-out | Children reaching terminal states (trigger on runs) |

While waiting, the run holds **no lease and no compute**. A run may wait for days or weeks, bounded by `deadline_at` (agent `timeout`). Long runs rely on compaction to keep context bounded.

## 9. Sagas and compensation
- Agentgres does not provide ACID across tools. For multi-step writes, agents MAY declare `compensate_tool` per write tool.
- On run failure or cancellation with `compensate = true`, the executor walks committed write steps in reverse order and calls each `compensate_tool` with the original args + result, marking steps `compensated`.
- Compensation steps are themselves steps (policy-checked, audited).

## 10. Output handling
1. Model emits final output.
2. Executor inserts an `output` step (`proposed`).
3. Trigger validates JSON Schema + `output_checks` + `before_output` policies.
4. On pass: run `succeeded`, `runs.output` set. On fail: blocked with reason; model retries up to `max_output_attempts` (default 2), then run `failed`.
5. If memory mode is `read_write`, the run is enqueued in `memory.extraction_queue` when it ends (any terminal status; failures are learned too).

## 11. Replay
`replay_run(run_id, overrides, diff)`:
- Creates a new run with `replay_of = run_id`, same input, pinned versions unless overridden (`model`, `instructions`, `agent_version`, `from_step`).
- `stub_tools = true`: tool calls return the recorded results from the original run when (tool, canonical args) match; otherwise the step fails with `stub_miss`. **No side effects** in stub mode.
- `from_step = n`: copies the first n−1 committed steps, then continues live/stubbed.
- `diff = true`: returns a step-by-step comparison (tool sequence, args, outputs, cost, tokens).

## 12. Fairness, priority and concurrency
- Claim order: `interactive` before `batch`, then FIFO.
- An executor yields a run back to `runnable` after `max_steps_per_claim` (default 20) to prevent long runs from starving others.
- Per-tool `max_concurrency` enforced with an advisory-lock counter or semaphore table.
- Per-tenant concurrency caps (`tenants.settings.max_running_runs`).

## 13. Determinism notes
- Model outputs are not deterministic; replay determinism comes from recorded results (stub mode), not from re-running models.
- Policy decisions are deterministic given the recorded context and pinned policy versions, so audit can recompute any decision.

## Addendum (0.2.1): planning, self-check, compaction and parallel execution

The loop per claim is now: optional plan → for each turn { compact if the estimated prompt exceeds `compact_at_tokens` → model turn → propose steps → execute all allowed steps concurrently } → optional self-check → propose output.

- **Plan** (`plan_first`). One tool-less request produces a numbered plan, stored as a `plan` step and pinned in later prompts. An identical memory match supplies the plan with no model call.
- **Self-check** (`self_check`, `max_checks`). A tool-less review request returns `{verdict, reason}`, stored as a `check` step. `revise` continues the loop with the reason shown to the model; after `max_checks` reviews the answer goes straight to the output gate.
- **Compaction** (`compact_at_tokens`, `history_window`). Turns older than the window are summarized into `runs.summary`; `runs.summary_upto_seq` marks the last summarized seq. Prompts carry the summary instead of those turns. A `compaction` step records each summary. Steps are never deleted.
- `plan`, `check` and `compaction` steps are reasoning records: the gate commits them without policy evaluation, and they count toward `max_steps` (each is one step).
- **Parallel tools.** Allowed steps from one turn execute with `Promise.all`. Idempotency keys and leases are per step, so crash recovery is unchanged.
- **Parallel subagents.** Each subagent step spawns its child with `exec_spawn_children(..., yield => false)`; after all steps of the turn are started, `exec_yield_children` parks the parent. `resolve_child_wait` makes the parent runnable only when no unresolved child wait remains.
- **Code tools** (`kind = 'code'`) execute in QuickJS/WASM in the executor; they are side-effect free and run in every sandbox mode.

## Addendum (0.2.2): to-do lists, plan sign-off and continuous checking

- **To-do list.** Plans are stored as items (`args.items: [{task, status}]`, statuses pending / in_progress / done / dropped). The built-in `update_plan` tool, available to agents with `plan_first`, `todo` or `plan_approval`, writes a new `plan` step; the latest *committed* plan step is the plan in force. The gate rejects `update_plan` for agents that don't keep a plan.
- **Plan sign-off.** A plan step with `args.approval = 'required'` is gated like a tool needing approval: the trigger inserts an approval (policy `plan_approval`, version 0) and sets `awaiting_approval`. On decision, `regate_step` re-runs the trigger: approved → `committed`; denied or expired → `blocked` with the reason. The executor writes a new plan from the reason; after `max_plan_revisions` rejections the run fails. No action step can be proposed while no plan is committed.
- **Progress review.** Before a model turn, if a tool or subagent step since the last review failed or was blocked (`review_on_error`) or `review_every` turns have passed, a tool-less `progress` request returns `{verdict: continue|adjust, reason, plan?}`, recorded as a `check` step with `phase = 'progress'`. A revised plan becomes a new plan step with `source = 'review'`.
- **Output checks.** Before the final self-check, each `checks[]` entry is evaluated: SQL via `exec_output_check` in a read-only subtransaction, code in the QuickJS sandbox. One `check` step (`phase = 'checks'`) records all results. Failure → revise (the model sees the messages); after `max_revisions` failures → run `failed`. Visual blocks in the answer (chart, dashboard, whiteboard, Mermaid) are checked in the same step (`visual_blocks`, src/visual-check.ts), unless `check_visuals` is false; they stop being checked after `max_visual_revisions` failed tries, so a drawing never fails a run.
- **Reviewer model.** `progress` and `review` requests use `reviewer_model` when set; usage is charged to the run.
- Order on a final answer: output checks → model self-check → output gate (schema and `before_output` policies).

## Addendum (0.3.1): conversations and ask_user

- Runs can belong to a **thread** (`runs.thread_id`; subagents inherit it). `agentsql.send_message` delivers a user message as the answer to an open question, to the run in progress, or as a new run whose prompt starts with the thread history.
- A message that arrives during a run becomes a `message` step at the start of the next turn (`exec_take_messages`); it is recorded like a note and rendered to the model as a user message.
- `ask_user` is a built-in tool. Executing it posts the question to the thread and opens a `user_reply` wait; once every step of the turn has settled the run parks (`exec_yield_user`, status `waiting`, no lease). `answer_question` completes the step with `{answer}` and makes the run runnable when no other wait or approval holds it. If children are also pending, the run waits for them first and parks on the question when it resumes.
- When a top-level thread run ends, its answer (or a stop notice) is posted to the thread; user messages that were never taken start a follow-up run.
- Events for conversation runs (message, step, run) are sent with NOTIFY at commit; model deltas are sent by the executor, batched, and not stored. Guide: [docs/conversations.md](../conversations.md).
