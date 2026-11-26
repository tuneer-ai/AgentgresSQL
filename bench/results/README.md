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
