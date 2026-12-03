# 06 — Policy and Governance

## 1. Guarantees
1. **No step with side effects runs unless the database marked it `allowed`.**
2. **Only the policy trigger can set `allowed`.** Executors cannot, by privilege.
3. **Policies fail closed.** An error during evaluation blocks the step.
4. **Every decision is recorded** with policy name, version, outcome and message, and can be recomputed from pinned versions.
5. **Agents see only what their invoker can see** for SQL tools (RLS pass-through).
6. **Spend cannot race.** Budget checks lock the root run row.

## 2. Policy model
| Field | Meaning |
|---|---|
| `target` | `agent <name>`, `tool <name>`, `all_agents`, `tenant` |
| `phase` | `on_run_start`, `before_tool <name|*>`, `before_output`, `before_memory_write` |
| `check_sql` | Boolean SQL expression over the bound context (03 §3.1) |
| `on_fail` | `deny` (block), `require_approval` (pause for a human), `warn` (allow, record) |
| `approver_role`, `approval_ttl` | Who may approve; when the request expires |
| `message` | Shown to the model (on block) and to approvers |
| `priority` | Evaluation order (lower first) |
| `inherit` | Whether child runs inherit it |
| `version` | Immutable versions; runs pin the versions in force at run start |

Policies are **compiled** at creation into a function `agentsql_pol.<name>_v<version>(ctx jsonb) RETURNS boolean`. Bind variables (`:amount`, `:args`, …) are rewritten to `ctx` lookups with the declared parameter types. Compilation validates syntax and referenced columns, so bad policies fail at definition time, not at run time.

## 3. Evaluation order and outcome
For a proposed step:
1. Collect applicable policies: pinned versions for the run, matching target and phase, plus inherited ancestors' policies (`inherit = true`), plus tenant-wide policies.
2. Evaluate structural limits first (built in, not user policies): max steps, max depth, max fan-out, tool allowed for agent, tool version pinned.
3. Evaluate budgets (§5).
4. Evaluate user policies by `priority`, then name.
5. First `deny` → `blocked`. Otherwise, if any `require_approval` failed and no matching approval is granted → `awaiting_approval` (one approval per failing policy; all must be approved). `warn` failures are recorded only.
6. Otherwise → `allowed`.

## 4. Built-in policy functions
| Function | Returns | Notes |
|---|---|---|
| `approval_granted()` | boolean | True if an `approved` approval exists for this step and the current policy |
| `spent_usd(scope text)` | numeric | `'run'`, `'root'`, `'agent_day'`, `'principal_month'`, `'tenant_month'` |
| `tokens_used(scope text)` | bigint | Same scopes |
| `step_exists(tool text, predicate text)` | boolean | A committed step in this run (or root tree if `tree => true`) for `tool` whose row satisfies `predicate` (SQL over `steps` columns, e.g. `result`) |
| `step_count(tool text)` | int | Count of committed steps for the tool in this run |
| `contains_pii(text)` | boolean | Pluggable detector (regex baseline; optional model-based via judge) |
| `contains_secret(text)` | boolean | Key/token patterns, high-entropy strings |
| `run_depth()` / `fanout_count()` | int | Tree depth; children spawned by the current step |
| `invoker_has_role(role text)` | boolean | Role membership of invoker |
| `tool_side_effect(tool)` / `tool_idempotent(tool)` | text / boolean | Catalog lookups |
| `judge_passed(judge_name text)` | boolean | A committed `judge` step with that name passed in this run |
| `within_hours(tz text, from int, to int)` | boolean | Time-window rules |
| `input_field(path text)` | jsonb | Read from run input |

All built-ins are `STABLE`, `SECURITY DEFINER` where they read across RLS, and scoped to the current run/tenant.

## 5. Budgets
- Budgets apply at run, agent (per period), principal, tenant and tag scope.
- **Reservation:** when a run starts, the expected per-run cap is checked against period budgets (`on_run_start`).
- **Per step:** before a model call the executor estimates cost (prompt tokens × price + max output); the estimate is checked; actual cost is written after the call and the ledger updated.
- **Race safety:** budget checks and ledger updates run inside the policy transaction after `SELECT … FOR UPDATE` on the **root run** row and the relevant `budget_ledger` rows. Concurrent subagents serialize on these locks; checks are millisecond-scale.
- **Exceed actions:** `deny` (run → `budget_exceeded`, subtree cancelled), `require_approval` (pause; approver may raise the cap for this run), `warn`.

## 6. The enforcement trigger
```sql
CREATE FUNCTION agentsql.enforce_step_policies() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = agentsql, pg_temp AS $$
DECLARE
  ctx jsonb; p record; ok boolean; results jsonb := '[]'; need_approval boolean := false;
BEGIN
  IF NEW.status <> 'proposed' THEN
    RAISE EXCEPTION 'steps must be inserted as proposed' USING ERRCODE = 'AS001';
  END IF;

  -- serialize spend checks across the whole run tree
  PERFORM 1 FROM runs WHERE run_id = (SELECT root_run_id FROM runs WHERE run_id = NEW.run_id) FOR UPDATE;

  ctx := build_policy_context(NEW);                         -- run, agent, invoker, args, output...

  -- 1. structural limits
  IF NOT structural_ok(NEW, ctx) THEN
    NEW.status := 'blocked'; NEW.policy_result := structural_reason(NEW, ctx); RETURN NEW;
  END IF;

  -- 2. budgets
  IF NOT budget_ok(NEW, ctx) THEN
    NEW.status := 'blocked'; NEW.policy_result := budget_reason(NEW, ctx); RETURN NEW;
  END IF;

  -- 3. user policies
  FOR p IN SELECT * FROM applicable_policies(NEW, ctx) ORDER BY priority, name LOOP
    BEGIN
      EXECUTE format('SELECT %s($1)', p.compiled_fn) INTO ok USING ctx;
    EXCEPTION WHEN OTHERS THEN
      ok := false; p.on_fail := 'deny'; p.message := 'policy_error: ' || SQLERRM;   -- fail closed
    END;
    results := results || jsonb_build_object('policy', p.name, 'version', p.version,
                 'outcome', CASE WHEN ok THEN 'pass' ELSE p.on_fail END, 'message', p.message);
    IF NOT ok THEN
      IF p.on_fail = 'deny' THEN
        NEW.status := 'blocked'; NEW.policy_result := results; RETURN NEW;
      ELSIF p.on_fail = 'require_approval' AND NOT approval_granted_for(NEW.step_id, p.name) THEN
        need_approval := true;
        PERFORM request_approval(NEW, p, ctx);              -- inserts approvals + waits rows
      END IF;                                               -- 'warn' just records
    END IF;
  END LOOP;

  NEW.policy_result := results;
  NEW.status := CASE WHEN need_approval THEN 'awaiting_approval' ELSE 'allowed' END;
  RETURN NEW;
END $$;

CREATE TRIGGER step_gate BEFORE INSERT ON agentsql.steps
FOR EACH ROW EXECUTE FUNCTION agentsql.enforce_step_policies();

-- re-evaluation after an approval decision
CREATE TRIGGER step_regate BEFORE UPDATE OF status ON agentsql.steps
FOR EACH ROW WHEN (OLD.status = 'awaiting_approval' AND NEW.status = 'proposed')
EXECUTE FUNCTION agentsql.enforce_step_policies();
```
`decide_approval` sets the approval row, then moves the step back to `proposed` so the gate re-runs with `approval_granted()` now true (all other policies are re-checked too, since conditions such as budgets may have changed while waiting).

The same pattern applies to:
- `on_run_start`: `BEFORE UPDATE` trigger on `runs` for `pending → runnable`.
- `before_output`: `output` steps go through `step_gate` with phase `before_output`.
- `before_memory_write`: `memory.*` write functions call `agentsql.enforce_memory_policies(item)`.

## 7. Privilege model
| Role | Can | Cannot |
|---|---|---|
| `agentsql_admin` | Everything; define tenant-wide policies; retention jobs | Modify committed audit rows except via retention |
| `agentsql_builder` | Create/alter agents, tools, evals, agent-scoped policies within granted scope | Alter tenant-wide policies; approve |
| `agentsql_invoker` | `run_agent` on granted agents; read own runs | Read others' runs; approve |
| `agentsql_approver` | Read pending approvals for their role; `decide_approval` | Run agents (unless also invoker) |
| `agentsql_auditor` | Read all runs/steps/approvals/policy versions | Write anything |
| `agentsql_executor` | Claim runs; insert `proposed` steps; update steps it leases to `running/executed/failed/committed/compensated`; write results, costs; heartbeat | Set `allowed`; insert approvals; alter catalog; disable triggers; read other tenants |
| `agentsql_memory` | Read finished runs in queue; call memory write functions | Alter runs/steps |

Enforcement:
- Executor writes go through `SECURITY DEFINER` functions (`agentsql.exec_*`) that validate the lease and allowed transitions; direct table `UPDATE` on `status` is revoked from `agentsql_executor`.
- A `status_transition` trigger rejects any transition not in 05 §2–3, regardless of role (defence in depth).
- Triggers are owned by a role the executor cannot assume; `ALTER TABLE … DISABLE TRIGGER` requires ownership.

## 8. Identity and data access (RLS pass-through)
- Each run records `invoker` and `invoker_role`.
- SQL tools execute in a transaction with `SET LOCAL ROLE <invoker_role>` (or a mapped restricted role) and `SET LOCAL agentsql.principal = <invoker>`, so table RLS and column masking apply exactly as if the invoker ran the query.
- Agent principals (`kind = 'agent'`) can be used for autonomous/scheduled runs; grants and `WHERE` conditions on grants restrict them (e.g., only `region = 'us'` inputs).
- MCP/HTTP tools receive an on-behalf-of token or a scoped service credential referenced by `secret_ref`; credentials are never written to rows.

## 9. Approvals workflow
1. The trigger creates an `approvals` row with a request payload: tool, args, policy, message, run summary, links to steps.
2. Notification fan-out (NOTIFY → HTTP webhook, email, Slack via integrations; the approval UI reads `v_approvals_pending`).
3. Approver decides: `approve` (optionally with modified limits for this run, e.g., raise a budget), or `deny` with reason.
4. Expiry: `expired` after `approval_ttl` → step `blocked` → model sees "approval expired" and may escalate or end.
5. Separation of duties (optional tenant setting): the invoker cannot approve their own run's steps.
6. Every decision is audited (who, when, why, what they saw).

## 10. Judge steps (model-evaluated policies)
Some checks need a model ("Is this customer email appropriate and accurate?"). These are too slow for a trigger, so:
1. Define a judge as an agent with a boolean output, or as a tool of kind `agent` with output `{pass boolean, reason text}`.
2. The agent (or a policy) requires it: `CHECK (judge_passed('email_tone_judge'))` on `before_tool send_email`.
3. The model is told it must call the judge first; the judge result is a committed `judge` step; the gate then reads it.
4. Judges are themselves governed (budgets, policies) and audited.

## 11. Memory governance
- `before_memory_write` policies run on every memory item (plans, procedures, facts) before it is stored. Defaults: no PII, no secrets, provenance required.
- Memory reads are filtered by tenant and scope RLS; agents only read scopes they're granted (`memory_read`).
- Deleting a run (retention or right-to-be-forgotten) cascades to plans/facts whose only provenance is that run; plans with other provenance have their stats recomputed.

## 12. Audit
- What's recorded: every run, step, policy evaluation (name, version, outcome, message), approval decision, catalog version change, budget change and memory write.
- Audit questions are single queries, for example:
```sql
-- Who approved refunds over $500 last month, and what did the agent see?
SELECT a.decided_by, a.decision_reason, s.args, r.summary
FROM agentsql.approvals a
JOIN agentsql.steps s USING (step_id) JOIN agentsql.runs r USING (run_id)
WHERE a.policy_name = 'refund_cap' AND a.status = 'approved'
  AND a.decided_at >= date_trunc('month', now()) - INTERVAL '1 month';
```
- Exports: outbox → Iceberg for long-term retention and SIEM integration.

## 13. Limits of enforcement (stated plainly)
- Policies govern what Agentgres can see: the tool, its declared arguments and recorded history. A tool whose real effect exceeds its declared arguments (e.g., a "send_email" that also changes CRM records) cannot be fully governed. Mitigation: narrow tools, declared side effects, idempotency, and review of tool definitions as part of change control.
- Model outputs inside `thought` are recorded but not policy-gated (they cause no side effects).
- Compromised executor hosts can call external APIs directly with any credentials they hold. Mitigation: executors fetch scoped credentials per step from a broker that checks the step is `allowed` (optional hardened mode).
