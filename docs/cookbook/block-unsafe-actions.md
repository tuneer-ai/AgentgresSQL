# Stop an agent from doing the wrong thing

**You want** rules that always hold, whatever the model decides: steps in the right order, limits, no personal data in answers.

A policy is a SQL condition checked inside Postgres on every proposed action, before anything runs. If it's false, the action is **blocked**, and the agent is told why (your `MESSAGE`), so it can take the allowed path.

```sql
-- in the right order: a fraud check, with low risk, before any refund
CREATE POLICY fraud_first ON TOOL issue_refund
  CHECK (step_exists('fraud_check', $$ (result->>'risk')::numeric < 0.3 $$))
  MESSAGE 'Run fraud_check first; risk must be below 0.3';

-- at most once per run
CREATE POLICY one_restart ON TOOL restart_service
  CHECK (step_count('restart_service') = 0)
  MESSAGE 'Only one restart per run; escalate if it did not help';

-- only allowed values
CREATE POLICY team_channels_only ON TOOL notify_team
  CHECK (:channel LIKE '#team-%')
  MESSAGE 'Post only to team channels (#team-…)';

-- nothing personal or secret in any agent's answer
CREATE POLICY no_pii_out ON ALL AGENTS BEFORE OUTPUT CHECK (NOT contains_pii(:output::text));
CREATE POLICY no_secrets_out ON ALL AGENTS BEFORE OUTPUT CHECK (NOT contains_secret(:output::text));

-- just record it, don't block
CREATE POLICY big_order_warning ON TOOL place_order CHECK (:quantity < 1000) ELSE WARN;
```

## What a check can use

| | |
|---|---|
| The tool's arguments | `:amount`, `:channel` (typed from the tool's parameters) |
| The run | `:agent`, `:tool`, `:invoker`, `:input`, `:output`, `:depth`, `:sandbox_mode` |
| Your tables | `(SELECT tier FROM services WHERE name = :service)` |
| `step_exists(tool, condition)` | An earlier step of that tool in this run matches (over its `args` and `result`) |
| `step_count(tool)` | How many times that tool was called in this run |
| `spent_usd('run')` | Spend so far |
| `contains_pii(text)`, `contains_secret(text)` | Pattern-based detectors |
| `approval_granted()` | Someone approved this step |

**Where:** `ON TOOL` (every agent that can call it), `ON AGENT`, `ON SKILL` (runs that loaded it), `ON ALL AGENTS`. **When:** `BEFORE CALL` (default on a tool), `BEFORE OUTPUT`, `ON RUN START`. Subagents inherit their ancestors' policies.

An error in a check counts as a denial: the gate fails closed.

## Pin the rule down with tests

```sql
ADD TEST TO POLICY team_channels_only CONTEXT '{"args": {"channel": "#general", "message": "hi"}}' EXPECT FAIL;
ADD TEST TO POLICY team_channels_only CONTEXT '{"args": {"channel": "#team-auth", "message": "hi"}}' EXPECT PASS;
TEST POLICIES;
```

A later edit that breaks a test is refused (`AS212`). Run `agentsql test-policies --db …` in CI.

## Built in, no setup

On every tool call: the tool must belong to the agent (or a loaded skill), the arguments must match the parameters (types, required fields, enums), the budget must hold, and a tool that keeps failing the same way is stopped after 3 tries.

## Why it works this way

Instructions say what you'd like; policies say what must hold.

- **Policies are checked inside the database before each action,** so they hold whatever the model decides and whatever anyone types to it.
- **The agent is told why it was blocked,** so instead of failing it usually finds the allowed way ("run the fraud check first").
- **An error in a rule counts as "no"** (the gate fails closed), because a broken safety check shouldn't mean "anything goes".
- **Tests pin each rule down,** so a later edit that would loosen it by mistake is refused.
