# Teach an agent a procedure (skills)

**You want** an agent to follow a method for a kind of task (how your team does a rollback, how to write a research report) without stuffing every procedure into its instructions.

A **skill** is a folder with a `SKILL.md`: a name, a description, instructions, and optional files. The agent sees only each skill's name and description, and loads the full instructions when a task matches. Skills use the open Agent Skills format, so they move between tools.

```markdown
---
name: rollback-procedure
description: How to roll a service back safely. Use when a recent deploy is the likely cause of errors.
allowed-tools: rollback_deploy
---

# Rollback procedure
1. Confirm the newest deploy is under 2 hours old with recent_deploys.
2. Roll back to the version before it with rollback_deploy.
3. Check the error rate again after 5 minutes, and tell the owning team.
See references/checklist.md for when not to roll back.
```

```bash
agentsql skill import skills/rollback-procedure --db "$DB"
```

```sql
ATTACH SKILL "rollback-procedure" TO AGENT oncall;
```

Or write one directly in SQL:

```sql
CREATE SKILL "weekly-report"
  DESCRIPTION 'How to write the weekly status report'
  FILE 'template.md' AS $$## Shipped
## In progress
## Risks$$
  AS $$1. Collect closed issues from the last 7 days.
2. Fill in template.md. Keep each section to five bullets.$$;
```

## How it works

- The agent calls `load_skill(name)` when a task matches; `read_skill_file` reads its files.
- Tools in `allowed-tools` **only become callable after the skill is loaded**. Calling one earlier is blocked with a message to load the skill first.
- Policies can target a skill (`CREATE POLICY … ON SKILL "rollback-procedure" …`) and apply only to runs that loaded it.
- Skill names have hyphens: quote them in SQL.

## Skills that write themselves

- Memory can draft a skill from a plan that keeps working (Studio → Memory → a plan → **Draft skill**).
- Agents with `write_skills` write skills when a procedure will recur, for every agent to reuse.


## Why it works this way

Putting every procedure into an agent's instructions makes them long, expensive (they're sent on every step) and confusing (the model has to sort out which parts apply now).

- **Skills are loaded only when needed:** the agent sees a one-line description of each and opens the full procedure when a task matches.
- **Tools that only make sense inside a procedure can be locked until it's loaded,** so the agent can't, say, roll back a deploy without first reading how your team does rollbacks.
- **The format is an open standard,** so your procedures aren't locked into Agentgres.

See also: [Skills in the statement reference](../native-sql.md#skills).
