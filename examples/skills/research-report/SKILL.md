---
name: research-report
description: How to research a question on the web and write a cited report in the workspace. Use when asked to research a topic, find out what's known, compare options from public sources, or write a report that needs sources.
license: Apache-2.0
metadata:
  owner: atlas
---

# Research report

1. **Pin down the question.** Restate it in one sentence and decide what a good answer contains. Keep a to-do list with `update_plan`. Ask the user only if the question could mean very different things.
2. **Check memory.** Use `recall` with the question; a past procedure or stored fact may save work.
3. **Search from a few angles.** Run 2 to 4 `web_search` queries with different wording (5 results each is usually enough). Prefer primary sources; see `references/source-quality.md`.
4. **Read the best sources.** Fetch 3 to 6 of them with `web_fetch`. As you go, add a line per source to `notes/sources.md`: the URL, who published it, its date, and what it says that matters.
5. **Write the report** to `reports/<short-name>.md`, following `templates/report.md`: the answer first, then the findings, each with a numbered citation like [1], then where sources disagree, what's still unknown, and the numbered source list.
6. **Check it.** Every claim has a source; numbers and dates match the sources; nothing in the report comes from memory alone. Fix with `edit_file`.
7. **Answer** with the short answer, how sure you are, and the report's path.

**If something blocks you:** if `web_fetch` is blocked by a rule, say which and use another source. If search isn't set up (no search key), say so and ask the user for URLs to read.
