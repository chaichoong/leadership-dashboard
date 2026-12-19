#!/usr/bin/env python3
"""Exactly ONE Claude routine may actually run, and it must be daily-ops.

WHY
---
Fourteen separately-scheduled routines shared one Mac. They stampeded on wake and
overwrote each other; serialising them behind a lock then produced a worse
failure, because a routine suspended by the Mac sleeping keeps HOLDING the lock
(drift-monitor held it 4h54m on 8 Aug 2026). Everything behind it was skipped for
lateness and `ceo-huddle` never ran once.

The fix was to fold every routine into `daily-ops`, which runs them in sequence.
That fix has one failure mode: somebody adds a fifteenth routine six weeks from
now and the stacking starts again, quietly, because nothing errors.

WHY THIS IS NOW A BEHAVIOURAL CHECK, NOT A CONFIG CHECK
-------------------------------------------------------
Until 10 Aug 2026 this read the scheduler's own `scheduled-tasks.json`. That
turned out to be a file the app NO LONGER WRITES. Proved by calling the
scheduler API twice, once to disable a routine and once to change its
description: both reported success and the file's mtime never moved, and its
`description` fields sit empty while the scheduler reports full ones.

So the guard was wrong in both directions at once. It reported ROUTINE STACKING
for `uc-check-slack-notifier`, which was already disabled and had not fired since
8 Aug — a false alarm that reddened the pre-push gate for `main`. And the mirror
image was worse: a routine genuinely enabled tomorrow would not appear in that
file either, so the guard would have reported all clear for ever.

Config that nothing writes cannot fail loudly. So stop asking what is SCHEDULED
and look at what actually RAN. A routine that runs takes the queue lock and
leaves a line in `queue-events.jsonl`. That evidence is written by the thing
being measured, at the moment it happens, and it cannot go stale.

It also measures the thing that actually hurts. A second routine sitting enabled
but never firing harms nobody; two routines writing at once is the whole injury.

THE CONTROL
-----------
Three states would otherwise read as "no extra routines, all clear" for ever, so
each one FAILS instead:

1. The event log is missing or unreadable.
2. The window holds ZERO events of any kind. The registered shell jobs run
   several times a day, so an empty day means the log stopped, not that the Mac
   was quiet.
3. `daily-ops` itself left no mark in the window — nothing ran at all, which is
   the same alarm the old check raised when daily-ops was switched off.

KNOWN LIMIT, stated rather than hidden: this sees a routine that takes the queue
lock. A routine re-enabled and then edited to skip the lock would run unseen.
That is a narrower hole than the one it replaces, and phase 1 of daily-ops is
where a new routine's own instructions would be read anyway.

Usage:  check-routines.py [--json] [--window-hours N]
Exit:   0 clean · 1 violation · 2 cannot verify (treat as a violation)
"""

import argparse
import json
import os
import re
import sys
from datetime import datetime, timedelta

HOME = os.path.expanduser("~")

# Written by job-queue.py every time any job takes or releases the lock.
EVENTS = os.environ.get(
    "JOB_QUEUE_EVENTS",
    os.path.join(HOME, "knowledge-os/logs/queue/queue-events.jsonl"),
)

# A directory here with a SKILL.md in it IS a Claude routine. This is what
# separates a routine from the registered shell jobs, which take the same lock
# perfectly legitimately several times a day and must never trip the alarm.
ROUTINE_DIR = os.environ.get(
    "CLAUDE_ROUTINE_DIR", os.path.join(HOME, ".claude/scheduled-tasks")
)

# The one routine allowed to run.
THE_ROUTINE = "daily-ops"

# ─── APPROVED ROLE-AGENT SLOTS ───────────────────────────────────────
#
# Kevin's restructure of 26 Aug 2026 moves role-specific work OUT of the
# daily-ops sequence and into fixed slots, one per role agent. Those slots
# are wrapped shell jobs (job-queue.py run), so they take the lock, they
# heartbeat, and a sleeping one frees the lock in minutes. That is the whole
# difference between a slot and a second Claude routine, and it is why the
# stampede this guard exists to prevent cannot come back through this door.
#
# WHY AN EXPLICIT LIST AND NOT A NAMING CONVENTION
# ------------------------------------------------
# Until now a slot passed this guard by being named differently from its
# skill folder — `task-manager` the job vs `task-manager-board` the folder,
# `inbound-triage` vs `inbound-email-triage`. That convention is documented
# in scripts/task-manager-run.sh and it was deliberate, but it carries two
# faults. Rename a folder to match its job and the guard fails every morning
# for no reason. Worse, the guard cannot tell an approved slot from a rogue
# routine that happens to be named unlike any folder — the mismatch proves
# nothing about whether Kevin sanctioned it.
#
# So the sanction is written down, with the date of the ruling. A job in this
# list is allowed to run beside daily-ops. Anything else that ran and matches
# a routine folder is still the alarm.
APPROVED_SLOTS = {
    "inbound-triage": "Inbound Comms Triage, 09/13/17 (Kevin, 24 Aug 2026)",
    "task-manager": "Task Manager board pass, 09:20/13:20/17:20 (Kevin, 25 Aug 2026; moved off :00 on 14 Sep 2026)",
    "ceo-agent": "CEO huddle + memory sweep, 06:45 (Kevin, 26 Aug 2026)",
    # prospecting REMOVED 27 Sep 2026 (Kevin): Operations Director is parked to
    # January 2027, so the 09:15 prospecting slot is switched off, and an
    # allowlist entry would wave through a job that must no longer run.
    # uc-check REMOVED 27 Aug 2026 (Kevin, estate audit): the Universal Credit
    # slot is switched off, so an allowlist entry for it would wave through a
    # job that must no longer run. Its register row is "UC Verification", Paused.
    # 11:00, not 07:30 (findings 20261015-phase-1-895 and 20261019-phase-2-989, fixed
    # 23 Oct 2026). The cron has read "0 11 * * *" since 26 Aug 2026 and this label was the
    # only place that said 07:30, so three descriptions of one clock disagreed. The daily
    # cron with a Sunday gate in the SKILL is deliberate and stays: this codebase forbids a
    # weekday in a cron, `runsOnDays: [7]` tells attendance, and the non-Sunday run exits in
    # 8 seconds with a plain skip line (runs.log, 21 and 22 Oct 2026), so no extra walk is
    # paid for. The clock in a label here is guarded against the real cron by
    # tests/check-routines.test.js.
    "prod-sweep-weekly": "Full browser walk, Sundays 11:00 (Kevin, 26 Aug 2026)",
    # payment-run added 19 Sep 2026 (finding 20260919-daily-ops-551). It is a
    # real approved weekly job — Kevin's Friday payment list, PRs #483/#484,
    # launchd com.kevinbrittain.payment-run, Friday 21:00 local — but it has a
    # SKILL.md folder, so without this line it read as an unapproved routine
    # firing beside daily-ops and the guard shouted ROUTINE STACKING every
    # weekend. An alarm that is wrong every weekend is an alarm nobody reads.
    "payment-run": "Weekly payment list, Fridays 21:00 (Kevin, 18 Sep 2026)",
}

# ─── THE ONE OTHER CLAUDE ROUTINE ────────────────────────────────────
#
# 2 Dec 2026 (fix 4 of the estate review). Kevin's 20 Nov ruling gave approved builds their own
# slot: ONE build a morning, up to 60 minutes. It ran as daily-ops phase 6, at the tail of a long
# run, and never started on 5 of 12 mornings (the run overran, stopped, or had its late shell calls
# refused). It is a Claude scheduled routine, not a launchd slot, because it writes code: a launchd
# slot runs headless with the agents' read-only tool list (agent-tools.sh), and widening that list
# is a safety change of its own. Like daily-ops it never holds the queue lock and leaves start and
# end marks. Sanctioned here by name, so it is not ROUTINE STACKING; anything else still is. Not in
# APPROVED_SLOTS, which means "installed by install-slot-jobs.sh".
#
# TWO slots since 6 Dec 2026 (Kevin, 4 Dec 2026, throughput fix 3): 10:50 and 15:30. The
# afternoon one was added to scripts/job-schedule.json at cron "30 15 * * *" and never here,
# so the guard read a sanctioned routine as a rogue and exited 1 with ROUTINE STACKING every
# morning after it ran — an alarm that is wrong every day is how a real stacking event gets
# missed (finding 20261217-phase-1-1725). Any further build slot is added in BOTH places.
APPROVED_ROUTINES = {
    "build-slot": "One approved build, 10:50 (Kevin, 20 Nov 2026; its own routine 2 Dec 2026)",
    "build-slot-afternoon": "One approved build, 15:30 (Kevin, 4 Dec 2026, throughput fix 3; live from 6 Dec 2026)",
}

# Where the slots must also be registered. An allowlist entry for a job nobody
# registered is exactly how a rogue would get in: it would be waved through
# here and be invisible to the digest that notices a job has stopped. So the
# two lists must agree, and disagreement is "cannot verify", not "clean".
SCHEDULE_FILE = os.environ.get(
    "JOB_SCHEDULE_FILE",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "job-schedule.json"),
)

# ─── LANE RESULTS: A SLOT THAT FIRED IS NOT A SLOT THAT WORKED ───────
#
# Finding 20260906-daily-ops-477. Attendance above counts queue EVENTS, which is
# the right evidence for "did the job get going". It is the wrong evidence for
# "did the job do anything". On 5 Sep 2026 the inbound-triage 13:00 and 17:00
# slots both fired, both scanned ZERO emails on a Gmail quota 403, and both left
# a normal `acquired` event — so this check reported "inbound-triage 3 of 3"
# while no mail had been triaged since 3 Sep.
#
# A slot that can fail one lane while succeeding at others now writes a
# machine-readable verdict per lane, and it is graded on THAT. The file's
# absence is UNCHECKED, never clean: a slot whose results file cannot be read is
# reported as unverifiable rather than passed.
# INBOUND_TRIAGE_DIR is the SAME env var inbound-triage.py's base_dir() reads,
# deliberately: one override moves the writer and the reader together, so a test
# can never grade a real file while writing a fixture one.
LANE_RESULT_FILES = {
    "inbound-triage": os.path.join(
        os.environ.get("INBOUND_TRIAGE_DIR",
                       os.path.join(HOME, "knowledge-os/logs/inbound-triage")),
        "slot-results.jsonl"),
}

# Matches inbound-triage.py's ESCALATE_AFTER_BROKEN. Two consecutive broken
# slots is not bad luck — the three slots share one daily Gmail quota.
LANE_BROKEN_ESCALATE = 2

# A full day plus the slack for a late wake. daily-ops itself runs an hour or two.
DEFAULT_WINDOW_HOURS = 26

# States that mean a job genuinely got going. `mark` is what daily-ops writes in
# phase 1, because it deliberately does NOT take the lock (holding it for two
# hours would block every short shell job behind it).
# `ran-unlocked` joins them on 9 Sep 2026: a lock-exempt read-only check (see
# lockExempt in job-schedule.json) never takes the lock and so never writes
# `acquired`. Without this line the four morning scans exempted that day would
# have gone from "starved" to "apparently never ran", which is a worse lie.
RAN_STATES = ("acquired", "started", "mark", "ran-unlocked")

# ─── THE DECLARED TIME IS NOT THE INSTALLED TIME ─────────────────────
#
# Finding 20261107-daily-ops-1233. On 1 Nov 2026 estate-drift was moved from
# 06:25 to 07:00, because at 06:25 it read the Drive Decisions folder 25 minutes
# BEFORE the 06:45 CEO memory sweep wrote that day's rulings, printed "0 rulings
# behind" and exited 0. The move landed in job-schedule.json, in
# install-slot-jobs.sh and in CLAUDE.md, and a test asserts all three agree.
#
# It did not land on the Mac. Nothing reinstalls a plist, so
# ~/Library/LaunchAgents/com.kevinbrittain.estate-drift.plist still fired at
# 06:25 for six more days, and every surface that reads the repo said 07:00. A
# declared time only matters if it is the one launchd uses, so what is INSTALLED
# is compared against what is DECLARED, every morning, here.
#
# This cannot be a fixture test: the repo is already self-consistent and the
# fault is host state. An unreadable plist folder is UNCHECKED, never clean.
LAUNCH_AGENTS = os.environ.get(
    "LAUNCH_AGENTS_DIR", os.path.join(HOME, "Library/LaunchAgents"))
INSTALLER = os.environ.get(
    "SLOT_INSTALLER",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "install-slot-jobs.sh"))
LAUNCHD_PREFIX = "com.kevinbrittain."


def _declared_times():
    """{job: {(hour, minute), ...}} from install-slot-jobs.sh's JOBS array.

    Returns (times, error). `*:05` means every hour at :05, so the hour is None.
    A weekday prefix ("Sun 11:00") is dropped: this compares times of day, which
    is where the drift was, and the weekday has its own test.
    """
    try:
        with open(INSTALLER) as fh:
            text = fh.read()
    except OSError as e:
        return None, "cannot read %s (%s)" % (INSTALLER, e)
    block = re.search(r"^JOBS=\((.*?)^\)", text, re.S | re.M)
    if not block:
        return None, "no JOBS=( ... ) array in %s" % INSTALLER
    out = {}
    for line in block.group(1).split("\n"):
        line = line.strip()
        if not line.startswith('"'):
            continue                      # a comment, or the closing paren
        parts = line.strip('"').split("|")
        if len(parts) < 2:
            continue
        name, when = parts[0], parts[1]
        slots = set()
        for piece in when.split(","):
            piece = piece.strip()
            piece = re.sub(r"^(Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+", "", piece)
            m = re.match(r"^(\*|\d{1,2}):(\d{1,2})$", piece)
            if not m:
                slots = None
                break
            hour = None if m.group(1) == "*" else int(m.group(1))
            slots.add((hour, int(m.group(2))))
        if slots:
            out[name] = slots
    if not out:
        return None, "parsed no jobs out of %s" % INSTALLER
    return out, None


def _installed_times(job):
    """{(hour, minute), ...} from the installed plist, or (None, why)."""
    import plistlib
    path = os.path.join(LAUNCH_AGENTS, "%s%s.plist" % (LAUNCHD_PREFIX, job))
    if not os.path.exists(path):
        return None, "not installed"
    try:
        with open(path, "rb") as fh:
            plist = plistlib.load(fh)
    except Exception as e:                      # a corrupt plist is unchecked
        return None, "unreadable (%s)" % e
    cal = plist.get("StartCalendarInterval")
    if cal is None:
        return None, None                       # not a calendar job: nothing to compare
    if isinstance(cal, dict):
        cal = [cal]
    slots = set()
    for entry in cal:
        if not isinstance(entry, dict) or "Minute" not in entry:
            return None, "a StartCalendarInterval entry carries no Minute"
        slots.add((entry.get("Hour"), int(entry["Minute"])))
    return slots, None


def _fmt_slots(slots):
    return ", ".join("%s:%02d" % ("every hour" if h is None else "%02d" % h, m)
                     for h, m in sorted(slots, key=lambda s: (s[0] is not None, s)))


def plist_drift():
    """Jobs whose installed firing times differ from the declared ones.

    Returns (drifted, unchecked): drifted is a list of plain lines, unchecked a
    list of "<job>: <why>". A folder that cannot be read lands in unchecked, so
    it is never reported as agreeing.
    """
    declared, err = _declared_times()
    if declared is None:
        return [], ["every job: %s" % err]
    if not os.path.isdir(LAUNCH_AGENTS):
        return [], ["every job: cannot read %s" % LAUNCH_AGENTS]
    drifted, unchecked = [], []
    for job in sorted(declared):
        installed, why = _installed_times(job)
        if installed is None:
            if why:
                unchecked.append("%s: %s" % (job, why))
            continue
        if installed != declared[job]:
            drifted.append(
                "%s runs at %s on this Mac but is declared at %s — launchd uses "
                "the installed time, so reinstall it (scripts/install-slot-jobs.sh "
                "--install)" % (job, _fmt_slots(installed), _fmt_slots(declared[job])))
    return drifted, unchecked


def known_routines():
    """Every routine name the Mac knows about, from the folders on disk."""
    try:
        names = os.listdir(ROUTINE_DIR)
    except OSError:
        return None
    return {n for n in names
            if os.path.isfile(os.path.join(ROUTINE_DIR, n, "SKILL.md"))}


def registered_jobs():
    """Every job name in scripts/job-schedule.json. None if unreadable."""
    try:
        with open(SCHEDULE_FILE) as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    return {k for k in data if not k.startswith("_")}


def registered_claude_routines():
    """Every ENABLED Claude routine in the job register, by its own shape.

    Finding 20261217-phase-1-1725 (filed three mornings running). A job that is
    cooperative, outside the queue and graded on its own end mark IS a Claude
    routine running beside daily-ops, by job-schedule.json's own definitions.
    build-slot-afternoon was registered that way on 4 Dec 2026 and never added to
    APPROVED_ROUTINES, so for a fortnight the only thing that noticed was a false
    ROUTINE STACKING alarm fired AFTER it ran — the noise that hides a real one.

    The allowlist already had to be a subset of the register. This is the other
    direction, so neither side can drift silently again. None if unreadable; the
    caller already treats that as cannot-verify.
    """
    try:
        with open(SCHEDULE_FILE) as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    return {k for k, j in data.items()
            if not k.startswith("_") and isinstance(j, dict)
            and j.get("mode") == "cooperative" and j.get("queued") is False
            and j.get("completedWhen") == "end-mark"
            and j.get("enabled", True)}


def read_events(window_hours):
    """Events inside the window. Returns (all_in_window, error) — an unreadable
    log is an error, never an empty list, because they mean opposite things."""
    cutoff = (datetime.utcnow() - timedelta(hours=window_hours)).strftime(
        "%Y-%m-%dT%H:%M:%S")
    rows = []
    try:
        with open(EVENTS) as f:
            for line in f:
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError:
                    continue          # one torn line must not blind the check
                if rec.get("ts", "") >= cutoff:
                    rows.append(rec)
    except OSError as e:
        return None, "cannot read the queue event log: %s" % e
    return rows, None


# A slot that never ran leaves no event, and an absent row is exactly what nobody
# notices. On 4 Sep 2026 four role-agent slot runs were skipped with the Mac awake
# and nothing raised it (finding 20260905-exceptions-464). So the check now counts
# what each slot's own cron implies against what actually ran, and reports the gap.
#
# The cron reader is job-queue.py's, imported rather than copied: this codebase has
# already lost a week of CEO briefs to a second, subtly different day-of-week rule.
SETTLE_MINUTES = 90   # a firing this recent may still be in progress, so it is not yet a miss


def _queue_module():
    import importlib.util
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "job-queue.py")
    spec = importlib.util.spec_from_file_location("job_queue_attendance", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def counts_as_run(rec):
    """False for an END mark left by an approved Claude routine (2 Dec 2026). Such a routine leaves a
    start mark and an end mark for ONE run, so counting both made every run two and hid a missed day.
    The end-mark rule is job-queue.py's own is_end_mark, never a copy."""
    if rec.get("state") != "mark" or rec.get("job") not in APPROVED_ROUTINES:
        return True
    global _JQ
    if _JQ is None:
        _JQ = _queue_module()
    return not _JQ.is_end_mark(rec.get("job"), rec.get("note"))


_JQ = None


def expected_firings(cron, window_hours, ref=None, settle_minutes=SETTLE_MINUTES,
                     runs_on_days=None):
    """How many times this cron should have fired inside the window, counting only
    firings old enough to have finished. Local time, minute by minute.

    `runs_on_days` is a list of ISO weekdays (Mon=1 .. Sun=7) for a job whose day
    gate lives in the SKILL rather than in the cron. That split is deliberate and
    stays: Cloudflare and standard cron disagree about which day is 0, so this
    codebase forbids a weekday in a cron and decides the day in the code. What
    was missing is that attendance never knew (finding 20260905-daily-ops-466).
    prod-sweep-weekly fires on "0 11 * * *" and works on Sundays only, so this
    check expected one run a day and shouted MISSED SLOT RUNS six days a week —
    an alarm that is wrong most of the time is an alarm nobody reads.
    """
    jq = _queue_module()
    now_local = ref or datetime.now()
    start = (now_local - timedelta(hours=window_hours)).replace(second=0, microsecond=0)
    end = now_local - timedelta(minutes=settle_minutes)
    days = set(runs_on_days or ())
    n, cur = 0, start
    while cur <= end:
        if jq.cron_matches(cron, cur) and (not days or cur.isoweekday() in days):
            n += 1
        cur += timedelta(minutes=1)
    return n


def slot_attendance(ran, schedule, window_hours, ref=None, finished=None):
    """{slot: {cron, expected, ran, died, worked, causes, shortfall}} for every
    approved slot with a cron. `finished` is {job: [exit codes]} in window order;
    a run with no finished event yet is still in progress, not dead."""
    out = {}
    for name in sorted(set(APPROVED_SLOTS) | set(APPROVED_ROUTINES)):
        cfg = (schedule or {}).get(name) or {}
        cron = cfg.get("cron")
        if not cron or cfg.get("enabled") is False:
            continue
        try:
            exp = expected_firings(cron, window_hours, ref=ref,
                                   runs_on_days=cfg.get("runsOnDays"))
        except Exception:
            continue          # an unreadable cron is the register's problem, not a missed run
        got = len(ran.get(name, []))
        exits = (finished or {}).get(name, [])
        crashed = sum(1 for e in exits if e != 0)
        paused = paused_runs(name, exits)
        died = min(got, crashed + paused)
        worked = got - died
        causes = death_causes(name, exits) if crashed else {}
        if paused:
            causes["allowance-paused"] = paused
        out[name] = {"cron": cron, "expected": exp, "ran": got, "died": died,
                     "worked": worked,
                     "causes": causes if died else {},
                     "shortfall": max(0, exp - worked)}
    return out


# ─── A SLOT THAT TOOK THE QUEUE IS NOT A SLOT THAT RAN ───────────────
#
# Finding 20260913-daily-ops-526. From 12 Sep 2026 the Claude usage cap was hit,
# and every slot run printed "You've hit your limit" and exited 1 within seconds.
# Each one still wrote `acquired`, so attendance read "task-manager 3 of 3" for a
# day in which the Task Manager did nothing at all. A run now counts as WORKED
# only when its `finished` event carries exit 0. A died run is named with its
# cause, read from the slot's own runs.log, and the usage cap is its own cause so
# the report says the allowance ran out rather than that the job broke.
SLOT_LOG_DIR = os.environ.get(
    "SLOT_RUNS_LOG_DIR", os.path.join(HOME, "knowledge-os/logs"))
# allowance.LIMIT_PATTERN, word for word: "hit your limit" and, from Oct 2026, "hit your weekly
# limit", only where the CLI prints it (line start, or after "result":" in its JSON), never prose.
USAGE_CAP_RE = re.compile(r"(?:^|\"result\":\")[ \t]*You['\u2019]ve hit your "
                          r"(?:(?!(?:credit|spending|card|overdraft|borrowing)\b)[\w-]+[ \t]+){0,2}limit\b", re.I | re.M)
# Since PR #405 (14 Sep 2026) a slot runner that finds the allowance already out
# writes `===== done rc=0 (PAUSED: ...)` and exits 0 without starting Claude.
# Exit 0 is not work (finding 20260914-fix-session-529): estate-status.py reads
# that block as Skipped, and attendance must agree or it says "ran 3 of 3" on a
# day nothing ran.
PAUSED_MARKER = "(PAUSED:"
CAUSE_LABELS = {"usage-cap": "the AI allowance ran out",
                "allowance-paused": "paused, the AI allowance was out"}


def run_log_blocks(job):
    """The text of each finished run in <job>/runs.log, oldest first, split on
    the wrapper's `===== done rc=N` line. None when the log cannot be read."""
    path = os.path.join(SLOT_LOG_DIR, job, "runs.log")
    try:
        with open(path, errors="replace") as f:
            text = f.read()
    except OSError:
        return None
    blocks, cur = [], []
    for line in text.splitlines():
        cur.append(line)
        if line.startswith("===== done rc="):
            blocks.append("\n".join(cur))
            cur = []
    return blocks


def death_causes(job, exits):
    """{cause: count} for the non-zero exits in `exits` (window order). The last
    len(exits) done-blocks of runs.log are the same runs, in the same order."""
    causes = {}
    failed = [i for i, e in enumerate(exits) if e != 0]
    if not failed:
        return causes
    tail = _run_tail(job, exits)
    for i in failed:
        block = tail[i] if tail else ""
        if USAGE_CAP_RE.search(block):
            cause = "usage-cap"
        elif tail is None:
            cause = "exit %s (runs.log unreadable)" % exits[i]
        else:
            cause = "exit %s" % exits[i]
        causes[cause] = causes.get(cause, 0) + 1
    return causes


def _run_tail(job, exits):
    """The last len(exits) done-blocks of runs.log, aligned with `exits`, or None."""
    if not exits:
        return None
    blocks = run_log_blocks(job)
    return blocks[-len(exits):] if blocks and len(blocks) >= len(exits) else None


def paused_runs(job, exits):
    """How many exit-0 runs in `exits` were the allowance pause, read from the
    done line of the matching runs.log block. 0 when the log cannot be aligned:
    a clean exit is only re-graded on evidence, never on a guess."""
    tail = _run_tail(job, exits)
    if not tail:
        return 0
    n = 0
    for i, e in enumerate(exits):
        if e != 0:
            continue
        done = [l for l in tail[i].splitlines() if l.startswith("===== done rc=")]
        if done and PAUSED_MARKER in done[-1]:
            n += 1
    return n


def describe_causes(causes):
    return ", ".join("%s x%d" % (CAUSE_LABELS.get(c, c), n)
                     for c, n in sorted(causes.items()))


def read_lane_results(path, window_hours, ref=None):
    """Rows inside the window, oldest-first. None means the file exists but
    cannot be read — UNCHECKED, which must never be reported as clean."""
    if not os.path.exists(path):
        return []            # nothing written yet is not the same as unreadable
    cutoff = ((ref or datetime.now().astimezone()) -
              timedelta(hours=window_hours))
    rows = []
    try:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue      # one torn line must not blind the check
                try:
                    ts = datetime.fromisoformat(rec.get("ts", ""))
                except ValueError:
                    continue
                if ts.tzinfo is None:
                    ts = ts.astimezone()
                if ts >= cutoff:
                    rows.append(rec)
    except OSError:
        return None
    return rows


def collapse_slots(rows):
    """One verdict per (date, slot, lane) — the LAST written wins, in file order.

    Mirrors inbound-triage.py's collapse_slots deliberately: the writer and the
    grader must agree on what a slot is, or a corrected verdict grades as a
    second slot.
    """
    def key(r):
        return (r.get("date") or (r.get("ts") or "")[:10], r.get("slot"), r.get("lane"))
    latest = {}
    for r in rows or []:
        latest[key(r)] = r
    seen, out = set(), []
    for r in reversed(rows or []):
        k = key(r)
        if k in seen:
            continue
        seen.add(k)
        out.append(latest[k])
    out.reverse()
    return out


def lane_health(window_hours, ref=None):
    """{job: {lane: {slots, ok, broken, consecutive_broken, reasons}}}.

    A lane with no rows at all is reported as `unchecked`, so a results file
    that stops being written reads as a gap rather than as silence.
    """
    out = {}
    for job, path in sorted(LANE_RESULT_FILES.items()):
        rows = read_lane_results(path, window_hours, ref=ref)
        if rows is None:
            out[job] = {"unreadable": path}
            continue
        lanes = {}
        # ONE VERDICT PER SLOT, THE LAST ONE WRITTEN (finding 20260907-daily-ops-487).
        # The file is append-only, so the pre-flight probe's optimistic `ok` and
        # the post-run correction both sit in it. Grading every line counted the
        # same slot twice and kept the wrong half in the numerator.
        for rec in collapse_slots(rows):
            lane = rec.get("lane") or "unknown"
            v = lanes.setdefault(lane, {"slots": 0, "ok": 0, "broken": 0,
                                        "reasons": [], "consecutive_broken": 0})
            v["slots"] += 1
            if rec.get("ok"):
                v["ok"] += 1
                v["consecutive_broken"] = 0
            else:
                v["broken"] += 1
                v["consecutive_broken"] += 1
                r = rec.get("reason") or "unspecified"
                if r not in v["reasons"]:
                    v["reasons"].append(r)
        out[job] = lanes or {"unchecked": {"file": path}}
    return out


def broken_lanes(health):
    """Lines naming every lane that is failing, worst first. Empty when clean."""
    lines = []
    for job, lanes in sorted((health or {}).items()):
        if "unreadable" in lanes:
            lines.append("%s: lane results UNREADABLE at %s — cannot verify the "
                         "lanes worked, so treat as broken"
                         % (job, lanes["unreadable"]))
            continue
        if "unchecked" in lanes:
            lines.append("%s: no lane results written in the window — UNCHECKED, "
                         "not clean (%s)" % (job, lanes["unchecked"]["file"]))
            continue
        for lane, v in sorted(lanes.items()):
            if v["broken"]:
                lines.append("%s %s lane: %d of %d slots worked, %d broken (%s)%s"
                             % (job, lane, v["ok"], v["slots"], v["broken"],
                                ", ".join(v["reasons"]),
                                " — ESCALATE, %d slots broken in a row"
                                % v["consecutive_broken"]
                                if v["consecutive_broken"] >= LANE_BROKEN_ESCALATE
                                else ""))
    return lines


def check(window_hours=DEFAULT_WINDOW_HOURS):
    routines = known_routines()
    if routines is None:
        return 2, {"ok": False,
                   "reason": "cannot list the routine folder",
                   "detail": "%s is unreadable, so a routine cannot be told from "
                             "a shell job. Cannot verify, so treat as broken "
                             "rather than clean." % ROUTINE_DIR}
    if not routines:
        return 2, {"ok": False,
                   "reason": "no routines found on disk",
                   "detail": "%s holds no folder with a SKILL.md. An empty list "
                             "would match nothing and pass for ever." % ROUTINE_DIR}

    registered = registered_jobs()
    if registered is None:
        return 2, {"ok": False,
                   "reason": "cannot read the job register",
                   "detail": "%s is unreadable, so an approved slot cannot be "
                             "told from an unregistered one. Cannot verify, so "
                             "treat as broken rather than clean." % SCHEDULE_FILE}
    unregistered = sorted(n for n in set(APPROVED_SLOTS) | set(APPROVED_ROUTINES)
                          if n not in registered)
    if unregistered:
        return 2, {"ok": False,
                   "reason": "approved slot(s) missing from the job register: %s"
                             % ", ".join(unregistered),
                   "detail": "An allowlist entry for a job nobody registered "
                             "would be waved through here AND be invisible to "
                             "the digest that notices a job has stopped. Add it "
                             "to %s or remove it from APPROVED_SLOTS."
                             % SCHEDULE_FILE}

    # The other direction (finding 20261217-phase-1-1725). A Claude routine the
    # register carries but neither allowlist names is a drift, and until now its
    # only symptom was a false ROUTINE STACKING alarm after it had already run —
    # every morning, for a fortnight. Say it before it fires, and say which side
    # to fix, so an alarm that is wrong every day can never be the way we find out.
    claude_routines = registered_claude_routines()
    if claude_routines is None:
        return 2, {"ok": False,
                   "reason": "cannot read the job register",
                   "detail": "%s is unreadable, so a sanctioned Claude routine "
                             "cannot be told from a drifted one. Cannot verify, "
                             "so treat as broken rather than clean."
                             % SCHEDULE_FILE}
    unsanctioned = sorted(n for n in claude_routines
                          if n != THE_ROUTINE and n not in APPROVED_SLOTS
                          and n not in APPROVED_ROUTINES)
    if unsanctioned:
        return 2, {"ok": False,
                   "reason": "Claude routine(s) in the job register that no "
                             "allowlist names: %s" % ", ".join(unsanctioned),
                   "detail": "%s registers them to run beside %s, but neither "
                             "APPROVED_SLOTS nor APPROVED_ROUTINES sanctions "
                             "them, so this guard would read each as ROUTINE "
                             "STACKING the first afternoon it ran. Either add "
                             "the ruling that sanctions it, or take it out of "
                             "the register. Cannot verify, so treat as broken "
                             "rather than clean." % (SCHEDULE_FILE, THE_ROUTINE)}

    rows, err = read_events(window_hours)
    if err:
        return 2, {"ok": False, "reason": err,
                   "detail": "%s is the evidence this check is built on. Without "
                             "it there is no verdict." % EVENTS}
    if not rows:
        return 2, {"ok": False,
                   "reason": "no queue events at all in the last %dh" % window_hours,
                   "detail": "The registered shell jobs run several times a day, so "
                             "an empty window means the log stopped, not that the "
                             "Mac was quiet. Cannot verify, so treat as broken."}

    ran, finished = {}, {}
    for rec in rows:
        if rec.get("state") in RAN_STATES:
            if not counts_as_run(rec):
                continue
            ran.setdefault(rec.get("job"), []).append(rec.get("ts"))
        elif rec.get("state") == "finished":
            try:
                code = int(rec.get("exit", 0))
            except (TypeError, ValueError):
                code = 1          # an exit we cannot read is not a success
            finished.setdefault(rec.get("job"), []).append(code)

    ran_routines = sorted(n for n in ran if n in routines)
    extras = sorted(n for n in ran_routines
                    if n != THE_ROUTINE and n not in APPROVED_SLOTS and n not in APPROVED_ROUTINES)
    slots_that_ran = sorted(n for n in ran if n in APPROVED_SLOTS or n in APPROVED_ROUTINES)

    try:
        with open(SCHEDULE_FILE) as f:
            schedule_cfg = json.load(f)
    except (OSError, ValueError):
        schedule_cfg = {}
    attendance = slot_attendance(ran, schedule_cfg, window_hours, finished=finished)
    shortfalls = {n: v for n, v in attendance.items() if v["shortfall"]}
    # A slot that fired is not a slot that worked (finding 477).
    lanes = lane_health(window_hours)
    lane_problems = broken_lanes(lanes)

    # A job firing at a time nobody declared is a different fault from a job
    # stacking, so it gets its own lines and does not move the exit code — the
    # same shape as MISSED SLOT RUNS (5 Sep 2026). It is reported at EVERY exit
    # code, including 0, because "nothing is stacking" was always true while
    # estate-drift fired 35 minutes early for six days (finding 20261107-daily-ops-1233).
    drifted, drift_unchecked = plist_drift()

    result = {
        "plist_drift": drifted,
        "plist_unchecked": drift_unchecked,
        "slot_attendance": attendance,
        "slot_shortfalls": sorted(shortfalls),
        "lane_health": lanes,
        "broken_lanes": lane_problems,
        "events_log": EVENTS,
        "window_hours": window_hours,
        "events_in_window": len(rows),
        "routines_known": len(routines),
        "routines_that_ran": ran_routines,
        "approved_slots_that_ran": slots_that_ran,
        "extras": extras,
        "the_routine_ran": THE_ROUTINE in ran,
        "non_routine_jobs_that_ran": sorted(n for n in ran if n not in routines),
    }

    if extras:
        result["ok"] = False
        result["when"] = {n: ran[n][-1] for n in extras}
        result["reason"] = (
            "%d routine(s) actually RAN outside %s in the last %dh: %s. They "
            "overlap with it and write beside it. Disable each one and fold its "
            "work in as a phase — daily work into the main sequence, anything "
            "weekly/monthly/quarterly into phase 6b behind a date check."
            % (len(extras), THE_ROUTINE, window_hours, ", ".join(extras))
        )
        return 1, result

    if not result["the_routine_ran"]:
        result["ok"] = False
        result["reason"] = (
            "%s left no mark in the last %dh — nothing ran at all. It writes one "
            "in phase 1, so either it did not start or phase 1 failed before "
            "reaching the mark." % (THE_ROUTINE, window_hours)
        )
        return 1, result

    result["ok"] = True
    if shortfalls:
        result["missed_slot_runs"] = (
            "%d approved slot(s) ran fewer times than their schedule implies in "
            "the last %dh: %s. Nothing is stacking, but those runs did not happen."
            % (len(shortfalls), window_hours,
               ", ".join(_shortfall_text(n, v)
                         for n, v in sorted(shortfalls.items()))))
    result["reason"] = (
        "only %s and its approved slots ran in the last %dh (%d queue events "
        "seen; slots: %s)"
        % (THE_ROUTINE, window_hours, len(rows),
           ", ".join(slots_that_ran) if slots_that_ran else "none"))
    return 0, result


def _attendance_text(v):
    """'ran 3 of 3, 3 died: the AI allowance ran out x3' — never 'ran' alone
    when a run exited non-zero."""
    text = "ran %d of %d expected runs" % (v["ran"], v["expected"])
    if v.get("died"):
        text += ", %d died: %s" % (v["died"], describe_causes(v.get("causes", {})))
    return text


def _shortfall_text(name, v):
    if v.get("died"):
        return "%s worked %d of %d (%s)" % (
            name, v.get("worked", 0), v["expected"], _attendance_text(v))
    return "%s %d of %d" % (name, v["ran"], v["expected"])


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--json", action="store_true")
    p.add_argument("--window-hours", type=int, default=DEFAULT_WINDOW_HOURS)
    a = p.parse_args()

    code, result = check(a.window_hours)
    missed = result.get("missed_slot_runs")
    if not missed and result.get("slot_shortfalls"):
        att = result.get("slot_attendance", {})
        missed = ("%d approved slot(s) ran fewer times than their schedule implies: %s"
                  % (len(result["slot_shortfalls"]),
                     ", ".join(_shortfall_text(n, att[n])
                               for n in result["slot_shortfalls"])))
    if a.json:
        print(json.dumps(result, indent=2))
    elif code == 0:
        print("OK: %s" % result["reason"])
        print("    %d routines known, %d other job(s) also used the queue"
              % (result["routines_known"], len(result["non_routine_jobs_that_ran"])))
        for name, v in sorted(result.get("slot_attendance", {}).items()):
            print("    slot %s: %s" % (name, _attendance_text(v)))
        # Exit 0 still means "nothing is stacking". A slot that did not run is a
        # DIFFERENT problem, so it is said in its own words rather than folded
        # into the stacking verdict (5 Sep 2026).
        if missed:
            print("MISSED SLOT RUNS: %s" % missed, file=sys.stderr)
        for line in result.get("plist_drift", []):
            print("INSTALLED AT THE WRONG TIME: %s" % line, file=sys.stderr)
        for line in result.get("plist_unchecked", []):
            print("JOB TIME NOT CHECKED: %s" % line, file=sys.stderr)
        for line in result.get("broken_lanes", []):
            print("BROKEN LANE: %s" % line, file=sys.stderr)
    else:
        print("ROUTINE STACKING: %s" % result["reason"], file=sys.stderr)
        if missed:
            print("MISSED SLOT RUNS: %s" % missed, file=sys.stderr)
        for line in result.get("plist_drift", []):
            print("INSTALLED AT THE WRONG TIME: %s" % line, file=sys.stderr)
        for line in result.get("plist_unchecked", []):
            print("JOB TIME NOT CHECKED: %s" % line, file=sys.stderr)
        for line in result.get("broken_lanes", []):
            print("BROKEN LANE: %s" % line, file=sys.stderr)
        if result.get("detail"):
            print("    %s" % result["detail"], file=sys.stderr)
        if result.get("when"):
            for name, ts in sorted(result["when"].items()):
                print("    %s last ran %s" % (name, ts), file=sys.stderr)
    return code


if __name__ == "__main__":
    sys.exit(main())
