---
name: write-document
description: How to write a document (memo, plan, brief, guide, report) in the workspace - outline first, then draft section by section, then check it. Use when asked for a document to keep as a file. Not for a result that fits in the chat (a summary, a list, interview questions, an email), which is written straight into the answer.
license: Apache-2.0
metadata:
  owner: atlas
  # the steps a run follows when it loads this skill (each with the file it produces); file names adjust to the task
  plan:
    - task: Outline the document (title, summary, headings that make a point)
      output: document.md
    - task: Draft each section in place
      inputs: [document.md]
      check: no placeholder is left
    - task: Review it once - edit for the reader and check facts, names and length
      inputs: [document.md]
    - task: Deliver the format asked (Markdown, or a PDF or Word file made from it in run_python)
      check: the file in the format asked is in the workspace
    - task: Answer with a two-sentence summary and the file's path
      output: answer
---

# Write a document

1. **Know the reader and the job.** Who reads it, what they need to decide or do, and roughly how long it should be. Use what the user said; ask with `ask_user` only if the answer would change the whole document.
2. **Outline first**, as one Markdown file named for its subject (`outputs/data-catalog-design.md`), in this shape:

   ```markdown
   # <Title that says what the document concludes or proposes>

   <One paragraph: what this is, the main point, and what you want the reader to do.>

   ## <First point, as a statement>
   <placeholder: what this section shows>

   ## <Next point, as a statement>
   <placeholder>

   ## <Next steps or the decision needed>
   <placeholder: who does what, by when>
   ```

   Headings make a point ("Batch loads miss the 9am report"), not a topic ("Background"). For anything longer than about two pages, show the outline with `ask_user` and let the user change it before drafting.
3. **Draft section by section** with `edit_file`, replacing each placeholder in that one file. Don't make copies or new versions of it (`document-2.md`) as you go. If a section needs facts you don't have, use the `research-report` skill's approach, and cite sources.
4. **Edit for the reader.**
   - Put the conclusion first, in each section and in the document.
   - Plain words, short sentences, active voice. Cut filler ("it is important to note", "in order to").
   - Use a list or table only where the reader will scan or compare.
   - Every section earns its place; cut the ones that don't.
5. **Review it once.** One review pass, after the draft and edit: facts and numbers are right, names are consistent, it fits the length, and the summary still matches the body. A short document: read it once with `read_file`. A long one (over about 20,000 characters, which `read_file` cuts): check it in one `run_python` call (placeholders left, headings, length, the names and numbers you care about) and fix what it finds with `edit_file`. Don't split it into chunk files, write a separate review file, or review it a second time.
6. **Deliver the format asked for.** Markdown by default. A PDF: in `run_python`, `filekit.save_pdf('outputs/data-catalog-design.pdf', open('outputs/data-catalog-design.md').read(), title=...)` (it reads the file itself; don't paste the text). A Word document: `filekit.save_docx('outputs/data-catalog-design.docx', open('outputs/data-catalog-design.md').read(), title=...)`. A web page: `filekit.save_html(...)` the same way (`style='page'` for a designed one-pager). Slides: `filekit.save_pptx('outputs/data-catalog-design.pptx', [{'title': ..., 'bullets': [...]}, ...], title=...)`, one slide per section.
7. **Answer** with a two-sentence summary of the document and its path, and next steps (a shorter version, slides, a PDF, a section to expand).
