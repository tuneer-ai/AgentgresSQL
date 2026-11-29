---
name: write-document
description: How to write a document (memo, plan, brief, guide, summary) in the workspace - outline first, then draft section by section, then check it. Use when asked to write, draft or rewrite a document.
license: Apache-2.0
metadata:
  owner: atlas
  # the steps a run follows when it loads this skill (each with the file it produces); file names adjust to the task
  plan:
    - task: Outline the document from the template (title, summary, headings that make a point)
      output: docs/document.md
    - task: Draft each section in place
      inputs: [docs/document.md]
      check: no placeholder is left
    - task: Edit for the reader and check facts, names and length
      inputs: [docs/document.md]
    - task: Deliver the format asked (Markdown, or a PDF or Word file made from it in run_python)
      check: the file in the format asked is in the workspace
    - task: Answer with a two-sentence summary and the file's path
      output: answer
---

# Write a document

1. **Know the reader and the job.** Who reads it, what they need to decide or do, and roughly how long it should be. Use what the user said; ask with `ask_user` only if the answer would change the whole document.
2. **Outline first.** Read the skill's template (`read_skill_file` with `templates/outline.md`), then write `docs/document.md` from it: a title, a one-paragraph summary, and headings that each make a point (not "Background"). For anything longer than about two pages, show the outline with `ask_user` and let the user change it before drafting.
3. **Draft section by section** with `edit_file`, replacing each placeholder. If a section needs facts you don't have, use the `research-report` skill's approach, and cite sources.
4. **Edit for the reader.**
   - Put the conclusion first, in each section and in the document.
   - Plain words, short sentences, active voice. Cut filler ("it is important to note", "in order to").
   - Use a list or table only where the reader will scan or compare.
   - Every section earns its place; cut the ones that don't.
5. **Check it.** Read the whole file with `read_file`: facts and numbers are right, names are consistent, it fits the length, and the summary still matches the body.
6. **Deliver the format asked for.** Markdown by default. A PDF: in `run_python`, `filekit.save_pdf('docs/document.pdf', open('docs/document.md').read(), title=...)` (it reads the file itself; don't paste the text). A Word document: `filekit.save_docx('docs/document.docx', open('docs/document.md').read(), title=...)`. A web page: `filekit.save_html(...)` the same way (`style='page'` for a designed one-pager). Slides: `filekit.save_pptx('docs/document.pptx', [{'title': ..., 'bullets': [...]}, ...], title=...)`, one slide per section.
7. **Answer** with a two-sentence summary of the document and its path.
