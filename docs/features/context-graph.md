# Facts and the context graph: what agents know

**In one sentence:** agents keep facts (who owns what, what depends on what, what a person prefers) and Agentgres connects them, with everything agents did, into one graph they can draw on and you can explore.

## Why it exists

[Memory](memory.md) remembers *how* to do things. Agents also need to remember *what's true*:

- "The billing service is owned by the platform team."
- "Checkout depends on billing, which depends on the ledger database."
- "Ada prefers short answers in bullet points."
- "Project Falcon's deadline moved to March."

Without this, every conversation starts with the agent knowing nothing about your world, and people repeat themselves. With it, an agent asked "who should I call about a checkout outage?" can follow the links (checkout → billing → platform team → on call: Arjun) and answer.

Three things make this harder than "save some notes", and the design follows from them:

1. **Facts change.** The deadline was January, now it's March. The new fact should win, but you'll want to know what was believed before, and when.
2. **Facts belong to someone.** What Ada told her assistant about herself shouldn't show up in Ben's conversations. What the platform team knows should be shared with the team. Some facts are for everyone.
3. **Facts are about *things*,** and things have several names ("Ledger", "Ledger DB", "the ledger database").

## How it works

### Facts

A fact is **subject — predicate — value**: `Billing Service — owner — Platform team`. Each fact records:

- **who it belongs to:** a person, a group (a team), or everyone;
- **when it became true**, and when it stopped being true if it was replaced;
- **where it came from:** the run and step that recorded it, or a person.

When a new value arrives for the same subject and predicate, the old one isn't deleted: it's marked as replaced at that moment. So "what did we think last Tuesday?" has an answer.

**Who sees what:** each person sees what's shared with everyone, their own facts, and their groups' facts. When their team's fact differs from everyone's ("on call: Arjun" for the platform team vs "on call: Priya" for everyone), they see both, labelled, the more specific first.

### The graph

The things facts are about become **entities**, linked by the facts' predicates. The graph also connects them to the work: conversations, runs, steps, tools called, files written, and the decisions taken along the way. So you can go from a file to the step that wrote it, to the run, to the conversation, to the person who asked.

Two names for one thing are linked as **the same**: automatically when their names are almost identical in meaning, after a quick model check when they're close, or by you.

### Using it in a run

With the agent option `context_graph`, each run starts with what's known that bears on the request: the entities it mentions and what they connect to, up to two links away, best first. For example, a request about "a billing outage" starts with:

```
billing service — owner: platform team (since 2026-12-02)
Billing Service — depends on: Ledger DB (since 2026-12-02)
Ledger DB — hosted on: Aurora us-east-1 (since 2026-12-02)
```

With `graph_extraction`, after a run succeeds a cheap model reads it and records the things it mentioned and the relations it stated. These are marked as *noticed* (less certain than a fact someone stated), and as the person's own until shared.

## Pingu does this for you

Pingu remembers when you ask it to, and when it's clearly useful:

> *"Remember that the billing service is owned by the platform team."* → a fact for everyone (it's about the work)
>
> *"I prefer answers in bullet points."* → a fact about you, yours only, shown at the start of your tasks
>
> *"Our team's on-call this week is Arjun."* → a fact for your team

It never keeps contact details, ID numbers, passwords or other secrets.

## In Studio

**Context graph** (under Operate) starts from the most connected things and the latest facts. Search for anything, or click a name to draw its neighbourhood. Change the **depth** to see further out, use **As of** to see the graph at an earlier moment, and tick **Show activity** to include runs, steps and tools:

![The context graph around Billing Service: owned by the platform team, depends on Ledger DB (hosted on Aurora), and Checkout API depends on it](../guide/images/studio-graph.png)

Below the drawing, **Why** lists the decisions behind a step, file or fact, and what informed each one: which policy asked for approval, who approved, what the agent had in view.

**Memory → the scope → Facts** lists facts with who sees each one; your own are marked **Yours**, with a **Share** button:

![Facts: subject, predicate, value, who sees it, and since when](../guide/images/studio-memory-facts.png)

## In SQL

```sql
-- record facts
SELECT memory.upsert_fact('super_memory', 'Billing Service', 'owner', '"Platform team"');                             -- everyone's
SELECT memory.upsert_fact('super_memory', 'Platform team', 'on call', '"Arjun"', p_owner => 'platform');            -- a group's
SELECT memory.upsert_fact('super_memory', 'Project Falcon', 'deadline', '"March"', p_owner => agentsql.principal());   -- mine
SELECT memory.share_fact('<fact_id>', NULL, 'platform');     -- share one of mine with my team (or leave the group out: everyone)

-- ask
SELECT line FROM memory.context('who should I ask about a billing outage?');
SELECT depth, rel, kind, name FROM memory.neighbors(memory.graph_node('entity', 'Billing Service'), 2);
SELECT name FROM memory.neighbors(memory.graph_node('entity', 'Billing Service'), 1, ARRAY['owner'], 'both', '2026-11-24');   -- as it was then
SELECT decision, decided_by, informed_by FROM memory.why(memory.graph_node('step', '<step_id>'));

-- names
SELECT memory.alias_entity('Ledger', 'Ledger DB');       -- one thing
SELECT memory.unalias_entity('Ledger', 'Ledger DB');     -- not the same, for good
```

Turn it on for an agent:

```sql
CREATE AGENT support MODEL claude TOOLS (…) INSTRUCTIONS '…'
  WITH (memory_scope = 'support_memory', context_graph, graph_extraction);
```

| Option | What it does |
|---|---|
| `context_graph` | Start each run with what's known about the things the request names |
| `context_budget` | How many lines to include (default 12) |
| `context_hops` | How many links out to follow (default 2) |
| `graph_extraction` | After a run succeeds, record what it mentioned and stated |
| `about_user_sql` | A query returning what the person told the agent about themselves, shown at the start of their runs (Pingu uses this) |

## Common questions

**Is this a separate graph database?** No. It's tables and functions in the same Postgres, so it's backed up, secured and queried like everything else.

**What if a fact is wrong?** Record the right value: it replaces the old one, which stays as history of what was believed before.

**Can someone see my personal facts?** No. Your facts are only shown to you, in your runs and in Studio, until you share one.

**What's never stored?** Values that look like personal data (emails, card numbers, phone numbers, addresses) or secrets are refused.

Reference: [The context graph](../memory.md#the-context-graph), [Personal and shared](../memory.md#personal-and-shared) · Recipe: [Remember people and facts](../cookbook/remember-facts.md)
