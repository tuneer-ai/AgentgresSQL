# Profile a table: rows, and for each column its type, blanks, distinct values, and either numeric stats or
# the most common values. Standard library only.
# Run it by reference, with the file's workspace path as input:
#   run_python(script="skill:data-analysis/scripts/profile.py", input="uploads/sales.csv")
# CSV, TSV and Excel (.xlsx) files are read with filekit.read_table. CSV text as input works too.
import csv, io, os, statistics
from collections import Counter
import filekit

def _num(v):
    try:
        return float(str(v).replace(",", "").replace("$", "").strip())
    except (ValueError, AttributeError):
        return None

src = (input or "").strip() if isinstance(input, str) else ""
if src and "\n" not in src and os.path.exists(src):
    rows = filekit.read_table(src)
else:
    rows = list(csv.DictReader(io.StringIO(src)))

profile = {"rows": len(rows), "columns": {}}
for col in (rows[0].keys() if rows else []):
    values = ["" if r.get(col) is None else str(r.get(col)) for r in rows]
    filled = [v for v in values if v.strip() != ""]
    nums = [n for n in (_num(v) for v in filled) if n is not None]
    info = {"blank": len(values) - len(filled), "distinct": len(set(filled))}
    if filled and len(nums) == len(filled):
        info["type"] = "number"
        info.update({"min": min(nums), "max": max(nums), "sum": round(sum(nums), 6),
                     "mean": round(statistics.fmean(nums), 6), "median": statistics.median(nums)})
    else:
        info["type"] = "text"
        info["top"] = Counter(filled).most_common(5)
    profile["columns"][col] = info
profile
