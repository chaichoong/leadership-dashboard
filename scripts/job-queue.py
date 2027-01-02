#!/usr/bin/env python3
"""Serialise every scheduled job on this Mac so no two ever run at once.

WHY THIS EXISTS (6 Aug 2026)
----------------------------
Fourteen Claude routines and eleven launchd jobs share one machine and one git
checkout. Their crons are spread across the day, so on paper they never meet.
In practice the Mac sleeps, and on wake every overdue job fires at once. On
6 Aug 2026 ten routines whose crons span 02:00 to 21:30 all launched between
08:07 and 08:33, produced nine commits in twenty-eight minutes, left seven
files dirty across four unrelated features, and cost about an hour to untangle.

Nothing in the stack held a lock. run-job.sh recorded whether a job worked but
never asked whether another was already running.

TWO MODES, because two very different things need serialising
-------------------------------------------------------------
  wrapped      launchd shell jobs. We start the child, so we hold the lock for
               its lifetime and can prove the holder is alive with kill -0.

  cooperative  Claude scheduled routines. The app starts those, not us, so they
               cannot be wrapped. Their SKILL.md calls `acquire` as its first
               step and `release` as its last. The shell running `acquire`
               EXITS IMMEDIATELY, so PID liveness is meaningless for these and
               a time-based lease is the only honest check. Get this wrong and
               the lock frees itself the instant it is taken.

LOCKING PRIMITIVE
-----------------
macOS ships no flock(1). `mkdir` is atomic on every POSIX filesystem, so the
lock is a directory and the holder's details go in a file inside it.

SKIPPED IS NOT PASSED
---------------------
A job that was queued away or skipped for lateness never writes ok:true to
job-status.jsonl. It writes its own state to queue-events.jsonl, which the
morning digest reads. A quiet morning where nothing ran must read as an alarm,
never as a clean sweep.
"""

import argparse
import errno
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

HOME = os.path.expanduser("~")
STATE_DIR = os.environ.get("JOB_QUEUE_DIR", os.path.join(HOME, "knowledge-os/logs/queue"))
SCHEDULE_FILE = os.environ.get(
    "JOB_QUEUE_SCHEDULE",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "job-schedule.json"),
)

LOCK_DIR = os.path.join(STATE_DIR, "lock")
HOLDER_FILE = os.path.join(LOCK_DIR, "holder.json")
TICKET_DIR = os.path.join(STATE_DIR, "tickets")
EVENTS = os.path.join(STATE_DIR, "queue-events.jsonl")
# The guest lane and the phase marker that opens it (15 Oct 2026). Both are
# explained at background() below.
GUEST_DIR = os.path.join(STATE_DIR, "guest")
YIELD_FILE = os.path.join(STATE_DIR, "yield.json")

# Every "did it run today" question is asked about Kevin's day, not about UTC.
# In BST a 23:30 UTC event belongs to the NEXT London day, and a run refused or
# allowed on the wrong day is exactly the class of bug the CEO brief cron had.
LONDON = ZoneInfo("Europe/London")

# Exit codes. 0 and 3 are both "nothing went wrong"; 75 is EX_TEMPFAIL.
EX_OK = 0
EX_SKIPPED = 3
EX_BUSY = 75
EX_NOTREADY = 69   # EX_UNAVAILABLE: the machine is not ready for this job yet
EX_USAGE = 64
# 70 (EX_SOFTWARE): we THOUGHT we held the lock and we do not any more. Distinct
# from EX_USAGE on purpose. Losing a lease is not a caller mistake, it is a job
# that must stop: whatever broke or stole the lock is free to be writing right
# now, and a second writer is the exact collision the queue exists to prevent.
# A caller that treats 64 as "bad arguments" would shrug this off.
EX_LOSTLOCK = 70

DEFAULT_LEASE_MIN = 45
# FRONT_OF_QUEUE (29 Sep to 7 Oct 2026) put signin-pickup at the head of the
# waiting line, but never ahead of the job HOLDING the lock, and the holder was
# the problem: the nightly render held it a median 240 minutes and the pickup gave
# up at 120 five times. signin-pickup is lockExempt in job-schedule.json since
# 7 Oct 2026, so it never queues and the special case had nothing left to do.

# How long a job waits for its turn before giving up.
#
# Was 30 minutes, which sounded generous and was not. On 7 Aug 2026 queue-fixer
# held the lock for over half an hour on its first run and squeezed out
# masterplan-sync, project-status-sync and uc-notifier-watchdog, all of which
# gave up at exactly 09:11:18 without running. A Claude routine doing real work
# routinely holds the lock for 10-40 minutes, so the wait has to be longer than
# the work, not longer than a guess.
#
# The lock cannot be held for ever regardless: every holder carries a lease, so
# waiting longer risks a slower morning, never a permanent stall.
DEFAULT_TIMEOUT_MIN = 120
# How long a job waits for the network/Drive before giving up on the whole run.
#
# Was 10 minutes. On 8 Aug 2026 task-hygiene-sweep fired at 01:10, found DNS could
# not resolve api.airtable.com on a Mac that had just woken, waited its ten minutes,
# gave up at 01:20 and the run was DROPPED — not retried, not requeued. By the time
# the machine was properly awake the job was 456 minutes late and the staleness
# guard skipped it too. One transient DNS blip cost the entire day.
#
# This wait happens BEFORE the lock is taken, so a job waiting here blocks nothing
# and costs nothing when the network is fine (the first check passes instantly).
# 45 minutes still lands inside the 180-minute staleness limit, so a rescued run is
# a run that actually happens rather than one that gets skipped for lateness.
DEFAULT_READY_WAIT_MIN = 45
# Poll gently rather than hammering a half-awake interface every 15s for 45 minutes.
# A precondition checked before the lock wait is evidence about THEN, not now.
# The wait is unbounded, and on this Mac the thing that causes a long wait is
# sleep — which is also the thing that kills the network. So re-probe after a
# wait longer than this, and hold the lock only briefly while doing it.
RECHECK_AFTER_SECONDS = float(os.environ.get("JOB_QUEUE_RECHECK_AFTER", "60"))
POST_LOCK_READY_WAIT_MIN = float(os.environ.get("JOB_QUEUE_POST_LOCK_WAIT", "1"))

READY_POLL_START = 5
READY_POLL_MAX = 60

# Wrapped jobs hold a SHORT lease kept alive by a heartbeat. The Mac sleeping
# mid-job is the failure that matters: the process stays alive, so PID checks
# pass, but nothing progresses. A heartbeat stops with the process, so the lock
# frees in minutes rather than hours.
#
# This and the readiness wait above solve two different halves of the same
# sleeping-Mac problem and must both stay: the wait rescues a job whose network
# has not woken yet, the lease releases the lock when a job never wakes at all.
WRAPPED_LEASE_MIN = 5
# Grace for a wrapped holder whose process is DEMONSTRABLY still alive.
#
# WHY (finding 20260904-content-engine-458). A lapsed lease used to break the
# lock on its own, even for a wrapped job we can see is still running. On
# 4 Sep 2026 content-engine was mid-render at load 47 with 0.2 GB free; its
# heartbeat thread got no CPU, the lease lapsed, the lock was broken twice
# (10:11, 10:29), and at 10:34 prod-sweep-weekly took it and the live render was
# killed with EX_LOSTLOCK. The queue log shows the giveaway: `lock-broken` at
# 10:11, then `lock-retaken` 88 seconds later by the same job — the process had
# never gone anywhere.
#
# The lease still has to win eventually, because the failure it was built for is
# the Mac SLEEPING, where the process stays alive and nothing progresses
# (drift-monitor held the lock 4h54m asleep on 8 Aug 2026). So a live wrapped
# holder gets extra time, not immunity: long enough that a starved heartbeat
# recovers, far short of the hours a sleeping job used to cost.
WRAPPED_ALIVE_GRACE_MIN = float(os.environ.get("JOB_QUEUE_ALIVE_GRACE", "15"))
HEARTBEAT_SECONDS = float(os.environ.get("JOB_QUEUE_HEARTBEAT", "60"))
# How long a displaced wrapped job gets to write its own done line after TERM
# before it is killed outright.
STOP_GRACE_SECONDS = float(os.environ.get("JOB_QUEUE_STOP_GRACE", "10"))
# A CEILING THAT IS NOT THE LEASE (finding 20260911-daily-ops-phase-2-522).
#
# The lease frees the queue when a job STOPS beating: the Mac slept, the process
# died. It does nothing for a job that is awake, beating, and never finishing.
# On 10-11 Sep 2026 a headless `claude -p` tool call hung inside inbound-triage;
# the wrapper's heartbeat thread kept renewing the lease, and the queue was held
# for 14 hours with every job behind it skipped for lateness. Nothing errored.
#
# So every wrapped run also gets a ceiling on how long it may RUN: past it, the
# child's whole group gets TERM (so its wrapper writes its own done line), then
# KILL after STOP_GRACE_SECONDS, and the run ends EX_MAXRUNTIME. A job may set
# its own `maxRuntimeMinutes` in job-schedule.json; everything else gets this
# default, which is deliberately longer than any healthy run on the queue log.
# Measured with time.monotonic, so hours the Mac spends asleep never count:
# the lease already owns that failure.
DEFAULT_MAX_RUNTIME_MIN = float(os.environ.get("JOB_QUEUE_MAX_RUNTIME_MIN", "480"))
EX_MAXRUNTIME = 124   # the coreutils `timeout` convention
POLL_SECONDS = float(os.environ.get("JOB_QUEUE_POLL", "2"))


# --------------------------------------------------------------------------
# state
# --------------------------------------------------------------------------

def ensure_dirs():
    os.makedirs(TICKET_DIR, exist_ok=True)
    os.makedirs(os.path.dirname(EVENTS), exist_ok=True)


def now():
    return time.time()


def iso(ts=None):
    """Second resolution, to match job-status.jsonl so the digest can read both."""
    return datetime.utcfromtimestamp(ts if ts is not None else now()).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )


def iso_ms(ts=None):
    """Millisecond resolution for the queue log itself. Five jobs racing inside
    one second is the normal case here, and second-resolution timestamps made
    the ordering impossible to read back."""
    return datetime.utcfromtimestamp(ts if ts is not None else now()).strftime(
        "%Y-%m-%dT%H:%M:%S.%f"
    )[:-3] + "Z"


def event(job, state, **extra):
    """Append one line to the queue log. This file is the control: the digest
    treats an empty 26 hours as a failure, not as a quiet success."""
    ensure_dirs()
    rec = {"ts": iso_ms(), "job": job, "state": state}
    rec.update(extra)
    with open(EVENTS, "a") as f:
        f.write(json.dumps(rec) + "\n")
    return rec


def load_schedule():
    try:
        with open(SCHEDULE_FILE) as f:
            return json.load(f)
    except FileNotFoundError:
        return {}
    except json.JSONDecodeError as e:
        # A broken config must not silently disable the staleness guard.
        print("ERROR: job-schedule.json is not valid JSON: %s" % e, file=sys.stderr)
        return {}


# --------------------------------------------------------------------------
# cron
# --------------------------------------------------------------------------

def _expand(field, lo, hi):
    """Expand one cron field into a set of ints. Supports * , - and */n."""
    out = set()
    for part in field.split(","):
        part = part.strip()
        step = 1
        if "/" in part:
            part, raw_step = part.split("/", 1)
            step = int(raw_step)
        if part in ("*", ""):
            start, end = lo, hi
        elif "-" in part:
            a, b = part.split("-", 1)
            start, end = int(a), int(b)
        else:
            start = end = int(part)
        out.update(range(start, end + 1, step))
    return {v for v in out if lo <= v <= hi}


def cron_matches(expr, dt):
    """Standard five-field cron, evaluated in LOCAL time.

    Day-of-week is the field that bites. Standard cron counts Sunday as 0 (and
    accepts 7 for Sunday too). Python's weekday() counts Monday as 0. This
    codebase has already lost a week of Friday CEO briefs to a scheduler that
    started the week on Sunday=1, so the mapping is written out explicitly and
    covered by its own test rather than inferred.
    """
    minute, hour, dom, month, dow = expr.split()

    if dt.minute not in _expand(minute, 0, 59):
        return False
    if dt.hour not in _expand(hour, 0, 23):
        return False
    if dt.month not in _expand(month, 1, 12):
        return False

    dow_set = _expand(dow, 0, 7)
    if 7 in dow_set:
        dow_set.add(0)
    cron_dow = (dt.weekday() + 1) % 7  # Mon=0..Sun=6  ->  Sun=0..Sat=6

    dom_restricted = dom.strip() != "*"
    dow_restricted = dow.strip() != "*"
    dom_hit = dt.day in _expand(dom, 1, 31)
    dow_hit = cron_dow in dow_set

    # Cron's documented oddity: when BOTH day fields are restricted they OR
    # together rather than AND.
    if dom_restricted and dow_restricted:
        return dom_hit or dow_hit
    if dom_restricted:
        return dom_hit
    if dow_restricted:
        return dow_hit
    return True


def day_matches(expr, dt):
    """Does the DATE part of this cron match, ignoring hour and minute?"""
    _, _, dom, month, dow = expr.split()
    if dt.month not in _expand(month, 1, 12):
        return False

    dow_set = _expand(dow, 0, 7)
    if 7 in dow_set:
        dow_set.add(0)
    cron_dow = (dt.weekday() + 1) % 7  # Mon=0..Sun=6  ->  Sun=0..Sat=6

    dom_restricted = dom.strip() != "*"
    dow_restricted = dow.strip() != "*"
    dom_hit = dt.day in _expand(dom, 1, 31)
    dow_hit = cron_dow in dow_set

    if dom_restricted and dow_restricted:
        return dom_hit or dow_hit
    if dom_restricted:
        return dom_hit
    if dow_restricted:
        return dow_hit
    return True


def last_scheduled(expr, ref=None, lookback_days=400):
    """Most recent moment this cron should have fired, at or before ref.

    Walks whole days and only then the matching hours and minutes. The obvious
    version steps back one minute at a time, which needs a lookback measured in
    minutes; at the 96 hours that was practical it returned None for anything
    rarer than every four days. That made the staleness guard silently inert for
    the monthly rent job and the quarterly review, and hid both from the morning
    digest, which only watches jobs it can date. 400 days covers monthly,
    quarterly and annual crons in at most 400 cheap iterations.
    """
    ref = (ref or datetime.now()).replace(second=0, microsecond=0)
    minutes = sorted(_expand(expr.split()[0], 0, 59), reverse=True)
    hours = sorted(_expand(expr.split()[1], 0, 23), reverse=True)
    if not minutes or not hours:
        return None

    day = ref
    for _ in range(lookback_days + 1):
        if day_matches(expr, day):
            for h in hours:
                for m in minutes:
                    candidate = day.replace(hour=h, minute=m)
                    if candidate <= ref:
                        return candidate
        day = (day - timedelta(days=1)).replace(hour=23, minute=59)
    return None


# How far before its own cron a trigger may fire and still be judged against THAT
# occurrence rather than the previous one (finding 20261106-phase-2-1212).
EARLY_GRACE_MINUTES = 120


def next_scheduled(expr, ref=None, lookahead_days=400):
    """Earliest moment this cron should fire AFTER ref, or None.

    The mirror of last_scheduled, and for the same reason: whole days first,
    then the matching hours and minutes, so a monthly or quarterly cron is
    found in at most 400 cheap iterations.
    """
    ref = (ref or datetime.now()).replace(second=0, microsecond=0)
    minutes = sorted(_expand(expr.split()[0], 0, 59))
    hours = sorted(_expand(expr.split()[1], 0, 23))
    if not minutes or not hours:
        return None

    day = ref
    for _ in range(lookahead_days + 1):
        if day_matches(expr, day):
            for h in hours:
                for m in minutes:
                    candidate = day.replace(hour=h, minute=m)
                    if candidate > ref:
                        return candidate
        day = (day + timedelta(days=1)).replace(hour=0, minute=0)
    return None


def staleness(job, schedule, ref=None):
    """(is_stale, minutes_late, reason). Unknown jobs are never skipped: a job
    missing from the config is a config bug, and silently dropping it would
    reproduce exactly the disappearing-evidence problem this replaces."""
    cfg = schedule.get(job)
    if not cfg or not cfg.get("cron"):
        return False, None, "no schedule configured"
    max_late = cfg.get("maxLateMinutes")
    if max_late is None:
        return False, None, "no maxLateMinutes configured"
    due = last_scheduled(cfg["cron"], ref=ref)
    if due is None:
        return False, None, "no occurrence found in lookback"
    now = (ref or datetime.now()).replace(second=0, microsecond=0)
    late = (now - due).total_seconds() / 60.0
    # A run that fires BEFORE its own occurrence is early, not a day late.
    #
    # Findings 20261106-phase-2-1212 and 20260821-job-digest-304, the same mechanism twice.
    # estate-drift's cron moved to 07:00 on 1 Nov 2026 but its installed launchd trigger
    # still fired at 06:25, so last_scheduled returned YESTERDAY's 07:00, the run made
    # itself 1405 minutes late, and the 600-minute ceiling refused it. The daily estate
    # guard then did not run for a whole day and the only trace was one SKIPPED line in its
    # own log. Judge lateness on the NEAREST occurrence: when the next one is closer than
    # the last one is late, this is an early run of the next, which should run.
    # The grace is bounded on purpose. Without a bound, "nearest occurrence wins" would read
    # a 20:00 run of a 07:00 job as 11 hours EARLY for tomorrow and the stale guard would be
    # inert for half of every day. A trigger firing up to two hours before its own cron is a
    # schedule misalignment; anything further back is judged against the last occurrence as
    # before.
    grace = cfg.get("earlyGraceMinutes", EARLY_GRACE_MINUTES)
    upcoming = next_scheduled(cfg["cron"], ref=now)
    if upcoming is not None and late > 0:
        early = (upcoming - now).total_seconds() / 60.0
        if early <= grace and early < late:
            return False, round(-early, 1), "early for %s, %.0f min to go" % (
                upcoming.strftime("%Y-%m-%d %H:%M"), early)
    if late > max_late:
        return True, round(late, 1), "due %s, %.0f min late, limit %s" % (
            due.strftime("%Y-%m-%d %H:%M"), late, max_late)
    return False, round(late, 1), "on time"


# --------------------------------------------------------------------------
# preconditions — is this Mac actually ready to run the job?
# --------------------------------------------------------------------------

def network_ready(host="api.airtable.com", port=443, timeout=4):
    """Can we resolve AND reach the internet right now?

    Resolution alone is not enough: a Mac that has just woken often answers DNS
    from cache while the interface is still coming up. So we open a socket.
    """
    import socket
    try:
        infos = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
    except OSError:
        return False, "DNS cannot resolve %s" % host
    for family, socktype, proto, _, addr in infos:
        s = socket.socket(family, socktype, proto)
        s.settimeout(timeout)
        try:
            s.connect(addr)
            return True, "reachable"
        except OSError:
            continue
        finally:
            s.close()
    return False, "cannot reach %s:%s" % (host, port)


# Drive probe limits (finding 20260907-daily-ops-486). A readability check must
# never open a multi-gigabyte file: 4MB is far more than the one byte it reads,
# and 25 candidates is plenty of evidence that a mount is dead.
PROBE_MAX_BYTES = 4 * 1024 * 1024
PROBE_MAX_CANDIDATES = 25
# ONE CANDIDATE IS NOT A FALLBACK (finding 20260907-daily-ops-490). The 486 fix
# tries every candidate in the folder — but "Runpreneur - Raw Video" holds
# exactly ONE plain file at the top level, a 366MB Windows installer, and every
# other entry is a directory. So the list it fell back through had length one
# and the probe was still decided by the single file nothing reads. Below this
# many small candidates, descend one level and collect from the subfolders too.
PROBE_MIN_CANDIDATES = 3
PROBE_MAX_SUBDIRS = 12


# ── A SCHEDULED JOB MUST BE ABLE TO OPEN A DRIVE PLACEHOLDER (29 Sep 2026) ───
#
# launchd starts every job with macOS's "materialise dataless files" policy
# OFF: getiopolicy_np reads 1. Google Drive keeps any folder this Mac has not
# opened lately as a dataless placeholder, and with the policy off a job cannot
# open one: os.listdir raises `[Errno 11] Resource deadlock avoided` and
# os.path.exists answers False for every file inside. A Claude session or Finder
# runs with the policy ON (2), opens the folder as a side effect, and the jobs
# work again until Drive turns the folder back into a placeholder. That is the
# "works for a day, then fails" pattern: content-engine skipped the night of
# 28 Sep (its raw folder), 2074 and 2075 went out with no socials, blog or
# podcast (their day folders), and the EDEADLK nights before that.
#
# Measured 29 Sep 2026 from a launchd probe: policy 1, listdir of day 2070 ->
# EDEADLK; policy set to 2, day 2071 -> 10 files. The policy is inherited by
# children (bash -> bash -> python3 read 2), so it is switched on once, first
# thing in main(), and every wrapped job and everything it starts inherits it.
IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES = 3
IOPOL_SCOPE_PROCESS = 0
IOPOL_MATERIALIZE_DATALESS_FILES_ON = 2


def allow_drive_placeholders():
    """Switch the dataless-file policy ON for this process and its children.
    Returns the policy now in force, or None where it cannot be read (not macOS)."""
    try:
        import ctypes
        libc = ctypes.CDLL(None)
        libc.setiopolicy_np(IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES,
                            IOPOL_SCOPE_PROCESS, IOPOL_MATERIALIZE_DATALESS_FILES_ON)
        return libc.getiopolicy_np(IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES,
                                   IOPOL_SCOPE_PROCESS)
    except (OSError, AttributeError) as e:
        print("job-queue: cannot set the Drive placeholder policy (%s)" % e, file=sys.stderr)
        return None


# With the placeholder policy ON, listing a cold folder and opening a cold file
# both wait on Drive (a cold file downloads before its first byte comes back;
# the raw video folder's smallest file is 40 MB), and a Drive that has stopped
# serving can hold either for a long time. The old probe failed fast with the
# wrong answer; this one must not hang instead, because the re-check after a
# long queue wait runs while the lock is held. So the WHOLE probe runs on a
# daemon thread and a probe that has not answered in time reads "not ready".
def _probe_seconds():
    try:
        v = float(os.environ.get("JOB_QUEUE_DRIVE_PROBE_SECONDS", "90"))
    except ValueError:
        return 90.0
    return v if 0 < v < 3600 else 90.0    # nan, inf, zero or negative: the default


DRIVE_PROBE_SECONDS = _probe_seconds()


def drive_ready(path, timeout=4):
    """(ok, reason) for a Google Drive folder, answered within DRIVE_PROBE_SECONDS.
    The probe itself is _drive_probe below."""
    import threading
    # retry-deferred and drive-auth-check import this probe without going
    # through main(); they must see the folder the way the job itself will.
    allow_drive_placeholders()
    box = {}

    def probe():
        try:
            box["result"] = _drive_probe(path)
        except BaseException as e:  # handed back to the caller below, never lost
            box["error"] = e
    t = threading.Thread(target=probe, daemon=True)
    t.start()
    t.join(DRIVE_PROBE_SECONDS)
    if t.is_alive():
        return False, "Drive did not answer for %s within %g s" % (path, DRIVE_PROBE_SECONDS)
    if "error" in box:
        raise box["error"]
    return box["result"]


def _drive_probe(path):
    """Is this Google Drive folder actually readable?

    The brain vault lives under ~/Library/CloudStorage. When Drive has not
    reconnected the folder still EXISTS and still LISTS, and only fails when you
    open a file inside it, with `OSError: [Errno 11] Resource deadlock avoided`.
    That is what took out publish-brain and compound-brain, and it is why this
    probe reads a byte rather than just stat-ing the directory.

    EPERM is deliberately NOT treated as "not ready". A process without the macOS
    privacy grant for CloudStorage gets Operation not permitted no matter how
    long it waits, so deferring on it would convert a loud daily failure into a
    job that silently never runs again. Waiting is only correct for conditions
    that actually pass with time.

    ONE FILE MUST NEVER DECIDE THE MOUNT (finding 20260907-daily-ops-486).
    Until 7 Sep 2026 this loop RETURNED on the first plain file it met, so the
    verdict for the whole folder was whatever os.listdir happened to hand back
    first. In "Runpreneur - Raw Video" that was a 1.6GB Windows installer the
    render job never touches; while that single placeholder sat un-hydrated it
    raised EDEADLK, every probe declared the mount dead, and content-engine did
    not run on 5, 6 or 7 Sep — three nights lost to a file nothing reads.

    So: try every candidate, return True the moment ANY of them reads, and only
    return False once they have all failed, saying how many were tried. Probe
    the SMALLEST files first (and skip anything over PROBE_MAX_BYTES when a
    smaller candidate exists) because a yes/no question should never open a
    multi-gigabyte placeholder.
    """
    if not os.path.isdir(path):
        return False, "%s does not exist" % path
    try:
        names = [n for n in os.listdir(path) if not n.startswith(".")]
    except PermissionError as e:
        return True, "cannot probe (%s); letting the job run and report for itself" % e
    except OSError as e:
        if e.errno == errno.EPERM:
            return True, "cannot probe (%s); letting the job run" % e
        return False, "cannot list: %s" % e
    if not names:
        return False, "folder is empty, Drive has not populated it"

    # Smallest first. os.stat on an un-hydrated placeholder still answers (it is
    # the OPEN that deadlocks), but treat a stat failure as "unknown size" and
    # sort it last rather than letting it end the probe.
    def collect(folder, prefix=""):
        found, subdirs = [], []
        try:
            entries = [n for n in os.listdir(folder) if not n.startswith(".")]
        except OSError:
            return found, subdirs
        for name in entries:
            full = os.path.join(folder, name)
            try:
                if os.path.isdir(full):
                    subdirs.append(full)
                    continue
                if not os.path.isfile(full):
                    continue
                size = os.path.getsize(full)
            except OSError:
                size = float("inf")
            found.append((size, prefix + name, full))
        return found, subdirs

    candidates, subdirs = collect(path)
    # Descend exactly one level when the top level cannot offer a real choice.
    # One level, newest subfolders first, and a hard cap: this runs before every
    # scheduled job and must stay a cheap yes/no, never a tree walk.
    small_now = [c for c in candidates if c[0] <= PROBE_MAX_BYTES]
    if len(small_now) < PROBE_MIN_CANDIDATES and subdirs:
        try:
            subdirs.sort(key=lambda d: os.path.getmtime(d), reverse=True)
        except OSError:
            pass
        for sub in subdirs[:PROBE_MAX_SUBDIRS]:
            deeper, _ = collect(sub, os.path.basename(sub) + "/")
            candidates += deeper
            if len([c for c in candidates
                    if c[0] <= PROBE_MAX_BYTES]) >= PROBE_MIN_CANDIDATES:
                break
    candidates.sort(key=lambda c: c[0])
    # Big files go to the back of the queue rather than out of it: a folder that
    # holds nothing but large files must still be probeable.
    small = [c for c in candidates if c[0] <= PROBE_MAX_BYTES]
    large = [c for c in candidates if c[0] > PROBE_MAX_BYTES]
    candidates = (small + large)[:PROBE_MAX_CANDIDATES]

    tried, last = 0, None
    for _size, name, full in candidates:
        tried += 1
        try:
            with open(full, "rb") as f:
                f.read(1)
            return True, "readable (%s, probe %d of %d)" % (name, tried, len(candidates))
        except PermissionError as e:
            return True, "cannot probe (%s); letting the job run" % e
        except OSError as e:
            if e.errno == errno.EPERM:
                return True, "cannot probe (%s); letting the job run" % e
            # EDEADLK (errno 11) lands here: Drive is mounted but not serving.
            # Keep going — the NEXT file may well read, and until 7 Sep 2026
            # this is exactly where the probe gave up.
            last = "cannot read %s: %s" % (name, e)
            continue
    if tried:
        return False, "%s (all %d candidates unreadable)" % (last, tried)
    return True, "folder lists, no plain file to probe"


def disk_ready(min_gb, path=None):
    """Is there enough free disk for this job to finish what it starts?

    WHY (finding 20260909-daily-ops-exceptions-503, 9 Sep 2026). content-engine
    pulls one raw clip to local disk and renders it. On 9 Sep the Mac had 27 GB
    free and the queued clip needed about 42 GB of working space. The job took
    the queue lock at 02:16, could not finish, and was still holding it at 07:13
    — four hours fifty minutes — which wiped out the entire morning check block:
    no drift scan, no data invariants, no drive auth, no CEO brief.

    A job that cannot possibly finish must never take the lock. Disk is a
    precondition exactly like the network: it is checked BEFORE the lock, it is
    re-probed after a long queue wait, and failing it DEFERS the run with a
    reason a human can read, rather than converting a full disk into a silent
    four-hour stall in everything else.
    """
    target = os.path.expanduser(path or "/")
    try:
        usage = shutil.disk_usage(target)
    except OSError as e:
        # Unknown is not "not ready": refusing to run for ever on an unreadable
        # path is worse than running and reporting for itself.
        return True, "cannot measure free space on %s (%s); letting the job run" % (target, e)
    free_gb = usage.free / (1024.0 ** 3)
    if free_gb < min_gb:
        return False, "%.1f GB free on %s, needs %s GB" % (free_gb, target, min_gb)
    return True, "%.1f GB free (needs %s GB)" % (free_gb, min_gb)


def preconditions_met(cfg):
    """(ok, reason). Declared per job as `needs` in job-schedule.json."""
    for need in cfg.get("needs", []) or []:
        if need == "network":
            ok, why = network_ready()
            if not ok:
                return False, "network: %s" % why
        elif isinstance(need, dict) and need.get("drive"):
            ok, why = drive_ready(os.path.expanduser(need["drive"]))
            if not ok:
                return False, "google drive: %s" % why
        elif isinstance(need, dict) and need.get("diskGB") is not None:
            ok, why = disk_ready(need["diskGB"], need.get("path"))
            if not ok:
                return False, "disk: %s" % why
        else:
            return False, "unknown precondition %r" % (need,)
    return True, "ready"


def wait_for_preconditions(job, cfg, wait_minutes, quiet=False):
    """Wait, briefly, for the machine to be ready.

    Five of the seven jobs that had been failing daily were not broken at all.
    They fired the moment the Mac woke, before the network and Google Drive were
    up, and reported a hard failure. Waiting a few minutes fixes them; failing
    after the wait is a real problem worth shouting about.
    """
    needs = cfg.get("needs") or []
    if not needs:
        return True
    started = now()
    deadline = started + wait_minutes * 60
    first = True
    backoff = READY_POLL_START
    while True:
        ok, why = preconditions_met(cfg)
        if ok:
            if not first:
                event(job, "ready", note=why,
                      waited_seconds=round(now() - started, 1))
            return True
        if now() >= deadline:
            event(job, "deferred-not-ready", reason=why,
                  waited_minutes=round((now() - started) / 60.0, 1))
            if not quiet:
                print("NOT READY %s: %s (waited %s min)" %
                      (job, why, round((now() - started) / 60.0, 1)))
            return False
        if first:
            event(job, "waiting-for-ready", reason=why,
                  will_wait_minutes=round(wait_minutes, 1))
            if not quiet:
                print("WAITING %s: %s (up to %s min)" % (job, why, wait_minutes))
            first = False
        time.sleep(max(min(backoff, deadline - now()), POLL_SECONDS))
        backoff = min(backoff * 2, READY_POLL_MAX)


# --------------------------------------------------------------------------
# lock
# --------------------------------------------------------------------------

def pid_alive(pid):
    try:
        os.kill(pid, 0)
    except OSError as e:
        return e.errno == errno.EPERM
    return True


def _holder_path(lock_dir):
    """holder.json inside a lock directory: HOLDER_FILE for the queue lock."""
    return HOLDER_FILE if lock_dir == LOCK_DIR else os.path.join(lock_dir, "holder.json")


def _lane_tag(lock_dir):
    """Extra event fields naming the guest lane. The queue lock's events stay
    exactly as they were, so nothing that reads the log changes."""
    return {"lane": "guest"} if lock_dir == GUEST_DIR else {}


def drop_lock(lock_dir=LOCK_DIR):
    """Remove the lock without ever leaving it visible and ownerless.

    A plain rmtree unlinks holder.json first and the directory second, so for a
    moment the lock exists with no owner — the same half-made state that
    try_take_lock goes to such lengths to avoid. Rename it out of the way first,
    then delete at leisure.
    """
    if not os.path.isdir(lock_dir):
        return
    staging = os.path.join(STATE_DIR, ".dropped-%d-%f" % (os.getpid(), now()))
    try:
        os.rename(lock_dir, staging)
    except OSError:
        shutil.rmtree(lock_dir, ignore_errors=True)
        return
    shutil.rmtree(staging, ignore_errors=True)


def read_holder(lock_dir=LOCK_DIR):
    """The lock's holder, or None when there is no readable holder file.

    Two reads, not one: the holder file is rewritten by every heartbeat, and
    a reader arriving in the same instant used to see a half-written file and
    conclude "holder unreadable" (2 Sep 2026, task-manager 13:00 slot: the
    inbound-triage waiter judged the lock ownerless and stole it from a live,
    beating run 15 minutes in). write_holder is now atomic, so this retry is
    belt-and-braces against anything else that can make a read flicker."""
    path = _holder_path(lock_dir)
    for attempt in range(2):
        try:
            with open(path) as f:
                return json.load(f)
        except FileNotFoundError:
            return None
        except (json.JSONDecodeError, OSError):
            if attempt == 0:
                time.sleep(0.05)
    return None


def write_holder(holder, lock_dir=LOCK_DIR):
    """Replace the holder file in ONE step, so no reader ever sees it empty.

    open(path, "w") truncates first and writes second; a reader in between
    gets zero bytes, and zero bytes is what break_stale_lock read as an
    ownerless lock. Write beside it and rename over it — rename is atomic on
    every POSIX filesystem, which is the same guarantee the lock directory
    itself relies on."""
    path = _holder_path(lock_dir)
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w") as f:
        json.dump(holder, f)
    os.replace(tmp, path)


# One grace line per holder per waiting process. break_stale_lock runs on every
# poll of the acquire loop (every 2s), so an unguarded event would write
# thousands of lines an hour into the log the morning digest reads.
_GRACE_ANNOUNCED = set()


def break_stale_lock(lock_dir=LOCK_DIR):
    """Release a lock whose owner cannot still be working.

    A crashed routine must never block tomorrow, so every lock carries a
    deadline. For a wrapped job we can also prove death directly; for a
    cooperative one the lease is all we have, because the shell that took the
    lock exited seconds later by design. The guest lane's lock follows exactly
    the same rules.
    """
    if not os.path.isdir(lock_dir):
        return None
    holder = read_holder(lock_dir)
    if holder is None:
        # try_take_lock builds the lock complete and renames it into place, so a
        # lock without a readable holder should be impossible. If one appears it
        # is debris from an older version or a corrupted disk write. Clear it,
        # but say so loudly rather than silently, and age-gate it so a lock that
        # is genuinely mid-rename is never stolen.
        #
        # The age is the NEWEST of the directory and the holder file. The
        # directory's stamp is the moment the lock was taken and never moves;
        # the holder file is re-stamped by every heartbeat. Gating on the
        # directory alone read a 15-minute-old, still-beating task-manager lock
        # as 903 seconds of debris (2 Sep 2026) the instant one read flickered.
        # A live wrapped job beats every HEARTBEAT_SECONDS, so a holder file
        # older than its whole lease is genuinely abandoned; anything younger
        # is somebody's lock.
        try:
            age = now() - os.path.getmtime(lock_dir)
            try:
                age = min(age, now() - os.path.getmtime(_holder_path(lock_dir)))
            except OSError:
                pass
        except OSError:
            return None
        if age > WRAPPED_LEASE_MIN * 60:
            event("unknown", "lock-broken", reason="holder file unreadable",
                  age_seconds=round(age), **_lane_tag(lock_dir))
            drop_lock(lock_dir)
            return "unreadable holder"
        return None

    reason = None
    if now() > holder.get("lease_until", 0):
        over = now() - holder.get("lease_until", 0)
        alive = (holder.get("mode") == "wrapped"
                 and pid_alive(holder.get("pid", -1)))
        if alive and over <= WRAPPED_ALIVE_GRACE_MIN * 60:
            # Still running, just not beating. Leave it alone (finding 458).
            key = (holder.get("job"), holder.get("acquired_at"))
            if key not in _GRACE_ANNOUNCED and over > 60:
                _GRACE_ANNOUNCED.add(key)
                event(holder.get("job", "unknown"), "lease-grace",
                      reason="lease lapsed %.1f min ago but pid %s is alive; "
                             "waiting up to %s min before calling it stale"
                             % (over / 60.0, holder.get("pid"),
                                WRAPPED_ALIVE_GRACE_MIN),
                      held_seconds=round(now() - holder.get("acquired_at", now())))
            return None
        reason = ("lease expired %.1f min ago, past the %s min grace, pid %s"
                  % (over / 60.0, WRAPPED_ALIVE_GRACE_MIN, holder.get("pid"))) \
            if alive else "lease expired"
    elif holder.get("mode") == "wrapped" and not pid_alive(holder.get("pid", -1)):
        reason = "holder pid %s is gone" % holder.get("pid")

    if reason:
        event(holder.get("job", "unknown"), "lock-broken", reason=reason,
              held_seconds=round(now() - holder.get("acquired_at", now())),
              **_lane_tag(lock_dir))
        drop_lock(lock_dir)
    return reason


def try_take_lock(job, mode, lease_minutes, lock_dir=LOCK_DIR):
    """Build the lock complete, then move it into place in one atomic step.

    The obvious version — mkdir, then write holder.json — leaves a window where
    the lock exists but looks unowned. Every other waiter reads "held by nobody",
    and the debris rule that clears an ownerless lock then either blocks the
    queue or, worse, deletes a lock that was a millisecond old. Renaming a fully
    built directory onto a free name is atomic, so the lock is never seen
    half-made.
    """
    staging = os.path.join(STATE_DIR, ".lock-%d-%f" % (os.getpid(), now()))
    try:
        os.mkdir(staging)
        holder = {
            "job": job,
            "pid": os.getpid(),
            "mode": mode,
            "acquired_at": now(),
            "acquired_iso": iso(),
            "lease_until": now() + lease_minutes * 60,
        }
        with open(os.path.join(staging, "holder.json"), "w") as f:
            json.dump(holder, f)
            f.flush()
            os.fsync(f.fileno())
        try:
            # Fails with ENOTEMPTY / EEXIST when the lock is already held.
            os.rename(staging, lock_dir)
        except OSError:
            shutil.rmtree(staging, ignore_errors=True)
            return False
        return True
    except OSError:
        shutil.rmtree(staging, ignore_errors=True)
        return False


def prune_dead_tickets():
    """A waiter that died must not hold up the head of the queue."""
    for name in os.listdir(TICKET_DIR):
        path = os.path.join(TICKET_DIR, name)
        try:
            with open(path) as f:
                t = json.load(f)
        except (OSError, json.JSONDecodeError):
            try:
                if now() - os.path.getmtime(path) > 300:
                    os.unlink(path)
            except OSError:
                pass
            continue
        if not pid_alive(t.get("pid", -1)):
            try:
                os.unlink(path)
            except OSError:
                pass


# --------------------------------------------------------------------------
# background phases and the guest lane (15 Oct 2026)
# --------------------------------------------------------------------------
#
# The nightly Content Engine render is CPU work on local disk that runs for
# hours inside a job that holds the queue lock. background() below lets that job
# declare such a step a BACKGROUND PHASE. The queue lock never leaves the job:
# it stays held and beating, so every waiter, on any version of this file, sees
# the queue held exactly as before. What changes is that a waiting job declared
# `"backgroundSafe": true` in job-schedule.json may run meanwhile in the GUEST
# LANE, a second lock beside the queue lock with the same rules (atomic take,
# lease, heartbeat, stale-breaking). One guest at a time, in arrival order.
#
# Opt-in only, and the opt-in is the whole safety argument, as lockExempt's is:
# a job that has not been checked waits for the whole run, as every job did
# before. backgroundSafe means short and light: no render, no whisper, no
# Playwright, nothing of the Content Engine's own state, and a guest-only
# ceiling, guestMaxRuntimeMinutes, of 20 or less (its normal maxRuntimeMinutes
# still governs its normal runs), because the phase's job waits for a guest
# still inside
# (tests/job-queue.test.js holds the real schedule to that). Only a JSON true
# opts in.

def background_safe(job, schedule=None):
    """May this job run in the guest lane beside a declared background phase?
    Only a JSON true counts: the string "false" is a typo, not an opt-in."""
    cfg = (schedule if schedule is not None else load_schedule()).get(job) or {}
    return cfg.get("backgroundSafe") is True


def _guest_inside():
    """Is a live guest in the guest lane? Stale guest locks are cleared first."""
    break_stale_lock(GUEST_DIR)
    return os.path.isdir(GUEST_DIR)


def _caller_run_pid(job):
    """The pid that owns a wrapped lock for `job` from the caller's side: the
    wrapper's own pid, which run() exports to everything it starts, or this
    process when there is no such run."""
    if os.environ.get("JOB_QUEUE_JOB") == job:
        try:
            return int(os.environ.get("JOB_QUEUE_RUN_PID") or 0) or os.getpid()
        except ValueError:
            pass
    return os.getpid()


def _guest_holder(job):
    """The guest lane's holder when the caller is that guest, else None.

    Name AND pid for a wrapped guest, so a stranger sharing the job's name (a
    stale run, a hand-typed release) never frees or renews another process's
    lane. A cooperative holder is matched on name alone, as the queue lock is:
    the shell that took it exited by design, so its pid proves nothing."""
    guest = read_holder(GUEST_DIR)
    if not guest or guest.get("job") != job:
        return None
    if guest.get("mode") == "wrapped" and guest.get("pid") != _caller_run_pid(job):
        return None
    return guest


def active_yield():
    """The background phase in force, or None.

    A phase is real only while the job that declared it still holds the queue
    lock from the same run (the holder's pid is the run's pid) and the process
    running the phase is alive. A marker left behind by a killed run fails one
    of those, so it can never open the guest lane by itself."""
    try:
        with open(YIELD_FILE) as f:
            y = json.load(f)
    except (OSError, json.JSONDecodeError):
        return None
    pid, run_pid = y.get("pid"), y.get("run_pid")
    if not isinstance(pid, int) or pid <= 0 or not isinstance(run_pid, int) or run_pid <= 0:
        return None
    holder = read_holder()
    if not holder or holder.get("job") != y.get("job") or holder.get("pid") != run_pid:
        return None
    if not pid_alive(pid):
        return None
    return y


def _guest_turn(job, mode, lease_minutes, ticket_name, waiting):
    """Take the guest lane if a phase is open and this is the oldest guest
    waiting. Take FIRST, then check the phase is still open; background() shuts
    the phase first, then checks the lane is empty. Whichever of the two moves
    second sees the other, so a guest can never start after the phase's job has
    gone back to its own next step.

    "The oldest guest waiting" counts only tickets marked "guest" (written by
    this version for a backgroundSafe job). A waiter on older code, on the night
    this rolls out, never takes the lane, so its ticket must not hold the lane
    shut for those that can (review of PR #788)."""
    if not active_yield():
        return False
    for name in waiting:
        if name == ticket_name:
            break
        try:
            with open(os.path.join(TICKET_DIR, name)) as f:
                if json.load(f).get("guest") is True:
                    return False      # an older guest goes first
        except (OSError, json.JSONDecodeError):
            continue
    else:
        return False
    if not try_take_lock(job, mode, lease_minutes, GUEST_DIR):
        return False
    if active_yield():
        return True
    drop_lock(GUEST_DIR)
    return False


def _clear_yield(pid):
    """Shut the phase this process opened, and only that one."""
    try:
        with open(YIELD_FILE) as f:
            mine = json.load(f).get("pid") == pid
    except (OSError, json.JSONDecodeError):
        return
    if mine:
        try:
            os.unlink(YIELD_FILE)
        except OSError:
            pass


def _drain_guests():
    """Wait for a guest already inside the lane to finish. Bounded by the
    guest's guestMaxRuntimeMinutes (every backgroundSafe job carries one) and by
    its lease if it stops beating. Returns the seconds waited."""
    started = now()
    while os.path.isdir(GUEST_DIR):
        break_stale_lock(GUEST_DIR)
        if not os.path.isdir(GUEST_DIR):
            break
        time.sleep(POLL_SECONDS)
    return round(now() - started, 1)


# Why acquire() last refused, so a wrapped run can say so in the job's OWN log.
#
# 4 Sep 2026: four role-agent slot runs never happened with the Mac awake and
# nothing anywhere raised it. launchd fired, job-queue.py refused, run() returned
# the code — and the job's runs.log said nothing at all, which is indistinguishable
# from never being scheduled. A refusal is now written where the job's own history
# is kept (finding 20260905-exceptions-464).
LAST_REFUSAL = {}


def note_refusal(job, code, reason):
    LAST_REFUSAL.clear()
    LAST_REFUSAL.update({"job": job, "code": code, "reason": reason})
    return code


def log_status_row(job, code, reason, seconds=0):
    """Append an ok:false row to job-status.jsonl for a run that never started.

    WHY (findings 20260905-daily-ops-461 and 20261106-phase-2-1214). job-status.jsonl
    is written by ~/tools/run-job.sh, and run-job.sh sits INSIDE the queue wrapper:
    launchd calls `job-queue.py run <job> -- run-job.sh <job> ...`. So when the queue
    refuses the run, run-job.sh never executes and no status row is ever written. The
    give-up reached the job's own runs.log and nowhere else, and runs.log is not what
    the morning routine or the CEO brief read.

    On 5 Nov 2026 the task-manager 17:20 slot was starved out behind
    content-engine-publish and 2 of 3 daily board passes ran. Nothing raised it:
    job-status.jsonl held no row for the lost pass, so every arrivals-shaped surface
    read the day as complete. A pass that was dropped says so where absence is read.

    The shape matches run-job.sh exactly (ts, job, seconds, exit, ok, reason, tail),
    because morning-digest.py, estate-status.py and ai_team_health.py all parse those
    keys. Never raises: a logging failure must not change what the queue does."""
    try:
        d = os.path.join(HOME, "knowledge-os/logs")
        os.makedirs(d, exist_ok=True)
        rec = {
            "ts": iso(),
            "job": job,
            "seconds": int(seconds),
            "exit": int(code),
            "ok": False,
            "reason": reason or "the queue refused the run (exit %s)" % code,
            "tail": "the run never started: %s" % (reason or "no reason recorded"),
        }
        with open(os.path.join(d, "job-status.jsonl"), "a") as fh:
            fh.write(json.dumps(rec) + "\n")
    except (OSError, TypeError, ValueError):
        pass


def log_skipped_run(job, code, reason):
    """Append a SKIPPED line to the job's runs.log, and an ok:false row to
    job-status.jsonl so a dropped pass is visible where absence is read.
    Never raises: a logging failure must not change what the queue does."""
    label = {EX_SKIPPED: "SKIPPED", EX_BUSY: "SKIPPED (queue busy)",
             EX_NOTREADY: "SKIPPED (not ready)"}.get(code, "SKIPPED (exit %s)" % code)
    try:
        d = os.path.join(HOME, "knowledge-os/logs", job)
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "runs.log"), "a") as fh:
            fh.write("=== %s %s: %s ===\n" % (iso(), label, reason or "no reason recorded"))
    except OSError:
        pass
    log_status_row(job, code, reason)


def log_started_run(job, lease_minutes):
    """Append a START line to the job's runs.log the moment it takes the lock.

    WHY (finding 20261103-phase-5-1173). A wrapped run appended its line only when
    it FINISHED. audiobook-backfill took the queue at 05:00:37Z on 3 Nov 2026 and
    held it for 2h11m while its grandchild LibationCli sat hung, and the job's own
    runs.log carried no line for that day at all — its newest entry was 28 Oct. Seven
    jobs queued behind it and the only place the hold was visible was
    `job-queue.py status`, which no routine reads for OTHER jobs. A hold that is
    happening now is written where the job's own history is kept, as it starts.

    Never raises: a logging failure must not change what the queue does."""
    try:
        d = os.path.join(HOME, "knowledge-os/logs", job)
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "runs.log"), "a") as fh:
            fh.write("=== %s START: holds the queue, lease %g min, pid %d ===\n"
                     % (iso(), lease_minutes, os.getpid()))
    except OSError:
        pass


def log_finished_run(job, code, started, reason=None):
    """Append a DONE line to the job's runs.log when the run ends.

    WHY (finding 20261023-queue-fixer-1054). A START line went in on finding
    1173, and nothing ever wrote the other end of it. compound-brain ran and
    succeeded every night, and its own runs.log held a START with no outcome —
    so the per-job log, which is where a human looks FIRST, could not say
    whether the job finished, failed, or is still holding the queue right now.
    Read on 7 Nov 2026: compliance-watch's newest two lines were both STARTs.

    A run that ends writes how it ended and how long it took, on every path:
    this is called from run()'s `finally`, so no exit route can skip it, which
    is exactly how the missing end line survived the 1173 fix.

    Never raises: a logging failure must not change what the queue does."""
    if code is None:
        label = "DONE (the command never started)"
    elif code == 0:
        label = "DONE ok"
    else:
        label = "DONE exit %s" % code
    took = ""
    if started is not None:
        took = ", took %s" % human_seconds(now() - started)
    try:
        d = os.path.join(HOME, "knowledge-os/logs", job)
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "runs.log"), "a") as fh:
            fh.write("=== %s %s%s%s ===\n"
                     % (iso(), label, took,
                        (": %s" % reason) if reason else ""))
    except OSError:
        pass


def human_seconds(secs):
    """"93.4 s" or "2h 11m" — a hold a human reads at a glance."""
    try:
        secs = float(secs)
    except (TypeError, ValueError):
        return "unknown"
    if secs < 120:
        return "%.1f s" % secs
    mins = int(secs // 60)
    if mins < 120:
        return "%d min" % mins
    return "%dh %02dm" % (mins // 60, mins % 60)


# ─── A HUNG CHILD IS NOT WORK, AND MUST NOT KEEP THE LEASE ALIVE ────────────
#
# Finding 20261103-phase-5-1173, measured. audiobook-backfill's grandchild
# LibationCli used 0.22 seconds of CPU in 2 hours 10 minutes: hung, not working.
# The wrapper above it was perfectly healthy and kept beating, so the lease never
# lapsed and sweep could never reclaim it. The lease mechanism assumes a live
# wrapper means live work, and that is the whole defect.
#
# So a job may declare `cpuStallMinutes` in job-schedule.json. While it is set, the
# total CPU time of the run's whole process group is sampled, and a group that has
# not moved for that long is stopped the same way the runtime ceiling stops one:
# TERM then KILL, the lock released, the run reported as failed with the reason.
# Stopping it is safer than merely dropping the lease, which would leave the child
# running with no lock at all beside whoever took the queue next.
#
# It is OPT-IN on purpose. A job can legitimately use no CPU for a long time while
# it waits on a network read or a browser sign-in, and killing one of those would
# be a worse fault than the hold. Only jobs measured to hang declare it.
# How often the group is sampled. An env override so a test can prove the whole
# mechanism in seconds instead of twenty minutes (tests never wait on real clocks).
try:
    CPU_SAMPLE_SECONDS = float(os.environ.get("JOB_QUEUE_CPU_SAMPLE") or 60)
except ValueError:
    CPU_SAMPLE_SECONDS = 60


def group_cpu_seconds(pgid):
    """Total CPU time of every process in PGID, or None when it cannot be read.

    None means NOT MEASURED and never counts as a stall: a ps that fails must not
    be able to kill a working job."""
    try:
        out = subprocess.run(["ps", "-o", "time=", "-g", str(pgid)],
                             capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    if out.returncode != 0:
        return None
    total = 0.0
    seen = False
    for line in out.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        # ps prints [dd-]hh:mm:ss.ff or mm:ss.ff
        days = 0
        if "-" in line:
            d, _, line = line.partition("-")
            try:
                days = int(d)
            except ValueError:
                continue
        parts = line.split(":")
        try:
            secs = 0.0
            for part in parts:
                secs = secs * 60 + float(part)
        except ValueError:
            continue
        total += days * 86400 + secs
        seen = True
    return total if seen else None


class WaiterSignalled(Exception):
    """The acquire() waiter was told to stop before it got the lock.

    Finding 20260915-daily-ops-exceptions-532: on 14 Sep 2026 the task-manager
    09:00 slot queued at 08:00:03Z behind knowledge-os-sort, and while it waited
    its launchd plist was rewritten (09:00 -> 09:20 stagger, PR #405). The reload
    killed the waiter. There was no `acquired`, no `queue-timeout`, no SKIPPED
    line in runs.log and no job-status row: the `finally:` block unlinked the
    ticket and the process died silently, so the slot simply vanished. Only
    check-routines noticed it was missing, a day later.

    A waiter that is stopped says so, in the same two places every other refusal
    writes to: a queue event and a SKIPPED line in the job's runs.log.
    """

    def __init__(self, signum):
        super().__init__("waiter stopped by signal %s" % signum)
        self.signum = signum


def acquire(job, mode="cooperative", lease_minutes=DEFAULT_LEASE_MIN,
            timeout_minutes=None, check_stale=True, quiet=False,
            ready_wait_minutes=None):
    ensure_dirs()
    schedule = load_schedule()
    cfg = schedule.get(job) or {}

    # HOW LONG THIS JOB WAITS, NOT HOW LONG A JOB WAITS
    # (finding 20260919-daily-ops-phase2-excepti-548)
    #
    # DEFAULT_TIMEOUT_MIN is 120, which is longer than almost every holder and
    # shorter than one: content-engine renders video and held the lock for 265,
    # 343 and 253 minutes on 16, 17 and 18 Sep 2026. The five nightly brain and
    # knowledge jobs fire between 22:40 and 00:00, straight into that hold, and
    # between them they need well under fifteen minutes of machine time. They
    # gave up at exactly 120 minutes twenty times across 15-19 Sep, so
    # compound-brain, feed-brain, publish-brain, apple-notes-bridge and
    # audiobook-backfill did not complete for four nights.
    #
    # A global number cannot be right for both: raising it for everyone makes a
    # genuinely stuck queue take two extra hours to show. So the wait is a
    # per-job setting, `queueTimeoutMinutes` in job-schedule.json, and the ones
    # that sit behind the render get one longer than the render.
    #
    # An explicit --timeout still wins: this only fills in when the caller did
    # not say.
    if timeout_minutes is None:
        try:
            timeout_minutes = float(cfg.get("queueTimeoutMinutes"))
        except (TypeError, ValueError):
            timeout_minutes = DEFAULT_TIMEOUT_MIN

    if check_stale:
        stale, late, reason = staleness(job, schedule)
        if stale:
            event(job, "skipped-stale", minutes_late=late, reason=reason)
            if not quiet:
                print("SKIPPED %s: %s" % (job, reason))
            return note_refusal(job, EX_SKIPPED, reason)

    # Deliberately BEFORE the lock: a job waiting for the network must not hold
    # the queue shut while it waits.
    if ready_wait_minutes is None:
        ready_wait_minutes = cfg.get("readyWaitMinutes", DEFAULT_READY_WAIT_MIN)
    if not wait_for_preconditions(job, cfg, ready_wait_minutes, quiet=quiet):
        return note_refusal(job, EX_NOTREADY,
                            "preconditions not met after waiting %s min" % ready_wait_minutes)

    # THE LANE THAT CANNOT BE STARVED (finding 20260909-daily-ops-exceptions-502)
    # -------------------------------------------------------------------------
    # One global lock serialises writers, and that is right: two routines
    # committing to one checkout is the collision this file exists to prevent.
    # But a READ-ONLY check writes nothing anyone can collide with, and putting
    # it behind the same lock means one long render can delete the whole morning.
    #
    # On 9 Sep 2026 content-engine held the lock from 02:16 to past 07:13. Behind
    # it, in order: mcp-inventory, drift-scan, estate-drift, session-keepalive,
    # data-invariants, project-status-sync, ceo-agent, drive-auth, masterplan-sync
    # — ten jobs deep, and the four scans that tell Kevin the platform is intact
    # never ran. Measured medians for the whole block are 2.1s, 109.5s, 1.0s and
    # 0.3s: together under two minutes of machine time, starved by four hours of
    # ffmpeg. A priority tier would not have saved them either, because the lock
    # was HELD, not queued — nothing short of preempting a live render jumps that,
    # and preempting a live render is finding 458.
    #
    # So a job that only READS opts out of the lock entirely with
    # `"lockExempt": true` in job-schedule.json. It still checks staleness, still
    # waits for its preconditions, still writes its queue events, and still shows
    # up in attendance. It simply never queues. Only add a job here once you have
    # checked it makes no git commit, no Airtable write and no file write outside
    # its own report — the exemption is the whole safety argument.
    if cfg.get("lockExempt"):
        event(job, "ran-unlocked", mode=mode,
              reason="lockExempt: read-only check, never queues")
        if not quiet:
            print("UNLOCKED %s: read-only check, runs without the queue lock" % job)
        return EX_OK

    # A job declared backgroundSafe may also take the guest lane while the
    # queue's holder is in a background phase (see background()). Its ticket
    # says so, so other guests know it is ahead of them.
    safe = background_safe(job, schedule)

    # Fixed-width timestamp so plain lexical sort is true arrival order.
    ticket_name = "%017.6f-%d" % (now(), os.getpid())
    ticket_path = os.path.join(TICKET_DIR, ticket_name)
    with open(ticket_path, "w") as f:
        json.dump({"job": job, "pid": os.getpid(), "at": iso(), "guest": safe}, f)

    started = now()
    deadline = started + timeout_minutes * 60
    announced = False

    # Trap the catchable stops while we wait. TERM is what a launchctl reload
    # sends; HUP is what a closing terminal sends. SIGKILL is untrappable by
    # anything, here as everywhere. Handlers are restored before returning, so
    # run()'s own passthrough handlers are untouched once the lock is ours.
    _prev = {}
    def _waiter_stop(signum, _frame):
        raise WaiterSignalled(signum)
    for _sig in (getattr(signal, "SIGTERM", None), getattr(signal, "SIGHUP", None)):
        if _sig is None:
            continue
        try:
            _prev[_sig] = signal.signal(_sig, _waiter_stop)
        except (ValueError, OSError):
            # Not the main thread, or the platform will not take it. The waiter
            # still works; it just cannot report its own death.
            pass

    guest_noted = False

    try:
        while True:
            break_stale_lock()
            if safe:
                break_stale_lock(GUEST_DIR)
            prune_dead_tickets()
            waiting = sorted(os.listdir(TICKET_DIR))
            first = waiting[0] if waiting else ticket_name

            lane = None
            if first == ticket_name and try_take_lock(job, mode, lease_minutes):
                # THE QUEUE LOCK ONLY WITH THE GUEST LANE EMPTY (review of PR
                # #788, reproduced). A render job stopped mid-phase (its
                # ceiling, a lost lock, a TERM, a sleep past the lease grace)
                # never drains, so its run frees the queue lock while a guest is
                # still inside. Take, THEN check, then give it straight back:
                # _guest_turn takes the lane and then checks the phase, which
                # needs the phase's job to hold this lock, so whichever moves
                # second sees the other.
                if _guest_inside():
                    drop_lock()
                    if not guest_noted:
                        guest_noted = True
                        event(job, "waiting-for-guest",
                              guest=(read_holder(GUEST_DIR) or {}).get("job"),
                              reason="the queue is free but a guest from an ended "
                                     "background phase is still running")
                else:
                    lane = LOCK_DIR
            elif safe and _guest_turn(job, mode, lease_minutes, ticket_name,
                                      waiting):
                lane = GUEST_DIR

            if lane:
                waited = round(now() - started, 1)

                # The precondition check ran BEFORE this wait, deliberately, so a
                # job waiting for the network does not hold the queue shut. That
                # is still right. What was missing is that the check can be
                # arbitrarily stale by the time the lock is ours.
                #
                # 27 Aug 2026: handback-poll queued at 08:30 with the network up,
                # waited 43 minutes while the Mac slept, took the lock the instant
                # it woke and died on DNS — "nodename nor servname provided". The
                # same shape sits in job-status.jsonl for compound-brain (x2),
                # publish-brain, masterplan-sync and daily-ops-guard: rare,
                # self-healing, and each one a false alarm that teaches Kevin to
                # ignore the alarm channel.
                #
                # So re-probe, briefly, and DEFER rather than fail. A deferral is
                # honest ("the machine was not ready") where a traceback is not.
                # Jobs with no `needs` are untouched: wait_for_preconditions
                # returns True immediately for them.
                if waited >= RECHECK_AFTER_SECONDS and not wait_for_preconditions(
                        job, cfg, POST_LOCK_READY_WAIT_MIN, quiet=quiet):
                    event(job, "deferred-stale-precondition",
                          waited_seconds=waited, mode=mode)
                    release(job, quiet=True, outcome="deferred",
                            reason="preconditions lapsed during a %ss queue wait"
                                   % waited)
                    if not quiet:
                        print("NOT READY %s: ready before the queue wait, not "
                              "after %ss — deferred, not failed" % (job, waited))
                    return note_refusal(job, EX_NOTREADY,
                                        "preconditions lapsed during a %ss queue wait" % waited)

                guest = {}
                if lane == GUEST_DIR:
                    guest = {"lane": "guest",
                             "beside": (read_holder() or {}).get("job")}
                event(job, "acquired", mode=mode, waited_seconds=waited,
                      queue_depth=len(waiting) - 1, lease_minutes=lease_minutes,
                      **guest)
                if not quiet:
                    print("ACQUIRED %s (waited %ss, %d behind)%s" %
                          (job, waited, len(waiting) - 1,
                           " as a guest beside %s's background phase"
                           % guest["beside"] if guest else ""))
                return EX_OK

            if not announced:
                holder = read_holder() or {}
                # `head` records which ticket is ahead of this one. Without it a
                # waiter that is simply not first is indistinguishable in the log
                # from one blocked by a lock, which cost real time to diagnose.
                event(job, "queued", behind=holder.get("job"), head=first,
                      mine=ticket_name, queue_depth=max(len(waiting) - 1, 0))
                if not quiet:
                    print("QUEUED %s behind %s" % (job, holder.get("job", "?")))
                announced = True

            if now() >= deadline:
                holder = read_holder() or {}
                # Name the blocker AND how long it has been blocking. Until now
                # the record said only "behind content-engine", so nine separate
                # timeouts on 9 Sep read as nine unrelated jobs being unlucky
                # rather than as one job holding the machine for five hours.
                held_min = None
                if holder.get("acquired_at"):
                    held_min = round((now() - holder["acquired_at"]) / 60.0, 1)
                event(job, "queue-timeout", waited_seconds=round(now() - started),
                      behind=holder.get("job"), holder_held_minutes=held_min)
                blocker = "%s (holding %s min)" % (holder.get("job", "?"), held_min) \
                    if held_min is not None else holder.get("job", "?")
                if not quiet:
                    print("BUSY %s: gave up after %g min behind %s" %
                          (job, timeout_minutes, blocker))
                return note_refusal(job, EX_BUSY, "gave up after %g min behind %s"
                                    % (timeout_minutes, blocker))

            time.sleep(POLL_SECONDS)
    except WaiterSignalled as stop:
        try:
            name = signal.Signals(stop.signum).name
        except (ValueError, AttributeError):
            name = "signal %s" % stop.signum
        waited = round(now() - started, 1)
        reason = ("waiter stopped by %s after %ss in the queue (a plist reload or "
                  "a kill, not a timeout)" % (name, waited))
        event(job, "waiter-stopped", signal=name, waited_seconds=waited)
        log_skipped_run(job, EX_SKIPPED, reason)
        if not quiet:
            print("SKIPPED %s: %s" % (job, reason))
        return note_refusal(job, EX_SKIPPED, reason)
    finally:
        for _sig, _handler in _prev.items():
            try:
                signal.signal(_sig, _handler)
            except (ValueError, OSError):
                pass
        try:
            os.unlink(ticket_path)
        except OSError:
            pass


# Taking the lock is not the same as doing the work.
#
# On 8 Aug 2026 task-hygiene-sweep acquired the lock, found the Tasks schema had
# drifted, halted before touching anything (correctly), wrote a report saying "Did
# not run", and released. The morning digest counted it under "Worked", because
# `acquired` was the only signal it had. That was the fourth consecutive day the
# sweep did no work and nobody knew.
#
# So release carries an outcome. Absent means "completed", which keeps every
# existing caller honest by default; a routine that bailed says so.
# How a run ENDED, as recorded in the queue log. "completed" used to be written
# for every wrapped run that reached the end of run(), including one whose child
# had been killed. On 3 Sep 2026 the inbound-triage 13:00 slot was SIGTERMed
# 2h37m in and the log recorded `finished exit=143` next to `outcome=completed`,
# so the only durable record of the day said the slot finished normally. A
# surface that cannot report absence is worse than no surface (see "Trust
# surfaces must report absence"). The wrapper now names what actually happened.
OUTCOMES = ("completed", "halted", "partial", "failed", "signalled", "unfinished")


def signal_of(code):
    """The signal that killed a child process, or None.

    Two conventions reach this, and only reading both tells the truth:

      * Popen.wait() returns NEGATIVE N when the process it started was itself
        killed by signal N (-15 = SIGTERM).
      * A shell reports its own child's signal death as an ordinary exit of
        128 + N. Here the direct child is run-job.sh, so the 3 Sep 2026
        SIGTERM arrived as a plain 143 — which is why reading only the negative
        form would have missed the exact case this exists for."""
    if code is None:
        return None
    try:
        code = int(code)
    except (TypeError, ValueError):
        return None
    if code < 0:
        number = -code
    elif 128 < code <= 128 + 64:
        number = code - 128
    else:
        return None
    try:
        return signal.Signals(number).name
    except (ValueError, AttributeError):
        return None


def release_outcome(code):
    """The `outcome` and `reason` a wrapped run should be released with.

    `code` is the child's exit status, or None when the wrapper never saw one
    (it died first). Only a clean zero is "completed"."""
    if code is None:
        return {"outcome": "unfinished",
                "reason": "the wrapper recorded no child exit status"}
    sig = signal_of(code)
    if sig:
        return {"outcome": "signalled",
                "reason": "child was killed by %s (exit %s)" % (sig, code)}
    if code != 0:
        return {"outcome": "failed", "reason": "child exited %s" % code}
    return {"outcome": "completed"}


def max_runtime_minutes(job):
    """The job's own ceiling from the schedule, else the default. 0 or less
    switches the ceiling off for that job; an unreadable value falls back to the
    default rather than to no ceiling at all."""
    val = (load_schedule().get(job) or {}).get("maxRuntimeMinutes")
    if val is None:
        return DEFAULT_MAX_RUNTIME_MIN
    try:
        return float(val)
    except (TypeError, ValueError):
        return DEFAULT_MAX_RUNTIME_MIN


def guest_max_runtime_minutes(job):
    """The ceiling for a run in the GUEST LANE: `guestMaxRuntimeMinutes`, else
    the job's normal one. Guest-only (review round 2 of PR #788): a guest's
    ceiling is time the render's job may wait, so it is short, but the same job
    run normally keeps its own maxRuntimeMinutes (compound-brain's video step
    has no per-run cap and can legitimately take longer than a guest may)."""
    val = (load_schedule().get(job) or {}).get("guestMaxRuntimeMinutes")
    if val is None:
        return max_runtime_minutes(job)
    try:
        return float(val)
    except (TypeError, ValueError):
        return max_runtime_minutes(job)


def release(job, quiet=False, outcome="completed", reason=None):
    # A lock-exempt job never took the lock, so it has nothing to give back.
    # Without this it would fall through to the "you are not the holder" branch
    # and exit 64, which every caller reads as a failed run.
    if (load_schedule().get(job) or {}).get("lockExempt"):
        event(job, "release-noop", note="lockExempt: never held the lock",
              outcome=outcome)
        if not quiet:
            print("NOTE %s: lock-exempt, nothing to release" % job)
        return EX_OK

    # A guest gives back the guest lane, never the queue lock it ran beside.
    guest = _guest_holder(job)
    if guest:
        held = round(now() - guest.get("acquired_at", now()), 1)
        drop_lock(GUEST_DIR)
        extra = {"outcome": outcome, "lane": "guest"}
        if reason:
            extra["reason"] = reason
        event(job, "released", held_seconds=held, **extra)
        if not quiet:
            print("RELEASED %s (guest lane, held %ss, %s)" % (job, held, outcome))
        return EX_OK

    holder = read_holder()
    if holder is None:
        if os.path.isdir(LOCK_DIR):
            drop_lock()
            event(job, "released", note="no holder file", outcome=outcome)
            return EX_OK
        event(job, "release-noop", note="lock was not held")
        if not quiet:
            print("NOTE %s: lock was not held" % job)
        return EX_OK

    if holder.get("job") != job:
        # Releasing another job's lock is how one routine frees another's work
        # to be trampled. Refuse, and leave the lease to do its job.
        event(job, "release-refused", holder=holder.get("job"))
        print("REFUSED: %s does not hold the lock (%s does)" %
              (job, holder.get("job")), file=sys.stderr)
        return EX_USAGE

    held = round(now() - holder.get("acquired_at", now()), 1)
    drop_lock()
    extra = {"outcome": outcome}
    if reason:
        extra["reason"] = reason
    event(job, "released", held_seconds=held, **extra)
    if not quiet:
        print("RELEASED %s (held %ss, %s)" % (job, held, outcome))
    return EX_OK


def holds(job):
    """Do we still hold the lock? Returns (True, "") or (False, reason).

    The lease was advisory: nothing ever ASKED whether the lock was still ours.
    A job whose lease lapsed while the Mac slept, or whose lock was broken by a
    contender, carried on writing with no idea it had been replaced.
    """
    holder = _own_holder(job)[1]
    if holder is None:
        return False, "lock is not held by anyone"
    if holder.get("job") != job:
        return False, "lock is held by %s" % holder.get("job")
    if now() > holder.get("lease_until", 0):
        return False, "lease expired %.1f min ago" % (
            (now() - holder.get("lease_until", now())) / 60)
    return True, ""


def assert_held(job, quiet=False):
    """Fail loudly when a long-running step no longer holds the lock.

    Call this between phases. A lost lease must END the phase, not be noted in
    passing: the queue has already given the machine to somebody else.
    """
    ok, why = holds(job)
    if ok:
        if not quiet:
            print("OK %s: still holds the lock" % job)
        return EX_OK
    event(job, "lease-lost", reason=why)
    print("LOST LOCK: %s no longer holds the queue (%s). Stop this phase."
          % (job, why), file=sys.stderr)
    return EX_LOSTLOCK


def _own_holder(job):
    """(lock_dir, holder) for the lane this job holds: the guest lane when the
    caller is that guest (name and pid, see _guest_holder), else the queue
    lock, whoever holds it."""
    guest = _guest_holder(job)
    if guest:
        return GUEST_DIR, guest
    return LOCK_DIR, read_holder()


def heartbeat(job, lease_minutes=DEFAULT_LEASE_MIN):
    lane, holder = _own_holder(job)
    if holder is None or holder.get("job") != job:
        # Not a usage error. Somebody else has the machine, and the caller is
        # mid-run believing otherwise, so give it the distinct code it must act on.
        event(job, "lease-lost", reason=(
            "lock is not held by anyone" if holder is None
            else "lock is held by %s" % holder.get("job")))
        print("LOST LOCK: %s no longer holds the queue. Stop this phase." % job,
              file=sys.stderr)
        return EX_LOSTLOCK
    holder["lease_until"] = now() + lease_minutes * 60
    write_holder(holder, lane)
    event(job, "heartbeat", lease_minutes=lease_minutes, **_lane_tag(lane))
    return EX_OK


def run(job, cmd, lease_minutes, timeout_minutes=None, check_stale=True,
        ready_wait_minutes=None):
    """Wrapped mode: take the lock, run the command, always release.

    The lease is short and kept alive by a heartbeat thread, because the real
    enemy here is the Mac going to sleep. A suspended process is still ALIVE, so
    `kill -0` says it is fine and the lock stays held for the whole lease. On
    8 Aug 2026 drift-monitor held it for 4 hours 54 minutes while asleep and
    everything behind it was skipped for lateness.

    A heartbeat cannot be faked by a sleeping process: the thread is suspended
    too, the lease lapses within a couple of minutes, and the queue moves on.
    Long-running jobs stay safe because a job that is genuinely running keeps
    beating.
    """
    if lease_minutes == DEFAULT_LEASE_MIN:
        lease_minutes = WRAPPED_LEASE_MIN
    # WHEN THE JOB WAS CALLED, not when it got the lock (finding
    # 20261029-phase-2-1120). The slot runners label their report from the wall
    # clock at run start, which is AFTER the queue wait: on 28 Oct 2026 the
    # 13:20 task-manager slot acquired at 15:15 and headed its report "17:00
    # slot", overwrote that slot's report file, and the log then showed two
    # 17:00 rounds and no midday one. The trigger time is known only here, so
    # it is handed to the child and nothing downstream has to guess.
    queued_at = now()
    os.environ["JOB_QUEUE_QUEUED_AT"] = iso(queued_at)
    code = acquire(job, mode="wrapped", lease_minutes=lease_minutes,
                   timeout_minutes=timeout_minutes, check_stale=check_stale,
                   ready_wait_minutes=ready_wait_minutes)
    if code != EX_OK:
        # The wrapper never starts, so nothing else would write to the job's own
        # log and the day would look like it was never scheduled (4 Sep 2026).
        log_skipped_run(job, code, LAST_REFUSAL.get("reason")
                        if LAST_REFUSAL.get("job") == job else None)
        return code

    # The hold is written where this job's own history is kept, as it STARTS
    # (finding 20261103-phase-5-1173), not only when it ends.
    log_started_run(job, lease_minutes)
    started_at = now()

    # ─── THE WHOLE TREE, NOT JUST THE WRAPPER (finding 20260904-content-engine-459)
    #
    # `proc.terminate()` signals the immediate child only — the wrapper shell.
    # Everything it spawned (the Claude agent, an ffmpeg render) survived, so a
    # run stopped on LOST LOCK left its real work running with no lock at all,
    # writing alongside whoever now held the queue. That is the exact collision
    # this file exists to prevent, arriving through the door marked "stopped".
    #
    # So the child gets its own process group (start_new_session below) and the
    # signal goes to the GROUP. TERM first so a wrapper can trap it and write
    # its done line, KILL after the grace, exactly as before.
    running = {"proc": None, "lost": "", "code": None, "ceiling": ""}

    def signal_group(sig):
        """Signal the child's whole process group. Never raises: the group is
        already gone in the ordinary case, and that is a success, not an error."""
        proc = running["proc"]
        if proc is None:
            return False
        try:
            os.killpg(os.getpgid(proc.pid), sig)
            return True
        except (OSError, ProcessLookupError):
            # No group (start_new_session failed) — fall back to the one child
            # rather than signalling nothing at all.
            try:
                proc.send_signal(sig)
                return True
            except OSError:
                return False

    def _passthrough(signum, _frame):
        # The child is in its own session now, so it no longer receives the
        # terminal's signal by itself. Pass it on, or the wrapper exits and
        # leaves the work orphaned and unlocked.
        signal_group(signal.SIGTERM)
        release(job, quiet=True)
        sys.exit(128 + signum)

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, _passthrough)
        except (ValueError, OSError):
            pass

    import threading
    stop = threading.Event()

    # A lock-exempt job holds no lease, so there is nothing to keep alive — and
    # a heartbeat here would be actively dangerous: it would read the CURRENT
    # holder (some other job, quite legitimately), call that a lost lock, and
    # SIGKILL a child that never had one. Run the command, record it, done.
    exempt = bool((load_schedule().get(job) or {}).get("lockExempt"))

    # Which lock this run holds: the queue lock, or the guest lane beside
    # another job's background phase. The heartbeat keeps THAT one alive.
    _guest = read_holder(GUEST_DIR) or {}
    lane = GUEST_DIR if (_guest.get("job") == job
                         and _guest.get("pid") == os.getpid()) else LOCK_DIR

    def stop_child(reason):
        # TERM first, KILL only if it lingers. A wrapper script traps TERM and
        # writes its "done" line and log summary before dying; SIGKILL is
        # untrappable, so the 13:00 task-manager slot of 2 Sep 2026 died with
        # no done line, no score and no report — invisible to every monitor.
        #
        # Signalled to the GROUP so the wrapper's own children go with it
        # (finding 20260904-content-engine-459).
        proc = running["proc"]
        if proc is None:
            return
        if not signal_group(signal.SIGTERM):
            return
        try:
            proc.wait(timeout=STOP_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            signal_group(signal.SIGKILL)

    def beat():
        # Re-arm well inside the lease so an ordinary scheduling hiccup does not
        # drop the lock, but a genuine suspend does.
        write_failures = 0
        while not stop.wait(HEARTBEAT_SECONDS):
            holder = read_holder(lane)
            if not holder:
                # The lock lapsed (the Mac slept through the lease) or was
                # broken as debris, and NOBODY has taken it. There is no second
                # writer to collide with, so re-take it and carry on — killing a
                # run that nobody displaced only loses the work (27 Aug 2026,
                # prospecting: "lock is not held by anyone", run destroyed for
                # no contender at all).
                retaken = try_take_lock(job, "wrapped", WRAPPED_LEASE_MIN, lane)
                if retaken and lane == GUEST_DIR and not active_yield():
                    # A guest re-takes only while the phase it ran beside is
                    # still open. Once that job has gone back to its own next
                    # step the lane is shut, so this guest stops like any
                    # displaced run (same take-then-check as _guest_turn).
                    drop_lock(GUEST_DIR)
                    retaken = False
                if retaken:
                    event(job, "lock-retaken",
                          reason="lease had lapsed with no new holder",
                          **_lane_tag(lane))
                    continue
                holder = read_holder(lane)
            if not holder or holder.get("job") != job:
                # Losing the lock used to be advisory: the thread returned and
                # the job carried on writing, alongside whoever now holds the
                # queue. Two writers is the collision this whole file exists to
                # prevent, so a lost lock to ANOTHER JOB still ends the run.
                running["lost"] = ("lock is not held by anyone" if not holder
                                   else "lock is held by %s" % holder.get("job"))
                event(job, "lease-lost", reason=running["lost"])
                stop_child(running["lost"])
                return
            holder["lease_until"] = now() + WRAPPED_LEASE_MIN * 60
            try:
                write_holder(holder, lane)
                write_failures = 0
            except OSError as exc:
                # Returning here silently stopped the heartbeat, so the lease
                # lapsed a few minutes later and the run was killed for a
                # disk hiccup. Say so once and keep trying; the lease only
                # lapses if the failure persists for the whole lease.
                write_failures += 1
                if write_failures == 1:
                    event(job, "heartbeat-write-failed", reason=str(exc))

    ceiling_min = (guest_max_runtime_minutes(job) if lane == GUEST_DIR
                   else max_runtime_minutes(job))

    def watchdog():
        # Event.wait runs on the monotonic clock, so a sleeping Mac does not
        # use up the ceiling. Set by `stop` the moment the child exits.
        if stop.wait(ceiling_min * 60):
            return
        running["ceiling"] = "ran past its %g-minute ceiling" % ceiling_min
        event(job, "max-runtime", reason=running["ceiling"])
        stop_child(running["ceiling"])

    try:
        stall_min = float((load_schedule().get(job) or {}).get("cpuStallMinutes") or 0)
    except (TypeError, ValueError):
        stall_min = 0

    def cpu_stall_watchdog():
        """Stop a run whose whole process group has stopped using CPU.

        Opt-in per job (cpuStallMinutes). None from group_cpu_seconds is NOT MEASURED
        and resets nothing: it can never be the thing that kills a working job."""
        last = None
        still_since = None
        while not stop.wait(CPU_SAMPLE_SECONDS):
            proc = running["proc"]
            if proc is None:
                continue
            try:
                pgid = os.getpgid(proc.pid)
            except (OSError, ProcessLookupError):
                return
            total = group_cpu_seconds(pgid)
            if total is None:
                continue
            if last is None or total > last + 0.05:
                last, still_since = total, None
                continue
            still_since = still_since or now()
            if now() - still_since < stall_min * 60:
                continue
            running["ceiling"] = ("used no CPU for %g minutes (hung, not working): "
                                 "%.2fs of CPU in the whole process group"
                                 % (stall_min, total))
            event(job, "cpu-stall", reason=running["ceiling"], cpuSeconds=round(total, 2))
            stop_child(running["ceiling"])
            return

    ticker = None
    if not exempt:
        ticker = threading.Thread(target=beat, daemon=True)
        ticker.start()
    # The run's identity, for what the command calls back into this file:
    # `background` (only a run holding the QUEUE lock may declare a phase; a
    # guest just runs its step) and assert-held / heartbeat (a wrapped guest's
    # lane is matched on this pid). Cleared for a lock-exempt run, so a value
    # inherited from a parent run can never be used.
    if not exempt:
        os.environ["JOB_QUEUE_JOB"] = job
        os.environ["JOB_QUEUE_RUN_PID"] = str(os.getpid())
    else:
        os.environ.pop("JOB_QUEUE_JOB", None)
        os.environ.pop("JOB_QUEUE_RUN_PID", None)
    try:
        # Its own process group, so stop_child can take the whole tree down.
        proc = subprocess.Popen(cmd, start_new_session=True)
        running["proc"] = proc
        # Started only once the child exists, so it can never fire at nothing.
        # Covers lock-exempt jobs too: a hung exempt job holds no lock, but it
        # still holds the Mac.
        if ceiling_min > 0:
            threading.Thread(target=watchdog, daemon=True).start()
        if stall_min > 0:
            threading.Thread(target=cpu_stall_watchdog, daemon=True).start()
        code = proc.wait()
        running["code"] = code
        if running["ceiling"]:
            print("MAX RUNTIME: %s was stopped (%s)" % (job, running["ceiling"]),
                  file=sys.stderr)
            event(job, "finished", exit=EX_MAXRUNTIME, reason=running["ceiling"])
            return EX_MAXRUNTIME
        if running["lost"]:
            print("LOST LOCK: %s was stopped mid-run (%s)"
                  % (job, running["lost"]), file=sys.stderr)
            event(job, "finished", exit=EX_LOSTLOCK, reason=running["lost"])
            return EX_LOSTLOCK
        sig = signal_of(code)
        event(job, "finished", exit=code, **({"signal": sig} if sig else {}))
        return code
    finally:
        stop.set()
        # THE OTHER END OF THE START LINE (finding 20261023-queue-fixer-1054).
        # In the `finally` on purpose: a return path added later cannot forget
        # it, which is how the missing done line outlived the START-line fix.
        log_finished_run(job, running["code"], started_at,
                         running["ceiling"] or running["lost"] or None)
        if running["ceiling"]:
            release(job, quiet=True, outcome="failed", reason=running["ceiling"])
        elif not running["lost"]:
            release(job, quiet=True, **release_outcome(running["code"]))


class PhaseStopped(Exception):
    """A background phase was told to stop (TERM, HUP or INT)."""

    def __init__(self, signum):
        super().__init__("background phase stopped by signal %s" % signum)
        self.signum = signum


def _exit_status(code):
    """Popen's -N for a signal death, as the 128+N a shell expects."""
    return 128 - code if code is not None and code < 0 else code


def background(cmd, quiet=False):
    """Run `cmd` as a BACKGROUND PHASE of the queue run it is part of.

    WHY (15 Oct 2026). The nightly Content Engine held the queue lock from
    22:00:06 to 04:54:10 on 14-15 Oct (24,844 s), and for three to seven and a
    half hours on every night it ran from 25 Sep. About 4.7 hours of that night was
    `render.py run`: ffmpeg, stabilising and transcribing on local disk. Behind
    it apple-notes-bridge and feed-brain gave up after six hours on 14 AND
    15 Oct, compound-brain and photo-filer on 14 Oct, and a one-off inbox job
    three times at two hours each. The schedule's own notes had named the fix
    since 19 Sep: take the render out of the global lock.

    HOW. The run's queue lock does not move. It stays held by this job and kept
    alive by the run's own heartbeat, so a waiter on any version of this file
    still sees the queue held. This writes a phase marker, and while it stands a
    waiting job declared `backgroundSafe` may take the GUEST LANE (_guest_turn),
    one guest at a time. When the command ends the marker goes first, then this
    waits for a guest still inside to finish, then returns the command's own exit
    code. So the job's next step never runs beside a guest.

    WHY IT IS SAFE.
      * Nothing that waited before can start now: the queue lock is never free.
        A second render, a Playwright suite, the whisper audiobook run and every
        undeclared job wait for the whole run, exactly as before.
      * Only declared jobs run as guests, and they are short and light (the real
        schedule is held to that in tests/job-queue.test.js).
      * A marker from a killed phase is inert (active_yield checks the holder
        and the pid), and a run whose lock was lost refuses to start the
        command at all.
      * A phase stopped from outside (the run's ceiling, a lost lock, a TERM)
        does not wait for its guest, so its run can free the queue lock while
        the guest is still inside. acquire() takes the queue lock only with the
        guest lane empty, so the next job waits for that guest to leave.
      * Outside a queue run (a hand-started script, a test, or the first night
        after this merges, when the wrapper already running is the old code and
        exports no run identity) it simply runs the command, as before.
    """
    job = os.environ.get("JOB_QUEUE_JOB") or ""
    try:
        run_pid = int(os.environ.get("JOB_QUEUE_RUN_PID") or 0)
    except ValueError:
        run_pid = 0
    if not job or run_pid <= 0:
        if not quiet:
            print("background: not inside a queue run, so there is no queue to "
                  "share; running the step as before")
        return _exit_status(subprocess.call(cmd))

    ensure_dirs()
    guest = read_holder(GUEST_DIR) or {}
    if guest.get("job") == job and guest.get("pid") == run_pid:
        if not quiet:
            print("background: %s is itself a guest beside another job's phase; "
                  "running the step as before" % job)
        return _exit_status(subprocess.call(cmd))
    holder = read_holder()
    if not holder or holder.get("job") != job or holder.get("pid") != run_pid:
        why = ("nobody holds the queue" if not holder else
               "the queue is held by %s (pid %s), not by this run of %s (pid %s)"
               % (holder.get("job"), holder.get("pid"), job, run_pid))
        event(job, "background-refused", reason=why)
        print("LOST LOCK: %s cannot start a background phase: %s. Nothing was run."
              % (job, why), file=sys.stderr)
        return EX_LOSTLOCK

    me = os.getpid()
    what = " ".join(cmd)[:200]
    tmp = "%s.%d.tmp" % (YIELD_FILE, me)
    with open(tmp, "w") as f:
        json.dump({"job": job, "pid": me, "run_pid": run_pid, "since": now(),
                   "since_iso": iso(), "command": what}, f)
    os.replace(tmp, YIELD_FILE)
    started = now()
    event(job, "yielded", command=what,
          reason="background phase: jobs declared backgroundSafe may run beside it, one at a time")
    if not quiet:
        print("background: %s keeps the queue; light jobs may run beside this step" % job)

    def _stop(signum, _frame):
        raise PhaseStopped(signum)
    prev = {}
    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        try:
            prev[sig] = signal.signal(sig, _stop)
        except (ValueError, OSError):
            pass

    proc = None
    code = None
    try:
        try:
            proc = subprocess.Popen(cmd)
            code = proc.wait()
        finally:
            _clear_yield(me)          # 1. shut the lane: no new guest from here
        guest_wait = _drain_guests()  # 2. let a guest already inside finish
    except PhaseStopped as stop:
        # The command must not outlive its phase: a render still running with
        # no phase and, soon, no lock is two heavy jobs at once.
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=STOP_GRACE_SECONDS)
            except subprocess.TimeoutExpired:
                proc.kill()
        try:
            name = signal.Signals(stop.signum).name
        except (ValueError, AttributeError):
            name = "signal %s" % stop.signum
        event(job, "resumed", outcome="signalled", signal=name,
              background_seconds=round(now() - started, 1))
        return 128 + stop.signum
    finally:
        for sig, handler in prev.items():
            try:
                signal.signal(sig, handler)
            except (ValueError, OSError):
                pass

    sig = signal_of(code)
    event(job, "resumed", exit=code, background_seconds=round(now() - started, 1),
          guest_wait_seconds=guest_wait, **({"signal": sig} if sig else {}))
    # The run may keep its own tally of time lost to guests (content-engine's
    # 04:00 last-start rule counts it): one line of seconds per wait.
    tally = os.environ.get("JOB_QUEUE_DRAIN_FILE")
    if tally and guest_wait > 0:
        try:
            with open(tally, "a") as f:
                f.write("%.1f\n" % guest_wait)
        except OSError as exc:
            print("background: could not record %ss of guest wait in %s (%s)"
                  % (guest_wait, tally, exc), file=sys.stderr)
    if not quiet:
        print("background: %s has the queue to itself again (step exit %s, "
              "waited %ss for a guest)" % (job, code, guest_wait))
    return _exit_status(code)


def parse_event_ts(value):
    """Parse a queue-log timestamp into an aware UTC datetime, or None.

    The log carries both second and millisecond resolution (iso vs iso_ms), so
    this must accept either. An unreadable timestamp returns None and is skipped
    rather than guessed at.
    """
    if not value:
        return None
    v = str(value).strip()
    if v.endswith("Z"):
        v = v[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(v)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def read_events():
    """Yield every queue-log record. A missing log is an empty history, not an error."""
    try:
        with open(EVENTS) as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    yield json.loads(line)
                except json.JSONDecodeError:
                    continue
    except FileNotFoundError:
        return


# A mark that CLOSES the day, in the words routines actually use.
#
# Regression origin: 8 Sep 2026 (finding 20260908-daily-ops-497). completed_today
# matched a note of exactly "end" and nothing else, so every descriptive close
# silently did not count. Read straight off the live queue log, the marks written
# by real runs were:
#
#   "end"                                                        counted
#   "end: report written, phases 1-5 complete"                    DID NOT
#   "daily-ops complete: 5 phases, 2 PRs merged, main restored"    DID NOT
#   "daily-ops finished: 5 phases, PR #286 open on protected path" DID NOT
#
# Three of the four days that finished cleanly left the double-run guard open,
# and the guard exists precisely because a second full run started ten minutes
# after the first on 19 Aug 2026.
#
# The rule is deliberately narrow: strip the job's own name off the front, then
# the FIRST word must be one of these. "phase 1, 10 Aug run; mark added..." — a
# real start mark in the same log — still does not close the day.
END_WORDS = frozenset((
    "end", "ends", "ended", "finish", "finished",
    "complete", "completed", "done",
))


def is_end_mark(job, note):
    """Does this mark note close the day for `job`?"""
    text = (note or "").strip().lower()
    if not text:
        return False
    name = (job or "").strip().lower()
    if name and text.startswith(name):
        text = text[len(name):].lstrip(" :,-\u2014")
    first = re.split(r"[^a-z]+", text, maxsplit=1)[0]
    return first in END_WORDS


def completed_today(job, ref=None):
    """The London-local time `job` last stamped an END mark today, or None.

    A START mark alone must NOT count. A run that died halfway has to be
    resumable, and a start-only check cannot tell a dead run from a finished one
    — which is the distinction that matters. Only a matching end closes the day.

    Regression origin: 19 Aug 2026. daily-ops stamped 'end' at 14:12:19Z and a
    second full run started at 14:22:56Z, ten minutes later, because nothing
    asked the question (finding 20260819-daily-ops-252).
    """
    ref = ref or datetime.now(timezone.utc)
    today = ref.astimezone(LONDON).date()
    last = None
    for rec in read_events():
        if rec.get("job") != job or rec.get("state") != "mark":
            continue
        if not is_end_mark(job, rec.get("note")):
            continue
        ts = parse_event_ts(rec.get("ts"))
        if ts is None or ts > ref:
            continue
        if ts.astimezone(LONDON).date() != today:
            continue
        if last is None or ts > last:
            last = ts
    return last


def running_today(job, ref=None):
    """Is `job` part way through a run today? (start mark, no end after it).

    `completed_today` answers a different question — has it FINISHED — and the
    two are not opposites. A day with no marks at all answers "not finished" to
    one and "not running" to this one.

    Regression origin: 28 Dec 2026. monday-restart read "no end mark today" as
    "daily-ops is running", waited 80 minutes for a run that never started
    (the desktop app was signed out, so nothing was dispatched), then skipped
    the week's restart (finding 20261230-agent-dispatch-1835).
    """
    ref = ref or datetime.now(timezone.utc)
    today = ref.astimezone(LONDON).date()
    start = end = None
    for rec in read_events():
        if rec.get("job") != job or rec.get("state") != "mark":
            continue
        ts = parse_event_ts(rec.get("ts"))
        if ts is None or ts > ref or ts.astimezone(LONDON).date() != today:
            continue
        if is_end_mark(job, rec.get("note")):
            if end is None or ts > end:
                end = ts
        elif start is None or ts > start:
            start = ts
    if start is None:
        return None
    if end is not None and end >= start:
        return None
    return start


def status():
    ensure_dirs()
    break_stale_lock()
    holder = read_holder()
    waiting = sorted(os.listdir(TICKET_DIR))
    if holder:
        print("HELD by %s (%s, since %s, lease %.0f min left)" % (
            holder.get("job"), holder.get("mode"), holder.get("acquired_iso"),
            (holder.get("lease_until", now()) - now()) / 60))
    else:
        print("FREE")
    phase = active_yield()
    if phase:
        print("  in a background phase since %s: jobs declared backgroundSafe may "
              "run beside it, one at a time" % phase.get("since_iso"))
    guest = read_holder(GUEST_DIR)
    if guest:
        print("GUEST %s (%s, since %s, lease %.0f min left)" % (
            guest.get("job"), guest.get("mode"), guest.get("acquired_iso"),
            (guest.get("lease_until", now()) - now()) / 60))
    print("Waiting: %d" % len(waiting))
    for name in waiting:
        try:
            with open(os.path.join(TICKET_DIR, name)) as f:
                print("  %s" % json.load(f).get("job"))
        except (OSError, json.JSONDecodeError):
            print("  (unreadable ticket %s)" % name)
    return EX_OK


def sweep():
    """Reclaim a lock whose lease has run out, WITHOUT waiting for a contender.

    9 Aug 2026, finding 20260809-drift-029. break_stale_lock() was only ever
    called from inside acquire(), so an expired lease did nothing until the
    next job turned up and asked for the lock. On a quiet Saturday that is two
    days of a dead holder sitting on the queue, and `status` reported it as
    held the whole time — a crashed run and a working one looked identical.

    Nothing here needs a daemon. Call it from the start of daily-ops, and from
    anything else that runs on a clock.

    Exit 0 nothing wrong (no lock, or a live one) · 1 a stale lock was
    reclaimed, and that is worth reporting, not swallowing. The guest lane
    (see background()) is swept by the same rules.
    """
    guest_reclaimed = False
    if os.path.isdir(GUEST_DIR):
        guest = (read_holder(GUEST_DIR) or {}).get("job", "unknown")
        why = break_stale_lock(GUEST_DIR)
        if why:
            guest_reclaimed = True
            print("queue sweep: RECLAIMED the guest lane from %s — %s." % (guest, why))

    if not os.path.isdir(LOCK_DIR):
        print("queue sweep: no lock held.")
        return 1 if guest_reclaimed else EX_OK

    holder = read_holder() or {}
    job = holder.get("job", "unknown")
    held = now() - holder.get("acquired_at", now())
    reason = break_stale_lock()
    if reason:
        print("queue sweep: RECLAIMED the queue from %s — %s. It had held the "
              "lock for %.0f min. Anything queued behind it never ran."
              % (job, reason, held / 60))
        return 1

    left = (holder.get("lease_until", now()) - now()) / 60
    print("queue sweep: %s still holds the queue, lease live for another "
          "%.0f min." % (job, left))
    return 1 if guest_reclaimed else EX_OK


def main(argv=None):
    policy = allow_drive_placeholders()
    if sys.platform == "darwin" and policy != IOPOL_MATERIALIZE_DATALESS_FILES_ON:
        print("job-queue: WARNING the Drive placeholder policy reads %s, not %d: Drive folders this Mac "
              "has not opened lately will not open for this job" % (policy, IOPOL_MATERIALIZE_DATALESS_FILES_ON),
              file=sys.stderr)
    p = argparse.ArgumentParser(description="Serialise scheduled jobs.")
    sub = p.add_subparsers(dest="cmd", required=True)

    def common(sp):
        sp.add_argument("job")
        sp.add_argument("--lease", type=float, default=DEFAULT_LEASE_MIN,
                        help="minutes before the lock frees itself")
        sp.add_argument("--timeout", type=float, default=None,
                        help="minutes to wait for the queue before giving up "
                             "(default: this job's queueTimeoutMinutes in "
                             "job-schedule.json, else %d)" % DEFAULT_TIMEOUT_MIN)
        sp.add_argument("--no-stale-check", action="store_true")
        sp.add_argument("--ready-wait", type=float, default=None,
                        help="minutes to wait for network/Drive before deferring")
        sp.add_argument("--quiet", action="store_true")

    common(sub.add_parser("acquire"))
    sp = sub.add_parser("run")
    common(sp)
    # NOT argparse.REMAINDER. It silently swallowed the whole command when it
    # followed an optional flag, so `run <job> --no-stale-check -- cmd...`
    # parsed to an empty command and every wrapped job exited 64 without ever
    # running. Splitting on `--` before argparse sees it is unambiguous.
    sp.add_argument("cmd_args", nargs="*")

    sp = sub.add_parser("release")
    sp.add_argument("job")
    sp.add_argument("--quiet", action="store_true")
    sp.add_argument("--outcome", choices=OUTCOMES, default="completed",
                    help="did the job actually do its work? halted/partial keep it "
                         "out of the digest's 'Worked' list")
    sp.add_argument("--reason", help="one line, required in spirit when not completed")

    sp = sub.add_parser("heartbeat")
    sp.add_argument("job")
    sp.add_argument("--lease", type=float, default=DEFAULT_LEASE_MIN)

    # Long phases call this between steps. Exit 70 means the lock is gone and
    # the phase must stop; 0 means carry on.
    sp = sub.add_parser("assert-held")
    sp.add_argument("job")
    sp.add_argument("--quiet", action="store_true")

    # A long local step (the nightly render) inside a wrapped run: the run keeps
    # the queue and jobs declared backgroundSafe may run beside the step
    # (15 Oct 2026). Exits with the step's own code; 70 if the run lost its lock.
    sp = sub.add_parser("background",
                        help="run one step of a queued job as a background phase")
    sp.add_argument("--quiet", action="store_true")
    sp.add_argument("cmd_args", nargs="*")

    sub.add_parser("status")

    # Reclaim on EXPIRY, not on the next contender's arrival (finding
    # 20260809-drift-029). Exit 1 means it found and broke a stale lock.
    sub.add_parser("sweep", help="reclaim a lock whose lease has run out")

    sp = sub.add_parser("ready")
    sp.add_argument("job")

    sp = sub.add_parser("due")
    sp.add_argument("job")

    # For a job that must leave PROOF IT RAN without taking the lock. daily-ops
    # is the case: it holds the machine for an hour or two, so taking the lock
    # would block every short shell job behind it — but check-routines.py needs
    # evidence it ran, and "no evidence" is indistinguishable from "never
    # started". Writes one event, touches no lock state.
    sp = sub.add_parser("mark")
    sp.add_argument("job")
    sp.add_argument("--note", default="")
    # Finding 20260905-daily-ops-467: there was no way to say "this run is
    # finished" except by knowing that the note had to be the bare word "end".
    sp.add_argument("--end", action="store_true",
                    help="close the day: prefixes the note so the double-run "
                         "guard counts it")

    # The other half of `mark`: refuse a second full run on a day that already
    # finished one. Exits EX_SKIPPED (3), which the caller reads as "nothing
    # wrong, do not start", never as a failure.
    sp = sub.add_parser("rantoday")
    sp.add_argument("job")
    sp.add_argument("--now", default=None,
                    help="ISO timestamp to evaluate against, for back-testing")

    # "Is it running right now?", which is NOT the opposite of rantoday: a day
    # with no marks at all is neither finished nor running (28 Dec 2026).
    sp = sub.add_parser("runningtoday")
    sp.add_argument("job")
    sp.add_argument("--now", default=None,
                    help="ISO timestamp to evaluate against, for back-testing")

    argv = list(sys.argv[1:] if argv is None else argv)
    trailing = []
    if "--" in argv:
        cut = argv.index("--")
        argv, trailing = argv[:cut], argv[cut + 1:]

    a = p.parse_args(argv)

    if a.cmd == "acquire":
        return acquire(a.job, mode="cooperative", lease_minutes=a.lease,
                       timeout_minutes=a.timeout,
                       check_stale=not a.no_stale_check, quiet=a.quiet,
                       ready_wait_minutes=a.ready_wait)
    if a.cmd == "run":
        cmd = a.cmd_args + trailing
        if not cmd:
            print("ERROR: no command given for job %s" % a.job, file=sys.stderr)
            return EX_USAGE
        return run(a.job, cmd, a.lease, a.timeout, not a.no_stale_check,
                   ready_wait_minutes=a.ready_wait)
    if a.cmd == "release":
        return release(a.job, quiet=a.quiet, outcome=a.outcome, reason=a.reason)
    if a.cmd == "heartbeat":
        return heartbeat(a.job, a.lease)
    if a.cmd == "assert-held":
        return assert_held(a.job, quiet=a.quiet)
    if a.cmd == "background":
        cmd = a.cmd_args + trailing
        if not cmd:
            print("ERROR: no command given for the background phase", file=sys.stderr)
            return EX_USAGE
        return background(cmd, quiet=a.quiet)
    if a.cmd == "status":
        return status()
    if a.cmd == "sweep":
        return sweep()
    if a.cmd == "ready":
        cfg = load_schedule().get(a.job) or {}
        ok, why = preconditions_met(cfg)
        print("%s: %s (%s)" % (a.job, "ready" if ok else "NOT READY", why))
        return EX_OK if ok else EX_NOTREADY
    if a.cmd == "due":
        stale, late, reason = staleness(a.job, load_schedule())
        print("%s: %s (%s)" % (a.job, "STALE" if stale else "fresh", reason))
        return EX_SKIPPED if stale else EX_OK
    if a.cmd == "rantoday":
        ref = None
        if a.now:
            ref = parse_event_ts(a.now)
            if ref is None:
                print("ERROR: --now is not a readable ISO timestamp: %s" % a.now,
                      file=sys.stderr)
                return EX_USAGE
        done = completed_today(a.job, ref)
        if done:
            print("%s: ALREADY RAN TODAY (end mark at %s London). Do not start."
                  % (a.job, done.astimezone(LONDON).strftime("%Y-%m-%d %H:%M")))
            return EX_SKIPPED
        print("%s: no end mark today, safe to start" % a.job)
        return EX_OK
    if a.cmd == "runningtoday":
        ref = None
        if a.now:
            ref = parse_event_ts(a.now)
            if ref is None:
                print("ERROR: --now is not a readable ISO timestamp: %s" % a.now,
                      file=sys.stderr)
                return EX_USAGE
        live = running_today(a.job, ref)
        if live:
            print("%s: RUNNING (start mark at %s London, no end after it)"
                  % (a.job, live.astimezone(LONDON).strftime("%Y-%m-%d %H:%M")))
            return EX_OK
        print("%s: not running (no start mark today, or its run has ended)" % a.job)
        return EX_SKIPPED
    if a.cmd == "mark":
        note = a.note
        if getattr(a, "end", False) and not is_end_mark(a.job, note):
            note = ("end: %s" % note) if note else "end"
        rec = event(a.job, "mark", note=note)
        a.note = note
        # THE NOTE DECIDES THE WORDING (finding 387, 28 Aug 2026). The event was
        # always right — {state: mark, note: "end"} — but the console said
        # "marked as running" for it, so an END stamp read as a START. A later
        # run trusting the console instead of the log would conclude the end mark
        # failed and re-stamp, or treat a finished day as unfinished.
        print("%s: marked as %s at %s"
              % (a.job, "FINISHED" if is_end_mark(a.job, a.note) else "running",
                 rec["ts"]))
        return EX_OK
    return EX_USAGE


if __name__ == "__main__":
    sys.exit(main())
