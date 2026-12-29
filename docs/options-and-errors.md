# Options, expressions and errors

What goes inside the statements: agent options (`CREATE AGENT … WITH (…)`), the expressions a policy's `CHECK` can use, and the error codes Agentgres raises. The statements themselves are in [Statements](native-sql.md).

## Session settings

`SET agentsql.tenant_id = 'acme'` (default `default`) and `SET agentsql.principal = 'alice@acme.com'` (default `current_user`) choose whose agents you see and who you act as. `SHOW CURRENT PRINCIPAL` shows who you are.

## Agent options

Set with `CREATE AGENT … WITH (key = value, …)`, alongside `memory_scope`, `memory_mode`, `max_steps`, `max_depth`, `max_fanout`, `budget_usd`, `timeout`, `skills` and `require_eval = JSON '{"eval": …, "threshold": …}'`.

| Key | Default | Effect |
|---|---|---|
| `plan_first` | false | Plan before the first action; reuse an identical memory plan instead of calling the model |
| `self_check`, `max_checks` | false, 1 | Review the final answer before proposing it; `revise` sends the model back to work |
| `compact_at_tokens` | 60% of model `context_window`, else 60000 | Summarize older turns when the estimated prompt passes this size |
| `history_window` | 4 | Recent turns kept verbatim when compacting |
| `todo` | false | Keep a to-do list with the `update_plan` built-in (implied by `plan_first` and `plan_approval`) |
| `max_map_items`, `map_stagger_ms` | 100 (at most 1000), 3000 | `map_agent` (offered to agents with agent tools): most items in one call, and how long the first item starts alone so the others can reuse its prompt cache (0 starts them together) |
| `plan_approval`, `plan_approver_role`, `plan_approval_ttl`, `max_plan_revisions` | false, null, 7 days, 3 | Plan waits for sign-off before any action; `'new_only'` skips sign-off for remembered plans. A request that needs no tools gets no plan; tool calls are blocked until a plan is committed |
| `review_on_error`, `review_every`, `max_progress_reviews` | false, 0, 5 | Mid-run progress reviews (`continue`/`adjust`) |
| `checks`, `max_revisions` | [], 2 | Output checks: `{name, sql}` (boolean over `:output`, `:input`, read-only) or `{name, code}` (JS with `output`, `input`, `results`) |
| `check_visuals`, `max_visual_revisions` | true, 2 | The answer's ```` ```chart ````, ```` ```dashboard ````, ```` ```whiteboard ```` and ```` ```mermaid ```` blocks must draw (Mermaid diagrams with Mermaid's own parser): a broken one goes back to the agent as a `visual_blocks` check with the error and a hint. After `max_visual_revisions` tries the answer is accepted anyway (the chat shows what can't be drawn); the run never fails for it |
| `prove` | true | The `prove` built-in, offered when the agent's memory scope declares predicates: ask whether something [follows from the facts](features/reasoning.md) |
| `check_claims` | false | The answer lists its statements about the scope's predicates, and each is checked before it goes out. A contradicted one goes back to the agent, up to `max_revisions` times; the others are marked. `'strict'` sends back everything that isn't proven, and fails the run if it stays that way |
| `propose_rules` | false | The `propose_rule` built-in, and suggestions for statements that keep coming up unproven. A person approves each rule |
| `reviewer_model` | null | Model row used for progress and final reviews |
| `ask_user` | false | The `ask_user` built-in outside conversation threads (answer with `ANSWER RUN … WITH …`) |
| `max_repeated_failures` | 3 | Block a tool after this many identical failures in a row; `0` turns it off |
| `tool_search`, `tool_search_threshold`, `tool_search_core` | `auto`, 15, [] | Send only some tools and let the model find the rest with `search_tools`; `always` or `off` |
| `build_tools`, `max_built_tools`, `max_built_tool_bytes` | false, 20, 20000 | The `build_tool` built-in: sandboxed code tools posted to the feed |
| `write_skills`, `max_written_skills`, `max_written_skill_bytes` | false, 20, 20000 | The `write_skill` built-in |
| `create_agents`, `max_created_agents`, `max_created_agent_bytes` | false, 10, 20000 | The `create_agent` built-in |
| `review_for_reuse` | true | With any of the three above: review a succeeded run for something worth keeping (`agentsql.reuse_reviews`) |

Step kinds: `tool`, `subagent`, `output`, `note`, `plan`, `check`, `compaction`, `message` (a user message taken by a running conversation run). Tool kinds: `sql`, `http`, `mcp`, `agent`, `function`, `code` (JavaScript in QuickJS or Python in Pyodide; `sandbox: {language, timeout_ms, memory_mb}`). Runs carry `summary` and `summary_upto_seq`.

## Policy expressions

Bind variables: `:run_id`, `:agent`, `:tool`, `:invoker`, `:sandbox_mode`, `:step_seq`, `:depth`, `:args`, `:output`, `:input`, and any tool parameter (`before_tool`) or output field (`before_output`) by name, typed from its schema.

Built-ins: `approval_granted()`, `step_exists(tool, predicate_sql)`, `step_count(tool)` (committed calls, plus `map_agent` items already let through), `spent_usd('run'|'root'|'agent_day')`, `contains_pii(text)`, `contains_secret(text)`, `run_depth()`, `tool_idempotent(tool)`, and in a policy with `USING RULES IN scope`: `proven(predicate, subject [, object] [, trust])`. `trust` is `verified` (the default), `stated` or `inferred`. Only what everyone may see counts. `NOT proven(…)` is refused: not proven isn't the same as false. In a policy test, `"facts"` in the context holds the facts to reason from.

## Memory scope options for rules

Set with `CREATE OR REPLACE MEMORY SCOPE … WITH (…)`. Past a limit, the scope's rules stop: nothing counts as proven, and policies that ask deny.

| Key | Default | Effect |
|---|---|---|
| `max_derived` | 100000 | Most facts and conclusions |
| `max_rule_rounds` | 200 | Most rounds of applying the rules, which is about the longest chain |
| `max_rule_seconds` | 5 | Longest time working them out, checked between rules |

Gate order: structural limits (tool allowed, arguments match the tool's parameters, depth, max_fanout subagents per turn; a `map_agent` call's items are each gated too, and started `max_fanout` at a time) → run budget → output schema (outputs) → policies by priority (own agent, tool, all-agents, and inherited ancestor-agent policies). First `deny` blocks; failing `require_approval` policies create approval requests; errors fail closed.

## Error codes

Errors are raised as `AS###: message` (SQLSTATE `P0001`, with the code as the hint).

AS001 bad step insert · AS002 illegal transition · AS100 bad option · AS101 not found · AS103 bad tool definition · AS104 function tool needs exactly one target · AS105 unknown or misplaced tool option · AS210 eval gate failed · AS212 policy tests failed · AS300 policy compile error · AS320 approval not found/decided · AS403 fan-out exceeded · AS450 permission denied · AS451 revoke has dependent grants (use CASCADE) · AS500 lease lost · AS501 uncertain outcome (non-idempotent write after crash) · AS700 stub miss · MEM101 extraction job not held by this worker · MEM102 memory scope has no extractor_model · MEM201 fact contains personal data or a secret · MEM203 no such fact or file of yours · MEM204 `because` names a fact that wasn't looked up · MEM301 value a predicate doesn't allow · MEM302 unknown predicate, rule or test · MEM303 only a person may do this · MEM304 bad predicate declaration or name · MEM305 in use, or would break a rule · MEM306 bad tool mapping · MEM310 rule can't be read · MEM311 rule doesn't fit the predicates · MEM312 `not` without `CLOSED WHEN`, or nested · MEM313 a test fails · MEM314 rule already suggested or turned down · MEM320 a scope's rules can't run · MEM321 `proven()` without `USING RULES IN` · MEM322 `NOT proven(…)`
