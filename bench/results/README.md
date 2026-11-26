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
