# Reuse benchmark: claude-sonnet-5-5 (anthropic), 18 requests, 2026-11-26-04-13

| | off | on |
|---|---|---|
| Accuracy | 100% | 94% |
| Total cost (runs + reviews) | $0.8103 | $1.3190 |
| of which after-run reviews | $0.0000 | $0.2771 |
| Model calls per request | 3.7 | 3.1 |
| Steps per request | 3.7 | 3.1 |
| Seconds per request | 13.6 | 14.9 |
| Reports: cost/request, first half → second half | $0.0558 → $0.0533 | $0.0825 → $0.0940 |
| Reports: calls/request, first → second | 4.0 → 4.0 | 3.3 → 3.5 |
| Reports: accuracy, first → second | 100% → 100% | 100% → 100% |
| Invoices: cost/request, first → second | $0.0500 → $0.0496 | $0.0770 → $0.0643 |
| Invoices: calls/request, first → second | 4.0 → 4.0 | 3.3 → 3.0 |
| Invoices: accuracy, first → second | 100% → 100% | 100% → 100% |
| One-offs: accuracy | 100% | 75% |

## Arm off

| # | Request | Correct | Cost | Calls | Steps | Seconds | Tools used | After-run review |
|---|---|---|---|---|---|---|---|---|
| 1 | report | yes | $0.0572 | 4 | 4 | 13.7 | run_python×1 sales_data×1 |  |
| 2 | invoices | yes | $0.0494 | 4 | 4 | 16.9 | invoices×1 run_python×1 |  |
| 3 | one-off | yes | $0.0075 | 2 | 2 | 4 | run_python×1 |  |
| 4 | report | yes | $0.0530 | 4 | 4 | 12.9 | run_python×1 sales_data×1 |  |
| 5 | invoices | yes | $0.0539 | 4 | 4 | 14 | invoices×1 run_python×1 |  |
| 6 | report | yes | $0.0576 | 4 | 4 | 17.7 | run_python×1 sales_data×1 |  |
| 7 | one-off | yes | $0.0075 | 2 | 2 | 4.2 | run_python×1 |  |
| 8 | invoices | yes | $0.0467 | 4 | 4 | 12.6 | invoices×1 run_python×1 |  |
| 9 | report | yes | $0.0552 | 4 | 4 | 16.2 | run_python×1 sales_data×1 |  |
| 10 | invoices | yes | $0.0510 | 4 | 4 | 15 | invoices×1 run_python×1 |  |
| 11 | report | yes | $0.0495 | 4 | 4 | 13.5 | run_python×1 sales_data×1 |  |
| 12 | one-off | yes | $0.0395 | 4 | 4 | 16.1 | run_python×1 sales_data×1 |  |
| 13 | invoices | yes | $0.0512 | 4 | 4 | 12.5 | invoices×1 run_python×1 |  |
| 14 | report | yes | $0.0514 | 4 | 4 | 18.3 | run_python×1 sales_data×1 |  |
| 15 | invoices | yes | $0.0464 | 4 | 4 | 11.2 | invoices×1 run_python×1 |  |
| 16 | report | yes | $0.0625 | 4 | 4 | 14.7 | run_python×1 sales_data×1 |  |
| 17 | one-off | yes | $0.0209 | 3 | 3 | 11 | invoices×1 run_python×1 |  |
| 18 | report | yes | $0.0499 | 4 | 4 | 20.1 | run_python×1 sales_data×1 |  |

## Arm on

| # | Request | Correct | Cost | Calls | Steps | Seconds | Tools used | After-run review |
|---|---|---|---|---|---|---|---|---|
| 1 | report | yes | $0.0750 | 4 | 4 | 26.8 | run_python×1 sales_data×1 | tool → group_order_stats |
| 2 | invoices | yes | $0.0808 | 4 | 4 | 23.4 | invoices×1 run_python×1 search_feed×1 | none |
| 3 | one-off | yes | $0.0205 | 2 | 2 | 8.5 | run_python×1 | none |
| 4 | report | yes | $0.0604 | 3 | 3 | 14.8 | group_order_stats×1 sales_data×1 search_feed×1 | none |
| 5 | invoices | yes | $0.0516 | 3 | 3 | 16.6 | invoices×1 run_python×1 search_feed×1 | tool → reconcile_invoices |
| 6 | report | yes | $0.0557 | 3 | 3 | 12.6 | group_order_stats×1 sales_data×1 | none |
| 7 | one-off | yes | $0.0222 | 2 | 2 | 7.6 | run_python×1 | none |
| 8 | invoices | yes | $0.0481 | 3 | 3 | 10.9 | invoices×1 reconcile_invoices×1 | none |
| 9 | report | yes | $0.0590 | 3 | 3 | 19.6 | group_order_stats×1 sales_data×1 | none |
| 10 | invoices | yes | $0.0499 | 3 | 3 | 14.7 | invoices×1 reconcile_invoices×1 | none |
| 11 | report | yes | $0.0710 | 4 | 4 | 18.6 | group_order_stats×1 run_python×1 sales_data×1 | skill → monthly-region-order-stats |
| 12 | one-off | yes | $0.0848 | 4 | 4 | 15.9 | run_python×1 sales_data×1 | none |
| 13 | invoices | yes | $0.0534 | 3 | 3 | 15 | invoices×1 reconcile_invoices×1 | none |
| 14 | report | yes | $0.0666 | 3 | 3 | 14.2 | group_order_stats×1 load_skill×1 run_python×1 sales_data×1 | none |
| 15 | invoices | yes | $0.0522 | 3 | 3 | 12.1 | invoices×1 reconcile_invoices×1 | none |
| 16 | report | yes | $0.0562 | 3 | 3 | 12.4 | load_skill×1 run_python×1 sales_data×1 | none |
| 17 | one-off | **no** | $0.0261 | 2 | 2 | 2.5 | invoices×1 | none |
| 18 | report | yes | $0.1081 | 4 | 4 | 22 | group_order_stats×1 load_skill×1 run_python×1 sales_data×1 | none |

**Made** (request number it was made in; uses by later runs)

| Kind | Name | Made in | How | Uses | Worked | Reused by later runs | What it does |
|---|---|---|---|---|---|---|---|
| tool | group_order_stats | 1 | after-run review | 6 | 6 | 6 | Per-group median, nearest-rank percentile (default 90th) and mean of a numeric field, rounded. Takes |
| tool | reconcile_invoices | 5 | after-run review | 4 | 4 | 4 | Reconciles a list of invoice records against PO amounts. Returns invoice numbers that appear more th |
| skill | monthly-region-order-stats | 11 | after-run review | 3 | 3 | 3 | Use when asked for per-region (or per-group) median, nearest-rank p90 and mean of order amounts for  |
