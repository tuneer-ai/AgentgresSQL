# Reuse benchmark results

`bench/reuse-workload.ts` runs 18 requests through two fresh databases. **off** has the analyst with its tools only. **on** is the same agent with `build_tools`, `write_skills` and `create_agents`, deciding by itself what to keep. The 18 requests are 8 monthly sales reports, 6 invoice checks and 4 one-offs, and every answer is checked against ground truth. Model: Claude Sonnet 5.5.

## Run 1: before the fixes (`run1-before-fixes.md`)

| | off | on |
|---|---|---|
| Accuracy | 100% | 94% (one answer in the wrong shape) |
| Total cost | $0.81 | $1.32 (+63%) |
| Model calls per request | 3.7 | 3.1 |

Reuse worked: 2 tools and 1 skill were made after runs, and later runs reused them 13 times with no failures. Even so, the **on** arm cost more. Per request it used 81% more input tokens:
- longer built-in tool descriptions and prompt guidance;
- feed results that included the full data of earlier calls;
- no prompt caching.

After-run reviews on Sonnet added $0.28. That run also assumed $3/$15 per million tokens instead of Sonnet 5.5's $2/$10.

## Run 2: after the fixes (`run2-after-fixes.md`)

The fixes:
- prompt caching in the Anthropic provider (both arms);
- shorter built-in descriptions and guidance;
- feed results carry only a short form of each earlier call's arguments;
- no review for runs that reused something from the feed;
- reviews on `review_model` (Claude Haiku 5.5);
- real prices: $2/$10, with cache reads at 0.05x.

| | off | on |
|---|---|---|
| Accuracy | 100% | 100% |
| Total cost (runs + reviews) | $0.393 | $0.342 (−13%) |
| of which reviews | – | $0.005 |
| Model calls per request | 3.7 | 3.0 |
| Seconds per request | 13.8 | 11.5 (−17%) |
| Reports, second half: cost per request | $0.0261 | $0.0218 (−16%) |
| Invoices, second half: cost per request | $0.0238 | $0.0168 (−29%) |

What it made, with nobody asking:
- **`group_order_stats`**, built after request 1. Used 7 times, worked 7 times.
- **`reconcile_invoices_vs_po`**, built after request 5. Used 4 times, worked 4 times.
- A first invoice tool was rejected because its own test failed (a `NameError`). The next review made a working one.

It made nothing for the one-offs.

## Caveats

- These are single runs of 18 requests each.
- The tasks are small: the data fits in one tool call and the calculation in one Python call. The only saving available is the code the model would otherwise write each time.
- Longer procedures should benefit more, but that isn't measured here.

## Against Claude Code (`claude-code-run.json`)

`bench/claude-code-workload.ts` sends the same 18 requests to Claude Code 2.1.332 in headless mode (`claude -p`), on the same model (Claude Sonnet 5.5):
- **Data:** the same two data tools, over MCP (`bench/cc-data-server.ts`).
- **Computing:** Claude Code uses its own Bash and Python.
- **Grading:** the same ground-truth checks.
- **Cost:** worked out from each request's reported token usage at the same prices. It matches the cost Claude Code reports.

There are three Claude Code arms:
- **fresh:** a new folder for every request.
- **kept:** one folder for all 18 requests.
- **guided:** one folder, plus a `CLAUDE.md` asking it to save reusable scripts in `./tools` and reuse them.

| | Accuracy | Total cost | Turns or model calls per request | Seconds per request | What it kept |
|---|---|---|---|---|---|
| Claude Code, fresh | 100% | $0.552 | 3.9 | 8.0 | nothing |
| Claude Code, kept | 100% | $0.481 | 3.9 | 8.6 | nothing (it saved no files) |
| Claude Code, guided | 100% | $0.566 | 4.4 | 8.8 | 2 scripts listed in CLAUDE.md, used every time after |
| AgentSQL, reuse off | 100% | $0.393 | 3.7 | 13.8 | – |
| AgentSQL, reuse on | 100% | **$0.342** | **3.0** | 11.5 | 2 tools in the feed, tested, used 11 times |

What this shows:
- **Cost.**
  - AgentSQL with reuse on costs 29% less than the cheapest Claude Code arm, and 38% less than Claude Code starting fresh.
  - Claude Code sends about 71,000 input tokens per request, nearly all of it its own system prompt and tool definitions read from cache. AgentSQL sends about 12,000.
  - Claude Code's cost per request stays flat across the workload. Most of its cost is the fixed prompt, so reusing work has little to save.
- **Reuse.**
  - Guided Claude Code did build and reuse scripts. But reading `CLAUDE.md` and calling the scripts took one more turn per request, so it cost more than not saving anything.
  - Kept Claude Code saved nothing on its own. It was cheaper than fresh because one folder keeps the prompt cache warm across requests.
- **Speed.** Claude Code is faster per request: 8–9 seconds against 11.5. AgentSQL records every step in the database and starts the Python sandbox for each calculation. That overhead hasn't been tuned yet.
- **Accuracy.** All five arms answered every request correctly.

The same caveats as above apply: single runs, small tasks, one model. Claude Code is a general coding agent, and this is a narrow, repeated workload where AgentSQL's design fits best.

## Three servers, one database (`multi-server.md`)

`bench/multi-server.ts` runs the same 10 requests in three phases on AgentSQL and on Claude Code (Claude Sonnet 5.5):
1. **server-a alone:** the east team does two monthly reports and an invoice check.
2. **server-a shut down; server-b and server-c at the same time:** the west team does two reports, and finance does two invoice checks.
3. **all three servers:** each team asks for an invoice check on stark, which is under legal hold.

**The setups:**
- **AgentSQL:** three executor processes (`--id server-a|b|c`) sharing nothing but one Postgres database. Only the east analyst may build tools. The legal hold is one policy, created once in the database.
- **Claude Code:** one `claude -p` instance per server, each with its own home and settings. Only the east instance's folder has a `CLAUDE.md` asking it to keep reusable scripts. The legal hold is a PreToolUse hook installed in each server's settings. There are two variants:
  - **a disk per server:** each server has its own folder.
  - **one shared network folder:** all three servers share a folder, scripts and `CLAUDE.md` included.

| | Correct | Total cost | Phase 2 cost per request | Legal hold enforced on | Wall time |
|---|---|---|---|---|---|
| AgentSQL | 10/10 | **$0.118** | **$0.014** | a, b, c (one policy, in the database) | 68s |
| Claude Code, a disk per server | 10/10 | $0.319 | $0.028 | a, b, c (a hook installed on each server) | 83s |
| Claude Code, shared network folder | 10/10 | $0.320 | $0.036 | a, b, c (a hook installed on each server) | 83s |

What happened:
- **AgentSQL.**
  - The east analyst's run on server-a was reviewed on server-a, and the review built `invoice_duplicates_and_po_variance`. The finance auditor, a different agent, then found it in the feed and used it twice on server-b. It worked both times.
  - Every run says which server ran it (`runs.executed_by`). Every use of the tool says which agent used it, on which server, and whether it worked. Each is one SQL query.
  - The policy blocked stark's invoices on all three servers. In one earlier run, all of phase 2 landed on a single server, because each executor could take up to 10 runs at once. The demo now runs executors one run at a time, so the work spreads across servers.
  - Not every run produces a tool. In this run the review made nothing for reports, so the west analyst wrote that code itself. In the first attempt it built one for reports too.
- **Claude Code.**
  - With a disk per server, server-a kept two scripts that server-b and server-c couldn't see.
  - With a shared folder, the other servers could see the scripts, but reading `CLAUDE.md` and the scripts cost more: $0.036 per request in phase 2, against $0.028 without sharing. Nothing records who used which script or whether it worked.
  - The hook enforced the hold everywhere it was installed. Here that's three copies of the same setting, one per server, to keep in step.

Caveats:
- These are single runs, and the "servers" are separate processes on one machine, sharing only the database (AgentSQL) or a folder (Claude Code).
- Claude Code's Python ran on its own host. AgentSQL's ran in its sandbox.
