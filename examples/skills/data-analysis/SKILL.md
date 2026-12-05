---
name: data-analysis
description: How to answer a question from tabular data (CSV, TSV or Excel) - profile it, calculate in Python, check the numbers, and deliver the results (a chart, a PDF or Excel file, or an answer). Use when asked to analyze, total, compare, chart or summarize data.
license: Apache-2.0
metadata:
  owner: atlas
  # the steps a run follows when it loads this skill (each with the file it produces); file names adjust to the task
  plan:
    - task: Find the data (attached under uploads/, or fetched with save_as) and profile it
      check: you know its columns, types, blanks and row count
    - task: Calculate the answer in Python, opening the file by its path
      output: work/result.csv
    - task: Check the numbers another way (totals add up, row counts match)
      check: the two ways agree, or you know why not
    - task: Make what was asked in Python (a chart, a PDF, an Excel file, or a short write-up)
      inputs: [work/result.csv]
      check: the file asked for is under outputs/
    - task: Answer with the key numbers, the caveats and the file paths
      output: answer
---

# Data analysis

Data moves by file path, never by copying: `run_python` opens workspace files itself and saves every file it writes,
so don't paste a file's contents into a call or rewrite a file to move it.

1. **Find the data.** An attachment is under `uploads/` (the message names it). Data at a public https URL: fetch it
   with `web_fetch` and `save_as` (e.g. `work/input.csv`). Data pasted into the message: save it once with
   `write_file`. Never change the original; write cleaned versions to new files under `work/`.
2. **Profile it first.** Run the profiler with the file's path as input:
   `run_python(script="skill:data-analysis/scripts/profile.py", input="uploads/sales.csv")`. It reads CSV, TSV and
   Excel and returns the row count and, per column, the type, blanks, distinct values, and numeric stats or the most
   common values. Note blanks, odd types and duplicates.
3. **Calculate** in one `run_python` call for the question: `filekit.read_table('uploads/sales.csv')` gives a list of
   dicts (Excel too), or use pandas (installed when imported). Make the last expression the result (e.g. a dict of
   totals) and save tables you will use again under `work/`.
4. **Check the numbers another way** (this is the one review): totals per group add up to the overall total, row counts
   match the profile. If they don't agree, find out why before going on.
5. **Deliver what was asked, from Python, straight to `outputs/`:**
   - a chart: `filekit.save_chart('outputs/sales-by-region.svg', 'bar', labels, {'2025': values}, title=...)` (bar,
     line, pie, donut); for a chart inside a PDF, a PNG from matplotlib (`plt.savefig('work/chart.png', dpi=150)`);
   - a dashboard: `filekit.save_dashboard('outputs/sales-dashboard.html', title, cards=[{'label', 'value', 'note'}],
     charts=[{'type', 'title', 'labels', 'series'}], tables=[{'title', 'rows'}])`;
   - slides: `filekit.save_pptx('outputs/sales-analysis.pptx', [{'title': ..., 'bullets': [...], 'chart': {...}}], title=...)`;
   - a PDF: `filekit.save_pdf('outputs/sales-analysis.pdf', markdown, title=...)` (tables, and a chart as `![...](work/chart.png)`);
   - Excel: `filekit.save_xlsx('outputs/sales-summary.xlsx', {'Summary': rows})`;
   - nothing named: the answer itself, with a CSV under `outputs/` only if the table is too long for the answer.
6. **Answer** with the answer and key numbers first, the method in a sentence or two, the caveats, and the file paths.

**Limits:** no network in Python. A very large file: read it in chunks in Python rather than into a tool result.
