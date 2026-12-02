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

Pure where it can be. Every Airtable and Gmail call goes through the dispatcher module handed in as `d`,
read late, so a test that replaces `d._request` or `d.history_gmail` drives this code unchanged.
"""

import json
import os
import re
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
    return ([pid] if pid else []), how


def section_kevin(d, ctx, rec, matter_ids, houses, book, as_at):
    """KEVIN SAID BEFORE: lines (newest first) and the NOT CHECKED lines."""
    f = rec.get("fields", {}) or {}
    me = rec.get("id")
    sender = email_of(f.get(d.AF["inboundSender"]))
    if sender in getattr(d, "OWN_ADDRESSES", set()):
        sender = ""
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
    found = []
    for t in notes:
        tid = t.get("id")
        if tid == me:
            continue
        tf = t.get("fields", {}) or {}
        tname = str(tf.get(d.AF["name"]) or "")
        why = []
        if tid in matter_ids:
            why.append("same matter")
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
        if ((sender and t_sender == sender) or (tenants & set(_links(tf.get(TASK_TENANTS))))
                or (tenancies & set(_links(tf.get(TASK_TENANCIES))))):
            why.append("same contact")
        if not why:
            continue
        for n in kevin_notes(tf.get(d.AF["feedbackHistory"]), tf.get(d.AF["approvalFeedback"]), as_at):
            found.append((n, tid, tname, why))
    found.sort(key=lambda x: (x[0]["when"] is not None, x[0]["when"] or datetime.min.replace(tzinfo=timezone.utc)),
               reverse=True)
    # The live box (undated) is the newest of all, so it sorts first.
    found.sort(key=lambda x: 0 if x[0].get("live") else 1)
    lines = []
    for n, tid, tname, why in found:
        when = "now, in the Approval Feedback box" if n.get("live") else show_time(n["when"])
        lines.append(f"- {when}, on {tid} \"{tname[:90]}\" ({'; '.join(why)}) [{_task_link(d, tid)}]:\n"
                     + "\n".join("    " + ln for ln in n["text"].splitlines()))
    looked = ["other tasks of this matter"]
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
    return lines, checks, "searched: " + "; ".join(looked)


def matter_terms(d, rec):
    """The creation-time TRACK RECORD's own terms: the sender's address and the reference tokens in the name
    and description (create-agent-task.py track_record_for). Never an address word."""
    f = rec.get("fields", {}) or {}
    sender = email_of(f.get(d.AF["inboundSender"]))
    text = " ".join(str(f.get(d.AF[k]) or "") for k in ("name", "description"))[:2000]
    return d.history_terms([sender] if sender else [], d.reference_tokens(text))


def section_matter(d, ctx, rec, terms, as_at):
    """THE MATTER SO FAR: (lines oldest first, NOT CHECKED lines, matter task ids, searched line)."""
    me = rec.get("id")
    checks, events, ids = [], [], {me}
    tasks = [rec]
    if terms:
        try:
            got = read_all(d, d.TASKS, matter_formula(d, terms), max_records=MATTER_TASKS_MAX)
            tasks += [t for t in got if t.get("id") != me and _matches_terms(t, terms, d)]
            if len(got) >= MATTER_TASKS_MAX:
                checks.append(f"{NOT_CHECKED} more than {MATTER_TASKS_MAX} tasks matched; only {MATTER_TASKS_MAX} were read")
        except ReadError as exc:
            checks.append(f"{NOT_CHECKED} the task board could not be searched for this matter: {exc}")
    for t in tasks:
        tid = t.get("id")
        ids.add(tid)
        tf = t.get("fields", {}) or {}
        name = str(tf.get(d.AF["name"]) or "").strip()[:90]
        status = d.sel(tf.get(d.AF["status"]))
        link = _task_link(d, tid)
        mine = " (this task)" if tid == me else ""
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
    if terms:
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
    dn = display_name(sender)
    if dn and len(dn) >= 4:
        terms.append(dn)
    addr = email_of(sender)
    if addr and addr not in getattr(d, "OWN_ADDRESSES", set()):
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


def section_hold(d, ctx, rec, houses, how, book, book_err):
    lines, checks = [], []
    h_lines, h_checks = house_lines(d, houses, how, book, book_err)
    lines += h_lines
    checks += h_checks
    hits, b_checks = brain_pages(d, ctx, rec, houses, book)
    checks += b_checks
    root = ctx.vault()[0]
    shown = hits[:PAGES_MAX]
    pages = [page_block(p, why, root) for p, why in shown]
    if len(hits) > PAGES_MAX:
        checks.append(f"{NOT_CHECKED} {len(hits) - PAGES_MAX} more brain pages matched and are not printed: "
                      + "; ".join(os.path.relpath(p, root) for p, _w in hits[PAGES_MAX:]))
    if not hits and not b_checks:
        lines.append("- brain pages: none whose file name names this house, its managing agent, the sender "
                     "or a person or organisation in the task")
    f_lines, f_checks = form_fact_lines(houses)
    checks += f_checks
    return lines, pages, f_lines, checks


# ─── assembly ────────────────────────────────────────────────────────

def _section(title, searched, checks, lines, empty):
    head = [title, searched] + checks
    return head + (lines if lines else [empty])


def build_sheet(d, ctx, rec, as_at=None, now=None):
    """The sheet's text for one task record (read by id, fields by id)."""
    now = now or datetime.now(timezone.utc)
    f = rec.get("fields", {}) or {}
    tid = rec.get("id")
    book, book_err = ctx.book()
    houses, how = place_houses(d, rec, book)
    terms = matter_terms(d, rec)
    m_lines, m_checks, matter_ids, m_searched = section_matter(d, ctx, rec, terms, as_at)
    k_lines, k_checks, k_searched = section_kevin(d, ctx, rec, matter_ids, houses, book, as_at)
    h_lines, pages, f_lines, h_checks = section_hold(d, ctx, rec, houses, how, book, book_err)
    if as_at is not None:
        m_checks.append(f"{NOT_CHECKED} built as at {show_time(as_at)}: events, notes and emails after it are left "
                        "out, but each task's status and the brain pages and records are as they stand now")
    header = [f"MATTER SHEET for {tid} \"{str(f.get(d.AF['name']) or '')[:120]}\"",
              f"Built {show_time(now)}" + (f", as at {show_time(as_at)}" if as_at else "")
              + ". Read this before anything else. Use what it holds, never ask Kevin for something on it, "
              "and quote the line you relied on.", ""]

    def assemble(kl, kc, ml, mc, pg, hc):
        s1 = _section("KEVIN SAID BEFORE", k_searched, kc, kl, "- none found")
        s2 = _section("THE MATTER SO FAR", m_searched, mc, ml, "- nothing found")
        s3 = _section("WHAT WE HOLD", "searched: the Properties row and compliance page, the brain vault's "
                      "file names, the form facts file", hc, h_lines + [ln for p in pg for ln in p] + f_lines,
                      "- nothing found")
        return "\n".join(header + s1 + [""] + s2 + [""] + s3) + "\n"

    text = assemble(k_lines, k_checks, m_lines, m_checks, pages, h_checks)
    if len(text) <= SHEET_MAX_CHARS:
        return text
    # Over the cap. KEVIN SAID BEFORE is cut last, and only after both other sections are. First THE MATTER
    # SO FAR keeps its newest MATTER_KEEP_LINES lines; then WHAT WE HOLD gives up whole brain pages, last
    # first; then the matter's remaining oldest lines; and only then Kevin's oldest notes. Each cut is said
    # in a NOT CHECKED line at the top of its section.
    ml, mc = list(m_lines), list(m_checks)
    pages_kept, dropped_pages = list(pages), []
    hc = list(h_checks)
    kl, kc = list(k_lines), list(k_checks)

    def size():
        return len(assemble(kl, kc, ml, mc, pages_kept, hc)) + 600     # room for the cut lines themselves

    cut_m = 0
    while len(ml) > MATTER_KEEP_LINES and size() > SHEET_MAX_CHARS:
        ml.pop(0)
        cut_m += 1
    while pages_kept and size() > SHEET_MAX_CHARS:
        dropped_pages.insert(0, pages_kept.pop())
    while ml and size() > SHEET_MAX_CHARS:
        ml.pop(0)
        cut_m += 1
    cut_k = 0
    while kl and size() > SHEET_MAX_CHARS:
        kl.pop()
        cut_k += 1
    if cut_m:
        mc.insert(0, f"{NOT_CHECKED} cut for size: the {cut_m} oldest line(s) of the matter are left out; "
                  "open the tasks named here for the rest")
    if dropped_pages:
        hc.insert(0, f"{NOT_CHECKED} cut for size: {len(dropped_pages)} brain page(s) left out, read them yourself: "
                  + "; ".join(p[0].split(" [", 1)[-1].rstrip("]") for p in dropped_pages))
    if cut_k:
        kc.insert(0, f"{NOT_CHECKED} cut for size: Kevin's {cut_k} oldest note(s) here are left out")
    text = assemble(kl, kc, ml, mc, pages_kept, hc)
    return text[:SHEET_MAX_CHARS]


def not_built(tid, why):
    return (f"MATTER SHEET for {tid}\n{NOT_BUILT} {why}. Build it by hand before anything else: "
            f"python3 scripts/agent-dispatch.py matter-sheet {tid}\n")


def sheet_for_id(d, ctx, tid, as_at=None):
    try:
        rec = d.get_task(tid)
    except Exception as exc:                                         # noqa: BLE001
        return not_built(tid, f"the task could not be read ({str(exc)[:120]})")
    if not isinstance(rec, dict) or rec.get("id") != tid:
        return not_built(tid, "the task read returned no record")
    return build_sheet(d, ctx, rec, as_at=as_at)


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
    built = budget = failed = 0
    write_err = ""
    for item in work:
        tid = item.get("id")
        if ctx.out_of_time():
            text = not_built(tid, f"time budget ({QUEUE_BUDGET_SECONDS} seconds for the whole queue) ran out")
            budget += 1
        else:
            try:
                text = sheet_for_id(d, ctx, tid)
            except Exception as exc:                                 # noqa: BLE001
                text = not_built(tid, f"the build failed ({exc.__class__.__name__}: {str(exc)[:120]})")
            if text.startswith(f"MATTER SHEET for {tid}\n{NOT_BUILT}"):
                failed += 1
            else:
                built += 1
        item["matterSheet"] = text
        if queue_path:
            try:
                write_sheet_file(queue_path, tid, text)
            except OSError as exc:
                write_err = f"; sheet files not written ({exc.__class__.__name__})"
    line = (f"matter sheets: {built} built of {len(work)} worklist items"
            + (f", {budget} not built (time budget)" if budget else "")
            + (f", {failed} not built (read failed)" if failed else "") + write_err)
    counts = q.setdefault("counts", {})
    counts["matterSheetsBuilt"] = built
    counts["matterSheetsNotBuilt"] = budget + failed
    q["matterSheetSummary"] = line
    return line
