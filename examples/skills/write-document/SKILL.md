---
name: write-document
description: How to write a document (memo, plan, brief, guide, summary) in the workspace - outline first, then draft section by section, then check it. Use when asked to write, draft or rewrite a document.
license: Apache-2.0
metadata:
  owner: atlas
---

# Write a document

1. **Know the reader and the job.** Who reads it, what they need to decide or do, and roughly how long it should be. Use what the user said; ask with `ask_user` only if the answer would change the whole document.
2. **Outline first.** Write `docs/<short-name>.md` from `templates/outline.md`: a title, a one-paragraph summary, and headings that each make a point (not "Background"). For anything longer than about two pages, show the outline and let the user change it before drafting.
3. **Draft section by section** with `edit_file`, replacing each placeholder. If a section needs facts you don't have, use the `research-report` skill's approach, and cite sources.
4. **Edit for the reader.**
   - Put the conclusion first, in each section and in the document.
   - Plain words, short sentences, active voice. Cut filler ("it is important to note", "in order to").
   - Use a list or table only where the reader will scan or compare.
   - Every section earns its place; cut the ones that don't.
5. **Check it.** Read the whole file with `read_file`: facts and numbers are right, names are consistent, it fits the length, and the summary still matches the body.
6. **Deliver the format asked for.** Markdown by default. A PDF: in `run_python`, `filekit.save_pdf('docs/<short-name>.pdf', open('docs/<short-name>.md').read(), title=...)` (it reads the file itself; don't paste the text). An HTML page: have Python write it from the Markdown.
7. **Answer** with a two-sentence summary of the document and its path.
