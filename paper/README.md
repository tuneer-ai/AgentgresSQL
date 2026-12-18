# Paper

`main.tex` is the PVLDB Volume 20 submission (official template from https://github.com/vldbproceedings/VLDB-Template: `acmart.cls`, `pvldb.sty` and `ACM-Reference-Format.bst` are copied unmodified). Build:

```bash
cd paper && latexmk -pdf main.tex
```

Needs TeX Live with the `libertine`, `inconsolata` (`zi4`), `pgfplots` and `algorithms` packages. The experiments and their raw results are in [`bench/paper`](../bench/paper/README.md).

There are three papers:

- `main.tex`: the system paper (the gate, crash safety, plan memory).
- `reuse/`: the reuse paper (the shared feed of agent-made tools, skills and agents).
- `agentgres/`: both combined into one paper, written for practitioners as well as researchers.
