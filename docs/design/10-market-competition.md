# 10 — Market and Competition
*As of Nov 20, 2026. Figures are from public announcements (sources at the end); verify before external use.*

## 1. Bottom line
- Every individual piece exists and is well funded: durable execution, agent memory, policy, observability and SQL agents.
- **No one offers the combination**: an open, Postgres-native layer where an agent's execution, policy enforcement and learned plans are the same governed relational data.
- Databricks, Snowflake, AWS and ClickHouse are converging on this thesis, but each locks it to its own cloud. That's validation and the main threat.
- **Opening:** cloud-neutral, hybrid/on-prem, open source, Postgres-native, with procedural learning (plan reuse) as the differentiator.

## 2. Market map

### 2.1 Platform agent stacks
| Vendor | What they ship | Gap vs Agentgres |
|---|---|---|
| **AWS Bedrock AgentCore** | Runtime, Gateway, Memory, Policy (GA Mar 2026; natural language → Cedar), Evaluations (GA Mar 2026); Memory fine-grained access control (Aug 2026); 10-year memory retention (Nov 2026) | AWS-only; policy at the gateway, not relational with run history; memory is conversational/episodic, not plan reuse |
| **Databricks Agent Bricks + Lakebase** | 100K+ agents built (DAIS 2026); managed memory on Lakebase (Postgres, Neon lineage); Unity Catalog MCP; DBOS partnership | Databricks-only; agents not SQL-defined; no plan learning |
| **Snowflake Cortex Agents** | `CREATE AGENT`; AISQL; Snowflake Postgres (Crunchy); Cortex AI Gateway, cost governance, tracing, sandboxes, abuse detection (Nov 2026); Natoma (MCP governance) | Snowflake-only; opaque loop; no plan learning |
| **ClickHouse + Langfuse** | Acquired Langfuse (Jan 2026): traces, evals, prompt management | Observes; doesn't execute or enforce |

### 2.2 Durable execution
| Player | Notes | Relation |
|---|---|---|
| **Temporal** | $550M Series E at $12.55B (Sep 2026); run rate > $250M; agents running days to months | Proves durability is essential; code-first; no policy/memory |
| **DBOS** | Open-source, Postgres-native durable workflows; Pydantic AI, OpenAI Agents SDK, LlamaIndex, Vercel AI integrations; Databricks Lakebase partnership; MCP server; workflows from Postgres functions | Closest neighbour. Use as a building block (02 §3.3). Gap: no SQL agent definitions, step policy or plan memory |
| Inngest, Restate, LangGraph Platform | Workflow/agent durability | Less Postgres-centric |

### 2.3 Agent memory
| Player | Notes | Gap |
|---|---|---|
| **Mem0** | ~$24M (2025); AWS Strands SDK memory provider | User/conversation facts, not plans |
| **Letta** | ~$10M seed; runtime built around tiered memory | Not SQL; no policy |
| **Zep, Cognee, Supermemory** | Temporal/graph/knowledge memory | Facts, not procedures |
| AgentCore Memory, Databricks memory | Platform-native | Locked in |

### 2.4 SQL-native agents / AI-in-SQL
| Player | Notes | Gap |
|---|---|---|
| **MindsDB** | `CREATE AGENT/SKILL/KNOWLEDGE_BASE`; v26 (Feb 2026) repositioned as federated data and context engine/MCP server; hosted product renamed MindsHub; Elastic License 2.0 | Agents read data; no step policy, run-as-data, plan memory or replay |
| **Snowflake AISQL, Databricks `ai_query`, BigQuery AI** | AI operators in SQL | Commodity; not runtimes |
| **Flock (DuckDB extension)** | LLM functions, `CREATE MODEL/PROMPT` in DuckDB (experimental) | Not a runtime |
| **StackQL** | SQL over 40+ cloud/SaaS APIs; MCP server | A tool surface (could be an Agentgres tool source) |

### 2.5 Postgres for agents
| Player | Notes | Relation |
|---|---|---|
| **Tiger Data (Agentic Postgres, Ghost)** | Forkable Postgres, MCP server, vector + BM25 | Database *for* agents; possible host/partner |
| **Neon (Databricks), Supabase, Snowflake Postgres, Aurora, AlloyDB** | Managed Postgres | Deployment targets |
| **PGlite** | Embedded WASM Postgres | Embedded runtime target |

### 2.6 Observability and evals
LangSmith, Langfuse, Arize, Braintrust, Pydantic Logfire. They record and evaluate after the fact; none execute or block. Risk: moving from watching to running.

### 2.7 Knowledge engineering (adjacent): Tuneer.AI / AuraSpace
Tuneer.AI's knowledge engineering platform supplies structured enterprise knowledge and synthetic data that agents reason over. Agentgres + the memory DB supply execution, governance and learned procedures. Together: **knowledge (what's true) + procedure (what worked) + control (what's allowed)**.

## 3. Capability comparison
| Capability | AgentCore | Databricks | Snowflake | Temporal | DBOS | MindsDB | Mem0/Letta | **Agentgres** |
|---|---|---|---|---|---|---|---|---|
| Agents defined in SQL | ❌ | partial | ✅ | ❌ | ❌ | ✅ | ❌ | ✅ |
| Durable / long-running | ✅ | ✅ (DBOS) | partial | ✅ | ✅ | ❌ | partial | ✅ |
| Policy before tool call | ✅ (Cedar) | partial | partial | ❌ | ❌ | ❌ | ❌ | ✅ (relational, in-txn) |
| Runs queryable with business data | ❌ | partial | partial | ❌ | ✅ | ❌ | ❌ | ✅ |
| Learns from past plans | partial (episodic) | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |
| Replay / eval gate | evals | evals | partial | replay | fork | ❌ | ❌ | ✅ |
| Cloud-neutral / on-prem | ❌ | ❌ | ❌ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Open source | partial | ❌ | ❌ | ✅ | ✅ | ✅ (ELv2) | ✅ | ✅ (planned) |

## 4. Money signals
- Durable execution: Temporal $5B (Feb 2026) → $12.55B (Sep 2026).
- Memory: Mem0 ~$24M; Letta ~$10M seed; Cognee ~$7.5M seed. Active, no winner, focused on conversational memory.
- Consolidation: ClickHouse ↔ Langfuse; Snowflake ↔ Crunchy Data, Natoma; Databricks ↔ Neon. An open runtime + memory layer is a plausible acquisition target.

## 5. Whitespace
1. Cloud-neutral, governed agent runtime on Postgres for hybrid/regulated enterprises.
2. Procedural memory: learning and reusing plans that work (identical/closest/structural).
3. One data model for execution + policy + memory + audit (instead of Temporal + Mem0 + LangSmith + OPA/Cedar + a database).

## 6. Threats
| Threat | Likelihood | Mitigation |
|---|---|---|
| Platforms add plan memory | Medium–high (12–18 months) | Be the open, portable standard; integrate with their Postgres offerings |
| DBOS adds agent policy + memory | Medium | Partner early; differentiate on SQL agents + learning |
| Letta/Mem0 move into procedural memory | Medium | Execution + governance moat |
| Observability vendors move into execution | Low–medium | Own the execution path |
| "SQL for agents" perceived as niche | Medium | Lead with outcomes; SQL is the interface, not the pitch |

## 7. Positioning
**"The open, Postgres-native control plane for enterprise agents: every action governed, every run queryable, every success reusable."**
- Wedge: regulated/hybrid enterprises that can't standardize on one cloud's agent stack.
- Packaging: open-source core (runtime, schema, policies, embedded memory); commercial learning-memory service and enterprise governance (SSO, approvals UI, audit exports, hybrid packaging).
- Distribution: any Postgres; MCP in/out; integrates with DBOS/Temporal rather than replacing them.
- First proof point: cost per successful run falling as plan reuse rises.

## 8. Prior art reviewed during ideation (non-agent)
| Tool | What | Lesson |
|---|---|---|
| IaSQL | AWS infrastructure as Postgres rows, two-way sync; development appears stalled | Hand-written provider coverage is a trap; generate from existing schemas |
| StackQL | Multi-cloud SQL reads/writes; MCP server | SQL syntax alone isn't a moat; semantics (plans, txns, policy) are |
| Steampipe, CloudQuery | Read-only SQL over clouds | Query ≠ control |
| SQLPage | Apps built entirely in SQL | Technique, not a product wedge |

## Sources
- AWS AgentCore Policy GA — https://aws.amazon.com/about-aws/whats-new/2026/03/policy-amazon-bedrock-agentcore-generally-available
- AWS AgentCore Policy & Evaluations — https://aws.amazon.com/blogs/aws/amazon-bedrock-agentcore-adds-quality-evaluations-and-policy-controls-for-deploying-trusted-ai-agents
- AWS AgentCore Memory FGAC — https://aws.amazon.com/about-aws/whats-new/2026/08/agentcorememory-fine-grained-access-control
- eWEEK AgentCore Memory retention — https://www.eweek.com/news/aws-bedrock-agentcore-memory-10-year-retention/
- Databricks Agent Bricks DAIS 2026 — https://www.databricks.com/blog/agent-bricks-dais-2026
- Databricks Custom Agents / Lakebase memory — https://www.databricks.com/en/blog/custom-agents-now-available-databricks
- Bain on DAIS 2026 — https://www.bain.com/es-mx/insights/databricks-data-ai-summit-the-lakehouse-becomes-the-agentic-enterprise-control-plane/
- DBOS + Databricks — https://www.dbos.dev/blog/building-durable-agents-dbos-databricks
- DBOS — https://dbos.dev
- Temporal Series E — https://temporal.io/blog/temporal-raises-usd550m-series-e-at-usd12-55b-valuation-ai
- TNW on Temporal — https://thenextweb.com/news/temporal-550m-series-e-12-55bn-valuation-lightspeed
- Snowflake Cortex Agents — https://snowflake.com/en/blog/enterprise-ai-agent-platform/
- SiliconANGLE Snowflake Nov 2026 — https://siliconangle.com/?p=852730
- ClickHouse acquires Langfuse — https://clickhouse.com/blog/clickhouse-acquires-langfuse-open-source-llm-observability
- Sacra on convergence — https://sacra.com/chat/h/a5c45d66-bcae-4d53-9760-ba4909886d7b/
- Mem0 funding — https://techcrunch.com/2025/10/28/mem0-raises-24m-from-yc-peak-xv-and-basis-set-to-build-the-memory-layer-for-ai-apps
- Memory startups — https://primitivesai.substack.com/p/memory-primitives-the-infrastructure
- MindsDB v26 — https://mindsdb.com/blog/introducing-mindsdb-v26.0.0-with-improved-agents-and-knowledge-bases
- MindsHub rename — https://lablab.ai/tech/mindsdb
- Tiger Data Agentic Postgres — https://www.tigerdata.com/blog/postgres-for-agents
- Flock — https://duckdb.org/community_extensions/extensions/flockmtl.html
- StackQL — https://raw.githubusercontent.com/stackql/stackql/main/README.md
- IaSQL — https://github.com/alantech/iasql/
- SQLPage — https://postgresql.org/about/news/announcing-sqlpage-build-dynamic-web-applications-in-sql-2672
- PGlite v0.4 — https://electric-sql.com/blog/2026/03/25/announcing-pglite-v04
