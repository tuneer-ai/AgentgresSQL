# Agentgres — Positioning Deck (text version)

---

## 1. Cover
**Agentgres · Positioning · November 2026**
# The open control plane for enterprise agents
Every action governed. Every run queryable. Every success reusable.
*Mahesh Mishra · Draft for discussion*

> Notes: Agentgres is a working name. One line to remember: agents are data plus a loop, and Agentgres makes that data governed, queryable and self-improving on any Postgres.

---

## 2. The shift — Agents are moving from answering to acting
**The risk has moved from a wrong answer to a wrong action.**
- **Issue a refund:** money leaves the business the moment the tool call succeeds.
- **Change infrastructure:** a resized cluster or opened port affects production right away.
- **Update a record:** a bad write spreads into every system that reads it.

> Notes: Chat assistants could be wrong cheaply. Agents with tools are wrong expensively.

---

## 3. The problem — Agents act, but nothing beneath them guarantees how
| Gap | What it looks like today |
|---|---|
| Ungoverned at the moment of action | Rules live in prompts and harness code; another client or a bug can skip them, and decisions aren't recorded with the action |
| Opaque | State is split across framework checkpoints, memory stores and tracing tools, none joinable with the business data |
| Not durable | A crash after a side effect can repeat it; recovery tools replay fixed code, not a model's choices |
| No memory of what worked | Plans learned from past runs aren't tied to the outcomes of the runs that produced them |
| Platform-locked | The governed options only work inside one vendor's cloud |

> Notes: Today these guarantees rest on the model's judgment and on harness code every team rewrites, so they are probabilistic and rebuilt in every application, the way data integrity and recovery were before database systems. Each gap has point solutions (Temporal or DBOS for durability, Mem0 for memory, LangSmith or Langfuse for traces, Cedar or OPA for policy); nobody closes all five in one open layer.

---

## 4. Why now — The market is moving, but behind closed doors
- **$12.55B:** Temporal's valuation in September 2026, more than double February's, as customers run agents for days to months.
- **100K+:** agents built on Databricks Agent Bricks, reported at Data + AI Summit 2026.
- **4:** major platforms building closed agent stacks: AWS, Databricks, Snowflake and ClickHouse.

*Sources: Temporal Series E announcement (Sep 14, 2026); Databricks Agent Bricks DAIS 2026 blog; AWS AgentCore, Snowflake Cortex and ClickHouse–Langfuse announcements, 2026.*

---

## 5. Positioning statement
- **For** platform, security and data teams in regulated and hybrid enterprises
- **Who** need agents to take real actions without losing control
- **Agentgres is** an open, Postgres-native control plane for agents
- **That** checks every action before it happens, records every run as queryable data, and learns which plans work
- **Unlike** cloud-locked agent stacks and stitched-together point tools

---

## 6. How it works — Agents are data plus a loop
1. **Define:** models, tools, agents and policies are SQL objects.
2. **Run:** running an agent is a query: one input, every row of a table, or on an event.
3. **Govern:** the database approves, blocks or pauses each step before it runs.
4. **Improve:** finished runs become plans the next run can reuse.

A stateless worker runs the loop. The database holds all state and enforces every rule.

---

## 7. In practice — A governed agent in three SQL statements
```sql
CREATE AGENT refund_agent
  MODEL claude
  INSTRUCTIONS 'Verify the order, check fraud, then refund or escalate.'
  TOOLS (get_order, fraud_check, issue_refund)
  WITH (budget_usd = 0.50);

CREATE POLICY refund_cap ON TOOL issue_refund BEFORE CALL
  CHECK (:amount <= 500 OR approval_granted())
  ELSE REQUIRE APPROVAL FROM finance;

RUN AGENT refund_agent WITH INPUT 'Order A-1042 is broken';
```
- **Defined in SQL:** model, tools and spend cap in one statement.
- **Checked before it acts:** refunds over $500 wait for a person to approve.
- **Runs like a query:** every step is recorded and can be replayed.

---

## 8. Three promises, one data model
- **Governed — every action:** policies run inside the database before each step. Only the database can mark a step allowed. Budgets, approvals and the caller's data permissions apply automatically.
- **Queryable — every run:** plans, steps, tool calls, reasoning and costs are tables. An audit question is one query, and any run can be replayed with a different model.
- **Reusable — every success:** finished runs become plans. The next similar request reuses what worked, so cost and variance fall with use.

---

## 9. The north star — Agents that get cheaper the more they run
*(Illustrative chart: cost per successful run falls over time while plan reuse rises.)*
Every finished run teaches the next one. The metric we will prove first: cost per successful run on a fixed workload, falling as plan reuse rises. No competitor shows this today.
*Illustrative shape, not measured data.*

---

## 10. The market — Everyone owns a piece; no one owns it all
*(2×2 map: locked ↔ open; observes/remembers ↔ executes/governs.)*
- Locked + executes/governs: AWS AgentCore, Databricks Agent Bricks, Snowflake Cortex Agents
- Open + executes: DBOS, Temporal; MindsDB (mostly read agents)
- Open + remembers: Mem0, Letta
- Observes: LangSmith, Langfuse
- **Agentgres: open, portable and in the path of every action**

*Positioning view from public announcements, Nov 2026. Not a measured ranking.*

---

## 11. What each option covers
| Capability | AWS AgentCore | Databricks | Snowflake | Temporal / DBOS | Mem0 / Letta | Agentgres |
|---|---|---|---|---|---|---|
| Agents defined in SQL | — | Partial | ✓ | — | — | ✓ |
| Checked before every action | ✓ | Partial | Partial | — | — | ✓ |
| Durable, long-running runs | ✓ | ✓ | Partial | ✓ | Partial | ✓ |
| Runs queryable with business data | — | Partial | Partial | Partial | — | ✓ |
| Learns which plans work | Partial | — | — | — | — | ✓ |
| Cloud-neutral and on-prem | — | — | — | ✓ | ✓ | ✓ |
| Open source | Partial | — | — | ✓ | ✓ | Planned |

*Approximate, based on public announcements as of November 2026. Verify before external use.*

---

## 12. Why we win — Four advantages that compound
- **One data model:** execution, policy, memory and audit live in the same tables, instead of four or five stitched-together products.
- **Runs on any Postgres:** from embedded PGlite to Lakebase, Snowflake Postgres, Neon, Supabase, Aurora or a customer's own servers.
- **Learning nobody ships:** plan memory with identical, closest and structural matching turns past runs into cheaper future runs.
- **Built for regulated estates:** open source, no proprietary storage, and executors and models that can run inside the customer's network.

---

## 13. Who it's for — Start where lock-in hurts most
**Wedge:** regulated and hybrid enterprises that can't standardize on one cloud's agent stack.

| Buyer | What they get |
|---|---|
| Platform and infra teams | Durable runs, scaling, rate limits and one place to operate every agent |
| Security and compliance | Checks before every action, approvals, budgets and a full audit trail |
| Data teams | Agents built and run in SQL, over data they already govern |
| AI engineers | Replay, eval gates, sandboxes and plan memory without a separate tracing stack |

---

## 14. Risks — What could go wrong, and our answer
| Risk | Our answer |
|---|---|
| Platforms add plan memory within 12–18 months | Be the open, portable standard that also runs on their Postgres offerings |
| DBOS adds agent policy and memory | Partner early and build on DBOS for durability |
| Memory quality falls short | Start with exact-match reuse; build an evaluation set before scaling |
| "SQL for agents" reads as niche | Lead with outcomes; SQL, MCP, HTTP and SDKs are all first-class |

---

## 15. Go to market — Open core, paid learning and governance
- **Open-source core:** runtime, schema, policies, sandboxes, evals and embedded memory. Free, so it spreads through developers.
- **Learning memory service:** plan mining at scale, shared memory across runtimes and memory-quality evaluation.
- **Enterprise governance:** SSO, approvals UI, audit exports, hybrid and on-prem packaging, and support.

Distribution: any Postgres · MCP in and out · integration targets include DBOS, Lakebase, Snowflake Postgres and Tiger Data.

---

## 16. Path to proof — From demo to enterprise in under a year
| When | Milestone | What |
|---|---|---|
| 1–2 weeks | Demo | Refund agent with policies, an approval pause and plan reuse |
| +4–6 weeks | Open-source alpha | Postgres, MCP tools, replay, sandboxes and eval gates |
| In parallel | Learning memory | Plan extraction, matching and the cost-per-success chart |
| ~3–4 months | Production beta | Multi-tenant, monitors, two or three design partners |
| 6–9 months | Enterprise | SSO, audit exports, hybrid packaging, paid deployments |

Proof points: a blocked step, an approval that resumes a run, a crash that refunds exactly once, and cost per success falling as plans are reused.

---

## 17. Close
# Every action governed. Every run queryable. Every success reusable.
**Next steps**
- Build the two-week demo and produce the first cost-per-success chart
- Recruit three design partners in regulated industries
- Decide the project's home and license
