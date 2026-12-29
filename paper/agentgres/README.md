# Agentgres (combined PVLDB paper)

This paper brings together the two earlier papers: the system paper in `../main.tex` (the gate, crash safety, plan memory) and the reuse paper in `../reuse/` (the shared feed of agent-made tools, skills and agents). It is written so that practitioners can follow it as well as database researchers.

- `main.tex`: LaTeX source.
- `main.pdf`: the built paper.

Build with `latexmk -pdf main.tex`. `latexmkrc` points LaTeX at the PVLDB template files in `../`, and the bibliography is `../reuse/references.bib`, so nothing is copied.

Every number comes from an existing benchmark:

| Section | Source |
|---|---|
| 8.1 to 8.4 (scripted model) | `bench/paper/` and `docs/memory-benchmark.md` (see `bench/paper/README.md`) |
| 8.5 (Claude Sonnet 5.5) | `bench/reuse-workload.ts`, `bench/claude-code-workload.ts` and `bench/multi-server.ts` (see `bench/results/README.md`) |
