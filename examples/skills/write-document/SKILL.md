---
name: write-document
description: How to write a document (memo, plan, brief, guide, report) in the workspace - plan it, write it whole in one call, check it once, deliver it. Use when asked for a document to keep as a file. Not for a result that fits in the chat (a summary, a list, interview questions, an email), which is written straight into the answer.
license: Apache-2.0
metadata:
  owner: atlas
  # the steps a run follows when it loads this skill; a document is written whole, so most take one turn
  plan:
    - task: Write the whole document in one write_file call, under outputs/ and named for its subject
      check: the document is under outputs/, named for its subject, with no placeholder left
    - task: Deliver the format asked (Markdown, or a PDF or Word file made from it in run_python)
      check: the file in the format asked is in the workspace
    - task: Answer with a two-sentence summary and the file's path
      output: answer
---

# Write a document

Aim for three turns: write it, deliver the format asked (if not Markdown), answer.

1. **Know the reader and the job.** Who reads it, what they need to decide or do, and roughly how long it should be. Use what the user said; ask with `ask_user` only if the answer would change the whole document. For anything longer than about two pages, show the outline (title and headings) with `ask_user` first.
2. **Write it whole, in one `write_file` call**, as Markdown under `outputs/`, named for its subject (`outputs/data-catalog-design.md`). Plan it before the call, not in the file: no outline file, no placeholders to fill later, no section-by-section edits. Shape:

   ```markdown
   # <Title that says what the document concludes or proposes>

   <One paragraph: what this is, the main point, and what you want the reader to do.>

   ## <First point, as a statement>
   ...

   ## <Next steps or the decision needed>
   <who does what, by when>
   ```

   - Headings make a point ("Batch loads miss the 9am report"), not a topic ("Background").
   - The conclusion comes first, in each section and in the document.
   - Plain words, short sentences, active voice; no filler ("it is important to note", "in order to").
   - A list or table only where the reader will scan or compare. Every section earns its place.
   - Facts you don't have: use the `research-report` skill's approach first, and cite sources.
   - Too long for one call (over about 6,000 words): write the first part, then add the rest with one `edit_file` that replaces a closing marker.
3. **Check it once, without reading it back:** you wrote it, so you know what it says. If something needs fixing (a fact, a name, the length, a summary that no longer matches), fix it with `edit_file`, all the fixes in the same turn. Never write a copy (`document-2.md`), a review file or a second version. A long document you didn't write in this run: check it in one `run_python` call (placeholders, headings, length, the names and numbers that matter).
4. **Deliver the format asked for.** Markdown by default (nothing more to do). A PDF: in `run_python`, `filekit.save_pdf('outputs/data-catalog-design.pdf', open('outputs/data-catalog-design.md').read(), title=...)` (it reads the file itself; don't paste the text). A Word document: `filekit.save_docx(...)` the same way. A web page: `filekit.save_html(...)` (`style='page'` for a designed one-pager). Slides: `filekit.save_pptx('outputs/data-catalog-design.pptx', [{'title': ..., 'bullets': [...]}, ...], title=...)`, one slide per section.
5. **Answer** with a two-sentence summary of the document and its path, and next steps (a shorter version, slides, a PDF, a section to expand).
