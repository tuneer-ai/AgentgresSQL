---
name: data-analysis
description: How to answer a question from tabular data (CSV, TSV or Excel) - profile it, calculate in Python, check the numbers, and deliver the results (a chart or dashboard drawn in the answer, a PDF or Excel file, or an answer). Use when asked to analyze, total, compare, chart or summarize data.
license: Apache-2.0
metadata:
  owner: atlas
  # the steps a run follows when it loads this skill (each with the file it produces); file names adjust to the task
  plan:
    - task: Know the data - its columns, types, blanks and row count (from the message if its text is there, else profile it)
      check: you know its columns, types, blanks and row count
    - task: In one run_python call, calculate the answer, check it another way, and save what was asked (a chart or dashboard spec under work/, or the file under outputs/)
      check: the two ways agree (or you know why not), and what was asked is saved
    - task: Answer with the key numbers, the caveats and the file paths
      output: answer
---

# Data analysis

Data moves by file path, never by copying: `run_python` opens workspace files itself and saves every file it writes,
so don't paste a file's contents into a call or rewrite a file to move it.

Aim for two or three turns: know the data, one Python call that does the work, the answer.

1. **Find the data.** An attachment is under `uploads/` (the message names it). Data at a public https URL: fetch it
   with `web_fetch` and `save_as` (e.g. `work/input.csv`). Data pasted into the message: pass it as
   `run_python`'s `input` (the script can save it under `work/` if you'll need it again). Never change the original;
   write cleaned versions to new files under `work/`.
2. **Know it before calculating.** If the file's text is in the message (an attachment that isn't too large), read the
   columns from there and go straight to step 3. Otherwise run the profiler with the file's path as input:
   `run_python(script="skill:data-analysis/scripts/profile.py", input="uploads/sales.csv")`. It reads CSV, TSV and
   Excel and returns the row count and, per column, the type, blanks, distinct values, and numeric stats or the most
   common values. Note blanks, odd types and duplicates.
3. **Calculate, check and save, in the same `run_python` call** (steps 3 to 5 are one script, not three turns).
   **Calculate** for the question: `filekit.read_table('uploads/sales.csv')` gives a list of
   dicts (Excel too), or use pandas (installed when imported). Make the last expression the result (e.g. a dict of
   totals) and save tables you will use again under `work/`.
4. **Check the numbers another way** in the same script (this is the one review): totals per group add up to the overall
   total, row counts match. Return both, so a mismatch is in the result; only then is a second call needed.
5. **Save what was asked, at the end of the same script:**
   - a chart or dashboard to look at (what "make a dashboard", "chart this" or "show me" asks for, unless a file is
     named): save its spec from the same code that computed the numbers, to a path ending in `.json`, and draw it in
     the answer with a block that points to it, so no number is copied by hand:
     `filekit.save_dashboard('work/dashboard.json', title, cards=[{'label', 'value', 'note'}], charts=[{'type', 'title',
     'labels', 'series'}], tables=[{'title', 'rows'}])`, then in the answer a ```dashboard block holding
     `{"src": "work/dashboard.json"}`. One chart: `filekit.save_chart('work/chart.json', 'bar', labels, {'2025': values},
     title=...)` and a ```chart block with `{"src": "work/chart.json"}` (bar, stacked, hbar, line, area, scatter, pie,
     donut; one measure per chart; at most 8 series, top 10-20 rows for a ranking). The chat draws them interactive,
     with a table view and downloads;
   - a chart or dashboard **file** (asked for as a file, a download, or to share), straight to `outputs/`: the same
     calls with an `.svg` or `.html` path (`outputs/sales-dashboard.html`); for a chart inside a PDF, a PNG from
     matplotlib (`plt.savefig('work/chart.png', dpi=150)`);
   - slides: `filekit.save_pptx('outputs/sales-analysis.pptx', [{'title': ..., 'bullets': [...], 'chart': {...}}], title=...)`;
   - a PDF: `filekit.save_pdf('outputs/sales-analysis.pdf', markdown, title=...)` (tables, and a chart as `![...](work/chart.png)`);
   - Excel: `filekit.save_xlsx('outputs/sales-summary.xlsx', {'Summary': rows})`;
   - nothing named: the answer itself, with a CSV under `outputs/` only if the table is too long for the answer.
6. **Answer** with the answer and key numbers first, the chart or dashboard block where it helps, the method in a sentence or two, the caveats, and the file paths.

**Limits:** no network in Python. A very large file: read it in chunks in Python rather than into a tool result.
