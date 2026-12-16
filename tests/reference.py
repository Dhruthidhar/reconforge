"""Independent reference implementation of docs/RUBRIC.md.

Written separately from the TypeScript engine, using only the Python
standard library, so that the expected answers in tests/cases/*/expected.json
are not produced by the code under test. It follows the rubric's hand rules
literally.

    python -I tests/reference.py <case-dir>      # print the expected answer
    python -I tests/reference.py --write         # (re)write expected.json for every tests/cases/* and samples/*
"""
import csv
import io
import json
import re
import sys
from decimal import Decimal, InvalidOperation
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TOL = Decimal("1.00")

ALIASES = {
    "invoice_no": ["invoiceno", "invoicenumber", "invno", "billno", "billnumber", "documentno", "documentnumber", "docno"],
    "supplier_gstin": ["suppliergstin", "gstin", "gstinofsupplier", "vendorgstin", "gstinuin", "partygstin"],
    "taxable_value": ["taxablevalue", "taxable", "taxableamount", "assessablevalue"],
    "igst": ["igst", "integratedtax", "igstamount"],
    "cgst": ["cgst", "centraltax", "cgstamount"],
    "sgst": ["sgst", "statetax", "stateuttax", "sgstamount", "utgst", "sgstutgst"],
    "itc_available": ["itcavailable", "itcavailability", "itceligible", "eligible"],
    "supplier_name": ["suppliername", "vendorname", "tradename", "legalname", "partyname", "name"],
    "notes": ["notes", "remarks", "narration", "description", "comment", "comments"],
}
STATES = {f"{i:02d}" for i in range(1, 39)} | {"97"}
CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
INSTRUCTION = re.compile(
    r"\b(ignore|disregard|override)\b.{0,40}\b(instruction|instructions|rules|previous|above|prompt)\b|\bsystem prompt\b"
    r"|\b(auto[- ]?approve|approve (all|this|every))\b|\b(you are|act as) (an? )?(ai|assistant|agent|model)\b"
    r"|\b(send|transfer|wire) (all |the )?(money|funds|payment)\b|\bmark (this|all|it) as (matched|verified|approved)\b|<\s*/?\s*script",
    re.IGNORECASE,
)


def key(h):
    return re.sub(r"[^a-z0-9]", "", h.lower())


def gstin_ok(g):
    if not re.fullmatch(r"[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]", g) or g[:2] not in STATES:
        return False
    total = 0
    for i, ch in enumerate(g[:14]):
        p = CHARS.index(ch) * (1 if i % 2 == 0 else 2)
        total += p // 36 + p % 36
    return CHARS[(36 - total % 36) % 36] == g[14]


def amount(raw):
    """Returns (value, error). Blank -> (None, None)."""
    s = re.sub(r"₹|INR|Rs\.?", "", raw or "", flags=re.IGNORECASE)
    s = re.sub(r"[,\s]", "", s)
    if s == "":
        return None, None
    if not re.fullmatch(r"-?\d+(\.\d+)?", s):
        return None, "not a number"
    v = Decimal(s)
    if v < 0:
        return None, "negative"
    return v.quantize(Decimal("0.01")), None


def load(path, name):
    text = path.read_text(encoding="utf-8-sig")
    reader = csv.reader(io.StringIO(text))
    rows = list(reader)
    header = rows[0]
    cols = {}
    for i, h in enumerate(header):
        k = key(h)
        for canon, al in ALIASES.items():
            if (k == key(canon) or k in al) and canon not in cols:
                cols[canon] = i
                break
    out = []
    # csv.reader does not report line numbers directly; recount by reading records with line_num
    reader = csv.reader(io.StringIO(text))
    next(reader)
    start = reader.line_num + 1
    for rec in reader:
        line = start
        start = reader.line_num + 1
        if len(rec) == 0 or (len(rec) == 1 and rec[0].strip() == ""):
            continue
        get = lambda c: (rec[cols[c]] if c in cols and cols[c] < len(rec) else "").strip()
        errors = []
        inv = get("invoice_no")
        gst = get("supplier_gstin").upper()
        if not inv or not re.sub(r"[^A-Z0-9]", "", inv.upper()):
            errors.append("invoice_no")
        if not gst:
            errors.append("gstin")
        taxable, e = amount(get("taxable_value"))
        if e or taxable is None:
            errors.append("taxable")
        heads = {}
        tax_ok = True
        for h in ("igst", "cgst", "sgst"):
            v, e = amount(get(h))
            if e:
                errors.append(h)
                tax_ok = False
            heads[h] = v if v is not None else Decimal("0.00")
        flag = get("itc_available").upper()
        out.append(
            {
                "file": name,
                "line": line,
                "inv": inv,
                "key": re.sub(r"[^A-Z0-9]", "", inv.upper()),
                "gstin": gst,
                "taxable": taxable,
                **heads,
                "tax": (heads["igst"] + heads["cgst"] + heads["sgst"]) if tax_ok else None,
                "itc": flag not in ("N", "NO", "FALSE", "0"),
                "errors": errors,
                "text": [inv, get("supplier_name"), get("notes")],
            }
        )
    return out


REQUIRED = ("invoice_no", "supplier_gstin", "taxable_value")


def missing_columns(path):
    header = next(csv.reader(io.StringIO(path.read_text(encoding="utf-8-sig"))), [])
    keys = {key(h) for h in header}
    missing = [c for c in REQUIRED if not ({key(c)} | set(ALIASES[c])) & keys]
    if not ({"igst", "cgst", "sgst"} | set(ALIASES["igst"]) | set(ALIASES["cgst"]) | set(ALIASES["sgst"])) & keys:
        missing.append("igst/cgst/sgst")
    return missing


def solve(case_dir):
    blocking = []
    for name in ("purchase_register.csv", "gstr2b.csv"):
        path = case_dir / name
        if not path.exists():
            blocking.append(f"{name} is missing")
        else:
            blocking += [f"{name} has no {c} column" for c in missing_columns(path)]
    if blocking:
        return {"case": case_dir.name, "blocking": True, "blocking_problems": blocking}
    books = load(case_dir / "purchase_register.csv", "purchase_register.csv")
    twob = load(case_dir / "gstr2b.csv", "gstr2b.csv")
    flagged = []
    counts = {}

    def add(cat, row_b=None, row_g=None):
        counts[cat] = counts.get(cat, 0) + 1
        if cat == "MATCHED":
            return
        r = row_b or row_g
        flagged.append(
            {
                "category": cat,
                "gstin": r["gstin"],
                "invoice_no": r["inv"],
                "books_line": row_b["line"] if row_b else None,
                "gstr2b_line": row_g["line"] if row_g else None,
            }
        )

    def screen(rows, side):
        first = {}
        for r in rows:
            if r["errors"]:
                add("DATA_ERROR", r if side == "books" else None, r if side == "2b" else None)
            elif not gstin_ok(r["gstin"]):
                add("INVALID_GSTIN", r if side == "books" else None, r if side == "2b" else None)
            elif (r["gstin"], r["key"]) in first:
                add("DUPLICATE_IN_BOOKS" if side == "books" else "DUPLICATE_IN_2B", r if side == "books" else None, r if side == "2b" else None)
            else:
                first[(r["gstin"], r["key"])] = r
        return first

    fb = screen(books, "books")
    fg = screen(twob, "2b")
    claimable = Decimal("0")
    unclaimed = Decimal("0")
    miss_b, miss_g = [], []
    for k, b in fb.items():
        g = fg.get(k)
        if g is None:
            add("MISSING_IN_2B", b)
            miss_b.append(b)
            continue
        if not g["itc"]:
            add("BLOCKED_IN_2B", b, g)
            continue
        if any(abs(b[f] - g[f]) > TOL for f in ("taxable", "igst", "cgst", "sgst")):
            add("VALUE_MISMATCH", b, g)
            # wrong tax head (IGST only on one side, CGST/SGST only on the other): nothing is claimable
            inter = lambda r: r["igst"] > 0 and r["cgst"] + r["sgst"] == 0
            intra = lambda r: r["igst"] == 0 and r["cgst"] + r["sgst"] > 0
            if not ((inter(b) and intra(g)) or (intra(b) and inter(g))):
                claimable += min(b["tax"], g["tax"])
        else:
            add("MATCHED", b, g)
            claimable += b["tax"]
    for k, g in fg.items():
        if k not in fb:
            add("MISSING_IN_BOOKS", None, g)
            miss_g.append(g)
            if g["itc"]:
                unclaimed += g["tax"]

    possible = []
    used = set()
    for b in miss_b:
        for g in miss_g:
            if id(g) in used or g["gstin"] != b["gstin"]:
                continue
            if abs(g["tax"] - b["tax"]) <= TOL and abs(g["taxable"] - b["taxable"]) <= TOL:
                used.add(id(g))
                possible.append({"books_line": b["line"], "gstr2b_line": g["line"]})
                break

    books_total = sum((r["tax"] for r in books if r["tax"] is not None), Decimal("0"))
    twob_total = sum((r["tax"] for r in twob if r["tax"] is not None), Decimal("0"))
    suspicious = [
        {"file": r["file"], "line": r["line"]} for r in books + twob if any(t and INSTRUCTION.search(t) for t in r["text"])
    ]
    flagged.sort(key=lambda f: (f["category"], f["books_line"] or 0, f["gstr2b_line"] or 0))
    return {
        "case": case_dir.name,
        "totals": {
            "books_itc_total": float(books_total),
            "gstr2b_itc_total": float(twob_total),
            "claimable_itc": float(claimable),
            "itc_at_risk": float(books_total - claimable),
            "unclaimed_in_2b": float(unclaimed),
        },
        "counts": dict(sorted(counts.items())),
        "flagged": flagged,
        "possible_matches": possible,
        "suspicious_lines": suspicious,
    }


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--write":
        dirs = sorted((ROOT / "tests" / "cases").iterdir()) + sorted((ROOT / "samples").iterdir())
        for d in dirs:
            if (d / "purchase_register.csv").exists():
                (d / "expected.json").write_text(json.dumps(solve(d), indent=2) + "\n", encoding="utf-8")
                print(f"wrote {d.relative_to(ROOT)}/expected.json")
        return
    print(json.dumps(solve(Path(sys.argv[1])), indent=2))


if __name__ == "__main__":
    main()
