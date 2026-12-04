# Work with files: documents, spreadsheets, images

**You want** to hand an agent files and get files back: summarize a PDF, clean up a spreadsheet, turn notes into a slide deck, read a screenshot.

Pingu does this out of the box ([install Pingu](../guide/pingu.md)).

## In Studio

Attach files with **+** in the chat box (or drag them in), and ask:

- *"Summarize this contract and list the deadlines."*
- *"Clean up this CSV and make a chart of revenue by month."*
- *"Turn these notes into a 6-slide deck."*
- *"What's wrong in this screenshot?"*

Files the agent makes show as cards under the answer: click one to preview it beside the conversation, copy it or download it.

## Where files go

| Folder | What's there |
|---|---|
| `uploads/` | What you attached. Never changed: editing one saves a copy under `outputs/` |
| `outputs/` | Everything the agent makes. A file from an earlier message is never overwritten; the new one gets its own name (`report-2.docx`) |

PDFs, Word and PowerPoint files you attach also get their text extracted beside them (`uploads/contract.pdf.txt`), the quickest way for a model to read them. Images are looked at directly with `view_image`.

## What it can make

Python in a sandbox, with openpyxl, xlsxwriter, python-docx, python-pptx and pypdf, plus `filekit`, which makes Word, PDF, Excel and PowerPoint files, charts, dashboards and diagrams in one call. Pyodide's packages (pandas, numpy, matplotlib…) work once allowed:

```sql
SELECT agentsql.allow_python_package('pandas');
```

```bash
agentsql python-packages fetch pandas matplotlib     # on each executor's machine
```

## Large files

Files over 1 MB keep their bytes in a file store, so a conversation can hold up to 10 GB (1 GB a file):

| `AGENTSQL_FILE_STORE` | Where the bytes go |
|---|---|
| unset | `~/.agentsql/files` on the machine |
| `s3://bucket/prefix` | S3 (use this with executors on several machines) |
| `off` | the database only (1 MB text, 10 MB binary, 40 MB a conversation) |

Give Studio and executors the same setting.

## Why it works this way

- **Attachments are never changed** so you always have the original, and can see exactly what the agent started from.
- **Outputs never overwrite earlier ones** so every version a conversation produced is kept: ask for changes and you can still go back.
- **Text is extracted from documents up front** because reading text is the quickest and cheapest way for a model into a PDF or Word file; the original is still there for tables and layout.
- **Large files live in a file store,** not the database, so a conversation can hold big spreadsheets and videos without slowing your database down.
