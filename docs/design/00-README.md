# Agentgres Design Packet

**Working name:** Agentgres (rename before launch: "Cloud SQL", "SkySQL" and similar names are taken)
**Author:** Mahesh Mishra
**Status:** Draft v0.1, Nov 20, 2026
**One-liner:** An open, Postgres-native control plane for enterprise agents: agents are defined in SQL, every action is governed by policies enforced in the database, every run is queryable data, and successful plans are learned and reused.

---

## Packet contents

| # | Document | What it answers |
|---|---|---|
| 00 | `00-README.md` | This index, conventions, key decisions |
| 01 | `01-product-requirements.md` | Problem, users, goals, requirements, success metrics |
| 02 | `02-architecture.md` | Components, data flow, deployment modes, technology choices |
| 03 | `03-language-grammar.md` | The Agentgres language: function surface (MVP) and native DDL/DML (EBNF) |
| 04 | `04-data-model.md` | Full Postgres schema: catalog, runtime, memory, audit; indexes, partitioning, RLS |
| 05 | `05-execution-semantics.md` | Run/step state machines, executor loop, leases, retries, subagents, waits, long-running runs, sagas |
| 06 | `06-policy-governance.md` | Policy model, enforcement trigger, privileges, budgets, approvals, judge steps, audit |
| 07 | `07-memory.md` | Learning memory (plan/trace memory DB): extraction, Gherkin, matching, scoring, governance |
| 08 | `08-api-spec.md` | SQL function API, MCP server, HTTP API, TypeScript SDK, plugin interfaces, errors |
| 09 | `09-scaling-operations.md` | Scaling stages, hot/cold split, sharding, model gateway, observability, SLOs, security ops |
| 10 | `10-market-competition.md` | Market map, competitors, whitespace, threats, positioning |
| 11 | `11-roadmap-plan.md` | Phases, team, milestones, demo spec, risks, open questions, decision log |
| 12 | `12-appendix-ideas-explored.md` | Ideas considered on the way (CSQL, SQL apps, agent-as-SQL meanings, DuckDB vs PGlite), glossary |
| 13 | `13-sandboxing.md` | Sandbox modes (live/shadow/stub/fork), data forks, isolated code execution, environments and promotion |
| 14 | `14-evaluation.md` | Datasets, scorers, eval gates and suites, policy tests, red-team suites, memory evals, online monitors |
| 15 | `15-skills.md` | Skills in the Agent Skills format: on-demand loading, skill-unlocked tools, skill-scoped policies, learned skills from memory |
| 16 | `16-grants.md` | GRANT and REVOKE: principals and identity, privileges per object, owner vs invoker rights, enforcement points, signed step authorizations and a tool broker for tools outside Postgres, grammar, phased plan (proposal) |
| 17 | `17-builtin-tools-gap-analysis.md` | Built-in tools and skills compared with a general-purpose assistant's: what exists, what's missing, recommended order |
| 18 | `18-apps.md` | Agentgres Apps (proposal): a meta API and meta UI. Entities, actions (tools bound to entities) and A2UI surfaces that agents build, share through the feed and a registry, with HA, real-time and consumer-app extensions |
| 19 | `19-context-graph.md` | A context graph over runs, steps, facts, files and the feed: nodes and edges with provenance and validity, traversal in SQL, context for runs, decision traces, Studio view, phased plan |
| 20 | `20-generative-ui-and-mcp-apps.md` | Apps from a sentence: pick connections, describe the app, and Pingu generates a modern app (React on Igloo's UI kit) that runs as a sandboxed MCP App, like vendor UIs (MCP Apps); every call from a UI is a governed run as the viewer. Quality bar, architecture, manifest, quality loop, phases, tests, open decisions |
| 21 | `21-neurosymbolic-reasoning.md` | Neurosymbolic reasoning (built): declared predicates, facts with trust levels, inference rules derived in SQL with proofs, answers whose claims are checked, and policies that require a proof. Prototype timings, security, phases, open decisions |
| 22 | `22-memory-corrections.md` | Corrections that reach derived memory: what an agent read, what it saved from it, and marking facts and files as out of date when a fact changes. With a comparison of Agentgres to a survey of agent memory as a database workload |

`AgentSQL-design-packet-combined.md` contains all documents in one file.

## Suggested reading order
- **Executive / investor:** 00 → 01 → 10 → 11
- **Architect:** 00 → 02 → 05 → 06 → 07 → 13 → 14 → 09
- **Implementer:** 03 → 04 → 05 → 06 → 07 → 08 → 13 → 14

Documents 13 and 14 extend the grammar (03), data model (04) and API (08) with their own sections; those additions are part of the spec.

## Key decisions (summary; full log in 11)
1. **Agents are data plus a loop.** Definitions, state, history and memory are relations in Postgres.
2. **The runtime is outside the database.** Stateless TypeScript executors run the loop; the database holds all durable state and enforces policy.
3. **Policy is enforced in the database before a step can run.** Only a `SECURITY DEFINER` trigger can mark a step `allowed`; executors cannot bypass it.
4. **Postgres-compatible everywhere.** PGlite for embedded/dev/edge, Postgres (any managed flavour) for production, with the same schema and SQL.
5. **Functions first, syntax later.** The MVP uses SQL functions (`agentsql.create_agent`, `agentsql.run_agent`); native `CREATE AGENT` syntax arrives later via a parser front end.
6. **Events-first memory.** Raw runs and steps are searchable immediately; structured plans (Gherkin DAGs) are extracted in the background by a cheap model.
7. **The memory API never exposes storage details.** Executors only call `memory.*` functions.
8. **Durability can build on DBOS.** Treat it as a building block, not a competitor, where it saves time.
9. **Cloud-neutral, hybrid-ready, open-source core.** This is the wedge against platform-locked stacks (AWS, Databricks, Snowflake).
10. **Sandboxed by default outside production.** Runs can be `live`, `shadow`, `stub` or `fork`; sandboxed runs can never reach real write endpoints by default; generated code runs in isolated runtimes with no egress.
11. **Evals are gates, not reports.** New agent versions, models and policies activate only after passing eval suites and policy tests; live runs are continuously sampled and scored.
12. **Skills use the open Agent Skills format** and are governed objects: loading one is a recorded step, it unlocks tools only once loaded, and learned plans can be drafted into skills for review.

## Conventions
- SQL keywords are UPPERCASE in examples; identifiers are `snake_case`.
- Schemas: `agentsql` (catalog + runtime), `memory` (learning memory), `agentsql_audit` (append-only views/exports).
- Status values are lowercase strings, enforced by `CHECK` constraints (see 04).
- "MUST / SHOULD / MAY" follow RFC 2119 meaning.
- Times are `timestamptz`; money is `numeric(12,6)` USD; IDs are UUIDv7 (time-ordered) unless stated.
- "Executor" = runtime worker. "Invoker" = principal who started a run. "Principal" = user, service or agent identity.
