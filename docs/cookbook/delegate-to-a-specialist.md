# Hand work to a specialist agent

**You want** one agent to ask another, for example a support agent that asks a fraud agent, or a researcher that asks a log reader.

Make an **agent tool**. Calling it starts a run of the other agent, and its answer comes back as the tool's result.

```sql
CREATE AGENT fraud_agent MODEL claude TOOLS (fraud_signals)
  INSTRUCTIONS 'Assess the fraud risk of an order from its signals.'
  OUTPUT (risk numeric, reason text);

CREATE TOOL fraud_check KIND agent PARAMS (order_id text)
  DESCRIPTION 'Ask the fraud agent for a risk score between 0 and 1'
  TARGET AGENT fraud_agent;

CREATE AGENT support MODEL claude TOOLS (get_order, fraud_check, issue_refund)
  INSTRUCTIONS 'Check fraud risk before any refund.';
```

## How it works

- The parent waits **without holding an executor**. The child is a run of its own, with its own steps, linked to the parent.
- If one model turn calls several agent tools, the children run **in parallel**.
- Children inherit the sandbox mode and their ancestors' policies, and their cost counts against the parent's budget.
- `max_depth` (default 3) and `max_fanout` (10 per turn) bound the tree. Cancelling a run cancels its children.

## Why split work

- **Smaller context.** The log reader reads 500 lines and returns one sentence; the parent never sees the 500 lines.
- **Different models.** A cheap model for the specialist, a stronger one for the decision.
- **Separate rules.** Policies on the specialist apply to it, wherever it's called from.

Combine with a policy that needs the specialist's answer first:

```sql
CREATE POLICY fraud_first ON TOOL issue_refund
  CHECK (step_exists('fraud_check', $$ (result->>'risk')::numeric < 0.3 $$))
  MESSAGE 'Run fraud_check first; risk must be below 0.3';
```

Agents can also create specialists themselves (`create_agents` option), for work that will recur.

## Why it works this way

- **Focus:** an agent with five tools and one job does better than one with fifty tools and every job.
- **A smaller context:** the specialist reads the 500 log lines and returns one sentence. The main agent never has to carry the 500 lines, which keeps it cheaper and sharper.
- **The waiting agent holds nothing while it waits,** so many conversations can delegate at once without tying up workers.
- **Rules follow the work:** a specialist's own policies apply wherever it's called from, and the caller's policies apply to it too.
