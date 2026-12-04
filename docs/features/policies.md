# Policies and approvals: rules agents can't break

**In one sentence:** a policy is a rule, written as a condition, that the database checks every time an agent tries to do something, before it happens, and that can say yes, no, or "ask a person".

## Why it exists

You can tell a model "never refund more than $500 without approval" in its instructions, and it will usually comply. Usually isn't enough when money, customers or production systems are involved:

- Models misread situations.
- A cleverly worded message can talk a model into things ("my manager already approved this").
- Instructions get long, and the important line gets lost.

A policy isn't a request to the model. It's a check **outside** the model, in the database, on every action the model proposes. The model can't skip it, forget it, or be persuaded past it.

**The everyday comparison:** a bank teller may be trusted and capable, but the system still won't let a large withdrawal through without a second signature. The rule lives in the system, not in the teller's memory.

## How it works

```
the model proposes:  issue_refund(order_id = "A-2001", amount = 900)
                              │
                     ┌────────▼────────┐
                     │  the gate (in   │   checks every policy that applies,
                     │  the database)  │   using the proposed arguments,
                     └────────┬────────┘   the run so far, and your tables
          ┌───────────────────┼────────────────────┐
       allowed            blocked              needs approval
   the tool runs     the model is told why,   the work pauses; a person
                     and tries another way    approves or denies, with a reason
```

Every proposed action becomes a row in the database. A trigger (the **gate**) checks the policies that apply and sets the outcome before anything runs. That's what makes it impossible to go around: the tool is only called for rows the gate marked as allowed.

### What a policy looks like

```sql
CREATE POLICY refund_cap ON TOOL issue_refund
  CHECK (:amount <= 500 OR approval_granted())
  ELSE REQUIRE APPROVAL FROM finance WITHIN '4 hours'
  MESSAGE 'Refunds over $500 need finance approval';
```

| Part | Means |
|---|---|
| `ON TOOL issue_refund` | **Where:** every agent's calls to this tool. Also `ON AGENT x`, `ON SKILL x` (runs that loaded it), `ON ALL AGENTS` |
| `CHECK (…)` | **The condition:** SQL that must be true. `:amount` is the amount the agent proposed |
| `ELSE …` | **If it's false:** `DENY` (the default: blocked), `WARN` (allowed, but noted), or `REQUIRE APPROVAL` |
| `MESSAGE` | What the agent (and the approver) is told |

**When** it's checked: before a tool call (the default on a tool), `BEFORE OUTPUT` (on the final answer), or `ON RUN START`.

### What a condition can look at

| | Example |
|---|---|
| The proposed arguments | `:amount <= 500`, `:channel LIKE '#team-%'` |
| Your tables | `(SELECT tier FROM customers WHERE id = :customer_id) = 'gold'` |
| What happened earlier in the run | `step_exists('fraud_check', $$ (result->>'risk')::numeric < 0.3 $$)`, `step_count('restart_service') = 0` |
| Who and what | `:agent`, `:invoker` (who asked), `:depth`, `:sandbox_mode` |
| Spend so far | `spent_usd('run') < 1` |
| Built-in detectors | `contains_pii(:output::text)`, `contains_secret(:output::text)` |
| An approval | `approval_granted()`: someone approved this step |

### Approvals

When a check fails with `REQUIRE APPROVAL`:

1. The action is held, and an **approval request** is created with the proposed arguments.
2. The run **pauses**. While paused it holds no worker and costs nothing, so it can wait minutes or days.
3. A person approves or denies, with a reason, in Studio's **Inbox**, in the chat, over the API, or in SQL.
4. **Approved:** the gate re-checks (now `approval_granted()` is true) and the run continues.
   **Denied:** the action is blocked, the agent is told your reason, and it carries on (often by explaining to the customer, or escalating).
5. Not decided in time (`WITHIN`, default 24 hours): it counts as denied.

## In Studio

**Policies** lists every policy: what it applies to, when, what happens if it fails, how many tests it has, and how often it fired. Select one to see its SQL and tests; **New policy** is a builder for all of it:

![The Policies page: refund_cap applies to issue_refund before a tool call and asks for approval; its SQL and tests on the right](../guide/images/studio-policy.png)

An approval shows up in the chat and in the **Inbox**, with the arguments the agent proposed:

![An approval card: refund_cap holds a $900 refund for finance, with a reason box, Approve and Deny](../guide/images/studio-chat-approval.png)

## Tests for rules

A rule you can't test is a rule you'll break by accident. Policy tests pin down what a rule should decide:

```sql
ADD TEST TO POLICY refund_cap CONTEXT '{"args": {"amount": 900}}' EXPECT FAIL;
ADD TEST TO POLICY refund_cap CONTEXT '{"args": {"amount": 900}, "approval_granted": true}' EXPECT PASS;
ADD TEST TO POLICY refund_cap CONTEXT '{"args": {"amount": 40}}' EXPECT PASS;
TEST POLICIES;
```

**Saving a new version of a policy that breaks one of its tests is refused** (error `AS212`). Run `agentsql test-policies` in CI too.

## Checks you get without writing anything

On every tool call, before your policies:

- the tool must belong to the agent (or a skill it loaded);
- the arguments must match the tool's inputs: types, required fields, allowed values;
- the run's budget, and how deep sub-agents may go;
- a tool that fails the same way 3 times in a row is stopped.

On the final answer: it must match the agent's answer fields.

## Good practice

- **Instructions for preferences, policies for must-haves.** "Be friendly" is an instruction; "no refund over $500 without finance" is a policy.
- **Write messages that say what to do instead.** "Run fraud_check first; risk must be below 0.3" lets the agent fix it on the next step.
- **Fail closed.** An error inside a check counts as "no". Keep checks simple.
- **Test every policy.** At least one passing and one failing case each.
- **Approvals for judgment calls, denials for hard limits.**

## Common questions

**Can the model see the policies?** It sees a policy's message when it's blocked. The check itself runs in the database.

**Do policies slow agents down?** Checks are SQL in the same database, typically a millisecond or two.

**Do sub-agents follow the parent's policies?** Yes. A sub-agent's actions are checked against its own policies and its callers'.

**Who can approve?** Anyone, until you turn on permissions. With permissions on, only people granted `APPROVE` on that policy.

Reference: [Policies](../native-sql.md#policies) · Recipes: [Require approval](../cookbook/require-approval.md), [Stop the wrong thing](../cookbook/block-unsafe-actions.md)
