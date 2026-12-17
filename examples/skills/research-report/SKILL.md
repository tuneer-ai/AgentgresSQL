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
      output: work/sources.md
    - task: Write the whole report in one call, in the format asked (Markdown, or a PDF with filekit), under outputs/ and named for its subject
      inputs: [work/sources.md]
      check: every claim has a source, and numbers and dates match the notes
    - task: Answer with the short answer, how sure you are, and the report's path
      output: answer
---

# Research report

1. **Pin down the question** in one sentence and decide what a good answer contains. Your to-do list is this skill's plan: change it with `update_plan` if the question needs other steps. Ask the user only if the question could mean very different things.
2. **Check memory** with `recall`: a stored fact or past procedure may save work.
3. **Search from 2 to 4 angles** with `web_search`, in one turn (5 results each is usually enough). Prefer primary sources (`references/source-quality.md` says how to judge them: read it with `read_skill_file` in the same turn, if you need it).
4. **Read 3 to 6 of the best sources** with `web_fetch`, in one turn. Data you'll compute with (a table, a CSV, a long series): fetch it with `save_as` (e.g. `work/prices.csv`) and work on the file in `run_python`. Write one line per source to `work/sources.md`: URL, publisher, date, and the figures you'll use (older steps get summarized; the notes keep them).
5. **Write the report** in the format asked for (Markdown by default, named for its subject, e.g. `outputs/ev-battery-costs.md`; a PDF with `filekit.save_pdf` in `run_python`), in this shape:

   ```markdown
   # <The question, as a title>

   **Answer:** <two or three sentences that answer the question directly>
   **Confidence:** <high, medium or low, and why in a few words>

   ## Findings
   - <finding> [1]

   ## Where sources disagree
   ## What's still unknown
   ## Sources
   1. <Title>, <publisher>, <date>. <URL>
   ```
6. **Check it once, without reading it back** (you wrote it): every claim has a source, numbers and dates match the notes, nothing comes from memory alone. Fix what doesn't with `edit_file`, all the fixes in the same turn.
7. **Answer** with the short answer, how sure you are, the report's path, and next steps.

**If something blocks you:** if `web_fetch` is blocked by a rule or a site's bot protection, say which and use another source. If `web_search` fails with "connection refused", search isn't running here: say so, and work from URLs the user gives you or sources you know.
