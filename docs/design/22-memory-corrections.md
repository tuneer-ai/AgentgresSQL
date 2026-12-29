# 22 — Corrections that reach derived memory

Status: built (Dec 2026). Builds on memory ([07-memory.md](07-memory.md)), the context graph
([19-context-graph.md](19-context-graph.md)) and rules ([21-neurosymbolic-reasoning.md](21-neurosymbolic-reasoning.md)).

## 1. Why

Wang et al., *Long-Term Memory as a Database Workload* (arXiv:2612.36815, Dec 2026), describe agent memory as six
operations and ask which kinds of database serve them. Compared with Agentgres:

| Operation | In Agentgres | Gap |
|---|---|---|
| Consolidation | Plans and facts as a run finishes; a model reads the run afterwards, in the background | One model call for each run; several runs aren't read together |
| Indexing | Facts, vectors and graph in one database, with history kept | None that matters: one transaction covers all three |
| Updating | A new value supersedes the old one; `AS OF` reads the past | **What was built on the old value isn't told.** This document |
| Compression | Long runs and conversations are summarized | Stored facts are never summarized |
| Forgetting | `FORGET RUN`, `FORGET FACT`, `fact_ttl_days`, evidence decay for plans | Nothing goes because it is unused or unimportant |
| Retrieval | By words, meaning and connections; rules for multi-step questions | No spatial queries. Confidence isn't combined across sources |

The paper answers with several databases side by side. Its first open problem is then what an update means across them.
Agentgres doesn't have that problem, because there is one store. Its second open problem is ours too: a corrected fact
leaves the summaries and conclusions made from it as they were. That one matters most for Pingu, because it is how a
right memory still gives a wrong answer.

## 2. Example

1. Pingu looks up *launch review — day: Tuesday* and remembers *press note — send by: Monday*, because of it. It also
   writes `outputs/week.md`, which says the launch review is on Tuesday.
2. Someone corrects the day to Wednesday.
3. The press note and `week.md` are now **out of date**: `"launch review — day: Tuesday" is now "Wednesday"`. So is
   anything worked out from the press note.
4. The next lookup says so next to the fact. If Pingu made the correction itself, `remember` lists what it affects, so it
   can fix that in the same task.

Nothing is changed or deleted by itself. The old conclusion may still be right.

## 3. How it is known

**What was read.** A step whose result names facts by `fact_id` records them in `memory.fact_reads`, and so does the note
of what is known at the start of a run. Reads count for the whole conversation. Only facts the person may see count.

**What rests on it** (`memory.rests_on`), in one of two ways:

| | When | How sure |
|---|---|---|
| Declared | The agent gives `because` to `remember`, with ids it looked up. Any other id is refused, with how to fix it | The agent says so |
| Repeated | A fact it saves, or a text file it writes, contains both the subject and the value of a fact it read | The text shows it |

Being in the same conversation isn't enough. One lookup returns many facts, and marking everything written after it
would teach people to ignore the marks.

A file is compared again each time it is written, so correcting the text clears its mark.

## 4. What is out of date

`memory.outdated` works it out when asked, following any number of facts in between. Nothing is stored that could itself
go out of date. A basis counts as changed when it was replaced, retracted or forgotten, unless the same value has been
recorded again since.

**It ends when** the fact is remembered again (with what it rests on now), a person states or confirms it, or the file is
rewritten or confirmed.

**Rules.** A fact that is out of date has trust `expired` (21 §7). It can still block a conclusion, but not support one.

## 5. Who sees what

- A person sees out-of-date facts they may see, and files of their own conversations.
- The reason names the changed fact only to those who may see it. Others read "something it rests on changed".
- After `FORGET RUN`, the reason is "something it rests on was forgotten", without what it said.
- Only a person can confirm. An agent has to say the fact again, and it stays `inferred`.

## 6. Limits

- An agent that works something out and doesn't say from what, in other words than the original, isn't caught.
- Files made by code (Word, Excel, PDF) aren't compared, only text files. For a text file over 1 MB, only its start is.
- Learned plans, skills and answers already sent aren't marked.
- It starts with reads made after upgrading. Older memories have no record of what they came from.

## 7. Next, from the same paper

In the order they would help Pingu: letting unused, unimportant facts fade from lookups; summaries of what is known about
one thing, which can now be marked when a fact under them changes; and a benchmark of memory under many writers at once.
Agreement between sources raising confidence needs calibration first, as the paper says.
