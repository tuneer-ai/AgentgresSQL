# Reuse benchmark: claude-sonnet-5-5 (anthropic), 18 requests, 2026-11-26-04-26

| | off | on |
|---|---|---|
| Accuracy | 100% | 100% |
| Total cost (runs + reviews) | $0.3928 | $0.3423 |
| of which after-run reviews | $0.0000 | $0.0052 |
| Model calls per request | 3.7 | 3.0 |
| Steps per request | 3.7 | 3.0 |
| Seconds per request | 13.8 | 11.5 |
| Reports: cost/request, first half → second half | $0.0279 → $0.0261 | $0.0246 → $0.0218 |
| Reports: calls/request, first → second | 4.0 → 4.0 | 3.3 → 3.0 |
| Reports: accuracy, first → second | 100% → 100% | 100% → 100% |
| Invoices: cost/request, first → second | $0.0244 → $0.0238 | $0.0222 → $0.0168 |
| Invoices: calls/request, first → second | 4.0 → 4.0 | 3.3 → 3.0 |
| Invoices: accuracy, first → second | 100% → 100% | 100% → 100% |
| One-offs: accuracy | 100% | 100% |

## Arm off

| # | Request | Correct | Cost | Calls | Steps | Seconds | Tools used | After-run review |
|---|---|---|---|---|---|---|---|---|
| 1 | report | yes | $0.0299 | 4 | 4 | 15.2 | run_python×1 sales_data×1 |  |
| 2 | invoices | yes | $0.0239 | 4 | 4 | 14.1 | invoices×1 run_python×1 |  |
| 3 | one-off | yes | $0.0020 | 2 | 2 | 5.2 | run_python×1 |  |
| 4 | report | yes | $0.0263 | 4 | 4 | 14.6 | run_python×1 sales_data×1 |  |
| 5 | invoices | yes | $0.0263 | 4 | 4 | 13.9 | invoices×1 run_python×1 |  |
| 6 | report | yes | $0.0283 | 4 | 4 | 17.5 | run_python×1 sales_data×1 |  |
| 7 | one-off | yes | $0.0021 | 2 | 2 | 7.5 | run_python×1 |  |
| 8 | invoices | yes | $0.0231 | 4 | 4 | 14.3 | invoices×1 run_python×1 |  |
| 9 | report | yes | $0.0271 | 4 | 4 | 17.8 | run_python×1 sales_data×1 |  |
| 10 | invoices | yes | $0.0242 | 4 | 4 | 14.9 | invoices×1 run_python×1 |  |
| 11 | report | yes | $0.0239 | 4 | 4 | 13.5 | run_python×1 sales_data×1 |  |
| 12 | one-off | yes | $0.0236 | 4 | 4 | 16.8 | run_python×1 sales_data×1 |  |
| 13 | invoices | yes | $0.0249 | 4 | 4 | 12.6 | invoices×1 run_python×1 |  |
| 14 | report | yes | $0.0251 | 4 | 4 | 20.8 | run_python×1 sales_data×1 |  |
| 15 | invoices | yes | $0.0222 | 4 | 4 | 12.4 | invoices×1 run_python×1 |  |
| 16 | report | yes | $0.0313 | 4 | 4 | 15.2 | run_python×1 sales_data×1 |  |
| 17 | one-off | yes | $0.0045 | 2 | 2 | 6.7 | invoices×1 |  |
| 18 | report | yes | $0.0242 | 4 | 4 | 15.7 | run_python×1 sales_data×1 |  |

## Arm on

| # | Request | Correct | Cost | Calls | Steps | Seconds | Tools used | After-run review |
|---|---|---|---|---|---|---|---|---|
| 1 | report | yes | $0.0326 | 4 | 4 | 22.7 | run_python×1 sales_data×1 | tool → group_order_stats |
| 2 | invoices | yes | $0.0218 | 3 | 3 | 15.4 | invoices×1 run_python×1 search_feed×1 | none (its test failed: NameError: name 'records' is not defined) |
| 3 | one-off | yes | $0.0023 | 2 | 2 | 5.3 | run_python×1 | none |
| 4 | report | yes | $0.0202 | 3 | 3 | 11.9 | group_order_stats×1 sales_data×1 search_feed×1 |  |
| 5 | invoices | yes | $0.0283 | 4 | 4 | 21.4 | invoices×1 run_python×1 search_feed×1 | tool → reconcile_invoices_vs_po |
| 6 | report | yes | $0.0253 | 3 | 3 | 10.9 | group_order_stats×1 sales_data×1 search_feed×1 |  |
| 7 | one-off | yes | $0.0024 | 2 | 2 | 5.6 | run_python×1 | none |
| 8 | invoices | yes | $0.0142 | 3 | 3 | 10.3 | invoices×1 reconcile_invoices_vs_po×1 search_feed×1 |  |
| 9 | report | yes | $0.0187 | 3 | 3 | 10.2 | group_order_stats×1 sales_data×1 search_feed×1 |  |
| 10 | invoices | yes | $0.0166 | 3 | 3 | 10.3 | invoices×1 reconcile_invoices_vs_po×1 search_feed×1 |  |
| 11 | report | yes | $0.0208 | 3 | 3 | 9.8 | group_order_stats×1 sales_data×1 search_feed×1 |  |
| 12 | one-off | yes | $0.0284 | 4 | 4 | 15.3 | run_python×1 sales_data×1 search_feed×1 | none |
| 13 | invoices | yes | $0.0176 | 3 | 3 | 9 | invoices×1 reconcile_invoices_vs_po×1 search_feed×1 |  |
| 14 | report | yes | $0.0209 | 3 | 3 | 10.4 | group_order_stats×1 sales_data×1 search_feed×1 |  |
| 15 | invoices | yes | $0.0163 | 3 | 3 | 9.2 | invoices×1 reconcile_invoices_vs_po×1 search_feed×1 |  |
| 16 | report | yes | $0.0244 | 3 | 3 | 11.1 | group_order_stats×1 sales_data×1 search_feed×1 |  |
| 17 | one-off | yes | $0.0052 | 2 | 2 | 5.6 | invoices×1 | none |
| 18 | report | yes | $0.0210 | 3 | 3 | 12.3 | group_order_stats×1 sales_data×1 search_feed×1 |  |

**Made** (request number it was made in; uses by later runs)

| Kind | Name | Made in | How | Uses | Worked | Reused by later runs | What it does |
|---|---|---|---|---|---|---|---|
| tool | group_order_stats | 1 | after-run review | 7 | 7 | 7 | Group a list of records by a field and return, per group, the median, nearest-rank percentile (pct)  |
| tool | reconcile_invoices_vs_po | 5 | after-run review | 4 | 4 | 4 | Given a list of vendor invoices with invoice_no, amount and po_amount, returns the invoice numbers t |
