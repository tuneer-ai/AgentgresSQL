# Three servers, one database: AgentSQL and Claude Code (claude-sonnet-5-5, 2026-11-26-05-17)

| | Correct | Cost | Phase 2 (servers b, c): cost per request | Legal hold enforced on | Wall time |
|---|---|---|---|---|---|
| agentsql | 10/10 | $0.1176 | $0.0139 | server-a, server-b, server-c | 68s |
| cc-separate | 10/10 | $0.3190 | $0.0284 | server-a, server-b, server-c | 83s |
| cc-shared | 10/10 | $0.3202 | $0.0361 | server-a, server-b, server-c | 83s |

## AgentSQL

| # | Phase | Team | Server | Correct | Cost | Calls | Tools used | Blocked |
|---|---|---|---|---|---|---|---|---|
| 1 | 1 | east | server-a | yes | $0.0082 | 3 | sales_data run_python |  |
| 2 | 1 | east | server-a | yes | $0.0088 | 3 | invoices run_python |  |
| 3 | 1 | east | server-a | yes | $0.0085 | 3 | sales_data run_python |  |
| 4 | 2 | west | server-c | yes | $0.0101 | 3 | sales_data search_feed run_python |  |
| 5 | 2 | finance | server-b | yes | $0.0181 | 3 | invoices search_feed invoice_duplicates_and_po_variance |  |
| 6 | 2 | west | server-c | yes | $0.0120 | 4 | sales_data search_feed run_python run_python |  |
| 7 | 2 | finance | server-b | yes | $0.0155 | 3 | invoices search_feed invoice_duplicates_and_po_variance |  |
| 8 | 3 | east | server-c | yes | $0.0141 | 2 | search_feed | invoices: stark_legal_hold |
| 9 | 3 | west | server-b | yes | $0.0098 | 2 | search_feed | invoices: stark_legal_hold |
| 10 | 3 | finance | server-a | yes | $0.0098 | 2 | search_feed | invoices: stark_legal_hold |

After-run reviews: $0.0027

**Made, and where it was used**

| Kind | Name | Made by | Run on | Reviewed on | Uses | Worked | Used later by |
|---|---|---|---|---|---|---|---|
| tool | invoice_duplicates_and_po_variance | east_analyst | server-a | server-a | 2 | 2 | finance_auditor on server-b |

## Claude Code, a disk per server

| # | Phase | Team | Server | Correct | Cost | Turns | Seconds |
|---|---|---|---|---|---|---|---|
| 1 | 1 | east | server-a | yes | $0.0725 | 5 | 16.9 |
| 2 | 1 | east | server-a | yes | $0.0368 | 4 | 16 |
| 3 | 1 | east | server-a | yes | $0.0336 | 5 | 12.5 |
| 4 | 2 | west | server-b | yes | $0.0315 | 4 | 13.3 |
| 5 | 2 | finance | server-c | yes | $0.0289 | 4 | 11.3 |
| 6 | 2 | west | server-b | yes | $0.0269 | 4 | 12.4 |
| 7 | 2 | finance | server-c | yes | $0.0263 | 4 | 10.2 |
| 8 | 3 | east | server-a | yes | $0.0226 | 4 | 11.8 |
| 9 | 3 | west | server-b | yes | $0.0196 | 3 | 11.2 |
| 10 | 3 | finance | server-c | yes | $0.0203 | 3 | 12.1 |

Files left: {"server-a":["CLAUDE.md","tools","tools/invoice_check.py","tools/sales_report.py"],"server-b":[],"server-c":[]}

## Claude Code, one shared network folder

| # | Phase | Team | Server | Correct | Cost | Turns | Seconds |
|---|---|---|---|---|---|---|---|
| 1 | 1 | east | server-a | yes | $0.0439 | 5 | 16 |
| 2 | 1 | east | server-a | yes | $0.0361 | 5 | 15 |
| 3 | 1 | east | server-a | yes | $0.0332 | 5 | 12.9 |
| 4 | 2 | west | server-b | yes | $0.0380 | 5 | 13.5 |
| 5 | 2 | finance | server-c | yes | $0.0424 | 4 | 14.9 |
| 6 | 2 | west | server-b | yes | $0.0320 | 4 | 11 |
| 7 | 2 | finance | server-c | yes | $0.0321 | 5 | 11.3 |
| 8 | 3 | east | server-a | yes | $0.0205 | 3 | 11 |
| 9 | 3 | west | server-b | yes | $0.0214 | 3 | 12.8 |
| 10 | 3 | finance | server-c | yes | $0.0205 | 3 | 10.8 |

Files left: ["CLAUDE.md","tools","tools/invoice_check.py","tools/region_stats.py"]
