---
name: data-analysis
description: How to answer a question from tabular data (CSV) - profile it, calculate in Python, check the numbers, and save the results and a short write-up to the workspace. Use when asked to analyze, total, compare or summarize data.
license: Apache-2.0
metadata:
  owner: atlas
---

# Data analysis

1. **Get the data into the workspace.** If the user pasted it, save it with `write_file` (e.g. `data/input.csv`). If it's at a public https URL, fetch it with `web_fetch` and save it. Keep the original unchanged; write cleaned versions to new files.
2. **Profile it before answering anything.** Read `scripts/profile.py` with `read_skill_file`, then run it with `run_python`, passing the script as `code` and the file's content (from `read_file`) as `input`. It returns the row count and, per column, the type, blanks, distinct values, and numeric stats or the most common values. Look for blanks, odd types and duplicates; say what you found.
3. **Calculate.** Write Python for the specific question, standard library only (`csv`, `statistics`, `collections`, `datetime`). Make the last expression the result, e.g. a dict of totals.
4. **Check the numbers another way.** For example, totals per group add up to the overall total, or the row count matches the profile. If they don't agree, find out why before going on.
5. **Save the results.** Write tables as CSV under `results/` and a short write-up to `reports/analysis.md`: the question, the answer with the key numbers, how you got them, and caveats (blanks dropped, assumptions made).
6. **Answer.** Give the answer and the key numbers first, then the method in a sentence or two, the caveats, and the file paths.

**Limits:** Python here has no network, no files and no packages (no pandas). Data reaches it through `input`. If a file is larger than about 200 KB, ask for a smaller extract or work through it in parts, and say so.
