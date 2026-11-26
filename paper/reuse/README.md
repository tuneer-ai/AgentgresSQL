# One Feed, Many Agents (PVLDB draft)

This is the second AgentSQL paper. It covers agent-made tools, skills and agents shared through a feed in the database: reusability, cost and time savings, and fewer near-duplicate tools and skills. It's separate from the system paper in `../main.tex`.

- `main.tex`: LaTeX source, in the official PVLDB template (the `acmart.cls`, `pvldb.sty` and `ACM-Reference-Format.bst` files are copied unmodified).
- `main.pdf`: the built paper.
- `paper.md`: the same paper as Markdown.

Build: `latexmk -pdf main.tex`. This needs TeX Live with the `libertine`, `inconsolata` (`zi4`), `newtx` and `pgfplots` packages.

Every number comes from the benchmarks in `../../bench` (see `bench/results/README.md`):

| Section | Script | Results |
|---|---|---|
| 7.1, 7.2, 7.5 | `bench/reuse-workload.ts` | `bench/results/run1-before-fixes.*`, `run2-after-fixes.*` |
| 7.3 | `bench/claude-code-workload.ts` | `bench/results/claude-code-run.json` |
| 7.4 | `bench/multi-server.ts` | `bench/results/multi-server.*` |
