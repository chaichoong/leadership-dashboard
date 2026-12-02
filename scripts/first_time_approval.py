#!/usr/bin/env python3
"""Approved first time: the share of agent cards Kevin approved on his FIRST verdict (2 Dec 2026).

WHY THIS EXISTS
---------------
The AI team panel's "Drafts are right first time" line read about 93% "approved without
changes". It counted each task's Approval Outcome, and that field holds ONE verdict that every
press overwrites: a card Kevin sent back twice and then approved counted as approved. A hand
count of 18 Nov to 2 Dec 2026 put the real first-time rate nearer 65 to 75%.

WHERE THE HISTORY OF VERDICTS LIVES (read 2 Dec 2026, not assumed)
------------------------------------------------------------------
- The task's record COMMENTS hold one line per press, written by the approvals page
  (os/agents/index.html applyApprovalDecision) and the Tasks drawer (os/tasks/index.html) in one
  shape: "Approved as-is. Back to <agent> to carry out.[ Note: <words>]", "Approved with minor
  edits. ...", "Changes requested. <words>", "Rejected. Reason: <words>". The same comments carry
  the non-verdicts: "Knocked back by Kevin until ..." (a snooze), "Kevin did his step. Proof: ..."
  and "Kevin can't do his step. Why: ..." (a Your step card, not a verdict on the work), and
  two kinds of Undo: "Undone by Kevin within five seconds. Back in the approval queue, not
  decided." takes back a VERDICT (apvUndo), and "Kevin took back his answer with Undo." takes
  back a done-your-step or can't-do answer (the step Undo), never a verdict.
- Feedback History is NOT one stamp per press. The page stamps it only when Kevin typed words (a
  bare Approve writes nothing there), and the stamp carries his words, never the verdict's name.
  It also holds knock-backs ("Knocked back to <date>") and Your step lines, and the dispatcher
  archives Approval Feedback into it at the next submit (scripts/agent-dispatch.py
  feedback_archived skips a block already there). So the fields alone can say THAT he wrote
  something, and a FEEDBACK ANSWERED (round N) receipt in Notes says a send-back was answered,
  but not every verdict.

WHICH READER RUNS WHERE
-----------------------
PRODUCTION READS THE FIELDS. The panel (scripts/ai_team_health.py, every ten minutes) calls
events_from_fields() only: reading every card's comments each pass would be hundreds of extra
requests. The fields cannot see two things: a bare approval later sent back (a bare press stamps
nothing), and a verdict taken back with Undo (the Undo leaves its note in Feedback History). On
18 Nov to 2 Dec 2026 that cost about 1 point against the comments. events_from_comments() is for
the exact hand count only (the evidence read), never the ten-minute pass.

THE RULE (first_time())
-----------------------
Of the cards Kevin gave a FIRST verdict to inside the window, the share whose first verdict was an
approval with no words asking for a change, and that were not sent back later in the same job.
- A verdict is Approved as-is, Approved with minor edits, Changes requested or Rejected.
- A snooze, "Done, here is the proof" and "I can't do this step" are not verdicts: they are left
  out. A task with nothing but those is not counted at all.
- A verdict Undo removes the newest verdict before it. A step Undo removes the newest
  done-your-step or can't-do before it, never a verdict.
- The first verdict decides the window: a task is counted when its first verdict falls in
  [start, end). A task first decided before the window is never counted, however late its last
  verdict, so a long-running job is counted once, in the window it was first judged.
- Approved first time = the first verdict is Approved as-is, its note asks for no change
  (asks_for_change), and no later verdict on the task is anything but another such approval.
- On the fields, words in Feedback History with no stored verdict beside them (NOTED) are a
  CORRECTION, whatever they say: Changes requested and Rejected always carry words and a bare
  approval never stamps, so an unmatched note is far more likely a send-back (recNI6hp2o0TNjpWZ and
  reciu5nkLoXol0GHi were counted approved first time before this). asks_for_change is read only on
  a note matched to a stored Approved as-is verdict.
- Approved with minor edits is a correction: Kevin changed the work before it went (the
  dispatcher applies his edit, EDITS_APPLIED_MARK). Changes requested is a correction. An
  approval whose note asks for a change is a correction. Rejected is its own count.
- The job is the task: a decision card approved, then its work card sent back, is not first time.

Pure functions only: no reads, no clock. Tests drive them with invented data
(tests/first-time-approval.test.js).
"""
import re
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

LONDON = ZoneInfo("Europe/London")

APPROVED = "approved"
MINOR = "minor"
CHANGES = "changes"
REJECTED = "rejected"
SNOOZE = "snooze"
PROOF = "proof"
CANT = "cant"
UNDO = "undo"            # a verdict taken back (apvUndo)
STEP_UNDO = "step_undo"  # a done-your-step or can't-do taken back, never a verdict
NOTED = "noted"          # fields only: Kevin wrote words at a press, the verdict's name not recorded
VERDICTS = (APPROVED, MINOR, CHANGES, REJECTED, NOTED)

# The page's own comment lines (os/agents/index.html applyApprovalDecision, apvStepDone/apvStepCant,
# apvDeferWrite, the Undo; os/tasks/index.html the same verdict lines). Anchored at the start.
COMMENT_KINDS = (
    (re.compile(r"^Approved as-is\.", re.I), APPROVED),
    (re.compile(r"^Approved with minor edits\.", re.I), MINOR),
    (re.compile(r"^Changes requested\.", re.I), CHANGES),
    (re.compile(r"^Rejected\.", re.I), REJECTED),
    (re.compile(r"^Knocked back by Kevin\b", re.I), SNOOZE),
    (re.compile(r"^Kevin did his step\.", re.I), PROOF),
    (re.compile(r"^Kevin can'?t do his step\.", re.I), CANT),
    (re.compile(r"^Undone by Kevin within five seconds\b", re.I), UNDO),
    (re.compile(r"^Kevin took back his answer with Undo\b", re.I), STEP_UNDO),
)
APPROVAL_NOTE_RE = re.compile(r"\bNote:\s*(?P<note>.*)$", re.S)
STANDING_RULE_RE = re.compile(r"\s*Kept as a standing rule for [^.]*\.\s*$")
ATTACHED_RE = re.compile(r"\s*Attached: [^\n]*?\.\s*$")

# Words that ask for the work to be different. Read on an approval's note only. Broad on purpose:
# an approval that carries an instruction to do it differently was not right first time.
CHANGE_ASK_RE = re.compile(
    r"\b(?:change[ds]?|amend|edit|correct(?:ion|ed)?|fix|remove|delete|add|replace|instead|rather|"
    r"re-?word|re-?write|update|swap|wrong|mistake|typo|spelling|should(?:n'?t)?|don'?t|do not|"
    r"never|needs? to|must|make sure|double[- ]check|but\b|send (?:it|this) from|remember)\b",
    re.I)

# Feedback History: "[YYYY-MM-DD HH:MM] words", one block per stamp, until the next stamp.
FH_STAMP_RE = re.compile(r"^\[(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})[^\]\n]*\]\s?", re.M)
FH_SNOOZE = "Knocked back to "                     # os/agents/index.html APV_DEFER_TAG
FH_PROOF = "Done, here is the proof:"
FH_CANT = "I can't do this step:"
# Notes: the dispatcher's receipt for answering a send-back (agent-dispatch.py receipt_block).
RECEIPT_RE = re.compile(
    r"^\[(\d{1,2} \w{3} \d{4})(?: (\d{2}:\d{2}))?\s*[—–-]\s*agent-dispatch\] "
    r"FEEDBACK ANSWERED \(round \d+\):", re.M)


def _utc(value):
    """An ISO time as an aware UTC datetime, or None. No zone is read as UTC."""
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if not value:
        return None
    try:
        t = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=timezone.utc)


def asks_for_change(note):
    """True when an approval's own words ask for the work to be different."""
    return bool(CHANGE_ASK_RE.search(str(note or "")))


def comment_kind(text):
    t = str(text or "").strip()
    for rx, kind in COMMENT_KINDS:
        if rx.search(t):
            return kind
    return None


def comment_note(kind, text):
    """Kevin's own words on a verdict comment, with the page's standing-rule and attachment tails off."""
    t = str(text or "").strip()
    if kind in (APPROVED, MINOR):
        m = APPROVAL_NOTE_RE.search(t)
        note = m.group("note") if m else ""
    elif kind == REJECTED:
        note = re.sub(r"^Rejected\.\s*(?:Reason:\s*)?", "", t, flags=re.I)
    elif kind == CHANGES:
        note = re.sub(r"^Changes requested\.\s*", "", t, flags=re.I)
    else:
        note = ""
    note = STANDING_RULE_RE.sub("", note)
    return ATTACHED_RE.sub("", note).strip()


def events_from_comments(comments):
    """[{at, kind, note}] from the task's record comments ({createdTime|at, text}), oldest first.
    Comments that are none of the page's lines (a duplicate-gate fold, a robot's note) are ignored."""
    out = []
    for c in comments or ():
        text = c.get("text") if isinstance(c, dict) else None
        kind = comment_kind(text)
        at = _utc((c or {}).get("createdTime") or (c or {}).get("at"))
        if not kind or not at:
            continue
        out.append({"at": at, "kind": kind, "note": comment_note(kind, text)})
    return sorted(out, key=lambda e: e["at"])


def _fh_blocks(history):
    text = str(history or "")
    marks = list(FH_STAMP_RE.finditer(text))
    for i, m in enumerate(marks):
        end = marks[i + 1].start() if i + 1 < len(marks) else len(text)
        yield _utc("%sT%s:00" % (m.group(1), m.group(2))), text[m.end():end].strip()


def _receipt_times(notes):
    out = []
    for m in RECEIPT_RE.finditer(str(notes or "")):
        try:
            t = datetime.strptime("%s %s" % (m.group(1), m.group(2) or "00:00"), "%d %b %Y %H:%M")
        except ValueError:
            continue
        # The dispatcher stamps London time; Feedback History is UTC. Convert before comparing,
        # or a summer receipt reads an hour late and lands after the verdict it answered.
        out.append(t.replace(tzinfo=LONDON).astimezone(timezone.utc))
    return sorted(out)


def events_from_fields(fields, outcome_names=None):
    """The fallback: what Feedback History, the Notes receipts and the stored verdict can rebuild.

    - Each Feedback History block is a snooze, a Your step line, or words Kevin wrote at a press
      (NOTED: its verdict's name was never recorded).
    - A NOTED block followed by a FEEDBACK ANSWERED receipt before the next block was a send-back
      (CHANGES): the agent only writes that receipt when it answers one.
    - The stored Approval Outcome at Approved At is the last verdict, its words the block in the
      same minute or the live Approval Feedback. A bare press leaves no block, so a bare approval
      before the last one is invisible here; the comments see it.
    The page stamps Feedback History in UTC; the dispatcher stamps receipts in London time, which
    _receipt_times converts to UTC."""
    f = fields or {}
    names = outcome_names or {"Approved as-is": APPROVED, "Approved with minor edits": MINOR,
                              "Changes requested": CHANGES, "Rejected": REJECTED}
    events = []
    for at, body in _fh_blocks(f.get("Feedback History")):
        if not at:
            continue
        if body.startswith(FH_SNOOZE):
            kind = SNOOZE
        elif body.startswith(FH_PROOF):
            kind = PROOF
        elif body.startswith(FH_CANT):
            kind = CANT
        else:
            kind = NOTED
        events.append({"at": at, "kind": kind, "note": body})
    receipts = _receipt_times(f.get("Notes"))
    noted = [e for e in events if e["kind"] == NOTED]
    for i, e in enumerate(noted):
        nxt = noted[i + 1]["at"] if i + 1 < len(noted) else None
        if any(r >= e["at"] and (nxt is None or r < nxt) for r in receipts):
            e["kind"] = CHANGES
    out = f.get("Approval Outcome")
    out = out.get("name") if isinstance(out, dict) else out
    final_at = _utc(f.get("Approved At"))
    if out in names and final_at:
        minute = final_at.replace(second=0, microsecond=0)
        same = [e for e in events if e["kind"] in (NOTED, CHANGES) and abs((e["at"] - minute).total_seconds()) <= 60]
        if same:
            same[-1]["kind"] = names[out]
        else:
            events.append({"at": final_at, "kind": names[out],
                           "note": str(f.get("Approval Feedback") or "").strip()})
    # A receipt with no words before it still proves a send-back happened (the words were lost),
    # unless the line before it is "I can't do this step": that goes back to the agent the same way
    # and its receipt answers Kevin's step, not a verdict on the work (rec45Bv0ZXi6z9Zj9, 18 Nov).
    for r in receipts:
        before = sorted((e for e in events if e["at"] <= r), key=lambda e: e["at"])
        if before and before[-1]["kind"] in (CANT, PROOF):
            continue
        if not any(e["kind"] == CHANGES and e["at"] <= r for e in events):
            events.append({"at": r, "kind": CHANGES, "note": ""})
    return sorted(events, key=lambda e: e["at"])


def verdicts_of(events):
    """The verdicts left after Undo, oldest first. Snoozes and Your step lines are dropped.
    A verdict Undo removes the newest verdict; a step Undo removes the newest step line only."""
    kept = []
    for e in sorted(events or (), key=lambda e: e["at"]):
        if e["kind"] == UNDO:
            for i in range(len(kept) - 1, -1, -1):
                if kept[i]["kind"] in VERDICTS:
                    del kept[i]
                    break
        elif e["kind"] == STEP_UNDO:
            for i in range(len(kept) - 1, -1, -1):
                if kept[i]["kind"] in (PROOF, CANT):
                    del kept[i]
                    break
        elif e["kind"] in VERDICTS or e["kind"] in (PROOF, CANT):
            kept.append(e)
    return [e for e in kept if e["kind"] in VERDICTS]


def clean_approval(e):
    """An Approved as-is verdict with no words asking for a change. A NOTED block (fields only,
    words with no stored verdict beside them) is never one: it is read as a correction."""
    return e["kind"] == APPROVED and not asks_for_change(e.get("note"))


def first_time(events, start, end):
    """None when the task's first verdict is outside [start, end) or it has none. Otherwise
    {"first": approved|corrected|rejected, "firstTime": bool, "sentBackLater": bool, "at": first}."""
    vs = verdicts_of(events)
    if not vs:
        return None
    first = vs[0]
    s, e = _utc(start), _utc(end)
    if (s and first["at"] < s) or (e and first["at"] >= e):
        return None
    if first["kind"] == REJECTED:
        kind = "rejected"
    elif clean_approval(first):
        kind = "approved"
    else:
        kind = "corrected"
    later = any(not clean_approval(v) for v in vs[1:])
    return {"first": kind, "firstTime": kind == "approved" and not later,
            "sentBackLater": kind == "approved" and later, "at": first["at"].isoformat()}


def tally(results):
    """Counts and the rate from first_time() results (None entries skipped)."""
    rs = [r for r in results if r]
    n = len(rs)
    ok = sum(1 for r in rs if r["firstTime"])
    return {"cards": n, "firstTime": ok,
            "corrected": sum(1 for r in rs if r["first"] == "corrected"),
            "rejected": sum(1 for r in rs if r["first"] == "rejected"),
            "sentBackLater": sum(1 for r in rs if r["sentBackLater"]),
            "pct": round(100.0 * ok / n) if n else None}
