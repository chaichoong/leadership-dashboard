#!/usr/bin/env python3
"""Task Manager agent — deterministic half.

The Task Manager is the foreman of the task board: three slots a day it reads
every open task, decides which ones stopped moving, and forces ONE move on each
stuck one (finish / route / chase / close / escalate). This script is the part
with no judgement in it: the board read, the movement maths, the score, the
daily log, and the verify control. The judgement lives in the slot skill
(~/.claude/scheduled-tasks/task-manager-board/SKILL.md), and every Airtable
WRITE to a task goes through scripts/agent-dispatch.py so there is exactly one
writing muscle (route / handover / escalate / submit / annotate / complete).

Movement is measured ONLY from stamps nothing re-writes on a schedule:
  - Task Activity rows (tbl2ZTHBDBPo681UL, web-app edits; At + TaskId)
  - Approved At (written only on a human decision)
  - Approval Slack TS (written once when the approval card posts)
  - Created Time (the floor — a task younger than the window is never stuck)
NEVER Due Date (the rescheduler re-stamps it daily) and NEVER Last Modified
Time (any automation touching any field re-stamps it). Both have burned this
platform before — see loop-health and its tests. Due Date answers one other
question only: a task stored at Upcoming with its date still ahead is not due
yet (`scheduled`, 18 Nov 2026), because the rescheduler moves a date to today,
never ahead.

Commands:
  board [--dispatch-queue PATH]  read the board, print the JSON worklist
  note --task R --move M --reason S   append one decision to today's digest
  score --stuck N --open M --kevin K  write Metric Score to the register row
  publish                    upsert today's decisions to AI Agent Daily Log
  verify --report PATH       loud control over a slot run's report
  clock [--dry-run]          the deterministic pre-pass: every wall past its clock,
                             and every Roy task with no movement for 7 days, gets
                             its one conversion (run by task-manager-run.sh before
                             the model step; writes clock.json and clock.md)
  selftest                   offline checks of the pure helpers
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

BASE = "appnqjDpqDniH3IRl"
TASKS_TABLE = "tblqB8b22hKBL4PF1"
ACTIVITY_TABLE = "tbl2ZTHBDBPo681UL"
AGENTS_TABLE = "tbl9msVjyQWslLOIZ"
DAILY_LOG_TABLE = "tbl6VQKVMnK0Q7hbJ"
TEAM_TABLE = "tblco0p2OnlLQVAX7"
CEO_TEAM_REC = "reciHUAEcEkbctnZ6"           # Team Members "AI CEO": the roster read's control

AGENT_NAME = "Operations Manager"
TASKMGR_REGISTER_ROW = "reczg8BygPFnJMQnh"   # AI Agents register
TASKMGR_TEAM_REC = "rec1hYELb4zS8pjjO"       # Team Members "AI Operations Manager"
METRIC_SCORE_FIELD = "fldkGxrOlrfuLlH3J"
KEVIN_REC = "recHEt2VPYothaqTd"
KEVIN_EMAIL = "kevin@runpreneur.org.uk"
ROY_REC = "reclbdjfVev3bqNHS"
# A Content Engine episode card closes itself once the episode is out on every section (publish.py close-cards, 30
# Sep 2026). On 29 Sep the board read nine live episodes' open cards as "approved but unpublished", chased them, and
# put 2059 back in Kevin's queue to approve again. Matched on the name the engine gives the card
# (content-engine/approval.py task_name), never on who holds it: a route or an escalation re-links the holder, and
# the engine closes the card by its id whoever holds it. The engine's other cards (the monthly performance read, OD
# posts, one-off tasks) do NOT close themselves and stay ordinary board work (review, 30 Sep 2026).
# agent-dispatch.py carries the same prefix; tests/task-manager.test.js fails if they drift.
EPISODE_CARD_PREFIX = "CONTENT: Publish Episode "
FORM_CARD_MARKS = {"rec7aHLK1Q8fMLRXH": {"prefix": "RENT FORM: ", "note": "RENT FORM KEY: "}}
# Kevin's own claim cards (Accounts Receivable lane C, 5 Oct 2026): the rent check works them in code too.
# Kept identical to KEVIN_CARDS in scripts/agent_email_format.py (tests/rent-cap.test.js).
KEVIN_CARD_MARKS = {"rec7aHLK1Q8fMLRXH": {"prefix": "RENT CLAIM", "note": "RENT CLAIM KEY: "}}


def episode_card(f):
    return str(f.get("Task Name") or "").startswith(EPISODE_CARD_PREFIX)


def form_card_task(f):
    """A robot form card (Accounts Receivable lane B, 3 Oct 2026): the rent check withdraws, re-raises and
    finishes it in code, and only Kevin's turn in the robot window moves it. Kept identical to
    FORM_CARDS in scripts/agent_email_format.py (tests/task-manager.test.js). Kevin's own claim cards
    (lane C) are the rent check's lane in the same way."""
    name, notes = str(f.get("Task Name") or ""), str(f.get("Notes") or "")
    return any(name.startswith(m["prefix"]) or m["note"] in notes
               for m in list(FORM_CARD_MARKS.values()) + list(KEVIN_CARD_MARKS.values()))

# AI Agent Daily Log fields (same map as inbound-triage.py; drift-tested
# against it in tests/task-manager.test.js)
ALOG = {
    "logDay":    "fldNLubsilKUL6fyd",
    "date":      "fldr9ktRlG8e93AMN",
    "agent":     "fld8OSVSzfXcDjDIl",
    "summary":   "fld0vrdlfSiZjR6wg",
    "decisions": "fldTwM2eJvNyUibi4",
}

STUCK_DAYS = 7
OWN_LANE_CHECK_DAYS = 14   # an episode card still open this long is checked against the publishing record
# Statuses that make a task part of the live board. Blank-status legacy rows
# and Completed are out; Some Day (checkbox) is parked, not stuck.
OPEN_STATUSES = ("Today", "Upcoming", "Overdue", "Approval")

# Stamps agent-dispatch.py writes into Notes, read back here so a move the
# foreman already made is not made again next slot (15 Sep 2026). Before this
# an escalation re-linked Kevin and nothing else, so the task read as stuck
# every slot and was escalated again (recZMDlT4l2lcwMhB: seven times); a
# handover to Roy re-linked him and re-emailed the work every slot
# (rec72wof6bUtaEKqJ, rec4kMUqLpQ0NlHAC: 34 handovers each).
NOTE_STAMP_RE = re.compile(r"^\[(\d{1,2} \w{3} \d{4}) — [^\]]+\]\s*(.*)$", re.M)
ESCALATE_NOTE_MARK = "Escalated to Kevin"
DECIDED_NOTE_MARK = "Decision carried out"
# Written by `agent-dispatch.py decided --until` when Kevin's answer is to wait.
PARKED_NOTE_MARK = "Parked until"
# The marker agent-dispatch.py leaves on a Level A carry-out it completed
# WITHOUT Kevin (its HANDLED_MARK, ruling 7 Sep 2026). That path deliberately
# clears Sent For Approval By, so verify cannot demand a card on those closes.
HANDLED_NOTE_MARK = "HANDLED WITHOUT YOU"
HOLDER_RE = re.compile(r"\(holder ([^)]*)\)")
# A decision card's own recommendation (agent-dispatch.py escalate, 2 Oct 2026:
# every card carries a brief ending RECOMMENDED:). Kevin approving with an
# empty box means he took it, so the decided view carries it as the move. The
# section ends at a blank line or the next heading (SINCE YOU LAST ANSWERED,
# LINKS AND FILES, TRACK RECORD).
RECOMMENDED_RE = re.compile(
    r"^[ \t]*RECOMMENDED[ \t]*:[ \t]*(.+?)(?=\n[ \t]*\n|\n[ \t]*[A-Z][A-Z ]{3,}:|\Z)", re.M | re.S)
EARLIER_OUTPUT_MARK = "\n\nEarlier output:\n"


def card_recommended(agent_output):
    """The recommendation on a decision card, '' on a card from before the
    brief. Only the card is read, never an earlier draft kept under it.
    Strict on purpose: verify reads it to prove an `escalate` wrote a brief.
    The decided view reads card_move, which also reads cards nobody escalated."""
    m = RECOMMENDED_RE.search(str(agent_output or "").partition(EARLIER_OUTPUT_MARK)[0])
    return " ".join(m.group(1).split()) if m else ""


# A card an agent raised through `submit`, or a script through the create gate, has no
# `RECOMMENDED:` line (15 Oct 2026, review of PR #792): all four answered cards on the board that
# day read `recommended` blank, and the skill's rule for a blank one is to close the card and ask
# Kevin again, about cards he had already approved. Their move is written three other ways: a bare
# RECOMMENDED heading over the option, an option line marked RECOMMENDED, or the card's own
# "Carrying this out will involve:" line, which is exactly what approving it does.
RECOMMENDED_HEADING_RE = re.compile(
    r"^[ \t]*(?:#+[ \t]*)?\**RECOMMENDED\**[ \t]*\n((?:[ \t]*\S[^\n]*(?:\n|\Z))+)", re.M)
RECOMMENDED_OPTION_RE = re.compile(
    r"^[ \t]*(?:[-*]|\d{1,2}[.)]|[A-H][.)])[ \t]+(\S[^\n]*?)[ \t]*(?:\bRECOMMENDED\b|\((?:R|r)ecommended\))[ \t.]*$",
    re.M)
CARRY_OUT_RE = re.compile(r"\**Carrying this out will involve:\**[ \t]*([^\n]+)")
# A card whose option needs words typed in the box ("Reply with the answers in the box", "With your
# 8 answers"): approving it with the box empty chose the option and left out what it needs.
ANSWERS_ASKED_RE = re.compile(
    r"\bin the (?:box|note)\b|\breply with\b|\bwith your (?:\w+ )?answers?\b"
    r"|\banswer (?:the|these) (?:\w+ )?(?:facts|questions)\b|\btype (?:the|your) (?:answers?|figures?|details?)\b",
    re.I)


def card_move(agent_output):
    """(what approving this card does, where it was read) or ('', ''). In order: the brief's
    RECOMMENDED: line, a bare RECOMMENDED heading, an option marked RECOMMENDED, the card's
    "Carrying this out will involve:" line. Only the card, never an earlier draft under it."""
    head = str(agent_output or "").partition(EARLIER_OUTPUT_MARK)[0]
    found = card_recommended(head)
    if found:
        return found, "RECOMMENDED: line"
    for rx, source in ((RECOMMENDED_HEADING_RE, "RECOMMENDED heading"),
                       (RECOMMENDED_OPTION_RE, "option marked RECOMMENDED"),
                       (CARRY_OUT_RE, "carrying-out line")):
        m = rx.search(head)
        if m and m.group(1).strip():
            return " ".join(m.group(1).split()), source
    return "", ""


def answers_missing(f):
    """The words on an approved card asking for answers Kevin did not type, or ''. His approval
    chose the option; the card it needs next asks for those answers only, never the whole question."""
    if str(f.get("Approval Feedback") or "").strip() or f.get("Approval Outcome") not in (
            "Approved as-is", "Approved with minor edits"):
        return ""
    output = str(f.get("Agent Output") or "").partition(EARLIER_OUTPUT_MARK)[0]
    ask = (output.strip().splitlines() or [""])[0]
    move, _ = card_move(output)
    carry = CARRY_OUT_RE.search(output)
    for text in (ask, move, carry.group(1) if carry else ""):
        if ANSWERS_ASKED_RE.search(text or ""):
            return " ".join(str(text).split())[:300]
    return ""
# The clock's own nudge to Roy (cmd_clock) counts as a touch, so the model's weekly chase is not
# due again the same week.
CLOCK_ROY_MARK = "CLOCK ROY:"
# "Chase to Roy (16 Oct 2026):" is the form annotate writes, and the bare "Chase to Roy:" was the only
# text matched until 18 Oct 2026: the 09:00 slot chased 12 Roy tasks and at 13:00 the board still showed
# 9 of them with chaseDue true, so a foreman trusting chaseDue would chase Roy twice in one day against
# the one-per-seven-days rule (finding 20261016-task-manager-950). Both forms count, and nothing wider:
# "chase to Roy is overdue" in a note is not a chase.
ROY_TOUCH_MARKS = ("Handed over to Roy Lavin", "Chase to Roy:", "Chase to Roy (", CLOCK_ROY_MARK)
ROY_CHASE_DAYS = 7

DECISION_GROUPS = [
    ("finish",   "Finished in-house (through the approval gate)"),
    ("route",    "Routed to the right doer"),
    ("chase",    "Chase raised (routed with a nudge note)"),
    ("close",    "Close proposed (Kevin confirms)"),
    ("escalate", "Escalated to Kevin: one clear ask"),
    ("roy",      "Passed to Roy (maintenance / property legwork)"),
    ("leave",    "Left alone on purpose (moving or genuinely waiting)"),
]
DECISIONS_CHAR_CAP = 90000


def fail(msg):
    print("TASK-MANAGER BROKEN: %s" % msg, file=sys.stderr)
    sys.exit(1)


def base_dir():
    return Path(os.environ.get("TASK_MANAGER_DIR")
                or (Path.home() / "knowledge-os/logs/task-manager"))


def pat():
    p = Path.home() / ".config/od/airtable_pat"
    if not p.exists():
        fail("Airtable PAT missing at %s" % p)
    return p.read_text().strip()


def airtable_request(method, path, body, why, soft=False):
    """One request with the failure modes this platform has actually hit:
    a 429/5xx gets ONE retry after a pause (a slot run makes 50+ calls on a
    base shared with daily-ops, so a transient throttle must not turn a
    healthy run into a failed one); an HTTP error surfaces Airtable's body,
    because "422 Unprocessable Entity" without the field name it names has
    cost hours of diagnosis before."""
    url = "https://api.airtable.com/v0/%s/%s" % (BASE, path)
    last_err = None
    for attempt in (1, 2):
        req = urllib.request.Request(
            url,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Authorization": "Bearer " + pat(),
                     "Content-Type": "application/json"},
            method=method)
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read().decode("utf-8", "replace")[:300]
            except OSError:
                pass
            last_err = "HTTP %s on %s: %s" % (e.code, why, detail or e.reason)
            if e.code == 429 or e.code >= 500:
                if attempt == 1:
                    time.sleep(int(e.headers.get("Retry-After") or 20))
                    continue
            break
        except Exception as e:  # noqa: BLE001 — every failure here must be loud
            last_err = "%s: %s" % (type(e).__name__, e)
            if attempt == 1:
                time.sleep(5)
                continue
    if soft:
        # A read whose failure is reported as NOT CHECKED by its caller, never a broken board.
        raise RuntimeError("%s failed: %s" % (why, last_err))
    fail("%s failed: %s" % (why, last_err))


def query_all(table, formula, fields, why, soft=False):
    """Paginated read — a hand-rolled single-page fetch is how the recon
    accuracy card silently measured 100 of 259 rows. Always follow offset."""
    records, offset = [], None
    while True:
        params = [("pageSize", "100"), ("filterByFormula", formula)]
        params += [("fields[]", f) for f in fields]
        if offset:
            params.append(("offset", offset))
        out = airtable_request(
            "GET", "%s?%s" % (table, urllib.parse.urlencode(params)), None, why, soft=soft)
        records += out.get("records", [])
        offset = out.get("offset")
        if not offset:
            return records


# ---------------------------------------------------------------------------
# Pure helpers (covered by selftest)
# ---------------------------------------------------------------------------

def parse_iso(ts):
    """Airtable ISO timestamp → aware datetime, or None."""
    if not ts:
        return None
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return None


def parse_slack_ts(ts):
    """Slack message ts ("1723456789.123456") → aware datetime, or None."""
    try:
        return datetime.fromtimestamp(float(ts), tz=timezone.utc)
    except (TypeError, ValueError):
        return None


def last_movement(f, activity_ids, now=None):
    """The honest 'when did this task last move' for one task's fields.
    Returns (dt, source). Task Activity presence counts as movement NOW —
    the set holds only tasks with a row inside the window."""
    now = now or datetime.now(timezone.utc)
    if f.get("_id") in activity_ids:
        return now, "activity"
    candidates = [
        (parse_iso(f.get("Approved At")), "approvedAt"),
        (parse_slack_ts(f.get("Approval Slack TS")), "slackTs"),
        (parse_iso(f.get("Created Time")), "created"),
    ]
    best, src = None, "none"
    for dt, name in candidates:
        if dt and (best is None or dt > best):
            best, src = dt, name
    return best, src


def newest_note_stamp(notes, *marks):
    """The newest dated Notes line carrying any of `marks`, as an aware
    datetime (London-stamped day read as UTC midnight — a day's precision is
    all a 7-day rule needs), or None."""
    best = None
    lowered = [mark.lower() for mark in marks]
    for m in NOTE_STAMP_RE.finditer(str(notes or "")):
        text = m.group(2).lower()
        if not any(mark in text for mark in lowered):
            continue
        try:
            dt = datetime.strptime(m.group(1), "%d %b %Y").replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        if best is None or dt > best:
            best = dt
    return best


def classify(f, activity_ids, now=None, lane=None):
    """One task's bucket: parked | waitingOnKevin | escalated | withRoy |
    ownLane | held | decided | scheduled | stuck | moving. Returns (bucket, source, moved_dt) so the caller
    never recomputes.

    `lane` is agent-dispatch.py's task_lane for this task, read by queue_lanes (one task, one
    answer, 15 Oct 2026): a name when dispatch classifies the task, '' when the lanes were read
    and dispatch has no lane for it, None when they were not read (the rules below alone)."""
    now = now or datetime.now(timezone.utc)
    moved, src = last_movement(f, activity_ids, now)
    if f.get("Some Day"):
        return "parked", src, moved
    # Only a task the approval loop itself raised counts as Kevin's queue —
    # legacy rows parked at Status Approval since before the loop existed
    # (22 of them found 4 Aug 2026, 80+ by late Aug) are stuck work wearing
    # an Approval badge, and counting them as "with Kevin" hides them forever.
    # Checked FIRST: a live card is Kevin's whoever holds the task (a Roy-held
    # decision card is still his decision, not a chase).
    if (f.get("Status") == "Approval" and not f.get("Approval Outcome")
            and f.get("Sent For Approval By")):
        return "waitingOnKevin", src, moved
    # An episode card closes itself (see EPISODE_CARD_PREFIX). Ahead of Roy and the escalation window on purpose:
    # escalate now refuses these, so an escalated or decided one is a leftover whose answer changes nothing. Not a
    # legacy row at Approval with no sender: it is outside Kevin's queue, so no verdict ever comes and the engine
    # never closes it; that is stuck work (review, 30 Sep 2026).
    if episode_card(f) and not (f.get("Status") == "Approval" and not f.get("Sent For Approval By")):
        return "ownLane", src, moved
    # A robot form card waiting for Kevin's turn, or sent back: the rent check's lane, never the foreman's.
    if form_card_task(f):
        return "ownLane", src, moved
    # Roy holds it: never stuck, whatever the stamps say. His lane's only move
    # is a weekly chase (cmd_board says when one is due); re-handing it over
    # was the 34-handovers bug.
    if ROY_REC in (f.get("Team Member") or []):
        return "withRoy", src, moved
    # HELD BY DISPATCH, HELD HERE (15 Oct 2026). A task dispatch holds under an open lead (Roy's
    # request or a property group's lead), holds for Roy's own job, parks on the tier-2 fallback or
    # under Kevin's standing hold waits on a door. Until today the board read every one as ordinary
    # stuck work and the foreman "left" each one three times a day for a robot that would never be
    # handed it: one task, two answers. Listed on `held`; a move only once it has waited past the
    # stuck clock (`pastClock`, held_problems). A system alert is NOT held: it has no door, so it
    # stays ordinary board work (review of PR #794).
    if lane and lane in _load_dispatch().HELD_LANES:
        return "held", "dispatchLane", moved
    # RESTING BY DISPATCH, RESTING HERE (finding 10, 15 Nov 2026). A task carried out and kept open
    # with a dated next look, or with a status update filed, rests in dispatch until that date (or
    # until anything on it changes). The board read it as stuck from its Approved At or Created Time
    # and put it to the foreman three times a day. Listed on `resting` with the date it ends.
    if lane == "resting":
        return "resting", "dispatchRest", moved
    # Escalated inside the window. With an outcome it is DECIDED: Kevin has
    # answered the card and the foreman makes the move he named. Without one
    # the card is still his; escalating again would be the seven-times bug.
    esc = newest_note_stamp(f.get("Notes"), ESCALATE_NOTE_MARK)
    done = newest_note_stamp(f.get("Notes"), DECIDED_NOTE_MARK)
    # A carried-out decision (route/handover after Kevin's answer) closes the
    # card; the task is ordinary work again from that stamp on.
    # HIS ANSWER DOES NOT EXPIRE (2 Oct 2026). An answer given more than seven
    # days after the card went up fell through to stuck, and the card was
    # raised again as "no recorded answer": two cards escalated on 15 Sep were
    # answered on 23 Sep and re-asked on 30 Sep. A live verdict on a DECIDE:
    # card is decided whatever the stamps say; the stamps carry a day and no
    # time, so a card carried out and asked again on one day reads as closed.
    # Read under the tier-1 banner by dispatch's own is_decide_card (finding 20261015-agent-dispatch-907):
    # one answer from both readers on what a decision card is.
    answered = f.get("Approval Outcome") and _load_dispatch().is_decide_card(f.get("Agent Output"))
    # A CARD NOBODY RAISED WITH `escalate` IS ANSWERED TOO (15 Oct 2026). Dispatch files every
    # answered DECIDE: card as `decided` ("the Task Manager's move, never a carry-out",
    # agent-dispatch.py is_decide_card), but this board only did so when the card carried the
    # escalate stamp. A card an agent raised through `submit`, or a script through the create gate
    # (the weekly trust review), carries none, so on 15 Oct four answered cards had no consumer:
    # dispatch would not carry them out and this board read them as "moving" for seven days. One
    # held by the AI CEO (Kevin's question on the trust review, 12 Oct) left the CEO "idle" on his
    # AI team panel. A live verdict on a DECIDE: card is decided here exactly as it is in dispatch.
    # Only where dispatch would read the card at all (review of PR #792): inside its window and
    # under no standing hold, by its own in_dispatch_window and hold_for, imported, never copied.
    # Since 15 Oct 2026 dispatch's own lane decides when it was read: decided here exactly when
    # task_lane says decided, so a card is never decided here while dispatch carries it out.
    if answered and not esc and (lane == "decided" if lane else dispatch_reads(f, now)):
        return "decided", "answeredCard", moved
    if esc and (answered or not (done and done >= esc)):
        if (now - esc) < timedelta(days=STUCK_DAYS) or answered:
            if not f.get("Approval Outcome"):
                return "escalated", "escalateNote", esc
            # A verdict dispatch reads as other work (an approved draft written over the card after
            # the escalation is a carry-out) is that work, never decided here as well (15 Oct 2026).
            if not lane or lane == "decided":
                return "decided", "escalateNote", esc
    # PARKED ON HIS ANSWER (2 Oct 2026). `decided --until` records "leave it
    # until <date>" and parks the task at Upcoming with that Due Date. Before
    # the date it is not stuck: he said wait, and forcing a move on it three
    # times a day is the re-read his answer was meant to end. The live Due
    # Date decides, so a date he moves by hand is honoured; flip-due turns it
    # to Today on the day and it is ordinary board work again.
    if (f.get("Status") == "Upcoming" and str(f.get("Due Date") or "")[:10] > now.date().isoformat()
            and newest_note_stamp(f.get("Notes"), PARKED_NOTE_MARK)):
        return "parked", "decidedUntil", moved
    # SCHEDULED, NOT STUCK (18 Nov 2026). Stored at Upcoming with its date still ahead, the task is not
    # due: the dispatcher takes it only on that date (DUE_UPCOMING_CLAUSE), loop-health and the AI team
    # panel call it scheduled, and the clock in this file never touches it (parked_on_purpose). Only this
    # board called it stuck: on 18 Nov 2026, 44 of 101 "stuck" were month-end stepping stones, standing
    # holds and the Operations Director work parked to January, and the foreman wrote `leave` on each one
    # three times a day. The date decides "not due yet" only and is never a movement stamp (the overdue
    # rescheduler moves a date to today, never ahead). A task dispatch works in a lane is its work, not
    # scheduled. Listed on `scheduled` with its date; on that date it is ordinary board work again.
    if not lane and scheduled_ahead(f, now):
        return "scheduled", "dueAhead", moved
    if moved is None:
        # No stamp at all should be impossible (Created Time is automatic);
        # treat as stuck so it surfaces rather than hides.
        return "stuck", "no-stamp", None
    if (now - moved) >= timedelta(days=STUCK_DAYS):
        return "stuck", src, moved
    return "moving", src, moved


def metric_text(stuck, open_total, kevin):
    return "%d stuck (target 0); %d open; %d with Kevin" % (stuck, open_total, kevin)


def trim_history(history, keep_days=30, today=None):
    d = today or date.today()
    cutoff = (d - timedelta(days=keep_days)).isoformat()
    return {k: v for k, v in history.items() if k >= cutoff}


def format_daily_log(rows):
    """(summary_line, decisions_text). Unknown move kinds are appended, never
    dropped — a new action type must not vanish from the log."""
    by = {}
    for r in rows:
        by.setdefault(r.get("move", "?"), []).append(r)
    known = [k for k, _ in DECISION_GROUPS]
    ordered = list(DECISION_GROUPS) + [(k, k) for k in by if k not in known]
    counts, blocks = [], []
    for key, label in ordered:
        items = by.get(key, [])
        if not items:
            continue
        counts.append("%d %s" % (len(items), key))
        lines = ["== %s (%d) ==" % (label, len(items))]
        for r in items:
            t = (r.get("ts") or "")[11:16]
            lines.append("%s  %s" % (t, (r.get("name") or r.get("task") or "?").strip()))
            if r.get("reason"):
                lines.append("       why: %s" % r["reason"])
        blocks.append("\n".join(lines))
    text = "\n\n".join(blocks)
    if len(text) > DECISIONS_CHAR_CAP:
        text = text[:DECISIONS_CHAR_CAP] + (
            "\n\n[truncated at %d characters; the complete raw log is on the "
            "Mac at ~/knowledge-os/logs/task-manager/]" % DECISIONS_CHAR_CAP)
    return ", ".join(counts) or "no decisions", text


def in_flight_ids(queue_json):
    """Task ids dispatch already owns this slot: worklist + reserve, and the siblings a property
    lead carries (worked as one job with it this slot, 15 Oct 2026)."""
    ids = set()
    for key in ("worklist", "reserve"):
        for t in queue_json.get(key) or []:
            if isinstance(t, dict) and t.get("id"):
                ids.add(t["id"])
                ids.update(s.get("id") for s in t.get("siblings") or []
                           if isinstance(s, dict) and s.get("id"))
    return ids


def thread_keys(url_field):
    """Every Gmail thread id in an Inbound Note URL Link. The field can hold
    SEVERAL space-separated URLs after a subject-gate fold, in either form
    (#all/ current, #inbox/ legacy) — a folded task must still meet its twin
    on any of its threads. One OPEN task per thread and lane is the board's
    no-duplicates invariant (Kevin, 25 Aug 2026)."""
    keys = []
    for part in (url_field or "").split():
        for marker in ("#all/", "#inbox/"):
            i = part.find(marker)
            if i >= 0:
                tid = part[i + len(marker):].split("?")[0].split("&")[0].strip("/ ")
                if tid and tid not in keys:
                    keys.append(tid)
                break
    return keys


CHILD_OF_RE = re.compile(r"^\s*CHILD OF\s+(rec[A-Za-z0-9]+)\b")


def child_of(description):
    """The parent task id a CHILD-OF follow-up names, or None.

    create-agent-task.py writes "CHILD OF <parent id> (an approved task whose job is to raise
    this one; ...)" at the head of the Description. The board grouped such a task with its own
    parent and offered the pair as closable twins (finding 20261003-task-manager-733)."""
    m = CHILD_OF_RE.match(str(description or ""))
    return m.group(1) if m else None


def _fold_verdict(name_a, name_b):
    """The gate's fold verdict, plus its diary-date guard: two diary tasks on
    different dates are two entries (Kevin, 18 Oct 2026)."""
    gate = _load_gate()
    if gate.fold_on_another_date(name_a, name_b):
        return {"match": False, "why": "", "shared": []}
    return gate.dupe_verdict(name_a, name_b, mode="fold")


def duplicate_groups(views, verdict=None):
    """Open tasks sharing one thread AND one lane:
    [{thread, lane, keeper, closable, untouchable, folds, names}].

    - keeper: the oldest task overall — the one everything folds into.
    - closable: every other task NOT at Status Approval, PLUS an Approval
      twin the fold check reads as one matter with the keeper (Kevin, 15 Sep
      2026: two cards for one thread both stayed in his queue because an
      Approval twin was untouchable on principle). `submit` carries the
      twin's Agent Output onto the keeper's Notes before it closes, so
      Kevin sees ONE card holding everything.
    - untouchable: Approval twins the fold check refuses, and the keeper
      itself when it sits at Approval — report only, never propose on.
    - folds: [{id, why}] the reason each Approval twin was allowed to fold,
      for the skill to quote on the proposal.
    - sameThreadDifferentMatter: [{id, why}] twins the fold check refuses that are
      NOT at Approval. One thread can carry two unrelated matters, so these need
      no move at all (findings 20261002-task-manager-board-720, 20261009-task-manager-818).
    - childOf: [{id, parent}] follow-ups stamped "CHILD OF <parent id>" whose parent
      is in this group. Never closable against their own parent (finding 20261003-task-manager-733).
    The fold check is create-agent-task.py's dupe_verdict in "fold" mode
    (same fold lane first, reply vs maintenance only since Kevin's ruling of
    15 Sep 2026, then a shared reference or enough shared non-address
    words); `verdict` is injectable for the selftest only.
    A reply task and a Roy maintenance task on the same thread are
    legitimately TWO tasks, so the lane is part of the key. A folded task can
    appear in more than one group. Callers pass only actionable views
    (never parked or dispatch-in-flight)."""
    verdict = verdict or _fold_verdict
    by = {}
    for v in views:
        # One lane read for every fold caller (the gate's fold_lane): the
        # Maintenance Ticket tick, Roy as holder, or a repair-style prefix;
        # a CALENDAR: diary task is its own lane (Kevin, 18 Oct 2026).
        lane = _load_gate().fold_lane(v.get("name", ""), v.get("teamMember"),
                                      v.get("maintenanceTicket"))
        for k in thread_keys(v.get("inboundUrl")):
            by.setdefault((k, lane), []).append(v)
    out = []
    for (k, lane), vs in by.items():
        if len(vs) > 1:
            vs = sorted(vs, key=lambda v: v.get("createdTime") or "")
            keeper = vs[0]
            closable, untouchable, folds = [], [], []
            different, children = [], []
            ids_here = {v["id"] for v in vs}
            if keeper.get("status") == "Approval":
                untouchable.append(keeper["id"])
            for v in vs[1:]:
                # A CHILD-OF follow-up is not its parent's twin (finding
                # 20261003-task-manager-733). create-agent-task.py stamps
                # "CHILD OF <parent id> " at the head of the Description when an
                # approved task's whole job was to raise this one, so closing it
                # against the parent throws away the work the parent approved.
                parent = child_of(v.get("description"))
                if parent and parent in ids_here:
                    children.append({"id": v["id"], "parent": parent})
                    continue
                # EVERY twin meets the fold check, not only an Approval one
                # (findings 20261002-task-manager-board-720, 20261009-task-manager-818).
                # One email thread can carry two unrelated matters, and a shared
                # thread alone was enough to list the wrong task as closable.
                vd = verdict(v.get("name", ""), keeper.get("name", "")) or {}
                # A DIARY CARD WAITING ON KEVIN, OR ONE HE HAS DECIDED, IS NEVER A KEEPER (18 Oct
                # 2026), the gate's own rule: a newer diary task about the same event (a moved
                # time, a cancellation) is its own card. Folded into an approved card waiting to be
                # written, its new time would sit in the Notes while the old time is written.
                if vd.get("match") and (keeper.get("status") == "Approval" or keeper.get("outcome")) \
                        and _load_gate().calendar_task(v.get("name", "")) \
                        and _load_gate().calendar_task(keeper.get("name", "")):
                    vd = {"match": False, "why": "a diary card for this event waits on Kevin; "
                                                 "a newer message about it is its own card"}
                if not vd.get("match"):
                    if v.get("status") == "Approval":
                        untouchable.append(v["id"])
                    else:
                        different.append({"id": v["id"], "why": vd.get("why", "")})
                    continue
                closable.append(v["id"])
                if v.get("status") == "Approval":
                    folds.append({"id": v["id"], "why": vd.get("why", "")})
            out.append({
                "thread": k, "lane": lane,
                "keeper": keeper["id"],
                "closable": closable,
                "untouchable": untouchable,
                "folds": folds,
                # Report only, no move owed: the pair shares a thread and nothing else.
                "sameThreadDifferentMatter": different,
                "childOf": children,
                "names": [v["name"] for v in vs],
            })
    return sorted(out, key=lambda g: (g["thread"], g["lane"]))


# ---------------------------------------------------------------------------
# State + digest
# ---------------------------------------------------------------------------

def read_state():
    p = base_dir() / "state.json"
    if not p.exists():
        return {}
    try:
        return json.loads(p.read_text())
    except (ValueError, OSError) as e:
        fail("state file unreadable at %s: %s" % (p, e))


def write_state(state):
    d = base_dir()
    d.mkdir(parents=True, exist_ok=True)
    tmp = d / "state.json.tmp"
    tmp.write_text(json.dumps(state, indent=1, sort_keys=True))
    tmp.rename(d / "state.json")


def digest_path():
    return base_dir() / ("digest-%s.jsonl" % date.today().isoformat())


def digest_append(entry):
    d = base_dir()
    d.mkdir(parents=True, exist_ok=True)
    entry = dict(entry, ts=datetime.now().isoformat(timespec="seconds"))
    with open(digest_path(), "a") as fh:
        fh.write(json.dumps(entry) + "\n")


def median_hours(values):
    """Median of a list of hour counts, or None on an empty lane."""
    vals = sorted(v for v in values if v is not None)
    if not vals:
        return None
    mid = len(vals) // 2
    if len(vals) % 2:
        return round(vals[mid], 1)
    return round((vals[mid - 1] + vals[mid]) / 2, 1)


def hours_waiting(f, now=None):
    """Hours since this task reached Kevin: Approval Slack TS (the moment the
    card was posted) with Created Time as the honest fallback. None when
    neither stamp exists. Shared by the board's waitingOnKevin views and the
    gate lane, so the two never disagree about the same task."""
    now = now or datetime.now(timezone.utc)
    sent = (parse_slack_ts(f.get("Approval Slack TS"))
            or parse_iso(f.get("Created Time")))
    return round((now - sent).total_seconds() / 3600, 1) if sent else None


def task_view(rec, activity_ids, dispatch_ids, now, lanes=None):
    """One board record → (bucket, view). Pulled out of cmd_board so the view
    shape is testable without a live read. The 1 Sep 2026 13:00 report showed
    every waiting-on-Kevin item as 0 hours because the view carried no
    hoursWaiting at all and the skill assumed it did."""
    f = dict(rec["fields"], _id=rec["id"])
    assignee = (f.get("Assignee") or {}).get("email", "")
    team = f.get("Team Member") or []
    is_kevin = assignee == KEVIN_EMAIL or KEVIN_REC in team
    # Dispatch's lane for this task (queue_lanes): None when the lanes were not read.
    entry = lanes.get(rec["id"]) if lanes is not None else None
    lane = (entry[0] if entry else "") if lanes is not None else None
    bucket, src, moved = classify(f, activity_ids, now, lane=lane)
    # A REST THAT HAS ENDED IS DUE, NOT STUCK (finding 10, 15 Nov 2026): the day it came due is its
    # last movement, so it is dispatch's work for the stuck clock's length before the foreman's.
    rest_due = ((entry[1] or {}).get("restDue") if entry else None) or None
    if rest_due:
        try:
            due_dt = datetime.strptime(str(rest_due)[:10], "%Y-%m-%d").replace(tzinfo=timezone.utc)
        except ValueError:
            due_dt = None
        if due_dt and (moved is None or due_dt > moved):
            moved, src = due_dt, "restDue"
            if bucket == "stuck" and (now - due_dt) < timedelta(days=STUCK_DAYS):
                bucket = "moving"
    # A stuck task dispatch already holds this slot is not the foreman's
    # to touch — set-subtract in code, never by eyeballing two JSON files.
    if bucket == "stuck" and rec["id"] in dispatch_ids:
        bucket = "inFlight"
    roy_touch = chase_due = None
    if bucket == "withRoy":
        # The weekly chase clock: the newest handover or chase note, with
        # Created Time as the floor. One chase per ROY_CHASE_DAYS, never more.
        roy_touch = (newest_note_stamp(f.get("Notes"), *ROY_TOUCH_MARKS)
                     or parse_iso(f.get("Created Time")))
        chase_due = (roy_touch is None
                     or (now - roy_touch) >= timedelta(days=ROY_CHASE_DAYS))
    view = {
        "id": rec["id"],
        "name": f.get("Task Name", ""),
        "status": f.get("Status"),
        "priority": f.get("Priority"),
        "dueDate": f.get("Due Date"),
        "taskType": f.get("Task Type"),
        "teamMember": team,
        "assigneeEmail": assignee,
        "hasAssignee": bool(f.get("Assignee")),
        "sentForApprovalBy": f.get("Sent For Approval By") or [],
        # Kevin's verdict, if any: an agent on its own schedule works only its own answered cards.
        "outcome": f.get("Approval Outcome") or "",
        "maintenanceTicket": bool(f.get("Maintenance Ticket")),
        "hardDeadline": bool(f.get("Hard Deadline")),
        "kevinOwned": is_kevin,
        "inboundUrl": f.get("Inbound Note URL Link"),
        "description": f.get("Description", "") or "",
        "createdTime": f.get("Created Time"),
        "lastMoved": moved.isoformat() if moved else None,
        "daysStill": (round((now - moved).total_seconds() / 86400, 1)
                      if moved else None),
        "hoursWaiting": hours_waiting(f, now),
        "movementSource": src,
        # agent-dispatch.py's lane for it ('' none, None not read): the one answer both share.
        "dispatchLane": lane,
    }
    if bucket == "resting":
        detail = (entry[1] if entry else {}) or {}
        view["restUntil"] = detail.get("restUntil") or None
        view["restWhy"] = detail.get("restWhy") or ""
    if rest_due:
        view["restDue"] = str(rest_due)[:10]
    if bucket == "held":
        detail = (entry[1] if entry else {}) or {}
        view["heldWhy"] = held_why(lane, detail)
        if detail.get("groupLead"):
            view["groupLead"] = detail["groupLead"]
    # `scheduled` too (18 Nov 2026): it is on the ownerless scan, and without its lane a hand-over to
    # Roy would never count as placing it (review of the scheduled bucket).
    if bucket in ("stuck", "moving", "held", "scheduled") and team:
        # Read here, where the Notes are in hand, for the ownerless check's `royAllowed`.
        view["royLane"] = roy_lane(f)
    wall = open_wall(f.get("Notes"))
    if wall:
        # The clock's, not the foreman's (7 Oct 2026): the pre-pass already made its move, and
        # `leave` on it fails verify. Read with agent-dispatch's own task_blocker.
        view["blocker"] = {"kind": wall["kind"], "subject": wall["subject"][:80],
                           "since": wall.get("since") or None}
    if bucket == "withRoy":
        view["royLastTouch"] = roy_touch.isoformat() if roy_touch else None
        view["chaseDue"] = bool(chase_due)
    if bucket == "decided":
        # Kevin's answer, verbatim: the move is whatever he said.
        view["approvalOutcome"] = f.get("Approval Outcome")
        view["approvalFeedback"] = f.get("Approval Feedback") or ""
        view["ask"] = (str(f.get("Agent Output") or "").strip().splitlines() or [""])[0]
        # What approving the card does: its RECOMMENDED: line, or on a card nobody escalated its
        # RECOMMENDED heading, marked option or carrying-out line (card_move, 15 Oct 2026).
        view["recommended"], view["recommendedFrom"] = card_move(f.get("Agent Output"))
        # An approval that chose an option needing answers he did not type: ask for those only.
        view["answersMissing"] = answers_missing(f)
        # Who held it when it was escalated: the gate's approve path re-links
        # the task to the sender, so the board restores this holder unless
        # Kevin named another.
        holders = HOLDER_RE.findall(str(f.get("Notes") or ""))
        view["priorHolder"] = [h for h in (holders[-1] if holders else "").split(",")
                               if h and h != "none"]
    return bucket, is_kevin, view


_GATE_MOD = None


def _load_gate():
    """create-agent-task.py as a module — imported, never copied, so the
    auto-reply signal the lane check uses can never drift from the one the
    creation gate uses (same pattern as inbound-triage.py)."""
    global _GATE_MOD
    if _GATE_MOD is None:
        import importlib.util
        p = Path(__file__).resolve().parent / "create-agent-task.py"
        spec = importlib.util.spec_from_file_location("od_catask", p)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _GATE_MOD = mod
    return _GATE_MOD


_SCRIPT_MODS = {}


def _load_script(filename, modname):
    """Another estate script as a module, imported once, never copied (same pattern as
    _load_gate): the wall parser is agent-dispatch.py's task_blocker, and the Roy split is
    reroute-roy-admin.py's classify and new_fields, so neither can drift from its owner."""
    if filename not in _SCRIPT_MODS:
        import importlib.util
        p = Path(__file__).resolve().parent / filename
        spec = importlib.util.spec_from_file_location(modname, p)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _SCRIPT_MODS[filename] = mod
    return _SCRIPT_MODS[filename]


def _load_dispatch():
    return _load_script("agent-dispatch.py", "od_dispatch")


_HOLDS = {}


def board_holds():
    """Kevin's standing holds as dispatch reads them (its load_standing_holds), once per run. An
    unreadable file is [] with the error kept, exactly as the queue treats it."""
    if "holds" not in _HOLDS:
        _HOLDS["holds"], _HOLDS["error"] = _load_dispatch().load_standing_holds()
    return _HOLDS["holds"]


def dispatch_reads(f, now):
    """True when dispatch would read this task at all: inside its window (Today, Overdue, or
    Upcoming and due) and under no standing hold. Both rules are agent-dispatch.py's own
    (in_dispatch_window, standing_holds.hold_for), so the board's `decided` and dispatch's cannot
    disagree about a card that waits on a date or on Kevin's hold."""
    d = _load_dispatch()
    today = now.astimezone(LONDON).date().isoformat()
    if not d.in_dispatch_window(f.get("Status") or "", f.get("Due Date"), today, bool(f.get("Some Day"))):
        return False
    task = {"name": f.get("Task Name") or "", "description": f.get("Description") or "",
            "outcome": f.get("Approval Outcome") or "", "approvedAt": f.get("Approved At") or "",
            "cantAt": d.standing_holds.latest_cant(f.get("Feedback History"))}
    return not d.standing_holds.hold_for(task, board_holds())


def held_why(lane, detail):
    """One plain line saying what a held task waits on, from dispatch's own listing of it."""
    if lane == "heldByStandingHold":
        return "Kevin's standing hold: %s" % (detail.get("holdTitle") or detail.get("holdId") or "")
    if lane == "heldUnderLead":
        return "held under %s %s while it is open" % (
            "Roy's request" if detail.get("heldFor") else "its lead task", detail.get("groupLead") or "")
    if lane == "royRequests":
        return "Roy's own request: worked by his assistant job, never by a slot"
    if lane == "skippedTier2":
        return "creditor correspondence parked while the Accounts Payable agent is not live"
    return lane


def read_dispatch_lanes(ai_agents, roster, roster_error):
    """({task id: (lane, extra)}, '') from agent-dispatch.py's queue_lanes, the classification
    build_queue lists by, or (None, why) when it could not be read. The board passes the rosters it
    has already read, so its ownerless list and dispatch's noLane are judged on one read. A failure
    never stops the board: it says NOT CHECKED and the board's own rules decide, as before."""
    try:
        d = _load_dispatch()
        return d.queue_lanes(ai_agents if ai_agents is not None else d.NOT_READ,
                             roster, roster_error), ""
    except SystemExit as e:
        return None, "the dispatch lanes read failed (%s)" % e
    except Exception as e:               # noqa: BLE001 — any failure is the same NOT CHECKED
        return None, "the dispatch lanes read failed (%s)" % str(e)[:200]


def finding_resolver(loader=None):
    """A function fid -> (id, status) for TOOL walls, reading the findings queue at most once and
    only when a wall cites a merged repeat. The decision is findings.py's survivor_status (one
    helper, never a copy): a repeat is judged by its survivor (review of PR #784)."""
    cache = {}

    def resolve(fid):
        if "state" not in cache:
            fm = (loader or (lambda: _load_script("findings.py", "od_findings")))()
            cache["fm"], cache["state"] = fm, fm.current_state()
        return cache["fm"].survivor_status(cache["state"], fid)
    return resolve


def open_wall(notes):
    """The task's open wall (agent-dispatch.py task_blocker), or None. The import only happens
    for a task whose Notes carry a blocker line at all."""
    if "BLOCKER OPEN" not in str(notes or ""):
        return None
    return _load_dispatch().task_blocker(notes)


def auto_reply_flag(f, cache=None, gate=None):
    """Why this lane item's source message is a machine acknowledgement, or
    None. Kevin's ask, 2 Sep 2026: the creation gate refuses NEW auto-reply
    tasks, but anything laned before it existed, or moved by hand, sits in
    his queue untouched. So the cleanse runs the SAME machine signal over
    the lane: the creation-time test (task name family, every scanned
    message on the thread flagged) plus the full signal over the stored
    message (sender, subject, receipt wording with no ask). A flag is a
    prompt for a one-line CLOSE PROPOSAL, never a silent removal, and a
    bounce never flags (the signal excludes it: a bounce IS a task)."""
    gate = gate or _load_gate()
    if cache is None:
        cache = gate.load_scan_cache()
    name = f.get("Task Name", "") or ""
    why = gate.auto_reply_refusal(
        {gate.F["name"]: name,
         gate.F["inboundUrl"]: f.get("Inbound Note URL Link", "") or ""},
        cache)
    if why:
        return why
    if gate.calendar_task(name):
        # A diary task is there for its date, and a booking confirmation is machine-sent
        # (Kevin, 18 Oct 2026): never prompt a close for it on the receipt wording.
        return None
    subject = name
    while gate.TASK_NAME_PREFIX_RE.search(subject):
        subject = gate.TASK_NAME_PREFIX_RE.sub("", subject, count=1)
    return gate.auto_reply_signal(
        {"from": f.get("Inbound Sender", "") or ""}, subject,
        f.get("Inbound Message Content", "") or "")


def lane_view(f, now=None, cache=None, gate=None):
    """One approvals-lane row → the view the cleanse and priority review judge.

    Age anchors on Approval Slack TS (the moment the card reached Kevin) with
    Created Time as the honest fallback — never the approval decision stamp,
    and never the due or last-modified stamps (both re-stamped by
    automations). The Agent Output is excerpted, not dumped: 600 characters is
    enough to judge stale/overtaken/duplicate without hauling every full
    draft through the run, and the tier-1 banner sits at the top when present."""
    now = now or datetime.now(timezone.utc)
    output = (f.get("Agent Output") or "").strip()
    return {
        "id": f.get("_id"),
        "name": f.get("Task Name", ""),
        "submittedBy": f.get("Sent For Approval By") or [],
        "approverEmail": (f.get("Approver") or {}).get("email", ""),
        "priority": f.get("Priority"),
        "hoursWaiting": hours_waiting(f, now),
        "createdTime": f.get("Created Time"),
        "inboundUrl": f.get("Inbound Note URL Link"),
        "description": f.get("Description", "") or "",
        "inboundSender": f.get("Inbound Sender", "") or "",
        "autoReply": auto_reply_flag(f, cache, gate),
        "outputExcerpt": output[:600] + ("…" if len(output) > 600 else ""),
        # Never proposed for closing: approving a close proposal on an episode card reads as Kevin approving the
        # episode (content-engine approval.py sync takes the Approval Outcome as his verdict).
        "episodeCard": episode_card(f),
    }


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------

TASK_FIELDS = [
    "Task Name", "Status", "Due Date", "Created Time", "Approved At",
    "Approval Slack TS", "Approval Outcome", "Team Member", "Assignee",
    "Sent For Approval By", "Some Day", "Maintenance Ticket", "Task Type",
    "Hard Deadline", "Inbound Note URL Link", "Priority",
    # Notes carries the dispatch stamps (escalate, handover, chase) the
    # classifier reads so a move is never repeated; Approval Feedback and
    # Agent Output carry Kevin's answer to a DECIDE: card (15 Sep 2026).
    "Notes", "Approval Feedback", "Agent Output",
    # His "I can't do this" stamps (standing_holds.latest_cant): a standing hold never parks the
    # answer to his own reason, and dispatch_reads asks hold_for exactly as the queue does.
    "Feedback History",
    # Description carries create-agent-task.py's "CHILD OF <parent id>" stamp.
    # It was missing from this read, so the CHILD-OF guard in the fold check
    # (finding 20261003-task-manager-733) read "" on every live record and could
    # never fire — a follow-up the parent's approval paid for was listed as its
    # parent's closable twin. Finding 20261010-task-manager-825.
    "Description",
]
# Field-name drift control: each of these appears on at least one record of
# any real board. If one vanishes from the WHOLE read, the name has drifted
# and every downstream judgement would silently degrade. (Sparse checkboxes —
# Some Day, Maintenance Ticket, Hard Deadline — are excluded: Airtable omits
# false checkboxes, so absence is normal for them.)
CONTROL_FIELDS = [
    "Task Name", "Status", "Created Time", "Team Member", "Assignee",
    "Due Date",
]
# The approval-lane stamps are TRANSIENT: a clean board (nothing waiting,
# every hand-back carried out) legitimately holds none of them, so requiring
# each one per-read false-positives the whole slot — the agent's own first
# live run filed exactly this (finding 20260825-task-manager-board-365).
# Their rename detection keys on the population instead: a board with a real
# Approval queue but NOT ONE of these fields anywhere is a drifted read. A
# single-field rename is still caught loudly at write time (dispatch 422s).
APPROVAL_STAMP_FIELDS = [
    "Approval Slack TS", "Sent For Approval By", "Approved At",
    "Approval Outcome",
]


def ownerless_views(buckets, ai_agents=None, dispatch=None, roster=None):
    """Open tasks with no Team Member and no Assignee, whatever their age (Kevin, 23 Sep 2026).
    The stuck rule waits seven days for no movement, so a task created with no owner sat unseen for
    a week: on 23 Sep a legal task due in October had been ownerless for five days.
    Only the actionable buckets: an Approval card has its raiser, a parked task is parked on
    purpose, and dispatch's in-flight work is dispatch's.

    A task held only by an AI agent that no robot works is ownerless too (15 Oct 2026): the AI
    Bookkeeper held two live tasks dispatch never read. `ai_agents` is {Team Members id: name} for
    the rows with Is AI Agent ticked; the test is agent-dispatch.py's own `no_lane_holders`, so the
    board and dispatch give one answer. `roster` is dispatch's register map, so a role agent Kevin
    paused, or one on its own schedule holding work that is not its own card, works nothing either
    (None: the register was unread, judged by the list alone). Each such view carries
    `noLaneHolder`, the agents' names."""
    out = []
    # `scheduled` too (18 Nov 2026): a task with its date ahead was `stuck` or `moving` before it had a
    # bucket of its own, and the 23 Sep case was exactly one, an ownerless legal task due in October.
    for b in ("stuck", "moving", "scheduled"):
        for v in buckets.get(b, []):
            if v.get("hasAssignee") or v.get("assigneeEmail"):
                continue
            # One task, one answer (15 Oct 2026): a task dispatch lists in a lane a robot works (its
            # worklist lanes, the Roy hand-over, a robot's own card) is not ownerless here, whoever
            # the Team Member is: an approved card whose holder was cleared is still carried out by
            # its sender. Only dispatch's noLane, and what it cannot place, come here.
            if v.get("dispatchLane") and v["dispatchLane"] not in OWNERLESS_LANES:
                continue
            if not v.get("teamMember"):
                out.append(v)
                continue
            if ai_agents is None:
                continue
            held = (dispatch or _load_dispatch()).no_lane_holders(
                v.get("teamMember"), v.get("sentForApprovalBy"), ai_agents,
                roster=roster, outcome=v.get("outcome") or "")
            if held:
                # Roy takes it only when it is his lane (royLane) and no holder is parked: a row
                # Paused, Planned or Retired on the register (the Operations Director agents parked
                # to January among them), or one the register cannot show, never goes to Roy.
                parked = [i for i in held if ((roster or {}).get(i) or {}).get("status") not in ("Built", "Live")]
                out.append(dict(v, noLaneHolder=[ai_agents.get(i, i) for i in held],
                                royAllowed=bool(v.get("royLane")) and not parked))
    return out


# Dispatch lanes (agent-dispatch.py task_lane) that leave a task to the board's ownerless step:
# held by agents no robot works, or a state dispatch cannot place.
OWNERLESS_LANES = ("noLane", "unclassified", "unmappedAgent")


def read_ai_agents():
    """({Team Members id: name} for every row with Is AI Agent ticked, ''), or (None, why) when
    the read failed. The AI CEO's row always exists and is ticked, so a read without it is broken,
    never empty. A failure never stops the board (review of PR #792): the ownerless check for
    agent-held tasks says NOT CHECKED instead, exactly as dispatch's queue does."""
    try:
        rows = query_all(TEAM_TABLE, "{Is AI Agent}", ["Name"], "AI agent roster read", soft=True)
    except Exception as e:               # noqa: BLE001 — any failure is the same NOT CHECKED
        return None, "the Team Members read failed (%s)" % str(e)[:200]
    out = {r["id"]: (r.get("fields") or {}).get("Name") or r["id"] for r in rows}
    if CEO_TEAM_REC not in out:
        return None, ("the Team Members read returned %d AI agent rows and not the AI CEO's: the "
                      "read is broken, not the roster empty" % len(out))
    return out, ""


def read_role_roster():
    """(dispatch's register map, '') or (None, why). The same read and the same map `route`
    judges a target by (fetch_role_roster)."""
    try:
        roster = _load_dispatch().fetch_role_roster()
    except SystemExit as e:
        return None, "the register read failed (%s)" % e
    except Exception as e:               # noqa: BLE001
        return None, "the register read failed (%s)" % str(e)[:200]
    if not roster:
        return None, "the register read returned no role agents: the read is broken"
    return roster, ""


def ownerless_problems(actions, scratch=None):
    """Every task on this slot's ownerless list must carry a recorded move (any move, `leave`
    included, because leaving it is a decision with a reason). Read from this slot's board.json,
    so the list checked is the list the foreman was shown."""
    scratch = scratch or os.environ.get("TASK_MANAGER_SCRATCH")
    if not scratch:
        return []
    try:
        board = json.loads((Path(scratch) / "board.json").read_text())
    except (OSError, ValueError):
        return []   # freshness_problems already reports a missing or unreadable board
    moved = {a.get("task") for a in actions if a.get("ok")}
    out = ["ownerless task %s (%s) was given no owner and no move this slot"
           % (v.get("id"), (v.get("name") or "")[:60])
           for v in board.get("ownerless") or [] if v.get("id") not in moved]
    # A task held by an agent no robot works could be `left` three times a day for ever (review
    # of PR #792). After LEAVE_STREAK_MAX leaves in a row, this slot's move must place it.
    run_start = os.environ.get("TASK_MANAGER_RUN_START")
    for v in board.get("ownerless") or []:
        if not v.get("noLaneHolder"):
            continue
        streak = leave_streak(prior_moves(v.get("id"), float(run_start) if run_start else None))
        mine = {a.get("move") for a in actions if a.get("ok") and a.get("task") == v.get("id")}
        placing = set(PLACING_MOVES) | ({"roy"} if v.get("royAllowed") else set())
        if streak >= LEAVE_STREAK_MAX and not mine & placing:
            out.append("task %s (%s) is held by %s, which no robot works, and was left %d slots running: "
                       "route it to an agent whose lane it is or escalate it to Kevin, never another leave%s"
                       % (v.get("id"), (v.get("name") or "")[:60], ", ".join(v["noLaneHolder"]), streak,
                          "" if v.get("royAllowed") or "roy" not in mine else
                          " (a hand-over to Roy is not a placement here: it is not his lane)"))
    return out


def _slot_board(scratch=None):
    """This slot's board.json, or None (freshness_problems reports a missing or unreadable one)."""
    scratch = scratch or os.environ.get("TASK_MANAGER_SCRATCH")
    if not scratch:
        return None
    try:
        return json.loads((Path(scratch) / "board.json").read_text())
    except (OSError, ValueError):
        return None


def held_problems(actions, scratch=None):
    """Every held task past the stuck clock must carry a recorded move this slot (review of PR #794,
    15 Oct 2026): 18 of the 20 held on the live board had waited more than seven days, one under a
    lead that was approved, carried out and kept open, so its door would never open by itself. A
    `leave` with a reason counts, but not for ever: after LEAVE_STREAK_MAX leaves in a row the move
    must place it (route, close, finish, chase, escalate, or `roy` where it is Roy's lane), the same
    limit alert_problems and ownerless_problems apply (review round 2 of PR #794)."""
    board = _slot_board(scratch)
    if not board:
        return []
    run_start = os.environ.get("TASK_MANAGER_RUN_START")
    out = []
    for v in board.get("held") or []:
        if not v.get("pastClock"):
            continue
        mine = {a.get("move") for a in actions if a.get("ok") and a.get("task") == v.get("id")}
        label = "held task %s (%s) has waited %s days (%s) past the %d-day clock" % (
            v.get("id"), (v.get("name") or "")[:60], v.get("daysStill"), v.get("why") or v.get("lane"), STUCK_DAYS)
        if not mine:
            out.append(label + " with no move this slot: close it if its lead covers it, route or escalate it, "
                       "or leave it with a reason")
            continue
        streak = leave_streak(prior_moves(v.get("id"), float(run_start) if run_start else None))
        placing = set(PLACING_MOVES) | ({"roy"} if v.get("royLane") else set())
        if streak >= LEAVE_STREAK_MAX and not mine & placing:
            out.append(label + " and was left %d slots running: close it if its lead covers it, route it, "
                       "escalate it to Kevin%s, never another leave"
                       % (streak, " or hand it to Roy (his lane)" if v.get("royLane") else ""))
    return out


def alert_problems(actions, scratch=None):
    """A stuck system alert (dispatch's lane `systemAlerts`: parked, never handed to an agent) is
    ordinary board work with no door, so after LEAVE_STREAK_MAX `leave` moves in a row this slot's
    move must place it: route, close, finish, chase, escalate, or `roy` where it is Roy's lane
    (review of PR #794, 15 Oct 2026). The same rule ownerless_problems applies to a holder no robot
    works."""
    board = _slot_board(scratch)
    if not board:
        return []
    run_start = os.environ.get("TASK_MANAGER_RUN_START")
    out = []
    for v in board.get("stuck") or []:
        if not isinstance(v, dict) or v.get("dispatchLane") != "systemAlerts":
            continue
        streak = leave_streak(prior_moves(v.get("id"), float(run_start) if run_start else None))
        mine = {a.get("move") for a in actions if a.get("ok") and a.get("task") == v.get("id")}
        placing = set(PLACING_MOVES) | ({"roy"} if v.get("royLane") else set())
        if streak >= LEAVE_STREAK_MAX and not mine & placing:
            out.append("task %s (%s) is a system alert dispatch never hands to an agent, and was left %d "
                       "slots running: route it, close it, escalate it to Kevin%s, never another leave"
                       % (v.get("id"), (v.get("name") or "")[:60], streak,
                          " or hand it to Roy (his lane)" if v.get("royLane") else ""))
    return out


LEAVE_STREAK_MAX = 3
# Moves that settle a task no robot works. `roy` counts only where the task is Roy's lane by the
# dispatcher's own rules (the view's `royAllowed`, set in ownerless_views; round 2 of PR #792).
PLACING_MOVES = ("route", "escalate", "close", "finish", "chase")


def roy_lane(f):
    """Why this task is Roy's to take by the dispatcher's own rules, or '': roy_match or
    property_match on the task, or a Maintenance Ticket that neither lane's veto nor Kevin's own
    home rules out. Imported from agent-dispatch.py, never copied."""
    d = _load_dispatch()
    name, desc, notes = f.get("Task Name") or "", f.get("Description") or "", f.get("Notes") or ""
    # A BUYING TASK is never Roy's lane by the name of the item (as task_lane, 12 Nov 2026):
    # "SOURCING: a replacement boiler" is a buy for Customer Service, not a repair, so handing it
    # to Roy never counts as placing it.
    if d.sourcing_task(name):
        return ""
    # AN AGENT BUILD IS NEVER ROY'S LANE EITHER (finding 20261207-agent-dispatch-1615, 15 Dec
    # 2026). roy_match carries the veto, but this function reaches Roy by two more routes that
    # skip it: property_match, and a Maintenance Ticket judged only by the two vetoes. So
    # "Build an agent to chase EICR renewals" still counted as Roy's lane here, and handing it to
    # him still read as placing it — the very thing that left rec4GVYmkN2njXcBB on him 65 days.
    if d.roy_agent_build(name):
        return ""
    hit = d.roy_match(name, desc, notes) or d.property_match(name, desc, notes)
    if hit:
        return hit
    everything = " ".join((name, desc, notes))
    if f.get("Maintenance Ticket") and not (d.ROY_EXCLUDE_RE.search(everything) or d.ROY_HOME_RE.search(everything)):
        return "maintenance ticket"
    return ""


def prior_moves(task, before=None, days=14):
    """This task's recorded moves (the `note` digest), oldest first, written before `before`
    (epoch seconds: this slot's start, so its own move is not counted). Priority corrections are
    not moves on who holds the task and are left out."""
    rows = []
    for p in sorted(base_dir().glob("digest-*.jsonl"))[-days:]:
        try:
            lines = p.read_text().splitlines()
        except OSError:
            continue
        for line in lines:
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if r.get("task") != task or r.get("move") == "priority":
                continue
            try:
                at = datetime.fromisoformat(str(r.get("ts"))).timestamp()
            except ValueError:
                continue
            if before is None or at < before:
                rows.append((at, r.get("move")))
    return [m for _, m in sorted(rows)]


def leave_streak(moves):
    """How many of the newest moves in a row were `leave`."""
    n = 0
    for m in reversed(moves):
        if m != "leave":
            break
        n += 1
    return n


def read_activity(now):
    """(rows, task ids) of Task Activity inside the stuck window: web-app edits are movement."""
    cutoff = (now - timedelta(days=STUCK_DAYS)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    activity = query_all(
        ACTIVITY_TABLE,
        "IS_AFTER({At}, DATETIME_PARSE('%s'))" % cutoff,
        ["TaskId"], "activity read")
    activity_ids = {a["fields"].get("TaskId") for a in activity
                    if a["fields"].get("TaskId")}
    if activity and not activity_ids:
        fail("%d Task Activity rows in the window but ZERO carry TaskId — the "
             "activity writer has drifted; every web-app edit would read as "
             "no-movement" % len(activity))
    return activity, activity_ids


def cmd_board(dispatch_queue_path=None):
    formula = "OR(%s)" % ",".join("{Status}='%s'" % s for s in OPEN_STATUSES)
    recs = query_all(TASKS_TABLE, formula, TASK_FIELDS, "board read")
    if not recs:
        fail("board read returned ZERO open tasks — with ~200+ live tasks that "
             "is a broken read, not an empty board")
    seen_fields = set()
    approval_rows = 0
    for r in recs:
        seen_fields.update(r["fields"].keys())
        if r["fields"].get("Status") == "Approval":
            approval_rows += 1
    drifted = [f for f in CONTROL_FIELDS if f not in seen_fields]
    if drifted:
        fail("field(s) %s absent from every one of %d records — field names "
             "have drifted, do not trust this read" % (drifted, len(recs)))
    if approval_rows >= 5 and not any(f in seen_fields for f in APPROVAL_STAMP_FIELDS):
        fail("%d Approval-status rows but none of %s appears on any record — "
             "the approval stamp field names have drifted"
             % (approval_rows, APPROVAL_STAMP_FIELDS))

    now = datetime.now(timezone.utc)
    activity, activity_ids = read_activity(now)

    dispatch_ids = set()
    if dispatch_queue_path:
        try:
            dispatch_ids = in_flight_ids(
                json.loads(Path(dispatch_queue_path).read_text()))
        except (OSError, ValueError) as e:
            # The board is independent of dispatch; a missing queue file must
            # not kill the pass, but it must be visible in the output.
            print("WARNING: dispatch queue unreadable (%s) — inFlight "
                  "detection disabled this slot" % e, file=sys.stderr)

    # Agent-held tasks no robot works (15 Oct 2026). A failed read never stops the board: the
    # blank-holder half still runs and the agent half says NOT CHECKED, as dispatch's queue does.
    ai_agents, ai_error = read_ai_agents()
    roster, roster_error = read_role_roster()
    # ONE TASK, ONE ANSWER (15 Oct 2026): dispatch's own lane for every task it reads, by its own
    # task_lane on its own read, so a task is never in its worklist and on this board's ownerless
    # or decided list at once, and what it holds is held here too. NOT CHECKED, never a quiet board.
    lanes, lanes_error = read_dispatch_lanes(ai_agents, roster, roster_error)
    if lanes_error:
        print("WARNING: dispatch lanes NOT CHECKED (%s): the board's own rules decide this slot"
              % lanes_error, file=sys.stderr)

    buckets = {"stuck": [], "waitingOnKevin": [], "parked": [], "moving": [], "inFlight": [],
               "withRoy": [], "escalated": [], "decided": [], "ownLane": [], "held": [], "resting": [],
               "scheduled": []}
    by_status, kevin_count = {}, 0
    for r in recs:
        status = r["fields"].get("Status", "?")
        by_status[status] = by_status.get(status, 0) + 1
        bucket, is_kevin, view = task_view(r, activity_ids, dispatch_ids, now, lanes)
        if is_kevin:
            kevin_count += 1
        buckets[bucket].append(view)

    for k in buckets:
        buckets[k].sort(key=lambda v: (v["lastMoved"] or ""))
    ownerless = ownerless_views(buckets, ai_agents, roster=roster)
    no_lane_check = ("NOT CHECKED: " + ai_error) if ai_error else (
        "checked (register unread, judged by dispatch's list alone: %s)" % roster_error
        if roster_error else "checked")
    if ai_error:
        print("WARNING: tasks held by an AI agent no robot works were NOT CHECKED: %s" % ai_error,
              file=sys.stderr)
    # Duplicates are judged over ACTIONABLE views only: parked (Some Day)
    # twins are deliberately dormant, and dispatch's in-flight tasks are not
    # the foreman's to touch this slot. waitingOnKevin views join so an
    # Approval twin can surface as untouchable.
    # Held twins are duplicate-checked too (review of PR #794): a held task is not the foreman's to
    # move, but a second task on its thread is still a second card for one matter.
    # NOT scheduled twins (18 Nov 2026), for the parked twins' reason: the keeper is the OLDEST task,
    # so a twin due now would fold into one not due until January and leave every list that is worked.
    # A scheduled twin joins the check on its date. The stated cost: until then the pair is two tasks.
    dupes = duplicate_groups(
        buckets["stuck"] + buckets["moving"] + buckets["waitingOnKevin"] + buckets["held"])
    # A door can stay shut (a lead kept open for weeks): a held task past the stuck clock needs a
    # move this slot, and verify names each one that has none (held_problems).
    for v in buckets["held"]:
        v["pastClock"] = v["daysStill"] is None or v["daysStill"] >= STUCK_DAYS
    out = {
        "generatedAt": now.isoformat(),
        "stuckDays": STUCK_DAYS,
        "counts": {
            "openTasksRead": len(recs),
            "activityRowsRead": len(activity),
            "byStatus": by_status,
            "kevinOwned": kevin_count,
            "stuck": len(buckets["stuck"]),
            "waitingOnKevin": len(buckets["waitingOnKevin"]),
            "parked": len(buckets["parked"]),
            "moving": len(buckets["moving"]),
            "inFlight": len(buckets["inFlight"]),
            "withRoy": len(buckets["withRoy"]),
            "royChaseDue": sum(1 for v in buckets["withRoy"] if v.get("chaseDue")),
            "escalated": len(buckets["escalated"]),
            "decided": len(buckets["decided"]),
            "ownLane": len(buckets["ownLane"]),
            # Held by dispatch on a door (alert, lead, Roy's job, tier-2 park, standing hold).
            "held": len(buckets["held"]),
            # Of those, waiting past the stuck clock: each needs a move this slot (verify).
            "heldPastStuckDays": sum(1 for v in buckets["held"] if v["pastClock"]),
            # Resting in dispatch until a date (a keep-open's next look, a status update's NEXT CHECK).
            "resting": len(buckets["resting"]),
            # Stored at Upcoming with the date still ahead: not due, never stuck, never a move.
            "scheduled": len(buckets["scheduled"]),
            # Of the worked tasks, those whose rest has ended: dispatch owes each a look.
            "restDue": sum(1 for b in ("stuck", "moving", "inFlight") for v in buckets[b] if v.get("restDue")),
            "duplicateGroups": len(dupes),
            "duplicateExtras": sum(len(g["closable"]) for g in dupes),
            "ownerless": len(ownerless),
            # Of those, held by an AI agent no robot works (ownerless_views, 15 Oct 2026).
            "ownerlessNoLane": sum(1 for v in ownerless if v.get("noLaneHolder")),
        },
        # Open tasks nobody holds, or only an AI agent no robot works holds (`noLaneHolder`), ANY
        # age: each gets one move THIS slot (Step 2a), and verify fails the slot if one was left
        # without a recorded move.
        "ownerless": ownerless,
        # Whether the agent-held half of that list was read: "NOT CHECKED: <why>" is said in the
        # report, never read as "no orphans".
        "noLaneCheck": no_lane_check,
        # Whether dispatch's lanes were read: "NOT CHECKED: <why>" means held, decided and ownerless
        # were judged by this board's own rules alone this slot, and the report says so.
        "dispatchLaneCheck": ("NOT CHECKED: " + lanes_error) if lanes_error else "checked",
        # Tasks dispatch holds on a door, each with its lane and what it waits on: never a move for
        # the foreman, never stuck, never ownerless. Listed so a hold is seen, never hidden.
        "held": [{"id": v["id"], "name": v["name"], "lane": v["dispatchLane"], "why": v.get("heldWhy", ""),
                  "groupLead": v.get("groupLead"), "daysStill": v["daysStill"], "pastClock": v["pastClock"],
                  # Roy's lane by dispatch's rules: a hand-over to Roy places it (held_problems).
                  "royLane": v.get("royLane") or ""}
                 for v in buckets["held"]],
        # Tasks resting in dispatch, each with the date its rest ends: never stuck, never a move.
        "resting": [{"id": v["id"], "name": v["name"], "restUntil": v.get("restUntil"), "why": v.get("restWhy", "")}
                    for v in buckets["resting"]],
        # Tasks not due yet, soonest first, each with its date and how long since it last moved: never
        # stuck and never a move, listed so a wait is seen, never hidden. Due today, it is board work.
        "scheduled": [{"id": v["id"], "name": v["name"], "dueDate": v["dueDate"], "daysStill": v["daysStill"]}
                      for v in sorted(buckets["scheduled"], key=lambda v: str(v["dueDate"] or ""))],
        "stuck": buckets["stuck"],
        "duplicates": dupes,
        "waitingOnKevin": buckets["waitingOnKevin"],
        "inFlight": [v["id"] for v in buckets["inFlight"]],
        # Roy's lane: listed in full so the chase is decided off `chaseDue`,
        # never off a re-read; escalated: ids only (the card is with Kevin).
        "withRoy": buckets["withRoy"],
        "escalated": [v["id"] for v in buckets["escalated"]],
        # Answered DECIDE: cards, each with Kevin's verdict and feedback: the
        # foreman's move this slot is the one he named.
        "decided": buckets["decided"],
        "parked": [v["id"] for v in buckets["parked"]],
        # Episode cards the Content Engine closes itself once the episode is out: never a move for the board. The age
        # is the backstop: one still open after OWN_LANE_CHECK_DAYS is checked against the publishing record.
        "ownLane": [{"id": v["id"], "name": v["name"], "daysStill": v["daysStill"]} for v in buckets["ownLane"]],
        "ownLaneCheckDays": OWN_LANE_CHECK_DAYS,
    }
    print(json.dumps(out, indent=1))


# The gate lane read serving Step 2b (approval-gate cleanse, Kevin's approved
# extension of 1 Sep 2026) and Step 3b (priority review). Same population as
# Kevin's queue on the AI Agents page: Status Approval AND loop-raised (Sent
# For Approval By set). Legacy Approval rows without that stamp are STUCK
# work (4 Aug 2026 lesson) and never match the formula, so the cleanse can
# never sweep them — that guarantee lives HERE, not in the skill's judgement.
GATE_FORMULA = "AND({Status}='Approval', LEN({Sent For Approval By}&'')>0)"
GATE_FIELDS = [
    "Task Name", "Status", "Created Time", "Approval Slack TS",
    "Sent For Approval By", "Approver", "Priority", "Agent Output",
    "Inbound Note URL Link", "Inbound Sender", "Inbound Message Content",
    # lane_view reads Description too, same CHILD OF stamp, same blind spot.
    "Description",
]


def cmd_gate(task=None):
    if task:
        # Full single-item read for building a cleanse proposal: dispatch
        # submit REPLACES Agent Output wholesale, so the proposal file must
        # carry the original submission below it — which needs the FULL
        # text, not the lane listing's 600-char excerpt.
        rec = airtable_request("GET", "%s/%s" % (TASKS_TABLE, task), None,
                              "gate single read")
        f = dict(rec.get("fields", {}), _id=rec["id"])
        view = lane_view(f)
        view["outputFull"] = (f.get("Agent Output") or "").strip()
        print(json.dumps(view, indent=1))
        return
    recs = query_all(TASKS_TABLE, GATE_FORMULA, GATE_FIELDS, "gate lane read")
    # Zero-read control: lane=0 while many rows sit at Status Approval means
    # the formula's stamp field has drifted, because a typo'd field name
    # returns 200 OK and an empty list. A handful of legacy rows alongside an
    # empty lane is normal; five or more stamped-era rows with NO lane match
    # is a broken read, not a clean gate.
    status_only = query_all(TASKS_TABLE, "{Status}='Approval'",
                            ["Task Name"], "gate control read")
    if not recs and len(status_only) >= 5:
        fail("gate lane read matched ZERO rows while %d tasks sit at Status "
             "Approval — the formula's field names have drifted, do not "
             "trust this read" % len(status_only))
    now = datetime.now(timezone.utc)
    gate = _load_gate()
    cache = gate.load_scan_cache()
    lane, other = [], []
    for r in recs:
        v = lane_view(dict(r["fields"], _id=r["id"]), now, cache, gate)
        # Empty Approver = Kevin (same rule dispatch applies at submit time);
        # a submission awaiting someone else is not his to cleanse or rank.
        if not v["approverEmail"] or v["approverEmail"] == KEVIN_EMAIL:
            lane.append(v)
        else:
            other.append(v)
    lane.sort(key=lambda v: -(v["hoursWaiting"] or 0))  # oldest first
    out = {
        "generatedAt": now.isoformat(),
        "counts": {
            "laneRead": len(recs),
            "kevinLane": len(lane),
            "otherApprovers": len(other),
            "legacyApprovalRows": len(status_only) - len(recs),
            # Lane items whose source message is a machine acknowledgement:
            # each one is a CLOSE PROPOSAL waiting to be written. Zero is
            # the healthy number; a non-zero count is reported, never hidden.
            "autoReplyFlagged": sum(1 for v in lane if v["autoReply"]),
        },
        "medianAgeHours": median_hours([v["hoursWaiting"] for v in lane]),
        "lane": lane,
        "otherApprovers": other,
    }
    print(json.dumps(out, indent=1))


def cmd_note(task, move, reason, name=""):
    digest_append({"task": task, "move": move, "reason": reason, "name": name})
    print(json.dumps({"noted": task, "move": move}))


# The Step 3b approval-queue review's ONE write. Kevin's queue on the AI
# Agents page sorts tier-1 first, then this field, then longest waiting —
# so the board's 9am/1pm/5pm judgement reaches him through it. Options are
# the LIVE single-select names; 'Project' is a workstream marker the board
# never writes, and there is deliberately NO typecast: a typo'd option must
# 422 loudly, never mint a phantom select option on a shared field.
PRIORITY_FIELD = "fldS21RwmwOqt71LI"
PRIORITY_OPTIONS = ("Urgent", "High", "Not Urgent")


def cmd_priority(task, value):
    airtable_request("PATCH", "%s/%s" % (TASKS_TABLE, task),
                     {"fields": {PRIORITY_FIELD: value}}, "priority write")
    digest_append({"task": task, "move": "priority", "to": value})
    print(json.dumps({"task": task, "priority": value}))


def cmd_score(stuck, open_total, kevin):
    state = read_state()
    history = state.get("history", {})
    today = date.today().isoformat()
    history[today] = int(stuck)
    state["history"] = trim_history(history)
    write_state(state)
    text = metric_text(int(stuck), int(open_total), int(kevin))
    airtable_request(
        "PATCH", "%s/%s" % (AGENTS_TABLE, TASKMGR_REGISTER_ROW),
        {"fields": {METRIC_SCORE_FIELD: text}}, "metric score write")
    print(json.dumps({"metric_score": text, "written_to_register": True}))


def cmd_publish():
    today = date.today().isoformat()
    src = digest_path()
    if not src.exists():
        fail("no digest for today at %s — nothing ran, nothing to publish" % src)
    rows = [json.loads(l) for l in src.read_text().splitlines() if l.strip()]
    if not rows:
        fail("today's digest is empty — refusing to publish a blank day")
    summary, decisions = format_daily_log(rows)
    log_day = "%s - %s" % (AGENT_NAME, today)
    # One atomic upsert on the primary key. The find-then-create shape has a
    # race between the three daily slots AND a silent-zero trap (a renamed
    # Log Day field would read as "not found" and create a duplicate every
    # slot); performUpsert 422s loudly on a bad merge field instead.
    out = airtable_request(
        "PATCH", DAILY_LOG_TABLE,
        {"performUpsert": {"fieldsToMergeOn": [ALOG["logDay"]]},
         "records": [{"fields": {
             ALOG["logDay"]: log_day,
             ALOG["date"]: today,
             ALOG["agent"]: [TASKMGR_REGISTER_ROW],
             ALOG["summary"]: summary,
             ALOG["decisions"]: decisions,
         }}],
         "typecast": True}, "daily log upsert")
    created = out.get("createdRecords") or []
    print(json.dumps({"published": "created" if created else "updated",
                      "log_day": log_day, "decisions": len(rows),
                      "summary": summary}))


# ---------------------------------------------------------------------------
# THE CLOCK (Kevin, 7 Oct 2026)
# ---------------------------------------------------------------------------
#
# Measured 23 Sep to 6 Oct 2026: 1,346 board moves, 1,020 of them "leave" (76%).
# 39 tasks sat on walls, 24 of them three days or more, and 24 of the 39 were
# never touched. The skill never said BLOCKER, this script had no wall logic,
# and escalate refuses a blocked task, so "leave" was the only move left.
# Kevin's rule: a wall past its clock is stuck, and the move is the conversion
# that clears it, never "leave". Clocks: SIGN-IN 1 day, TOOL 3, KEVIN 3, and a
# Roy hand-off 7 days with no movement. A wall's age is read from its own
# `[since]` stamp (the date on its BLOCKER OPEN line when it has none), never
# from note writes, so a sweep's or an agent's note never resets it.
#
# The clock runs in code before the model step (task-manager-run.sh). One move
# per task per slot; each move once per wall, keyed on a marker line in Notes
# that names the wall's opening; every write is built from a fresh read by
# field id and made only while the same wall still stands. It writes
# clock.json (verify reads it) and clock.md (the report's Clock section).
CLOCK_DAYS = {"SIGN-IN": 1, "TOOL": 3, "KEVIN": 3}
# The wall build-lane.py request records on an approved Build card (scripts/build-lane.py WALL_SUBJECT).
BUILD_WALL_SUBJECT = "approved build"
ROY_CLOCK_DAYS = 7
# Reminder emails to Roy per slot, oldest hand-off first (session lead, 7 Oct 2026). A dry run that
# day found 38 of his 52 tasks past the clock; even ten a slot is 30 emails a day to one person,
# which is noise. Three a slot is nine a day at most. Moves to an agent are not capped (they email
# nobody), and a refused or skipped notify uses no place.
ROY_NOTIFY_CAP = 3
CLOCK_BY = "task-manager clock"
# The 09:00 brief lists a Hard Deadline task only when it is due within this many days or overdue
# (scripts/slack-automation/money-daily-worker.js DEADLINE_DAYS).
BRIEF_HORIZON_DAYS = 7
LONDON = ZoneInfo("Europe/London")
# Task field ids, js/config.js TASK_FIELDS. The clock's fresh read and its write use ids on both
# sides (CLAUDE.md: one key style for a read-modify-write).
TF = {
    "name": "fldgFjGBw6bTKJFCD", "status": "fldx4qCw17UfrKpaN", "notes": "fldR7apBzSp3oxFxz",
    "dueDate": "fld7XP8w8kbxfETV4", "hardDeadline": "fldZKzIxgyrQ8CG8a",
    "teamMember": "flduCtmQGpOA4eWaj",
}
CLOCK_FIELDS = [
    "Task Name", "Status", "Notes", "Approval Outcome", "Approved At", "Approval Slack TS",
    "Created Time", "Team Member", "Sent For Approval By", "Hard Deadline", "Some Day",
    "Agent Output", "Due Date", "Deferred Until", "Description",
]
# THE STUCK CARD (gap found 29 Nov 2026; Kevin's no-silent-parking rule of 14 Oct 2026).
# A tenant's tenancy pack was approved at 12:41 on 22 Nov and met a TOOL wall at 13:05: the
# Adobe send door refused robots until a code fix landed. The wall went to the fixer alone, this clock
# raised its finding to critical on 25 Nov, and the fix landed on 29 Nov. Seven days, and no card ever
# reached Kevin: the no-card rule leaves a walled task to this clock (agent-dispatch.py settle_no_cards,
# "a wall has its own owner"), and this clock only ever spoke to the fixer about a TOOL wall. A SIGN-IN,
# SITE or KEVIN wall already puts the task in his queue as a card; a TOOL wall never did. So approved
# work stuck on a TOOL wall for STUCK_CARD_HOURS gets ONE decision card for Kevin, once per wall: a child
# task of the stuck one (create-agent-task.py --parent, which is its own duplicate check) put in his
# queue through agent-dispatch.py escalate, the one decision-card door. The card closes itself when its
# wall clears or its task closes, unless he has answered it (then it is the Operations Manager's).
STUCK_CARD_HOURS = 48
# PAUSED (Kevin, 30 Nov 2026, "Yes, pause them"). The first three cards gave wrong advice: an OPEN finding
# was called "a fix on its way" when no fixer had claimed it in 3 to 23 days, approving "wait" closed the
# card for good, and one card recommended reviving work Kevin had already ruled dropped. While this is
# False no card is made; unanswered ones still close themselves. Kevin sees the corrected card before this
# goes back to True.
STUCK_CARDS_ON = False
# Stuck cards per slot, oldest first (the Roy reminder cap's pattern). The first live dry run, 29 Nov 2026,
# found 17 approved tasks already stuck 2 to 65 days: three a slot is nine a day, so a backlog clears in
# days without putting a stack of cards on Kevin in one go.
STUCK_CARD_CAP = 3
# Attempts per slot, apart from cards made: a run of refusals (cancelled at once) never churns the board.
STUCK_CARD_TRIES = 5
STUCK_CARD_MARK = "STUCK CARD"
STUCK_CARD_PREFIX = "STUCK: "
STUCK_CLOSED_MARK = "STUCK CARD CLOSED"
# The card's Description names the stuck task and its wall, so the card can tell when that wall is gone.
STUCK_WALL_RE = re.compile(r"STUCK WALL: (rec[A-Za-z0-9]{14}) \(TOOL wall since ([^)\n]+)\)")
# The card task's own fields, create-agent-task.py F.
CARD_F = {"name": "fldgFjGBw6bTKJFCD", "status": "fldx4qCw17UfrKpaN", "due": "fld7XP8w8kbxfETV4",
          "team": "flduCtmQGpOA4eWaj", "desc": "fldRGhBQViKZKtkQ6", "outcome": "fldrHBSr6qoUfaKuZ"}
LINE_STAMP_RE = re.compile(r"^\[(\d{1,2} \w{3} \d{4})(?: (\d{1,2}):(\d{2}))?")
# Roy's own words on a task: his Property Manager page signs "[YYYY-MM-DD HH:MM Roy Lavin]"
# (workers/property-manager/compute.mjs appendNote); his assistant signs
# "[DD Mon YYYY HH:MM Roy Lavin via his assistant, rec...]" (roy-assistant.py ROY_TASK_NOTE_TAG); his
# emailed reply is "[D Mon YYYY HH:MM Roy Lavin by email, <id>]" (roy_mail.py, 1 Dec 2026).
ROY_PAGE_NOTE_RE = re.compile(r"^\[(\d{4}-\d{2}-\d{2}) \d{1,2}:\d{2} Roy Lavin\]", re.M)
ROY_ASSISTANT_NOTE_RE = re.compile(r"^\[(\d{1,2} \w{3} \d{4})(?: \d{1,2}:\d{2})? Roy Lavin (?:via his assistant|by email),", re.M)


def _sel(v):
    return v.get("name", "") if isinstance(v, dict) else str(v or "")


def london_today(now):
    return now.astimezone(LONDON).date()


def wall_opened_from_line(notes, d):
    """When the task's open wall was written, from the stamp on its BLOCKER OPEN line, or None.
    For a wall recorded before `[since]` existed."""
    last = None
    for m in d.BLOCKER_LINE_RE.finditer(str(notes or "")):
        last = m
    if not last or last.group("mark") != d.BLOCKER_OPEN_MARK:
        return None
    s = LINE_STAMP_RE.match(last.group(0))
    if not s:
        return None
    try:
        day = datetime.strptime(s.group(1), "%d %b %Y")
    except ValueError:
        return None
    return day.replace(hour=int(s.group(2) or 0), minute=int(s.group(3) or 0),
                       tzinfo=LONDON).astimezone(timezone.utc)


def wall_age(b, notes, now, d):
    """(days, key) for an open wall: from its `[since]`, else its line's stamp, else (None,
    "undated"). The key names the wall's opening, so a clock move is made once per wall."""
    since = parse_iso(b.get("since"))
    if since:
        return (now - since).total_seconds() / 86400, b["since"]
    opened = wall_opened_from_line(notes, d)
    if opened:
        return (now - opened).total_seconds() / 86400, "line " + opened.strftime("%Y-%m-%dT%H:%MZ")
    return None, "undated"


def clock_marker(kind, key):
    return "CLOCK (%s wall since %s)" % (kind, key)


def in_kevin_lane(f, d):
    """True when the task sits in Kevin's approval queue: a card waiting on his verdict, or an
    approved card back in front of him as Your step (agent-dispatch.py, PR 720)."""
    if _sel(f.get("Status")) != "Approval" or not (f.get("Sent For Approval By") or []):
        return False
    outcome = _sel(f.get("Approval Outcome"))
    if not outcome:
        return True
    return outcome in d.APPROVED and d.your_step_split(f.get("Agent Output"))[0] is not None


def wall_decision(row, f, now, d, findings_error="", resolve=None):
    """What the clock does about one open wall. Pure: reads the blocker row and the task."""
    kind = row.get("kind")
    out = {"task": row.get("task"), "name": str(f.get("Task Name") or row.get("name") or "")[:90],
           "kind": kind, "subject": str(row.get("subject") or "")[:80], "clock": CLOCK_DAYS.get(kind),
           "past": False, "action": None, "why": ""}
    notes = str(f.get("Notes") or "")
    b = d.task_blocker(notes)
    if not b or b["kind"] != kind or not str(row.get("subject") or "").startswith(b["subject"]):
        out["why"] = "the wall changed between the blocker read and the task read; the next slot judges it"
        return out
    days, key = wall_age(b, notes, now, d)
    out["days"] = round(days, 1) if days is not None else None
    if out["clock"] is None:
        out["why"] = "a %s wall has no clock: Kevin's Add a new site clears it" % kind
        return out
    if kind == "TOOL" and b.get("subject") == BUILD_WALL_SUBJECT:
        # An approved build waits its turn in the build lane (20 Nov 2026): one is built each
        # morning, so a queue of ten waits up to ten days by design. Raising its finding to
        # critical moves nothing (the lane does not read severity) and the note would say the
        # fault fixer takes it, which it never does.
        out["why"] = "an approved build waiting its turn in the build lane"
        return out
    if days is not None and days < out["clock"]:
        return out
    # Past the clock. A wall nothing can date is treated as past it, never as fresh.
    out["past"] = True
    if days is None:
        out["undated"] = True
    out["marker"] = clock_marker(kind, key)
    marked = out["marker"] in notes
    if kind == "TOOL":
        fid = row.get("finding") or b.get("finding") or ""
        status = row.get("findingStatus") or ""
        if fid and status == "duplicate" and resolve and not findings_error:
            # The wall cites a repeat that was merged into another finding. Its clock runs on the
            # survivor: that is the one the fixer works and the one whose fix clears this wall.
            try:
                target, status = resolve(fid)
            except Exception as exc:  # noqa: BLE001 — said, never read as "nothing to raise"
                findings_error = "merged repeat %s could not be resolved: %s" % (fid, str(exc)[:120])
                target = fid
            if target and target != fid:
                out["cited"], fid = fid, target
        out["finding"] = fid
        if not fid:
            out["why"] = ("no finding is named on the wall, so there is nothing to raise: the agent must "
                          "record the wall again with its finding")
        elif findings_error:
            out["why"] = "the findings queue could not be read: %s" % findings_error[:160]
        elif status != "open":
            out["why"] = "finding %s is %s, not unclaimed: %s" % (
                fid, status or "not in the queue", str(row.get("tool") or "")[:160] or "nothing more said")
        else:
            out["action"], out["annotate"] = "escalate", not marked
        return out
    if kind == "KEVIN" and not in_kevin_lane(f, d):
        if _sel(f.get("Approval Outcome")) in d.APPROVED:
            out["why"] = ("approved but not yet in his queue as Your step: agent-dispatch.py has no one-task "
                          "conversion, so the half-hourly blocker sweep moves it there")
        else:
            out["why"] = ("not approved and not in his queue: a KEVIN wall on unapproved work has no door; the "
                          "agent must submit the step as a KEVIN ONLY card")
        return out
    today = london_today(now)
    due = str(f.get("Due Date") or "")[:10]
    if parked_on_purpose(f, now):
        out["why"] = "parked on purpose (Some Day, a standing hold or Kevin's own date, %s): never ticked" % (
            due or "no date")
    elif f.get("Hard Deadline"):
        horizon = (today + timedelta(days=BRIEF_HORIZON_DAYS)).isoformat()
        if due and due <= horizon:
            out["why"], out["already"] = "already carries Hard Deadline, due %s, so it is on the brief" % due, True
        else:
            # A real deadline someone else ticked: its date is the letter's, never the clock's to move.
            out["why"] = "carries Hard Deadline %s, so the brief cannot show it yet; its date is left as set" % (
                "due " + due if due else "with no due date")
    elif marked:
        out["why"] = "Hard Deadline was ticked once for this wall and taken off since: left as it was set"
    elif str(f.get("Deferred Until") or "")[:10] > today.isoformat():
        out["why"] = "knocked back until %s; the brief shows it from then" % str(f.get("Deferred Until"))[:10]
    else:
        out["action"] = "tick"
    return out


def stuck_marker(key):
    return "%s (TOOL wall since %s)" % (STUCK_CARD_MARK, key)


def _day(dt):
    """A plain day for Kevin's card: "22 Nov 2026"."""
    return dt.astimezone(LONDON).strftime("%-d %b %Y")


def _for_days(hours):
    days = int(hours // 24)
    return "%d day%s" % (days, "" if days == 1 else "s") if days >= 1 else "%d hours" % int(hours)


# A fix is on its way only while the finding is open, claimed or on a PR, and the wall row does not say
# nothing will clear it (agent-dispatch.py tool_wall_state's words). Deferred, rejected, tasked, unfiled
# or out of every fixer's reach: no fix is coming, so the card must never recommend waiting (review of
# this change: the oldest stuck task's finding was deferred under a ruling to drop the work).
FIX_COMING_STATUSES = ("open", "claimed", "pending", "tasked")
NO_FIX_RE = re.compile(r"nothing will clear|no fixer can reach|rejected", re.I)
# The line cmd_escalate stamps on a card it put in Kevin's queue.
ESCALATED_MARK = "Escalated to Kevin as a decision card"


def fix_coming(dec):
    """A finding moved to a task clears when that task does; one deferred TO A DATE comes back open on it
    (tool_wall_state's "deferred until"). Both are a fix on its way. A plain deferral is final."""
    tool = str(dec.get("tool") or "")
    status = dec.get("findingStatus")
    on_way = status in FIX_COMING_STATUSES or (status == "deferred" and "deferred until" in tool.lower())
    return bool(dec.get("finding")) and on_way and not NO_FIX_RE.search(tool)


def stuck_decision(row, f, now, d, findings_error=""):
    """The stuck card for one open wall, or None when the wall is not approved work stuck on a code fix.
    Pure. Stuck since the LATER of the wall's opening and Kevin's approval: work he approved after it met
    the wall has only been stuck, for him, since he approved it."""
    if row.get("kind") != "TOOL" or _sel(f.get("Approval Outcome")) not in d.APPROVED:
        return None
    if _sel(f.get("Status")) in ("Completed", "Cancelled"):
        return None
    notes = str(f.get("Notes") or "")
    b = d.task_blocker(notes)
    if not b or b["kind"] != "TOOL" or not str(row.get("subject") or "").startswith(b["subject"]):
        return None                       # the wall decision says the wall changed under the read
    if b.get("subject") == BUILD_WALL_SUBJECT:
        return None                       # an approved build waits its turn in the build lane by design
    days, key = wall_age(b, notes, now, d)
    opened = now - timedelta(days=days) if days is not None else None
    starts = [t for t in (opened, parse_iso(f.get("Approved At"))) if t]
    start = max(starts) if starts else None
    hours = (now - start).total_seconds() / 3600 if start else None
    out = {"task": row.get("task"), "name": str(f.get("Task Name") or row.get("name") or "")[:90],
           "kind": "STUCK", "subject": str(row.get("subject") or "")[:80], "clock": STUCK_CARD_HOURS / 24,
           "past": False, "action": None, "why": "",
           "days": round(hours / 24, 1) if hours is not None else None}
    if hours is not None and hours < STUCK_CARD_HOURS:
        return out
    # Past it. A wall and an approval nothing can date are treated as past, never as fresh.
    out.update({"past": True, "marker": stuck_marker(key), "wallKey": key, "hours": hours,
                "openedAt": opened.isoformat() if opened else "", "approvedAt": str(f.get("Approved At") or ""),
                "finding": row.get("finding") or b.get("finding") or "", "findingStatus": row.get("findingStatus") or "",
                "wallSubject": b.get("subject") or "", "tool": str(row.get("tool") or "")[:200]})
    # The marks of a real approval, by the one shared check: create-agent-task.py --parent refuses a card
    # without them, and a card that can never be made would hold a place under the cap every slot.
    evidence = _load_script("approval_evidence.py", "od_approval_evidence").approval_evidence_problem(
        {"fld30Yw8SWYVp049g": f.get("Sent For Approval By"), "fldr4Mvf2RzKvhZhi": f.get("Approved At")},
        str(f.get("Created Time") or ""))
    if out["marker"] in notes:
        out["why"], out["already"] = "the one card for this wall was made already", True
    elif findings_error:
        # Every finding reads as unknown then, so the card would say no fix is coming when one may be.
        # Once made, a card is never remade, so a wrong one would stand (second review of this change).
        out["why"] = "the findings queue could not be read (%s), so no card this slot" % findings_error[:120]
    elif not STUCK_CARDS_ON:
        out["why"] = "stuck cards are paused (Kevin, 30 Nov 2026): no card"
    elif evidence:
        out["why"] = "its approval carries no real approval marks (%s), so no card can be raised under it" % evidence
    elif parked_on_purpose(f, now):
        out["why"] = "parked on purpose (Some Day, a standing hold or Kevin's own date): no card"
    else:
        out["action"] = "stuck_card"
    return out


def stuck_card_name(name, dec, d):
    """The card's name. The stuck task's own name, unless that would read as a machine alert to the
    clear-alerts sweep, which takes such a card off Kevin's queue (review of this change)."""
    card = (STUCK_CARD_PREFIX + name)[:250]
    if d.system_alert_match(None, card):
        approved = parse_iso(dec.get("approvedAt"))
        card = STUCK_CARD_PREFIX + "work you approved%s, waiting on a code fix" % (
            (" on %s" % _day(approved)) if approved else "")
    return card


def stuck_card_texts(dec, name, now, d):
    """(ask, brief, plain task, plain approve) for the card. Plain words, no ids in the two plain lines
    (agent-dispatch.py plain_summary_problem refuses machine detail there). What it recommends depends on
    whether a fix is on its way: waiting is never the default when nothing will clear the wall."""
    approved = parse_iso(dec.get("approvedAt"))
    opened = parse_iso(dec.get("openedAt"))
    hours = dec.get("hours")
    waited = _for_days(hours) if hours is not None else "more than two days"
    on_day = ("on %s" % _day(approved)) if approved else "earlier"
    finding = dec.get("finding") or ""
    status = dec.get("findingStatus") or ""
    coming = fix_coming(dec)
    if not finding:
        fix = "No fix is filed for it, so no code fix is coming as things stand."
    elif coming:
        fix = "The fix is filed for the robot fixer as %s (%s)." % (finding, status)
    else:
        fix = "The fix was filed as %s, but no fix is coming as things stand: %s." % (
            finding, (dec.get("tool") or status or "the fixer has closed it").rstrip("."))
    happened = ("WHAT HAS HAPPENED: The robot stopped %s, and the work has now waited %s since your approval. "
                "What it is waiting for: %s. %s This card is made once, 48 hours in, so approved work never sits "
                "stuck without you knowing (your 14 Oct 2026 rule: no silent parking). If the wall clears before "
                "you answer, this card closes itself." % (
                    ("on %s" % _day(opened)) if opened else "on an undated day", waited,
                    dec.get("wallSubject") or dec.get("subject") or "a code fix", fix))
    what = ("WHAT THIS IS: You approved \"%s\" %s. A robot started carrying it out and stopped, because it needs "
            "a code fix that has not landed. Until then, nothing on it moves." % (name, on_day))
    if coming:
        ask = "Leave it with the fixer, or have it done another way? Work you approved %s has waited %s on a code fix." % (
            on_day, waited)
        options = ["OPTIONS:",
                   "A. Wait for the fix. The card closes, and the robot finishes the job by itself the moment the fix lands.",
                   "B. Have it done another way today. Say how in the note (for example: do it from my Chrome, or "
                   "bring it to me to do) and press Request changes. The stuck work goes back to its agent with your note."]
        rec = ("RECOMMENDED: A, because a fix is on its way and the robot finishes the job without you once it lands. "
               "Choose B if it cannot wait: a tenant, a deadline or money.")
        plain_approve = "The card closes and the work waits for the fix: the robot finishes the job the moment the fix lands."
    else:
        ask = "Find another way, or drop it? Work you approved %s has waited %s on a code fix that is not coming." % (
            on_day, waited)
        options = ["OPTIONS:",
                   "A. Find another way. The stuck work goes back to its agent today to get round the missing fix, "
                   "and its card comes to you.",
                   "B. Drop it. Say so in the note and press Request changes: the stuck work is closed as not done."]
        rec = "RECOMMENDED: A, because no code fix is coming, so waiting would leave it stuck for good."
        plain_approve = ("The stuck work goes back to its agent today to find a way round the missing fix, and its "
                         "card comes to you.")
    brief = "\n".join([what, "", happened, ""] + options + ["", rec])
    if d.MONEY_ASK_RE.search("%s %s" % (ask, name)) and not d.MONEY_FIGURE_RE.search(brief):
        brief += ("\n\nAMOUNT NOT KNOWN: this card is about a robot being stuck, not a payment; any amount is in "
                  "the approved work itself, under its own card.")
    plain_task = "You approved this %s and it has not been done: a robot has been stuck %s on a code fix that has not landed." % (
        on_day, waited)
    return ask, brief, plain_task, plain_approve


def _brief_dir():
    base = os.environ.get("TASK_MANAGER_SCRATCH")
    if base:
        Path(base).mkdir(parents=True, exist_ok=True)
        return base
    import tempfile
    return tempfile.mkdtemp(prefix="stuck-card-")


def stuck_cards_for(parent, key):
    """Every card ever made for this wall, at ANY status. create-agent-task.py's --parent check sees open
    children only, so a card the Operations Manager closed before the marker landed would otherwise be
    made a second time (review of this change)."""
    needle = "STUCK WALL: %s (TOOL wall since %s)" % (parent, key)
    records, offset = [], None
    while True:
        params = [("pageSize", "100"), ("filterByFormula", 'FIND("%s", {Description})' % needle.replace('"', ""))]
        params += [("fields[]", f) for f in ("Task Name", "Status", "Approval Outcome", "Notes")]
        if offset:
            params.append(("offset", offset))
        page = airtable_request("GET", "%s?%s" % (TASKS_TABLE, urllib.parse.urlencode(params)), None,
                                "stuck card lookup")
        if not isinstance(page.get("records"), list):
            # CLAUDE.md: a reply with no records key is an error, never "no card yet" (that makes a second card).
            raise RuntimeError("the stuck card lookup came back with no records list")
        records += page["records"]
        offset = page.get("offset")
        if not offset:
            return records


def _write_stuck_marker(dec, now, card, notes_before):
    fresh = clock_get(dec["task"])
    fnotes = str(fresh.get(TF["notes"]) or "")
    if notes_before.strip() and not fnotes.strip():
        # CLAUDE.md: a field about to be appended to that reads blank is a STOP. The next slot finds the
        # card through stuck_cards_for and writes the marker then.
        return False
    line = _note_line(now, "%s: approved work stuck %s on a code fix, so one card went to Kevin: %s."
                      % (dec["marker"], _for_days(dec["hours"]) if dec.get("hours") is not None else "48 hours or more",
                         card))
    clock_patch(dec["task"], {TF["notes"]: (fnotes.rstrip() + "\n\n" + line).strip()[-90000:]})
    return True


def apply_stuck_card(dec, now, d):
    """Make the one card for this wall, or find the one made before. Each step is safe to repeat: a card
    already escalated or answered is only marked; an open one never escalated is escalated, not remade; a
    card the escalate gate refuses is cancelled at once, so no robot ever holds it as work."""
    live = clock_get(dec["task"])
    notes = str(live.get(TF["notes"]) or "")
    b = d.task_blocker(notes)
    if not b or b["kind"] != "TOOL" or stuck_marker(wall_age(b, notes, now, d)[1]) != dec["marker"]:
        return {"why": "the wall changed since the read; the next slot judges it"}
    if dec["marker"] in notes:
        return {"why": "the one card for this wall was made already", "already": True}
    prior = stuck_cards_for(dec["task"], dec["wallKey"])
    made = [c for c in prior if _sel((c.get("fields") or {}).get("Approval Outcome"))
            or ESCALATED_MARK in str((c.get("fields") or {}).get("Notes") or "")]
    if made:
        card = made[0]["id"]
        if not _write_stuck_marker(dec, now, card, notes):
            return {"why": "card %s was made earlier; the marker was not written: Notes read blank" % card, "already": True}
        return {"why": "card %s was made earlier; the task is now marked" % card, "already": True, "card": card}
    name = str(live.get(TF["name"]) or dec["name"])
    ask, brief, plain_task, plain_approve = stuck_card_texts(dec, name, now, d)
    here = Path(__file__).resolve().parent
    spare = [c for c in prior if _sel((c.get("fields") or {}).get("Status")) not in ("Completed", "Cancelled")]
    if spare:
        card = spare[0]["id"]
    else:
        fields = {
            CARD_F["name"]: stuck_card_name(name, dec, d),
            CARD_F["status"]: "Today",
            CARD_F["due"]: london_today(now).isoformat(),
            CARD_F["team"]: [d.TASKMGR_REC_ID],
            CARD_F["desc"]: ("Approved work stuck on a code fix for 48 hours or more. One decision card for Kevin, "
                             "made by the task-manager clock.\nSTUCK WALL: %s (TOOL wall since %s)"
                             % (dec["task"], dec["wallKey"])),
        }
        rc, out, err = clock_run([sys.executable, str(here / "create-agent-task.py"), "create",
                                  "--fields-json", json.dumps(fields), "--parent", dec["task"]])
        got = _last_json(out)
        card = str(got.get("taskId") or "")
        if rc != 0 or got.get("action") not in ("created", "exists") or not card.startswith("rec"):
            raise RuntimeError("create-agent-task.py did not make the card (exit %d): %s"
                               % (rc, (out or err).strip()[-200:]))
    path = os.path.join(_brief_dir(), "%s-stuck-brief.md" % dec["task"])
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(brief + "\n")
    rc, out, err = clock_run([sys.executable, str(here / "agent-dispatch.py"), "escalate", card,
                              "--reason", ask, "--brief-file", path, "--plain-task", plain_task,
                              "--plain-approve", plain_approve, "--no-gmail"])
    got = _last_json(out)
    if rc != 0 or not (got.get("escalated") or got.get("alreadyEscalated")):
        why = (err or out).strip()[-200:]
        cnotes = str(clock_get(card).get(TF["notes"]) or "")
        clock_patch(card, {TF["status"]: "Cancelled", TF["notes"]: (cnotes.rstrip() + "\n\n" + _note_line(
            now, "%s: the decision gate refused this card, so it is cancelled and no robot holds it; the next "
                 "slot tries again. Gate said: %s" % (STUCK_CARD_MARK, why[:160]))).strip()[-90000:]})
        raise RuntimeError("agent-dispatch.py escalate did not put card %s in Kevin's queue (exit %d), so it was "
                           "cancelled: %s" % (card, rc, why))
    # The card is in his queue from here on: a failed marker write must not read as "nothing made" (it
    # would free a place under the cap). The next slot finds the card through stuck_cards_for and marks it.
    try:
        marked = _write_stuck_marker(dec, now, card, notes)
    except (Exception, SystemExit) as exc:  # noqa: BLE001 — said on the move, and the next slot repairs it
        return {"done": "card %s is in Kevin's queue; the marker was not written (%s)" % (card, str(exc)[:120]),
                "card": card}
    if not marked:
        return {"done": "card %s is in Kevin's queue; the marker was not written: Notes read blank" % card,
                "card": card}
    return {"done": "card %s is in Kevin's queue" % card, "card": card}


def stuck_close_decision(rec, by_id, now, d):
    """An unanswered stuck card whose wall has cleared, or whose task has closed, or None. Pure."""
    f = rec.get("fields") or {}
    name = str(f.get("Task Name") or "")
    if not name.startswith(STUCK_CARD_PREFIX):
        return None
    m = STUCK_WALL_RE.search(str(f.get("Description") or ""))
    if not m or _sel(f.get("Approval Outcome")):
        return None                       # not ours, or answered: the Operations Manager carries it out
    if _sel(f.get("Status")) in ("Completed", "Cancelled"):
        return None
    parent, key = m.group(1), m.group(2).strip()
    pf = by_id.get(parent)
    closed = pf is None or _sel(pf.get("Status")) in ("Completed", "Cancelled")
    if not closed:
        pnotes = str(pf.get("Notes") or "")
        b = d.task_blocker(pnotes)
        if b and b["kind"] == "TOOL" and wall_age(b, pnotes, now, d)[1] == key:
            return None                   # still stuck on the same wall
    reason = "its task is closed" if closed else "the wall it was about has cleared or changed"
    return {"task": rec["id"], "name": name[:90], "kind": "UNSTUCK", "subject": parent, "clock": None,
            "past": True, "action": "close_stuck", "why": "", "parent": parent, "wallKey": key, "reason": reason}


def apply_close_stuck(dec, now, d):
    """Close an unanswered stuck card, from fresh reads of the card AND its stuck task."""
    live = clock_get(dec["task"])
    m = STUCK_WALL_RE.search(str(live.get(CARD_F["desc"]) or ""))
    if (not str(live.get(TF["name"]) or "").startswith(STUCK_CARD_PREFIX) or _sel(live.get(CARD_F["outcome"]))
            or _sel(live.get(TF["status"])) in ("Completed", "Cancelled") or not m or m.group(1) != dec["parent"]):
        return {"why": "answered, closed or changed since the read; left as it is"}
    parent = clock_get(dec["parent"])
    pnotes = str(parent.get(TF["notes"]) or "")
    b = d.task_blocker(pnotes)
    if (_sel(parent.get(TF["status"])) not in ("Completed", "Cancelled") and b and b["kind"] == "TOOL"
            and wall_age(b, pnotes, now, d)[1] == m.group(2).strip()):
        return {"why": "the wall still stands on the fresh read; left as it is"}
    notes = str(live.get(TF["notes"]) or "")
    line = _note_line(now, "%s: %s, so the robot is no longer stuck and this card is closed with no answer "
                           "needed." % (STUCK_CLOSED_MARK, dec["reason"]))
    clock_patch(dec["task"], {TF["status"]: "Completed",
                              TF["notes"]: (notes.rstrip() + "\n\n" + line).strip()[-90000:]})
    return {"done": "closed: %s" % dec["reason"]}


def scheduled_ahead(f, now):
    """Stored at Upcoming with a Due Date after today (London): not due yet. One rule for the clock
    (parked_on_purpose) and the board (classify's `scheduled`), so the two never disagree again."""
    return (_sel(f.get("Status")) == "Upcoming"
            and str(f.get("Due Date") or "")[:10] > london_today(now).isoformat())


def parked_on_purpose(f, now):
    """Some Day, or Upcoming with a date still ahead: a standing hold (standing_holds.py parks to the
    review date), Kevin's own `decided --until`, or a date someone moved forward by hand. The clock
    never ticks, moves or chases such a task: a tick's due date would unpark it."""
    return bool(f.get("Some Day")) or scheduled_ahead(f, now)


def roy_note_stamp(notes):
    """The newest day Roy himself wrote on the task (his page or his assistant), or None."""
    best = None
    for m in ROY_PAGE_NOTE_RE.finditer(str(notes or "")):
        try:
            dt = datetime.strptime(m.group(1), "%Y-%m-%d").replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        best = dt if best is None or dt > best else best
    for m in ROY_ASSISTANT_NOTE_RE.finditer(str(notes or "")):
        try:
            dt = datetime.strptime(m.group(1), "%d %b %Y").replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        best = dt if best is None or dt > best else best
    return best


def roy_last_movement(f, task_id, activity_ids, now):
    """When a Roy-held task last moved: the board's own stamps (a web-app edit, an approval, the
    card, Created Time as the floor), the handover to him, or a note in his own words. Our chases
    and the clock's nudges are not movement. None only when the task carries no stamp at all."""
    moved, _ = last_movement(dict(f, _id=task_id), activity_ids, now)
    notes = f.get("Notes")
    cands = [c for c in (moved, newest_note_stamp(notes, "Handed over to Roy Lavin"), roy_note_stamp(notes),
                         fold_stamp(f.get("Description"))) if c]
    return max(cands) if cands else None


# What the create gate writes when new mail on the matter is folded into the task
# (create-agent-task.py build_update). Since 6 Oct 2026 Roy answers by email and triage folds his
# reply in this way, so a fold is movement: a reminder must never follow his reply.
FOLD_RE = re.compile(r"^UPDATE (\d{4}-\d{2}-\d{2}): new item folded in", re.M)


def fold_stamp(description):
    days = [m.group(1) for m in FOLD_RE.finditer(str(description or ""))]
    try:
        return datetime.strptime(max(days), "%Y-%m-%d").replace(tzinfo=timezone.utc) if days else None
    except ValueError:
        return None


def roy_decision(rec, activity_ids, now):
    f = rec["fields"]
    out = {"task": rec["id"], "name": str(f.get("Task Name") or "")[:90], "kind": "ROY", "subject": "Roy Lavin",
           "clock": ROY_CLOCK_DAYS, "past": False, "action": None, "why": ""}
    moved = roy_last_movement(f, rec["id"], activity_ids, now)
    days = (now - moved).total_seconds() / 86400 if moved else None
    out["days"] = round(days, 1) if days is not None else None
    if days is not None and days < ROY_CLOCK_DAYS:
        return out
    out["past"], out["action"] = True, "roy"
    if moved is None:
        out["undated"] = True
    return out


def roy_eligible(rec, walled, now):
    """A task Roy holds that the Roy clock may judge: open, not parked or dated forward, not Kevin's
    card, and not standing on a wall (the wall's own clock owns it)."""
    f = rec["fields"]
    return (ROY_REC in (f.get("Team Member") or []) and rec["id"] not in walled and not parked_on_purpose(f, now)
            and _sel(f.get("Status")) in OPEN_STATUSES and _sel(f.get("Status")) != "Approval")


# ── the clock's I/O, replaced by fakes in tests/task-manager-clock.test.js ──

def clock_get(task_id):
    rec = airtable_request("GET", "%s/%s?returnFieldsByFieldId=true" % (TASKS_TABLE, task_id), None,
                           "clock read of one task")
    return rec.get("fields") or {}


def clock_patch(task_id, fields):
    airtable_request("PATCH", "%s/%s" % (TASKS_TABLE, task_id), {"fields": fields, "typecast": False},
                     "clock write")


def clock_run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
    return r.returncode, r.stdout or "", r.stderr or ""


def _last_json(text):
    for line in reversed(str(text or "").strip().splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                return json.loads(line)
            except ValueError:
                return {}
    return {}


def _note_line(now, text):
    return "[%s — %s] %s" % (now.astimezone(LONDON).strftime("%d %b %Y"), CLOCK_BY, text)


def _same_wall_live(dec, live, now, d):
    """The task's wall as it stands NOW, or None when it is gone or is no longer the wall the
    decision was made on (a write would then be about a wall nobody judged)."""
    notes = str(live.get(TF["notes"]) or "")
    b = d.task_blocker(notes)
    if not b or b["kind"] != dec["kind"] or clock_marker(b["kind"], wall_age(b, notes, now, d)[1]) != dec["marker"]:
        return None
    return notes


def apply_tick(dec, now, d):
    live = clock_get(dec["task"])
    notes = _same_wall_live(dec, live, now, d)
    if notes is None:
        return {"why": "the wall changed since the read; the next slot judges it"}
    if live.get(TF["hardDeadline"]):
        return {"why": "already carries Hard Deadline", "already": True}
    if dec["marker"] in notes:
        return {"why": "Hard Deadline was ticked once for this wall and taken off since: left as it was set"}
    today = london_today(now)
    horizon = (today + timedelta(days=BRIEF_HORIZON_DAYS)).isoformat()
    due = str(live.get(TF["dueDate"]) or "")[:10]
    # The brief lists a Hard Deadline only when it is due inside its week (or overdue). The task's
    # date was a soft one (nothing had ticked it), so it is set to the far edge of that week: on the
    # brief, sorted behind every real deadline due sooner (review, 7 Oct 2026: a tick due today
    # pushed a court date six days out below the brief's five), and clear of the
    # hard-deadline-passed invariant for a week. A soft date already inside the week is kept.
    new_due = due if (due and today.isoformat() < due <= horizon) else horizon
    line = _note_line(now, "%s: past its %d-day clock, so Hard Deadline is ticked (due %s) and it is on Kevin's "
                           "09:00 brief. It comes off when this wall clears." % (dec["marker"], dec["clock"], new_due))
    fields = {TF["hardDeadline"]: True, TF["notes"]: (notes.rstrip() + "\n\n" + line).strip()[-90000:]}
    if new_due != due:
        fields[TF["dueDate"]] = new_due
    clock_patch(dec["task"], fields)
    return {"done": "Hard Deadline ticked, due %s" % new_due}


# The tick line apply_tick writes, read back to take the tick off once its wall has cleared.
TICK_LINE_RE = re.compile(r"(CLOCK \((?:KEVIN|SIGN-IN) wall since [^)]+\)): past its \d+-day clock, so Hard "
                          r"Deadline is ticked \(due (\d{4}-\d{2}-\d{2})\)")
UNTICK_MARK = "CLOCK UNTICK"


def untick_decision(rec, now, d):
    """The clock's own Hard Deadline tick on a task whose wall has since cleared, or None. Only a
    tick the clock wrote, still standing, with the due date it set unchanged (a date someone moved,
    or a tick someone put back by hand, is theirs). Otherwise the tick would stand for ever: nothing
    in agent-dispatch.py takes it off when the wall clears."""
    f = rec.get("fields") or {}
    notes = str(f.get("Notes") or "")
    if not f.get("Hard Deadline"):
        return None
    ticks = list(TICK_LINE_RE.finditer(notes))
    if not ticks or notes.rfind(UNTICK_MARK) > ticks[-1].start():
        return None
    marker, set_due = ticks[-1].group(1), ticks[-1].group(2)
    if str(f.get("Due Date") or "")[:10] != set_due:
        return None
    b = d.task_blocker(notes)
    if b and clock_marker(b["kind"], wall_age(b, notes, now, d)[1]) == marker:
        return None                                             # the same wall still stands
    return {"task": rec["id"], "name": str(f.get("Task Name") or "")[:90], "kind": "UNTICK",
            "subject": marker, "clock": None, "past": True, "action": "untick", "why": "",
            "marker": marker, "setDue": set_due}


def apply_untick(dec, now, d):
    live = clock_get(dec["task"])
    fresh = untick_decision({"id": dec["task"], "fields": {
        "Notes": live.get(TF["notes"]), "Hard Deadline": live.get(TF["hardDeadline"]),
        "Due Date": live.get(TF["dueDate"]), "Task Name": live.get(TF["name"])}}, now, d)
    if not fresh or fresh["marker"] != dec["marker"]:
        return {"why": "changed since the read; the next slot judges it"}
    notes = str(live.get(TF["notes"]) or "")
    line = _note_line(now, "%s (%s): the wall cleared, so the clock's Hard Deadline tick is taken off."
                      % (UNTICK_MARK, dec["marker"]))
    clock_patch(dec["task"], {TF["hardDeadline"]: False,
                              TF["notes"]: (notes.rstrip() + "\n\n" + line).strip()[-90000:]})
    return {"done": "the wall cleared, so the clock's Hard Deadline tick is off"}


def apply_escalate(dec, now, d):
    fid = dec["finding"]
    why = "%s blocked %s days on TOOL %s; the robot cannot go on until it is fixed" % (
        dec["task"], dec.get("days") if dec.get("days") is not None else "an unknown number of", dec["subject"])
    rc, out, err = clock_run([sys.executable, str(Path(__file__).resolve().parent / "findings.py"), "escalate",
                              fid, "--severity", "critical", "--why", why, "--by", "task-manager"])
    if rc == 2:
        return {"why": "findings.py refused: %s" % (err or out).strip()[-200:]}
    if rc != 0:
        raise RuntimeError("findings.py escalate exited %d: %s" % (rc, (err or out).strip()[-200:]))
    changed = bool(_last_json(out).get("changed"))
    noted = False
    if dec.get("annotate"):
        live = clock_get(dec["task"])
        notes = _same_wall_live(dec, live, now, d)
        if notes is not None and dec["marker"] not in notes:
            line = _note_line(now, "%s: past its %d-day clock, so finding %s is raised to critical and the fixer "
                                   "takes it first.%s" % (dec["marker"], dec["clock"], fid,
                                                          (" The wall cites %s, a repeat merged into it."
                                                           % dec["cited"]) if dec.get("cited") else ""))
            clock_patch(dec["task"], {TF["notes"]: (notes.rstrip() + "\n\n" + line).strip()[-90000:]})
            noted = True
    if not changed and not noted:
        return {"why": "already done: finding %s is critical and the task carries the note" % fid, "already": True}
    return {"done": ("finding %s raised to critical" % fid if changed else "finding %s was already critical" % fid)
                    + ("; noted on the task" if noted else "")}


def _spend(budget):
    if budget is not None:
        budget["royNotify"] = budget.get("royNotify", 0) - 1


def apply_roy(dec, now, d, rr, budget=None):
    live = clock_get(dec["task"])
    if ROY_REC not in (live.get(TF["teamMember"]) or []):
        return {"why": "no longer held by Roy"}
    verdict, why = rr.classify({"id": dec["task"], "fields": live}, rr.chain_names())
    notes = str(live.get(TF["notes"]) or "")
    # Only plain admin moves unattended. A repair-lane name with no repair word is one
    # reroute-roy-admin.py lists for a person to check first (review, 7 Oct 2026): it stays Roy's
    # and gets the reminder, never a guess at an agent that cannot book a repair.
    if verdict == "move" and why == "admin":
        if dec.get("listedNotes") and not notes.strip():
            # CLAUDE.md: a field about to be appended to that reads blank is a STOP.
            return {"why": "Notes read blank on the fresh read but not on the board read; not written"}
        stamp = now.astimezone(LONDON).strftime("%d %b %Y")
        clock_patch(dec["task"], rr.new_fields(live, stamp))
        back = clock_get(dec["task"])
        team = back.get(TF["teamMember"]) or []
        agent = rr.target_agent(live.get(TF["name"]))
        if ROY_REC in team or agent not in team:
            raise RuntimeError("moved %s but the read back shows team %s" % (dec["task"], team))
        return {"done": "moved to %s (%s)" % (rr.AGENT_NAMES.get(agent, agent), why)}
    if why.startswith("in Approval"):
        return {"why": why}
    last = newest_note_stamp(notes, CLOCK_ROY_MARK)
    if last and (now - last) < timedelta(days=ROY_CLOCK_DAYS):
        return {"why": "Roy was reminded on %s; the next reminder is due 7 days after" % last.strftime("%d %b"),
                "already": True}
    if budget is not None and budget.get("royNotify", 0) <= 0:
        return {"why": "over this slot's cap of %d reminders to Roy; the next slot sends it" % ROY_NOTIFY_CAP}
    days = dec.get("days")
    reason = ("REMINDER: this has been with you %s with no update. Reply with what is happening, or "
              "\"done\" when it is finished." % ("%d days" % int(days) if days is not None else "a while"))
    rc, out, err = clock_run([sys.executable, str(Path(__file__).resolve().parent / "send-email.py"), "notify",
                              dec["task"], "--to", d.ROY_EMAIL, "--reason", reason,
                              "--again-after-days", str(ROY_CLOCK_DAYS)])
    res = _last_json(out)
    if rc != 0:
        msg = (err or out).strip()[-200:]
        if "REFUSED" in msg:
            return {"why": "not emailed: %s" % msg}
        _spend(budget)                                  # it may have gone: it counts against the cap
        raise RuntimeError("send-email.py notify exited %d: %s" % (rc, msg))
    if res.get("skipped"):
        # A refusal or a ledger skip sent nothing, so it uses no place in the cap (review, 7 Oct 2026).
        return {"why": "not emailed: %s" % res.get("why")}
    _spend(budget)
    if not res.get("notified"):
        raise RuntimeError("send-email.py notify said neither notified nor skipped: %s" % out.strip()[-200:])
    fresh = clock_get(dec["task"])
    fnotes = str(fresh.get(TF["notes"]) or "")
    if notes.strip() and not fnotes.strip():
        return {"done": "emailed Roy a reminder (%s); the note was not written: Notes read blank" % why}
    line = _note_line(now, "%s emailed Roy a reminder: %s with no movement (%s)." % (
        CLOCK_ROY_MARK, "%s days" % dec.get("days") if dec.get("days") is not None else "no stamp", why))
    clock_patch(dec["task"], {TF["notes"]: (fnotes.rstrip() + "\n\n" + line).strip()[-90000:]})
    return {"done": "emailed Roy a reminder (%s)" % why}


def run_clock(walls, recs, now, activity_ids, d, apply=True, rr_loader=None, resolve=None):
    """Decide every wall and every Roy hand-off, then make the moves. Returns the clock result."""
    by_id = {r["id"]: r.get("fields") or {} for r in recs}
    findings_error = str(walls.get("findingsError") or "")
    resolve = resolve or finding_resolver()
    decisions = []
    # Approved work stuck 48 hours on a code fix comes first: the one card for Kevin is made this slot,
    # and the same wall's finding escalation (one move per task per slot) follows next slot.
    stuck = []
    for row in walls.get("open") or []:
        f = by_id.get(row.get("task"))
        s = stuck_decision(row, f, now, d, findings_error) if f is not None else None
        if s:
            stuck.append(s)
    # Oldest first (an undated one counts as oldest), so the per-slot cap takes the longest waits.
    stuck.sort(key=lambda x: -(x["days"] if x.get("days") is not None else float("inf")))
    decisions += stuck
    for row in walls.get("open") or []:
        f = by_id.get(row.get("task"))
        if f is None:
            decisions.append({"task": row.get("task"), "name": str(row.get("name") or "")[:90],
                              "kind": row.get("kind"), "subject": str(row.get("subject") or "")[:80],
                              "clock": CLOCK_DAYS.get(row.get("kind")), "past": False, "action": None,
                              "why": "not in the clock's task read (closed since the blocker read)"})
            continue
        decisions.append(wall_decision(row, f, now, d, findings_error, resolve))
    walled = {r["id"] for r in recs if open_wall((r.get("fields") or {}).get("Notes"))}
    walled |= {row.get("task") for row in walls.get("open") or []}
    roy_held = [r for r in recs if roy_eligible(r, walled, now)]
    roy_decs = []
    for r in roy_held:
        dec = roy_decision(r, activity_ids, now)
        dec["listedNotes"] = bool(str(r["fields"].get("Notes") or "").strip())
        roy_decs.append(dec)
    # Oldest first (an undated task counts as oldest), so the reminder cap takes the longest waits.
    roy_decs.sort(key=lambda x: -(x["days"] if x.get("days") is not None else float("inf")))
    decisions += roy_decs
    # The clock's own ticks whose walls have cleared come off (one move per task: a task already
    # moved above this slot is skipped below).
    decisions += [u for u in (untick_decision(r, now, d) for r in recs) if u]
    # Stuck cards whose wall has cleared, or whose task has closed, close themselves if unanswered.
    decisions += [c for c in (stuck_close_decision(r, by_id, now, d) for r in recs) if c]
    rr = None
    moved = set()
    budget = {"royNotify": ROY_NOTIFY_CAP, "stuckCards": STUCK_CARD_CAP, "stuckTries": STUCK_CARD_TRIES}
    for dec in decisions:
        if not dec.get("action"):
            continue
        if dec["task"] in moved:
            dec["why"], dec["action"] = "one move per task per slot: already moved this slot", None
            continue
        if dec["action"] == "stuck_card":
            if budget["stuckCards"] <= 0 or budget["stuckTries"] <= 0:
                dec["why"], dec["action"] = ("over this slot's cap of %d stuck cards (or %d attempts); the next "
                                             "slot makes it" % (STUCK_CARD_CAP, STUCK_CARD_TRIES)), None
                continue
            budget["stuckTries"] -= 1
            if not apply:
                budget["stuckCards"] -= 1      # a dry run shows the cap as a real slot would meet it
        if not apply:
            dec["done"] = "dry run: would %s" % dec["action"]
            continue
        try:
            if dec["action"] == "tick":
                res = apply_tick(dec, now, d)
            elif dec["action"] == "untick":
                res = apply_untick(dec, now, d)
            elif dec["action"] == "escalate":
                res = apply_escalate(dec, now, d)
            elif dec["action"] == "stuck_card":
                res = apply_stuck_card(dec, now, d)
            elif dec["action"] == "close_stuck":
                res = apply_close_stuck(dec, now, d)
            else:
                if rr is None:
                    rr = (rr_loader or (lambda: _load_script("reroute-roy-admin.py", "od_reroute")))()
                res = apply_roy(dec, now, d, rr, budget)
        except (Exception, SystemExit) as exc:  # noqa: BLE001 — every failure is in clock.json and fails verify
            dec["failed"] = ("%s: %s" % (type(exc).__name__, exc))[:300]
            continue                           # no card reached Kevin: the attempt is spent, the card place is not
        dec.update(res)
        if dec["action"] == "stuck_card" and res.get("done"):
            budget["stuckCards"] -= 1          # a card reached Kevin this slot
        if res.get("done"):
            moved.add(dec["task"])
    return {"at": now.isoformat(), "walls": len(walls.get("open") or []), "tasksRead": len(recs),
            "royHeld": len(roy_held), "decisions": decisions, "summary": clock_summary(decisions)}


def clock_summary(decisions):
    out = {}
    for dec in decisions:
        k = out.setdefault(dec["kind"], {"walls": 0, "pastClock": 0, "done": 0, "already": 0,
                                         "notDone": 0, "failed": 0})
        k["walls"] += 1
        if not dec.get("past"):
            continue
        k["pastClock"] += 1
        if dec.get("failed"):
            k["failed"] += 1
        elif dec.get("done"):
            k["done"] += 1
        elif dec.get("already"):
            k["already"] += 1
        else:
            k["notDone"] += 1
    return out


CLOCK_LABELS = (("KEVIN", "KEVIN walls (3-day clock)"), ("TOOL", "TOOL walls (3-day clock)"),
                ("SIGN-IN", "SIGN-IN walls (1-day clock)"), ("SITE", "SITE walls (no clock)"),
                ("ROY", "Roy hand-offs (7 days with no movement)"),
                ("UNTICK", "Clock ticks taken off (their wall cleared)"),
                ("STUCK", "Approved work stuck on a code fix (48 hours: one card for Kevin)"),
                ("UNSTUCK", "Stuck cards closed (their wall cleared or their task closed)"))


def clock_markdown(result):
    """The report's Clock section: per kind, how many were past the clock, what was done, what
    could not be done and why. Private: written to scratch, pasted into report-<date>-<HH>.md."""
    lines = ["## Clock", "",
             "%s open walls (agent-dispatch.py blockers) over %s open tasks read; %d tasks held by Roy "
             "judged. A wall past its clock gets its conversion in code before this pass; `leave` is "
             "never a move on a blocked task." % (result.get("walls"), result.get("tasksRead"),
                                                 result.get("royHeld") or 0), ""]
    decs = result.get("decisions") or []
    for kind, label in CLOCK_LABELS:
        s = (result.get("summary") or {}).get(kind)
        if not s:
            lines.append("- %s: none." % label)
            continue
        lines.append("- %s: %d judged, %d past the clock: %d done, %d already done, %d not done, %d failed."
                     % (label, s["walls"], s["pastClock"], s["done"], s["already"], s["notDone"], s["failed"]))
        for dec in decs:
            if dec["kind"] != kind or not dec.get("past"):
                continue
            what = (("FAILED: " + dec["failed"]) if dec.get("failed") else
                    dec.get("done") or ("not done: " + (dec.get("why") or "no reason recorded")))
            lines.append("  - %s (%s, %s days%s): %s" % (
                dec["name"][:70], dec["task"], dec.get("days") if dec.get("days") is not None else "?",
                ", undated" if dec.get("undated") else "", what))
    return "\n".join(lines) + "\n"


def blockers_read():
    """agent-dispatch.py blockers (read-only, no --sweep): every open wall, paginated by its own reader."""
    rc, out, err = clock_run([sys.executable, str(Path(__file__).resolve().parent / "agent-dispatch.py"),
                              "blockers"])
    if rc != 0:
        fail("agent-dispatch.py blockers exited %d: %s" % (rc, (err or out).strip()[-300:]))
    try:
        walls = json.loads(out)
    except ValueError as e:
        fail("agent-dispatch.py blockers printed no JSON (%s)" % e)
    if not walls.get("openTasksRead"):
        fail("the blocker read reached no open task at all: a blind read, not a quiet board")
    return walls


def cmd_clock(dry_run=False):
    now = datetime.now(timezone.utc)
    d = _load_dispatch()
    walls = blockers_read()
    recs = query_all(TASKS_TABLE, "NOT({Status}='Completed')", CLOCK_FIELDS, "clock read")
    if not recs:
        fail("the clock's task read returned ZERO open tasks: a broken read, not an empty board")
    _, activity_ids = read_activity(now)
    result = run_clock(walls, recs, now, activity_ids, d, apply=not dry_run)
    result["dryRun"] = bool(dry_run)
    scratch = os.environ.get("TASK_MANAGER_SCRATCH")
    if scratch:
        Path(scratch).mkdir(parents=True, exist_ok=True)
        for name, text in (("clock.json", json.dumps(result, indent=1)), ("clock.md", clock_markdown(result))):
            tmp = Path(scratch) / (name + ".tmp")
            tmp.write_text(text)
            os.replace(tmp, Path(scratch) / name)
    failed = sum(s["failed"] for s in result["summary"].values())
    # Counts only: this line lands in the run log.
    print(json.dumps({"clock": result["summary"], "failed": failed, "dryRun": bool(dry_run)}))
    if failed:
        sys.exit(1)


def clock_problems(actions, scratch=None, run_start=None):
    """verify's half of the clock: this slot's clock.json exists and is fresh, none of its moves
    failed, and no blocked task was recorded `leave` (Kevin, 7 Oct 2026: a wall past its clock is
    stuck, and leave is not a move on it)."""
    scratch = scratch or os.environ.get("TASK_MANAGER_SCRATCH")
    run_start = run_start if run_start is not None else os.environ.get("TASK_MANAGER_RUN_START")
    if not scratch:
        return []
    out = []
    blocked, answered = set(), set()
    try:
        board = json.loads((Path(scratch) / "board.json").read_text())
        blocked = {v.get("id") for k in ("stuck", "ownerless") for v in board.get(k) or []
                   if isinstance(v, dict) and v.get("blocker")}
        # Kevin's own "wait" on a decision card is recorded as leave (decided --until), and an
        # episode card's finding is recorded as leave: both are his or the engine's, never a skip.
        answered = {v.get("id") if isinstance(v, dict) else v
                    for k in ("decided", "ownLane") for v in board.get(k) or []}
    except (OSError, ValueError):
        pass   # freshness_problems reports a missing or unreadable board
    p = Path(scratch) / "clock.json"
    if run_start:
        try:
            clock = json.loads(p.read_text())
            if p.stat().st_mtime < float(run_start):
                out.append("clock.json is from a PREVIOUS slot: the clock pre-pass did not run this slot")
            for dec in clock.get("decisions") or []:
                if dec.get("failed"):
                    out.append("clock move on %s (%s) failed: %s" % (dec.get("task"), dec.get("kind"), dec["failed"]))
            blocked |= {dec.get("task") for dec in clock.get("decisions") or [] if dec.get("kind") != "ROY"}
        except (OSError, ValueError) as e:
            out.append("clock.json missing or unreadable (%s): the clock pre-pass did not run this slot"
                       % type(e).__name__)
    for a in actions:
        if a.get("move") == "leave" and a.get("task") in blocked - answered:
            out.append("leave recorded on blocked task %s: leave is not a move on a blocked task, the clock "
                       "owns it" % a.get("task"))
    return out


def walled_stuck(scratch=None):
    """How many of this slot's stuck views stand on a wall (board.json), 0 when it cannot be read."""
    scratch = scratch or os.environ.get("TASK_MANAGER_SCRATCH")
    try:
        board = json.loads((Path(scratch) / "board.json").read_text()) if scratch else {}
    except (OSError, ValueError):
        return 0
    return sum(1 for v in board.get("stuck") or [] if isinstance(v, dict) and v.get("blocker"))


def cmd_verify(report_path):
    """Loud control over one slot run. A run that read nothing, claimed writes
    that did not land, or skipped its score is a FAILED run, whatever it says."""
    problems = []
    try:
        report = json.loads(Path(report_path).read_text())
    except (OSError, ValueError) as e:
        fail("report unreadable (%s) — the run was blind" % e)

    board = report.get("board") or {}
    if not isinstance(board.get("openTasksRead"), int) or board["openTasksRead"] <= 0:
        problems.append("report carries no positive openTasksRead — board never read")
    stuck = board.get("stuck")
    actions = report.get("actions") or []
    # A stuck task on a wall is the clock's, not the foreman's: a board whose stuck tasks all stand
    # on walls owes no action (review, 7 Oct 2026).
    if isinstance(stuck, int) and stuck - walled_stuck() > 0 and not actions:
        problems.append("%d stuck tasks but zero actions recorded" % stuck)
    for a in actions:
        if not a.get("ok"):
            problems.append("failed action on %s: %s" % (a.get("task"), a.get("error")))

    # Spot-verify claimed writes against the live table: one batched read,
    # then a REAL assertion per move kind. An entry only counts as checked
    # when something was actually asserted — a no-op check that eats the
    # budget is how a false green gets made.
    GATE_MOVES = ("close", "finish")          # submitted through the gate
    LINK_MOVES = ("route", "chase", "roy", "escalate")  # re-linked a person/agent
    checkable = []
    for a in actions:
        if not a.get("ok") or not a.get("task"):
            continue
        move = a.get("move")
        if move in GATE_MOVES:
            checkable.append(a)
        elif move in LINK_MOVES and (move in ("roy", "escalate") or a.get("to")):
            checkable.append(a)
        if len(checkable) >= 12:
            break
    live = {}
    if checkable:
        formula = "OR(%s)" % ",".join(
            "RECORD_ID()='%s'" % a["task"] for a in checkable)
        for rec in query_all(TASKS_TABLE, formula,
                             ["Team Member", "Status", "Sent For Approval By",
                              "Agent Output", "Notes"],
                             "verify read"):
            live[rec["id"]] = rec.get("fields", {})
    checked = 0
    for a in checkable:
        f = live.get(a["task"])
        if f is None:
            problems.append("claimed %s on %s but the task cannot be read back"
                            % (a.get("move"), a["task"]))
            continue
        move, team = a.get("move"), f.get("Team Member") or []
        checked += 1
        if move == "roy" and ROY_REC not in team:
            problems.append("claimed pass-to-Roy on %s but Roy is not on it" % a["task"])
        elif move == "escalate":
            # An escalation is a decision card (15 Sep 2026): Approval, sent
            # by the Task Manager, with a DECIDE: ask. Kevin may already have
            # answered it, which legitimately moves the status on.
            if TASKMGR_TEAM_REC not in (f.get("Sent For Approval By") or []):
                problems.append("claimed escalate on %s but Sent For Approval By is "
                                "not the Task Manager (no card reached Kevin)" % a["task"])
            elif "DECIDE:" not in str(f.get("Agent Output") or ""):
                problems.append("claimed escalate on %s but Agent Output carries no "
                                "DECIDE: ask" % a["task"])
            elif not card_recommended(f.get("Agent Output")):
                # A refused escalate recorded ok: true leaves the old thin
                # card, or none, behind (2 Oct 2026: no brief, no card).
                problems.append("claimed escalate on %s but the card carries no brief "
                                "(no RECOMMENDED: section): the escalate was refused" % a["task"])
        elif move in ("route", "chase") and a.get("to") not in team:
            problems.append("claimed %s of %s to %s but the link is absent"
                            % (move, a["task"], a.get("to")))
        elif move in GATE_MOVES:
            # TWO LEGITIMATE CLOSE PATHS, TWO DIFFERENT CHECKS (finding
            # 20260929-task-manager-board-663). A normal card goes to Kevin, so
            # Sent For Approval By holds the Task Manager. A Level A carry-out
            # is completed WITHOUT Kevin by agent-dispatch.py, which sets
            # Completed, CLEARS Sent For Approval By by design, and stamps the
            # HANDLED WITHOUT YOU marker into Notes. Demanding the card on both
            # made verify reject a correct, evidence-cited close and fail the
            # whole slot.
            if f.get("Status") not in ("Approval", "Completed"):
                problems.append("claimed %s on %s but status is %s (never "
                                "reached the gate)" % (move, a["task"], f.get("Status")))
            elif TASKMGR_TEAM_REC in (f.get("Sent For Approval By") or []):
                pass                                  # the card reached Kevin
            elif (f.get("Status") == "Completed"
                  and not (f.get("Sent For Approval By") or [])
                  and HANDLED_NOTE_MARK in str(f.get("Notes") or "")):
                pass                                  # Level A auto-carry-out
            else:
                problems.append(
                    "claimed %s on %s but neither path is proven: Sent For "
                    "Approval By is not the Task Manager and there is no "
                    "completed %s carry-out in Notes"
                    % (move, a["task"], HANDLED_NOTE_MARK))

    if not report.get("scoreWritten"):
        problems.append("score not written — the register reading silently froze")
    state = read_state()
    if date.today().isoformat() not in state.get("history", {}):
        problems.append("no score history entry for today — score claim is false")

    problems.extend(freshness_problems(board))
    problems.extend(ownerless_problems(actions))
    problems.extend(held_problems(actions))
    problems.extend(alert_problems(actions))
    problems.extend(clock_problems(actions))

    verdict = {
        "verified": not problems,
        "problems": problems,
        "actionsChecked": checked,
        "actions": len(actions),
        "at": datetime.now(timezone.utc).isoformat(),
    }
    write_verdict(verdict)
    if problems:
        for p in problems:
            print("TASK-MANAGER VERIFY FAIL: %s" % p, file=sys.stderr)
        sys.exit(1)
    print(json.dumps({"verified": True, "actionsChecked": checked,
                      "actions": len(actions)}))


def freshness_problems(report_board, scratch=None, run_start=None):
    """The slot's own reads must be THIS slot's. Finding
    20260902-task-manager-17-435: the 17:00 pass reported 259 open tasks from
    a hand-rolled read while scratch/board.json still held the 13:00 slot's
    315, and said "gate.json not in scratch" while it sat there from 13:07.
    A report built on a board nobody re-read is a report about nothing. When
    the runner exports the run start, board.json and gate.json must be newer
    than it, and the report's open count must be the board's."""
    scratch = scratch or os.environ.get("TASK_MANAGER_SCRATCH")
    run_start = run_start if run_start is not None else os.environ.get("TASK_MANAGER_RUN_START")
    if not scratch or not run_start:
        return []
    try:
        start = float(run_start)
    except ValueError:
        return ["TASK_MANAGER_RUN_START is not an epoch: %r" % run_start]
    out = []
    for name in ("board.json", "gate.json"):
        p = Path(scratch) / name
        if not p.exists():
            out.append("%s missing from scratch — this slot never ran the %s read"
                       % (name, name.split(".")[0]))
            continue
        if p.stat().st_mtime < start:
            out.append("%s is from a PREVIOUS slot (older than this run's start) — "
                       "the board was never re-read this slot" % name)
            continue
        if name == "board.json":
            try:
                counts = (json.loads(p.read_text()).get("counts") or {})
            except (OSError, ValueError) as e:
                out.append("board.json unreadable: %s" % e)
                continue
            if counts.get("openTasksRead") != report_board.get("openTasksRead"):
                out.append("report says %s open tasks but board.json read %s — the "
                           "report was not built from this slot's board read"
                           % (report_board.get("openTasksRead"), counts.get("openTasksRead")))
    return out


def write_verdict(verdict):
    """verify-result.json in scratch: the machine-readable verdict the runner
    gates on. Written on pass AND fail, before any exit."""
    scratch = os.environ.get("TASK_MANAGER_SCRATCH")
    if not scratch:
        return
    try:
        Path(scratch).mkdir(parents=True, exist_ok=True)
        (Path(scratch) / "verify-result.json").write_text(json.dumps(verdict, indent=1))
    except OSError as e:
        print("TASK-MANAGER VERIFY FAIL: could not write verdict file: %s" % e,
              file=sys.stderr)


def cmd_selftest():
    import tempfile
    now = datetime(2026, 8, 25, 12, 0, tzinfo=timezone.utc)
    old = "2026-08-01T09:00:00.000Z"
    fresh = "2026-08-24T09:00:00.000Z"
    # movement: activity beats stamps
    dt, src = last_movement({"_id": "recX", "Created Time": old}, {"recX"}, now)
    assert src == "activity"
    # stale created only → stuck, and moved is returned alongside
    b, _, moved = classify({"_id": "recY", "Created Time": old}, set(), now)
    assert b == "stuck" and moved is not None, b
    # fresh approval stamp → moving
    b, _, _ = classify({"_id": "recZ", "Created Time": old, "Approved At": fresh}, set(), now)
    assert b == "moving", b
    # slack ts counts as a stamp
    ts = str((now - timedelta(days=2)).timestamp())
    b, _, _ = classify({"_id": "recS", "Created Time": old, "Approval Slack TS": ts}, set(), now)
    assert b == "moving", b
    # approval waiting beats stuck — but ONLY for loop-raised tasks
    b, _, _ = classify({"_id": "recA", "Created Time": old, "Status": "Approval",
                        "Sent For Approval By": ["recAgent1"]}, set(), now)
    assert b == "waitingOnKevin", b
    # legacy Approval row (no Sent For Approval By) is stuck, not Kevin's queue
    b, _, _ = classify({"_id": "recL", "Created Time": old, "Status": "Approval"}, set(), now)
    assert b == "stuck", b
    # decided approval (outcome set) falls through to movement
    b, _, _ = classify({"_id": "recB", "Created Time": old, "Status": "Approval",
                        "Approval Outcome": "Approved as-is",
                        "Sent For Approval By": ["recAgent1"]}, set(), now)
    assert b == "stuck", b
    # some day parks
    b, _, _ = classify({"_id": "recP", "Created Time": old, "Some Day": True}, set(), now)
    assert b == "parked", b
    # an approved Content Engine episode card open for two weeks is the engine's, never stuck (29 Sep 2026: nine live
    # episodes read as "approved but unpublished"); the same card still waiting on Kevin stays his
    ep = {"_id": "reczGy1PY7qryXw9b", "Created Time": old, "Status": "Today", "Task Type": "Drafting",
          "Task Name": "CONTENT: Publish Episode 2060 of Diary of a Runpreneur - LOVE YOUR PROBLEMS / GROW FASTER",
          "Approval Outcome": "Approved as-is", "Team Member": ["recRcy1Edas6rGaaF"], "Sent For Approval By": ["recRcy1Edas6rGaaF"]}
    assert classify(ep, set(), now)[0] == "ownLane", classify(ep, set(), now)
    assert classify(dict(ep, Status="Approval", **{"Approval Outcome": None}), set(), now)[0] == "waitingOnKevin"
    assert classify(dict(ep, **{"Team Member": ["recAgent1"]}), set(), now)[0] == "ownLane", "a re-routed episode card still closes itself"
    assert classify(dict(ep, **{"Team Member": [ROY_REC]}), set(), now)[0] == "ownLane", "whoever holds it"
    esc_ep = dict(ep, Notes="[22 Aug 2026 — agent-dispatch] Escalated to Kevin as a decision card (holder recRcy1Edas6rGaaF): DECIDE: x")
    esc_ep["Created Time"] = (now - timedelta(days=30)).isoformat()
    assert classify(esc_ep, set(), now)[0] == "ownLane", "an escalated or answered episode card is still the engine's"
    old_card = {"Task Name": "RENT FORM: direct rent payment form: Unit 9", "Status": "Today", "Approval Outcome": "Approved as-is",
                "Notes": "RENT FORM KEY: recX:form:1", "Created Time": old}
    assert classify(old_card, set(), now)[0] == "ownLane", "an approved form card waits for Kevin's turn, never stuck"
    assert classify(dict(old_card, **{"Task Name": "Renamed"}), set(), now)[0] == "ownLane", "either mark"
    assert classify(dict(old_card, **{"Status": "Approval", "Approval Outcome": None, "Sent For Approval By": ["rec7aHLK1Q8fMLRXH"]}),
                    set(), now)[0] == "waitingOnKevin", "a live card in his queue is his"
    legacy = dict(ep, Status="Approval", **{"Approval Outcome": None, "Sent For Approval By": None})
    assert classify(legacy, set(), now)[0] == "stuck", "an episode card outside Kevin's queue gets no verdict and never closes: stuck"
    perf = dict(ep, **{"Task Name": "CONTENT: Performance read for 9 August to 7 September"})
    assert classify(perf, set(), now)[0] == "stuck", "the engine's other cards do not close themselves: still board work"
    assert lane_view(dict(ep, _id="recE"), now)["episodeCard"] is True
    assert lane_view(dict(perf, _id="recP"), now)["episodeCard"] is False
    # Roy holds it → withRoy, never stuck, however old the stamps (the
    # 34-handovers bug); chaseDue only once a week from the last touch
    roy_old = {"_id": "recR1", "Created Time": old, "Team Member": [ROY_REC],
               "Notes": "[10 Aug 2026 — agent-dispatch] Handed over to Roy Lavin (roy): leak"}
    b, _, _ = classify(roy_old, set(), now)
    assert b == "withRoy", b
    bucket, _, view = task_view({"id": "recR1", "fields": roy_old}, set(), set(), now)
    assert bucket == "withRoy" and view["chaseDue"] is True, view
    roy_fresh = dict(roy_old, _id="recR2",
                     Notes=roy_old["Notes"] + "\n\n[23 Aug 2026 — agent] chase to roy: any news on the leak?")
    bucket, _, view = task_view({"id": "recR2", "fields": roy_fresh}, set(), set(), now)
    assert bucket == "withRoy" and view["chaseDue"] is False, view
    assert view["royLastTouch"].startswith("2026-08-23"), view
    # escalated inside the window → its own bucket, not stuck (the seven-times bug)
    esc = {"_id": "recE1", "Created Time": old, "Status": "Today",
           "Notes": "[20 Aug 2026 — agent-dispatch] Escalated to Kevin as a decision card: DECIDE: sell or keep?"}
    b, src, _ = classify(esc, set(), now)
    assert b == "escalated" and src == "escalateNote", (b, src)
    # …but a live card at Approval is Kevin's queue, and an old escalation is stuck again
    esc_card = dict(esc, _id="recE2", Status="Approval", **{"Sent For Approval By": ["rec1hYELb4zS8pjjO"]})
    assert classify(esc_card, set(), now)[0] == "waitingOnKevin"
    esc_old = dict(esc, _id="recE3", Notes=esc["Notes"].replace("20 Aug", "01 Aug"))
    assert classify(esc_old, set(), now)[0] == "stuck"
    # Kevin answered the card → decided, carrying his words for the foreman
    esc_done = dict(esc, _id="recE4", **{"Approval Outcome": "Approved as-is",
                                        "Approval Feedback": "Sell it.",
                                        "Agent Output": "DECIDE: sell or keep?",
                                        "Notes": esc["Notes"].replace("decision card:", "decision card (holder recAgentX):")})
    bucket, _, view = task_view({"id": "recE4", "fields": esc_done}, set(), set(), now)
    assert bucket == "decided" and view["approvalFeedback"] == "Sell it.", (bucket, view)
    assert view["ask"] == "DECIDE: sell or keep?" and view["priorHolder"] == ["recAgentX"], view
    assert view["recommended"] == "", view   # a card from before the brief names no move
    briefed = dict(esc_done, **{"Approval Feedback": "", "Agent Output": (
        "DECIDE: sell or keep?\n\nWHAT THIS IS:\nA house.\n\nOPTIONS:\nA. Sell\nB. Keep\n\n"
        "RECOMMENDED: B, keep it:\nthe rent covers the mortgage.\n\nLINKS AND FILES:\n- x\n\n"
        "Earlier output:\nRECOMMENDED: an old draft's line")})
    _, _, view = task_view({"id": "recE4", "fields": briefed}, set(), set(), now)
    assert view["recommended"] == "B, keep it: the rent covers the mortgage.", view
    assert card_recommended("RECOMMENDED: B, keep it.\nSINCE YOU LAST ANSWERED: the buyer withdrew.") == "B, keep it."
    # a thin card names no move, even when an earlier draft under it used the word
    assert card_recommended("DECIDE: x\n\nEarlier output:\nRECOMMENDED: an old draft's line") == ""
    # his answer does not expire: answered eight days after the card went up, it is still decided
    late = dict(esc_done, _id="recE6", Notes=esc_done["Notes"].replace("20 Aug", "01 Aug"))
    assert classify(late, set(), now)[0] == "decided", classify(late, set(), now)
    # carried out and asked again on the same day, then answered: still decided (the stamps have no time)
    same_day = dict(late, Notes=late["Notes"] + "\n\n[01 Aug 2026 — agent-dispatch] Decision carried out: x")
    assert classify(same_day, set(), now)[0] == "decided", classify(same_day, set(), now)
    # parked on his answer: not stuck before the date, ordinary work again once the date arrives
    held = dict(late, _id="recE7", Status="Upcoming", **{"Approval Outcome": None, "Due Date": "2026-12-01",
                "Agent Output": "DECIDED (Kevin, 02 Aug 2026): Approved as-is — Leave it.\n\nDECIDE: sell or keep?"},
                Notes=late["Notes"] + "\n\n[02 Aug 2026 — agent-dispatch] Decision carried out: Approved as-is — Leave it.\nsecond line"
                                      "\n\n[02 Aug 2026 — agent-dispatch] Parked until 2026-12-01 on Kevin's answer; it comes back on the board that day.")
    assert classify(held, set(), now) [:2] == ("parked", "decidedUntil"), classify(held, set(), now)
    assert classify(dict(held, **{"Due Date": now.date().isoformat()}), set(), now)[0] == "stuck"   # the date has come
    assert classify(dict(held, Status="Today"), set(), now)[0] == "stuck"                            # flip-due moved it
    assert classify(dict(held, Notes=late["Notes"]), set(), now)[0] != "parked"                      # future-dated, but not on his answer
    # ...it is scheduled instead (18 Nov 2026): not due, so never stuck, unless dispatch works it in a lane
    plain = {"_id": "recE8", "Created Time": old, "Status": "Upcoming", "Due Date": "2026-12-01"}
    assert classify(plain, set(), now)[:2] == ("scheduled", "dueAhead"), classify(plain, set(), now)
    assert classify(plain, set(), now, lane="")[0] == "scheduled"
    assert classify(dict(plain, **{"Due Date": "2026-08-25"}), set(), now)[0] == "stuck"   # due today
    assert classify(dict(plain, **{"Due Date": None}), set(), now)[0] == "stuck"           # no date at all
    assert classify(dict(plain, Status="Today"), set(), now)[0] == "stuck"                 # stored Today
    assert classify(plain, set(), now, lane="newWork")[0] == "stuck"                     # dispatch's work
    # ...but an old escalation nobody answered is stuck again, and a carried-out one is ordinary work
    assert classify(dict(late, **{"Approval Outcome": None}), set(), now)[0] == "stuck"
    carried_late = dict(late, **{"Approval Outcome": None, "Agent Output": "DECIDED (Kevin, 02 Aug 2026): Approved as-is\n\nDECIDE: sell or keep?"},
                        Notes=late["Notes"] + "\n\n[02 Aug 2026 — agent-dispatch] Decision carried out: x")
    assert classify(carried_late, set(), now)[0] == "stuck", classify(carried_late, set(), now)
    # once the decision is carried out (a newer stamp), the card is closed:
    # the task is ordinary work again, not decided and not escalated
    carried = dict(esc_done, _id="recE5", **{"Approval Outcome": None,
                   "Notes": esc_done["Notes"] + "\n\n[22 Aug 2026 — agent-dispatch] Decision carried out: Approved as-is — Sell it."})
    assert classify(carried, set(), now)[0] == "stuck", classify(carried, set(), now)
    # a Roy-held LIVE card is Kevin's decision, not a chase
    roy_card = dict(roy_old, _id="recR3", Status="Approval",
                    **{"Sent For Approval By": ["rec1hYELb4zS8pjjO"]})
    assert classify(roy_card, set(), now)[0] == "waitingOnKevin"
    assert newest_note_stamp("no stamps here", ESCALATE_NOTE_MARK) is None
    assert metric_text(3, 210, 12) == "3 stuck (target 0); 210 open; 12 with Kevin"
    # route is a first-class move in the digest taxonomy
    assert "route" in [k for k, _ in DECISION_GROUPS]
    s, t = format_daily_log([
        {"move": "finish", "name": "A", "reason": "small admin", "ts": "2026-08-25T09:10:00"},
        {"move": "route", "name": "R", "ts": "2026-08-25T09:12:00"},
        {"move": "newkind", "name": "B", "ts": "2026-08-25T09:11:00"}])
    assert "1 finish" in s and "1 route" in s and "newkind" in s and "A" in t
    h = trim_history({"2026-07-01": 5, "2026-08-20": 2}, today=date(2026, 8, 25))
    assert "2026-07-01" not in h and "2026-08-20" in h
    assert in_flight_ids({"worklist": [{"id": "recW"}], "reserve": [{"id": "recR"}],
                          "other": [{"id": "recO"}]}) == {"recW", "recR"}
    # thread dedupe: both URL forms and folded multi-URL fields resolve
    assert thread_keys("https://mail.google.com/mail/u/0/#all/187abc") == ["187abc"]
    assert thread_keys("https://mail.google.com/mail/u/0/#inbox/187abc") == ["187abc"]
    assert thread_keys("https://mail.google.com/mail/u/0/#all/T1 https://mail.google.com/mail/u/0/#all/T2") == ["T1", "T2"]
    assert thread_keys("") == [] and thread_keys(None) == []
    gs = duplicate_groups([
        {"id": "t2", "name": "INBOUND: council tax summons 148778 reply", "inboundUrl": "https://mail.google.com/mail/u/0/#inbox/TH1", "createdTime": "2026-08-20T10:00:00.000Z"},
        {"id": "t1", "name": "INBOUND: council tax summons 148778", "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH1", "createdTime": "2026-08-01T10:00:00.000Z"},
        {"id": "t3", "name": "C", "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH2", "createdTime": "2026-08-02T10:00:00.000Z"},
    ])
    assert len(gs) == 1 and gs[0]["keeper"] == "t1" and gs[0]["closable"] == ["t2"], gs
    # a folded task meets its twin on the second URL too
    gs = duplicate_groups([
        {"id": "f1", "name": "INBOUND: Swinton policy RSAP6837602300 renewal", "inboundUrl": "https://mail.google.com/mail/u/0/#all/OLD https://mail.google.com/mail/u/0/#all/NEW", "createdTime": "2026-08-01T10:00:00.000Z"},
        {"id": "f2", "name": "INBOUND: Swinton policy RSAP6837602300 renewal reminder", "inboundUrl": "https://mail.google.com/mail/u/0/#all/NEW", "createdTime": "2026-08-02T10:00:00.000Z"},
    ])
    assert len(gs) == 1 and gs[0]["thread"] == "NEW" and gs[0]["closable"] == ["f2"], gs
    # a Roy maintenance task on the same thread is NOT a duplicate of the
    # reply task; an Approval twin is untouchable; extras never negative
    gs = duplicate_groups([
        {"id": "r1", "name": "INBOUND: leak reply", "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH3", "createdTime": "2026-08-01T10:00:00.000Z"},
        {"id": "m1", "name": "MAINTENANCE: fix leak", "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH3", "createdTime": "2026-08-02T10:00:00.000Z", "teamMember": ["reclbdjfVev3bqNHS"]},
    ])
    assert gs == [], gs
    gs = duplicate_groups([
        {"id": "a1", "name": "X", "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH4", "createdTime": "2026-08-01T10:00:00.000Z", "status": "Approval"},
        {"id": "a2", "name": "X again", "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH4", "createdTime": "2026-08-03T10:00:00.000Z", "status": "Approval"},
    ])
    assert gs[0]["closable"] == [] and len(gs[0]["untouchable"]) == 2, gs
    assert gs[0]["folds"] == [], gs
    assert sum(len(g["closable"]) for g in gs) == 0
    # an Approval twin FOLDS when the fold check reads it as one matter with
    # the keeper (15 Sep 2026): same lane, enough shared non-address words.
    # The keeper at Approval stays untouchable; the twin becomes closable
    # with its reason quoted. The real dupe_verdict runs here, not a stub.
    gs = duplicate_groups([
        {"id": "k1", "name": "INBOUND: pay Sefton landlord licence fee 150 GBP for 23 Viola Street Bootle",
         "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH5", "createdTime": "2026-08-01T10:00:00.000Z", "status": "Approval"},
        {"id": "k2", "name": "INBOUND: Sefton Council HMO licence fee invoice - 23 Viola St",
         "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH5", "createdTime": "2026-08-03T10:00:00.000Z", "status": "Approval"},
    ])
    assert gs[0]["keeper"] == "k1" and gs[0]["closable"] == ["k2"], gs
    assert gs[0]["untouchable"] == ["k1"] and gs[0]["folds"][0]["id"] == "k2", gs
    assert "licence" in gs[0]["folds"][0]["why"], gs
    # ... and stays untouchable when the names share only an address: a
    # garden complaint and a rent chase at one house are two matters.
    gs = duplicate_groups([
        {"id": "u1", "name": "INBOUND: rent arrears chase 23 Viola Street Bootle",
         "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH6", "createdTime": "2026-08-01T10:00:00.000Z", "status": "Today"},
        {"id": "u2", "name": "INBOUND: garden fence complaint 23 Viola Street Bootle",
         "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH6", "createdTime": "2026-08-03T10:00:00.000Z", "status": "Approval"},
    ])
    assert gs[0]["closable"] == [] and gs[0]["untouchable"] == ["u2"] and gs[0]["folds"] == [], gs
    # A NON-Approval twin now meets the same fold check (findings
    # 20261002-task-manager-board-720, 20261009-task-manager-818): one Roy email
    # thread carrying two different matters offered the wrong twin for closing.
    gs = duplicate_groups([
        {"id": "d1", "name": "INBOUND: gas certificate booking 23 Viola Street",
         "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH7", "createdTime": "2026-08-01T10:00:00.000Z", "status": "Today"},
        {"id": "d2", "name": "INBOUND: deposit return query 11 Elmdon Place",
         "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH7", "createdTime": "2026-08-03T10:00:00.000Z", "status": "Today"},
    ])
    assert gs[0]["closable"] == [] and [x["id"] for x in gs[0]["sameThreadDifferentMatter"]] == ["d2"], gs
    # ... while a genuine same-thread duplicate still closes.
    gs = duplicate_groups([
        {"id": "s1", "name": "INBOUND: BW Legal account 9912345 payment plan",
         "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH8", "createdTime": "2026-08-01T10:00:00.000Z", "status": "Today"},
        {"id": "s2", "name": "INBOUND: BW Legal account 9912345 payment plan chase",
         "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH8", "createdTime": "2026-08-03T10:00:00.000Z", "status": "Today"},
    ])
    assert gs[0]["closable"] == ["s2"] and gs[0]["sameThreadDifferentMatter"] == [], gs
    # A CHILD-OF follow-up is never its own parent's closable twin (finding 20261003-task-manager-733).
    gs = duplicate_groups([
        {"id": "recParent", "name": "INBOUND: HMRC check CFS-0000000 deposit facts",
         "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH9", "createdTime": "2026-08-01T10:00:00.000Z", "status": "Today"},
        {"id": "recKid", "name": "INBOUND: HMRC check CFS-0000000 deposit facts follow-up",
         "description": "CHILD OF recParent (an approved task whose job is to raise this one)",
         "inboundUrl": "https://mail.google.com/mail/u/0/#all/TH9", "createdTime": "2026-08-03T10:00:00.000Z", "status": "Today"},
    ])
    assert gs[0]["closable"] == [] and gs[0]["childOf"] == [{"id": "recKid", "parent": "recParent"}], gs
    assert child_of("CHILD OF recAbc123 (an approved task ...)") == "recAbc123"
    assert child_of("a normal description") is None and child_of(None) is None
    with tempfile.TemporaryDirectory() as td:
        os.environ["TASK_MANAGER_DIR"] = td
        digest_append({"task": "recT", "move": "leave", "reason": "moving"})
        rows = [json.loads(l) for l in digest_path().read_text().splitlines()]
        assert rows[0]["move"] == "leave"
        write_state({"history": {"2026-08-25": 1}})
        assert read_state()["history"]["2026-08-25"] == 1
        del os.environ["TASK_MANAGER_DIR"]
    # gate lane maths (Step 2b cleanse + Step 3b priority review share it)
    assert median_hours([]) is None
    assert median_hours([5.0]) == 5.0
    assert median_hours([1.0, 3.0, 100.0]) == 3.0
    assert median_hours([1.0, 2.0, 3.0, 4.0]) == 2.5
    lv = lane_view({"_id": "recG", "Task Name": "G", "Created Time": old,
                    "Agent Output": "x" * 700,
                    "Approver": {"email": "someone@else.com"}}, now)
    assert lv["hoursWaiting"] and lv["hoursWaiting"] > 24 * 20, lv
    assert len(lv["outputExcerpt"]) == 601, lv
    assert lv["approverEmail"] == "someone@else.com", lv
    ts2 = str((now - timedelta(hours=2)).timestamp())
    lv = lane_view({"_id": "recG2", "Created Time": old,
                    "Approval Slack TS": ts2}, now)
    assert lv["hoursWaiting"] == 2.0, lv  # slack ts beats created time
    # the lane can NEVER include a legacy Approval row: the formula itself
    # requires the stamp, mirroring the classify rule tested above
    assert "Sent For Approval By" in GATE_FORMULA
    print("selftest OK")


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("board")
    b.add_argument("--dispatch-queue", default=None,
                   help="path to agent-dispatch queue JSON; its worklist and "
                        "reserve tasks are marked inFlight, not stuck")
    n = sub.add_parser("note")
    n.add_argument("--task", required=True)
    n.add_argument("--move", required=True,
                   choices=[k for k, _ in DECISION_GROUPS])
    n.add_argument("--reason", required=True)
    n.add_argument("--name", default="")
    s = sub.add_parser("score")
    s.add_argument("--stuck", required=True, type=int)
    s.add_argument("--open", required=True, type=int, dest="open_total")
    s.add_argument("--kevin", required=True, type=int)
    p = sub.add_parser("priority")
    p.add_argument("task")
    p.add_argument("--set", required=True, dest="value", choices=list(PRIORITY_OPTIONS))
    g = sub.add_parser("gate")
    g.add_argument("task", nargs="?", default=None,
                   help="one task id → full lane view incl. complete Agent "
                        "Output (for building a cleanse proposal)")
    sub.add_parser("publish")
    v = sub.add_parser("verify")
    v.add_argument("--report", required=True)
    ck = sub.add_parser("clock")
    ck.add_argument("--dry-run", action="store_true",
                    help="decide every wall and Roy hand-off, write nothing to Airtable or the findings queue")
    sub.add_parser("selftest")
    a = ap.parse_args()
    if a.cmd == "board":
        cmd_board(a.dispatch_queue)
    elif a.cmd == "gate":
        cmd_gate(a.task)
    elif a.cmd == "note":
        cmd_note(a.task, a.move, a.reason, a.name)
    elif a.cmd == "priority":
        cmd_priority(a.task, a.value)
    elif a.cmd == "score":
        cmd_score(a.stuck, a.open_total, a.kevin)
    elif a.cmd == "publish":
        cmd_publish()
    elif a.cmd == "verify":
        cmd_verify(a.report)
    elif a.cmd == "clock":
        cmd_clock(a.dry_run)
    elif a.cmd == "selftest":
        cmd_selftest()


if __name__ == "__main__":
    main()
