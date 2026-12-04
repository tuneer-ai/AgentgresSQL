# Make an agent plan and check its work

**You want** an agent that thinks before it acts, keeps track of where it is, and checks itself, for longer or riskier tasks.

```sql
CREATE AGENT migrator MODEL claude TOOLS (…)
  INSTRUCTIONS '…'
  WITH (plan_first, todo, self_check, review_on_error, max_steps = 40);
```

| Option | What it does |
|---|---|
| `plan_first` | Writes a short plan before acting (a remembered plan can replace it) |
| `todo` | Keeps a to-do list it updates as it works; the list is pinned to every prompt |
| `plan_approval` | The plan goes to a person for sign-off before any action (`'new_only'`: only plans not from memory). Approve with `APPROVE PLAN FOR RUN '…'`, or deny with a reason and it rewrites the plan |
| `self_check` | Reviews its final answer against the task and the tool results before proposing it |
| `review_on_error` | After a failed or blocked step, a quick review of whether to change approach |
| `review_every` | A progress review every N turns |
| `reviewer_model` | A different model for reviews (often a cheaper one) |
| `checks` | Conditions every final answer must meet: see [Get answers in a fixed shape](structured-answers.md) |

## Long tasks

- `max_steps` (default 20) and `timeout` (default 1 hour) bound a run. The last turn is kept for an answer, so a run that runs out still says what it found.
- When the prompt gets large, older turns are summarized (`compact_at_tokens`).
- `ask_user` lets it ask you a question mid-task (on by default in chats).


## Why it works this way

A model working step by step can lose the thread on long tasks, or go down a wrong path and keep going. These options borrow habits from how careful people work:

- **Plan first:** think before acting, so the approach is visible (and can be approved).
- **A to-do list:** remember what's done and what's left, even many steps in.
- **Self-check and reviews:** a second look at the answer, or at progress after something fails, catches mistakes while they're cheap to fix.

They cost a few extra model calls, which is why they're options rather than always on.

See also: [the agent options](../sql-reference.md#agent-loop-options-create-agent-options-jsonb).
