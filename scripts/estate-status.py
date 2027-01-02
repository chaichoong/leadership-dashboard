#!/usr/bin/env python3
"""Estate status: one Airtable row per scheduled job, kept current, read by the
Estate status tab on the AI Agents page (os/agents/index.html).

WHY THIS EXISTS (Kevin's audit, 14 Sep 2026)
--------------------------------------------
From 13:00 on Friday 11 Sep to 19:00 on Sunday 13 Sep nothing ran: the Claude
allowance had run out. Inbox triage lost nine slots, the task board pass nine,
the hand-back poll 106 of 128 ticks. Every wrapper wrote its failure line into
~/knowledge-os/logs/job-status.jsonl, the Sunday digest tried to post to Slack
and hit a DNS error, and the only surface Kevin looks at (the AI Agents page)
showed the Automations strip: a static On/Off list. "I have no clue what is
published and when, or when agents are not working and when they are."

This script is the deterministic half of the answer. It reads what already
exists (job-status.jsonl from ~/tools/run-job.sh, queue-events.jsonl from
scripts/job-queue.py, scripts/job-schedule.json, js/automations-data.js for the
plain-English names) and writes ONE row per live job to the Estate Status
table: the last run, whether it worked, why not in plain words, the next due
time and the 24-hour counts. The page reads the table live. Nothing here
decides anything; it is a mirror, and the guard that a mirror needs is at the
bottom: the page shows "the status writer itself has stopped" when the rows go
stale, because a dashboard that stops updating looks exactly like a business
where nothing is wrong.

It also writes one REPORT row, loop-health, from scripts/loop-health.py: the
tasks that are not moving, so the page's "not moving" list is the same list
daily-ops prints, not a second opinion. And one more, daily-ops-needs-you
(23 Sep 2026): the NEEDS YOU block of today's 07:00 report, which the 09:00 CEO
brief reads, because the report itself only ever lands in a file.

Usage:
  estate-status.py refresh [--dry-run] [--no-loop-health]
  estate-status.py selftest
Auth: ~/.config/od/airtable_pat (never printed).
"""
import argparse
import contextlib
import importlib.util
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import signin_hold  # noqa: E402
import findings as findings_rules  # noqa: E402  queued_build_wall, the one test of a waiting build
LOGS = os.path.expanduser("~/knowledge-os/logs")
STATUS_LOG = os.path.join(LOGS, "job-status.jsonl")
QUEUE_LOG = os.path.join(LOGS, "queue", "queue-events.jsonl")
SCHEDULE = os.path.join(HERE, "job-schedule.json")
AUTOMATIONS = os.path.join(REPO, "js", "automations-data.js")
LONDON = ZoneInfo("Europe/London")

BASE = "appnqjDpqDniH3IRl"
TABLE = "tblZVrdzivyBueZVf"   # Estate Status
# Mirrored in os/agents/index.html (const ES). tests/estate-status.test.js
# fails if the two blocks disagree — a drift means the writer fills rows the
# page cannot see, which recreates the invisibility this table ends.
ES = {
    "key":        "fldLO6xJqkokvVR4g",
    "kind":       "fldfjQOn76VpgKEfZ",
    "label":      "fldlnvvTh8l5UIih4",
    "schedule":   "fldZGa0UD76lVLww7",
    "status":     "fldhOUiva3bqPNk1c",
    "lastRun":    "flduxV3TYwp9wQX9O",
    "lastWorked": "fldMIx3kWMM23vDBN",
    "detail":     "fldLRFP2nJttDVQOa",
    "nextDue":    "fldr5E1TQyDhZ8a79",
    "runs24h":    "fldn0sWvRqDBwbvsM",
    "fails24h":   "fldk3Qz02krXZt1w3",
    "payload":    "fldiqs9lvyLimoR7i",
    "updated":    "fld3q8WN5XqrER92Z",
}
STATUSES = ("Worked", "Failed", "Blocked", "Skipped", "Idle", "Running", "Missed")
# Rows this writer must never mark "No longer scheduled". content-publishing is written by
# scripts/content-engine/content_report.py (Kevin's publishing report, 15 Sep 2026); without it here the
# 10-minute refresh would overwrite the report's headline with an Idle line.
REPORT_ROWS_OWNED_ELSEWHERE = ("loop-health", "allowance", "content-publishing",
                               # scripts/tenant-leads.py, the tenant-finding chain's monitor (25 Sep 2026)
                               "tenant-chain",
                               # scripts/rent-check.py, the daily rent check's report (2 Oct 2026). Its
                               # key differs from the job's (rent-check), whose own row this writer keeps.
                               "rent-position",
                               # Written with loop-health in the same pass, so a --no-loop-health run
                               # must not mark it "No longer scheduled" either (9 Oct 2026).
                               "ai-team-health",
                               # Same pass, same reason (15 Oct 2026): the "Is the AI team healthy?" row.
                               "ai-team-verdict")

# Why a run did not work, in Kevin's words. Matched against the wrapper's
# reason and the last 600 characters the job printed. Order matters: the first
# match wins, and the allowance line is the one that explained the weekend.
BLOCKED_MARKERS = (
    # allowance.LIMIT_PATTERN, word for word: "hit your limit" and, from Oct 2026, "hit your weekly
    # limit", only where the CLI prints it (line start, or after "result":" in its JSON), never prose
    (re.compile(r"(?:^|\"result\":\")[ \t]*You['’]ve hit your "
                r"(?:(?!(?:credit|spending|card|overdraft|borrowing)\b)[\w-]+[ \t]+){0,2}limit\b", re.I | re.M),
     "The Claude allowance ran out{reset}. The job did no work; it runs again at its next slot."),
    (re.compile(r"DNS cannot resolve|nodename nor servname|Network is unreachable|Temporary failure in name resolution", re.I),
     "No network when it ran."),
    (re.compile(r"Resource deadlock avoided|cannot read founder-profile", re.I),
     "Google Drive was not readable when it ran."),
    (re.compile(r"OAuth.*expired|Invalid authentication token|Unauthorized", re.I),
     "A sign-in has expired. Kevin needs to sign the robot in again."),
    (re.compile(r"GMAIL RATE METRIC|Quota exceeded for quota metric", re.I),
     "Gmail's per-minute limit was full. No mail is lost; the next slot picks up where this one stopped."),
    (re.compile(r"LOST LOCK|was stopped mid-run", re.I),
     "Another job took the queue lock while this one ran, so it was stopped part way."),
    (re.compile(r"MAX RUNTIME|ran past its .* ceiling|signal 9", re.I),
     "It ran too long and was stopped."),
)
RESET_RE = re.compile(r"resets\s+([^\n(·]+?)(?:\s*\(|\s*$|\s+[A-Z])")


# ─── reads ────────────────────────────────────────────────────────────
def load_schedule(path=None):
    with open(path or SCHEDULE) as fh:
        d = json.load(fh)
    live = {}
    for k, v in d.items():
        if not isinstance(v, dict) or not v.get("cron"):
            continue
        note = str(v.get("note") or "")
        if "RETIRED" in note or "ABSORBED" in note:
            continue
        # a parked job keeps its cron for the day it comes back; check-routines.py skips it the same way (27 Sep 2026)
        if v.get("enabled") is False:
            continue
        live[k] = v
    return live


def load_labels():
    """Plain-English names from js/automations-data.js, key -> (name, what)."""
    out = {}
    try:
        src = open(AUTOMATIONS).read()
    except OSError:
        return out
    for m in re.finditer(r"key:\s*'([^']+)',\s*name:\s*'((?:[^'\\]|\\.)*)'", src):
        out[m.group(1)] = m.group(2).replace("\\'", "'")
    return out


def read_jsonl(path, since=None):
    rows = []
    try:
        with open(path) as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(rec, dict):
                    continue
                if since and str(rec.get("ts") or "") < since:
                    continue
                rows.append(rec)
    except FileNotFoundError:
        return None
    return rows


def parse_ts(s):
    if not s:
        return None
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except ValueError:
        return None


# ─── the judgement, all deterministic ─────────────────────────────────
def blocked_reason(text):
    """Plain-words reason if the text carries a known blocker, else ''."""
    text = text or ""
    for rx, words in BLOCKED_MARKERS:
        if rx.search(text):
            reset = ""
            m = RESET_RE.search(text)
            if m and "{reset}" in words:
                reset = " (it comes back " + m.group(1).strip() + ")"
            return words.replace("{reset}", reset)
    return ""


def plain_tail(tail, limit=220):
    """The last thing the job said, trimmed and stripped of paths and ids."""
    t = re.sub(r"/Users/[^\s]+", "", str(tail or ""))
    t = re.sub(r"\b(?:rec|fld|tbl)[A-Za-z0-9]{14}\b", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t[-limit:] if len(t) > limit else t


def own_log_tail(job, logs_dir=LOGS, limit=4000):
    """What the job itself printed most recently: the wrapper's copy of its
    output (<job>.last.log) and, for an agent slot, its runs.log. The wrapper
    keeps only the last 600 characters of stdout in job-status.jsonl, and for a
    slot those are the runner's own FAIL lines; the line that explains them
    ("You've hit your limit") sits further up, in runs.log."""
    out = []
    for path in (os.path.join(logs_dir, job + ".last.log"), os.path.join(logs_dir, job, "runs.log")):
        try:
            with open(path, "rb") as fh:
                fh.seek(0, 2)
                size = fh.tell()
                fh.seek(max(0, size - limit))
                out.append(fh.read().decode("utf-8", "replace"))
        except OSError:
            continue
    return "\n".join(out)


def paused_skip(log_text):
    """True when the newest done line in a slot log is the allowance pause."""
    lines = [l for l in (log_text or "").splitlines() if l.startswith("===== done rc=")]
    return bool(lines) and "(PAUSED:" in lines[-1]


# completedWhen "ran" (job-schedule.json): the job EXITS 1 BY DESIGN when it finds something
# (data-invariants, job-digest, compliance-watch). morning-digest.py has graded these on
# attendance since 19 Sep 2026; this writer never read the rule, so it called every working
# morning Failed and raised RED tasks against two healthy jobs on 7 Oct (finding
# 20261007-agent-dispatch-782). Only exit 1 means "ran and found": exit 2 is data-invariants'
# broken read, 127 a missing command, 143 a kill, so every other code stays a failure.
FOUND_BY_DESIGN_EXIT = 1
# But a real failure exits 1 too (review of PR #748): compliance-watch on its own broken read ("ERROR: control
# failed ... Nothing was raised."), and an uncaught Python crash in any of the three. So exit 1 reads "found" only
# when the run's own words carry none of these marks AND, for a job that declares it (completedWhenFoundLine in
# job-schedule.json), its normal last line is there. Anything else stays a failure and keeps its RED task.
FAILURE_MARKS = re.compile(r"Traceback \(most recent call last\)|\bERROR:|(?i:control failed)"
                           r"|\b[A-Z][A-Za-z]*(?:Error|Exception): ")


def found_by_design(cfg, rec, log_text=""):
    """True when this failed finish is a by-design 'ran and found something' exit. `log_text` is the job's own
    last log, passed only for its newest run (the file holds that run alone)."""
    cfg = cfg or {}
    if cfg.get("completedWhen") != "ran" or rec.get("ok"):
        return False
    try:
        code = int(rec.get("exit"))
    except (TypeError, ValueError):
        return False
    if code != FOUND_BY_DESIGN_EXIT:
        return False
    tail = rec.get("tail") or ""
    # An allowance, network or sign-in stop is still a stop, whatever the exit code.
    if blocked_reason((rec.get("reason") or "") + " " + tail):
        return False
    if FAILURE_MARKS.search(tail) or FAILURE_MARKS.search(log_text or ""):
        return False
    normal = cfg.get("completedWhenFoundLine")
    return not normal or bool(re.search(normal, tail))


def found_detail(tail):
    t = plain_tail(tail)
    return ("Ran at its slot and found things needing attention (exit 1 by design: this job is graded "
            "on running, and what it found has its own owners). Last thing it said: %s" % (t or "(nothing)"))


def classify(job, cfg, finishes, events, now, logs_dir=LOGS):
    """One job's row fields (by ES key name), from its finishes and queue events."""
    ev = [e for e in events if e.get("job") == job]
    ev.sort(key=lambda e: str(e.get("ts") or ""))
    if cfg.get("mode") == "cooperative":
        return cooperative_row(job, cfg, ev, now)
    mine = [r for r in finishes if r.get("job") == job]
    mine.sort(key=lambda r: str(r.get("ts") or ""))
    last = mine[-1] if mine else None
    last_ts = parse_ts(last.get("ts")) if last else None
    day_ago = (now - timedelta(hours=24)).strftime("%Y-%m-%dT%H:%M:%SZ")
    runs24 = [r for r in mine if str(r.get("ts") or "") >= day_ago]
    # The job's own last log belongs to its newest run only; read it only when that run may be a by-design exit 1.
    own_log = own_log_tail(job, logs_dir) if (cfg.get("completedWhen") == "ran" and last and not last.get("ok")) else ""

    def did_work(r):
        return bool(r.get("ok")) or found_by_design(cfg, r, own_log if r is last else "")
    fails24 = [r for r in runs24 if not did_work(r)]
    worked = [r for r in mine if did_work(r)]
    last_worked = parse_ts(worked[-1].get("ts")) if worked else None

    # Queue events newer than the last finish say what the job is doing NOW.
    # The wrapper stamps job-status at SECOND resolution and the queue log at
    # millisecond resolution, so a run's own 'acquired' event (05:25:05.317Z)
    # read as later than its finish (05:25:05Z) and every sub-second job sat
    # on the board as Running for eight hours (review, 14 Sep 2026). Compare on
    # whole seconds, and let a closing event end an open start.
    def newer(e):
        ets = parse_ts(e.get("ts"))
        return not last_ts or (ets is not None and ets.replace(microsecond=0) > last_ts.replace(microsecond=0))
    after = [e for e in ev if newer(e)]

    status, detail = "Idle", ""
    if last:
        if last.get("ok") and paused_skip(own_log_tail(job, logs_dir)):
            # the runner skipped the Claude call because the allowance was out (allowance.py): exit 0, but nothing ran
            status, detail = "Skipped", "Its slot came while the Claude allowance was out, so it did not start; it is queued to re-run at reset."
        elif last.get("ok"):
            status, detail = "Worked", "Ran at its slot and finished cleanly."
        elif found_by_design(cfg, last, own_log):
            status, detail = "Worked", found_detail(last.get("tail"))
        else:
            why = blocked_reason((last.get("reason") or "") + " " + (last.get("tail") or ""))
            if not why:
                why = blocked_reason(own_log_tail(job, logs_dir))
            if why:
                status, detail = "Blocked", why
            else:
                status = "Failed"
                detail = "%s. Last thing it said: %s" % (
                    str(last.get("reason") or "it failed").rstrip("."), plain_tail(last.get("tail")) or "(nothing)")
    open_start = None
    ceiling = timedelta(minutes=float(cfg.get("maxRuntimeMinutes") or _default_ceiling_min()) + 30)
    for e in after:
        st = e.get("state")
        if st in ("acquired", "ran-unlocked"):
            open_start = parse_ts(e.get("ts"))
            if open_start:
                status, detail = "Running", "Started at %s and has not finished yet." % open_start.astimezone(LONDON).strftime("%H:%M")
        elif st in ("finished", "released", "release-noop", "lease-lost", "max-runtime", "lock-broken"):
            # The queue closed the run. If the wrapper never wrote its own line
            # (the child and its wrapper were killed together), this event IS
            # the result; a death that shows as "Running" hides the death.
            if open_start is None:
                continue
            open_start = None
            code = e.get("exit")
            reason = str(e.get("reason") or "")
            outcome = str(e.get("outcome") or "")
            # A wrapper that wrote no line left nothing to show the exit was a finding, so it stays a failure.
            if st == "finished" and code not in (None, 0):
                words =blocked_reason(reason) or ("The queue stopped it: %s." % reason if reason else "It ended with exit code %s and left no report." % code)
                status, detail = ("Blocked" if blocked_reason(reason) else "Failed"), words
            elif st in ("lease-lost", "max-runtime", "lock-broken"):
                status, detail = "Blocked", blocked_reason(reason or st) or "The queue stopped it (%s)." % st
            elif st == "released" and outcome and outcome != "completed":
                # released with outcome failed / signalled / unfinished and no
                # finished line: the one death `finished` cannot record.
                status, detail = "Failed", blocked_reason(reason) or "The run ended without a report (%s%s)." % (outcome, (": " + reason) if reason else "")
            elif status == "Running":
                status, detail = "Worked", "Ran at its slot and finished cleanly."
        elif st in ("deferred-not-ready", "deferred-stale-precondition", "skipped-stale", "queue-timeout"):
            status = "Skipped"
            detail = {
                "deferred-not-ready": "Its slot came but something it needs was not ready (network or Drive), so it waited.",
                "deferred-stale-precondition": "Its slot came but what it needs stayed unavailable, so the run was deferred.",
                "skipped-stale": "Its slot was missed by more than the allowed lateness, so the run was skipped, not run late.",
                "queue-timeout": "It waited behind other jobs for the queue lock until it gave up.",
            }[st] + (" (%s)" % e.get("reason") if e.get("reason") else "")
    if open_start is not None and (now - open_start) > ceiling:
        # Past its own ceiling with no closing event: the queue's watchdog would
        # have written max-runtime long before, so the queue process itself died.
        status = "Failed"
        detail = "Started at %s and never finished; nothing closed the run and no report was written." % open_start.astimezone(LONDON).strftime("%d %b %H:%M")
    if not last and not after:
        detail = "No run recorded in the last week."

    first_ts = parse_ts(mine[0].get("ts")) if mine else None
    lw_raw = str(worked[-1].get("ts") or "") if worked else ""
    first_fail = next((parse_ts(r.get("ts")) for r in mine if not did_work(r) and str(r.get("ts") or "") > lw_raw), None)
    return {
        # Not a table field either: the first failed run after the last one that worked. A weekly job
        # that worked 6 days ago and failed this morning has been red since this morning (review).
        "firstFail": first_fail.strftime("%Y-%m-%dT%H:%M:%S.000Z") if first_fail else None,
        "key": job, "kind": "job", "schedule": cfg.get("cron", ""),
        "status": status, "detail": detail,
        # Not a table field (to_fields never writes it): the oldest run in the week read, so a job
        # that has not worked all week reads as red since then, not since its newest failure.
        "firstRun": first_ts.strftime("%Y-%m-%dT%H:%M:%S.000Z") if first_ts else None,
        "lastRun": last_ts.strftime("%Y-%m-%dT%H:%M:%S.000Z") if last_ts else None,
        "lastWorked": last_worked.strftime("%Y-%m-%dT%H:%M:%S.000Z") if last_worked else None,
        "runs24h": len(runs24), "fails24h": len(fails24),
        "nextDue": next_due(cfg.get("cron", ""), now, runs_on_days=cfg.get("runsOnDays")),
    }


def failure_streaks(job, cfg, finishes, now, logs_dir=LOGS):
    """The job's longest run of failures in a row with a failed run inside the last 24 hours, or None
    when that is under STREAK_MIN. A by-design exit 1 is not a failure. A run the Claude allowance
    stopped is neutral: the allowance row already reports that outage, so it neither extends a run of
    failures nor ends one. `still` is whether the newest run that counts failed."""
    mine = sorted((r for r in finishes if r.get("job") == job), key=lambda r: str(r.get("ts") or ""))
    if not mine:
        return None
    last = mine[-1]
    own_log = own_log_tail(job, logs_dir) if (cfg.get("completedWhen") == "ran" and not last.get("ok")) else ""
    runs, current = [], []
    for r in mine:
        if r.get("ok") or found_by_design(cfg, r, own_log if r is last else ""):
            current = []
            continue
        # Joined by a line break: the allowance line only counts at the start of a line (or in the CLI's JSON).
        if blocked_reason((r.get("reason") or "") + "\n" + (r.get("tail") or "")).startswith(ALLOWANCE_WORDS):
            continue
        if not current:
            runs.append(current)
        current.append(r)
    day_ago = (now - timedelta(hours=24)).strftime("%Y-%m-%dT%H:%M:%SZ")
    recent = [x for x in runs if str(x[-1].get("ts") or "") >= day_ago]
    if not recent:
        return None
    best = max(reversed(recent), key=len)        # a tie goes to the newer one
    if len(best) < STREAK_MIN:
        return None

    def london(r):
        return parse_ts(r.get("ts")).astimezone(LONDON).strftime("%Y-%m-%d %H:%M")
    newest = best[-1]
    full = plain_tail(newest.get("tail"), 10 ** 6)
    said = full if len(full) <= 140 else "… " + full[-140:].partition(" ")[2]     # never starts mid-word
    why = blocked_reason((newest.get("reason") or "") + " " + (newest.get("tail") or "")) or said
    return {"job": job, "runs": len(best), "from": london(best[0]), "to": london(newest),
            "still": bool(current), "why": why}


def job_streaks_row(now, sched, finishes, labels, logs_dir=LOGS):
    """The report row the 09:00 brief reads: every scheduled job that failed STREAK_MIN runs in a row
    in the last 24 hours, one entry a job. A count that broke is a Failed row, never an empty list."""
    today = now.astimezone(LONDON).strftime("%Y-%m-%d")
    row = {"key": STREAK_KEY, "kind": "report", "label": "Jobs failing runs in a row", "lastRun": _iso(now)}
    try:
        if not finishes:
            raise RuntimeError("no job finish was read for the whole week")
        items = []
        for job, cfg in sorted(sched.items()):
            if cfg.get("mode") == "cooperative":      # writes no finishes; daily-ops-guard covers it
                continue
            hit = failure_streaks(job, cfg, finishes, now, logs_dir)
            if hit:
                items.append(dict(hit, label=labels.get(job, job)))
        items.sort(key=lambda i: -i["runs"])
    except Exception as exc:  # noqa: BLE001 — the row must say WHY, whatever went wrong
        return dict(row, status="Failed", payload=json.dumps({"asAt": today, "unreadable": True}),
                    detail="Could not count runs of failures: %s: %s" % (type(exc).__name__, str(exc)[:240]))
    detail = ("%d job%s failed %d runs or more in a row in the last 24 hours: %s."
              % (len(items), "" if len(items) == 1 else "s", STREAK_MIN, ", ".join(i["job"] for i in items))
              if items else "No job failed %d runs in a row in the last 24 hours." % STREAK_MIN)
    return dict(row, status="Worked", lastWorked=_iso(now), detail=detail,
                payload=json.dumps({"asAt": today, "items": items}))


COOP_GRACE_MIN = 60   # daily-ops-guard alarms 60 minutes after the slot; the board agrees with it
END_NOTE_RE = re.compile(r"^(?:end|finished|complete|done)\b|\b(?:finished|complete|completed)\b", re.I)


def last_due(cron, now, back_days=3):
    """The most recent London-time firing of a five-field cron at or before now, or None."""
    jq = _job_queue()
    if not cron or not jq:
        return None
    t = now.astimezone(LONDON).replace(second=0, microsecond=0)
    stop = t - timedelta(days=back_days)
    while t > stop:
        if jq.cron_matches(cron, t):
            return t.astimezone(timezone.utc)
        t -= timedelta(minutes=1)
    return None


def cooperative_row(job, cfg, ev, now):
    """A cooperative job (daily-ops) runs inside a Claude session and leaves no
    wrapper line, only 'mark' events: a bare one at its start and one whose note
    opens end / finished / complete when it is done. Judged against its own
    slot, not a rolling day (review, 14 Sep 2026): before the slot plus the
    guard's grace the last completed run stands; after it, no start is Failed."""
    marks = [e for e in ev if e.get("state") == "mark"]
    is_end = lambda e: bool(END_NOTE_RE.search(str(e.get("note") or "")))
    is_start = lambda e: not str(e.get("note") or "").strip()
    starts = [e for e in marks if is_start(e)]
    ends = [e for e in marks if is_end(e)]
    due = last_due(cfg.get("cron", ""), now)
    grace_over = bool(due) and now >= due + timedelta(minutes=COOP_GRACE_MIN)
    since_due = lambda e: due is None or (parse_ts(e.get("ts")) or due) >= due
    start_today = [e for e in starts if since_due(e)]
    end_today = [e for e in ends if since_due(e)]
    last_end = parse_ts(ends[-1].get("ts")) if ends else None
    ceiling = timedelta(minutes=float(cfg.get("maxRuntimeMinutes") or _default_ceiling_min()) + 30)
    if end_today:
        t = parse_ts(end_today[-1].get("ts"))
        status, detail = "Worked", "Ran through its Claude session and finished at %s." % t.astimezone(LONDON).strftime("%H:%M")
    elif start_today:
        t = parse_ts(start_today[-1].get("ts"))
        if (now - t) <= ceiling:
            status, detail = "Running", "Started at %s and has not written its end mark yet." % t.astimezone(LONDON).strftime("%H:%M")
        else:
            status, detail = "Failed", "Started at %s and never wrote its end mark." % t.astimezone(LONDON).strftime("%H:%M")
    elif not grace_over and last_end:
        status, detail = "Worked", "Last ran %s; next slot %s." % (
            last_end.astimezone(LONDON).strftime("%a %H:%M"), due.astimezone(LONDON).strftime("%H:%M") if due else "unknown")
    elif not grace_over and not last_end:
        status, detail = "Idle", "No run recorded in the last week; its slot today has not passed yet."
    else:
        status, detail = "Failed", "Due at %s and no start mark %d minutes later. It runs through a Claude session; nothing has swept, dispatched or reported." % (
            due.astimezone(LONDON).strftime("%H:%M"), int((now - due).total_seconds() // 60))
    day = now - timedelta(hours=24)
    starts24 = [e for e in starts if (parse_ts(e.get("ts")) or day) > day]
    last_mark = parse_ts(marks[-1].get("ts")) if marks else None
    return {
        "key": job, "kind": "job", "schedule": cfg.get("cron", ""), "status": status, "detail": detail,
        "lastRun": last_mark.strftime("%Y-%m-%dT%H:%M:%S.000Z") if last_mark else None,
        "lastWorked": last_end.strftime("%Y-%m-%dT%H:%M:%S.000Z") if last_end else None,
        "runs24h": len(starts24), "fails24h": 1 if status == "Failed" else 0,
        "nextDue": next_due(cfg.get("cron", ""), now, runs_on_days=cfg.get("runsOnDays")),
    }


def next_due(cron, now, horizon_days=8, runs_on_days=None):
    """Next London-time firing of a five-field cron, ISO UTC, or None.
    runs_on_days is job-schedule.json's ISO weekday list (Mon=1..Sun=7): a job
    whose cron is daily on purpose but which only works on Sundays is next due
    on Sunday, not tomorrow."""
    if not cron:
        return None
    jq = _job_queue()
    if not jq:
        return None
    days = {int(d) for d in (runs_on_days or [])}
    t = now.astimezone(LONDON).replace(second=0, microsecond=0) + timedelta(minutes=1)
    end = t + timedelta(days=horizon_days)
    while t < end:
        if days and t.isoweekday() not in days:
            t = (t + timedelta(days=1)).replace(hour=0, minute=0)
            continue
        if jq.cron_matches(cron, t):
            return t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        t += timedelta(minutes=1)
    return None


_JQ = None


def _default_ceiling_min():
    jq = _job_queue()
    return float(getattr(jq, "DEFAULT_MAX_RUNTIME_MIN", 480) or 480)


def _job_queue():
    """scripts/job-queue.py as a module (hyphen in the name), for cron_matches."""
    global _JQ
    if _JQ is None:
        spec = importlib.util.spec_from_file_location("job_queue", os.path.join(HERE, "job-queue.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _JQ = mod
    return _JQ


def allowance_row(now):
    """The Claude allowance as one report row: Blocked while paused (with the
    reset time and the runs queued to re-run), Worked otherwise. Also the
    moment the missed runs are re-started: replay() is called here because
    this job is the ten-minute heartbeat the estate already has."""
    spec = importlib.util.spec_from_file_location("allowance", os.path.join(HERE, "allowance.py"))
    al = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(al)
        replayed = al.cmd_replay(now=now)
        st = al.cmd_status(now=now)
    except Exception as exc:  # noqa: BLE001 — the row must say why, whatever broke
        return {"key": "allowance", "kind": "report", "label": "Claude allowance", "status": "Failed",
                "detail": "The allowance guard could not run: %s" % str(exc)[:300], "lastRun": now.strftime("%Y-%m-%dT%H:%M:%S.000Z")}
    row = {"key": "allowance", "kind": "report", "label": "Claude allowance", "lastRun": now.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
           "payload": json.dumps({"missed": st.get("missed") or [], "lastOutage": st.get("last_outage"), "replayed": replayed.get("replayed")})}
    if st.get("paused"):
        until = parse_ts(st.get("paused_until"))
        jobs = sorted({m.get("job") for m in (st.get("missed") or []) if m.get("job")})
        row.update({"status": "Blocked", "nextDue": st.get("paused_until"),
                    "detail": "The Claude allowance ran out (seen %s). It comes back at %s London. Agent runs are paused until then; %d job%s will re-run once at reset%s." % (
                        (parse_ts(st.get("seen_at")) or now).astimezone(LONDON).strftime("%a %H:%M"),
                        until.astimezone(LONDON).strftime("%a %H:%M") if until else "?", len(jobs), "" if len(jobs) == 1 else "s",
                        (": " + ", ".join(jobs)) if jobs else "")})
    else:
        last = st.get("last_outage") or {}
        if replayed.get("replayed"):
            row.update({"status": "Worked", "detail": "Allowance back. Re-started %d missed job%s just now: %s." % (
                len(replayed["replayed"]), "" if len(replayed["replayed"]) == 1 else "s",
                ", ".join("%s (%s)" % (r["job"], r["result"]) for r in replayed["replayed"]))})
        elif last:
            row.update({"status": "Worked", "detail": "Allowance available. Last outage ended %s London; %d run%s re-started then." % (
                (parse_ts(last.get("paused_until")) or now).astimezone(LONDON).strftime("%a %d %b %H:%M"),
                len(last.get("replayed") or []), "" if len(last.get("replayed") or []) == 1 else "s")})
        else:
            row.update({"status": "Worked", "detail": "Allowance available. No outage recorded since the guard was built (14 Sep 2026)."})
    if row["status"] == "Worked":
        row["lastWorked"] = row["lastRun"]
    return row


# ─── the 07:00 check's NEEDS YOU list, for the 09:00 brief ────────────
# Kevin, 23 Sep 2026 ("build it"). daily-ops writes its report to one file and nowhere else (its
# Slack DM was retired on 1 Sep 2026). That morning its NEEDS YOU block named a legal deadline due
# the same day, and the line reached nobody. This lifts the block out of today's report
# into one REPORT row; the 09:00 brief (scripts/slack-automation/money-daily-worker.js,
# needsYouText) reads it and says in words when the row is from an earlier day. The date in the
# payload is the report's own date, so yesterday's list can never pass for today's.
#
# The report lives OUTSIDE the repo (Kevin, 24 Sep 2026). It names properties, sums and his legal
# and financial matters, and the repo is public: 29 reports sat in it until PR #531. They were
# gitignored first, then moved here, so no checkout, worktree or `git add -f` can reach them. The
# selftest fails if this path is ever pointed back inside the repo.
NEEDS_YOU_KEY = "daily-ops-needs-you"
DAILY_OPS_REPORTS = os.path.join(LOGS, "daily-ops")
_REPORT_NAME = re.compile(r"^daily-ops-(\d{4}-\d{2}-\d{2})\.md$")
_ITEM = re.compile(r"^\s*(?:\d+[.)]|[•-])\s+(.*\S)")
# A heading is a WHOLE bold line led by a capital word ("*STUCK: 17*"). A wrapped line that only starts in bold
# ("*HMRC* letter today.") continues the item above it (second review, 24 Sep 2026).
_HEADING = re.compile(r"^\*{1,2}[A-Z]{3,}\b[^*]*\*{1,2}:?\s*$")
# Slack strikethrough at the start of an item ("~Old item~ ..."). A lone "~" means "about"
# ("~£4,500 of costs") and keeps the item.
_STRUCK = re.compile(r"^~~?[^~\s](?:[^~]*[^~\s])?~~?(?:\s|$)")
_NEEDS_HEAD = re.compile(r"^\*{1,2}\s*needs you\b[^*]*\*{1,2}:?\s*$", re.I)


def parse_needs_you(text):
    """The daily-ops summary block's NEEDS YOU items, or None when the block cannot be trusted.

    Only the summary is read: from the first line starting `*Daily Ops` (an intro paragraph may sit
    above it, as on 2, 4 and 7 Sep 2026) to the first `*STUCK` heading after it, so the detail
    sections further down can never be mistaken for it. The routine leaves the heading out when
    nothing needs Kevin, so a summary with no mention of it is []. Anything that mentions "needs
    you" in a shape this reader does not recognise is None, never [], because [] prints "nothing
    needs you" (review finding, 24 Sep 2026). Blank lines between items are allowed; a line that is
    not an item continues the one above; an item struck out or marked WITHDRAWN is dropped."""
    lines = text.splitlines()
    start = next((i for i, l in enumerate(lines) if l.startswith("*Daily Ops")), None)
    if start is None:
        return None
    stop = next((i for i in range(start + 1, len(lines)) if lines[i].startswith("*STUCK")), None)
    if stop is None:
        return None
    region = lines[start + 1:stop]
    head = next((i for i, l in enumerate(region) if _NEEDS_HEAD.match(l.strip())), None)
    if head is None:
        # No heading in the summary. A mention anywhere in it, or in a NEEDS YOU block that drifted
        # below *STUCK (before the detail starts), is unreadable, never "nothing needs you".
        tail = []
        for l in lines[stop:]:
            if l.startswith("#") or l.startswith("---"):
                break
            tail.append(l)
        return None if any(re.search(r"\bneeds? you\b", l, re.I) for l in region + tail) else []
    items = []
    for line in region[head + 1:]:
        st = line.strip()
        if not st:
            continue
        if _HEADING.match(st) or st.startswith("#") or st.startswith("---"):
            break
        m = _ITEM.match(line)
        if m:
            items.append(m.group(1))
        elif items:
            items[-1] += " " + st
        else:
            return None   # something unrecognised sits under the heading: not a list we can trust
    return [x for x in items if not _STRUCK.match(x) and not re.search(r"\bWITHDRAWN\b", x)]


def daily_ops_still_running(now, events, job="daily-ops"):
    """True when daily-ops has stamped a START mark today and no END mark after it.

    Finding 20260930-phase-5-668: on 30 Sep the routine ran 07:04-09:20, so the
    report did not exist when the 09:00 brief rendered and the row said only
    'No 07:00 report for today yet'. Kevin read that as nothing needing him.
    Missing-because-not-started and missing-because-still-running are different
    facts and the row now distinguishes them. daily-ops never takes the queue
    lock, so marks (`state: mark`, note '' then 'end') are the only signal.
    """
    today = now.astimezone(LONDON).strftime("%Y-%m-%d")
    marks = [e for e in (events or [])
             if e.get("job") == job and e.get("state") == "mark"
             and str(e.get("ts") or "").startswith(today)]
    if not marks:
        return False
    marks.sort(key=lambda e: str(e.get("ts") or ""))
    return (marks[-1].get("note") or "") != "end"


def needs_you_row(now, reports=DAILY_OPS_REPORTS, events=None):
    """One REPORT row carrying today's NEEDS YOU items; a Failed row says why, never a blank."""
    today = now.astimezone(LONDON).strftime("%Y-%m-%d")
    stamp = now.strftime("%Y-%m-%dT%H:%M:%S.000Z")
    row = {"key": NEEDS_YOU_KEY, "kind": "report", "label": "07:00 check: needs Kevin", "lastRun": stamp}
    try:
        dates = sorted(m.group(1) for m in (_REPORT_NAME.match(f) for f in os.listdir(reports)) if m)
        if today not in dates:
            last = dates[-1] if dates else None
            running = daily_ops_still_running(now, events)
            if running:
                return dict(row, status="Idle",
                            payload=json.dumps({"date": last, "items": None, "running": True}),
                            detail="The 07:00 check is still running; its list for you will follow.")
            return dict(row, status="Idle", payload=json.dumps({"date": last, "items": None}),
                        detail="No 07:00 report for today yet%s." % ((". The last one is from %s" % last) if last else ""))
        with open(os.path.join(reports, "daily-ops-%s.md" % today), encoding="utf-8") as fh:
            items = parse_needs_you(fh.read())
    except Exception as exc:  # noqa: BLE001 — the row must say WHY, whatever went wrong
        return dict(row, status="Failed", payload=json.dumps({"date": today, "unreadable": True}),
                    detail="Could not read today's 07:00 report: %s" % str(exc)[:300])
    if items is None:
        return dict(row, status="Failed", payload=json.dumps({"date": today, "unreadable": True}),
                    detail="Today's 07:00 report has no summary block this reader recognises.")
    return dict(row, status="Worked", lastWorked=stamp, payload=json.dumps({"date": today, "items": items}),
                detail=("%d thing%s need%s Kevin: %s" % (len(items), "" if len(items) == 1 else "s",
                                                           "s" if len(items) == 1 else "", items[0][:200]))
                if items else "Nothing needs Kevin today.")


# ─── EVERYTHING BUILT (Kevin, 29 Sep 2026) ────────────────────────────
# "Something that lists everything we've built that stays updated in real
# time." scripts/built_inventory.py reads the real sources (LaunchAgents, the
# job schedule, agent files, skills, workers, GitHub workflows); this row
# carries the result to the AI Agents page's Track record tab. It lives HERE,
# in a private table, never in the public repo: the descriptions name
# creditors, tenants and legal work. A source under its floor turns the row
# red with the reason, never a shorter list.
BUILT_KEY = "built-inventory"
BUILT_MODULE = os.path.join(HERE, "built_inventory.py")


def built_row(now, module_path=BUILT_MODULE):
    stamp = now.strftime("%Y-%m-%dT%H:%M:%S.000Z")
    row = {"key": BUILT_KEY, "kind": "report", "label": "Everything built", "lastRun": stamp}
    try:
        spec = importlib.util.spec_from_file_location("built_inventory", module_path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        inv = mod.build(now)
    except Exception as exc:  # noqa: BLE001 — the row must say WHY, whatever went wrong
        # No payload key: to_fields() then leaves the last good list in place, so
        # the tab can show it under the red banner instead of nothing.
        return dict(row, status="Failed",
                    detail="Could not build the everything-built list: %s" % str(exc)[:300])
    c = inv["counts"]
    detail = ("%d Mac jobs, %d agent files, %d skills, %d workers, %d GitHub timers, %d scheduled tasks"
              % (c["macJobs"], c["agentFiles"], c["skills"], c["workers"], c["githubTimers"], c["scheduledTasks"]))
    gaps = sum(len(inv["missing"].get(k, [])) for k in ("automations", "workers", "skills"))
    if gaps:
        detail += "; %d not yet on the hand-kept lists" % gaps
    lost = sum(len(inv["missing"].get(k, [])) for k in ("notInstalled", "listedNotFound", "notLoaded", "parkedButRunning"))
    if lost:
        detail += "; %d Mac jobs not running as expected" % lost
    return dict(row, status="Worked", lastWorked=stamp, detail=detail,
                payload=json.dumps(inv, separators=(",", ":")))


# ─── THE BLOCKER LOOP ROW (Kevin, 25 Sep 2026) ────────────────────────
# Every task an agent could not finish, by who can clear it. Written from the
# blocker sweep the half-hourly hand-back poll runs (agent-dispatch.py
# blockers --sweep), so the board and the wake-ups read the same list. The
# 08:00 DM reads this row's Detail, so the words here are what Kevin reads.
# Red (Failed) when a wall is older than three days, a task was closed while
# blocked, or the sweep itself did not run: a list of what is fine cannot show
# what was lost, so the absence is the thing reported.
BLOCKERS_KEY = "agent-blockers"
BLOCKERS_FILE = os.path.join(LOGS, "handback-poll", "scratch", "blockers.json")
BLOCKERS_STALE_MIN = 120


def _plural(n, word):
    return "%d %s%s" % (n, word, "" if n == 1 else ("es" if word.endswith("x") else "s"))


# A TOOL wall the daily fixer cannot clear (agent-dispatch.py tool_wall_state): its fix needs a
# protected file and no MERGE card exists yet, no finding was filed, or Kevin rejected the card.
WALLS_CAP = 80
NO_FIXER_STATES = ("no-fixer", "no-finding", "deferred", "merge-rejected", "merge-closed")
# How long an approved build may wait its turn in the build lane before the row says the morning
# build slot is not keeping up (20 Nov 2026).
BUILD_LATE_DAYS = 14
# WHO clears each of those states, in plain words (finding 20261008-auditor-797). Until
# 22 Oct 2026 the no-fixer and unclaimed sentences named nobody at all, while
# OWNER_NAMED_RE matched "Kevin" elsewhere in the same Detail, so the row counted as
# owner-named and 15 walls sat with no owner and no RED task from 7 Oct.
NO_FIXER_OWNER = {
    # Kevin's ruling, 7 Oct 2026: a protected file is never a reason to leave a fix.
    "no-fixer": "the daily robot fix writes it anyway and opens a PR, which brings you a merge card",
    "deferred": "the daily robot fix writes it anyway and opens a PR, which brings you a merge card",
    "no-finding": "nothing was filed for it, so the daily robot fix must file it before it can be worked",
    "merge-rejected": "you turned the merge card down, so it needs a different fix from the daily robot fix",
    "merge-closed": "its merge card was closed without a decision, so the daily robot fix must re-open it",
}
NO_FIXER_OWNER_FALLBACK = "no owner yet: name one on the AI Agents page before this can move"
# Not in that list on purpose (#784): "tasked" (a task carries it and its completion wakes the
# wall) and "deferred-dated" (it comes back open by itself on its date).
PROTECTED_RE = re.compile(r"protected file: ([^)]+)\)")


def tool_state(w):
    """The sweep's toolState, or, for a report written before 7 Oct 2026, the old reading: a
    deferred finding meant no fixer would take it."""
    return w.get("toolState") or ("no-fixer" if w.get("findingStatus") == "deferred" else "fixer")


def build_lane_days(w, now=None):
    """Days a waiting build has been in the build lane: from the moment its finding joined the lane
    (findings.py build_at), which is what the morning slot controls. A build approved weeks before the
    lane existed carries its wall's older date, and counting from that would blame the slot for a wait
    it never had (20 Nov 2026). When the queue cannot say, the wall's own age is used."""
    try:
        r = findings_rules.current_state().get((w.get("finding") or "").strip()) or {}
        joined = datetime.strptime(str(r.get("build_at") or ""), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except (ValueError, OSError, TypeError):
        return w.get("days")
    return ((now or datetime.now(timezone.utc)) - joined).total_seconds() / 86400


def blockers_summary(r):
    """(status, detail, payload) from the sweep's JSON. Plain words only."""
    walls = r.get("open") or []
    stale = r.get("stale") or []
    closed = r.get("closedWhileBlocked") or []
    errors = [e for e in (r.get("sitesError"), r.get("findingsError")) if e]
    # The sweep's lazy reads (the intent ledger, the MERGE cards, the findings' detail, the
    # standing holds): a failed one is a failed check, never a quiet "daily robot fix" (review).
    errors += ["%s: %s" % (k, v) for k, v in sorted((r.get("readErrors") or {}).items()) if v]
    if not r.get("openTasksRead"):
        return ("Failed", "The blocker check could not read the task board, so it cannot say what is blocked.",
                {"open": [], "controlFailed": True})
    # An approved build waiting its turn in the build lane (20 Nov 2026) is not a robot stuck: one is
    # built each morning, so it is counted on its own and is late only past BUILD_LATE_DAYS.
    # Only a build WAITING its turn leaves the list: one on a PR, a MERGE card or a rejection is shown
    # like any other wall (review, 20 Nov 2026).
    builds = [w for w in walls if findings_rules.queued_build_wall(w)]
    walls = [w for w in walls if w not in builds]
    late_builds = [w for w in builds if build_lane_days(w) is None or build_lane_days(w) >= BUILD_LATE_DAYS]
    stale = [w for w in stale if not findings_rules.queued_build_wall(w)] + late_builds
    signin = sorted({w["subject"] for w in walls if w["kind"] == "SIGN-IN"})
    sites = sorted({w["subject"] for w in walls if w["kind"] == "SITE"})
    kevin = [w for w in walls if w["kind"] == "KEVIN"]
    # A TOOL wall says who can clear it (Kevin, 7 Oct 2026). Until then all 19 read "waiting on
    # the daily robot fix" while no fixer could reach the protected files their fixes needed.
    tools = [w for w in walls if w["kind"] == "TOOL"]
    merge_wait = [w for w in tools if tool_state(w) == "merge-card"]
    merging = [w for w in tools if tool_state(w) == "merge-approved"]
    # Approved, but the robot stopped after RED_MAX failed runs (14 Nov 2026): a fix is needed, so
    # never "being merged by the robot".
    stopped = [w for w in tools if tool_state(w) == "merge-stopped"]
    build = [w for w in tools if tool_state(w) in NO_FIXER_STATES]
    unclaimed = [w for w in tools if tool_state(w) == "unclaimed"]
    open_pr = [w for w in tools if tool_state(w) == "pending"]
    # A wall the sweep could not judge is a failed check, never "the daily robot fix" (review).
    unknown = [w for w in tools if tool_state(w) == "unknown"]
    errors += ["%s: %s" % (w["task"], w.get("tool") or "could not be judged") for w in unknown[:3]]
    # A finding moved to a task, or parked to a date (#784), is neither a fixer's job nor stuck.
    on_task = [w for w in tools if tool_state(w) == "tasked"]
    dated = [w for w in tools if tool_state(w) == "deferred-dated"]
    fixing = [w for w in tools if w not in merge_wait + merging + stopped + build + unclaimed + open_pr + unknown
              + on_task + dated]
    parts = []
    if signin:
        parts.append("sign the robot in to " + ", ".join(signin))
    if sites:
        parts.append("add " + ", ".join(sites) + " to the robot's list (Add a new site)")
    if kevin:
        parts.append("%s only you can do (%s)" % (_plural(len(kevin), "step"),
                                                   ", ".join(sorted({w["subject"] for w in kevin}))))
        turns = [w for w in kevin if w.get("turn")]
        if turns:
            # Kevin's turn (30 Sep 2026): the robot has the rest filled in and waits for his button.
            parts.append("%s ready for Your turn on the AI Agents page (your Mac)" % _plural(len(turns), "step"))
        lane = [w for w in kevin if w.get("yourStep")]
        if lane:
            parts.append("%s in your approval queue as Your step" % _plural(len(lane), "step"))
    if merge_wait:
        prs = sorted({(w.get("mergeCard") or {}).get("pr") for w in merge_wait} - {None})
        parts.append("%s waiting on a merge card in your approval queue (%s)"
                     % (_plural(len(merge_wait), "fix"), ", ".join("PR #%s" % p for p in prs) or "PR not named"))
    detail = ("Robots blocked on %s. For you: %s." % (_plural(len(walls), "task"), "; ".join(parts))
              if parts else ("Robots blocked on %s." % _plural(len(walls), "task") if walls else "No robot is blocked."))
    if build:
        # ONE SENTENCE PER CLASS, AND EACH NAMES ITS OWNER (finding
        # 20261008-auditor-797). Grouped by the state the sweep gave, because
        # "no fixer can reach it" has five causes and they are not one person's.
        by_state = {}
        for w in build:
            by_state.setdefault(tool_state(w), []).append(w)
        for state in sorted(by_state):
            group = by_state[state]
            paths = sorted({m.group(1) for w in group
                            for m in [PROTECTED_RE.search(str(w.get("tool") or ""))] if m})
            detail += " %s: no fixer can reach it%s — %s." % (
                _plural(len(group), "task"),
                (" (protected file: %s)" % ", ".join(paths)) if paths else "",
                NO_FIXER_OWNER.get(state, NO_FIXER_OWNER_FALLBACK))
    if unclaimed:
        ids = sorted({w.get("finding") for w in unclaimed if w.get("finding")})
        named = (" (%s%s)" % (", ".join(ids[:6]),
                              " and %d more" % (len(ids) - 6) if len(ids) > 6 else "")) if ids else ""
        detail += (" %s: no fixer has taken the fix in 3 days or more%s. The daily robot fix owns "
                   "it; nothing is needed from you." % (_plural(len(unclaimed), "task"), named))
    if open_pr:
        detail += " %s waiting on an open fix PR to merge." % _plural(len(open_pr), "task")
    if merging:
        detail += " %s approved by you and being merged by the robot." % _plural(len(merging), "fix")
    if stopped:
        prs = sorted({(w.get("mergeCard") or {}).get("pr") for w in stopped} - {None})
        # Walls are tasks, not merges: three tasks can wait on two stopped cards. Each card says what
        # it stopped on and whether its stop finding is filed, from the sweep's mergeStop (read off
        # merge-approved.py's attempts record), never more (review of PR 937, finding 16): a stop on
        # an error kind ran no failing test, and a finding not yet filed is not "filed".
        facts = {}
        for w in stopped:
            pr = (w.get("mergeCard") or {}).get("pr")
            if pr is not None and pr not in facts:
                facts[pr] = w.get("mergeStop") if isinstance(w.get("mergeStop"), dict) else {}
        named = ["PR #%s%s" % (p, (": " + facts[p]["words"]) if facts.get(p, {}).get("words") else "") for p in prs]
        unfiled = ["PR #%s" % p for p in prs if facts.get(p) and not facts[p].get("finding")]
        unknown = [p for p in prs if not facts.get(p)]
        detail += (" %s waiting on %s you approved that the robot stopped retrying and need%s a fix (%s)."
                   % (_plural(len(stopped), "task"), _plural(len(prs), "merge") if prs else "a merge",
                      "s" if len(prs) <= 1 else "", "; ".join(named) or "PR not named"))
        if prs and not unfiled and not unknown:
            detail += " The robot filed a stop finding for each, for the daily robot fix."
        elif unfiled:
            detail += " The stop finding for %s is not filed yet; the next merge run files it." % ", ".join(unfiled)
    if on_task:
        detail += " %s waiting on the task its fix was moved to." % _plural(len(on_task), "task")
    if dated:
        detail += " %s waiting on a fix parked to a date; it comes back by itself." % _plural(len(dated), "task")
    if fixing:
        detail += " %s waiting on the daily robot fix." % _plural(len(fixing), "task")
    if builds:
        detail += (" %s you approved wait%s in the build lane, one built each morning."
                   % (_plural(len(builds), "build"), "s" if len(builds) == 1 else ""))
    if late_builds:
        detail += (" %s waited %d days or more in the build lane: the morning build slot is not keeping up."
                   % (_plural(len(late_builds), "approved build"), BUILD_LATE_DAYS))
    stale_walls = [w for w in stale if w not in late_builds]
    if stale_walls:
        detail += " %s blocked 3 days or more." % _plural(len(stale_walls), "task")
    if closed:
        detail += " %s CLOSED while still blocked in the last 14 days: %s." % (
            _plural(len(closed), "task"), "; ".join(c["name"][:60] for c in closed[:3]))
    if r.get("woken"):
        detail += " %s woken this sweep because the fix landed." % _plural(len(r["woken"]), "task")
    if errors:
        detail += " The sweep could not read: " + "; ".join(e[:120] for e in errors) + "."
    status = "Failed" if (stale or closed or errors) else "Worked"
    slim = []
    # A KEVIN wall with its step leads and the list holds 80 (review, 7 Oct 2026): the page's Your
    # step card and Your turn button read this list, so a step cut off at 40 had no button.
    ordered = sorted(walls, key=lambda w: 0 if (w.get("kind") == "KEVIN" and (w.get("step") or w.get("turn"))) else 1)
    for w in ordered[:WALLS_CAP]:
        s = {k: w.get(k) for k in ("task", "name", "agent", "kind", "subject", "fix", "days", "findingStatus", "turn")}
        if w["kind"] == "KEVIN":
            # The page shows the step on his Your step card, with Your turn when a plan exists.
            s.update(step=w.get("step") or w.get("why") or "", yourStep=bool(w.get("yourStep")),
                     turn=bool(w.get("turn")))
            if w.get("doneSaid"):
                s["doneSaid"] = w["doneSaid"]
            # A plan the sweep refused: the page shows no Your turn for it (8 Oct 2026).
            if w.get("planProblem"):
                s["planProblem"] = str(w["planProblem"])[:300]
        if w["kind"] == "TOOL":
            s.update(toolState=tool_state(w), tool=w.get("tool") or "", mergeCard=w.get("mergeCard"))
            if w.get("tool"):
                s["fix"] = w["tool"]
        slim.append(s)
    kinds = {}
    for w in walls:
        kinds[w.get("kind")] = kinds.get(w.get("kind"), 0) + 1
    # openCount and byKind cover every wall: "open" is capped at WALLS_CAP for the page.
    return status, detail, {"open": slim, "openCount": len(walls), "byKind": kinds, "buildsQueued": len(builds),
                            "stale": len(stale), "closedWhileBlocked": closed[:10],
                            "woken": len(r.get("woken") or []),
                            "noFixer": len(build), "unclaimed": len(unclaimed), "openPr": len(open_pr),
                            "mergeCard": len(merge_wait), "merging": len(merging), "mergeStopped": len(stopped),
                            "dailyFix": len(fixing)}


def blockers_row(now, path=BLOCKERS_FILE):
    stamp = now.strftime("%Y-%m-%dT%H:%M:%S.000Z")
    row = {"key": BLOCKERS_KEY, "kind": "report", "label": "Robots blocked", "lastRun": stamp}
    try:
        age_min = (now.timestamp() - os.path.getmtime(path)) / 60
        with open(path, encoding="utf-8") as fh:
            r = json.load(fh)
    except Exception as exc:  # noqa: BLE001 — the row must say WHY, whatever went wrong
        return dict(row, status="Failed",
                    detail="The blocker sweep's report could not be read: %s" % str(exc)[:200])
    if age_min > BLOCKERS_STALE_MIN:
        return dict(row, status="Failed",
                    detail="The blocker sweep has not run for %d hours. It runs every 30 minutes with the "
                           "hand-back poll, so the poll has stopped too." % int(age_min // 60))
    status, detail, payload = blockers_summary(r)
    # When the sweep ran: every wall listed existed then. The Robot sign-ins panel uses it to
    # tell a wall Kevin has since signed in to from one raised after (25 Sep 2026); the file's
    # own time is exact, where a wall's age in days is rounded to 0.1 (144 minutes).
    # Since 8 Oct 2026 the sweep stamps when it READ the board (readAt): a card written while it ran
    # was not seen by it, and the page's Your turn test must not think it was. The file's own time
    # stands in for a report from before then.
    payload = dict(payload, sweptAt=r.get("readAt") or datetime.fromtimestamp(os.path.getmtime(path), timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"))
    out = dict(row, status=status, detail=detail, payload=json.dumps(payload))
    if status == "Worked":
        out["lastWorked"] = stamp
    return out


_LH = {}


def loop_health_module():
    """scripts/loop-health.py, loaded once per process: the report and the AI team verdict read
    its rules from the same copy (one dispatcher load, one ledger)."""
    if "m" not in _LH:
        spec = importlib.util.spec_from_file_location("loop_health", os.path.join(HERE, "loop-health.py"))
        lh = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(lh)
        _LH["m"] = lh
    return _LH["m"]


def loop_health_report():
    """(report, None) from scripts/loop-health.py, or (None, error text). Run once per refresh
    and shared by the loop-health, ai-team-health and ai-team-verdict rows."""
    try:
        return loop_health_module().report(), None
    except Exception as exc:  # noqa: BLE001 — the row must say WHY, whatever went wrong
        return None, str(exc)[:300]


LOOP_HEALTH_ROWS_MAX = 150   # ~300 characters a row, so ~45,000: inside a long-text cell's 100,000


def loop_health_row(now, res=None, err=None):
    """The loop-health report as one row; a failed control is a Failed row, never a blank."""
    if res is None and err is None:
        res, err = loop_health_report()
    if err is not None:
        return {"key": "loop-health", "kind": "report", "label": "Tasks not moving", "status": "Failed",
                "detail": "The not-moving check could not run: %s" % err,
                "lastRun": now.strftime("%Y-%m-%dT%H:%M:%S.000Z")}   # payload and lastWorked left as they were
    stalled = res.get("stalled") or []
    # Every row, up to a payload guard (14 Oct 2026). The cap was 40, and on 14 Oct the list
    # was 48: eight tasks the Agent Work card counted as stuck were on no list a person could
    # read (review of PR #782). A cut list now says how many it left out.
    slim = [{"name": s.get("name", "")[:90], "why": s.get("why", "")[:160], "days": s.get("days"),
             "rule": s.get("rule"), "lane": s.get("lane")}
            for s in stalled][:LOOP_HEALTH_ROWS_MAX]
    cut = len(stalled) - len(slim)
    lanes = res.get("lanes") or {}
    return {"key": "loop-health", "kind": "report", "label": "Tasks not moving", "status": "Worked",
            "detail": "%d not moving, %d need Kevin, %d done in the last 7 days (%d tasks read).%s" % (
                len(stalled), len(res.get("needsYou") or []), len(res.get("done") or []),
                (res.get("control") or {}).get("tasksRead", 0),
                " The list shows the first %d; %d more are not shown." % (len(slim), cut) if cut else ""),
            "payload": json.dumps({"stalled": slim, "needsYou": len(res.get("needsYou") or []),
                                   "done7d": len(res.get("done") or []), "lanes": lanes}),
            "lastRun": now.strftime("%Y-%m-%dT%H:%M:%S.000Z"), "lastWorked": now.strftime("%Y-%m-%dT%H:%M:%S.000Z")}


# ─── AI team health (Kevin, 9 Oct 2026) ───────────────────────────────
# The Leadership Dashboard's AI Team section reads this row: agent work in versus out,
# the defect queue in versus out, and the fix-of-a-fix rate (brain Decisions/2026-10-09:
# "Judge by one number"). The bottleneck card reads the agent-blockers row above.
# Defects and rework read local files and git, so they are recomputed at most once an
# hour (this writer runs every 10 minutes) and carried in a cache between runs.
AI_TEAM_KEY = "ai-team-health"
AI_TEAM_CACHE = os.path.join(LOGS, "ai-team-health-cache.json")
AI_TEAM_CACHE_MIN = 60
AI_TEAM_CACHE_SHAPE = 4    # 15 Oct 2026: defects carry openWeekAgo / codeWeekAgo (the verdict panel)
REWORK_DAYS = 14
REWORK_BASELINE_PCT = 32   # 36 of 111 fixes, 30 days to 28 Sep 2026 (rework-rate.py)


def _within(ts, now, days):
    t = parse_ts(ts)
    if t and t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    return bool(t) and (now - t) <= timedelta(days=days)


def fixed_times(ops):
    """When each finding last became fixed: a `land` op (its PR merged) or a `close` op with
    outcome fixed (closed against a commit). The folded state keeps no time for the second,
    so the raw log is read; counting `landed_at` alone missed 9 of 23 fixes in the week to
    9 Oct 2026 (review finding)."""
    out = {}
    for rec in ops:
        if rec.get("op") == "land" or (rec.get("op") == "close" and rec.get("outcome") == "fixed"):
            out[rec.get("id")] = rec.get("ts")
    return out


def defect_counts(state, now, ops=(), refused=None):
    """The defect queue from findings.py's folded state: open now (its BACKLOG), filed and
    fixed in the last 7 days. A rejected finding carries no close time, so it is not
    counted as out; fixed means landed in a merged PR or closed against a commit.

    WHAT THE CARD IS (Kevin, 14 Oct 2026). The card read "230 open" when about a fifth were
    one problem filed again, 62 were matters no code fix can close, and 245 refusals sat in an
    overflow log no number counted. So: open counts each problem ONCE (a merged repeat is
    `duplicate`, never open), split into code and not code, and every refusal the cap made
    that nobody has sorted is counted as refused-unread. A repeat is neither filed nor fixed
    in its own right: its survivor is the one problem."""
    items = list(state.items())
    when_fixed = fixed_times(ops)
    repeat = lambda f: bool(f.get("duplicate_root") or f.get("status") == "duplicate")  # noqa: E731
    live = [f for _, f in items if f.get("status") in ("open", "claimed", "pending")]
    out = {"open": len(live),
           "code": sum(1 for f in live if f.get("touches_code")),
           "notCode": sum(1 for f in live if not f.get("touches_code")),
           "filed7d": sum(1 for _, f in items if not repeat(f) and _within(f.get("ts"), now, 7)),
           "fixed7d": sum(1 for fid, f in items if f.get("status") == "fixed" and not repeat(f)
                          and _within(when_fixed.get(fid) or f.get("landed_at"), now, 7)),
           "repeats": sum(1 for _, f in items if repeat(f)),
           "toTasks7d": sum(1 for _, f in items if f.get("status") == "tasked" and not repeat(f)
                            and _within(f.get("closed_at"), now, 7))}
    # REFUSED is findings.py's own count (refused_unread: distinct refusals, the same problem
    # refused twice is one), passed in as {"unread", "error", "last7d"}. A log that could not be
    # read is said as such: unread None plus the error, never a number (review of PR #784).
    if refused is not None:
        out["refusedUnread"] = None if refused.get("error") else refused.get("unread")
        out["refused7d"] = None if refused.get("error") else refused.get("last7d")
        if refused.get("error"):
            out["refusedError"] = str(refused["error"])[:160]
    return out


def refused_summary(fm, rows, now):
    """The overflow log as defect_counts takes it, through findings.py's own helpers."""
    unread, err = fm.refused_unread(rows)
    last7d = None if err else len({fm.refusal_key(r) for r in rows if _within(r.get("ts"), now, 7)})
    return {"unread": unread, "error": err, "last7d": last7d}


def rework_counts(r):
    """The fix-of-a-fix share from rework-rate.py --json. Zero fixes is not 0%: it is None."""
    fixes = int(r.get("fixes") or 0)
    fof = int(r.get("fix_of_fix") or 0)
    return {"days": r.get("days", REWORK_DAYS), "fixes": fixes, "fixOfFix": fof,
            "pct": round(100.0 * fof / fixes) if fixes else None, "baselinePct": REWORK_BASELINE_PCT}


def _fold_as_of(fm, ops, when):
    """findings.py's own fold (current_state) over the log cut at `when`. An op with no
    readable time is left out of the past (it cannot be shown to be older)."""
    def older(rec):
        t = parse_ts(rec.get("ts"))
        if t and t.tzinfo is None:
            t = t.replace(tzinfo=timezone.utc)
        return bool(t) and t <= when
    past = [r for r in ops if older(r)]
    keep = fm.read_all
    fm.read_all = lambda: past
    try:
        return fm.current_state(today=when.astimezone(LONDON).date().isoformat())
    finally:
        fm.read_all = keep


def defects_as_of(fm, ops, when, today=None):
    """{"open", "code"} a week ago ON TODAY'S RULES (15 Oct 2026; reviews of PR #790): each
    finding open at `when` counted as its current survivor, once (a repeat merged since counts as
    the report that now carries it), with today's code / not-code tag. Folding the past with its own rules counted 150
    where today's rules count 127, so the "No bugs or errors" line read a rise as smaller than
    it was. `today` is the current fold (current_state); left out, it is folded from `ops`."""
    if today is None:
        keep = fm.read_all
        fm.read_all = lambda: list(ops)
        try:
            today = fm.current_state()
        finally:
            fm.read_all = keep
    then = _fold_as_of(fm, ops, when)
    # Each finding open then is counted as the problem it is TODAY: its current survivor, once
    # (review 2 of PR #790). Leaving out findings since merged into a newer report dropped 8 that
    # were open a week ago, and overstated the rise.
    survivors = {}
    for fid, f in then.items():
        if f.get("status") not in ("open", "claimed", "pending"):
            continue
        cur = today.get(fid) or f
        root = cur.get("duplicate_root") if (cur.get("duplicate_root") or cur.get("status") == "duplicate") else fid
        root = root if root in today else fid
        survivors[root] = bool((today.get(root) or cur).get("touches_code"))
    return {"open": len(survivors), "code": sum(1 for v in survivors.values() if v)}


def _measure_defects_and_rework(now):
    spec = importlib.util.spec_from_file_location("findings", os.path.join(HERE, "findings.py"))
    fm = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fm)
    ops = fm.read_all()
    state = fm.current_state()
    defects = defect_counts(state, now, ops, refused_summary(fm, fm.overflow_state(ops), now))
    # A week ago, on today's rules (the AI team verdict's "No bugs or errors" line).
    # A failure here is said in the payload, never a number.
    try:
        ago = defects_as_of(fm, ops, now - timedelta(days=7), today=state)
        defects["openWeekAgo"], defects["codeWeekAgo"] = ago["open"], ago["code"]
    except Exception as exc:  # noqa: BLE001 — the panel says why it cannot judge the direction
        defects["weekAgoError"] = str(exc)[:160]
    # --no-fetch: this job is lock-exempt because it never touches the repo, so it reads
    # origin/main as the other jobs last fetched it (review finding, 9 Oct 2026).
    out = subprocess.run([sys.executable, os.path.join(HERE, "rework-rate.py"), "--days", str(REWORK_DAYS),
                          "--json", "--no-fetch"],
                         capture_output=True, text=True, timeout=300)
    if out.returncode != 0:
        raise RuntimeError("rework-rate.py exited %d: %s" % (out.returncode, (out.stderr or "")[-200:]))
    return defects, rework_counts(json.loads(out.stdout))


def _cached_measures(now, cache=AI_TEAM_CACHE, measure=_measure_defects_and_rework):
    try:
        with open(cache, encoding="utf-8") as fh:
            c = json.load(fh)
        t = parse_ts(c.get("computedAt"))
        # A cache written before the defects payload changed shape is not served: the card
        # would read the old numbers for up to an hour after the change ships.
        if t and (now - t) < timedelta(minutes=AI_TEAM_CACHE_MIN) and c.get("shape") == AI_TEAM_CACHE_SHAPE:
            return c["defects"], c["rework"], c["computedAt"]
    except (OSError, ValueError, KeyError):
        pass
    defects, rework = measure(now)
    stamp = now.strftime("%Y-%m-%dT%H:%M:%S.000Z")
    tmp = cache + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump({"computedAt": stamp, "shape": AI_TEAM_CACHE_SHAPE, "defects": defects, "rework": rework}, fh)
    os.replace(tmp, cache)   # atomic: a reader never sees a half-written cache
    return defects, rework, stamp


def ai_team_row(now, lh_res, lh_err, measures=None):
    """One row for the dashboard's AI Team section. Any part that cannot be read makes the
    row Failed with the reason; the page then shows the reason, never a zero."""
    stamp = now.strftime("%Y-%m-%dT%H:%M:%S.000Z")
    row = {"key": AI_TEAM_KEY, "kind": "report", "label": "AI team health", "lastRun": stamp}
    if lh_err is not None or not lh_res:
        return dict(row, status="Failed", detail="Agent work could not be read: %s" % (lh_err or "no report"))
    flow = lh_res.get("flow") or {}
    split = lh_res.get("agentWork")
    if not isinstance(split, dict):
        return dict(row, status="Failed", detail="loop-health.py returned no agent work split.")
    # `open` stays for a page still running the code from before 14 Oct 2026. notMoving is
    # stuck AGENT work only, never the whole stalled list (loop-health.py agent_work).
    work = {"open": flow.get("agentOpen"), "notMoving": split.get("notMoving"),
            "created7d": flow.get("agentCreated7d"), "done7d": flow.get("agentDone7d")}
    for k in ("live", "approval", "waitingReply", "scheduled", "other", "replyOverdue", "replyWindowDays", "held",
              "heldCheck", "waitCheck", "ledgerSkipped", "openCheck", "splitCheck"):
        work[k] = split.get(k)
    if work["open"] is None or work["created7d"] is None or work["notMoving"] is None:
        return dict(row, status="Failed", detail="loop-health.py returned no agent flow counts.")
    try:
        defects, rework, measured = (measures or _cached_measures)(now)
    except Exception as exc:  # noqa: BLE001 — the row must say WHY, whatever went wrong
        return dict(row, status="Failed", detail="The defect queue or the rework rate could not be read: %s" % str(exc)[:300])
    pct = rework.get("pct")
    if work["live"] is None:
        opened = "%d open (not split: %s)" % (work["open"], work["splitCheck"] or "no split")
    else:
        opened = "%d live, %d waiting for approval, %d waiting on a reply, %d scheduled%s (%d open)" % (
            work["live"], work["approval"], work["waitingReply"], work["scheduled"],
            ", %d on no board" % work["other"] if work["other"] else "", work["open"])
        if work["waitCheck"]:
            opened += " (waiting read from the notes only: %s)" % work["waitCheck"]
        if work["ledgerSkipped"]:
            opened += " (%d unreadable carry-out ledger line(s) skipped)" % work["ledgerSkipped"]
    if work["openCheck"]:
        opened += " (%s)" % work["openCheck"]
    stuck = "%d stuck" % work["notMoving"] + (
        ", %d of them waiting on a reply too long" % work["replyOverdue"] if work["replyOverdue"] else "") + (
        " (held tasks not checked: %s)" % work["heldCheck"] if work["heldCheck"] else "")
    # The split and the refusals arrived on 14 Oct 2026; a measure without them reads as before.
    split = ("" if defects.get("code") is None else
             " (%d code, %d not code)" % (defects["code"], defects.get("notCode") or 0))
    refused = (", the cap's overflow log could not be read (%s)" % defects["refusedError"]
               if defects.get("refusedError") else
               "" if defects.get("refusedUnread") is None else
               ", %d refused by the cap and unread" % defects["refusedUnread"])
    detail = ("Agent work: %s, %s, %d in and %d done in 7 days. Defects: %d open%s%s, %d filed and "
              "%d fixed in 7 days. Fix of a fix: %s over %d days (baseline %d%%)." % (
                  opened, stuck, work["created7d"], work["done7d"],
                  defects["open"], split, refused, defects["filed7d"], defects["fixed7d"],
                  ("%d%% (%d of %d fixes)" % (pct, rework["fixOfFix"], rework["fixes"])) if pct is not None else "no fixes",
                  rework["days"], rework["baselinePct"]))
    payload = {"work": work, "defects": defects, "rework": rework, "measuredAt": measured}
    return dict(row, status="Worked", detail=detail, payload=json.dumps(payload), lastWorked=stamp)


# ─── robot sign-ins (25 Sep 2026) ─────────────────────────────────────
# Kevin: "Where is the signing section now? Ultimately it probably needs to be on
# my Operations Director app, in the AI agent section." The sign-in itself stays
# in the Robot sign-in app on the Mac (the robots' browser lives there); this
# row tells the AI Agents page which sign-ins are live, which need him and when
# each was last checked, so the Approvals tab can show all of them at once and
# not only the ones a stuck task happens to name.
#
# Every state comes from something that LOOKED, newest wins:
#   the 06:40 keep-alive (session-keepalive/status.json), the robot's own
#   session checks (agent-browser runs.jsonl, cmd "session"), and for a site
#   held in its own profile (the Utilita flats) the hourly meter read.
# A sign-in window Kevin closed after the last look reads "you-signed-in": he
# did the step, but no robot has confirmed it yet, and green would claim more.
# A site that keeps reading signed out after his sign-ins reads "on-demand", as
# a short login does (2 Oct 2026, the rule is signin_hold.py's): the daily check
# has stopped asking for it, so a red "Signed out" here would keep asking.
SIGNIN_KEY = "robot-signins"
KEEPALIVE_STATUS = os.path.join(LOGS, "session-keepalive", "status.json")
BROWSER_LEDGER = os.path.join(LOGS, "agent-browser", "runs.jsonl")
UTILITA_READINGS = os.path.join(LOGS, "utilita-balance", "readings.jsonl")
UTILITA_ACCOUNTS = os.path.expanduser("~/.config/od/utilita_accounts.json")
LEDGER_TAIL_BYTES = 2_000_000          # the ledger grows forever; weeks of runs fit in this


def _node():
    import glob
    import shutil
    node = (os.environ.get("AGENT_NODE_BIN") or shutil.which("node")
            or (sorted(glob.glob(os.path.expanduser("~/.nvm/versions/node/*/bin/node"))) or [None])[-1])
    if not node:
        raise RuntimeError("node not found: no AGENT_NODE_BIN, not on PATH, no nvm install")
    return node


def _browser(*args):
    """agent-browser.js from THIS checkout, so the list is the one the app shows."""
    import subprocess
    r = subprocess.run([_node(), os.path.join(HERE, "agent-browser.js")] + list(args),
                       capture_output=True, text=True, timeout=60)
    if r.returncode != 0:
        raise RuntimeError("agent-browser.js %s exited %s: %s" % (args[0], r.returncode, (r.stderr or "").strip()[:200]))
    return r


def _tail_jsonl(path, max_bytes=LEDGER_TAIL_BYTES):
    """The last max_bytes of a JSONL file as dicts. A missing file is an empty list."""
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            fh.seek(max(0, size - max_bytes))
            raw = fh.read().decode("utf-8", "replace")
    except FileNotFoundError:
        return []
    lines = raw.splitlines()
    if size > max_bytes and lines:
        lines = lines[1:]                  # the first line was cut part way
    out = []
    for ln in lines:
        try:
            out.append(json.loads(ln))
        except ValueError:
            continue
    return out


def load_signin_sources():
    """Everything signin_payload needs, read from disk. Raises when a source that must exist cannot be read."""
    r = _browser("signin-list")
    targets = []
    for ln in r.stdout.splitlines():
        parts = [p.strip() for p in ln.split(" | ")]
        if len(parts) == 4:
            targets.append({"label": parts[0], "host": parts[1], "url": parts[2], "profile": parts[3]})
    skipped = [ln[len("SKIPPED: "):] for ln in (r.stderr or "").splitlines() if ln.startswith("SKIPPED: ")]
    sites = json.loads(_browser("sites").stdout)
    try:
        with open(KEEPALIVE_STATUS, encoding="utf-8") as fh:
            keepalive = json.load(fh)
    except FileNotFoundError:
        keepalive = {}
    try:
        with open(UTILITA_ACCOUNTS, encoding="utf-8") as fh:
            accounts = json.load(fh).get("accounts") or []
    except FileNotFoundError:
        accounts = []
    return {"targets": targets, "skipped": skipped, "sites": sites, "keepalive": keepalive,
            "ledger": _tail_jsonl(BROWSER_LEDGER), "signinHistory": signin_hold.load_events(BROWSER_LEDGER),
            "readings": _tail_jsonl(UTILITA_READINGS, 400_000),
            "accounts": [{"label": a.get("label"), "profile": a.get("profile")} for a in accounts]}


def _utc(ts, naive_is_london=False):
    """An ISO time as an aware UTC datetime, or None. The meter log writes London time with no offset."""
    if not ts:
        return None
    try:
        d = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
    except ValueError:
        return None
    if d.tzinfo is None:
        d = d.replace(tzinfo=LONDON if naive_is_london else timezone.utc)
    return d.astimezone(timezone.utc)


def _iso(d):
    return d.strftime("%Y-%m-%dT%H:%M:%S.000Z") if d else None


NOTHING_NEEDS_IT = "nothing needs it"        # the panel line's `how`; os/agents/index.html words it for Kevin


NEEDED_FRESH_HOURS = 26                     # one daily run, and a late one


def nothing_needs(now, keep, host, profile):
    """True only when the keep-alive's report RECORDED that nothing uses this sign-in (1 Dec 2026). The
    panel said "28 sign-ins need you" on a day two did: every signed-out site counted, the rule Kevin
    ended for cards on 7 Oct. A row that was never looked at, a report with no such field (Utilita's
    flats have an hourly reader and no row here) or an old report says nothing, so the site still counts.
    A task that stops on a hidden one raises its own card and wall, which the page lists by itself."""
    at = _utc(keep.get("at"))
    if not at or now - at > timedelta(hours=NEEDED_FRESH_HOURS):
        return False
    key = host if profile == "default" else "%s (%s)" % (host, profile)
    return ((keep.get("sites") or {}).get(key) or {}).get("needed") is False


def signin_payload(now, src):
    """The panel's list, pure: one line per sign-in with its state, when and how it was known."""
    sites = src.get("sites") or {}
    keep = src.get("keepalive") or {}
    keep_at = _utc(keep.get("at"))
    keep_sites = keep.get("sites") or {}
    ledger = src.get("ledger") or []
    # The whole ledger's sign-ins and checks (signin_hold.load_events), never the tail above.
    history = src.get("signinHistory") or []
    profile_of = {a["label"]: a["profile"] for a in (src.get("accounts") or []) if a.get("label") and a.get("profile")}
    last_read = {}
    for rd in src.get("readings") or []:
        # Only a read that answers the question counts: "could not open the page"
        # says nothing about the login, and ranking it newest wiped a good read
        # an hour old and put a Sign in button on a live flat (review, 25 Sep 2026).
        if not (rd.get("ok") or rd.get("problem") == "SIGN-IN NEEDED" or str(rd.get("problem") or "").startswith("BOT CHECK")):
            continue
        prof = profile_of.get(rd.get("label"))
        at = _utc(rd.get("at"), naive_is_london=True)
        if prof and at and (prof not in last_read or at >= last_read[prof][0]):
            last_read[prof] = (at, rd)
    lines = []
    for t in src.get("targets") or []:
        host, profile = t["host"], t["profile"]
        try:
            url_host = urllib.parse.urlsplit(t["url"]).hostname or ""
        except ValueError:
            url_host = ""
        entry = sites.get(host) or {}
        seen = []                                           # (at, signedIn, how)
        if profile == "default":
            ks = keep_sites.get(host) or {}
            if keep_at and ks.get("state") in ("signed-in", "unproven", "signed-out", "bot-check"):
                seen.append((keep_at, ks["state"], "06:40 check"))
            for e in ledger:
                if e.get("cmd") == "session" and e.get("site") == host and (e.get("profile") or "default") == "default" \
                        and isinstance(e.get("signedIn"), bool):
                    at = _utc(e.get("at"))
                    if at:
                        # A bot check is its own state: the site stops the robot and a
                        # sign-in button would not help (review, 25 Sep 2026).
                        seen.append((at, "bot-check" if e.get("botCheck") else
                                     ("signed-out" if not e["signedIn"] else "unproven" if e.get("unproven") else "signed-in"),
                                     "robot check"))
        else:
            if profile in last_read:
                at, rd = last_read[profile]
                seen.append((at, "signed-in" if rd.get("ok") else
                             "bot-check" if str(rd.get("problem") or "").startswith("BOT CHECK") else "signed-out", "hourly read"))
            # The robot's own checks on that profile (18 Nov 2026): the 06:40 keep-alive checks the
            # podcast upload's `spotify` profile, and the sweep walks a walled profile's door. Without
            # this a profile with no hourly read showed "not checked yet" whatever the checks found.
            for e in ledger:
                if e.get("cmd") == "session" and e.get("site") == host and (e.get("profile") or "default") == profile \
                        and isinstance(e.get("signedIn"), bool):
                    at = _utc(e.get("at"))
                    if at:
                        seen.append((at, "bot-check" if e.get("botCheck") else
                                     ("signed-out" if not e["signedIn"] else "unproven" if e.get("unproven") else "signed-in"),
                                     "robot check"))
        last = max(seen, key=lambda s: s[0]) if seen else None
        # Kevin's own sign-in, if it came after the last look.
        mine = [_utc(e.get("at")) for e in ledger
                if e.get("cmd") == "login" and (e.get("profile") or "default") == profile
                and e.get("host") in (host, url_host)]
        mine = max([m for m in mine if m], default=None)
        if profile == "default" and entry.get("shortSession"):
            state, at, how = "on-demand", (last[0] if last else None), "short login"
        elif mine and (not last or mine > last[0]):
            state, at, how = "you-signed-in", mine, "you signed in"
        elif last and last[1] == "signed-out" and profile == "default" \
                and signin_hold.unheld_signins(history, host, url_host):
            state, at, how = "on-demand", last[0], signin_hold.WHY
        elif last and last[1] == "signed-out" and nothing_needs(now, keep, host, profile):
            state, at, how = "on-demand", last[0], NOTHING_NEEDS_IT
        elif last:
            state, at, how = last[1], last[0], last[2]
        else:
            state, at, how = "unchecked", None, "not checked yet"
        lines.append({"label": t["label"], "host": host, "url": t["url"], "profile": profile,
                      "state": state, "at": _iso(at), "how": how})
    unlisted = sorted({(v.get("label") or h) for h, v in sites.items()
                       if isinstance(v, dict) and v.get("login") and not v.get("loginUrl") and not v.get("profiles")})
    return {"asOf": _iso(now), "lines": lines, "unlisted": unlisted, "skipped": src.get("skipped") or []}


def robot_signins_row(now, src=None):
    """The sign-in list as one REPORT row. A source that cannot be read, or an empty list, is a Failed row saying why."""
    stamp = _iso(now)
    row = {"key": SIGNIN_KEY, "kind": "report", "label": "Robot sign-ins", "lastRun": stamp}
    try:
        payload = signin_payload(now, src if src is not None else load_signin_sources())
    except Exception as exc:  # noqa: BLE001 — the row must say WHY, whatever went wrong
        return dict(row, status="Failed", detail="Could not read the robot's sign-ins: %s" % str(exc)[:300])
    lines = payload["lines"]
    if not lines:
        # The control: the list has held 22 sign-ins since 25 Sep 2026, so none at all is a broken read.
        return dict(row, status="Failed", detail="The robot's sign-in list came back empty. The list could not be read.")
    by = {}
    for ln in lines:
        by.setdefault(ln["state"], []).append(ln["label"])
    out = by.get("signed-out", [])
    detail = "%d sign-ins: %d signed in, %d signed out%s" % (
        len(lines), len(by.get("signed-in", [])), len(out), (" (%s)" % ", ".join(out[:6])) if out else "")
    if by.get("on-demand"):
        detail += ", %d sign in when needed" % len(by["on-demand"])
    if by.get("you-signed-in"):
        detail += ", %d signed in by you and not re-checked yet" % len(by["you-signed-in"])
    if by.get("unproven"):
        # An empty browser reads the same on these (1 Dec 2026): not signed in, not signed out, not known.
        detail += ", %d cannot be told from the page" % len(by["unproven"])
    if by.get("unchecked"):
        detail += ", %d not checked yet" % len(by["unchecked"])
    if by.get("bot-check"):
        n = len(by["bot-check"])
        detail += ", %d %s the robot with a bot check (%s)" % (n, "stops" if n == 1 else "stop", ", ".join(by["bot-check"][:4]))
    return dict(row, status="Worked", lastWorked=stamp, payload=json.dumps(payload), detail=detail + ".")


# ─── Airtable ─────────────────────────────────────────────────────────
def pat():
    with open(os.path.expanduser("~/.config/od/airtable_pat")) as fh:
        return fh.read().strip()


def _request(method, path, body=None):
    req = urllib.request.Request("https://api.airtable.com/v0/%s/%s" % (BASE, path), method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": "Bearer " + pat(), "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode())


def existing_rows():
    out, offset = {}, ""
    while True:
        q = {"returnFieldsByFieldId": "true", "pageSize": "100", "fields[]": ES["key"]}
        if offset:
            q["offset"] = offset
        d = _request("GET", TABLE + "?" + urllib.parse.urlencode(q))
        for r in d.get("records", []):
            out[(r.get("fields") or {}).get(ES["key"], "")] = r["id"]
        offset = d.get("offset")
        if not offset:
            return out


def to_fields(row, now):
    f = {ES["key"]: row["key"], ES["kind"]: row["kind"], ES["status"]: row["status"],
         ES["detail"]: row.get("detail", ""), ES["updated"]: now.strftime("%Y-%m-%dT%H:%M:%S.000Z")}
    for k in ("label", "schedule", "payload"):
        if row.get(k) is not None:
            f[ES[k]] = row[k]
    for k in ("lastRun", "lastWorked", "nextDue"):
        if k in row:
            f[ES[k]] = row.get(k)
    for k in ("runs24h", "fails24h"):
        if k in row:
            f[ES[k]] = int(row[k])
    return f


def upsert(rows, now, dry_run=False):
    have = {} if dry_run else existing_rows()
    creates, updates = [], []
    for row in rows:
        f = to_fields(row, now)
        rid = have.get(row["key"])
        (updates if rid else creates).append({"id": rid, "fields": f} if rid else {"fields": f})
    if dry_run:
        return {"create": len(creates), "update": len(updates)}
    gone = [k for k in have if k and k not in {r["key"] for r in rows} and k not in REPORT_ROWS_OWNED_ELSEWHERE]
    for k in gone:
        # nothing rewrites a gone row's counts again, so zero them or its last failure stays red for good
        updates.append({"id": have[k], "fields": {ES["status"]: "Idle", ES["nextDue"]: None,
                        ES["runs24h"]: 0, ES["fails24h"]: 0,
                        ES["detail"]: "No longer scheduled: this job is retired, parked or renamed in job-schedule.json.",
                        ES["updated"]: now.strftime("%Y-%m-%dT%H:%M:%S.000Z")}})
    for i in range(0, len(updates), 10):
        _request("PATCH", TABLE, {"records": updates[i:i + 10], "typecast": True})
    for i in range(0, len(creates), 10):
        _request("POST", TABLE, {"records": creates[i:i + 10], "typecast": True})
    return {"create": len(creates), "update": len(updates)}


# ─── A RED ROW RAISES ONE OWNED TASK (Kevin, 7 Oct 2026) ──────────────
#
# On 7 Oct 2026 the agent-blockers row had been red 9 days, and data-invariants
# and job-digest had not been green once in the week the board reads: the page
# said so every ten minutes and nobody owned it. A row Failed for 2 days or more
# now raises ONE task for the Builder agent, named "RED: <key> — <the first 60
# characters of its Detail>", and the row's Detail says which task. The task is
# found again by its "RED: <key> — " prefix over every open task, never by the
# whole name: the Detail (a job's last words) changes run to run, and an exact
# name would raise a twin on every change.
#
# How long a row has been red: since it last worked; when it has not worked
# inside the week read, since the oldest of its first run in that week, its last
# run and the first time this writer saw it red (red-since.json), because a job
# failing daily has a Last Run of today and would otherwise never age. A report
# row whose Detail names who acts on it (Kevin, Roy, "for you", the blocker
# sweep's own "Robots blocked on" line, owned by agent-dispatch.py) is owned
# already and raises nothing.
RED_DAYS = 2
RED_STATE = os.path.join(LOGS, "estate-status", "red-since.json")
RED_NAME_DETAIL = 60
# Runs in a row that make a failing job worth Kevin's line in the 09:00 brief. On 27 Nov 2026 padel-courts
# failed 27 in a row (12:30 to 19:15) and nothing reached him: RED_DAYS never sees a stall that clears
# overnight (task recVuqkVMZs5oOubT, approved 16 Dec 2026). One or two failed runs are a blip.
STREAK_MIN = 3
STREAK_KEY = "job-streaks"
STREAK_STATE = os.path.join(LOGS, "estate-status", "streak-filed.json")
ALLOWANCE_WORDS = "The Claude allowance ran out"     # how BLOCKED_MARKERS words an allowance stop
OWNER_NAMED_RE = re.compile(r"\b(?:for you|only you can|Kevin|Roy)\b|^Robots blocked on\b", re.I)
# Task field ids (js/config.js TASK_FIELDS).
TF = {"name": "fldgFjGBw6bTKJFCD", "status": "fldx4qCw17UfrKpaN", "dueDate": "fld7XP8w8kbxfETV4",
      "teamMember": "flduCtmQGpOA4eWaj", "description": "fldRGhBQViKZKtkQ6", "taskType": "fldZ2moDV2041Sobc"}
TASKS_TABLE = "tblqB8b22hKBL4PF1"


def dispatch_const(name, path=None):
    """A constant read from agent-dispatch.py's own source (never copied, never imported: that
    module is 10,000 lines). A missing one stops the red pass loudly."""
    import ast
    tree = ast.parse(open(path or os.path.join(HERE, "agent-dispatch.py")).read())
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(getattr(t, "id", "") == name for t in node.targets):
            return ast.literal_eval(node.value)
    raise RuntimeError("agent-dispatch.py no longer defines %s" % name)


def red_prefix(key):
    return "RED: %s — " % key


def red_task_name(key, detail):
    return (red_prefix(key) + " ".join(str(detail or "").split())[:RED_NAME_DETAIL]).rstrip()


def red_since(row, state):
    """(when the row turned red, from what) or (None, why not)."""
    lw = parse_ts(row.get("lastWorked"))
    if lw:
        ff = parse_ts(row.get("firstFail"))
        return (ff, "first failure since it last worked") if ff and ff > lw else (lw, "last worked")
    cands = [(parse_ts(row.get("firstRun")), "first run in the week read"),
             (parse_ts(row.get("lastRun")), "last run"),
             (parse_ts((state or {}).get(row.get("key"))), "first seen red by this writer")]
    cands = [c for c in cands if c[0]]
    return min(cands, key=lambda c: c[0]) if cands else (None, "no stamp")


def red_log_paths(key, logs_dir=LOGS):
    paths = [p for p in (os.path.join(logs_dir, key + ".last.log"), os.path.join(logs_dir, key, "runs.log"))
             if os.path.exists(p)]
    return paths + [os.path.join(logs_dir, "job-status.jsonl")]


def red_task_fields(row, since, src, days, builder, today, logs_dir=LOGS):
    detail = str(row.get("detail") or "").strip()
    desc = ("ESTATE STATUS ROW RED. Raised by scripts/estate-status.py under Kevin's rule of 7 Oct 2026: "
            "a row red for 2 days or more gets one owned task.\n\n"
            "Row: %s (%s). Failed since %s (%s), %d days.\n\nDetail, as the row reads now:\n%s\n\n"
            "Logs: %s\n\nDone when the row reads Worked again. Fix the cause, never the row, and complete "
            "this task with the run that went green as evidence. If the job should no longer run, say so "
            "and it is retired in scripts/job-schedule.json on Kevin's word."
            % (row["key"], row.get("kind") or "?", since.strftime("%d %b %Y %H:%M UTC"), src, days,
               detail or "(blank)", ", ".join(red_log_paths(row["key"], logs_dir))))
    return {TF["name"]: red_task_name(row["key"], detail), TF["status"]: "Today", TF["dueDate"]: today,
            TF["teamMember"]: [builder], TF["taskType"]: "Build", TF["description"]: desc[:95000]}


def red_rows_pass(rows, stored, now, state, open_tasks, create, builder, logs_dir=LOGS):
    """Raise one Builder task per row red RED_DAYS or more. `rows` are this refresh's rows (their
    Detail gains the task line in place); `stored` holds the table's rows by key, for the rows
    another script writes; `open_tasks()` lists every open task as (id, name) and `create(fields)`
    returns the new task id. Returns what happened and the next red-since state."""
    out = {"raised": [], "existing": [], "owned": [], "young": [], "errors": [], "patch": {}, "state": {}}
    computed = {r["key"]: r for r in rows}
    cands = list(rows) + [dict(s, key=k) for k, s in stored.items()
                          if k not in computed and k in REPORT_ROWS_OWNED_ELSEWHERE]
    red = [r for r in cands if r.get("status") == "Failed"]
    # Every red row's first-seen time, kept whatever happens below; a row no longer red drops out.
    for row in red:
        out["state"][row["key"]] = (state or {}).get(row["key"]) or now.strftime("%Y-%m-%dT%H:%M:%S.000Z")
    tasks = None
    for row in red:
        key = row["key"]
        detail = str(row.get("detail") or "")
        if row.get("kind") == "report" and OWNER_NAMED_RE.search(detail):
            out["owned"].append(key)
            continue
        since, src = red_since(row, out["state"])
        days = (now - since).total_seconds() / 86400 if since else 0
        if not since or days < RED_DAYS:
            out["young"].append(key)
            continue
        if tasks is None:
            try:
                tasks = open_tasks()
            except Exception as exc:  # noqa: BLE001 — a failed read raises nothing and says so
                out["errors"].append("open-task read failed: %s" % str(exc)[:200])
                return out
            if not tasks:
                # The control: hundreds of tasks are always open. Zero is a broken read, and a
                # create gated on a broken read is how twins are made.
                out["errors"].append("open-task read returned ZERO tasks: nothing raised")
                return out
        # The prefix without its trailing space: a row with a blank Detail is named "RED: <key> —".
        hit = next((t for t in tasks if str(t[1] or "").startswith(red_prefix(key).rstrip())), None)
        if hit:
            tid = hit[0]
            out["existing"].append({"key": key, "task": tid})
        else:
            try:
                tid = create(red_task_fields(row, since, src, int(days), builder,
                                             now.astimezone(LONDON).strftime("%Y-%m-%d"), logs_dir))
            except Exception as exc:  # noqa: BLE001
                out["errors"].append("%s: task create failed: %s" % (key, str(exc)[:200]))
                continue
            tasks.append((tid, red_task_name(key, detail)))
            out["raised"].append({"key": key, "task": tid, "days": round(days, 1), "since": src})
        line = "Builder task %s raised." % tid
        if ("task %s raised" % tid) not in detail:
            new = (detail.rstrip() + " " + line).strip()
            if key in computed:
                computed[key]["detail"] = new
            else:
                out["patch"][key] = new
    return out


def load_red_state(path=RED_STATE):
    try:
        with open(path) as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_red_state(state, path=RED_STATE):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(state, fh, indent=1, sort_keys=True)
    os.replace(tmp, path)


def stored_rows():
    """Every Estate Status row by key, with the fields the red pass reads (paginated, field ids)."""
    out, offset = {}, ""
    want = ("key", "kind", "status", "lastRun", "lastWorked", "detail")
    while True:
        q = [("returnFieldsByFieldId", "true"), ("pageSize", "100")] + [("fields[]", ES[k]) for k in want]
        if offset:
            q.append(("offset", offset))
        d = _request("GET", TABLE + "?" + urllib.parse.urlencode(q))
        for r in d.get("records", []):
            f = r.get("fields") or {}
            key = f.get(ES["key"], "")
            if key:
                out[key] = dict({k: f.get(ES[k]) for k in want}, id=r["id"])
        offset = d.get("offset")
        if not offset:
            return out


def open_task_names():
    """(id, name) of every open task, paginated. The red pass's exists-check."""
    out, offset = [], ""
    while True:
        q = [("pageSize", "100"), ("fields[]", "Task Name"),
             ("filterByFormula", "AND(NOT({Status}='Completed'), NOT({Status}='Cancelled'))")]
        if offset:
            q.append(("offset", offset))
        d = _request("GET", TASKS_TABLE + "?" + urllib.parse.urlencode(q))
        out += [(r["id"], (r.get("fields") or {}).get("Task Name", "")) for r in d.get("records", [])]
        offset = d.get("offset")
        if not offset:
            return out


def create_red_task(fields):
    """Through the one task gate. --force: two RED tasks share every word but the job key, and the
    gate's word pass would fold job-digest's into data-invariants'. The prefix check above is this
    task's duplicate gate instead (the same choice merge_card.py makes)."""
    import subprocess
    r = subprocess.run([sys.executable, os.path.join(HERE, "create-agent-task.py"), "create", "--force",
                        "--fields-json", json.dumps(fields)], capture_output=True, text=True, timeout=240)
    try:
        res = json.loads((r.stdout or "").strip().splitlines()[-1])
    except (ValueError, IndexError):
        res = {}
    if r.returncode != 0 or not str(res.get("taskId", "")).startswith("rec"):
        raise RuntimeError("create-agent-task.py exited %d: %s"
                           % (r.returncode, ((r.stderr or "") + (r.stdout or "")).strip()[-300:]))
    return res["taskId"]


def red_pass_live(rows, now):
    """The red pass against the live table, the live task board and the state file."""
    stored = stored_rows()
    red = red_rows_pass(rows, stored, now, load_red_state(), open_task_names, create_red_task,
                        dispatch_const("BUILDER_REC_ID"))
    save_red_state(red["state"])
    for key, detail in red["patch"].items():
        _request("PATCH", TABLE, {"records": [{"id": stored[key]["id"], "fields": {ES["detail"]: detail}}],
                                  "typecast": True})
    return red


def streak_findings_pass(rows, red, now, file=None, state_path=None):
    """One finding for the fixer per job in the job-streaks row, at most once a job a London day, and none
    for a job that already has its RED task. Returns the jobs filed."""
    file = file or (lambda f: findings_rules.file_finding(findings_rules.current_state(), f))
    state_path = state_path or STREAK_STATE
    row = next((r for r in rows if r["key"] == STREAK_KEY), {})
    items = json.loads(row.get("payload") or "{}").get("items") or []
    today = now.astimezone(LONDON).strftime("%Y-%m-%d")
    owned = {x["key"] for k in ("raised", "existing") for x in (red.get(k) or [])}
    # Only today's entries are kept, so the file never grows.
    done = {job: day for job, day in load_red_state(state_path).items() if day == today}
    filed = []
    for i in items:
        job = i["job"]
        if job in owned or job in done:
            continue
        with contextlib.redirect_stdout(sys.stderr):      # it prints the id; stdout is this run's one JSON line
            code, ref = file({
                "routine": "estate-status", "title": "Job failing runs in a row: %s" % job,
                "where": "scheduled job %s" % job,
                "detail": "%d runs in a row from %s to %s London, still failing: %s. Why: %s. Logs: %s"
                          % (i["runs"], i["from"], i["to"], "yes" if i["still"] else "no",
                             i["why"] or "(it said nothing)", ", ".join(red_log_paths(job))),
                "fix": "Fix the cause so the job's next runs work; never the row. Evidence: three clean runs in "
                       "job-status.jsonl.",
                "severity": "high" if i["still"] else "medium", "touches_code": False, "agent": ""})
        # 0 filed or folded into the open one; 2 kept in the overflow file, which has its own reader.
        if code not in (0, 2):
            raise RuntimeError("%s: the finding was not filed (exit %s, %s)" % (job, code, ref))
        done[job] = today
        filed.append(job)
        save_red_state(done, state_path)      # after each, so a later error never files this one twice
    return filed


# ─── a slot with no record at all (Kevin approved 2 Oct 2026, task recJfXJeMwZPENonk) ──
# A job that stops firing keeps its last status, and after a week it drifts to Idle, which is
# not on the attention list: a job that went silent read as quiet, not broken. A wrapped job's
# newest slot (MISSED_GRACE_MIN old, on a day it works) that left NO record of any kind for it,
# no run, no skip, no wait, is Missed. Only when the Mac was demonstrably awake after the slot:
# another job left a record MISSED_AWAKE_MIN or more after it, and that record is at least
# MISSED_SETTLE_MIN old, so a wake from sleep (launchd fires every overdue job at once) has time
# to log before anything is called missed. If nothing else ran either, say nothing yet.
# A job that has never left a record anywhere this reads (no line in the week of logs, and no
# <job>.last.log or runs.log of its own) is new, not missed: a job just added to job-schedule.json
# would otherwise read Missed until its first run, a week for a weekly job (review of #749).
# Kept apart from classify() on purpose: it judges the slot, not the last run.
MISSED_GRACE_MIN = 30
MISSED_AWAKE_MIN = 20
MISSED_SETTLE_MIN = 10
MISSED_WINDOW_DAYS = 7   # build_rows reads one week of logs; an older slot cannot be judged


def ran_before(job, logs_dir=LOGS):
    """True when the job has its own log from an earlier run (the wrapper's <job>.last.log, or runs.log),
    so a weekly job whose last run fell out of the week read still counts as one that has run."""
    return any(os.path.exists(p) for p in (os.path.join(logs_dir, job + ".last.log"),
                                            os.path.join(logs_dir, job, "runs.log")))


def missed_slot(job, cfg, finishes, events, now, logs_dir=LOGS):
    """(due, last) when this job's newest due slot has no record and other jobs ran after it,
    else (None, None). `due` is the slot (UTC); `last` the job's newest record before it, or None."""
    if (cfg.get("mode") or "wrapped") != "wrapped":
        return None, None   # cooperative jobs have their own slot rule; on-demand jobs have no slot
    days = {int(d) for d in (cfg.get("runsOnDays") or [])}
    floor = now - timedelta(days=MISSED_WINDOW_DAYS)
    t, due = now - timedelta(minutes=MISSED_GRACE_MIN), None
    while t > floor:
        due = last_due(cfg.get("cron", ""), t, back_days=(t - floor).total_seconds() / 86400)
        if due is None or not days or due.astimezone(LONDON).isoweekday() in days:
            break
        t, due = due - timedelta(minutes=1), None   # a slot on a day the job does not work
    if due is None:
        return None, None
    stamps = [(r.get("job"), parse_ts(r.get("ts"))) for r in list(finishes) + list(events)]
    if any(j == job and ts and ts >= due for j, ts in stamps):
        return None, None
    mine = [ts for j, ts in stamps if j == job and ts]
    if not mine and not ran_before(job, logs_dir):
        return None, None   # never left a record anywhere: a new job, not a missed one
    awake = due + timedelta(minutes=MISSED_AWAKE_MIN)
    settled = now - timedelta(minutes=MISSED_SETTLE_MIN)
    if not any(j != job and ts and awake <= ts <= settled for j, ts in stamps):
        return None, None   # nothing else ran either: the Mac was asleep, so say nothing yet
    return due, (max(mine) if mine else None)


def apply_missed(row, job, cfg, finishes, events, now, logs_dir=LOGS):
    """Mark a job row Missed when missed_slot() finds its slot passed with no record. A row that
    is already Failed or Blocked stays so (the red pass reads Failed) and says it also missed."""
    if row.get("status") == "Running":
        return row
    due, last = missed_slot(job, cfg, finishes, events, now, logs_dir)
    if not due:
        return row
    when = due.astimezone(LONDON).strftime("%a %d %b %H:%M")
    if row.get("status") in ("Failed", "Blocked"):
        row["detail"] = ("%s It also missed its %s slot: nothing was recorded for it." % (
            str(row.get("detail") or "").rstrip(), when)).strip()
        return row
    row["status"] = "Missed"
    row["detail"] = ("Due at %s London and nothing was recorded for it (no run, no skip, no wait) while "
                     "other jobs ran. Last record: %s." % (
                         when, last.astimezone(LONDON).strftime("%a %d %b %H:%M") if last else "none in the week read (it has run before)"))
    return row


# ─── commands ─────────────────────────────────────────────────────────
def build_rows(now, with_loop_health=True, with_verdict=True):
    sched = load_schedule()
    if not sched:
        raise SystemExit("ERROR: no live jobs in scripts/job-schedule.json — refusing to write an empty board")
    since = (now - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")
    finishes = read_jsonl(STATUS_LOG, since)
    if finishes is None:
        raise SystemExit("ERROR: %s is missing — the wrappers write it on every run, so this is not an empty week" % STATUS_LOG)
    events = read_jsonl(QUEUE_LOG, since) or []
    labels = load_labels()
    rows = []
    for job, cfg in sorted(sched.items()):
        row = apply_missed(classify(job, cfg, finishes, events, now), job, cfg, finishes, events, now)
        row["label"] = labels.get(job, job)
        rows.append(row)
    rows.append(allowance_row(now))
    rows.append(needs_you_row(now, events=events))
    rows.append(job_streaks_row(now, sched, finishes, labels))
    rows.append(robot_signins_row(now))
    rows.append(blockers_row(now))
    rows.append(built_row(now))
    rows.append(keys_row(now))
    rows.append(main_checkout_row(now))
    if with_loop_health:
        lh_res, lh_err = loop_health_report()
        rows.append(loop_health_row(now, lh_res, lh_err))
        # The defect queue and rework rate, measured once and shared by both AI team rows.
        try:
            measured, measure_err = _cached_measures(now), None
        except Exception as exc:  # noqa: BLE001 — each row says why, never a zero
            measured, measure_err = None, exc

        def measures(_now):
            if measure_err is not None:
                raise measure_err
            return measured
        rows.append(ai_team_row(now, lh_res, lh_err, measures=measures))
        vm = ({"error": "the defect queue or the rework rate could not be read (%s)" % str(measure_err)[:200]}
              if measure_err is not None else {"defects": measured[0], "rework": measured[1]})
        LAST_LOOP_HEALTH.clear()
        LAST_LOOP_HEALTH.update(res=lh_res, err=lh_err, measures=vm)
        if with_verdict:
            # Last, so its "No job is broken" line reads every other row of this pass.
            rows.append(ai_team_verdict_row(now, rows, lh_res, lh_err, vm))
    return rows


# What the last build_rows read, for the verdict's dry run (scripts/ai_team_health.py dry-run).
LAST_LOOP_HEALTH = {}


def keys_row(now):
    """The robots' keys (Kevin, 16 Oct 2026), from scripts/key-register.py: a key that fails its
    test, is missing or runs out within 14 days makes the row Failed, so the red pass gives it to
    the Builder after 2 days, never to Kevin. The check re-runs once a day, or the moment a key
    file changes; in between this reads the saved result. A module that will not load is a Failed
    row, never a gap."""
    try:
        spec = importlib.util.spec_from_file_location("key_register_for_status", os.path.join(HERE, "key-register.py"))
        kr = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(kr)
    except Exception as exc:  # noqa: BLE001
        return {"key": "keys", "kind": "report", "label": "Robot keys", "lastRun": _iso(now), "status": "Failed",
                "detail": "The key check could not load: %s" % str(exc)[:240]}
    try:
        return kr.status_row(now)
    except BaseException as exc:  # noqa: BLE001 — one row's failure must never lose the whole pass
        return {"key": "keys", "kind": "report", "label": "Robot keys", "lastRun": _iso(now), "status": "Failed",
                "detail": "The key check stopped: %s" % type(exc).__name__}


def main_checkout_row(now, repo=None, log=None):
    """The main checkout the unattended runs read their code from (findings 20261129-agent-dispatch-1492 and
    -1493): Failed when it has been behind origin/main for more than 6 hours, so the red pass hands it to the
    Builder; the detail carries the last --at-start verdict from job-status.jsonl. The check itself lives in
    scripts/refresh-main-checkout.py (status_row). A module that will not load is a Failed row, never a gap."""
    label = "Main checkout current"
    try:
        spec = importlib.util.spec_from_file_location("refresh_main_checkout_for_status",
                                                      os.path.join(HERE, "refresh-main-checkout.py"))
        rm = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(rm)
    except Exception as exc:  # noqa: BLE001
        return {"key": "main-checkout", "kind": "report", "label": label, "lastRun": _iso(now), "status": "Failed",
                "detail": "The main checkout check could not load: %s" % str(exc)[:240]}
    try:
        return rm.status_row(_iso(now), repo=repo or rm.MAIN_CHECKOUT, log=log or STATUS_LOG)
    except BaseException as exc:  # noqa: BLE001 — one row's failure must never lose the whole pass
        return {"key": "main-checkout", "kind": "report", "label": label, "lastRun": _iso(now), "status": "Failed",
                "detail": "The main checkout check stopped: %s" % type(exc).__name__}


def ai_team_verdict_row(now, rows, lh_res, lh_err, measures):
    """The "Is the AI team healthy?" row (Kevin, 15 Oct 2026), from scripts/ai_team_health.py.
    Built from this pass's own reads; a module that will not load is a Failed row, never a gap."""
    import types
    stamp = now.strftime("%Y-%m-%dT%H:%M:%S.000Z")
    try:
        spec = importlib.util.spec_from_file_location("ai_team_health", os.path.join(HERE, "ai_team_health.py"))
        ath = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(ath)
    except Exception as exc:  # noqa: BLE001
        # payload "" clears the last good verdict, so the page never shows it under a new Last Run.
        return {"key": "ai-team-verdict", "kind": "report", "label": "Is the AI team healthy?", "lastRun": stamp,
                "status": "Failed", "payload": "", "detail": "The AI team verdict could not load: %s" % str(exc)[:240]}
    es = types.SimpleNamespace(
        loop_health_module=loop_health_module, load_schedule=load_schedule, last_due=last_due,
        next_due=next_due, read_jsonl=read_jsonl, QUEUE_LOG=QUEUE_LOG, STATUS_LOG=STATUS_LOG,
        _request=_request, TABLE=TABLE, ES=ES, TASKS_TABLE=TASKS_TABLE)
    return ath.verdict_row(now, es, rows, lh_res, lh_err, measures)


def cmd_refresh(args):
    now = datetime.now(timezone.utc)
    rows = build_rows(now, with_loop_health=not args.no_loop_health)
    counts = {}
    for r in rows:
        counts[r["status"]] = counts.get(r["status"], 0) + 1
    # Before the write, so a row's Detail carries its task line in the same write.
    if args.dry_run:
        red = {"skipped": "dry run: no table or task read"}
    else:
        try:
            red = red_pass_live(rows, now)
        except Exception as exc:  # noqa: BLE001 — the board is still written; the run fails below
            red = {"errors": ["red pass failed: %s: %s" % (type(exc).__name__, str(exc)[:200])]}
    # After the red pass, so a job whose RED task stands gets no finding as well.
    streak_error = ""
    if not args.dry_run:
        try:
            streak_findings_pass(rows, red, now)
        except Exception as exc:  # noqa: BLE001 — the board is still written; the run fails below
            streak_error = "%s: %s" % (type(exc).__name__, str(exc)[:200])
    streaks = json.loads(next(r for r in rows if r["key"] == STREAK_KEY)["payload"]).get("items") or []
    res = upsert(rows, now, dry_run=args.dry_run)
    print(json.dumps({"rows": len(rows), "byStatus": counts, "written": res, "dryRun": bool(args.dry_run),
                      "attention": [r["key"] + ": " + r["status"] for r in rows if r["status"] in ("Failed", "Blocked", "Missed")],
                      "streaks": ["%s: %d" % (i["job"], i["runs"]) for i in streaks],
                      "redRows": {k: red.get(k) for k in ("raised", "existing", "owned", "young", "errors", "skipped")
                                  if red.get(k)}}))
    for e in red.get("errors") or []:
        print("ESTATE STATUS RED PASS: %s" % e, file=sys.stderr)
    if streak_error:
        print("ESTATE STATUS STREAK PASS: %s" % streak_error, file=sys.stderr)
        return 1
    return 1 if red.get("errors") else 0


def cmd_signins(args):
    """Refresh ONLY the sign-in row (the Robot sign-in app runs this after a sign-in, so
    the page shows it within a minute). Never the full-board write: that marks every row
    it was not given as "No longer scheduled"."""
    now = datetime.now(timezone.utc)
    row = robot_signins_row(now)
    f = to_fields(row, now)
    if args.dry_run:
        print(json.dumps({"row": row["key"], "status": row["status"], "detail": row["detail"], "dryRun": True}))
        return 0 if row["status"] == "Worked" else 1
    rid = existing_rows().get(SIGNIN_KEY)
    if rid:
        _request("PATCH", TABLE, {"records": [{"id": rid, "fields": f}], "typecast": True})
    else:
        _request("POST", TABLE, {"records": [{"fields": f}], "typecast": True})
    print(json.dumps({"row": row["key"], "status": row["status"], "detail": row["detail"], "written": "update" if rid else "create"}))
    return 0 if row["status"] == "Worked" else 1


def selftest():
    now = datetime(2026, 9, 14, 7, 30, tzinfo=timezone.utc)   # 08:30 London
    checks = 0
    def ok(cond, what):
        nonlocal checks
        checks += 1
        if not cond:
            raise AssertionError(what)
    # 1. the allowance line is Blocked, with the reset time in plain words. run-job.sh flattens the tail onto one
    #    line, so only the CLI's JSON form ("result":"You've hit ...", the Content Engine's copy step) is read from
    #    it; a slot's own line is read from its runs.log (1b). An empty logs_dir keeps this off the live logs.
    import tempfile
    r = classify("content-engine", {"cron": "0 22 * * *"},
                 [{"ts": "2026-10-04T00:51:00Z", "job": "content-engine", "ok": False, "exit": 1, "reason": "exit code 1",
                   "tail": 'copy NOT written: status":429,"result":"You\'ve hit your weekly limit · resets 7pm (Europe/London)","type":"result"'}],
                 [], now, logs_dir=tempfile.mkdtemp())
    ok(r["status"] == "Blocked" and "allowance ran out" in r["detail"] and "7pm" in r["detail"], "allowance -> Blocked: %r" % r)
    r_prose = classify("creditor-run", {"cron": "0 9 * * *"},
                       [{"ts": "2026-10-04T08:00:08Z", "job": "creditor-run", "ok": False, "exit": 1, "reason": "exit code 1",
                         "tail": "Barclaycard email: You've hit your credit limit, resets on your statement date. VERIFY FAIL"}],
                       [], now, logs_dir=tempfile.mkdtemp())
    ok(r_prose["status"] == "Failed" and "allowance" not in r_prose["detail"], "a quoted credit limit is not the allowance: %r" % r_prose)
    r = classify("task-manager", {"cron": "0 9,13,17 * * *"},
                 [{"ts": "2026-09-13T16:00:08Z", "job": "task-manager", "ok": False, "exit": 1, "reason": "exit code 1",
                   "tail": "TASK-MANAGER VERIFY FAIL"}], [], now)
    ok(r["nextDue"] == "2026-09-14T08:00:00.000Z", "next due 09:00 London = 08:00Z: %r" % r["nextDue"])
    ok(next_due("0 22 * * *", now) == "2026-09-14T21:00:00.000Z", "22:00 London in BST = 21:00Z")
    ok(next_due("0 11 * * *", now, runs_on_days=[7]) == "2026-09-20T10:00:00.000Z", "Sundays-only job is next due on Sunday 20 Sep: %r" % next_due("0 11 * * *", now, runs_on_days=[7]))
    r_late = classify("daily-ops", {"cron": "0 7 * * *", "mode": "cooperative"}, [],
                      [{"ts": "2026-09-13T18:00:00.000Z", "job": "daily-ops", "state": "mark", "note": ""},
                       {"ts": "2026-09-13T18:21:46.493Z", "job": "daily-ops", "state": "mark", "note": "end: late run 19:06-19:20, usage cap until 19:00"}],
                      datetime(2026, 9, 14, 5, 0, tzinfo=timezone.utc))   # 06:00 London, before today's slot
    ok(r_late["status"] == "Worked" and "19:21" in r_late["detail"], "an end mark with a note still ends the run: %r" % r_late)
    ok(r["runs24h"] == 1 and r["fails24h"] == 1, "24h counts")
    # 1b. the wrapper keeps 600 chars of the RUNNER's output; the allowance line is in the slot's runs.log
    import tempfile
    tmp = tempfile.mkdtemp()
    os.makedirs(os.path.join(tmp, "task-manager"))
    with open(os.path.join(tmp, "task-manager", "runs.log"), "w") as fh:
        fh.write("===== task-manager run [13:00 slot] =====\nYou've hit your limit · resets Sep 13 at 7pm (Europe/London)\nTASK-MANAGER VERIFY FAIL\n")
    r = classify("task-manager", {"cron": "0 9,13,17 * * *"},
                 [{"ts": "2026-09-13T12:00:46Z", "job": "task-manager", "ok": False, "exit": 1, "reason": "exit code 1",
                   "tail": "TASK-MANAGER VERIFY FAIL: verify never ran this slot task-manager run FAILED (rc=1)"}], [], now, logs_dir=tmp)
    ok(r["status"] == "Blocked" and "Sep 13 at 7pm" in r["detail"], "allowance found in runs.log: %r" % r)
    r = classify("task-manager", {"cron": "0 9,13,17 * * *"},
                 [{"ts": "2026-09-13T12:00:46Z", "job": "task-manager", "ok": False, "exit": 1, "reason": "exit code 1", "tail": "VERIFY FAIL"}], [], now, logs_dir=tempfile.mkdtemp())
    ok(r["status"] == "Failed", "no log, no allowance line -> Failed")
    # 1c. a slot the runner skipped while the allowance was out is Skipped, not Worked (exit 0 notwithstanding)
    tmp2 = tempfile.mkdtemp(); os.makedirs(os.path.join(tmp2, "prospecting"))
    with open(os.path.join(tmp2, "prospecting", "runs.log"), "w") as fh:
        fh.write("===== prospecting slot run =====\nPAUSED: {...}\n===== done rc=0 (PAUSED: the Claude allowance is out; queued to re-run at reset) Mon =====\n")
    r = classify("prospecting", {"cron": "15 9 * * *"},
                 [{"ts": "2026-09-14T07:15:10Z", "job": "prospecting", "ok": True, "exit": 0, "reason": "", "tail": "prospecting slot skipped: the Claude allowance is out"}], [], now, logs_dir=tmp2)
    ok(r["status"] == "Skipped" and "allowance was out" in r["detail"], "paused skip -> Skipped: %r" % r)
    # 2. a clean run is Worked, and a later 'acquired' with no finish is Running
    fin = [{"ts": "2026-09-14T06:38:58Z", "job": "handback-poll", "ok": True, "exit": 0, "reason": "", "tail": "run OK"}]
    r = classify("handback-poll", {"cron": "*/30 * * * *"}, fin, [], now)
    ok(r["status"] == "Worked" and r["lastWorked"] == "2026-09-14T06:38:58.000Z", "worked: %r" % r)
    r = classify("handback-poll", {"cron": "*/30 * * * *"}, fin,
                 [{"ts": "2026-09-14T07:30:05.121Z", "job": "handback-poll", "state": "acquired"}], now)
    ok(r["status"] == "Running", "acquired after finish -> Running: %r" % r["status"])
    # 2b. REVIEW 14 Sep 2026: a sub-second run's own 'acquired' (millis) is not "after" its finish (seconds)
    r = classify("estate-drift", {"cron": "25 6 * * *"},
                 [{"ts": "2026-09-14T05:25:05Z", "job": "estate-drift", "ok": True, "exit": 0, "reason": "", "tail": "ok"}],
                 [{"ts": "2026-09-14T05:25:05.317Z", "job": "estate-drift", "state": "ran-unlocked"},
                  {"ts": "2026-09-14T05:25:05.504Z", "job": "estate-drift", "state": "finished", "exit": 0}], now)
    ok(r["status"] == "Worked", "same-second start is not Running: %r" % r["status"])
    # 2c. the queue killed the run and the wrapper never wrote a line: the death shows
    r = classify("task-manager", {"cron": "0 9,13,17 * * *"},
                 [{"ts": "2026-09-13T12:00:46Z", "job": "task-manager", "ok": True, "exit": 0, "reason": "", "tail": "ok"}],
                 [{"ts": "2026-09-13T16:00:08.100Z", "job": "task-manager", "state": "acquired"},
                  {"ts": "2026-09-13T16:20:08.100Z", "job": "task-manager", "state": "finished", "exit": 70, "reason": "LOST LOCK: lock is held by prospecting"}], now)
    ok(r["status"] == "Blocked" and "Another job took the queue lock" in r["detail"], "queue death shows: %r" % r)
    # 2d. a cooperative job reads its marks, judged against its 07:00 slot (now = 08:30 London)
    coop = {"cron": "0 7 * * *", "mode": "cooperative"}
    r = classify("daily-ops", coop, [],
                 [{"ts": "2026-09-14T06:06:35.714Z", "job": "daily-ops", "state": "mark", "note": ""},
                  {"ts": "2026-09-14T06:48:27.733Z", "job": "daily-ops", "state": "mark", "note": "end"}], now)
    ok(r["status"] == "Worked" and "07:48" in r["detail"], "cooperative worked: %r" % r)
    r = classify("daily-ops", coop, [], [], now)
    ok(r["status"] == "Failed" and "Due at 07:00" in r["detail"], "cooperative silent past grace -> Failed: %r" % r)
    yesterday = [{"ts": "2026-09-13T06:06:00.000Z", "job": "daily-ops", "state": "mark", "note": ""},
                 {"ts": "2026-09-13T06:48:00.000Z", "job": "daily-ops", "state": "mark", "note": "end"}]
    early = datetime(2026, 9, 14, 5, 0, tzinfo=timezone.utc)   # 06:00 London, not yet due
    r = classify("daily-ops", coop, [], yesterday, early)
    ok(r["status"] == "Worked" and "07:48" in r["detail"], "not yet due -> yesterday's completed slot stands: %r" % r)
    # a run that predates the last due slot, inside the grace, still stands and names the slot
    r = classify("daily-ops", coop, [], yesterday, datetime(2026, 9, 14, 6, 20, tzinfo=timezone.utc))   # 07:20 London
    ok(r["status"] == "Worked" and "next slot 07:00" in r["detail"], "inside grace names the slot: %r" % r["detail"])
    r = classify("daily-ops", coop, [], yesterday, datetime(2026, 9, 14, 6, 50, tzinfo=timezone.utc))   # 07:50, inside grace
    ok(r["status"] == "Worked", "inside the 60-minute grace it is not Failed: %r" % r["status"])
    r = classify("daily-ops", coop, [], yesterday + [{"ts": "2026-09-14T06:05:00.000Z", "job": "daily-ops", "state": "mark", "note": "phase 1, run"}], now)
    ok(r["runs24h"] == 0 and r["status"] == "Failed", "a mid-run note is not a start: %r" % r)
    # 2e. released without a finished line: the outcome is the result
    r = classify("handback-poll", {"cron": "*/30 * * * *"}, fin,
                 [{"ts": "2026-09-14T07:00:05.000Z", "job": "handback-poll", "state": "acquired"},
                  {"ts": "2026-09-14T07:20:05.000Z", "job": "handback-poll", "state": "released", "outcome": "unfinished", "reason": "child exit unknown"}], now)
    ok(r["status"] == "Failed" and "without a report" in r["detail"], "released unfinished -> Failed: %r" % r)
    r = classify("handback-poll", {"cron": "*/30 * * * *"}, fin,
                 [{"ts": "2026-09-14T07:00:05.000Z", "job": "handback-poll", "state": "acquired"},
                  {"ts": "2026-09-14T07:05:05.000Z", "job": "handback-poll", "state": "released", "outcome": "completed"}], now)
    ok(r["status"] == "Worked", "released completed -> Worked: %r" % r["status"])
    # 2f. a start that nothing ever closes, past its ceiling, is a death not a run
    # (ceiling = maxRuntimeMinutes + 30 min margin; the start must be newer than the last finish at 06:38:58Z)
    r = classify("handback-poll", {"cron": "*/30 * * * *", "maxRuntimeMinutes": 10}, fin,
                 [{"ts": "2026-09-14T06:45:05.000Z", "job": "handback-poll", "state": "acquired"}], now)   # 45 min open, ceiling 40
    ok(r["status"] == "Failed" and "never finished" in r["detail"], "open start past ceiling -> Failed: %r" % r)
    r = classify("handback-poll", {"cron": "*/30 * * * *", "maxRuntimeMinutes": 10}, fin,
                 [{"ts": "2026-09-14T07:10:05.000Z", "job": "handback-poll", "state": "acquired"}], now)   # 20 min open
    ok(r["status"] == "Running", "open start inside ceiling -> Running: %r" % r["status"])
    # 3. a plain failure names what it said, without paths or record ids
    r = classify("x", {"cron": "0 7 * * *"}, [{"ts": "2026-09-14T06:00:00Z", "job": "x", "ok": False, "exit": 1,
                                             "reason": "exit code 1", "tail": "wrote /Users/kevinbrittain/a.log then rec1234567890ABCD broke"}], [], now)
    ok(r["status"] == "Failed" and "/Users" not in r["detail"] and "rec1234567890ABCD" not in r["detail"], "failed detail: %r" % r["detail"])
    # 4. a deferral after the last finish reads Skipped, not Worked
    r = classify("content-engine", {"cron": "0 22 * * *"}, fin[:0] + [{"ts": "2026-09-12T22:30:00Z", "job": "content-engine", "ok": True, "exit": 0, "reason": "", "tail": ""}],
                 [{"ts": "2026-09-13T21:00:00Z", "job": "content-engine", "state": "deferred-not-ready", "reason": "network"}], now)
    ok(r["status"] == "Skipped" and "not ready" in r["detail"], "deferred -> Skipped: %r" % r)
    # 5. nothing at all is Idle with a plain line
    r = classify("y", {"cron": "0 11 * * 0"}, [], [], now)
    ok(r["status"] == "Idle" and "No run recorded" in r["detail"], "idle: %r" % r)
    # 5b. a slot with no record while other jobs ran is Missed (Kevin approved 2 Oct 2026, recJfXJeMwZPENonk).
    #     publish-brain at 23:20; last record the night before; now 08:30 London on the 14th.
    pb = {"cron": "20 23 * * *", "mode": "wrapped"}
    pb_fin = [{"ts": "2026-09-12T22:21:00Z", "job": "publish-brain", "ok": True, "exit": 0}]
    others = [{"ts": "2026-09-13T23:30:00Z", "job": "estate-status", "ok": True, "exit": 0}]
    r = apply_missed(classify("publish-brain", pb, pb_fin, [], now, logs_dir=tempfile.mkdtemp()),
                     "publish-brain", pb, pb_fin + others, [], now)
    ok(r["status"] == "Missed" and "Sun 13 Sep 23:20" in r["detail"] and "Sat 12 Sep 23:21" in r["detail"], "missed: %r" % r)
    #     any record of its own since the slot (a wait in the queue counts) is not Missed
    waited = [{"ts": "2026-09-13T22:20:01.100Z", "job": "publish-brain", "state": "queued"}]
    ok(missed_slot("publish-brain", pb, pb_fin + others, waited, now) == (None, None), "a queue wait is a record")
    #     nothing else ran either (the Mac slept): say nothing yet
    ok(missed_slot("publish-brain", pb, pb_fin, [], now) == (None, None), "asleep -> not Missed")
    #     the only other record is under ten minutes old (just woke, launchd still firing): not yet
    fresh = [{"ts": "2026-09-14T07:25:00Z", "job": "estate-status", "ok": True, "exit": 0}]
    ok(missed_slot("publish-brain", pb, pb_fin + fresh, [], now) == (None, None), "just woke -> not yet")
    #     a slot on a day the job does not work is not a miss (runsOnDays, ISO Mon=1..Sun=7; the 13th is a Sunday)
    ok(missed_slot("publish-brain", dict(pb, runsOnDays=[1]), pb_fin + others, [], now) == (None, None), "runsOnDays")
    #     a Failed row stays Failed (the red pass reads Failed) and says it also missed
    r = apply_missed({"status": "Failed", "detail": "exit code 2."}, "publish-brain", pb, pb_fin + others, [], now)
    ok(r["status"] == "Failed" and "also missed its Sun 13 Sep 23:20 slot" in r["detail"], "failed stays failed: %r" % r)
    ok(apply_missed({"status": "Running", "detail": "x"}, "publish-brain", pb, pb_fin + others, [], now)["status"] == "Running",
       "running is left alone")
    ok(missed_slot("daily-ops", {"cron": "0 7 * * *", "mode": "cooperative"}, [], others, now) == (None, None),
       "cooperative jobs keep their own rule")
    #     a job just added to the schedule that has never left a record anywhere is new, not missed (review of #749)
    empty_logs = tempfile.mkdtemp()
    ok(missed_slot("publish-brain", pb, others, [], now, logs_dir=empty_logs) == (None, None), "never run -> not Missed")
    #     one with its own log from an earlier run (a weekly job's last run fell out of the week) is still Missed
    open(os.path.join(empty_logs, "publish-brain.last.log"), "w").write("ran\n")
    r = apply_missed({"status": "Idle", "detail": "No run recorded in the last week."}, "publish-brain", pb, others, [], now,
                     logs_dir=empty_logs)
    ok(r["status"] == "Missed" and "it has run before" in r["detail"], "ran before, silent now -> Missed: %r" % r)
    # 6. the schedule filter drops retired and absorbed entries and keeps the live ones
    sched = load_schedule()
    ok("handback-poll" in sched and "ceo-huddle" not in sched and "uc-check" not in sched, "schedule filter")
    ok("estate-status" in sched, "this job is registered in job-schedule.json")
    # 6b. a parked job (enabled false, cron kept) is off the board; an enabled one stays (27 Sep 2026)
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as fh:
        json.dump({"parked": {"cron": "15 9 * * *", "enabled": False, "note": "PARKED 27 Sep 2026 until January"},
                   "on": {"cron": "0 7 * * *", "enabled": True}, "plain": {"cron": "0 8 * * *"}}, fh)
    try:
        s = load_schedule(fh.name)
    finally:
        os.unlink(fh.name)
    ok("parked" not in s, "a disabled (PARKED) entry is dropped")
    ok("on" in s and "plain" in s, "an enabled entry is kept")
    with open(SCHEDULE) as fh:
        raw = json.load(fh)
    ok(not [k for k, v in raw.items() if isinstance(v, dict) and v.get("enabled") is False and k in sched],
       "no disabled job in job-schedule.json is on the board")
    # 6c. a row that leaves the board is written Idle with no next due and no counts; report rows are left alone
    sent = []
    real = (globals()["existing_rows"], globals()["_request"])
    globals()["existing_rows"] = lambda: {"parked": "recGONE", "allowance": "recALLOW", "on": "recON"}
    globals()["_request"] = lambda method, path, body=None: sent.append((method, body)) or {}
    try:
        upsert([{"key": "on", "kind": "job", "status": "Worked"}], now)
    finally:
        globals()["existing_rows"], globals()["_request"] = real
    patched = {u["id"]: u["fields"] for m, b in sent if m == "PATCH" for u in b["records"]}
    g = patched.get("recGONE") or {}
    ok(g.get(ES["status"]) == "Idle" and g.get(ES["nextDue"], "x") is None and g.get(ES["runs24h"]) == 0
       and g.get(ES["fails24h"]) == 0 and str(g.get(ES["detail"])).startswith("No longer scheduled"),
       "a gone row reads Idle, no next due, no counts: %r" % g)
    ok("recALLOW" not in patched and "recON" in patched, "report rows owned elsewhere are not marked gone")
    # 7. plain names come from the automations list Kevin already approved
    labels = load_labels()
    ok(labels.get("estate-drift", "").startswith("CEO and Board"), "labels parsed: %r" % labels.get("estate-drift"))
    # 8. the blocked words
    ok(blocked_reason("GMAIL RATE METRIC STILL FULL after 585s").startswith("Gmail's per-minute limit"), "gmail words")
    ok(blocked_reason("LOST LOCK: task-manager was stopped mid-run").startswith("Another job took"), "lock words")
    ok(blocked_reason("all fine") == "", "no false blocker")
    # 8b. the 07:00 NEEDS YOU block reaches the brief (23 Sep 2026)
    report = ("*Daily Ops, Wednesday 23 September.* 7 things broke.\n\n*NEEDS YOU*\n"
              "1. A legal deadline is TODAY.\n2. A repair waits for your yes.\n"
              "It touches the send path.\n3. Thirteen things are past a hard deadline.\n\n"
              "*STUCK: 17*\n• Court order response\n")
    ok(parse_needs_you(report) == ["A legal deadline is TODAY.",
                                   "A repair waits for your yes. It touches the send path.",
                                   "Thirteen things are past a hard deadline."], "needs-you items: %r" % parse_needs_you(report))
    ok(parse_needs_you("*Daily Ops, Thursday.* Ran fine.\n\n*STUCK: nothing has stalled*\n") == [], "no heading = nothing needs Kevin")
    ok(parse_needs_you("# half a report\n1. something\n") is None, "no summary block = unreadable, never []")
    ok(parse_needs_you("*Daily Ops, x.*\n*NEEDS YOU*\nsee below\n*STUCK: 1*\n") is None, "unrecognised lines under the heading = unreadable")
    # review findings, 24 Sep 2026: every shape below was read wrongly by the first version
    ok(parse_needs_you("Late run after the allowance reset.\nPhases 1-3 ran.\n\n" + report) == parse_needs_you(report),
       "an intro paragraph above the summary (2, 4, 7 Sep reports)")
    for head in ("*NEEDS YOU (2)*", "*NEEDS YOU:*", "**NEEDS YOU**", "*Needs you*"):
        ok(parse_needs_you("*Daily Ops, x.*\n\n%s\n1. First.\n2. Second.\n\n*STUCK: 1*\n" % head) == ["First.", "Second."],
           "heading variant %s" % head)
    ok(parse_needs_you("*Daily Ops, x.*\n*NEEDS YOU*\n1. First.\n\n2. Second.\n\n*STUCK: 1*\n") == ["First.", "Second."],
       "a blank line between items keeps both")
    ok(parse_needs_you("*Daily Ops, x.*\n*NEEDS YOU*\n1. First, see the\n*Court* hearing notes.\n*STUCK: 1*\n") == ["First, see the *Court* hearing notes."],
       "a wrapped line starting in bold continues the item")
    ok(parse_needs_you("*Daily Ops, x.*\n*NEEDS YOU*\n1. Keep.\n2. ~Old item~ WITHDRAWN, handled.\n*STUCK: 1*\n") == ["Keep."],
       "a withdrawn item is dropped")
    ok(parse_needs_you("*Daily Ops, x.*\nThree things need you, below.\n*STUCK: 1*\n") is None,
       "a mention in an unknown shape is unreadable, never 'nothing needs you'")
    ok(parse_needs_you("*Daily Ops, x.* Ran fine.\n\n*STUCK: 1*\n\n## Detail\n*NEEDS YOU*\n1. Detail item.\n") == [],
       "the detail section below STUCK is never read as the summary")
    # second review, 24 Sep 2026
    ok(parse_needs_you("*Daily Ops, x.*\n*NEEDS YOU*\n1. Reply to the\n*TAX* letter today.\n2. Sign the deed.\n*STUCK: 1*\n")
       == ["Reply to the *TAX* letter today.", "Sign the deed."], "a wrapped line led by a bold capital word continues the item")
    ok(parse_needs_you("*Daily Ops, x.*\n*NEEDS YOU*\n1. ~£4,500 of costs is due today.\n*STUCK: 1*\n") == ["~£4,500 of costs is due today."],
       "a lone ~ means 'about' and keeps the item")
    ok(parse_needs_you("*Daily Ops, x.*\n*NEEDS YOU*\n1. ~Old~ gone.\n2. Keep.\n*STUCK: 1*\n") == ["Keep."], "a struck item is dropped")
    ok(parse_needs_you("*Daily Ops, x.*\n*NEEDS YOU*\n1. ~~Old item~~ gone now.\n2. Keep.\n*STUCK: 1*\n") == ["Keep."], "a double-tilde strike is dropped")
    ok(parse_needs_you("*Daily Ops, x.*\n*NEEDS YOU*\n1. ~£4,500 or ~ £5k due.\n*STUCK: 1*\n") == ["~£4,500 or ~ £5k due."], "two 'about' tildes keep the item")
    ok(parse_needs_you("*Daily Ops, x.*\n*NEEDS YOU*\n1. Pay the court\n*by Friday at noon.*\n2. Sign.\n*STUCK: 1*\n")
       == ["Pay the court *by Friday at noon.*", "Sign."], "a fully bold lower-case wrapped line continues the item")
    ok(parse_needs_you("*Daily Ops, x.*\n\n*STUCK: 1*\n\n*NEEDS YOU*\n1. Drifted below.\n\n---\n## Detail\n") is None,
       "a NEEDS YOU block drifted below STUCK is unreadable, never 'nothing needs you'")
    tmp3 = tempfile.mkdtemp()
    at = datetime(2026, 9, 23, 8, 0, tzinfo=timezone.utc)   # 09:00 London
    row = needs_you_row(at, reports=tmp3)
    ok(row["status"] == "Idle" and json.loads(row["payload"]) == {"date": None, "items": None}, "no reports at all: %r" % row)
    with open(os.path.join(tmp3, "daily-ops-2026-09-22.md"), "w") as fh:
        fh.write(report)
    with open(os.path.join(tmp3, "daily-ops-2026-09-23-1300.md"), "w") as fh:
        fh.write(report)
    row = needs_you_row(at, reports=tmp3)
    ok(json.loads(row["payload"])["date"] == "2026-09-22" and "2026-09-22" in row["detail"],
       "yesterday's report is never today's, and a -1300 rerun is not the day's report: %r" % row)
    with open(os.path.join(tmp3, "daily-ops-2026-09-23.md"), "w") as fh:
        fh.write(report)
    row = needs_you_row(at, reports=tmp3)
    p = json.loads(row["payload"])
    ok(row["status"] == "Worked" and p["date"] == "2026-09-23" and len(p["items"]) == 3 and row["key"] == NEEDS_YOU_KEY,
       "today's report -> Worked with its items: %r" % row)
    ok(needs_you_row(datetime(2026, 9, 23, 23, 30, tzinfo=timezone.utc), reports=tmp3)["status"] == "Idle",
       "00:30 London on the 24th reads the 24th, not the 23rd")
    # ── STILL RUNNING is not NOTHING TO REPORT (finding 20260930-phase-5-668) ──
    # Replays 30 Sep 2026: start mark 07:04, no end mark, brief renders at 09:00.
    tmp4 = tempfile.mkdtemp()
    at30 = datetime(2026, 9, 30, 8, 0, tzinfo=timezone.utc)      # 09:00 London
    started = [{"ts": "2026-09-30T06:04:53.095Z", "job": "daily-ops", "state": "mark", "note": ""}]
    ended = started + [{"ts": "2026-09-30T08:20:54.643Z", "job": "daily-ops", "state": "mark", "note": "end"}]
    row = needs_you_row(at30, reports=tmp4, events=started)
    ok(json.loads(row["payload"]).get("running") is True and "still running" in row["detail"],
       "a start mark with no end mark says the check is still running: %r" % row)
    row = needs_you_row(at30, reports=tmp4, events=ended)
    ok("running" not in json.loads(row["payload"]) and "No 07:00 report" in row["detail"],
       "an ENDED run with no report is still the old silent-miss message: %r" % row)
    row = needs_you_row(at30, reports=tmp4, events=[])
    ok("running" not in json.loads(row["payload"]),
       "no marks at all is not 'still running': %r" % row)
    ok(daily_ops_still_running(at30, [dict(started[0], ts="2026-09-29T06:04:53.095Z")]) is False,
       "yesterday's unfinished run never reads as today's")
    ok(daily_ops_still_running(at30, ended) is False and daily_ops_still_running(at30, started) is True,
       "the newest mark of the day decides")
    ok(needs_you_row(at, reports=os.path.join(tmp3, "missing"))["status"] == "Failed", "unreadable folder -> Failed")
    # The report names Kevin's legal and financial matters and the repo is public (24 Sep 2026).
    ok(not (os.path.realpath(DAILY_OPS_REPORTS) + os.sep).startswith(os.path.realpath(REPO) + os.sep),
       "the daily-ops report folder is outside the repo: %s" % DAILY_OPS_REPORTS)
    # 10. robot sign-ins (25 Sep 2026): newest look wins, Kevin's own sign-in is not a robot's check
    t0 = datetime(2026, 9, 25, 8, 30, tzinfo=timezone.utc)
    src = {
        "targets": [
            {"label": "Pingen", "host": "app.pingen.com", "url": "https://app.pingen.com/", "profile": "default"},
            {"label": "EDF", "host": "www.edfenergy.com", "url": "https://www.edfenergy.com/myaccount/login", "profile": "default"},
            {"label": "Loom", "host": "loom.com", "url": "https://www.loom.com/looms/videos", "profile": "default"},
            {"label": "HMRC", "host": "tax.service.gov.uk", "url": "https://www.tax.service.gov.uk/gg/sign-in", "profile": "default"},
            {"label": "Utilita Apartment 1", "host": "my.utilita.co.uk", "url": "https://my.utilita.co.uk/energy", "profile": "utilita-apt1"},
            {"label": "Utilita Apartment 2", "host": "my.utilita.co.uk", "url": "https://my.utilita.co.uk/energy", "profile": "utilita-apt2"},
            {"label": "New", "host": "new.example.com", "url": "https://new.example.com/", "profile": "default"},
            {"label": "Cloudflare", "host": "dash.cloudflare.com", "url": "https://dash.cloudflare.com/", "profile": "default"},
            {"label": "BW Legal", "host": "portal.bwlegal.co.uk", "url": "https://portal.bwlegal.co.uk/", "profile": "default"},
        ],
        "sites": {"tax.service.gov.uk": {"login": True, "shortSession": True, "loginUrl": "x"},
                  "www.topcashback.co.uk": {"label": "TopCashback", "login": True},
                  "www.evernote.com": {"label": "Evernote", "login": True}, "accounts.evernote.com": {"label": "Evernote", "login": True},
                  "my.utilita.co.uk": {"label": "Utilita", "login": True, "profiles": [{}]}},
        "keepalive": {"at": "2026-09-25T06:40:05+01:00", "sites": {
            "app.pingen.com": {"state": "signed-in"}, "www.edfenergy.com": {"state": "signed-out"}, "loom.com": {"state": "signed-out"}}},
        "ledger": [
            {"at": "2026-09-25T06:56:32Z", "cmd": "session", "site": "app.pingen.com", "signedIn": False, "profile": "default"},
            {"at": "2026-09-25T05:00:00Z", "cmd": "session", "site": "www.edfenergy.com", "signedIn": True, "profile": "default"},
            {"at": "2026-09-25T07:10:00Z", "cmd": "login", "host": "www.loom.com", "profile": "default"},
            {"at": "2026-09-25T08:24:07Z", "cmd": "login", "host": "my.utilita.co.uk", "profile": "utilita-apt1"},
            {"at": "2026-09-25T06:00:00Z", "cmd": "login", "host": "dash.cloudflare.com", "profile": "default"},
            {"at": "2026-09-25T08:00:00Z", "cmd": "session", "site": "dash.cloudflare.com", "signedIn": False, "botCheck": True, "profile": "default"},
            # BW Legal's portal has no account yet: two windows closed still signed out.
            {"at": "2026-09-23T08:23:04Z", "cmd": "login", "host": "portal.bwlegal.co.uk", "profile": "default"},
            {"at": "2026-09-23T09:00:57Z", "cmd": "session", "site": "portal.bwlegal.co.uk", "signedIn": False, "signinPage": True, "profile": "default"},
            {"at": "2026-09-24T08:47:23Z", "cmd": "login", "host": "portal.bwlegal.co.uk", "profile": "default"},
            {"at": "2026-09-24T08:49:13Z", "cmd": "session", "site": "portal.bwlegal.co.uk", "signedIn": False, "signinPage": True, "profile": "default"},
        ],
        "readings": [
            {"at": "2026-09-25T08:05:22", "label": "Apartment 1", "ok": False, "problem": "SIGN-IN NEEDED"},
            {"at": "2026-09-25T08:05:22", "label": "Apartment 2", "ok": False, "problem": "SIGN-IN NEEDED"},
            {"at": "2026-09-25T09:25:00", "label": "Apartment 2", "ok": True, "problem": None},
            {"at": "2026-09-25T09:30:00", "label": "Apartment 2", "ok": False, "problem": "could not open the page"},
        ],
        "readingsBot": [
            {"at": "2026-09-25T09:40:00", "label": "Apartment 2", "ok": False, "problem": "BOT CHECK: Utilita showed the robot a \"verify you are human\" page"},
        ],
        "accounts": [{"label": "Apartment 1", "profile": "utilita-apt1"}, {"label": "Apartment 2", "profile": "utilita-apt2"}],
    }
    src["signinHistory"] = src["ledger"]
    got = {ln["label"]: ln for ln in signin_payload(t0, src)["lines"]}
    ok(got["Pingen"]["state"] == "signed-out" and got["Pingen"]["how"] == "robot check",
       "a robot check at 06:56 outranks the 06:40 keep-alive: %r" % got["Pingen"])
    ok(got["EDF"]["state"] == "signed-out" and got["EDF"]["at"] == "2026-09-25T05:40:05.000Z",
       "an OLDER robot check does not outrank the keep-alive (06:40 BST = 05:40Z): %r" % got["EDF"])
    ok(got["Loom"]["state"] == "you-signed-in" and got["Loom"]["at"] == "2026-09-25T07:10:00.000Z",
       "Kevin's sign-in on the page's host (www.loom.com for loom.com) after the last look: %r" % got["Loom"])
    ok(got["HMRC"]["state"] == "on-demand", "a short login is never shown as signed out: %r" % got["HMRC"])
    ok(got["Utilita Apartment 1"]["state"] == "you-signed-in", "the flat's own profile sign-in at 08:24Z beats the 08:05 read (07:05Z)")
    ok(got["Utilita Apartment 2"]["state"] == "signed-in" and got["Utilita Apartment 2"]["at"] == "2026-09-25T08:25:00.000Z",
       "the newest DECIDING meter read (a later page failure says nothing), London time with no offset: %r" % got["Utilita Apartment 2"])
    ok(got["New"]["state"] == "unchecked" and got["New"]["at"] is None, "nothing looked: unchecked, never green")
    bot_flat = {ln["label"]: ln for ln in signin_payload(t0, dict(src, readings=src["readings"] + src["readingsBot"]))["lines"]}
    ok(bot_flat["Utilita Apartment 2"]["state"] == "bot-check",
       "a flat's hourly read that met a bot check is a bot check, not a Sign in button: %r" % bot_flat["Utilita Apartment 2"])
    ok(got["Cloudflare"]["state"] == "bot-check" and got["Cloudflare"]["how"] == "robot check",
       "a bot check is its own state, never 'signed out' with a Sign in button (25 Sep 2026): %r" % got["Cloudflare"])
    ok(got["BW Legal"]["state"] == "on-demand" and got["BW Legal"]["how"] == signin_hold.WHY
       and got["BW Legal"]["at"] == "2026-09-24T08:49:13.000Z",
       "signed out again after the last two sign-ins: sign in when needed, never a red Signed out (2 Oct 2026): %r" % got["BW Legal"])
    one = {ln["label"]: ln for ln in signin_payload(t0, dict(src, signinHistory=src["ledger"][:-2]))["lines"]}
    ok(one["BW Legal"]["state"] == "signed-out", "ONE sign-in that did not hold is still Signed out: %r" % one["BW Legal"])
    whole = {ln["label"]: ln for ln in signin_payload(t0, dict(src, ledger=src["ledger"][-1:]))["lines"]}
    ok(whole["BW Legal"]["state"] == "on-demand", "the rule reads the whole ledger, not the tail the looks come from: %r" % whole["BW Legal"])
    none = {ln["label"]: ln for ln in signin_payload(t0, dict(src, signinHistory=None))["lines"]}
    ok(none["BW Legal"]["state"] == "signed-out", "no history read: Signed out, never a quiet 'when needed': %r" % none["BW Legal"])
    ok("1 stops the robot with a bot check (Cloudflare)" in robot_signins_row(t0, src)["detail"],
       "the row names the site a bot check stops: %r" % robot_signins_row(t0, src)["detail"])
    ok(signin_payload(t0, src)["unlisted"] == ["Evernote", "TopCashback"], "login sites with no page are named once each")
    empty = robot_signins_row(t0, dict(src, targets=[]))
    ok(empty["status"] == "Failed" and "empty" in empty["detail"], "an empty list is a broken read, not a quiet day: %r" % empty)
    worked = robot_signins_row(t0, src)
    ok(worked["status"] == "Worked" and worked["key"] == SIGNIN_KEY and "1 signed out (EDF" not in worked["detail"]
       and "2 signed out (Pingen, EDF)" in worked["detail"], "detail names what is signed out: %r" % worked["detail"])
    ok(robot_signins_row(t0, {"targets": None, "sites": None, "keepalive": {"at": "garbage"}})["status"] == "Failed",
       "a missing list fails with the reason, never a blank")
    # 8b. three failed runs in a row are one entry; a blip and a pair are none; a broken count is never a quiet list
    def runs(job, marks):
        return [{"ts": "2026-09-14T0%d:00:00Z" % n, "job": job, "ok": m == "o", "exit": 0 if m == "o" else 1,
                 "reason": "", "tail": "it broke"} for n, m in enumerate(marks)]
    plain = {"cron": "0 * * * *"}
    sr = job_streaks_row(now, {"a": plain, "b": plain}, runs("a", "offf") + runs("b", "ofoffo"), {}, tempfile.mkdtemp())
    got_runs = json.loads(sr["payload"])["items"]
    ok([(i["job"], i["runs"], i["still"]) for i in got_runs] == [("a", 3, True)] and sr["status"] == "Worked",
       "three in a row is one entry, a blip and a pair none: %r" % sr)
    ok(job_streaks_row(now, {"a": plain}, [], {})["status"] == "Failed", "no finishes read at all is a broken count")
    # 9. field map is complete and every status is a table choice
    ok(set(ES) == {"key", "kind", "label", "schedule", "status", "lastRun", "lastWorked", "detail", "nextDue", "runs24h", "fails24h", "payload", "updated"}, "ES keys")
    ok(all(v.startswith("fld") and len(v) == 17 for v in ES.values()), "ES ids")
    return {"checks": checks, "failed": []}


def main(argv=None):
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("refresh")
    r.add_argument("--dry-run", action="store_true")
    r.add_argument("--no-loop-health", action="store_true")
    sub.add_parser("selftest")
    si = sub.add_parser("signins")
    si.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)
    if args.cmd == "selftest":
        try:
            print(json.dumps(selftest()))
        except AssertionError as exc:
            print(json.dumps({"checks": 0, "failed": [str(exc)]}))
            return 1
        return 0
    if args.cmd == "signins":
        return cmd_signins(args)
    return cmd_refresh(args)


if __name__ == "__main__":
    sys.exit(main())
