# SQL reference (0.3.0-alpha)

Session settings: `agentsql.tenant_id` (default `default`) and `agentsql.principal` (default `current_user`).
Errors are raised as `AS###: message` (SQLSTATE P0001, hint = code).

## Catalog
| Function | Returns | Notes |
|---|---|---|
| `agentsql.create_model(name, provider, options jsonb, secret_ref)` | void | Upsert. `secret_ref` is `env:NAME` (like `env:ANTHROPIC_API_KEY`), read where the executor runs; anything else, such as the key itself, is refused (`AS100`), so secrets are never stored |
| `agentsql.create_tool(name, kind, params jsonb, description, body, target jsonb, options jsonb)` | version | kind `sql` \| `code` \| `function` \| `http` \| `mcp` \| `agent` (`function` needs exactly one target, AS104). params: `[{"name","type","required","description","enum"}]`. options: `side_effect` (`read`), `idempotency` (`none`/`key`/`natural`; `none`), `timeout_ms` (60000), `retry {max_attempts, base_ms, max_wait_ms}` (3, 200, 30000), `max_result_bytes` (default 32768, 0 = no limit), `select` (field paths to keep), `sandbox {language, timeout_ms, memory_mb, shadow_result}` (or `language`, `memory_mb` given flat), `headers`/`body`/`idempotency_arg`, and `cwd`/`env`/`inherit_env` for command targets (moved into the target). Unknown options fail with AS105. A `sql` body may also use `:run_id`, `:root_run_id`, `:step_id`, `:tenant_id` and `:invoker`, filled in from the calling run (not by the model) unless the tool declares a parameter of that name |
| `agentsql.create_agent(name, model, instructions, tools text[], output_schema jsonb, options jsonb)` | version | options: `memory_scope`, `memory_mode`, `memory_match`, `max_steps`, `max_depth`, `max_fanout`, `budget_usd`, `timeout`, `skills`, `require_eval {eval, op, threshold}`, and the loop options below. With an eval requirement, new versions are candidates |
| `agentsql.activate_agent_version(name, version)` | void | AS210 if the required eval has not passed for that version |
| `agentsql.create_policy(name, target jsonb, phase, check_sql, on_fail, options jsonb)` | version | target `{"kind":"agent"\|"tool"\|"skill"\|"all_agents","name"}`; phase `on_run_start` \| `before_tool` \| `before_output`; on_fail `deny` \| `require_approval` \| `warn`; options `phase_tool`, `message`, `approver_role`, `approval_ttl`, `priority`, `inherit`. AS300 compile error, AS212 policy tests fail |
| `agentsql.create_policy_test(policy, context jsonb, expected 'pass'\|'fail')` | uuid | context: `{"args":{...},"approval_granted":bool,"steps":[{"tool":...}]}` |
| `agentsql.test_policies(policy)` | jsonb | `{tests, failed, passed, failures}` |
| `agentsql.create_budget(name, scope_kind 'agent'\|'tenant', scope_value, limit_usd, period, on_exceed)` | void | Checked at run start |
| `agentsql.create_mock(tool, args_match jsonb, result jsonb, error jsonb, priority)` | uuid | Used in stub mode (JSON containment match) |
| `agentsql.start_thread(agent, title, options)` | uuid | Start a conversation thread; options are passed to each run it starts. `options.model` runs the conversation on that model instead of the agent's |
| `agentsql.set_thread_model(thread, model)` | void | The model a conversation's next runs use; NULL goes back to the agent's model |
| `agentsql.send_message(thread, text, options)` | jsonb | `{message_id, delivered: answer\|queued\|next_run\|new_run, run_id}`. `next_run`: the agent has `plan_approval`, so the message waits for a run of its own |
| `agentsql.thread_messages(thread, after_seq)` | table | seq, role (`user`/`agent`/`system`), content, run_id, meta, created_at, message_id |
| `agentsql.answer_question(run_id, text)` | boolean | Answer an `ask_user` question on a run without a thread |
| `agentsql.close_thread(thread)` | void | No more messages |
| `agentsql.thread_channel(thread)` | text | The thread's NOTIFY channel (`agentsql_thread_<id>`); all events also go to `agentsql_events` |
| `memory.create_scope(name, options jsonb)` | void | options: `promote_after` (1), `min_success` (0.6), `retire_below` (0.4), `min_similarity` (0.6), `structural_min_similarity` (0.3), `decay_days` (90), `extractor_model`, `facts` (false), `allow_pii` (false), `fact_ttl_days` |
| `memory.queue_extraction(scope)` | int | Queue extraction jobs for the scope's plans that only have template wording (learned before `extractor_model` was set, or whose job failed). Returns how many were queued. Running `memory.create_scope` again updates a scope's options |

### Policy expressions
Bind variables: `:run_id`, `:agent`, `:tool`, `:invoker`, `:sandbox_mode`, `:step_seq`, `:depth`, `:args`, `:output`, `:input`, and any tool parameter (`before_tool`) or output field (`before_output`) by name, typed from its schema.

Built-ins: `approval_granted()`, `step_exists(tool, predicate_sql)`, `step_count(tool)` (committed calls, plus `map_agent` items already let through), `spent_usd('run'|'root'|'agent_day')`, `contains_pii(text)`, `contains_secret(text)`, `run_depth()`, `tool_idempotent(tool)`.

Gate order: structural limits (tool allowed, arguments match the tool's parameters, depth, max_fanout subagents per turn; a `map_agent` call's items are each gated too, and started `max_fanout` at a time) → run budget → output schema (outputs) → policies by priority (own agent, tool, all-agents, and inherited ancestor-agent policies). First `deny` blocks; failing `require_approval` policies create approval requests; errors fail closed.

### Connections

| Table / function | What it is |
|---|---|
| `agentsql.connections` | name, connector, title, url, transport, auth (`none` / `token` / `oauth`), header, secret (ciphertext), status, error, tools text[], agents text[] (NULL: every agent). See [connections.md](connections.md) |
| `agentsql.connection_tools(tenant, agent)` → text[] | The tools an agent gets from connected services |
| `create_tool(…, options => '{"input_schema": {…}}')` | An `mcp` tool can keep a JSON Schema as its input (connections use the server's) |

### Bundles and updates

A bundle (`agentsql export` / `agentsql import`, Studio templates such as Pingu's) carries a `fingerprint` (sha256 of its content, without prose) and a `released` date. Every import records a row:

| Table | Columns | Notes |
|---|---|---|
| `agentsql.bundle_installs` | install_id, tenant_id, name, fingerprint, released, agents text[], installed_by, installed_at | One row per import. Studio compares the newest row for a template's main agent with the template's fingerprint; when they differ, it shows *A new version of Pingu is available* and **Update Pingu** re-imports the template on the agent's current model |

## Running
| Function | Notes |
|---|---|
| `agentsql.run_agent(agent, input jsonb, options jsonb)` → uuid | options: `sandbox` (`live`/`shadow`/`stub`), `memory`, `mocks`, `budget_usd`, `priority`, `idempotency_key`, `tags`, `agent_version`, `model` (a registered model other than the agent's; with security on, the caller needs USE on it, else AS450; an unknown model is AS101) |
| `agentsql.get_run(run_id)` → jsonb | Run + steps + approvals + child run ids |
| `agentsql.run_status(run_id)` → text | The run's status, for whoever may see the run |
| `agentsql.decide_approval(approval_id, 'approve'\|'deny', reason, decided_by)` | Re-runs the gate for the step |
| `agentsql.cancel_run(run_id, cascade, reason)` | Cancels the tree; expires its pending approvals |
| `agentsql.record_outcome(run_id, success, score, feedback)` | Feeds memory scores when `success` is given; `success` NULL records a note only |
| `agentsql.replay_run(run_id, overrides jsonb)` → uuid | Stub mode by default; overrides `model`, `agent_version`, `sandbox` |
| `agentsql.replay_diff(replay_run_id)` → jsonb | `{same_trajectory, original_cost, replay_cost, steps[]}` |

Views: `agentsql.v_runs`, `agentsql.v_approvals_pending`, `agentsql.v_failures`.

## Executor functions (used by the runtime)
`exec_claim_run(executor, run_id, lease_seconds)` claims one specific runnable run; it's for executors started per run, such as AWS Lambda. It returns no row if the run isn't runnable or is already held.

`exec_claim_runs`, `exec_heartbeat`, `exec_context`, `exec_defer`, `exec_take_messages`, `exec_ask_user`, `exec_yield_user`, `exec_recheck_step`, `exec_usable_tools`, `exec_build_tool`, `exec_search_feed`, `exec_write_skill`, `exec_create_agent`, `exec_set_plan`, `exec_propose_steps`, `exec_start_step`, `exec_complete_step`, `exec_fail_step`, `exec_record_model_call`, `exec_spawn_children(step, executor, children, join_mode, yield)`, `exec_yield_children`, `exec_map_source`, `exec_map_prepare(step, executor, inputs)`, `exec_map_step` (map_agent), `exec_note(run, executor, kind, text, meta)` (plan/check/compaction/note steps), `exec_compact(run, executor, summary, upto_seq)`, `exec_output_check(run, executor, check_sql, output)`, `exec_yield_wait`, `exec_sleep`, `exec_yield`, `exec_propose_output`, `exec_commit_output`, `exec_finish`, `exec_reap`. All except `exec_claim_run`, `exec_claim_runs` and `exec_reap` are fenced on the run lease (AS500).

### Agent loop options (`create_agent` options jsonb)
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
| `reviewer_model` | null | Model row used for progress and final reviews |
| `ask_user` | false | The `ask_user` built-in outside conversation threads (answer with `answer_question`) |
| `max_repeated_failures` | 3 | Block a tool after this many identical failures in a row; `0` turns it off |
| `tool_search`, `tool_search_threshold`, `tool_search_core` | `auto`, 15, [] | Send only some tools and let the model find the rest with `search_tools`; `always` or `off` |
| `build_tools`, `max_built_tools`, `max_built_tool_bytes` | false, 20, 20000 | The `build_tool` built-in: sandboxed code tools posted to the feed |
| `write_skills`, `max_written_skills`, `max_written_skill_bytes` | false, 20, 20000 | The `write_skill` built-in |
| `create_agents`, `max_created_agents`, `max_created_agent_bytes` | false, 10, 20000 | The `create_agent` built-in |
| `review_for_reuse` | true | With any of the three above: review a succeeded run for something worth keeping (`agentsql.reuse_reviews`) |

Step kinds: `tool`, `subagent`, `output`, `note`, `plan`, `check`, `compaction`, `message` (a user message taken by a running conversation run). Tool kinds: `sql`, `http`, `mcp`, `agent`, `function`, `code` (JavaScript in QuickJS or Python in Pyodide; `sandbox: {language, timeout_ms, memory_mb}`). Runs carry `summary` and `summary_upto_seq`.

## Memory
| Function | Notes |
|---|---|
| `memory.match_plan(goal, scope, mode, min_success, k, min_similarity, run_id)` | mode `identical` \| `closest` \| `structural` \| `identical_then_closest` \| `auto`. Rows: plan_id, match_kind, similarity, score, uses, plan, gherkin, graph (the goal's merged graph), structure_sig |
| `memory.match_procedure(tool, context, scope, k)` | How the tool was used in similar goals: args (sources), after_tool, uses, success_rate, similarity, example_goal |
| `memory.get_plan(plan_id)` → jsonb | Plan, stats, Gherkin and goal graph, without storage details |
| `memory.extract_run(run_id)` | Runs automatically when a live run with a memory scope finishes |
| `memory.build_plan(run_id)` | The plan graph of a run (plan, node_steps), without storing it |
| `memory.record_feedback(run_id, success)` | Rescores plans built from that run |
| `memory.promote_plan(plan_id)` / `memory.retire_plan(plan_id)` | Lifecycle overrides (a manual retirement sticks) |
| `memory.forget_run(run_id)` → jsonb | Deletes the run's provenance, facts and extraction jobs, and plans left with no evidence |
| `memory.upsert_fact(scope, subject, predicate, object, confidence, source, run, step, tenant, owner)` → uuid | A different value for the same subject and predicate (matched however they're written: `memory.entity_key`) and owner supersedes the current one. With an owner, the fact is that person's alone (MEM202 unless it's you, an executor for the run's invoker, or an ADMIN). MEM201 for personal data or secrets |
| `memory.query_facts(scope, subject, predicate, as_of)` | Current facts, or as of a time |
| `memory.claim_extraction(worker, lease_s)` / `memory.apply_extraction(job, worker, result, cost)` / `memory.fail_extraction(...)` | The extraction worker's protocol (the executor runs it) |
| `memory.stats(scope)` | Plans by status, branching goals, reuse rate, runs, success rate, model calls and cost per success by plan source, extraction jobs, facts |
| `memory.stats_series(scope, batch)` | Per batch of finished runs: reuse_rate, success_rate, cost_per_success, avg_model_calls, avg_steps |
| `memory.scope_runs(scope)` | Finished runs of the scope's agents: status, plan_source, cost, steps, model calls |
| `memory.embedding_status()` | Per model and kind (`fact`, `plan`, `message`, `feed`): items embedded and dimensions |
| `memory.pgvector()` → boolean | Whether the database has pgvector (otherwise search runs in plain SQL) |
| `memory.nearest(tenant, kind, model, vector, k, min_similarity)` | The closest embedded items: ref_id, similarity. For SQL tools that search by meaning (`:embed_<param>`, `:embed_model`) |

## Context graph
What agents did and learned, connected ([design](design/19-context-graph.md)). Triggers write nodes and edges as runs,
steps, facts, feed posts and workspace files are recorded; queries see the caller's tenant and the runs they may see.

| Function | Notes |
|---|---|
| `memory.graph_node(kind, ref)` → uuid | A node by kind (`thread`, `run`, `step`, `tool`, `skill`, `agent`, `file`, `fact`, `entity`) and reference: a run_id, a tool's name, an entity's name, `workspace_id:path` for a file |
| `memory.graph_search(text, kinds, limit)` | Nodes whose name matches, exact entity matches first: node_id, kind, ref, name, props, degree |
| `memory.neighbors(node, depth, rels, direction, at, limit, except)` | Breadth-first, up to 4 hops: depth, the edge (rel, src, dst, confidence, source_run_id, source_step_id, valid_from, valid_to) and the node it reaches. Edges holding now, or at `at`. Tools, skills and agents aren't walked through unless the walk starts there |
| `memory.path(from, to, max)` | The shortest path (up to 6 hops), one row per edge |
| `memory.lineage(node, max)` | Where a node came from: the steps that wrote or asserted it, their runs, parent runs and conversations; for an entity, its facts; for a decision, its step and what informed it |
| `memory.graph_view(node, depth, at, limit)` | The knowledge view around a node: entities and how they relate, files, runs (steps folded in), conversations; rows like `neighbors`, with `noticed` for what extraction noticed. Center it with `memory.view_center(node)` |
| `memory.graph_overview(limit)` | Where to start: the most connected entities, the latest facts, the latest files |
| `memory.node_label(node)` | A node's name for people: a run by its goal, a conversation by its title |
| `memory.share_fact(fact, run, to)` / `memory.share_edge(edge, run, to)` | Share a person's (or a group's) fact or noticed link with a group they're in (`to`), or everyone (`to` NULL): its owner or a member, an executor for their run, or an ADMIN |
| `memory.sees(owner, viewer, tenant)` / `memory.viewer_groups(tenant, viewer)` / `memory.owner_label(owner, viewer)` | Whether a viewer sees an owner's fact or edge (shared, theirs, or a group's they're in); their groups (from `agentsql.principal_groups`, once per transaction); "everyone", "you" or the group |
| `memory.viewer(p)` / `memory.require_owner(owner, run)` | Who is looking; who may keep a fact as a person's or group's |
| `memory.why(node, limit)` | Why a step, file, fact, run or decision came about: each decision behind it (decision, what, decided_by, made_at) with what informed it (informed_by, informed_kind, seq, detail: the goal or a result excerpt), and the proof a policy asked for |
| `memory.graph_decide(step)` / `memory.graph_backfill_decisions()` | Record a step's decisions (a policy's outcome, an action, a delegation, the answer, a plan change, the person's answer); triggers call it. The backfill adds those recorded before |
| `memory.graph_extractions` / `claim_graph_extraction` / `apply_graph_extraction` / `fail_graph_extraction` | Background extraction (agent option `graph_extraction`): one job per succeeded run, its status and `found`; the worker's protocol (the executor runs it) |
| `memory.graph_backfill()` → jsonb | Adds what was recorded before the graph existed (runs automatically once on upgrade) |
| `memory.entity_key(text)` | An entity's key: lower case, punctuation and spacing collapsed |
| `memory.context(question, vector, model, scope, k, hops, budget, tenant)` | What is known that bears on a question: line ("subject — predicate: object (since date)"), score, fact_id, entity, hops, source_run_id, valid_from; best first. Seeds by name, distinctive words and (with a vector) meaning; walks up to `hops` (≤3) between entities |
| `memory.alias_entity(a, b, scope)` / `memory.unalias_entity(a, b, scope)` | Two entity names are one thing (`same_as`, confidence 1) / are not, for good. With a scope, its rules treat them as one too |
| `memory.resolve_entity(node, model)` | Links an entity to near-identical ones (similarity ≥ `agentsql.graph_same_as`, default 0.93) and queues checks for close ones (≥ `agentsql.graph_ask_from`, 0.85); called when its embedding is stored |
| `memory.entity_checks` / `claim_entity_check` / `apply_entity_check` / `fail_entity_check` | Close pairs waiting for a model's verdict (`pending`, `running`, `same`, `different`, `failed`) and the worker's protocol (the executor runs it) |

Relations: `in_thread`, `subrun_of`, `step_of`, `called`, `delegated_to`, `wrote`, `attached_to`, `asserted`, `about`,
`made`, `reused`, `same_as`, `decided`, `informed_by`, `mentions`, each fact's predicate, and the relations extraction noticed (`props.method = 'extraction'`) (subject → object, while the fact holds).

## Rules and proofs

What [the statements](native-sql.md#predicates-rules-and-proofs) become. Changing anything takes `ALTER` on the scope, and asking takes `READ`.

| Function | What it does |
|---|---|
| `memory.create_predicate(scope, name, def jsonb)` / `memory.drop_predicate(scope, name)` | Declare what rules can use: `subject`, `object`, `check`, `many`, `inverse_of`, `fresh_for`, `closed_when`, `also_called`, `description` |
| `memory.create_rule(scope, name, rule)` → version / `memory.drop_rule(scope, name)` | A rule; a new version is saved only when the scope's tests pass |
| `memory.add_rule_test(scope, rule, given, expect)` / `memory.drop_rule_test(scope, rule, given, expect)` / `memory.test_rules(scope, rule)` | A rule's tests |
| `memory.decide_rule(scope, name, approve, reason)` → status | A person's decision on a suggested rule |
| `memory.map_tool(scope, tool, subject, fields jsonb)` / `memory.unmap_tool(scope, tool)` | Save a reading tool's results as verified facts |
| `memory.confirm_fact(fact_id)` / `memory.retract_fact(fact_id)` | A person vouches for a fact / it no longer holds (a verified one needs `ALTER`) |
| `memory.prove(scope, predicate, subject, object, trust)` | One row for each answer: claim, verdict, trust, confidence, proof or what is missing, and the kept proof's id |
| `memory.show_proof(proof_id)`, `memory.show_predicates(scope)`, `memory.show_rules(scope)`, `memory.show_mappings(scope)`, `memory.show_problems(scope)` | Looking around |
| `agentsql.proven(predicate, subject, object, trust)` → boolean | In a policy with `rule_scope` |

`memory.show_outdated(scope)` lists facts and files built on something that changed, and `memory.confirm_file(id)` keeps a file as it is.

Kept proofs are in `memory.proofs` (claim, verdict, trust, `tree` jsonb, run and step).

## Feed and reuse reviews
| Object | Notes |
|---|---|
| `agentsql.feed_posts`, `agentsql.feed_uses` | What agents made (kind `tool`, `skill` or `agent`) and every later use: run, agent, goal, args, ok |
| `agentsql.feed_search(tenant, query, query_vector, model, kind, limit)` → jsonb | Posts ranked by meaning (or words), with their last uses; what `search_feed` returns. Limit 1–10, default 5 |
| `agentsql.reuse_reviews` | One row per reviewed run: status (`pending`, `running`, `made`, `nothing`, `failed`), decision, made, error, cost_usd |
| `agentsql.claim_reuse_review` / `apply_reuse_review` / `fail_reuse_review` | The review worker's protocol (the executor runs it) |

## Python packages and tool drafts
| Object | Notes |
|---|---|
| `agentsql.allow_python_package(name)` → text / `disallow_python_package(name)` → boolean | ADMIN-only (anyone in an open tenant). The tenant's list of packages code tools may load in the sandbox; names normalized (PEP 503) |
| `agentsql.python_packages_allowed(tenant default current)` → text[] | The list; the executor checks it before every call of a tool with packages |
| `agentsql.python_packages` | The list's table: tenant, name, allowed_by |
| `agentsql.tool_drafts` | Tools agents wrote whose packages weren't on the list: status `pending`, `approved`, `denied`, `expired`, `replaced`, `deployed`; code, packages, `not_allowed`, approval, target, resolved package versions |
| `agentsql.tool_draft(name or draft_id)` → tool_drafts | ADMIN-only: the latest draft of that name, for deploying |
| `agentsql.register_tool_draft(draft_id, target, resolved default null, timeout_ms default 30000)` → int | ADMIN-only, approved drafts only: registers the deployed function as the agent's tool (built_by_agent) and posts it to the feed. Used by `agentsql tool deploy-draft` |
| approvals with `policy_name = 'tool_draft'` | Only an ADMIN decides them; deciding updates the draft and nothing in the run. Not expired when the run is cancelled or times out; expire after 30 days |

## Skills
| Function | Notes |
|---|---|
| `agentsql.create_skill(name, description, body, options jsonb)` → version | options: `files {path: text}`, `tools` (allowed-tools: unlocked once loaded), `frontmatter`, `status` (`active`/`draft`), `source`. Name: 1–64 lowercase letters, digits, hyphens (AS103) |
| `agentsql.publish_skill(name, version)` | Makes a version (e.g. a draft) current and active |
| `agentsql.retire_skill(name)` | Current version stops being loadable |
| `agentsql.attach_skill(agent, skill)` / `detach_skill` | Updates the agent's current version. Or pass `"skills": [...]` to `create_agent` |
| `agentsql.get_skill(name, version)` → jsonb | Current active version by default; any version (including drafts) when given |
| `agentsql.skill_file(name, path)` → text | A bundled file of the current version |
| `agentsql.export_skill(name, version)` → jsonb | Everything needed to write a SKILL.md folder |
| `agentsql.loaded_skills(run_id)` → text[] | Skills loaded in a run |
| `memory.draft_skill_from_plan(plan_id, skill_name)` → version | Draft skill from a learned plan (status `draft`) |

Built-in tools offered to agents with skills: `load_skill(name)`, `read_skill_file(name, path)`. Policies may target `{"kind":"skill","name":...}`; they apply once the skill is loaded in the run.

## Evals
`agentsql.create_dataset`, `agentsql.add_case(dataset, input, expected, options{expected_trajectory, expected_policy, mocks, tags, weight})`, `agentsql.dataset_from_runs(dataset, filter_sql)`, `agentsql.create_scorer(name, kind, spec)` (kinds `exact`, `numeric`, `schema`, `sql`, `trajectory`, `policy`, `cost`), `agentsql.create_eval(name, agent, dataset, scorers, threshold, aggregate, settings)`, `agentsql.eval_start` / `eval_record_case` / `eval_finish` (used by the runner), `agentsql.score_sql(expr, output, expected, run_id)` (needs CREATE TOOL:sql when checks are on), `agentsql.score_scorer(scorer, output, expected, run_id)` (runs a saved sql scorer), `agentsql.eval_report(eval_run_id)`.

## Access (principals and grants)
See [design/16-grants.md](design/16-grants.md) and the README's *Access* section.

| Function | Purpose |
|---|---|
| `agentsql.security_mode()` / `agentsql.set_security_mode('open' \| 'enforced')` | `open` (default) records owners and grants and refuses nothing; switching to `enforced` makes the caller ADMIN, gives unowned objects to the caller and records each agent's grants. Only an ADMIN can switch back |
| `agentsql.principal()` | Who is calling: the asserted `agentsql.principal` setting if allowed (`open` mode, or an ADMIN session), else the mapped role, else `current_user` |
| `agentsql.create_principal(name, kind 'user'\|'service', pg_role)` | Add a principal; `pg_role` maps a database role to it (ADMIN only) |
| `agentsql.grant_privilege(privileges[], object_kind, object_name, grantee, grant_option, with_tools)` → int | Grant; needs ownership, `MANAGE`, or the privilege `WITH GRANT OPTION`. `with_tools` on an agent also grants what it uses, as one bundle |
| `agentsql.revoke_privilege(privileges[], object_kind, object_name, grantee, cascade, with_tools)` → int | Revoke; `AS451` if others hold grants through it, unless `cascade` |
| `agentsql.alter_owner(object_kind, object_name, new_owner)` | Hand an object to someone else (ADMIN, when checks are on) |
| `agentsql.set_agent_budget(agent, usd)` | `ALTER AGENT … SET BUDGET n \| NONE`: a new version with only the per-run budget changed (`NULL` for no limit); needs `ALTER`; template and bundle updates keep it |
| `agentsql.set_run_as(agent, 'caller' \| 'owner')` | `owner` checks only the agent's grants; needs `RUN AS OWNER` (granted by an ADMIN) |
| `agentsql.has_privilege(tenant, principal, kind, name, privilege, grant_option)` → boolean | The check every entry point uses |

**Reading.** `get_run` shows everything to whoever started the run (or its root), and to holders of `VIEW TRACE` on the root's agent; `VIEW SUMMARY` or `OPERATE` gives the run without step arguments, results, thoughts or errors. `thread_messages` needs the thread's starter or `VIEW TRACE`; memory functions need `READ` on the scope (`upsert_fact`: `WRITE`), except for the run's own agent; `eval_report` needs `VIEW` on the eval; replay needs `OPERATE` and `VIEW TRACE`.

**Writing.** Answering a run's question, or adding to a conversation while its run is going, is for the run's starter (or an ADMIN). Running a non-current version needs `ALTER`. So do run options that widen a run (a bigger budget or more memory access); another model needs `USE` on it, and `replay_of` needs `VIEW TRACE`. Mocks need `ALTER` on the tool. Budgets need `MANAGE` on the agent, or `ADMIN` for the tenant, for both the old and the new scope. A skill's tools need `EXECUTE WITH GRANT OPTION`. An agent tool's target needs `INVOKE WITH GRANT OPTION`. SQL checks in an agent need `CREATE TOOL:sql`. Policy checks, policy tests, output checks and SQL scorers run read-only.

**Exports carry no grants or owners.** An exported agent (`agentsql export`) is a definition; who may use it belongs to the database it's imported into, where the importer owns it.
| `agentsql.show_grants_for(principal)`, `agentsql.show_grants_on(kind, name)` | What a principal holds and through what (yourself, or ADMIN); who holds what on an object (owner, MANAGE or ADMIN) |
| `agentsql.stale_bundles(agent)` | Grants made `WITH TOOLS` that no longer match their agent: what's missing and what's extra. Granting `WITH TOOLS` again (same grantor) refreshes the bundle; saving the agent also raises a notice |
| `agentsql.run_access(run)`, `agentsql.my_approvals(run)` | How much of a run the caller may see (`trace`, `summary` or none); the pending approvals they may decide or follow |

Object kinds and privileges: `tenant` (`ADMIN`, `CREATE AGENT`, `CREATE TOOL` or `CREATE TOOL:<kind>`, `CREATE SKILL`, `CREATE POLICY`, `CREATE MODEL`, `CREATE MEMORY SCOPE`, `CREATE EVAL`), `agent` (`INVOKE`, `VIEW SUMMARY`, `VIEW TRACE`, `OPERATE`, `APPROVE PLAN`, `RUN AS OWNER`), `tool` (`EXECUTE`), `skill` and `model` (`USE`), `memory_scope` (`READ`, `WRITE`), `policy` (`APPROVE`), `eval` (`RUN`, `VIEW`), `dataset` and `scorer` (`VIEW`); every kind except `tenant` also has `ALTER`, `DROP`, `MANAGE` and `ALL`. Grant on a name, or on `*` for every object of that kind (ADMIN only). Grantees are principals, `agent:<name>` and `PUBLIC`. Groups, directory sync and `IMPERSONATE` come with agentsql-managed, through the `agentsql.principal_groups()` and `agentsql.can_act_as()` hooks.

## Error codes
AS001 bad step insert · AS002 illegal transition · AS100 bad option · AS101 not found · AS103 bad tool definition · AS104 function tool needs exactly one target · AS105 unknown or misplaced tool option · AS210 eval gate failed · AS212 policy tests failed · AS300 policy compile error · AS320 approval not found/decided · AS403 fan-out exceeded · AS450 permission denied · AS451 revoke has dependent grants (use CASCADE) · AS500 lease lost · AS501 uncertain outcome (non-idempotent write after crash) · AS700 stub miss · MEM101 extraction job not held by this worker · MEM102 memory scope has no extractor_model · MEM201 fact contains personal data or a secret
