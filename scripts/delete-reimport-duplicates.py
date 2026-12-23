#!/usr/bin/env python3
"""Delete the re-imported duplicate transactions, keeping the ORIGINAL of each set.

Re-derives the duplicate set live every run — never trusts a saved id list, which
would go stale the moment anything else touched the table.

Two records are copies of ONE payment only when ALL of these hold:
  - same account family (the first word of the account's **Institution, so three Monzo
    pots and Monzo CB are one family; an account that cannot be mapped is a family of
    its own and never matches anything),
  - same date,
  - same amount AND the same sign. A bank issues ONE transactionId for BOTH legs of a
    transfer between two accounts it holds, so a key on the id alone would have deleted
    a real leg of every Monese pot move (finding 20261117-agent-dispatch-1339),
  - the amount is not zero: the 0.00 memo line a bank sends beside a real charge carries
    no money and copies nothing,
  - they share the bank's transactionId, OR its entryReference. The reference catches a
    re-import that came back under a NEW transactionId (14 Lloyds Credit Card copies,
    10 Feb and 18 Aug 2026, which the id alone never saw).

Safety rules, all of which must hold for a record to be deleted:
  1. It is a copy of an older record by the rule above (that older one is kept).
  2. It is the NEWER copy.
  3. It is NOT reconciled.
  4. It carries NO Chart of Accounts category, sub-category, cost, property or tenancy.
A candidate that breaks a rule is SKIPPED and reported, never deleted. The rules
protect individual records; they are not a demand that the whole table be pristine.
A reconciled, categorised duplicate is somebody's decision to unpick by hand.

Records that share a bank id but are not copies are printed as "NOT duplicates", so a
transfer is seen to have been recognised rather than silently dropped.

Dry run by default. To delete, pass --confirm --expect N, where N is the "deletable extra
copies" count the dry run printed. A different count now means the table changed since,
and nothing is deleted. More than 150 at once also needs --max-delete.
"""
import argparse, json, os, re, sys, urllib.error, urllib.parse, urllib.request

API_BASE = os.environ.get("AIRTABLE_API_BASE", "https://api.airtable.com").rstrip("/")
BASE, TX, ACCOUNTS = "appnqjDpqDniH3IRl", "tbln0gzhCAorFc3zB", "tbl1nr0EcX2T62KME"
FIELDS = ["**Raw", "**Plaid TX ID", "**Account", "Account Alias (from **Account)", "**GBP", "**Date",
          "Created", "Reconciled", "*Name", "Chart of Accounts - Category",
          "Chart of Accounts - Sub Category", "Costs", "Property", "Tenancy"]
CLEAN = ["Chart of Accounts - Category", "Chart of Accounts - Sub Category",
         "Costs", "Property", "Tenancy"]
MIN_REFERENCE = 12
DEFAULT_MAX_DELETE = 150


def api(pat, method, path):
    req = urllib.request.Request(
        f"{API_BASE}/v0/{BASE}/{path}", method=method,
        headers={"Authorization": f"Bearer {pat}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.load(r)
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        sys.exit(f"STOPPED: Airtable {method} failed: {e}")


def list_all(pat, table, fields):
    """Every record of a table. A reply with no records list is an error, never zero rows."""
    out, offset = [], None
    while True:
        q = [("pageSize", "100")] + [("fields[]", f) for f in fields]
        if offset:
            q.append(("offset", offset))
        d = api(pat, "GET", f"{table}?" + urllib.parse.urlencode(q))
        if not isinstance(d, dict) or not isinstance(d.get("records"), list):
            sys.exit(f"STOPPED: the reply for table {table} has no records list, so it is an error "
                     "and not an empty table.")
        out += d["records"]
        offset = d.get("offset")
        if not offset:
            return out


def scan(pat):
    return list_all(pat, TX, FIELDS)


def load_families(pat):
    """Account record id -> family: the institution's first word, lowercased."""
    families = {}
    for r in list_all(pat, ACCOUNTS, ["**Institution"]):
        words = str(r["fields"].get("**Institution") or "").split()
        if words:
            families[r["id"]] = words[0].lower()
    return families


def family_key(r, families):
    """(family, mapped). Anything unmapped gets a family nothing else can share."""
    accounts = r["fields"].get("**Account") or []
    if len(accounts) != 1:
        return f"none:{r['id']}", False
    if accounts[0] not in families:
        return f"unmapped:{accounts[0]}", False
    return families[accounts[0]], True


def bank_id(r):
    m = re.search(r'"transactionId"\s*:\s*"([^"]+)"', r["fields"].get("**Raw") or "")
    return m.group(1) if m else None


def entry_reference(r):
    """The bank's own entry reference, or None when absent or too short to identify a payment."""
    m = re.search(r'"entryReference"\s*:\s*"([^"]+)"', r["fields"].get("**Raw") or "")
    ref = m.group(1).strip() if m else ""
    return ref if len(ref) >= MIN_REFERENCE else None


def amount_key(r):
    """(key, is_zero) for the bank's own SIGNED amount."""
    m = re.search(r'"transactionAmount"\s*:\s*\{[^}]*?"amount"\s*:\s*"?(-?[0-9.]+)"?',
                  r["fields"].get("**Raw") or "")
    text = m.group(1) if m else r["fields"].get("**GBP")
    if text is None or text == "":
        return None, False
    try:
        value = float(text)
    except (TypeError, ValueError):
        return None, False
    return str(int(round(value * 100))), round(value, 2) == 0


def duplicate_groups(records):
    """Records sharing a bank id and the bank's signed amount.

    Same key as check_reimport_duplicates in scripts/check-data-invariants.py; the two
    must not drift. find_duplicates() narrows these further before anything is a copy.
    """
    groups = {}
    for r in records:
        b = bank_id(r)
        if not b:
            continue
        key, is_zero = amount_key(r)
        if is_zero:
            continue
        groups.setdefault((b, key), []).append(r)
    return groups


def pence(r):
    """**GBP in signed pence, or None when blank or unreadable."""
    try:
        return int(round(float(r["fields"].get("**GBP")) * 100))
    except (TypeError, ValueError):
        return None


def find_duplicates(records, family_of):
    """(clusters, not_candidates).

    clusters: lists of copies of one payment, oldest first. The first is the one to keep.
    not_candidates: (bank id, records) that share a bank id with something but copy nothing.
    """
    parent = {r["id"]: r["id"] for r in records}

    def root(rid):
        while parent[rid] != rid:
            parent[rid] = parent[parent[rid]]
            rid = parent[rid]
        return rid

    # Links are only ever made inside one (family, date, signed amount) bucket, so joining
    # an id match to a reference match can never chain two different payments together.
    links = {}
    for (b, _amount), group in duplicate_groups(records).items():
        for r in group:
            links.setdefault(r["id"], []).append(("id", b))
    for r in records:
        ref = entry_reference(r)
        if ref and not amount_key(r)[1]:
            links.setdefault(r["id"], []).append(("ref", ref))

    first = {}
    for r in records:
        amount, date = pence(r), r["fields"].get("**Date")
        if not amount or not date:
            continue
        for link in links.get(r["id"], []):
            other = first.setdefault((family_of(r), date, amount, link), r["id"])
            parent[root(r["id"])] = root(other)

    joined = {}
    for r in records:
        joined.setdefault(root(r["id"]), []).append(r)
    clusters = [sorted(c, key=lambda x: (x["fields"].get("Created") or "", x["id"]))
                for c in joined.values() if len(c) > 1]

    clustered = {r["id"] for c in clusters for r in c}
    by_id = {}
    for r in records:
        if bank_id(r):
            by_id.setdefault(bank_id(r), []).append(r)
    not_candidates = []
    for b, group in by_id.items():
        loose = [r for r in group if r["id"] not in clustered]
        if len(group) > 1 and loose:
            not_candidates.append((b, loose))
    return clusters, not_candidates


def split_by_safety(clusters):
    """(doomed, refusals): safety rules 2 to 4, judged record by record."""
    doomed, refusals = [], []
    for copies in clusters:
        keep, extras = copies[0], copies[1:]
        for e in extras:
            f = e["fields"]
            why = []
            if f.get("Reconciled"):
                why.append("already reconciled")
            dirty = [c for c in CLEAN if f.get(c)]
            if dirty:
                why.append("carries " + ", ".join(dirty))
            if why:
                refusals.append((e, keep, "; ".join(why)))
            else:
                doomed.append((e, keep))
    return doomed, refusals


def describe(r):
    return f"{r['id']} {r['fields'].get('**Date')} {r['fields'].get('**GBP')}"


def main(argv):
    ap = argparse.ArgumentParser(description="Delete re-imported duplicate transactions. Dry run by default.",
                                 allow_abbrev=False)
    ap.add_argument("--confirm", action="store_true", help="actually delete (needs --expect)")
    ap.add_argument("--expect", type=int, metavar="N", help="the deletable count the dry run printed")
    ap.add_argument("--max-delete", type=int, default=DEFAULT_MAX_DELETE, metavar="N",
                    help=f"most records one run may delete (default {DEFAULT_MAX_DELETE})")
    args = ap.parse_args(argv)
    if args.confirm and args.expect is None:
        sys.exit("STOPPED: --confirm needs --expect N, the deletable count the dry run printed. Nothing deleted.")

    pat_file = os.environ.get("OD_AIRTABLE_PAT_FILE") or "~/.config/od/airtable_pat"
    with open(os.path.expanduser(pat_file)) as fh:
        pat = fh.read().strip()

    families = load_families(pat)
    records = scan(pat)
    clusters, not_candidates = find_duplicates(records, lambda r: family_key(r, families)[0])
    doomed, refusals = split_by_safety(clusters)

    print(f"scanned {len(records)} transactions, {sum(1 for r in records if bank_id(r))} carrying a bank id, "
          f"{sum(1 for r in records if entry_reference(r))} an entry reference")
    unmapped = sum(1 for r in records if not family_key(r, families)[1])
    print(f"account not mapped to a bank (never matched): {unmapped}")
    print(f"duplicate groups: {len(clusters)}")
    print(f"deletable extra copies: {len(doomed)}")
    for e, keep in doomed:
        print(f"   {describe(e)} keeping {keep['id']} created {(keep['fields'].get('Created') or '')[:10]}")
    print(f"REFUSED (not safe to delete): {len(refusals)}")
    for e, keep, why in refusals:
        print(f"   {describe(e)} copy of {keep['id']} — {why}")
    print(f"same bank id, NOT duplicates: {len(not_candidates)}")
    for _, group in not_candidates:
        print("   " + " | ".join(describe(r) for r in group))

    amounts = [pence(e) / 100 for e, _ in doomed]
    print(f"removes £{sum(a for a in amounts if a > 0):,.2f} of phantom inflow and "
          f"£{-sum(a for a in amounts if a < 0):,.2f} of phantom outflow")

    if not args.confirm:
        print(f"\nDRY RUN — nothing deleted. To apply: --confirm --expect {len(doomed)}")
        return 0

    if len(doomed) != args.expect:
        sys.exit(f"\nSTOPPED: expected {args.expect} to delete, found {len(doomed)}. "
                 "The table changed since the dry run. Nothing deleted.")
    if len(doomed) > args.max_delete:
        sys.exit(f"\nSTOPPED: {len(doomed)} is over the limit of {args.max_delete}. "
                 "Read the list, then raise --max-delete. Nothing deleted.")
    if refusals:
        print(f"\nLeaving {len(refusals)} reconciled/categorised copies in place — each needs its own call.")

    ids = [e["id"] for e, _ in doomed]
    deleted = 0
    for i in range(0, len(ids), 10):
        batch = ids[i:i + 10]
        api(pat, "DELETE", f"{TX}?" + urllib.parse.urlencode([("records[]", r) for r in batch]))
        deleted += len(batch)
        print(f"   deleted {deleted}/{len(ids)}")
    print(f"\nDone. {deleted} duplicate records removed.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
