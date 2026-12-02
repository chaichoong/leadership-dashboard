"""THE MATTER SHEET (fix 3, 2 Dec 2026): what we already hold about a task, built by code at dispatch.

WHY. Measured 18 Nov to 2 Dec 2026: Kevin corrected 32 approval cards with some form of "use what we
already hold". The fact sat in an earlier task, an earlier note of his, a sent email, a brain page or a
record, and the agent did not use it. One fact (how access works with one managing agent) was corrected
four times in eight days on four different tasks. The TRACK RECORD written into Notes at creation is built
once, cuts his words at 220 characters, and the agent's own output cited it on 32 of 72 later tasks.

WHAT. `agent-dispatch.py queue` (the queue a run is handed) builds one sheet per worklist item, fresh,
puts it on the item as `matterSheet` and, when AGENT_RUN_QUEUE is set, writes it to
<folder of the queue file>/matter-sheets/<TASKID>.md. `agent-dispatch.py matter-sheet TASKID [--as-at ISO]`
prints one. Three sections, in this order, every line carrying its source:

  KEVIN SAID BEFORE   his notes on OTHER tasks of the same matter, house, managing agent or contact,
                      newest first, his full words, never cut before the other two sections are.
  THE MATTER SO FAR   every task on the matter and every email found on it, oldest first.
  WHAT WE HOLD        the house's Properties row and compliance page, brain pages whose FILE NAME names
                      the house, the managing agent or a person or organisation in the task (whole words),
                      and the house's entries in the private form facts file.

RULES. Nothing is hidden: a read that failed, a mailbox not searched, a vault that cannot be read or a
section cut for size is a line starting `NOT CHECKED:` at the top of its section. A reply with no
`records` key is a failed read, never zero (finding 20261104-phase-2-1187). Address words alone never
join two matters in THE MATTER SO FAR (the 28 Aug and 28 Sep 2026 lessons): the matter is the sender and
the reference tokens the creation-time TRACK RECORD uses. A same-house note in KEVIN SAID BEFORE is wanted
and says "same house". This sheet only informs: nothing here refuses a submit or a send (a same-matter
refusal at submit was built and removed on 2 Dec 2026).

IMPROVEMENT ROUND (2 Dec 2026, general rules only): a team relayer's address (our mailboxes and the dispatcher's
HUMANS roster) is never an identity; on a bill, invoice or payable task the payee joins other tasks naming it in
their Task Name ("same payee") and the bank's payments to it (the PAID CHECK's own read and payee_words) are
listed; a tenant named in a task with no links brings their live tenancy and house; the house is read from the
Description too (and a street with only one of our houses on it places that house); a task the Description names
by record id joins the matter; WHAT WE HOLD and THE MATTER SO FAR each keep about a quarter of the room; and the
queue reuses a sheet under CACHE_HOURS old while the task and everything it matched are unchanged.

Pure where it can be. Every Airtable and Gmail call goes through the dispatcher module handed in as `d`,
read late, so a test that replaces `d._request` or `d.history_gmail` drives this code unchanged.
"""

import json
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode
from zoneinfo import ZoneInfo

LONDON = ZoneInfo("Europe/London")

# Cost guards (the brief: about 120 seconds a queue and about 14,000 characters a sheet).
QUEUE_BUDGET_SECONDS = 120
SHEET_MAX_CHARS = 14000
PAGE_MAX_CHARS = 2000          # one brain page's text
PAGES_MAX = 5                  # brain pages printed in full on one sheet
MATTER_TASKS_MAX = 100         # tasks read for one matter
GMAIL_DAYS = 730
# One page (the 25 newest messages) per item: the mailbox is paced to two pages a minute, shared with triage.
GMAIL_PAGES = 1
MATTER_KEEP_LINES = 30          # the newest lines of THE MATTER SO FAR kept before any brain page is cut

# The brain vault. MATTER_SHEET_VAULT moves it (tests, and the replay against a backup).
VAULT_ENV = "MATTER_SHEET_VAULT"
DEFAULT_VAULT = os.path.join(os.path.expanduser("~"), "Library/CloudStorage/GoogleDrive-kevin@runpreneur.org.uk",
                             "My Drive", "00 AI Context")
VAULT_FOLDERS = ("Knowledge", "People", "Decisions")
# The private form facts file, the same place scripts/form-facts.js reads.
FORM_FACTS_ENV = "AGENT_FORM_FACTS"
DEFAULT_FORM_FACTS = os.path.join(os.path.expanduser("~"), "knowledge-os", "handover", "form-facts.json")

# Tasks link fields (create-agent-task.py F, certificate_watch.py TF).
TASK_PROPERTIES = "fldZKFvEpJ6NZeFKz"
TASK_TENANTS = "fld6ZcfEogJmeQj2c"
TASK_TENANCIES = "fldmne4RYJU22ICub"

# A managing agent shared by this share of the houses or more is us (self-managed), not an identity.
MANAGER_SHARED_SHARE = 0.4

# SIZE SHARES (improvement round, 2 Dec 2026). WHAT WE HOLD and THE MATTER SO FAR are each guaranteed about a
# quarter of the room; KEVIN SAID BEFORE takes the rest and whatever the other two leave unused.
HOLD_SHARE = 0.25
MATTER_SHARE = 0.25
CUT_RESERVE = 600               # room for the cut lines themselves

# THE BANK ON MONEY TASKS: payments to the payee in this many days, read with the PAID CHECK's own read.
BANK_DAYS = 120
BANK_LINES_MAX = 15
# Tenants and Tenancies (js/config.js tenantName, tenantTenancies, tenProperty, tenStartDate, tenEndDate,
# tenUnitRef). The Property lookup gives the house's short name.
TENANT_NAME = "fldxBKW7QnujSDWqA"
TENANT_TENANCIES = "fldWijr5nOIcKJMP4"
TENANCY_PROPERTY = "fldxfIa0W1nqCbLo2"
TENANCY_START = "fld2rPXwwV8dXb1zF"
TENANCY_END = "fldwHhhKAq4f1nY9e"
TENANCY_UNIT = "fldql2nyQlPfkPP4p"
TX_ACCOUNT_ALIAS = "fldBrjlbeaKFm3WzQ"   # Transactions: account alias (js/config.js txAccountAlias)
# Task ids a Description names ("CHILD OF recX", a digest of tasks): an explicit reference is identity.
REC_ID_RE = re.compile(r"(?<![A-Za-z0-9])rec[A-Za-z0-9]{14}(?![A-Za-z0-9])")
REF_TASKS_MAX = 20

# THE CACHE (improvement round): a sheet built less than CACHE_HOURS ago is reused by the queue when the task's
# own Description, Notes and Approval Outcome and every task it matched are as they were.
CACHE_ENV = "MATTER_SHEET_CACHE"
DEFAULT_CACHE = os.path.join(os.path.expanduser("~"), "knowledge-os", "logs", "matter-sheet", "cache")
CACHE_HOURS = 6

# A bill, invoice or payable task: its payee is the counterparty (rule 2 of the improvement round).
MONEY_PREFIX_RE = re.compile(r"^\s*(?:[A-Z][A-Z +&/()-]*:\s*)*(?:PAYABLE|PAY|BILL|INVOICE)\s*:")
CAPS_BEFORE_BILL_RE = re.compile(r"((?:[A-Z][\w&'.-]*\s+){1,4})(?:invoices?|bills?)\b")
PAYEE_PREFIX_RE = re.compile(r"^\s*(?:[A-Z][A-Z +&/()-]*:\s*)+")
PAYEE_LEAD_RE = re.compile(r"^(?:pay(?:ing)?|paid)\s+(?:the\s+)?", re.I)
PAYEE_END_RE = re.compile(r"\s(?:invoices?|inv|bills?|statement|for|re|ref|due|of)\b|\s[-–—]\s|[,:;(£#]|\d", re.I)

NOT_CHECKED = "NOT CHECKED:"
NOT_BUILT = "NOT BUILT:"

# His stamps: "[YYYY-MM-DD HH:MM] words". The page writes UTC, the dispatcher's archive London time; in
# November to March the two agree, and the sheet reads both as UTC.
FH_STAMP_RE = re.compile(r"^\[(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})[^\]\n]*\][ \t]*", re.M)
SNOOZE_ONLY_RE = re.compile(r"^Knocked back to \d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2})?\s*\.?\s*$", re.I)
VERDICT_ONLY_RE = re.compile(r"^(?:Approved as-is|Approved with minor edits|Approved|Rejected|Changes requested"
                             r"|Done, here is the proof:\s*done)\s*[.!]?\s*$", re.I)
# Lines a robot writes into Feedback History, never his words: the reassign stamp, and the one bulk redo
# instruction a script wrote onto 34 tasks on 8 Sep 2026.
ROBOT_FH_RE = re.compile(r"^(?:REASSIGNED TO CEO\b|Reissue in the new format \(Kevin, 8 Sep 2026\))")
# The Notes stamps THE MATTER SO FAR lists: a card, a carry-out, a send, a post, a wall, a decision card.
MATTER_STAMP_RE = re.compile(r"^(?:SUBMITTED|CARRIED OUT|SENT|POSTED|Escalated|BLOCKER OPEN|BLOCKER CLEARED|"
                             r"HANDED OVER|HANDLED WITHOUT YOU|Decision carried out)", re.I)
EMAIL_RE = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
NAME_ISH_RE = re.compile(r"^[A-Z0-9]")
DATED_STEM_RE = re.compile(r"^\d{4}-\d{2}")


class ReadError(RuntimeError):
    """A read that did not happen. Never the same thing as nothing found."""


# ─── small pure helpers ──────────────────────────────────────────────

def parse_as_at(text):
    """An ISO moment to an aware UTC datetime. A date alone is its first minute, London time."""
    s = str(text or "").strip()
    if not s:
        return None
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return datetime.strptime(s, "%Y-%m-%d").replace(tzinfo=LONDON).astimezone(timezone.utc)
    dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=LONDON)
    return dt.astimezone(timezone.utc)


def _utc(day, hm="00:00", tz=timezone.utc):
    try:
        return datetime.strptime(f"{day} {hm}", "%Y-%m-%d %H:%M").replace(tzinfo=tz).astimezone(timezone.utc)
    except ValueError:
        return None


def note_stamp_time(day, hm):
    """A Notes stamp ("02 Dec 2026", "09:15", London) as UTC. A stamp with no time is its day's last
    minute, so --as-at on that day leaves it out rather than guessing it came first."""
    try:
        d0 = datetime.strptime(day, "%d %b %Y")
    except ValueError:
        return None
    if hm:
        h, mi = (int(x) for x in hm.split(":"))
        d0 = d0.replace(hour=h, minute=mi)
    else:
        d0 = d0.replace(hour=23, minute=59)
    return d0.replace(tzinfo=LONDON).astimezone(timezone.utc)


def before(when, as_at):
    """True when the event may be shown: no --as-at, or dated strictly before it. Undated is never shown
    under --as-at."""
    if as_at is None:
        return True
    return when is not None and when < as_at


def show_time(when):
    return when.astimezone(LONDON).strftime("%d %b %Y %H:%M") if when else "undated"


def whole_phrase(phrase, text):
    """Whole-word, case-blind: "EE" never matches "FEES", "Collins" never matches "Collinson"."""
    phrase = " ".join(str(phrase or "").split())
    if len(phrase) < 3:
        return False
    pat = r"(?<![A-Za-z0-9])" + r"\s+".join(re.escape(w) for w in phrase.split(" ")) + r"(?![A-Za-z0-9])"
    return re.search(pat, str(text or ""), re.I) is not None


def email_of(text):
    m = EMAIL_RE.search(str(text or ""))
    return m.group(0).lower() if m else ""


def display_name(sender):
    """The display name of a From header, quotes and address off."""
    s = re.sub(r"<[^>]*>", " ", str(sender or ""))
    s = EMAIL_RE.sub(" ", s).replace('"', " ")
    return " ".join(s.split())


def relayers(d):
    """Addresses that relay other people's matters: our own mailboxes and the team roster the dispatcher hands
    work to (HUMANS). A relayer is never an identity: one team member forwards dozens of unrelated matters."""
    own = {str(a).lower() for a in (getattr(d, "OWN_ADDRESSES", None) or set())}
    return own | {str(a).lower() for a in (getattr(d, "HUMANS", None) or {})}


def identity_sender(d, f):
    """The task's sender address when it identifies a matter, else '' (no sender, or a relayer)."""
    sender = email_of(f.get(d.AF["inboundSender"]))
    return "" if sender in relayers(d) else sender


def payee_of(name):
    """The payee a bill, invoice or payable task names, or '' (rule 2). The words after the lane prefix, up to
    the first invoice word, dash, comma, number or amount: "PAYABLE: Acme Drains invoice 12 GBP 90" -> "Acme Drains"."""
    name = str(name or "")
    if MONEY_PREFIX_RE.match(name):
        rest = PAYEE_LEAD_RE.sub("", PAYEE_PREFIX_RE.sub("", name).strip())
        cut = PAYEE_END_RE.search(rest)
        phrase = rest[:cut.start()] if cut else rest
    else:
        # No money prefix: only a run of capitalised words directly before "invoice" or "bill" is a payee
        # ("pay Acme Drains invoice 12"); "the gas engineer invoices" names nobody.
        mm = CAPS_BEFORE_BILL_RE.search(name)
        phrase = mm.group(1) if mm else ""
    phrase = _company_core(" ".join(PAYEE_LEAD_RE.sub("", phrase.strip()).split()))
    return phrase if len(phrase) >= 4 else ""


def kevin_notes(fh, approval_feedback="", as_at=None):
    """His notes on one task, oldest first: each Feedback History stamp with ALL its words up to the next
    stamp (a note can run over several lines), plus a live Approval Feedback not archived yet. Snooze-only
    stamps, bare verdicts and robot lines are left out. Under --as-at only stamps strictly before it count,
    and the live box (undated) is left out."""
    fh = str(fh or "")
    marks = list(FH_STAMP_RE.finditer(fh))
    out = []
    for i, mk in enumerate(marks):
        body = fh[mk.end():marks[i + 1].start() if i + 1 < len(marks) else len(fh)].strip()
        if not body or SNOOZE_ONLY_RE.match(body) or VERDICT_ONLY_RE.match(body) or ROBOT_FH_RE.match(body):
            continue
        when = _utc(mk.group(1), mk.group(2))
        if not before(when, as_at):
            continue
        # The page and the dispatcher's archive can both keep the same words: one copy is enough.
        if any(" ".join(body.split()) == " ".join(e["text"].split()) for e in out):
            continue
        out.append({"when": when, "text": body})
    live = str(approval_feedback or "").strip()
    if live and as_at is None and not any(" ".join(live.split()) in " ".join(e["text"].split()) for e in out):
        out.append({"when": None, "text": live, "live": True})
    return out


# ─── reads ───────────────────────────────────────────────────────────

def read_all(d, table, formula=None, fields=None, max_records=None):
    """Every page of a list read. A reply with no `records` list is a ReadError, never an empty list."""
    records, offset = [], None
    while True:
        params = [("pageSize", "100"), ("returnFieldsByFieldId", "true")]
        if formula:
            params.append(("filterByFormula", formula))
        if max_records:
            params.append(("maxRecords", str(max_records)))
        for f in fields or []:
            params.append(("fields[]", f))
        if offset:
            params.append(("offset", offset))
        try:
            body = d._request("GET", f"/{table}?{urlencode(params)}")
        except Exception as exc:                                    # noqa: BLE001
            raise ReadError(f"{table} read failed ({str(exc)[:120]})") from None
        if not isinstance(body, dict) or not isinstance(body.get("records"), list):
            raise ReadError(f"{table} read returned no records key, so it is a failed read, not an empty one")
        records += body["records"]
        offset = body.get("offset")
        if not offset or (max_records and len(records) >= max_records):
            return records[:max_records] if max_records else records


# THE MATTER IS READ OFF IDENTITY FIELDS ONLY: the task's name, its Description and its sender. Notes and
# Agent Output carry every agent's pasted TRACK RECORD, so a term in them joins any task whose record once
# listed an email from that sender: the first live sheet (2 Dec 2026) joined eleven of Roy's payment requests
# to a contractor's EICR booking because Roy's own TRACK RECORDs listed the contractor's mail. The 14 Sep 2026
# lesson in .claude/rules/agent-task-pipeline.md says the same of the alert lane: "a classifier that reads the
# Notes reads every agent's run log". The terms are the TRACK RECORD's own (history_terms).
MATTER_FIELDS = ("name", "description", "inboundSender")


def matter_formula(d, terms):
    parts = []
    for _kind, term in terms:
        q = "'" + str(term).lower().replace("\\", "\\\\").replace("'", "\\'") + "'"
        parts.append("OR(" + ",".join(f"FIND({q}, LOWER({{{fname}}}&''))" for fname in
                                      ("Task Name", "Description", "Inbound Sender")) + ")")
    return "OR(" + ",".join(parts) + ")" if parts else ""


def _matches_terms(rec, terms, d):
    """The formula's own test, in Python, so a reader that ignored the filter can never widen the matter."""
    f = rec.get("fields", {}) or {}
    hay = " ".join(str(f.get(d.AF[k]) or "") for k in MATTER_FIELDS).lower()
    return any(str(term).lower() in hay for _kind, term in terms)


class Context:
    """One per queue (or per matter-sheet call): what every sheet shares, read once, plus the clock."""

    def __init__(self, d, budget=None, clock=None):
        self.d = d
        self.clock = clock or time.monotonic
        self.start = self.clock()
        self.budget = QUEUE_BUDGET_SECONDS if budget is None else budget
        self._notes = None
        self._notes_error = ""
        self._book = None
        self._book_error = ""
        self._vault = None
        self._tenants = None
        self._tenants_error = ""
        self._bank = {}

    def tenants(self):
        """Every Tenants row (name, tenancies), read once per queue."""
        if self._tenants is None and not self._tenants_error:
            try:
                self._tenants = read_all(self.d, self.d.TENANTS_TABLE, None, [TENANT_NAME, TENANT_TENANCIES])
            except ReadError as exc:
                self._tenants_error = str(exc)
        return self._tenants or [], self._tenants_error

    def bank(self, since):
        """Bank lines after `since`, through the PAID CHECK's own read (fetch_bank_lines), once per queue and
        start date. Returns (lines, error). The reader adds the account alias to the same read."""
        if since not in self._bank:
            d, raw = self.d, {}

            def reader(table, formula=None, fields=None):
                rows = read_all(d, table, formula, list(fields or []) + [TX_ACCOUNT_ALIAS])
                for r in rows:
                    raw[r.get("id")] = r
                return rows
            try:
                lines = d.fetch_bank_lines(since, records=reader)
                for b in lines:
                    acc = ((raw.get(b["id"]) or {}).get("fields") or {}).get(TX_ACCOUNT_ALIAS)
                    b["account"] = ", ".join(str(a) for a in acc) if isinstance(acc, list) else str(acc or "")
                self._bank[since] = (lines, "")
            except Exception as exc:                                 # noqa: BLE001
                self._bank[since] = ([], f"the bank read failed ({str(exc)[:120]})")
        return self._bank[since]

    def out_of_time(self):
        return self.clock() - self.start > self.budget

    def notes_tasks(self):
        """Every task carrying a note of Kevin's (Feedback History or the live box): about 900 rows,
        read once per queue."""
        if self._notes is None and not self._notes_error:
            d = self.d
            fields = [d.AF[k] for k in ("name", "status", "feedbackHistory", "approvalFeedback", "inboundSender")]
            fields += [TASK_PROPERTIES, TASK_TENANTS, TASK_TENANCIES]
            try:
                recs = read_all(d, d.TASKS, "OR(LEN({Feedback History}&'')>0, LEN({Approval Feedback}&'')>0)", fields)
                self._notes = [r for r in recs if str((r.get("fields") or {}).get(d.AF["feedbackHistory"]) or "").strip()
                               or str((r.get("fields") or {}).get(d.AF["approvalFeedback"]) or "").strip()]
            except ReadError as exc:
                self._notes_error = str(exc)
        return self._notes or [], self._notes_error

    def book(self):
        """The compliance book (one page per house: manager, kind, bedrooms, certificates), the
        dispatcher's own read."""
        if self._book is None and not self._book_error:
            try:
                self._book = list(self.d.compliance_book_pages())
                if not self._book:
                    self._book_error = "the Properties read returned no houses, so it is treated as a failed read"
            except Exception as exc:                                 # noqa: BLE001
                self._book_error = f"the Properties read failed ({str(exc)[:120]})"
        return self._book or [], self._book_error

    def vault(self):
        """(root, {folder: [file names]}, error). An unreadable vault is said, never a crash."""
        if self._vault is None:
            root = os.environ.get(VAULT_ENV) or DEFAULT_VAULT
            listing, missing = {}, []
            try:
                listing[""] = sorted(n for n in os.listdir(root) if n.endswith(".md"))
            except OSError as exc:
                self._vault = (root, {}, f"the brain vault at {root} could not be read ({exc.__class__.__name__})")
                return self._vault
            for folder in VAULT_FOLDERS:
                try:
                    listing[folder] = sorted(n for n in os.listdir(os.path.join(root, folder)) if n.endswith(".md"))
                except OSError:
                    missing.append(folder + "/")
            err = (f"the brain vault at {root} has no readable {', '.join(missing)}" if missing else "")
            self._vault = (root, listing, err)
        return self._vault


# ─── the three sections ──────────────────────────────────────────────

def _links(v):
    if not isinstance(v, list):
        return []
    return [x.get("id") if isinstance(x, dict) else str(x) for x in v if x]


def _task_link(d, tid):
    return f"https://airtable.com/{d.BASE_ID}/{d.TASKS}/{tid}"


def _manager_identifies(book, manager):
    """A managing agent names a matter only when it is not on most houses (then it is us)."""
    manager = str(manager or "").strip().lower()
    if not manager or not book:
        return False
    same = sum(1 for p in book if str(p.get("manager") or "").strip().lower() == manager)
    return same / len(book) < MANAGER_SHARED_SHARE


def place_houses(d, rec, book):
    """(house ids, how). Every Properties link on the task; else the one house the dispatcher's
    place_task_house reads from the name."""
    f = rec.get("fields", {}) or {}
    ids = [p for p in _links(f.get(TASK_PROPERTIES)) if any(q.get("id") == p for q in book)]
    if ids:
        return ids, "the task's Properties link"
    if not book:
        return [], "the Properties read failed"
    pid, how = d.place_task_house(f.get(d.AF["name"]) or "", book, f)
    if pid:
        return [pid], how
    # Item 5 of the improvement round: the house was read from the task NAME only, so a task whose
    # Description names the house ("the room in the shared house on <street>, <town>") placed none and its
    # same-house notes never reached the sheet. The Description is read the same way, then a street named
    # with no number places the one house on that street (two houses on it place none).
    desc = str(f.get(d.AF["description"]) or "")[:4000]
    pid = d.task_property_id(desc, book)
    if pid:
        return [pid], "the task's Description"
    pid = street_house(str(f.get(d.AF["name"]) or "") + " " + desc, book)
    if pid:
        return [pid], "the street named in the task (the only house on it)"
    return [], how


def street_house(text, book):
    """The one house whose street (its short name without the number, two words or more) the text names
    whole-word, or ''. A street with two of our houses on it names neither."""
    streets = {}
    for p in book:
        street = re.sub(r"^\s*\d+[A-Za-z]?\s+", "", str(p.get("short") or "")).strip()
        if street != str(p.get("short") or "").strip() and len(street.split()) >= 2:
            streets.setdefault(street.lower(), []).append(p.get("id"))
    hits = {s: ids for s, ids in streets.items() if whole_phrase(s, text)}
    if len(hits) == 1:
        ids = next(iter(hits.values()))
        return ids[0] if len(ids) == 1 else ""
    return ""


def named_tenant(d, ctx, rec, book, ref_time):
    """Rule 4: a task with no Properties, Tenants or Tenancies link that names a person matching exactly one
    Tenants row by full name brings that tenant's live tenancy and its house. Returns (lines, checks, house ids)."""
    f = rec.get("fields", {}) or {}
    if _links(f.get(TASK_PROPERTIES)) or _links(f.get(TASK_TENANTS)) or _links(f.get(TASK_TENANCIES)):
        return [], [], []
    text = " ".join(str(f.get(d.AF[k]) or "") for k in ("name", "description"))[:4000]
    rows, err = ctx.tenants()
    if err:
        return [], [f"{NOT_CHECKED} the Tenants table could not be read to match a name in the task: {err}"], []
    hits = []
    for r in rows:
        nm = " ".join(str((r.get("fields") or {}).get(TENANT_NAME) or "").split())
        if len(nm.split()) >= 2 and whole_phrase(nm, text):
            hits.append((nm, r))
    if not hits:
        return [], [], []
    if len({r.get("id") for _n, r in hits}) > 1:
        return [f"- tenant: {len(hits)} Tenants rows match names in the task ("
                + ", ".join(sorted({n for n, _r in hits})) + "), so none is used"], [], []
    nm, r = hits[0]
    tlink = f"https://airtable.com/{d.BASE_ID}/{d.TENANTS_TABLE}/{r.get('id')}"
    lines = [f"- tenant {nm} ({r.get('id')}, matched by full name in the task) [{tlink}]"]
    live, house_ids = [], []
    for ty in _links((r.get("fields") or {}).get(TENANT_TENANCIES)):
        try:
            got = d._request("GET", f"/{d.TENANCIES_TABLE}/{ty}?returnFieldsByFieldId=true")
        except Exception as exc:                                     # noqa: BLE001
            return lines, [f"{NOT_CHECKED} tenancy {ty} could not be read ({str(exc)[:100]})"], []
        tf = (got or {}).get("fields") if isinstance(got, dict) else None
        if not isinstance(tf, dict):
            return lines, [f"{NOT_CHECKED} tenancy {ty} read returned no record"], []
        start, end = str(tf.get(TENANCY_START) or "")[:10], str(tf.get(TENANCY_END) or "")[:10]
        day = ref_time.astimezone(LONDON).date().isoformat()
        if (start and start > day) or (end and end < day):
            continue
        prop = tf.get(TENANCY_PROPERTY)
        prop = str(prop[0] if isinstance(prop, list) and prop else prop or "").strip()
        unit = tf.get(TENANCY_UNIT)
        unit = str(unit[0] if isinstance(unit, list) and unit else unit or "")
        hid = next((p.get("id") for p in book if prop and prop.lower() in (str(p.get("short") or "").strip().lower(),
                                                                            str(p.get("name") or "").strip().lower())), "")
        if hid and hid not in house_ids:
            house_ids.append(hid)
        live.append(f"    live tenancy {ty}: {unit or 'unit not set'}, from {start or 'start not set'} to "
                    f"{end or 'no end date'}, house {prop or 'not set'}"
                    + (f" ({hid})" if hid else " (not matched to a Properties row)")
                    + f" [https://airtable.com/{d.BASE_ID}/{d.TENANCIES_TABLE}/{ty}]")
    lines += live or ["    no live tenancy on this tenant"]
    return lines, [], house_ids


def ref_tasks(d, rec):
    """Tasks the Description names by record id (an explicit reference is the same matter). (records, checks)."""
    f = rec.get("fields", {}) or {}
    me = rec.get("id")
    ids = []
    for i in REC_ID_RE.findall(str(f.get(d.AF["description"]) or "")):
        if i != me and i not in ids:
            ids.append(i)
    ids = ids[:REF_TASKS_MAX]
    if not ids:
        return [], []
    formula = "OR(" + ",".join(f"RECORD_ID()='{i}'" for i in ids) + ")"
    try:
        got = read_all(d, d.TASKS, formula)
    except ReadError as exc:
        return [], [f"{NOT_CHECKED} the tasks this one names by id could not be read: {exc}"]
    return [t for t in got if t.get("id") in ids], []


def payee_tasks(d, rec, payee):
    """Rule 2: other tasks whose Task Name names the payee, whole-word. (records, checks)."""
    if not payee:
        return [], []
    q = "'" + payee.lower().replace("\\", "\\\\").replace("'", "\\'") + "'"
    try:
        got = read_all(d, d.TASKS, f"FIND({q}, LOWER({{Task Name}}&''))", max_records=MATTER_TASKS_MAX)
    except ReadError as exc:
        return [], [f"{NOT_CHECKED} the task board could not be searched for the payee {payee}: {exc}"]
    me = rec.get("id")
    return [t for t in got if t.get("id") != me
            and whole_phrase(payee, (t.get("fields") or {}).get(d.AF["name"]) or "")], []


def bank_lines(d, ctx, payee, ref_time, as_at):
    """Rule 3: payments to the payee in the BANK_DAYS days to the sheet's moment, newest first, read with the
    PAID CHECK's own read and matched with its own payee_words. (lines, checks)."""
    words = d.payee_words(payee)
    if not words:
        return [], [f"{NOT_CHECKED} the bank: the payee \"{payee}\" has no word the PAID CHECK can match on"]
    since = (ref_time.astimezone(LONDON).date() - timedelta(days=BANK_DAYS)).isoformat()
    rows, err = ctx.bank(since)
    if err:
        return [], [f"{NOT_CHECKED} {err}, so payments to {payee} are not listed"]
    day = ref_time.astimezone(LONDON).date().isoformat()
    hits = [b for b in rows if b["amount"] < 0 and words <= d.payee_words(b["name"], bank=True)
            and (as_at is None or b["date"] < day)]
    hits.sort(key=lambda b: b["date"], reverse=True)
    head = (f"- bank: payments to {payee} (words {', '.join(sorted(words))}) from {since} to {day}, "
            "the PAID CHECK's own read")
    if not hits:
        return [head + ": none found"], []
    out = [head + ":"]
    for b in hits[:BANK_LINES_MAX]:
        out.append(f"    {b['date']} £{abs(b['amount']):,.2f} from {b.get('account') or 'account not set'} "
                   f"\"{b['name'][:60]}\" ({b['id']})")
    if len(hits) > BANK_LINES_MAX:
        out.append(f"    and {len(hits) - BANK_LINES_MAX} older payment(s) not listed")
    return out, []


TIER_FIRST = ("same matter", "same payee", "same contact")


def section_kevin(d, ctx, rec, matter_ids, houses, book, as_at, payee_ids=()):
    """KEVIN SAID BEFORE: (lines, NOT CHECKED lines, searched line, sources). Same-matter, same-payee and
    same-contact notes come first, then same-house and same-agent ones; newest first within each.
    `sources` names every task whose notes were used, with the size of its notes, for the cache key."""
    f = rec.get("fields", {}) or {}
    me = rec.get("id")
    sender = identity_sender(d, f)
    relay = relayers(d)
    payee_ids = set(payee_ids or ())
    tenants = set(_links(f.get(TASK_TENANTS)))
    tenancies = set(_links(f.get(TASK_TENANCIES)))
    by_id = {p.get("id"): p for p in book}
    managers = {}
    for h in houses:
        page = by_id.get(h) or {}
        mgr = str(page.get("manager") or "").strip()
        if mgr and _manager_identifies(book, mgr):
            managers[mgr.lower()] = (mgr, str(page.get("managerEmail") or "").strip().lower())
    manager_houses = {p.get("id") for p in book if str(p.get("manager") or "").strip().lower() in managers}
    notes, err = ctx.notes_tasks()
    checks = []
    if err:
        checks.append(f"{NOT_CHECKED} Kevin's notes on other tasks could not be read: {err}")
    found, sources = [], []
    for t in notes:
        tid = t.get("id")
        if tid == me:
            continue
        tf = t.get("fields", {}) or {}
        tname = str(tf.get(d.AF["name"]) or "")
        why = []
        if tid in matter_ids:
            why.append("same matter")
        if tid in payee_ids:
            why.append("same payee")
        t_houses = set(_links(tf.get(TASK_PROPERTIES)))
        if not t_houses and book:
            placed = d.task_property_id(tname, book)
            if placed:
                t_houses = {placed}
        if houses and t_houses & set(houses):
            why.append("same house")
        if managers and ((t_houses & manager_houses - set(houses))
                         or any(whole_phrase(mg, tname) for mg, _e in managers.values())
                         or any(e and email_of(tf.get(d.AF["inboundSender"])) == e for _m, e in managers.values())):
            why.append("same managing agent")
        t_sender = email_of(tf.get(d.AF["inboundSender"]))
        if t_sender in relay:
            t_sender = ""
        if ((sender and t_sender == sender) or (tenants & set(_links(tf.get(TASK_TENANTS))))
                or (tenancies & set(_links(tf.get(TASK_TENANCIES))))):
            why.append("same contact")
        if not why:
            continue
        sources.append((tid, len(str(tf.get(d.AF["feedbackHistory"]) or "")),
                        len(str(tf.get(d.AF["approvalFeedback"]) or ""))))
        for n in kevin_notes(tf.get(d.AF["feedbackHistory"]), tf.get(d.AF["approvalFeedback"]), as_at):
            found.append((n, tid, tname, why))
    found.sort(key=lambda x: (x[0]["when"] is not None, x[0]["when"] or datetime.min.replace(tzinfo=timezone.utc)),
               reverse=True)
    # The live box (undated) is the newest of all, so it sorts first; then same-matter notes before same-house
    # ones (stable sorts, so newest first holds inside each group).
    found.sort(key=lambda x: 0 if any(w in TIER_FIRST for w in x[3]) else 1)
    found.sort(key=lambda x: 0 if x[0].get("live") else 1)
    lines = []
    for n, tid, tname, why in found:
        when = "now, in the Approval Feedback box" if n.get("live") else show_time(n["when"])
        lines.append(f"- {when}, on {tid} \"{tname[:90]}\" ({'; '.join(why)}) [{_task_link(d, tid)}]:\n"
                     + "\n".join("    " + ln for ln in n["text"].splitlines()))
    looked = ["other tasks of this matter"]
    if payee_ids:
        looked.append(f"{len(payee_ids)} other task(s) naming the payee")
    if houses:
        looked.append("the same house (" + ", ".join(str((by_id.get(h) or {}).get("short") or h) for h in houses) + ")")
    else:
        looked.append("no house (none linked or named)")
    looked.append(("the same managing agent (" + ", ".join(m for m, _e in managers.values()) + ")") if managers
                  else "no managing agent that names a matter")
    looked.append("the same contact (" + ", ".join(x for x in (
        sender and f"sender {sender}", tenants and f"{len(tenants)} tenant link(s)",
        tenancies and f"{len(tenancies)} tenancy link(s)") if x) + ")" if (sender or tenants or tenancies)
                  else "no contact (no sender, tenant or tenancy)")
    raw_sender = email_of(f.get(d.AF["inboundSender"]))
    if raw_sender and raw_sender in relay:
        looked.append(f"the sender {raw_sender} relays for the team, so it is not used as an identity")
    return lines, checks, "searched: " + "; ".join(looked), sources


def matter_terms(d, rec):
    """The creation-time TRACK RECORD's own terms: the sender's address and the reference tokens in the name
    and description (create-agent-task.py track_record_for). Never an address word."""
    f = rec.get("fields", {}) or {}
    sender = identity_sender(d, f)
    text = " ".join(str(f.get(d.AF[k]) or "") for k in ("name", "description"))[:2000]
    return d.history_terms([sender] if sender else [], d.reference_tokens(text))


def matter_tasks(d, rec, terms):
    """Other tasks on the matter's terms, the formula's own test applied again in Python. (records, checks)."""
    me = rec.get("id")
    if not terms:
        return [], []
    try:
        got = read_all(d, d.TASKS, matter_formula(d, terms), max_records=MATTER_TASKS_MAX)
    except ReadError as exc:
        return [], [f"{NOT_CHECKED} the task board could not be searched for this matter: {exc}"]
    checks = ([f"{NOT_CHECKED} more than {MATTER_TASKS_MAX} tasks matched; only {MATTER_TASKS_MAX} were read"]
              if len(got) >= MATTER_TASKS_MAX else [])
    return [t for t in got if t.get("id") != me and _matches_terms(t, terms, d)], checks


def section_matter(d, ctx, rec, terms, as_at, joined=None, gmail=True):
    """THE MATTER SO FAR: (lines oldest first, NOT CHECKED lines, matter task ids, searched line).
    `joined` is [(task record, label)] found by the board searches (the matter's terms, a task named by id,
    the payee); gmail=False leaves the mailbox out (the cache check needs only the ids)."""
    me = rec.get("id")
    checks, events, ids = [], [], {me}
    tasks = [(rec, "")]
    seen = {me}
    for t, label in joined or []:
        if t.get("id") not in seen:
            seen.add(t.get("id"))
            tasks.append((t, label))
    for t, label in tasks:
        tid = t.get("id")
        ids.add(tid)
        tf = t.get("fields", {}) or {}
        name = str(tf.get(d.AF["name"]) or "").strip()[:90]
        status = d.sel(tf.get(d.AF["status"]))
        link = _task_link(d, tid)
        mine = " (this task)" if tid == me else (f" ({label})" if label else "")
        try:
            opened = datetime.fromisoformat(str(t.get("createdTime") or "").replace("Z", "+00:00"))
        except ValueError:
            opened = None
        if before(opened, as_at):
            events.append((opened, f"task opened{mine}: {tid} \"{name}\" (status now: {status or 'unknown'})", link))
        for mk in d.NOTE_STAMP_RE.finditer(str(tf.get(d.AF["notes"]) or "")):
            text = mk.group("text").strip()
            if not MATTER_STAMP_RE.match(text):
                continue
            when = note_stamp_time(mk.group("day"), mk.group("time"))
            if before(when, as_at):
                events.append((when, f"{tid}{mine}: {text[:240]}", link))
        comp = str(tf.get(d.AF["completion"]) or "")[:10]
        if comp and status in ("Completed", "Cancelled"):
            when = _utc(comp, "23:59", LONDON)
            if before(when, as_at):
                events.append((when, f"{tid}{mine} {status.lower()}: \"{name}\"", link))
    searched = "searched: tasks"
    if not gmail:
        pass
    elif terms:
        try:
            mail, note = d.history_gmail(terms, GMAIL_DAYS, max_pages=GMAIL_PAGES)
        except Exception as exc:                                     # noqa: BLE001
            mail, note = [], f"Gmail not searched ({str(exc)[:80]})"
        if note:
            checks.append(f"{NOT_CHECKED} {note}")
        else:
            searched += " and Gmail (the triage mailbox)"
        for e in mail:
            when = _utc(str(e.get("date") or "")[:10], str(e.get("date") or "")[11:16] or "00:00", LONDON)
            if before(when, as_at):
                events.append((when, f"email {e.get('text', '')}", e.get("link") or ""))
    else:
        checks.append(f"{NOT_CHECKED} Gmail was not searched: the task has no sender address and no reference "
                      "to search for, so only this task is listed")
    events.sort(key=lambda x: x[0] or datetime.min.replace(tzinfo=timezone.utc))
    lines = [f"- {show_time(w)}: {text}" + (f" [{link}]" if link else "") for w, text, link in events]
    term_txt = ", ".join(f"{k} {v}" for k, v in terms) or "nothing (no sender, no reference)"
    return lines, checks, ids, f"{searched} for {term_txt}"


def _brain_terms(d, rec, houses, book):
    """The names a brain page's file name may carry: the house (short and full), its managing agent, the
    sender's display name and the organisation in the sender's address."""
    f = rec.get("fields", {}) or {}
    by_id = {p.get("id"): p for p in book}
    terms = []
    for h in houses:
        p = by_id.get(h) or {}
        for k in ("short", "name", "manager"):
            v = str(p.get(k) or "").strip()
            if v and v not in terms:
                terms.append(v)
    sender = str(f.get(d.AF["inboundSender"]) or "")
    addr = email_of(sender)
    if addr in relayers(d):
        return terms                     # a team relayer's own page is not this matter's
    dn = display_name(sender)
    if dn and len(dn) >= 4:
        terms.append(dn)
    if addr:
        org = addr.split("@", 1)[1].split(".")[0]
        if len(org) >= 4 and org not in ("gmail", "googlemail", "hotmail", "outlook", "yahoo", "icloud", "live"):
            terms.append(org)
    return terms


def _company_core(name):
    return re.sub(r"\b(?:ltd|limited|llp|plc)\.?$", "", str(name or "").strip(), flags=re.I).strip()


def brain_pages(d, ctx, rec, houses, book):
    """[(path, why)] of brain pages whose file name names the house, the managing agent, or a person or
    organisation in the task, plus the NOT CHECKED line if the vault could not be read."""
    root, listing, err = ctx.vault()
    checks = [f"{NOT_CHECKED} {err}"] if err else []
    if not listing:
        return [], checks
    f = rec.get("fields", {}) or {}
    task_text = " ".join(str(f.get(d.AF[k]) or "") for k in ("name", "description"))[:4000]
    terms = _brain_terms(d, rec, houses, book)
    hits, seen = [], set()
    for folder, names in listing.items():
        for n in names:
            stem = n[:-3]
            path = os.path.join(root, folder, n) if folder else os.path.join(root, n)
            why = ""
            core = _company_core(stem)
            for t in terms:
                if whole_phrase(t, stem) or (len(core) >= 4 and whole_phrase(core, t)):
                    why = f"its name matches \"{t}\""
                    break
            # A person or organisation named in the task itself: a page named like a proper name (capital or
            # digit first, not a dated decision) whose whole name is in the task's own words.
            if (not why and folder in ("People", "Knowledge") and NAME_ISH_RE.match(stem)
                    and not DATED_STEM_RE.match(stem) and len(core) >= 4 and whole_phrase(core, task_text)):
                why = "the task names it"
            if why and path not in seen:
                seen.add(path)
                hits.append((path, why))
    return hits, checks


def page_block(path, why, root):
    rel = os.path.relpath(path, root)
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            text = fh.read()
    except OSError as exc:
        return [f"- {NOT_CHECKED} brain page {rel} could not be read ({exc.__class__.__name__})"]
    flags = [ln.strip() for ln in text.splitlines() if ln.strip().upper().startswith("NOT CHECKED")]
    checked = [ln.strip() for ln in text.splitlines() if ln.strip().startswith("Checked against live records:")]
    out = [f"- brain page {rel} ({why}) [{path}]"]
    for fl in flags:
        out.append(f"    FLAG ON THE PAGE: {fl[:400]}")
    out.append("    " + (checked[-1] if checked else "Checked against live records: no such line on the page"))
    body = text.strip()
    cut = len(body) > PAGE_MAX_CHARS
    body = body[:PAGE_MAX_CHARS]
    out += ["    " + ln for ln in body.splitlines() if ln.strip()]
    if cut:
        out.append(f"    (page cut at {PAGE_MAX_CHARS} characters: read the rest at {path})")
    return out


def form_fact_lines(houses):
    path = os.environ.get(FORM_FACTS_ENV) or DEFAULT_FORM_FACTS
    if not os.path.exists(path):
        return [f"- form facts: no file at {path}"], []
    try:
        with open(path, encoding="utf-8") as fh:
            store = json.load(fh)
        props = store.get("properties") or {}
        owners = store.get("owners") or {}
    except (OSError, ValueError, AttributeError) as exc:
        return [], [f"{NOT_CHECKED} the form facts file {path} could not be read ({exc.__class__.__name__})"]
    lines = []
    for h in houses:
        p = props.get(h) if isinstance(props, dict) else None
        if not isinstance(p, dict):
            lines.append(f"- form facts: nothing held for house {h} [{path}]")
            continue
        lines.append(f"- form facts for house {h} ({p.get('address', '')}) [{path}]")
        for key, fact in sorted((p.get("facts") or {}).items()):
            if isinstance(fact, dict):
                lines.append(f"    {key}: {fact.get('value', '')} (source: {str(fact.get('source', ''))[:90]}, "
                             f"{fact.get('date', '')})")
        # The owner's personal facts (date of birth, phone) stay in the file for the forms that ask: the
        # sheet names the owner only.
        owner = owners.get(p.get("owner")) if isinstance(owners, dict) else None
        if isinstance(owner, dict) or p.get("owner"):
            lines.append(f"    owner: {(owner or {}).get('name') or p.get('owner')} (owner facts: form-facts.js lines)")
    if not houses:
        lines.append("- form facts: no house on this task, so none read")
    return lines, []


def house_lines(d, houses, how, book, book_err):
    if book_err:
        return [], [f"{NOT_CHECKED} {book_err}"]
    if not houses:
        return [f"- house: none placed ({how})"], []
    by_id = {p.get("id"): p for p in book}
    out = []
    for h in houses:
        p = by_id.get(h)
        if not p:
            out.append(f"- house {h}: linked, but not in the Properties read")
            continue
        out.append(f"- house {p.get('short') or p.get('name')} ({h}, placed by {how}) "
                   f"[https://airtable.com/{d.BASE_ID}/{d.PROPERTIES_TABLE}/{h}]")
        out.append(f"    address: {p.get('name', '')}; kind: {p.get('kind') or 'not set'}; "
                   f"bedrooms: {p.get('bedrooms') if p.get('bedrooms') not in (None, '') else 'not set'}")
        out.append(f"    managed by: {p.get('manager') or 'not set'}"
                   + (f" ({p.get('managerEmail')})" if p.get("managerEmail") else ""))
        holds = p.get("holds") or {}
        if holds:
            out.append("    holds: " + "; ".join(f"{t} {it.get('state', '')} {it.get('renewalDate') or ''}".strip()
                                                 for t, it in sorted(holds.items())))
        issues = p.get("issues") or []
        if issues:
            out.append("    compliance issues: " + "; ".join(
                f"{i.get('type')} {i.get('state')}" + (f" ({i.get('unitName')})" if i.get("unitName") else "")
                for i in issues))
    return out, []


def section_hold(d, ctx, rec, houses, how, book, book_err, extra_blocks=()):
    """WHAT WE HOLD as (blocks, checks, page flags). A block is one unit for the size cut: the house lines, each
    extra block (the named tenant, the bank), the form facts, then each brain page. The size cut drops whole
    blocks from the end, so the brain pages go first and the house row last."""
    blocks, checks = [], []
    h_lines, h_checks = house_lines(d, houses, how, book, book_err)
    checks += h_checks
    if h_lines:
        blocks.append(h_lines)
    for b in extra_blocks:
        if b:
            blocks.append(list(b))
    hits, b_checks = brain_pages(d, ctx, rec, houses, book)
    checks += b_checks
    root = ctx.vault()[0]
    shown = hits[:PAGES_MAX]
    if len(hits) > PAGES_MAX:
        checks.append(f"{NOT_CHECKED} {len(hits) - PAGES_MAX} more brain pages matched and are not printed: "
                      + "; ".join(os.path.relpath(p, root) for p, _w in hits[PAGES_MAX:]))
    if not hits and not b_checks:
        blocks.append(["- brain pages: none whose file name names this house, its managing agent, the sender "
                       "or a person or organisation in the task"])
    f_lines, f_checks = form_fact_lines(houses)
    checks += f_checks
    if f_lines:
        blocks.append(f_lines)
    is_page = [False] * len(blocks)
    for p, why in shown:
        blocks.append(page_block(p, why, root))
        is_page.append(True)
    return blocks, checks, is_page


# ─── assembly ────────────────────────────────────────────────────────

def _section(title, searched, checks, lines, empty):
    head = [title, searched] + checks
    return head + (lines if lines else [empty])


def _cost(lines):
    return sum(len(x) + 1 for x in lines)


def _fit_front(units, room):
    """Keep units from the front while they fit (KEVIN SAID BEFORE is newest first; WHAT WE HOLD is in its
    order of importance). Returns (kept, dropped)."""
    kept, used = [], 0
    for i, u in enumerate(units):
        c = _cost(u)
        if used + c > room:
            return kept, units[i:]
        kept.append(u)
        used += c
    return kept, []


def share_out(budget, k_need, m_need, h_need):
    """Rule 6: WHAT WE HOLD and THE MATTER SO FAR are each guaranteed about a quarter; KEVIN SAID BEFORE takes
    the rest and any share left unused; what Kevin's notes leave goes back to the other two."""
    budget = max(budget, 0)
    h_alloc = min(h_need, int(budget * HOLD_SHARE))
    m_alloc = min(m_need, int(budget * MATTER_SHARE))
    k_alloc = budget - h_alloc - m_alloc
    spare = max(0, k_alloc - k_need)
    k_alloc -= spare
    give = min(spare, h_need - h_alloc)
    h_alloc += give
    spare -= give
    m_alloc += min(spare, m_need - m_alloc)
    return k_alloc, m_alloc, h_alloc


def assemble_sheet(header, k, m, h, max_chars=None):
    """The sheet's text from its three sections, cut to the cap by rule 6. Each section is
    (searched line, checks, units, empty line). Kevin's units are notes (newest and same-matter first), the
    matter's are single lines (oldest first, so the newest win by cutting from the front), the hold's are
    blocks in order of importance."""
    max_chars = SHEET_MAX_CHARS if max_chars is None else max_chars
    (k_s, k_c, k_u, k_e), (m_s, m_c, m_u, m_e), (h_s, h_c, h_u, h_e, is_page) = k, m, h

    def render(kc, ku, mc, mu, hc, hu):
        s1 = _section("KEVIN SAID BEFORE", k_s, kc, [ln for u in ku for ln in u], k_e)
        s2 = _section("THE MATTER SO FAR", m_s, mc, [ln for u in mu for ln in u], m_e)
        s3 = _section("WHAT WE HOLD", h_s, hc, [ln for u in hu for ln in u], h_e)
        return "\n".join(header + s1 + [""] + s2 + [""] + s3) + "\n"

    text = render(k_c, k_u, m_c, m_u, h_c, h_u)
    if len(text) <= max_chars:
        return text
    fixed = len(render(k_c, [], m_c, [], h_c, []))
    budget = max_chars - fixed - CUT_RESERVE
    k_alloc, m_alloc, h_alloc = share_out(budget, _cost([ln for u in k_u for ln in u]),
                                          _cost([ln for u in m_u for ln in u]), _cost([ln for u in h_u for ln in u]))
    k_keep, k_drop = _fit_front(k_u, k_alloc)
    m_rev, m_drop = _fit_front(list(reversed(m_u)), m_alloc)
    m_keep = list(reversed(m_rev))
    h_pairs = list(zip(h_u, is_page))
    kept_pairs, dropped_pairs = [], []
    used = 0
    for u, pg in h_pairs:
        c = _cost(u)
        if used + c <= h_alloc:
            kept_pairs.append((u, pg))
            used += c
        else:
            dropped_pairs.append((u, pg))
    kc, mc, hc = list(k_c), list(m_c), list(h_c)
    if m_drop:
        mc.insert(0, f"{NOT_CHECKED} cut for size: the {len(m_drop)} oldest line(s) of the matter are left out; "
                  "open the tasks named here for the rest")
    pages_out = [u for u, pg in dropped_pairs if pg]
    other_out = [u for u, pg in dropped_pairs if not pg]
    if other_out:
        hc.insert(0, f"{NOT_CHECKED} cut for size: {len(other_out)} block(s) of records left out, the first lines: "
                  + "; ".join(u[0][:80] for u in other_out))
    if pages_out:
        hc.insert(0, f"{NOT_CHECKED} cut for size: {len(pages_out)} brain page(s) left out, read them yourself: "
                  + "; ".join(u[0].split(" [", 1)[-1].rstrip("]") for u in pages_out))
    if k_drop:
        kc.insert(0, f"{NOT_CHECKED} cut for size: Kevin's {len(k_drop)} oldest note(s) here are left out "
                  "(same-house ones before same-matter ones)")
    text = render(kc, k_keep, mc, m_keep, hc, [u for u, _pg in kept_pairs])
    return text[:max_chars]


def build_sheet(d, ctx, rec, as_at=None, now=None, cache=False):
    """The sheet's text for one task record (read by id, fields by id). With cache=True (the queue), a sheet
    built under CACHE_HOURS ago is reused when the task and everything it matched are unchanged."""
    now = now or datetime.now(timezone.utc)
    ref_time = as_at or now
    f = rec.get("fields", {}) or {}
    tid = rec.get("id")
    name = str(f.get(d.AF["name"]) or "")
    book, book_err = ctx.book()
    houses, how = place_houses(d, rec, book)
    t_lines, t_checks, t_houses = named_tenant(d, ctx, rec, book, ref_time)
    if not houses and t_houses:
        houses, how = t_houses, "the named tenant's live tenancy"
    terms = matter_terms(d, rec)
    m_tasks, j_checks = matter_tasks(d, rec, terms)
    r_tasks, r_checks = ref_tasks(d, rec)
    payee = payee_of(name)
    p_tasks, p_checks = payee_tasks(d, rec, payee)
    joined = ([(t, "") for t in m_tasks] + [(t, "named by id in this task") for t in r_tasks]
              + [(t, "same payee") for t in p_tasks])
    matter_ids = {rec.get("id")} | {t.get("id") for t in m_tasks} | {t.get("id") for t in r_tasks}
    payee_ids = {t.get("id") for t in p_tasks}
    k_lines, k_checks, k_searched, sources = section_kevin(d, ctx, rec, matter_ids, houses, book, as_at, payee_ids)
    key = ""
    if cache and as_at is None:
        key = cache_key(d, rec, matter_ids | payee_ids, sources)
        hit = cache_read(tid, key, now)
        if hit:
            return hit
    m_lines, m_checks, _ids, m_searched = section_matter(d, ctx, rec, terms, as_at, joined)
    m_checks = j_checks + r_checks + p_checks + m_checks
    if payee:
        m_searched += f"; other tasks naming the payee \"{payee}\" (whole words, Task Name only)"
    extra = []
    h_extra_checks = list(t_checks)
    if t_lines:
        extra.append(t_lines)
    if payee:
        b_lines, b_checks = bank_lines(d, ctx, payee, ref_time, as_at)
        extra.append(b_lines)
        h_extra_checks += b_checks
    blocks, h_checks, is_page = section_hold(d, ctx, rec, houses, how, book, book_err, extra)
    h_checks = h_extra_checks + h_checks
    if as_at is not None:
        m_checks.append(f"{NOT_CHECKED} built as at {show_time(as_at)}: events, notes and emails after it are left "
                        "out, but each task's status and the brain pages and records are as they stand now")
    built = f"built {show_time(now)}" + (f", as at {show_time(as_at)}" if as_at else "")
    header = [f"MATTER SHEET for {tid} \"{name[:120]}\" ({built})",
              "Read this before anything else. Use what it holds, never ask Kevin for something on it, "
              "and quote the line you relied on.", ""]
    k_units = [[ln] if "\n" not in ln else ln.split("\n") for ln in k_lines]
    h_searched = ("searched: the Properties row and compliance page, the brain vault's file names, the form facts file"
                  + ("; the tenant the task names" if t_lines or t_checks else "")
                  + ("; the bank (payments to the payee)" if payee else ""))
    text = assemble_sheet(header,
                          (k_searched, k_checks, k_units, "- none found"),
                          (m_searched, m_checks, [[ln] for ln in m_lines], "- nothing found"),
                          (h_searched, h_checks, blocks, "- nothing found", is_page))
    if cache and key:
        cache_write(tid, key, now, text)
    return text


# ─── the cache (rule 7) ──────────────────────────────────────────────

def cache_dir():
    return os.environ.get(CACHE_ENV) or DEFAULT_CACHE


def cache_key(d, rec, ids, sources):
    """What must be unchanged for a cached sheet to stand: the task's own Description, Notes and Approval
    Outcome, the set of tasks it matched, and the size of Kevin's notes on every task section 1 used."""
    import hashlib
    f = rec.get("fields", {}) or {}
    blob = json.dumps([str(f.get(d.AF["description"]) or ""), str(f.get(d.AF["notes"]) or ""),
                       str(f.get(d.AF["approvalOutcome"]) or ""), sorted(i for i in ids if i),
                       sorted(sources)], sort_keys=True, default=str)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def cache_read(tid, key, now):
    path = os.path.join(cache_dir(), f"{tid}.json")
    try:
        with open(path, encoding="utf-8") as fh:
            got = json.load(fh)
        built = datetime.fromisoformat(got["built"])
    except (OSError, ValueError, KeyError, TypeError):
        return ""
    if got.get("key") != key or not (timedelta(0) <= now - built < timedelta(hours=CACHE_HOURS)):
        return ""
    text = str(got.get("text") or "")
    first, _, rest = text.partition("\n")
    first = re.sub(r"\(built ([^)]*)\)$", lambda mm: f"(built {mm.group(1)}, reused {show_time(now)})", first)
    return first + "\n" + rest


def cache_write(tid, key, now, text):
    folder = cache_dir()
    try:
        os.makedirs(folder, exist_ok=True)
        final = os.path.join(folder, f"{tid}.json")
        tmp = f"{final}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"key": key, "built": now.isoformat(), "text": text}, fh)
        os.replace(tmp, final)
    except OSError as exc:
        print(f"matter sheet cache not written for {tid} ({exc.__class__.__name__})", file=sys.stderr)


def not_built(tid, why):
    return (f"MATTER SHEET for {tid}\n{NOT_BUILT} {why}. Build it by hand before anything else: "
            f"python3 scripts/agent-dispatch.py matter-sheet {tid}\n")


def sheet_for_id(d, ctx, tid, as_at=None, cache=False):
    try:
        rec = d.get_task(tid)
    except Exception as exc:                                         # noqa: BLE001
        return not_built(tid, f"the task could not be read ({str(exc)[:120]})")
    if not isinstance(rec, dict) or rec.get("id") != tid:
        return not_built(tid, "the task read returned no record")
    return build_sheet(d, ctx, rec, as_at=as_at, cache=cache)


def write_sheet_file(queue_path, tid, text):
    """<folder of the queue file>/matter-sheets/<TASKID>.md, through a temp file and os.replace."""
    folder = os.path.join(os.path.dirname(os.path.abspath(queue_path)), "matter-sheets")
    os.makedirs(folder, exist_ok=True)
    final = os.path.join(folder, f"{tid}.md")
    tmp = f"{final}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.replace(tmp, final)
    return final


def attach_to_queue(q, d, queue_path="", ctx=None):
    """Put a sheet on every worklist item (and in its file beside the queue when a path is given), within
    one time budget. Returns the count line. Never raises: a sheet that fails says so on the item."""
    ctx = ctx or Context(d)
    work = q.get("worklist") or []
    built = budget = failed = reused = 0
    write_err = ""
    for item in work:
        tid = item.get("id")
        if ctx.out_of_time():
            text = not_built(tid, f"time budget ({QUEUE_BUDGET_SECONDS} seconds for the whole queue) ran out")
            budget += 1
        else:
            try:
                text = sheet_for_id(d, ctx, tid, cache=True)
            except Exception as exc:                                 # noqa: BLE001
                text = not_built(tid, f"the build failed ({exc.__class__.__name__}: {str(exc)[:120]})")
            if text.startswith(f"MATTER SHEET for {tid}\n{NOT_BUILT}"):
                failed += 1
            else:
                built += 1
                reused += 1 if ", reused " in text.split("\n", 1)[0] else 0
        item["matterSheet"] = text
        if queue_path:
            try:
                write_sheet_file(queue_path, tid, text)
            except OSError as exc:
                write_err = f"; sheet files not written ({exc.__class__.__name__})"
    line = (f"matter sheets: {built} built of {len(work)} worklist items"
            + (f" ({reused} reused from the cache)" if reused else "")
            + (f", {budget} not built (time budget)" if budget else "")
            + (f", {failed} not built (read failed)" if failed else "") + write_err)
    counts = q.setdefault("counts", {})
    counts["matterSheetsBuilt"] = built
    counts["matterSheetsNotBuilt"] = budget + failed
    counts["matterSheetsReused"] = reused
    q["matterSheetSummary"] = line
    return line
