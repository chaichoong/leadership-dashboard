"""KEVIN'S RECENT NOTES (2 Dec 2026): each agent's own file of what Kevin wrote on the cards it raised.

WHY. Kevin kept repeating on cards what he had already told the agents. A matched briefing sheet (the matter,
the house, the payee, the tenant, Gmail, the bank, brain pages) was built first and measured: 12 of 32 untuned,
17 of 32 tuned on those same 32, and 3 of 24 on corrections it had never seen, with 45 to 80% of its lines about
other matters. Matching by code does not find what Kevin has to repeat, so it was removed. What replaced it
carries no matching at all: for each agent, every note Kevin wrote in the last 30 days on a card THAT agent
raised, his words in full, newest first.

WHAT. `agent-dispatch.py queue` (never build_queue's offline callers) reads once per queue, with no cache,
every task modified in the window whose Feedback History or Approval Feedback is not blank. Each note goes to
the agent that raised the card (Sent For Approval By, else Team Member: task_view's agentId). Agent rows that
share an agent file id share one file. A note is tier 1 when its task is tier 1 or its own words are (the
dispatcher's task_tier1), and it is shown only on a tier-1 item. When AGENT_RUN_QUEUE is set, the files are
written to <queue folder>/kevin-notes/<agent file id>.md and .tier1.md, and each worklist item carries
kevinNotesFile, kevinNotesCount (notes in the file) and kevinNotesLeftOut (cut for size).

RULES. A note ends only at the next real stamp: a blank line (or the start), then "[YYYY-MM-DD HH:MM] ", the
exact form the approvals page and the dispatcher write. Left out: a bare knock-back, a bare verdict, the "Done,
here is the proof" and "I can't do this step" lines, robot lines, and the same words twice on one task. A read
that fails is said as failed, never as "no notes", and nothing here can stop the queue.
"""

import os
import re
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode
from zoneinfo import ZoneInfo

LONDON = ZoneInfo("Europe/London")

WINDOW_DAYS = 30
FILE_MAX_CHARS = 16000

# The stamp every writer of Feedback History uses (os/agents/index.html: '\n\n[' + iso.replace('T',' ')
# .slice(0,16) + '] '; agent-dispatch.py: f"\n\n[{stamp}] "). A note ends only at the next such stamp at the
# start of the field or after a blank line, so a date-like line inside his words never splits it.
STAMP_RE = re.compile(r"(?:\A|(?<=\n\n))\[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})\] ?")
# The page's knock-back (os/agents/index.html: APV_DEFER_TAG + a day "YYYY-MM-DD" or apvLondonStamp's
# "YYYY-MM-DD HH:MM", then ": <his reason>" only when he gave one). The reason is his words and is kept.
KNOCK_RE = re.compile(r"^Knocked back to \d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?(?:: (?P<why>[\s\S]+))?\s*$")
VERDICT_ONLY_RE = re.compile(r"^(?:Approved as-is|Approved with minor edits|Approved|Rejected|Changes requested)"
                             r"\s*[.!]?\s*$", re.I)
# The page's Your step lines: proof of a step done, or a step he cannot do. Not a note on the work.
STEP_LINE_RE = re.compile(r"^(?:Done, here is the proof:|I can't do this step:|I can.t do this step:)", re.I)
# Lines a robot writes into Feedback History, never his words.
ROBOT_RE = re.compile(r"^(?:REASSIGNED TO CEO\b|Reissue in the new format \(Kevin, 8 Sep 2026\))")
# The page's step marks in the live Approval Feedback box.
LIVE_MARK_RE = re.compile(r"^KEVIN STEP (?:DONE|CANT)\b", re.M)

HEADER_WHY = ("These are Kevin's own words on your recent cards. Read them before you start. If one of them "
              "covers the job in front of you, follow it and say which note you followed. Never ask him again "
              "for something he has already said here.")


class ReadError(RuntimeError):
    """A read that did not happen. Never the same thing as no notes."""


def _clean(body):
    """His words from one stamped block, or '' when the block is not a note of his."""
    body = str(body or "").strip()
    if not body or ROBOT_RE.match(body) or STEP_LINE_RE.match(body) or VERDICT_ONLY_RE.match(body):
        return ""
    knock = KNOCK_RE.match(body)
    if knock:
        return (knock.group("why") or "").strip()
    return body


def _key(words):
    return " ".join(str(words).split())


def notes_in(fh, live=""):
    """[(stamp text or '', words)] from one task, oldest first. The live box counts unless it is the page's step
    mark or EQUALS a note already archived on the task (a short "Yes" inside a longer note still counts)."""
    fh = str(fh or "").replace("\r\n", "\n")
    marks = list(STAMP_RE.finditer(fh))
    out, seen = [], set()
    for i, mk in enumerate(marks):
        words = _clean(fh[mk.end():marks[i + 1].start() if i + 1 < len(marks) else len(fh)])
        key = _key(words)
        if not words or key in seen:
            continue
        seen.add(key)
        out.append((f"{mk.group(1)} {mk.group(2)}", words))
    live = str(live or "").replace("\r\n", "\n").strip()
    live = "" if LIVE_MARK_RE.search(live) else _clean(live)
    if live and _key(live) not in seen:
        out.append(("", live))
    return out


def _stamp_time(stamp):
    try:
        return datetime.strptime(stamp, "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def read_notes(d, now):
    """(every note in the window, tasks read): one paged read of the Tasks table, newest first. A reply with no
    `records` list is a ReadError, never an empty board."""
    fields = [d.AF[k] for k in ("name", "description", "notes", "feedbackHistory", "approvalFeedback",
                                "sentForApprovalBy", "teamMember")]
    formula = ("AND(OR(LEN({Feedback History}&'')>0, LEN({Approval Feedback}&'')>0), "
               f"IS_AFTER(LAST_MODIFIED_TIME(), DATEADD(NOW(), -{WINDOW_DAYS}, 'days')))")
    records, offset = [], None
    while True:
        params = [("pageSize", "100"), ("returnFieldsByFieldId", "true"), ("filterByFormula", formula)]
        params += [("fields[]", f) for f in fields]
        if offset:
            params.append(("offset", offset))
        try:
            body = d._request("GET", f"/{d.TASKS}?{urlencode(params)}")
        except Exception as exc:                                     # noqa: BLE001
            raise ReadError(f"the Tasks read failed ({str(exc)[:160]})") from None
        if not isinstance(body, dict) or not isinstance(body.get("records"), list):
            raise ReadError("the Tasks read returned no records key, so it is a failed read, not an empty one")
        records += body["records"]
        offset = body.get("offset")
        if not offset:
            break
    cutoff = now - timedelta(days=WINDOW_DAYS)
    out = []
    for r in records:
        f = r.get("fields") or {}
        agent = (d.links(f.get(d.AF["sentForApprovalBy"]))[:1] or d.links(f.get(d.AF["teamMember"]))[:1] or [""])[0]
        if not agent:
            continue
        name = str(f.get(d.AF["name"]) or "")
        task_t1 = bool(d.task_tier1(name, f.get(d.AF["description"]) or "", f.get(d.AF["notes"]) or ""))
        for stamp, words in notes_in(f.get(d.AF["feedbackHistory"]), f.get(d.AF["approvalFeedback"])):
            when = _stamp_time(stamp) if stamp else now
            if when is None or when < cutoff:
                continue
            # His own words are tested too: an ordinary card whose note names a tier-1 matter is tier 1.
            tier1 = task_t1 or bool(d.task_tier1(words, "", ""))
            out.append({"agent": agent, "tier1": tier1, "stamp": stamp, "at": when,
                        "task": r.get("id"), "name": name, "words": words})
    out.sort(key=lambda n: n["at"], reverse=True)
    return out, len(records)


def _block(n, words=None):
    when = n["stamp"] or "now, in the Approval Feedback box"
    return (f"- {when}, on {n['task']} \"{n['name'][:120]}\":\n"
            + "\n".join("    " + ln for ln in (n["words"] if words is None else words).splitlines()))


def render(stem, notes, read_at, tier1):
    """(text, notes in the file, notes left out). The newest note is always shown, cut to fit when it alone is
    too long; after it, notes are added newest first and one that does not fit is skipped, not a stop."""
    shown = read_at.astimezone(LONDON).strftime("%d %b %Y %H:%M")
    head = [f"KEVIN'S RECENT NOTES for {stem}: every note Kevin wrote in the last {WINDOW_DAYS} days on a card "
            "you raised, newest first" + (", tier-1 cards included." if tier1 else "."),
            HEADER_WHY,
            f"Read from Airtable {shown} (London).", ""]
    if not notes:
        return "\n".join(head[:3] + ["", f"No notes from Kevin on your cards in the last {WINDOW_DAYS} days "
                                          f"(read {shown})."]) + "\n", 0, 0
    room = FILE_MAX_CHARS - len("\n".join(head)) - 120      # 120 keeps room for the footer line
    first = _block(notes[0])
    if len(first) + 1 > room:
        note = (f"(cut: this note is {len(notes[0]['words'])} characters; read the task {notes[0]['task']} "
                "for all of it)")
        allowed = max(0, room - len(_block(notes[0], "")) - len(note) - 12)
        first = _block(notes[0], notes[0]["words"][:allowed].rstrip() + "\n" + note)
    kept, used = [first], len(first) + 1
    for n in notes[1:]:
        b = _block(n)
        if used + len(b) + 1 > room:
            continue
        kept.append(b)
        used += len(b) + 1
    left = len(notes) - len(kept)
    tail = [f"({left} note(s) left out for size: every note above is shown in full or marked cut.)"] if left else []
    return "\n".join(head + kept + tail) + "\n", len(kept), left


def _write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.replace(tmp, path)


def build(q, d, queue_path, now):
    notes, tasks_read = read_notes(d, now)
    work = q.get("worklist") or []
    folder = os.path.join(os.path.dirname(os.path.abspath(queue_path)), "kevin-notes") if queue_path else ""
    agents = getattr(d, "ALL_AGENTS", {}) or {}
    files, plan = {}, []
    for item in work:
        agent = item.get("agentId") or ""
        tier1 = bool(item.get("tier1"))
        stem = (agents.get(agent) or {}).get("agent") or agent
        # Every agent row that maps to this file id shares the one file.
        rows = {agent} | {k for k, v in agents.items() if (v or {}).get("agent") == stem}
        key = (stem, tier1)
        if agent and key not in files:
            mine = [n for n in notes if n["agent"] in rows and (tier1 or not n["tier1"])]
            text, shown, left = render(stem, mine, now, tier1)
            path = os.path.join(folder, stem + (".tier1.md" if tier1 else ".md")) if folder else ""
            files[key] = (path, text, shown, left)
        plan.append((item, files.get(key) if agent else None))
    written = 0
    for path, text, _, _ in files.values():
        if path:
            _write(path, text)
            written += 1
    for item, got in plan:
        item["kevinNotesFile"] = (got[0] or None) if got else None
        item["kevinNotesCount"] = got[2] if got else 0
        item["kevinNotesLeftOut"] = got[3] if got else 0
    shown = now.astimezone(LONDON).strftime("%d %b %Y %H:%M")
    t1 = sum(1 for n in notes if n["tier1"])
    q["kevinNotesSummary"] = (f"kevin notes: {len(notes)} notes ({t1} tier 1) in the last {WINDOW_DAYS} days from "
                              f"{tasks_read} tasks (read {shown}), {written} file(s) written"
                              + ("" if folder else " (no AGENT_RUN_QUEUE, so no files)"))
    counts = q.setdefault("counts", {})
    counts["kevinNotesRead"] = len(notes)
    counts["kevinNotesTier1"] = t1
    counts["kevinNotesFiles"] = written


def attach_to_queue(q, d, queue_path="", now=None):
    """The whole build in one guard: any exception, SystemExit included, leaves the queue valid with
    kevinNotesError set and every item as it was."""
    now = now or datetime.now(timezone.utc)
    work = q.get("worklist") or []
    before = [dict(i) for i in work]
    try:
        build(q, d, queue_path, now)
    except BaseException as exc:                                     # noqa: BLE001 — the queue must still print
        if isinstance(exc, KeyboardInterrupt):
            raise
        for item, orig in zip(work, before):
            item.clear()
            item.update(orig)
        q["kevinNotesError"] = f"Kevin's notes were NOT read or written: {exc.__class__.__name__}: {str(exc)[:200]}"
        q["kevinNotesSummary"] = "kevin notes: FAILED, " + q["kevinNotesError"]
