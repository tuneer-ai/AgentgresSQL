---
name: research-report
description: How to research a question on the web and write a cited report in the workspace. Use when asked to research a topic, find out what's known, compare options from public sources, or write a report that needs sources.
license: Apache-2.0
metadata:
  owner: atlas
  # the steps a run follows when it loads this skill (each with the file it produces); file names adjust to the task
  plan:
    - task: Search from 2 to 4 angles and pick the best sources
      check: you have 3 to 6 good sources
    - task: Read the sources (in one turn), noting each one's URL, date and the figures you will use
      output: notes/sources.md
    - task: Write the report in the format asked (Markdown, or a PDF with filekit)
      output: reports/report.md
      inputs: [notes/sources.md]
    - task: Check every claim against the notes and fix what doesn't match
      inputs: [reports/report.md, notes/sources.md]
    - task: Answer with the short answer, how sure you are, and the report's path
      output: answer
---

# Research report

1. **Pin down the question.** Restate it in one sentence and decide what a good answer contains. Your to-do list is this skill's plan: change it with `update_plan` if the question needs other steps. Ask the user only if the question could mean very different things.
2. **Check memory.** Use `recall` with the question; a past procedure or stored fact may save work.
3. **Search from a few angles.** Run 2 to 4 `web_search` queries with different wording (5 results each is usually enough). Prefer primary sources (`read_skill_file` with `references/source-quality.md` says how to judge them).
4. **Read the best sources.** Fetch 3 to 6 of them with `web_fetch`, in one turn where you can. A source with data you'll compute with (a table, a CSV, a long series): fetch it with `save_as` (e.g. `data/prices.csv`) and work on the file in `run_python`, never by copying its numbers into a call. As you go, add a line per source to `notes/sources.md`: the URL, who published it, its date, and what it says that matters, with the figures you'll use (older steps get summarized; the notes keep them).
5. **Write the report** in the format asked for (Markdown by default, `reports/report.md`; a PDF with `filekit.save_pdf` in `run_python`, charts included), following the skill's template (`read_skill_file` with `templates/report.md`): the answer first, then the findings, each with a numbered citation like [1], then where sources disagree, what's still unknown, and the numbered source list.
6. **Check it.** Every claim has a source; numbers and dates match the sources; nothing in the report comes from memory alone. Fix with `edit_file`.
7. **Answer** with the short answer, how sure you are, and the report's path.

**If something blocks you:** if `web_fetch` is blocked by a rule or a site's bot protection, say which and use another source. If `web_search` fails with "connection refused", search isn't running here: say so, and work from URLs the user gives you or sources you know.
