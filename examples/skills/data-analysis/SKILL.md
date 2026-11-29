---
name: data-analysis
description: How to answer a question from tabular data (CSV, TSV or Excel) - profile it, calculate in Python, check the numbers, and deliver the results (a chart, a PDF or Excel file, or an answer). Use when asked to analyze, total, compare, chart or summarize data.
license: Apache-2.0
metadata:
  owner: atlas
  # the steps a run follows when it loads this skill (each with the file it produces); file names adjust to the task
  plan:
    - task: Find the data (attached under uploads/, or fetched with save_as) and profile it with the skill's profiler
      check: you know its columns, types, blanks and row count
    - task: Calculate the answer in Python, opening the file by its path
      output: results/result.csv
    - task: Check the numbers another way (totals add up, row counts match)
      check: the two ways agree, or you know why not
    - task: Make what was asked in Python (a chart, a PDF, an Excel file, or a short write-up)
      inputs: [results/result.csv]
      check: the file asked for is in the workspace
    - task: Answer with the key numbers, the caveats and the file paths
      output: answer
---

# Data analysis

Data moves by file path, never by copying: don't paste a file's contents into a tool call, and don't rewrite a file
to move it. Python (`run_python`) opens workspace files directly and saves every file it writes.

1. **Find the data.** An attached file is already in the workspace under `uploads/` (the message names it). Data at a
   public https URL: fetch it with `web_fetch` and `save_as` (e.g. `data/input.csv`). Data pasted into the message:
   save it once with `write_file`. Never change the original; write cleaned versions to new files.
2. **Profile it before answering anything.** Run the profiler by reference, with the file's path as input:
   `run_python(script="skill:data-analysis/scripts/profile.py", input="uploads/sales.csv")`. It reads CSV, TSV and
   Excel and returns the row count and, per column, the type, blanks, distinct values, and numeric stats or the most
   common values. Look for blanks, odd types and duplicates; say what you found.
3. **Calculate.** Write Python for the specific question, opening the file itself:
   `rows = filekit.read_table('uploads/sales.csv')` (a list of dicts; Excel too), then `csv`, `statistics`,
   `collections` and `datetime`. For pandas, list it in `requirements` on your first `run_python` call. Make the last
   expression the result, e.g. a dict of totals, and save tables you will use again to `results/`.
4. **Check the numbers another way.** For example, totals per group add up to the overall total, or the row count
   matches the profile. If they don't agree, find out why before going on.
5. **Deliver what was asked, from Python, straight to files:**
   - a chart: `filekit.save_chart('results/chart.svg', 'bar', labels, {'2025': values}, title=...)` (bar, line, pie,
     donut). For a chart inside a PDF you need a PNG: add matplotlib to `requirements` and use
     `plt.savefig('results/chart.png', dpi=150)`;
   - a dashboard: `filekit.save_dashboard('reports/dashboard.html', title, cards=[{'label', 'value', 'note'}],
     charts=[{'type', 'title', 'labels', 'series'}], tables=[{'title', 'rows'}])`;
   - slides: `filekit.save_pptx('reports/analysis.pptx', [{'title': ..., 'bullets': [...], 'chart': {...}}], title=...)`;
   - a PDF: `filekit.save_pdf('reports/analysis.pdf', markdown, title=...)` (tables, and the chart as `![...](results/chart.png)`);
   - Excel: `filekit.save_xlsx('results/summary.xlsx', {'Summary': rows})`;
   - otherwise tables as CSV under `results/` and a short write-up in `reports/analysis.md`.
   The write-up says the question, the answer with the key numbers, how you got them, and caveats.
6. **Answer.** Give the answer and the key numbers first, then the method in a sentence or two, the caveats, and the
   file paths.

**Limits:** no network in Python. Files up to 10 MB each. A very large file: work through it in parts in Python
(read it in chunks) rather than reading it into a tool result.
