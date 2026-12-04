# Remember people, facts and how things connect

**You want** agents to know things across conversations: who owns the billing service, that Ada prefers short answers, what your team decided last week, and to keep what's personal personal.

## Facts

```sql
SELECT memory.upsert_fact('super_memory', 'Billing Service', 'owner', '"Platform team"');                             -- everyone's
SELECT memory.upsert_fact('super_memory', 'Billing Service', 'on call', '"Arjun"', p_owner => 'platform');            -- the platform group's
SELECT memory.upsert_fact('super_memory', 'Project Falcon', 'deadline', '"March"', p_owner => agentsql.principal());   -- mine
SELECT memory.share_fact('<fact_id>', NULL, 'platform');   -- one of mine, with my team
```

Each person sees what's shared, their own, and their groups'. When a group's fact differs from everyone's, both are shown, labelled, the more specific first. A newer fact replaces the old one; the old one stays as history.

Pingu does this by itself: *"Remember that the billing service is owned by the platform team"*, or *"I prefer answers in bullet points"* (kept as yours, and shown at the start of your tasks). It never keeps contact details, ID numbers or secrets.

## The context graph

Everything agents do and learn is connected: conversations, runs, tools, files, facts, and the things facts are about.

```sql
SELECT line FROM memory.context('who should I ask about a billing outage?');
--  billing service — owner: platform team (since 2026-12-02)
--  Billing Service — depends on: Ledger DB (since 2026-12-02)

SELECT depth, rel, kind, name FROM memory.neighbors(memory.graph_node('entity', 'billing service'), 2);
SELECT memory.alias_entity('Ledger', 'Ledger DB');            -- two names, one thing
SELECT decision, decided_by, informed_by FROM memory.why(memory.graph_node('step', '<step_id>'));   -- why did this happen?
```

Turn it on for an agent:

```sql
CREATE AGENT support MODEL claude TOOLS (…) INSTRUCTIONS '…'
  WITH (memory_scope = 'support_memory', context_graph, graph_extraction);
```

- `context_graph`: each run starts with what's known about the things the request names, and what they connect to.
- `graph_extraction`: after a run succeeds, a cheap model records the things it mentioned and the relations it stated (as unconfirmed, and as the person's own).

Studio → **Context graph** draws it; **Why** on a step, file or fact shows the decisions behind it.


## Why it works this way

- **Facts belong to someone:** a person, a team, or everyone. What you tell an assistant about yourself shouldn't show up in a colleague's conversation, and team knowledge shouldn't be locked in one person's chats.
- **New facts replace old ones, but history is kept,** so you can see what was believed when, and why a decision was made.
- **The context graph connects things** (systems, people, files, decisions), so an agent asked about one thing can be told what it's related to, and you can ask *why* something happened.

See also: [Memory reference](../memory.md#the-context-graph).
