# Skills: procedures agents load when they need them

**In one sentence:** a skill is a written procedure ("how we roll back a deploy", "how to write a research report") that an agent opens only when a task calls for it, optionally with files and with tools that only unlock once it's read.

## Why it exists

An agent's instructions are sent to the model on **every step** of every task. If you put every procedure your team has into them:

- they get **expensive** (you pay for those words again and again);
- they get **confusing** (the model has to work out which of twenty procedures applies right now);
- they're **hard to maintain** (one huge block of text).

People don't work like that either. A support person doesn't recite the chargeback procedure every morning; they know it exists and open it when a chargeback comes in.

Skills work the same way. The agent sees a **one-line description** of each skill it has. When a task matches, it **loads** the skill and reads the full procedure, plus any files that come with it (a template, a checklist, a script).

## How it works

**1. A skill is a folder** with a `SKILL.md` file, in the open **Agent Skills** format (also used by other AI tools, so skills are portable):

```
rollback-procedure/
├── SKILL.md
└── references/checklist.md
```

```markdown
---
name: rollback-procedure
description: How to roll a service back safely. Use when a recent deploy is the likely cause of errors.
allowed-tools: rollback_deploy
---

# Rollback procedure
1. Confirm the newest deploy is under 2 hours old (recent_deploys).
2. Roll back to the version before it (rollback_deploy).
3. Check the error rate again after 5 minutes, and tell the owning team.
See references/checklist.md for when not to roll back.
```

**2. You give it to agents.** The agent's prompt then lists `rollback-procedure: How to roll a service back safely…`, and nothing more.

**3. When a task matches, the agent loads it** with the built-in `load_skill`. That's a step like any other: checked, recorded, with the skill's version. It can read the skill's files with `read_skill_file`.

**4. Tools can be locked behind a skill.** Tools listed in `allowed-tools` (here `rollback_deploy`) aren't available until the skill is loaded. If the agent tries `rollback_deploy` first, it's blocked: *"tool rollback_deploy is unlocked by skill rollback-procedure; load it first"*. So the agent can't roll back without reading how your team does rollbacks.

**5. Rules can apply only when a skill is in use:** `CREATE POLICY … ON SKILL "rollback-procedure" …`.

## In Studio

**Skills** lists every skill with what it's for, its files, its tools and which agents have it. **Add a skill** imports a SKILL.md folder (as a zip, or pasted). Open one to read it, attach it to agents, publish a new version, or retire it:

![The Skills page: build-app, data-analysis, research-report and write-document, each with its files and the agent that has it](../guide/images/studio-skills.png)

These four are Pingu's: how to build an app, analyse a spreadsheet, write a cited research report, and write a document.

## In SQL

```bash
agentsql skill import skills/rollback-procedure --db "$DB"      # a folder
agentsql skill export rollback-procedure ./out --db "$DB"        # back to a folder
```

```sql
ATTACH SKILL "rollback-procedure" TO AGENT oncall;
DETACH SKILL "rollback-procedure" FROM AGENT oncall;
SHOW SKILLS;

-- or write one directly
CREATE SKILL "weekly-report"
  DESCRIPTION 'How to write the weekly status report'
  FILE 'template.md' AS $$## Shipped
## In progress
## Risks$$
  AS $$1. Collect issues closed in the last 7 days.
2. Fill in template.md, five bullets per section at most.$$;
```

Skill names contain hyphens, so put them in double quotes in SQL.

## Where skills come from

- **You write them,** or reuse ones your team already wrote for other AI tools.
- **From memory:** a plan that keeps working can be turned into a draft skill (Studio → Memory → a plan → **Draft skill**). Someone reviews and publishes it.
- **Agents write them:** with the `write_skills` option, an agent that works out a procedure it expects to need again writes it down. It goes into the feed, where any agent can find and load it.

## Good practice

- **A clear description is everything.** The agent decides whether to load a skill from its one line: say what it's for and when to use it.
- **Steps, thresholds, fallbacks.** "Roll back only if the deploy is under 2 hours old; otherwise escalate" works better than "use judgment".
- **Lock risky tools behind the procedure** with `allowed-tools`.
- **Keep files small and specific:** a template, a checklist, a script.

## Common questions

**Skill or instructions?** Instructions for how the agent always behaves; skills for procedures that apply to some tasks.

**Skill or memory?** Memory records what *did* work, automatically. A skill is what *should* be done, written by a person (or reviewed by one). Memory can become a skill.

**Can a skill give an agent new powers?** Only tools it already has, or that you listed in the skill. A skill an agent wrote can only unlock tools agents built (which reach nothing outside their sandbox).

Reference: [Skills](../native-sql.md#skills) · Recipe: [Teach a procedure](../cookbook/teach-a-procedure.md)
