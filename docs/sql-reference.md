# SQL reference (0.3.0-alpha)

Session settings: `agentsql.tenant_id` (default `default`) and `agentsql.principal` (default `current_user`).
Errors are raised as `AS###: message` (SQLSTATE P0001, hint = code).

## Catalog
| Function | Returns | Notes |
|---|---|---|
| `agentsql.create_model(name, provider, options jsonb, secret_ref)` | void | Upsert. `secret_ref` like `env:ANTHROPIC_API_KEY`; secrets are never stored |
| `agentsql.create_tool(name, kind, params jsonb, description, body, target jsonb, options jsonb)` | version | kind `sql` \| `mcp` \| `http` \| `agent`. params: `[{"name","type","required","description","enum"}]`. options: `side_effect`, `idempotency` (`none`/`key`/`natural`), `timeout_ms`, `retry {max_attempts, base_ms, max_wait_ms}`, `max_result_bytes` (default 32768, 0 = no limit), `select` (field paths to keep), `sandbox {language, timeout_ms, memory_mb, shadow_result}` (or `language`, `memory_mb` given flat), `headers`/`body`/`idempotency_arg`, and `cwd`/`env`/`inherit_env` for command targets (moved into the target). Unknown options fail with AS105. A `sql` body may also use `:run_id`, `:root_run_id`, `:step_id`, `:tenant_id` and `:invoker`, filled in from the calling run (not by the model) unless the tool declares a parameter of that name |
| `agentsql.create_agent(name, model, instructions, tools text[], output_schema jsonb, options jsonb)` | version | options: `memory_scope`, `memory_mode`, `max_steps`, `max_depth`, `max_fanout`, `budget_usd`, `timeout`, `require_eval {eval, op, threshold}`. With an eval requirement, new versions are candidates |
| `agentsql.activate_agent_version(name, version)` | void | AS210 if the required eval has not passed for that version |
| `agentsql.create_policy(name, target jsonb, phase, check_sql, on_fail, options jsonb)` | version | target `{"kind":"agent"\|"tool"\|"all_agents","name"}`; phase `on_run_start` \| `before_tool` \| `before_output`; on_fail `deny` \| `require_approval` \| `warn`; options `phase_tool`, `message`, `approver_role`, `approval_ttl`, `priority`, `inherit`. AS300 compile error, AS212 policy tests fail |
| `agentsql.create_policy_test(policy, context jsonb, expected 'pass'\|'fail')` | uuid | context: `{"args":{...},"approval_granted":bool,"steps":[{"tool":...}]}` |
| `agentsql.test_policies(policy)` | jsonb | `{tests, failed, passed, failures}` |
| `agentsql.create_budget(name, scope_kind 'agent'\|'tenant', scope_value, limit_usd, period, on_exceed)` | void | Checked at run start |
| `agentsql.create_mock(tool, args_match jsonb, result jsonb, error jsonb, priority)` | uuid | Used in stub mode (JSON containment match) |
| `agentsql.start_thread(agent, title, options)` → uuid | Start a conversation thread; options are passed to each run it starts. `options.model` runs the conversation on that model instead of the agent's |
| `agentsql.set_thread_model(thread, model)` | The model a conversation's next runs use; NULL goes back to the agent's model |
| `agentsql.send_message(thread, text, options)` → jsonb | `{message_id, delivered: answer\|queued\|new_run, run_id}` |
| `agentsql.thread_messages(thread, after_seq)` | seq, role (`user`/`agent`/`system`), content, run_id, meta, created_at, message_id |
| `agentsql.answer_question(run_id, text)` → boolean | Answer an `ask_user` question on a run without a thread |
| `agentsql.close_thread(thread)` | No more messages |
| `agentsql.thread_channel(thread)` → text | The thread's NOTIFY channel (`agentsql_thread_<id>`); all events also go to `agentsql_events` |
| `memory.create_scope(name, options jsonb)` | void | options: `promote_after` (1), `min_success` (0.6), `retire_below` (0.4), `min_similarity` (0.6), `structural_min_similarity` (0.3), `decay_days` (90), `extractor_model`, `facts` (false), `allow_pii` (false), `fact_ttl_days` |
| `memory.queue_extraction(scope)` | int | Queue extraction jobs for the scope's plans that only have template wording (learned before `extractor_model` was set, or whose job failed). Returns how many were queued. Running `memory.create_scope` again updates a scope's options |

### Policy expressions
Bind variables: `:run_id`, `:agent`, `:tool`, `:invoker`, `:sandbox_mode`, `:step_seq`, `:depth`, `:args`, `:output`, `:input`, and any tool parameter (`before_tool`) or output field (`before_output`) by name, typed from its schema.

Built-ins: `approval_granted()`, `step_exists(tool, predicate_sql)`, `step_count(tool)`, `spent_usd('run'|'root'|'agent_day')`, `contains_pii(text)`, `contains_secret(text)`, `run_depth()`, `tool_idempotent(tool)`.

Gate order: structural limits (tool allowed, arguments match the tool's parameters, depth, max_fanout subagents per turn) → run budget → output schema (outputs) → policies by priority (own agent, tool, all-agents, and inherited ancestor-agent policies). First `deny` blocks; failing `require_approval` policies create approval requests; errors fail closed.

## Running
| Function | Notes |
|---|---|
| `agentsql.run_agent(agent, input jsonb, options jsonb)` → uuid | options: `sandbox` (`live`/`shadow`/`stub`), `memory`, `mocks`, `budget_usd`, `priority`, `idempotency_key`, `tags`, `agent_version`, `model` (a registered model other than the agent's; with security on, the caller needs USE on it, else AS450; an unknown model is AS101) |
| `agentsql.get_run(run_id)` → jsonb | Run + steps + approvals + child run ids |
| `agentsql.decide_approval(approval_id, 'approve'\|'deny', reason, decided_by)` | Re-runs the gate for the step |
| `agentsql.cancel_run(run_id, cascade, reason)` | Cancels the tree; expires its pending approvals |
| `agentsql.record_outcome(run_id, success, score, feedback)` | Feeds memory scores when `success` is given; `success` NULL records a note only |
| `agentsql.replay_run(run_id, overrides jsonb)` → uuid | Stub mode by default; overrides `model`, `agent_version`, `sandbox` |
| `agentsql.replay_diff(replay_run_id)` → jsonb | `{same_trajectory, original_cost, replay_cost, steps[]}` |

Views: `agentsql.v_runs`, `agentsql.v_approvals_pending`, `agentsql.v_failures`.

## Executor functions (used by the runtime)
`exec_claim_run(executor, run_id, lease_seconds)` claims one specific runnable run; it's for executors started per run, such as AWS Lambda. It returns no row if the run isn't runnable or is already held.

`exec_claim_runs`, `exec_heartbeat`, `exec_context`, `exec_set_plan`, `exec_propose_steps`, `exec_start_step`, `exec_complete_step`, `exec_fail_step`, `exec_record_model_call`, `exec_spawn_children(step, executor, children, join_mode, yield)`, `exec_yield_children`, `exec_note(run, executor, kind, text, meta)` (plan/check/compaction/note steps), `exec_compact(run, executor, summary, upto_seq)`, `exec_output_check(run, executor, check_sql, output)`, `exec_yield_wait`, `exec_sleep`, `exec_yield`, `exec_propose_output`, `exec_commit_output`, `exec_finish`, `exec_reap`. All except `exec_claim_runs` and `exec_reap` are fenced on the run lease (AS500).

### Agent loop options (`create_agent` options jsonb)
| Key | Default | Effect |
|---|---|---|
| `plan_first` | false | Plan before the first action; reuse an identical memory plan instead of calling the model |
| `self_check`, `max_checks` | false, 1 | Review the final answer before proposing it; `revise` sends the model back to work |
| `compact_at_tokens` | 60% of model `context_window`, else 60000 | Summarize older turns when the estimated prompt passes this size |
| `history_window` | 4 | Recent turns kept verbatim when compacting |
| `todo` | false | Keep a to-do list with the `update_plan` built-in (implied by `plan_first` and `plan_approval`) |
| `plan_approval`, `plan_approver_role`, `plan_approval_ttl`, `max_plan_revisions` | false, null, 7 days, 3 | Plan waits for sign-off before any action; `'new_only'` skips sign-off for remembered plans. A request that needs no tools gets no plan; tool calls are blocked until a plan is committed |
| `review_on_error`, `review_every`, `max_progress_reviews` | false, 0, 5 | Mid-run progress reviews (`continue`/`adjust`) |
| `checks`, `max_revisions` | [], 2 | Output checks: `{name, sql}` (boolean over `:output`, `:input`, read-only) or `{name, code}` (JS with `output`, `input`, `results`) |
| `reviewer_model` | null | Model row used for progress and final reviews |

Step kinds: `tool`, `subagent`, `output`, `note`, `plan`, `check`, `compaction`. Tool kinds: `sql`, `http`, `mcp`, `agent`, `code` (QuickJS; `sandbox: {language, timeout_ms, memory_mb}`). Runs carry `summary` and `summary_upto_seq`.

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
| `memory.upsert_fact(scope, subject, predicate, object, confidence, source)` → uuid | A different value supersedes the current one. MEM201 for personal data or secrets |
| `memory.query_facts(scope, subject, predicate, as_of)` | Current facts, or as of a time |
| `memory.claim_extraction(worker, lease_s)` / `memory.apply_extraction(job, worker, result, cost)` / `memory.fail_extraction(...)` | The extraction worker's protocol (the executor runs it) |
| `memory.stats(scope)` | Plans by status, branching goals, reuse rate, runs, success rate, model calls and cost per success by plan source, extraction jobs, facts |
| `memory.stats_series(scope, batch)` | Per batch of finished runs: reuse_rate, success_rate, cost_per_success, avg_model_calls, avg_steps |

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
