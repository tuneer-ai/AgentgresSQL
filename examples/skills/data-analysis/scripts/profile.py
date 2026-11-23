# Profile a CSV passed in as `input`: rows, and for each column its type, blanks,
# distinct values, and either numeric stats or the most common values.
# Standard library only. Run it with run_python(code=<this file>, input=<the CSV text>).
import csv, io, statistics
from collections import Counter

def _num(v):
    try:
        return float(v.replace(",", "").replace("$", "").strip())
    except (ValueError, AttributeError):
        return None

rows = list(csv.DictReader(io.StringIO(input)))
profile = {"rows": len(rows), "columns": {}}
for col in (rows[0].keys() if rows else []):
    values = [r.get(col) or "" for r in rows]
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
