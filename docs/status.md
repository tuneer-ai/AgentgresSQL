# Status: what 0.3.0-alpha covers

Mapped against the design packet's roadmap (doc 11). Tested on PGlite 0.5 (Postgres 18 in WASM) and PostgreSQL 16.

## Phase 1 — demo ✅
| Item | Status |
|---|---|
| PGlite + TypeScript executor | ✅ |
| SQL functions for models, tools, agents, policies | ✅ |
| Refund agent + fraud subagent + MCP payments tool | ✅ |
| Policy gate trigger (allowed / blocked / awaiting_approval), fail closed | ✅ |
| Approval pause (no lease held) and resume; deny; expiry via reaper | ✅ |
| Basic plan reuse: identical (normalized-goal hash) and closest (embedding cosine) | ✅ hashing-trick embeddings |
| Stub model swappable for Claude | ✅ `AnthropicModel` with retries on 429/529/5xx; mocked-API tests in the main suite, live tests in `test/live.test.ts` (run with a key) |
| Amazon Bedrock | ✅ `BedrockModel` (Converse API: Claude, Nova, Llama, Mistral and other tool-use models), AWS credential chain, `tool_choice` any/auto; tested with a fake client and the real AWS SDK over a stubbed HTTP handler; live tests in `test/live-bedrock.test.ts` (run with AWS credentials) |

## Phase 2 — open-source alpha
| Item | Status |
|---|---|
| Postgres support (same schema and SQL) | ✅ full suite passes on Postgres 16 |
| Tool adapters: SQL, HTTP, MCP | ✅ SQL, HTTP (templating, idempotency header, retries), MCP over stdio. MCP over streamable HTTP implemented, untested |
| Leases, heartbeats, reaper | ✅ |
| Idempotency keys; exactly-once retry after crash; uncertain-outcome handling for non-idempotent writes | ✅ |
| Replay in stub mode + diff | ✅ |
| Sandboxes: `shadow`, `stub`, tool mocks | ✅ (`fork` is Phase 4) |
| Budgets: per run (tree), per agent/tenant per period | ✅ |
| Eval datasets, deterministic scorers (exact, numeric, schema, sql, trajectory, policy, cost), eval gates on agent versions | ✅ |
| Policy tests, required before a new policy version activates | ✅ |
| CLI (`demo`, `migrate`, `executor`, `eval`, `test-policies`, `runs`, `sql`, `skill`, `tool`, `chat`, `serve`, `studio`, `export`, `import`, `memory`, `embeddings`, `grant`, `revoke`, `access`) | ✅ |
| npm package build | ✅ `npm run build` (not published) |
| CI workflow on PGlite + Postgres | ✅ written (`.github/workflows/ci.yml`); runs locally, not yet run on GitHub |
| Skills (Agent Skills format): import/export, attach, on-demand loading, skill-unlocked tools, skill-scoped policies, drafting skills from learned plans | ✅ (doc 15) |
| Examples: 3 agents | ✅ refund_agent, fraud_agent, triage_agent (+ hasty_refund_agent for policy demos) |

## 2.1 — agent loop
| Item | Status |
|---|---|
| Planning before acting (`plan_first`), skipped when memory holds an identical plan | ✅ `plan` steps |
| Self-check before answering (`self_check`, `max_checks`) with approve/revise | ✅ `check` steps |
| Context compaction (`compact_at_tokens`, `history_window`); summary pinned in later prompts, full history kept | ✅ `compaction` steps, `runs.summary_upto_seq` |
| Code tools in an isolated runtime | ✅ QuickJS (WASM): no fs/network/process, memory cap, timeout |
| Parallel tool calls within a turn | ✅ executed concurrently |
| Parallel subagents within a turn | ✅ all children start, parent resumes when all finish (`exec_yield_children`) |
| Live Claude path | ✅ written: `npm run test:live` and a CI `live` job gated on the `ANTHROPIC_API_KEY` secret. Not yet run from this environment (no key) |

## 2.2 — plans and checking
| Item | Status |
|---|---|
| To-do list the agent keeps current (`update_plan` built-in, gated, history kept as plan steps) | ✅ |
| Plan sign-off before acting (`plan_approval`), replanning from rejection feedback, `max_plan_revisions` | ✅ |
| Progress reviews on failure or every N turns (`review_on_error`, `review_every`), with revised plans | ✅ |
| Test-like output checks: SQL (read-only) and JavaScript (sandboxed), `max_revisions` | ✅ |
| Separate reviewer model for progress and final reviews (`reviewer_model`) | ✅ |

## 2.3 — native SQL
| Item | Status |
|---|---|
| Grammar: CREATE MODEL / TOOL / AGENT / POLICY, RUN AGENT, APPROVE / DENY (approval or plan), CANCEL, REPLAY, SHOW, ATTACH / DETACH SKILL, policy tests | ✅ parsed with DataFusion's DFParser (sqlparser-rs, PostgreSQL dialect) |
| Postgres wire-protocol proxy: rewrites simple and extended-protocol queries, passes everything else through, one upstream connection per client | ✅ tested with psql-style simple queries, prepared statements, transactions and errors |
| TLS (client↔proxy, proxy↔Postgres) | ✅ rustls; `--tls-cert/--tls-key/--require-tls`, `--upstream-tls require|verify-full` with `--upstream-ca` |
| Per-run executors (Lambda): `exec_claim_run`, `Executor.runOne` with a time budget, `drain`; tenant taken from the run so pooled connections need no session setting | ✅ |
| DataFusion queries over archived runs; WebAssembly parser for PGlite | ❌ next |

## 2.4 — writing tools
| Item | Status |
|---|---|
| Python code tools: Pyodide in a locked-down process (Node permission model, network and signals disabled, no JS bridge, kill on timeout) | ✅ escape attempts tested, including arbitrary JavaScript inside the sandbox process |
| `function` tools: AWS Lambda, signed HTTP endpoints, local commands (development); one request/response protocol; error classes and retries | ✅ |
| Tool folders and `agentsql tool init / test / dev / deploy`: placement (sandbox, Lambda, HTTP, local), tests where the tool runs, Lambda packaging for ARM64 and tagged deployment | ✅ Lambda deploy tested against a fake API, not a real account |
| Native SQL: `TARGET LAMBDA`, `TARGET COMMAND`, `TARGET HTTP` for functions, `language = python` | ✅ |
| Memory limit for the Python sandbox | ❌ time limit only |
| MCP server registry, secret references, draft tool versions and publish approval | ❌ next |

## Phase 3 — learning memory v1 ✅
| Item | Status |
|---|---|
| Plan DAG per run: turns (parallel calls), argument sources (request / earlier result path / literal), answer outcome | ✅ `memory.build_plan` |
| Normalization: entity values → placeholders in goals and scenarios | ✅ goals by regex; scenarios by placeholderize + database validation |
| Goal graphs: all paths for a goal merged, branch conditions read from observed results | ✅ numeric ranges, categorical values, empty results (`rows`) at the branch point |
| Gherkin extraction with a cheap model, in the background (events-first) | ✅ scope `extractor_model`; jobs leased and retried; validated before use; cost recorded |
| Identical / closest / structural matching | ✅ structural pools evidence across goals with the same tool flow |
| Scoring with time decay; lifecycle (candidate, active, promoted, retired) | ✅ `decay_days`; manual retirement sticks |
| Procedures (how a tool's arguments were filled in similar goals) | ✅ `memory.match_procedure` (derived from plans) |
| Facts with provenance, supersession and validity | ✅ from read-tool results (opt-in), from the extractor, or manual; PII and secrets refused |
| `forget_run`, `get_plan` | ✅ |
| `memory.stats` / `memory.stats_series` | ✅ reuse rate, success, model calls and cost per success by source and over time |
| Extraction eval set | ✅ 6 cases in `evals/extraction/cases.json`; `agentsql memory eval-extraction` |
| Reuse-rate and cost-per-success chart on a fixed workload | ✅ `npm run bench:memory` → [memory-benchmark.md](memory-benchmark.md) (scripted model; real-model run not done yet) |
| pgvector / model embeddings | ✅ executors embed facts, plans and messages with an embedding model (local by default; Ollama, OpenAI-compatible, Bedrock); pgvector when the database has it. Without a model, the 128-dim hashing embedding |
| Facts used by agents during runs | ✅ at the start of a run, what's known that bears on the task (agent option `context_graph`), and through SQL tools (Pingu's `recall`, `remember`, `explore_context`) |
| Log-mining agent for external events | ❌ |
| Memory as a separate service | ❌ Phase 5 |

## Conversations (3.1) ✅
| Item | Status |
|---|---|
| Threads and messages; delivery as answer / queued / new run; thread history in the prompt | ✅ |
| `ask_user` built-in: question posted to the thread, run parks without a lease, resumes on the answer | ✅ also for subagents; `answer_question` for runs without a thread |
| Live events over LISTEN/NOTIFY (message, step, run, delta) | ✅ PGlite and Postgres; `client.subscribe` |
| Streamed replies | ✅ Anthropic (`stream: true`) and Bedrock (`ConverseStream`), tested with recorded streams; batched NOTIFY, not stored |
| `agentsql chat` (terminal) and `agentsql chat --demo` | ✅ |
| HTTP gateway with Server-Sent Events (`agentsql serve`): the `/v1` REST API for conversations, answers and approvals | ✅ one bearer token, one tenant per gateway |
| REST endpoints beyond conversations (runs, files, memory, graph), OpenAPI spec, per-user identity in the gateway | ❌ next |
| Web chat page | ✅ in Studio |
| Per-user auth, waits for time/events, scheduled runs | ❌ |

## Access (3.2) ✅
| Item | Status |
|---|---|
| Owners, principals, `GRANT`/`REVOKE` with grant option and `CASCADE`, `WITH TOOLS` bundles | ✅ `agentsql.grant_privilege`, `revoke_privilege`; native statements in the proxy; `agentsql grant/revoke/access` |
| Caller rights in the gate, `RUN AS OWNER`, `APPROVE` / `APPROVE PLAN` | ✅ |
| Security mode per tenant (`open` by default, `enforced`) | ✅ `agentsql.set_security_mode` |
| Groups | The hook (`agentsql.principal_groups()`) is used by grants and by group memory; the directory that fills it is in the managed version |
| Sign-in per person, lockdown (database roles, row-level security), signed tool authorizations | ❌ managed version |

## Agents that make things
| Item | Status |
|---|---|
| Tools agents build (`build_tools`), skills they write (`write_skills`), agents they create (`create_agents`) | ✅ posted to the feed (`agentsql.feed_posts`), found with `search_feed` |
| Reviewing finished runs for something worth keeping | ✅ `agentsql.reuse_reviews`, run by the executor |
| Tool search for agents with many tools (`tool_search`) | ✅ |

## Studio
| Item | Status |
|---|---|
| Web console: chat, inbox (approvals, questions), feed, agents, tools, skills, runs, memory, context graph, evals, policies, SQL console, usage, templates, export/import | ✅ [studio.md](studio.md) |
| "A new version of Pingu is available": shipped templates compared with what's installed (`agentsql.bundle_installs`), one-click update on the model in use | ✅ |
| Previews of Word and PowerPoint files, media and PDFs; files served with byte ranges | ✅ |

## Context graph (docs/design/19-context-graph.md)
| Item | Status |
|---|---|
| Structural graph written by triggers: threads, runs, steps, tools, files, facts, agents; provenance and validity on every edge; as-of queries, `neighbors`, `path`, `lineage` | ✅ phase 1 |
| Entities resolved by embeddings (`same_as`), uncertain pairs checked by a model, `alias_entity` / `unalias_entity` | ✅ phase 2 |
| `memory.context`: what's known that bears on a question; given to runs at their start (`context_graph`); Pingu's `explore_context` | ✅ phase 2 |
| Decisions (actions, policy outcomes, approvals, answers, plan changes) with what informed them; `memory.why` | ✅ phase 3 |
| Background extraction of entities and relations from finished runs (`graph_extraction`), below full confidence | ✅ phase 3 |
| Studio: knowledge view by default, activity view, Why panel, starting page | ✅ |

## Corrections (docs/design/22-memory-corrections.md)

| Item | Status |
|---|---|
| Facts and text files built on a changed fact are marked, in lookups, SQL and Igloo | ✅ |
| Word, Excel and PDF files, learned plans | ❌ |
| Fading unused facts, summaries of what is known, a benchmark with many writers | ❌ next |

## Rules and proofs (docs/design/21-neurosymbolic-reasoning.md)

| Item | Status |
|---|---|
| Predicates, trust, freshness, tool results as facts, strict names | ✅ |
| Rules worked out in the database, with proofs, tests and `proven()` in policies | ✅ checked against a separate evaluator on random rule sets |
| `prove`, checked claims, marks and proofs in Igloo, a Rules page | ✅ |
| Suggested rules, tried on past facts, approved by a person | ✅ |
| Eval against Pingu without rules | 🟡 built (`bench/reasoning-eval.ts`), not run with a real model yet |
| Constraint solving and planning | ❌ separate design |

## Personal, group and shared memory
| Item | Status |
|---|---|
| Owners on facts and graph edges: a person, a group, or shared; every read is "shared, mine or my groups'" | ✅ |
| Supersession per owner; clashes shown and labelled, the more specific first | ✅ |
| Sharing step by step (`share_fact`, `share_edge`); Pingu's `remember` (personal by default), `share_memory` | ✅ |
| What extraction notices is the run invoker's; names visible only to those who see something about them | ✅ |
| An organization layer shared across agents' memory scopes | ❌ later |

## Connections (docs/connections.md)
| Item | Status |
|---|---|
| Studio Connections page: catalog of hosted MCP servers, search, categories, most used, custom MCP URLs | ✅ |
| OAuth sign-in (dynamic client registration, PKCE, single-use state, refresh), API tokens, open servers; Streamable HTTP and SSE | ✅ |
| Only what a connection's maker could share: its own MCP tools that target it; connecting needs `CREATE TOOL:mcp`; a connection is its maker's or an ADMIN's to change (enforced tenants) | ✅ |
| Credentials encrypted (AES-256-GCM) with a key outside the database (`AGENTSQL_SECRET_KEY` or a key file) | ✅ |
| A connection's tools registered as MCP tools with the server's input schema and read/write from its annotations; offered to the agents it's shared with and allowed by the gate | ✅ |
| Executors open connections from the database per tenant; expired tokens refreshed and saved | ✅ |
| Native SQL: `SHOW CONNECTIONS`, `SHOW CONNECTION`, `CREATE CONNECTION … FROM CATALOG / URL`, `ALTER CONNECTION … SHARE WITH`, `REFRESH CONNECTION`, `DROP CONNECTION`; CREATE and REFRESH carried out by Studio or an executor, sign-in at Studio's or the executor's callback; tokens only as `env:NAME` | ✅ |
| Pingu (`super_agent`) and `app_builder` always have every connection | ✅ |
| OAuth for services without dynamic client registration (your own client ID); per-person connections | ⬜ |

## Files
| Item | Status |
|---|---|
| A workspace per conversation; attachments under `uploads/` (never changed), everything agents make under `outputs/`, names that never overwrite an earlier message's file | ✅ Pingu |
| Images seen by the model: `view_image` (Pingu), and any tool result with `media_type` image/* and `image_base64`, sent as an image block (Anthropic, Bedrock Converse); the newest 3 per task | ✅ |
| Every agent introduces itself as Pingu (the agent's name is given as its role), never as the underlying model | ✅ |
| Large files in a file store: a folder or S3 (`AGENTSQL_FILE_STORE`), content-addressed; 1 GB a file, 10 GB a workspace | ✅ |

## Agentgres Apps, phase A (docs/design/18-apps.md)
| Item | Status |
|---|---|
| Entities: tables with row-level security from a definition (fixed types, checked conditions), versions that add columns | ✅ [apps.md](apps.md) |
| Entity tools run as `agentsql_app` for the run's caller and tenant; SQL tools bound to an entity, with `ensures` | ✅ |
| Actions: operations Agentgres writes the SQL for (insert, update, delete, get, list), `REQUIRES` and `APPROVAL` as policies | ✅ |
| Native SQL: `CREATE ENTITY`, `CREATE ACTION`, grants on entities | ✅ |
| Agents defining apps (`build_apps`: `define_entity`, `define_action`) | ✅ |
| Surfaces: specs over actions, checked on save; versions, pinning, drafts; `define_surface` for agents | ✅ phase B |
| Direct agents: actions called from a surface with no model, through the gate, as the viewer | ✅ phase B |
| Studio: Apps page (surfaces, entities), React renderer, surfaces inline in chat; native `CREATE/PIN/UNPIN/ACCEPT SURFACE` | ✅ phase B |
| Generic action blocks: `$viewer`, `$now`, `when` guards, `compute`, `search`, `near`, `claim`; computed columns, `min`/`max`; custom access for agent-made entities | ✅ |
| Automations: a row entering a state calls an action or connector (now or later, `then` chaining), as the person who changed it | ✅ |
| Connectors: external APIs as app actions; `define_connector` limited to administrator-allowed hosts and secrets | ✅ |
| Live screens (`/api/live`), `cards`, `steps`, `map`, `show_if`, `$here`, polled sources, inline asks, full-screen `#/app/<name>` | ✅ |
| Pingu builds apps (`build_apps`, build-app skill); four unrelated apps built by an agent in tests; Chicago ride demo | ✅ |
| Apps outside Studio (app shell, end-user sign-in, embeds) | ❌ phase B2 |
| Entities over existing tables, column migrations, `COMPENSATE WITH`, entities in the feed | ❌ later |

## Known limitations (alpha)
- **Skills:** bundled scripts are stored but not executed; skill versions are not eval-gated yet; learned skills use a template, not a model.
- **Grants are enforced in the functions and triggers, not by table privileges.** With `enforced` mode, every API path and the gate check grants, but any database user with table privileges could alter policies or disable triggers. Lockdown (least-privilege roles, RLS) is in the managed version.
- **Single tenant by default.** `tenant_id` is on every table and set from the session, but there are no RLS policies yet.
- **Policy versions aren't pinned per run.** Runs use current policy versions; each step records the policy versions that decided it.
- **Native SQL needs agentsql-proxy**; PGlite uses the functions.
- **Memory:** without an embedding model, goal similarity uses hashing-trick embeddings (word overlap, no synonyms). Branch conditions are the ranges the runs saw (e.g. `risk <= 0.05`), not the true threshold, until more runs or the extractor model's wording narrow them; conditions are only looked for at the branch point's own results. The extractor model has only been run with the scripted model here; score a real one with `agentsql memory eval-extraction` first.
- **Compaction estimates tokens** (≈4 chars/token) and doesn't verify summaries. Reviews use the agent's model unless `reviewer_model` is set.
- **Executors poll** (200 ms default). NOTIFY carries conversation events but doesn't wake executors yet.
- **No built-in timer tool** for agents (`exec_sleep` exists at the executor level).
- **Code tools:** JavaScript (QuickJS, in-process) and Python (Pyodide, separate locked-down process). Python installs the packages a task needs (pure-Python wheels from PyPI, pinned for the file libraries) before it locks down; packages with native code that Pyodide doesn't ship can't be installed. **Not yet:** `fork` sandboxes, container-job tools, judge scorers, online monitors, multi-tenant RLS, model gateway, Iceberg export (all Phase 4+).
- **Demo costs** come from a scripted model that estimates tokens from request size. They show relative effort, not real spend.
