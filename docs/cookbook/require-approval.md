# Require a person's approval

**You want** certain actions to wait for a person: refunds over a limit, restarting production, sending an email to a customer.

```sql
CREATE POLICY refund_cap ON TOOL issue_refund
  CHECK (:amount <= 500 OR approval_granted())
  ELSE REQUIRE APPROVAL FROM finance WITHIN '4 hours'
  MESSAGE 'Refunds over $500 need finance approval';

CREATE POLICY prod_restart ON TOOL restart_service
  CHECK ((SELECT tier FROM services WHERE name = :service) > 1 OR approval_granted())
  ELSE REQUIRE APPROVAL FROM sre
  MESSAGE 'Restarting a tier-1 service needs SRE approval';
```

The check is SQL, so it can use the tool's arguments (`:amount`, `:service`) and your tables. `approval_granted()` is true once someone approves this step.

## Deciding

```sql
SHOW APPROVALS;
APPROVE APPROVAL '<approval_id>' BECAUSE 'Photos verified' BY 'dana';
DENY APPROVAL '<approval_id>' BECAUSE 'Wait for the identity team';
```

Or in Studio: the **Inbox**, or the approval card in the chat:

![An approval card: refund_cap holds a $900 refund for finance](../guide/images/studio-chat-approval.png)
 Over HTTP: `POST /v1/approvals/:id`.

- While waiting, the run holds no executor and costs nothing. It can wait for days.
- Approving re-checks the step and any executor resumes the run.
- Denying blocks the step. The agent sees your reason and carries on (often it explains, or picks another path).
- An approval not decided in time (`WITHIN`, default 24 hours) counts as denied.

## Who may approve

With grants enforced, deciding needs `APPROVE` on the policy:

```sql
GRANT APPROVE ON POLICY refund_cap TO "dana@acme.com";
```

## Approve the plan, not each step

For agents that should get sign-off once, up front: `WITH (plan_approval)`. The plan waits for a person; approve it with `APPROVE PLAN FOR RUN '<run_id>'`, or deny it with a reason and the agent rewrites it.


## Why it works this way

- **The rule is checked by the database, not the model,** so a large refund can't happen without approval even if the model is confused or manipulated.
- **Waiting costs nothing.** The paused work holds no worker and no money, so it can wait for as long as it takes someone to respond, without slowing anything else down.
- **A denial isn't a dead end.** The agent sees your reason and carries on: it can explain to the customer, or take a different, allowed route.
- **Every decision is recorded,** with who decided and why, so approvals are auditable later.

See also: [Policies](../native-sql.md#policies).
