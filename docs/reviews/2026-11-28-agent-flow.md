# Review: why Pingu's tool calls failed so often

*November 28, 2026. Scope: Pingu (`examples/super.ts`) in Studio chats on DeepSeek, Qwen and Claude, from November 27–28. Sources: one day of failed and blocked steps, live-run screenshots, a trace of what Pingu sends the model, the gate's rules, and scripted reproductions.*

## Summary

Most failures were not the model mishandling a tool. Three things in the system caused them:

1. **Agents made things that later runs kept using.** Built tools, written skills and created agents piled up in the feed. Every run could call them, whatever their record. A weak model that made one bad tool or agent left it in place for every later run, and some of those agents called each other in circles. This caused roughly 70% of the failures in one day: 267 `max subagent depth`, about 115 failures of a broken `string` tool, and about 35 calls to a sales tool given housing data.
2. **The flow broke basic work.**
   - `run_python` couldn't write files, so the model had to copy whole pages into `write_file`.
   - In a chat, each message started with an empty workspace, so follow-ups couldn't find the earlier files.
   - Remembered plans replayed an old run's file names and agents.
   - Compaction dropped the figures the model had fetched, so it fetched them again.
3. **Guards that sent the model into loops.** Refusing a repeated call with "use the result in your history" failed once that history was compacted. Each refusal cost a turn and gave the model nothing to work with.

All of these are fixed (PRs below). One lesson stands out: **a rule that only refuses is not enough.** Give the model what it needs to move on (the earlier result, the list of files that exist, the skill's real file names), and save outright refusal for genuine dead ends.

## How a request flows

```
chat message ─► run (one per message; sub-agents are child runs)
   ├─ remembered plan for a similar goal? ─► shown as the approach (now: no old files/agents/values)
   ├─ model turn: system prompt + 16 tools + history (compacted past ~60k tokens)
   ├─ tool calls ─► gate (SQL trigger: args, policies, privilege, duplicates, repeats, depth, budget)
   │                 └─► executor runs allowed calls in parallel (SQL, HTTP, Python sandbox, sub-agents)
   ├─ ask_user ─► the run waits; the reply in the chat resumes it
   └─ final_answer ─► reply posted to the chat; the plan is remembered if the run succeeded
```

What Pingu sends today: a 2.8k-character system prompt, 16 tools (workspace, `run_python`, web, memory, past chats, skills, to-do list, `ask_user`) and the conversation. That is lean. The prompt and the tool count were not the problem.

## Failures by cause

| Failures (1 day) | What the log said | Root cause | Fix |
|---|---|---|---|
| 267 | `max subagent depth reached` | agents made by agents called themselves and each other | #71: no calling yourself or the agent that asked you; sub-agents don't hand work on |
| ~115 | `string`: NameError | DeepSeek built a tool by copying a parameter's type into its code; every run could call it | #72: built tools with a bad record are dropped; #66: placeholder arguments refused |
| ~35 | `region_order_stats` errors | a sales tool picked for housing data | #72, #73 (Pingu doesn't use what other agents made) |
| 38 | `…no longer exists` | the tool for a deleted agent stayed callable | #65, #66 |
| ~30 | `edit_file`: no file … | (a) a follow-up in a chat: the workspace was per message; (b) a remembered plan named an old run's files; (c) edit before write | **this PR**: workspace per conversation; #73: plans without old files; #72: message says to create it with `write_file` |
| ~10 | `missing required field` | the model left a field out, or sent its arguments as a JSON string | **this PR**: string arguments are unpacked |
| ~10 | 403 bot walls (census.gov, macrotrends) | the site blocks automated requests | none needed: the message names the cause and the model moves to another source |
| ~6 | `content is empty` / `"string"` | the model left a value empty or copied its type | #66, #68: refused with "call again with the real value" |
| 5 | `read_skill_file`: not found | the model guessed `instructions.md` | #72: the message lists the skill's real files |

Seen in screenshots rather than in the failure log:

| What happened | Cause | Fix |
|---|---|---|
| A whole HTML page rewritten through `write_file` over and over, even with Opus | `run_python` couldn't write files | #69: Python runs in the workspace (on Sonnet: 20 → 13 calls, ✗ → ✓) |
| A sub-agent asked "How can I assist you today?" | it got `task: ""` and could ask the user | #68: empty arguments refused; only the top agent asks the user |
| Sub-agents never came back | a reply too long for the output limit, retried for up to 28 minutes | #64: two cut-off replies end the run with a reason |
| The same sub-agent called ×12 | nothing stopped a repeated call that had succeeded | #75 → #76 |
| `repeated_call` refusals, turn after turn (after #75) | the refusal said "use the result in your history", but compaction had removed it | #76: the repeat gets the earlier result back |
| Answered the question 4 times, "stuck" | the chat page hid the resumed run's progress, and the question card stayed clickable | #74 |
| Fetched the same pages again in long runs | compaction kept 800 characters per step, so the figures were lost | **this PR**: 3,000 characters, and the summary keeps figures, URLs and files; Pingu saves figures to a file |

## Design lessons

1. **Self-improvement needs quality control.** Agents building tools, skills and agents for each other only helps if bad output drops out. The feed now counts a use as worked only when the whole request succeeded (#67). Things with a bad record drop out (#72). Pingu itself stays off the feed (`feed: false`, #73) and learns only through remembered plans. **Recommendation:** keep the feed off for chat agents until there's a way to judge what agents make (tests, or approval when something is published).
2. **Reuse the approach, not the artifacts.** Plans cross runs; files, agents and literal values don't (#73). Within one conversation, files carry over (this PR).
3. **Help the model move on; don't just refuse it.** Each refusal costs a turn and hands the model nothing new. Prefer:
   - handing back the result (#76);
   - stating what exists (the file list, the skill's files);
   - giving a reason the model can act on ("create it with `write_file`").
4. **Fix how the model gets things done before adding rules.** The biggest single improvement was letting Python write files (#69). Several rules (repeats, cut-offs) were treating symptoms of that gap.
5. **Code changes don't reach existing databases on their own.** Templates and tools in a database stay as they were until re-imported. Several "it still happens" reports were old setups. **Recommendation:** have Studio flag an out-of-date template and offer a one-click update.

## What's still open (ranked)

1. **Run the real-model check against DeepSeek and Qwen,** not only Claude: `npm run bench:basic`, with a model key for each. The scripted and Claude runs are clean, but the weak models were where things broke.
2. **Make `web_search`'s `count` optional (default 5).** It's required today, which is needless friction.
3. **Studio: flag out-of-date templates** (above).
4. **`search_chats`/`read_chat` at the start of unrelated tasks.** Models reach for past chats too readily ("I see from your earlier conversation…"). Consider offering them only when the message refers to an earlier conversation.
5. **Cost of long research runs:** about eight `web_fetch` calls of up to 30 KB each before compaction. A lower `max_result_bytes` for `web_fetch` (e.g. 15 KB), or fetching into a file, would keep runs shorter.

## To apply on an existing database

1. Merge #76 and this PR, pull, and restart.
2. Re-import the Pingu template in Studio (Templates → Pingu (general-purpose agent)), with "Run the setup SQL" ticked. It's safe to re-run: it updates Pingu, its tools and the workspace functions, and removes the workspace's link to runs. Existing files are kept.
3. Optionally, remove what agents made:
   ```sql
   DELETE FROM agentsql.agents WHERE built_by_agent IS NOT NULL;
   DELETE FROM agentsql.tools  WHERE built_by_agent IS NOT NULL;
   DELETE FROM agentsql.skills WHERE built_by_agent IS NOT NULL;
   ```
