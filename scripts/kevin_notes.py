"""KEVIN'S RECENT NOTES (2 Dec 2026): each agent's own file of what Kevin wrote on the cards it raised.

WHY. Kevin kept repeating on cards what he had already told the agents. A matched briefing sheet (the matter,
the house, the payee, the tenant, Gmail, the bank, brain pages) was built first and measured: 12 of 32 untuned,
17 of 32 tuned on those same 32, and 3 of 24 on corrections it had never seen, with 45 to 80% of its lines about
other matters. Matching by code does not find what Kevin has to repeat, so it was removed. What replaced it
carries no matching at all: for each agent, every note Kevin wrote in the last 30 days on a card THAT agent
raised, his words in full, newest first.

WHAT. `agent-dispatch.py queue` (never build_queue's offline callers) reads once per queue, through a
60-minute cache, every task modified in the window whose Feedback History or Approval Feedback is not blank.
Each note goes to the agent that raised the card (Sent For Approval By, else Team Member: task_view's agentId).
A note on a tier-1 card (the dispatcher's own task_tier1) is shown only on a tier-1 item. When AGENT_RUN_QUEUE
is set, the files are written to <queue folder>/kevin-notes/<agent>.md and <agent>.tier1.md, and each worklist
item carries kevinNotesFile and kevinNotesCount.

RULES. A note ends only at the next real stamp: a blank line (or the start), then "[YYYY-MM-DD HH:MM] ", the
exact form the approvals page and the dispatcher write. Left out: a bare knock-back, a bare verdict, the "Done,
here is the proof" and "I can't do this step" lines, robot lines, and the same words twice on one task. A read
that fails is said as failed, never as "no notes", and nothing here can stop the queue.
"""

import json
import os
import re
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode
from zoneinfo import ZoneInfo

LONDON = ZoneInfo("Europe/London")

WINDOW_DAYS = 30
CACHE_MINUTES = 60
FILE_MAX_CHARS = 16000
CACHE_ENV = "KEVIN_NOTES_CACHE"
DEFAULT_CACHE = os.path.join(os.path.expanduser("~"), "knowledge-os", "logs", "kevin-notes", "notes-cache.json")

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


def notes_in(fh, live=""):
    """[(stamp text or '', words)] from one task, oldest first. The live box counts only when its words are
    not archived yet and are not the page's step marks."""
    fh = str(fh or "")
    marks = list(STAMP_RE.finditer(fh))
    out, seen = [], set()
    for i, mk in enumerate(marks):
        words = _clean(fh[mk.end():marks[i + 1].start() if i + 1 < len(marks) else len(fh)])
        key = " ".join(words.split())
        if not words or key in seen:
            continue
        seen.add(key)
        out.append((f"{mk.group(1)} {mk.group(2)}", words))
    live = str(live or "").strip()
    if live and not LIVE_MARK_RE.search(live):
        key = " ".join(live.split())
        if key not in seen and not any(key in s for s in seen):
            out.append(("", live))
    return out


def _stamp_time(stamp):
    try:
        return datetime.strptime(stamp, "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def read_notes(d, now):
    """Every note in the window, as plain dicts: one paged read of the Tasks table. A reply with no `records`
    list is a ReadError, never an empty board."""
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
        tier1 = bool(d.task_tier1(name, f.get(d.AF["description"]) or "", f.get(d.AF["notes"]) or ""))
        for stamp, words in notes_in(f.get(d.AF["feedbackHistory"]), f.get(d.AF["approvalFeedback"])):
            when = _stamp_time(stamp) if stamp else now
            if when is None or when < cutoff:
                continue
            out.append({"agent": agent, "tier1": tier1, "stamp": stamp, "at": when.isoformat(),
                        "task": r.get("id"), "name": name, "words": words})
    out.sort(key=lambda n: n["at"], reverse=True)
    return out, len(records)


def cache_path():
    return os.environ.get(CACHE_ENV) or DEFAULT_CACHE


def load_notes(d, now):
    """(notes, read time, tasks read, 'cached' or 'fresh'). A cache under CACHE_MINUTES old is reused."""
    path = cache_path()
    try:
        with open(path, encoding="utf-8") as fh:
            got = json.load(fh)
        read_at = datetime.fromisoformat(got["readAt"])
        if timedelta(0) <= now - read_at < timedelta(minutes=CACHE_MINUTES) and isinstance(got.get("notes"), list):
            return got["notes"], read_at, int(got.get("tasksRead") or 0), "cached"
    except (OSError, ValueError, KeyError, TypeError):
        pass
    notes, tasks_read = read_notes(d, now)
    try:
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        tmp = f"{path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"readAt": now.isoformat(), "tasksRead": tasks_read, "notes": notes}, fh)
        os.replace(tmp, path)
    except OSError:
        pass                         # no cache only costs the next queue a fresh read
    return notes, now, tasks_read, "fresh"


def render(agent_name, notes, read_at, tier1):
    """One file's text: three header lines, then the notes newest first, cut to FILE_MAX_CHARS keeping the
    newest, with a line saying how many older notes were left out."""
    shown = read_at.astimezone(LONDON).strftime("%d %b %Y %H:%M")
    head = [f"KEVIN'S RECENT NOTES for {agent_name}: every note Kevin wrote in the last {WINDOW_DAYS} days on a "
            "card you raised, newest first" + (", tier-1 cards included." if tier1 else "."),
            HEADER_WHY,
            f"Read {shown} (London).", ""]
    if not notes:
        return "\n".join(head[:3] + ["", f"No notes from Kevin on your cards in the last {WINDOW_DAYS} days "
                                         f"(read {shown})."]) + "\n"
    blocks = []
    for n in notes:
        when = n["stamp"] or "now, in the Approval Feedback box"
        blocks.append(f"- {when}, on {n['task']} \"{n['name'][:120]}\":\n"
                      + "\n".join("    " + ln for ln in n["words"].splitlines()))
    room = FILE_MAX_CHARS - len("\n".join(head)) - 120
    kept, used = [], 0
    for b in blocks:
        if used + len(b) + 1 > room:
            break
        kept.append(b)
        used += len(b) + 1
    left = len(blocks) - len(kept)
    tail = [f"({left} older note(s) left out for size; the newest are above.)"] if left else []
    return "\n".join(head + kept + tail) + "\n"


def _write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.replace(tmp, path)


def build(q, d, queue_path, now):
    notes, read_at, tasks_read, how = load_notes(d, now)
    cutoff = now - timedelta(days=WINDOW_DAYS)
    notes = [n for n in notes if datetime.fromisoformat(n["at"]) >= cutoff]
    work = q.get("worklist") or []
    folder = os.path.join(os.path.dirname(os.path.abspath(queue_path)), "kevin-notes") if queue_path else ""
    files, plan = {}, []
    for item in work:
        agent = item.get("agentId") or ""
        tier1 = bool(item.get("tier1"))
        mine = [n for n in notes if n["agent"] == agent and (tier1 or not n["tier1"])]
        path = ""
        if folder and agent:
            meta = (getattr(d, "ALL_AGENTS", {}) or {}).get(agent, {})
            stem = meta.get("agent") or agent
            path = os.path.join(folder, stem + (".tier1.md" if tier1 else ".md"))
            if path not in files:
                files[path] = render(meta.get("name") or stem, mine, read_at, tier1)
        plan.append((item, path, len(mine)))
    for path, text in files.items():
        _write(path, text)
    for item, path, count in plan:
        item["kevinNotesFile"] = path or None
        item["kevinNotesCount"] = count
    shown = read_at.astimezone(LONDON).strftime("%d %b %Y %H:%M")
    q["kevinNotesSummary"] = (f"kevin notes: {len(notes)} notes in the last {WINDOW_DAYS} days from {tasks_read} "
                              f"tasks ({how}, read {shown}), {len(files)} file(s) written"
                              + ("" if folder else " (no AGENT_RUN_QUEUE, so no files)"))
    counts = q.setdefault("counts", {})
    counts["kevinNotesRead"] = len(notes)
    counts["kevinNotesFiles"] = len(files)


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
