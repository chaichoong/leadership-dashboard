#!/usr/bin/env python3
"""One message each morning covering every scheduled job on this Mac.

Replaces the scatter of per-routine Slack DMs. Says what ran, what queued, what
was skipped for being too late, what the routines found, and what needs Kevin.

THE CONTROL
-----------
A digest that reports "all clear" when nothing ran is worse than no digest, and
this codebase has been bitten by exactly that: a nightly publisher failed with a
401 for days while every log said fine. So:

  * The jobs expected in the window are DERIVED from job-schedule.json, not
    hardcoded. A job added to the schedule is watched from that moment.
  * Zero queue events in 26 hours is an ALARM, not a pass. That means the queue
    itself stopped, which is the failure mode this whole feature could
    introduce.
  * Skipped and queued-away jobs are reported as such. They never read as
    successes.

Exit code is 1 when the digest contains anything needing attention, so the
launchd wrapper records a real failure rather than a clean run.
"""

import importlib.util
import json
import os
import sys
import time
from datetime import datetime, timedelta

HOME = os.path.expanduser("~")
LOGDIR = os.environ.get("JOB_LOG_DIR", os.path.join(HOME, "knowledge-os/logs"))
QUEUE_DIR = os.environ.get("JOB_QUEUE_DIR", os.path.join(LOGDIR, "queue"))
EVENTS = os.path.join(QUEUE_DIR, "queue-events.jsonl")
STATUS = os.path.join(LOGDIR, "job-status.jsonl")
FINDINGS = os.environ.get("FINDINGS_FILE", os.path.join(LOGDIR, "findings-queue.jsonl"))
# WEBHOOK_FILE retired 1 Sep 2026 with post_to_slack (Slack cleanup ruling).

WINDOW_HOURS = 26

# ─── WHAT "daily-ops FINISHED" LOOKS LIKE ────────────────────────────
#
# 17 Aug 2026 (finding 20260818-ceo-memory-sweep-215). daily-ops marked at
# 06:07, then died at 07:59 when a huddle subagent stalled. Phases 3-9 never
# ran: no task sweep, no drift file, no agent dispatch, no CEO memory sweep.
# The 08:30 guard printed "healthy" because a start mark is all it looked for.
# Kevin was told nothing for a full day.
#
# A start is not a run. The guard now asks a second question later in the
# morning: did it FINISH? Two independent ways to answer yes, because one of
# them is written by the component being checked and the other is not:
#
#   1. the end mark daily-ops phase 9 writes (note "end") — cheap, explicit;
#   2. today's artefacts on disk — the reports phases 4 and 5 leave behind.
#      Nothing new writes these. They are the evidence 17 Aug was missing, and
#      they are what makes this check work on a run that died before it could
#      possibly have written an end mark.
#
# Either one passes. Both absent, after the completion hour, alarms.
DAILY_OPS_END_NOTE = "end"

# 06:05 start, an hour or two expected. 11:00 London leaves generous room for a
# slow morning while still beating Kevin to the question. Deliberately NOT the
# same hour as the start check: a run in progress at 09:00 is normal.
COMPLETION_HOUR_LONDON = 11

_here = os.path.dirname(os.path.abspath(__file__))
# Where phases 4 and 5 leave their reports. Env-overridable so the guard's
# tests can point it at a fixture directory instead of the live repo.
MONITORING_DIR = os.environ.get(
    "MONITORING_DIR", os.path.join(os.path.dirname(_here), "monitoring"))
_spec = importlib.util.spec_from_file_location("jq", os.path.join(_here, "job-queue.py"))
jq = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(jq)


def read_jsonl(path, since_ts):
    out = []
    if not os.path.exists(path):
        return out
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            # queue-events.jsonl carries milliseconds, job-status.jsonl does not.
            # Read both rather than silently dropping every line from one file,
            # which would show as a suspiciously quiet morning.
            try:
                stamp = rec["ts"].replace("Z", "").split(".")[0]
                t = time.mktime(time.strptime(stamp, "%Y-%m-%dT%H:%M:%S")) - time.timezone
            except (KeyError, ValueError):
                continue
            if t >= since_ts:
                rec["_t"] = t
                out.append(rec)
    return out


# A job due in the last few minutes may be sitting in the queue right now.
# Flagging it as missing would make the digest cry wolf every time it happened
# to run while something was still waiting its turn.
GRACE_MINUTES = float(os.environ.get("DIGEST_GRACE_MINUTES", "45"))

# How many scheduled days a job may miss in a row before the digest shouts.
#
# WHY THIS EXISTS (8 Aug 2026)
# ----------------------------
# task-hygiene-sweep did no work for four days straight and every morning read as
# normal. Each single day had an innocent explanation the digest reported quietly:
# 6 Aug halted on schema drift, 7 Aug skipped-stale after the Mac woke late, 8 Aug
# deferred on a wake-up DNS drop, then skipped-stale, then acquired the lock and
# halted on the same schema drift again. A skip is a shrug; four skips is an
# outage. Only the RUN of days makes it visible, and nothing was counting the run.
MISS_ALARM_DAYS = int(os.environ.get("DIGEST_MISS_ALARM_DAYS", "3"))
MISS_LOOKBACK_DAYS = 21


def read_jsonl_all(path):
    """Whole file, no window. The consecutive-miss count needs history the 26-hour
    window deliberately throws away."""
    out = []
    if not os.path.exists(path):
        return out
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return out


def _local_day(rec):
    """The local calendar day a log line belongs to, or None if unparseable.

    Both logs stamp UTC. The crons fire in local time, so comparing a UTC day
    against a cron day would misfile every job either side of midnight.
    """
    try:
        stamp = rec["ts"].replace("Z", "").split(".")[0]
        t = time.mktime(time.strptime(stamp, "%Y-%m-%dT%H:%M:%S")) - time.timezone
    except (KeyError, ValueError):
        return None
    return datetime.fromtimestamp(t).date()


def _local_dt(rec):
    """The local wall-clock time of a log line (naive, like the crons), or None."""
    try:
        return (datetime.fromisoformat(rec["ts"].replace("Z", "+00:00"))
                .astimezone().replace(tzinfo=None))
    except (KeyError, ValueError, AttributeError):
        return None


# ─── A COMPLETION TEST A JOB CAN NEVER PASS IS NOT A CHECK ───────────
#
# Finding 20260919-daily-ops-phase2-excepti-549. The digest of 19 Sep 2026 led
# with two red lines that were both false, and buried the one real four-night
# outage under them:
#
#   :no_entry: daily-ops      — no completed run in 21 scheduled days
#   :no_entry: data-invariants — no completed run in 13 scheduled days
#
# Neither job had stopped. They simply do not write the event the test looks
# for. daily-ops deliberately never takes the lock (holding it for two hours
# would block every short shell job behind it), so it writes `mark` events and
# never `released`. data-invariants EXITS 1 BY DESIGN when it finds a violation
# — that is the whole point of it — so run-job.sh records ok:false every single
# morning it does its job properly.
#
# So the default rule is right for most jobs and impossible for these two, and
# an alarm that can never go green is indistinguishable, to the person reading
# it, from a real outage. `completedWhen` in job-schedule.json names the rule:
#
#   (absent)    released with outcome completed, or a job-status line with ok
#   "end-mark"  a `mark` event whose note begins "end" — the end mark the job
#               writes for itself when its last phase finishes
#   "ran"       it ran at all: any lifecycle event or status line. For a job
#               whose non-zero exit MEANS "ran and found something", the exit
#               code answers a different question and is reported separately —
#               the `:x: data-invariants — exit code 1` line already carries it,
#               so counting it here as well was pure double counting.
#
# The control that stops this coming back is in tests/job-queue.test.js:
# `completion_rule_reachable()` below states, for each rule, which event shapes
# can satisfy it, and the test fails if any enabled scheduled job's rule cannot
# be satisfied by the events that job actually wrote. A check nobody can pass
# now fails the digest's own suite instead of Kevin's morning.
COMPLETION_RULES = ("released", "end-mark", "ran")
DAILY_OPS_END_NOTE_PREFIX = "end"


def completion_rule(cfg):
    """The rule named for this job, falling back to the default. An unknown
    value falls back too, and the selftest names it — a typo must not quietly
    turn the check off."""
    rule = (cfg or {}).get("completedWhen")
    return rule if rule in COMPLETION_RULES else "released"


LIVE_TASKS = os.path.join(HOME, ".claude/scheduled-tasks")
TRACKED_TASKS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                             ".claude/scheduled-tasks")


def end_mark_is_written(job):
    """Does anything actually WRITE this job's end mark?

    A JOB THAT HAS NEVER FINISHED IS NOT A RULE THAT CANNOT BE SATISFIED
    (4 Dec 2026, finding 20261204-queue-fixer-1573). build-slot became its own
    routine on 2 Dec with completedWhen end-mark, fired once on 3 Dec and died
    before its last step, so its log held a start mark and no end mark — and the
    control below read that as a rule nothing could ever satisfy, which turned
    main red on tests/job-schedule-grading.test.js and stopped every pull request
    merging (merge-pr.py tests the merge result, so no branch gets round it).
    Its rule was reachable all along: the routine's own SKILL.md runs
    `job-queue.py mark <job> --end`, and build-lane.py already reads that mark.

    So the question is asked of the instructions, not of the history: the live
    copy first, then the tracked mirror. A job nothing anywhere marks still comes
    back False, which is what the control exists for.
    """
    if not job:
        return False
    needle = "mark %s --end" % job
    for base in (LIVE_TASKS, TRACKED_TASKS):
        try:
            with open(os.path.join(base, job, "SKILL.md"), encoding="utf-8") as fh:
                if needle in fh.read():
                    return True
        except OSError:
            continue
    return False


def completion_rule_reachable(rule, events, statuses, job=None):
    """Can this rule EVER be satisfied by these log lines? The control.

    Returns True/False. Used by the digest's selftest, not by the digest: the
    question it answers is "is this check capable of going green", which is a
    different question from "did the job work today".
    """
    if rule == "end-mark":
        if any(e.get("state") == "mark"
               and (e.get("note") or "").startswith(DAILY_OPS_END_NOTE_PREFIX)
               for e in events):
            return True
        # No end mark yet. That is only evidence of a bad rule when nothing writes one.
        return end_mark_is_written(job)
    if rule == "ran":
        return bool(events) or bool(statuses)
    if (any(e.get("state") == "released"
            and e.get("outcome", "completed") == "completed" for e in events)
            or any(s.get("ok") for s in statuses)):
        return True
    # A JOB WHOSE RUNS HAVE ALL FAILED IS NOT A RULE NOTHING CAN SATISFY either (review of PR 1082,
    # round 1). The end-mark branch above was taught this; the default branch read a new job whose
    # first runs failed or died before release the same wrong way, and it would turn main red the
    # same way. A job that releases at all, or writes a status line at all, HAS the mechanism that
    # can say "completed": it simply has not said it yet. A job that only ever writes marks still
    # comes back False, which is the case this control was built for.
    return any(e.get("state") == "released" for e in events) or bool(statuses)


def good_days(job, all_events, all_statuses, rule="released"):
    """Local days on which this job actually finished its work.

    Taking the lock is NOT finishing the work. `released` now carries an outcome;
    a line without one predates the change and is read as completed, so old history
    stays honest rather than retroactively alarming.

    `rule` comes from completion_rule() — see the block above.
    """
    days = set()
    for rec in all_events:
        if rec.get("job") != job:
            continue
        state = rec.get("state")
        if rule == "end-mark":
            if state != "mark":
                continue
            if not (rec.get("note") or "").startswith(DAILY_OPS_END_NOTE_PREFIX):
                continue
        elif rule == "ran":
            # Anything but the two states that mean it never got going.
            if state in ("queued", "queue-timeout", "skipped-stale"):
                continue
        else:
            if state != "released":
                continue
            if rec.get("outcome", "completed") != "completed":
                continue
        d = _local_day(rec)
        if d:
            days.add(d)
    for rec in all_statuses:
        if rec.get("job") != job:
            continue
        # "ran" grades on attendance, never on the exit code: for these jobs a
        # non-zero exit is the finding, not a failure to run.
        if rule != "ran" and not rec.get("ok"):
            continue
        d = _local_day(rec)
        if d:
            days.add(d)
    return days


def first_seen(job, all_events, all_statuses):
    """The earliest day either log mentions this job at all.

    Before that day we have NO EVIDENCE, and no evidence is not evidence of
    failure. The queue log only begins 2026-08-06; without this floor a job with a
    two-day history was reported as having missed 21 straight days, which is the
    silent-zero trap running backwards — a wrong number that reads as an emergency.
    """
    days = []
    for rec in list(all_events) + list(all_statuses):
        if rec.get("job") != job:
            continue
        d = _local_day(rec)
        if d:
            days.append(d)
    return min(days) if days else None


def consecutive_misses(cfg, done, now_dt, floor=None):
    """How many scheduled days in a row this job was due and did not complete.

    Counting starts YESTERDAY. Today's occurrence may still be queued behind
    another job, and a digest that cries wolf gets muted, which costs more than
    the day of latency.

    Returns 0 when the logs do not reach back far enough to prove a run of misses.
    An unprovable alarm is worse than a late one: it trains Kevin to ignore the line.
    """
    cron = cfg.get("cron")
    if not cron:
        return 0
    if floor is None:
        # Neither log has ever mentioned this job. That may be a wiring gap, which
        # the "was due, no run recorded" line already reports; it is not a run of
        # failures, and claiming 21 missed days would be inventing history.
        return 0
    if now_dt.date() in done:
        # It completed today. Whatever happened before, the run is broken and the
        # alarm would be stale noise.
        return 0
    misses = 0
    for back in range(1, MISS_LOOKBACK_DAYS + 1):
        day = now_dt - timedelta(days=back)
        if day.date() < floor:
            # Ran out of history before reaching the alarm threshold. Say nothing.
            return 0
        if not jq.day_matches(cron, day):
            continue
        if day.date() in done:
            break
        misses += 1
    return misses


# A queue-timeout on ONE night is a busy machine. The SAME job timing out on
# consecutive scheduled nights is a job that has stopped, and until 19 Sep 2026
# both read as the same patient :hourglass: line. Five of them sat under two
# false red lines for four nights (finding 549) and nothing said "this is now
# the fourth night".
TIMEOUT_ESCALATE_RUNS = 2


def timeout_streak(job, cfg, all_events, now_dt):
    """Consecutive scheduled days, counting back from yesterday, on which this
    job gave up waiting for the queue. 0 when it is not a run."""
    cron = cfg.get("cron")
    if not cron:
        return 0
    days = set()
    for rec in all_events:
        if rec.get("job") != job or rec.get("state") != "queue-timeout":
            continue
        d = _local_day(rec)
        if d:
            days.add(d)
    if not days:
        return 0
    streak = 0
    for back in range(1, MISS_LOOKBACK_DAYS + 1):
        day = now_dt - timedelta(days=back)
        if not jq.day_matches(cron, day):
            continue
        if day.date() not in days:
            break
        streak += 1
    return streak


def expected_in_window(schedule, now_dt):
    """Jobs whose cron should have fired in the last WINDOW_HOURS."""
    start = now_dt - timedelta(hours=WINDOW_HOURS)
    cutoff = now_dt - timedelta(minutes=GRACE_MINUTES)
    expected = []
    for job, cfg in schedule.items():
        if job.startswith("_") or not isinstance(cfg, dict) or not cfg.get("cron"):
            continue
        # A task switched off in the scheduler is not a missing run.
        if cfg.get("enabled") is False:
            continue
        due = jq.last_scheduled(cfg["cron"], ref=now_dt)
        if due and start <= due <= cutoff:
            expected.append((job, due))
    return sorted(expected, key=lambda x: x[1])


def build(now_dt=None):
    now_dt = now_dt or datetime.now()
    since = time.time() - WINDOW_HOURS * 3600

    schedule = jq.load_schedule()
    events = read_jsonl(EVENTS, since)
    statuses = read_jsonl(STATUS, since)

    by_job = {}
    for e in events:
        by_job.setdefault(e["job"], []).append(e)

    last_status = {}
    for s in statuses:
        last_status[s["job"]] = s

    ran, failed, skipped, timed_out, never = [], [], [], [], []
    halted = []

    # Run-of-days check, over the whole log rather than the 26-hour window. This is
    # the part that turns four innocent-looking mornings into one alarm.
    all_events = read_jsonl_all(EVENTS)
    all_statuses = read_jsonl_all(STATUS)
    stalled = []
    for job, cfg in schedule.items():
        if job.startswith("_") or not isinstance(cfg, dict) or not cfg.get("cron"):
            continue
        if cfg.get("enabled") is False:
            continue
        misses = consecutive_misses(
            cfg,
            good_days(job, all_events, all_statuses, rule=completion_rule(cfg)),
            now_dt,
            floor=first_seen(job, all_events, all_statuses),
        )
        if misses >= MISS_ALARM_DAYS:
            stalled.append((job, misses))
    stalled.sort(key=lambda x: -x[1])

    cfg_for = {j: c for j, c in schedule.items() if isinstance(c, dict)}
    for job, due in expected_in_window(schedule, now_dt):
        states = [e["state"] for e in by_job.get(job, [])]
        st = last_status.get(job)

        # Held the lock but did not finish. Neither of these may read as a success.
        #
        #   released with outcome != completed  the routine itself said it bailed
        #   acquired, then lock-broken          the lease expired and it never
        #                                       released — it died mid-run
        #
        # On 8 Aug 2026 masterplan-sync and drift-monitor both had their locks
        # broken on lease expiry and both appeared under "Worked", because
        # `acquired` was the only thing being checked.
        lifecycle = [e for e in by_job.get(job, [])
                     if e["state"] in ("acquired", "released", "lock-broken")]
        last_life = lifecycle[-1] if lifecycle else None
        bailed = None
        if last_life and last_life["state"] == "released":
            if last_life.get("outcome", "completed") != "completed":
                bailed = last_life.get("reason") or last_life["outcome"]
        elif last_life and last_life["state"] in ("lock-broken", "acquired"):
            # A wrapped job that ran long has its lock broken by the next waiter,
            # then finds its own release refused — so lock-broken is its last
            # lifecycle event even though it finished fine. run-job.sh recorded the
            # truth in job-status.jsonl, so believe that over the lock when it exists.
            # Without this, compound-brain (exit 0 at 07:51) was reported as having
            # done no work.
            if not (st and st.get("ok")):
                bailed = (last_life.get("reason")
                          or "took the lock and never released it")

        if bailed:
            halted.append((job, bailed))
        elif "skipped-stale" in states and "acquired" not in states:
            ev = [e for e in by_job[job] if e["state"] == "skipped-stale"][-1]
            skipped.append((job, ev.get("reason", "too late")))
        elif "queue-timeout" in states and "acquired" not in states:
            ev = [e for e in by_job[job] if e["state"] == "queue-timeout"][-1]
            timed_out.append((job, ev.get("behind") or "another job",
                              timeout_streak(job, cfg_for.get(job) or {},
                                             all_events, now_dt)))
        elif "acquired" in states:
            if st and not st.get("ok", True):
                failed.append((job, st.get("reason", "reported a failure")))
            else:
                ran.append(job)
        elif completion_rule(cfg_for.get(job)) == "end-mark" and "mark" in states:
            # A cooperative routine (daily-ops) never takes the lock, so it
            # writes `mark` events and no `acquired`. Until 29 Sep 2026 this
            # chain had no branch for it: every morning it fell through to
            # "was due, no run recorded" on a job that had run, which kept the
            # digest's alarm on for good. Graded here on its own end mark for
            # THIS run, the same rule the stalled check already uses.
            marks = [e for e in by_job[job] if e["state"] == "mark"
                     and (_local_dt(e) or due) >= due - timedelta(hours=1)]
            if any((e.get("note") or "").startswith(DAILY_OPS_END_NOTE_PREFIX)
                   for e in marks):
                ran.append(job)
            elif marks:
                failed.append((job, "started but has left no end mark yet"))
            else:
                never.append(job)
        elif st is not None:
            # Ran without touching the queue. Expected for the jobs marked
            # queued:false (they report on or clean up after the queue); a
            # wiring gap for anything else. Either way it ran, so grade it on
            # what run-job.sh recorded.
            if st.get("ok"):
                ran.append(job)
            else:
                failed.append((job, st.get("reason", "failed")))
        else:
            never.append(job)

    # Findings
    open_findings = []
    if os.path.exists(FINDINGS):
        os.environ["FINDINGS_FILE"] = FINDINGS
        spec = importlib.util.spec_from_file_location(
            "fnd", os.path.join(_here, "findings.py"))
        fnd = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(fnd)
        open_findings = [r for r in fnd.current_state().values()
                         if r["status"] in ("open", "claimed")]

    # Routine stacking check. Deliberately duplicated here as well as in the
    # routine's own phase 1: if daily-ops does not run at all, its self-check
    # does not run either, and a second routine quietly firing every morning is
    # exactly the situation where that happens.
    #
    # Gated on daily-ops being IN THE SCHEDULE THIS DIGEST WATCHES, and pointed
    # at THIS DIGEST'S events file. Before 15 Aug 2026 it read the production
    # log unconditionally, so every fixture test of the digest was secretly
    # asserting the health of the real machine: the suite went red the morning
    # the real daily-ops failed to start, on tests that had nothing to do with
    # it — pass/fail tracking live state is theatre in both directions.
    stacking = None
    if "daily-ops" in schedule:
        try:
            os.environ["JOB_QUEUE_EVENTS"] = EVENTS
            spec = importlib.util.spec_from_file_location(
                "cr", os.path.join(_here, "check-routines.py"))
            cr = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(cr)
            code, res = cr.check()
            if code != 0:
                stacking = res.get("reason")
        except Exception as e:        # never let the check take the digest down
            stacking = "could not verify the routine list: %s" % e

    lines = []
    alarm = False

    if stacking:
        alarm = True
        lines.append(":rotating_light: *Routine stacking* — %s" % stacking)
        lines.append("")

    # Every job skipped and nothing ran. Decided ONCE, here, because it colours
    # the headline and raises the alarm further down. Two copies of the same
    # condition would eventually disagree, and the disagreement Kevin would see
    # is a green tick sitting directly above a red alarm.
    all_skipped = bool(skipped) and not ran and not failed and len(skipped) >= 3

    # The control fires first and loudest.
    if not events:
        alarm = True
        lines.append(":rotating_light: *The job queue recorded nothing in %d hours.*"
                     % WINDOW_HOURS)
        lines.append("Nothing below can be trusted. Check job-queue.py and launchd.")
    else:
        headline = "%d ran" % len(ran)
        for label, group in (("failed", failed), ("halted", halted),
                             ("skipped", skipped),
                             ("queued out", timed_out), ("no record", never)):
            if group:
                headline += ", %d %s" % (len(group), label)
        # A morning where nothing ran is not a tick. Skips alone stay green on
        # purpose — a couple of late jobs is a normal morning — but "0 ran" is
        # the outage this whole digest exists to catch, and it read as :white_
        # check_mark: on the phone with the alarm hidden a line below it
        # (Kevin, 28 Aug 2026). Same icon as the queue-silence control, because
        # it means the same thing: nothing worked.
        if all_skipped:
            icon = ":rotating_light:"
        elif failed or never or timed_out or halted or stalled:
            icon = ":warning:"
        else:
            icon = ":white_check_mark:"
        lines.append("%s Scheduled jobs: %s." % (icon, headline))

    # Loudest after the queue-silence control: a job that has been quietly failing
    # to do its work for days. Each individual morning had an innocent reason.
    for job, misses in stalled:
        alarm = True
        lines.append(":no_entry: *%s* — no completed run in %d scheduled days. "
                     "Each day looked like a normal skip; the run is the problem."
                     % (job, misses))

    for job, reason in halted:
        alarm = True
        lines.append(":octagonal_sign: *%s* — took the lock but did not complete (%s)."
                     % (job, reason))

    for job, reason in failed:
        alarm = True
        lines.append(":x: *%s* — %s" % (job, reason))
    for job in never:
        alarm = True
        lines.append(":grey_question: *%s* — was due, no run recorded." % job)
    for job, behind, streak in timed_out:
        alarm = True
        if streak + 1 >= TIMEOUT_ESCALATE_RUNS:
            lines.append(":no_entry: *%s* — gave up waiting behind %s for the "
                         "%d%s scheduled run running. It is not being delayed, "
                         "it is not running at all."
                         % (job, behind, streak + 1,
                            {1: "st", 2: "nd", 3: "rd"}.get(
                                (streak + 1) if (streak + 1) < 20 else 0, "th")))
        else:
            lines.append(":hourglass: *%s* — gave up waiting behind %s." % (job, behind))
    # One line for every skip, not one line per skip. The per-job version read
    # "skipped, due 2026-08-19 22:40, 1380 min late, limit 300" ten times over and
    # Kevin called it gobbledygook (21 Aug 2026). The detail is still in
    # queue-events.jsonl for whoever is fixing it.
    if skipped:
        lines.append(":fast_forward: %d skipped because the Mac woke too late for "
                     "them to be useful: %s"
                     % (len(skipped), ", ".join(sorted(j for j, _ in skipped))))
    # Every job skipped and nothing ran is one fault, not ten shrugs. Seen 20 and
    # 21 Aug 2026: "0 ran, 10 skipped" two mornings running, each skip "1380 min
    # late", and nobody read it as an outage because each line looked routine.
    if all_skipped:
        alarm = True
        lines.append(":rotating_light: *Every job was skipped and none ran.* That is "
                     "one problem, not %d: either the Mac slept through the whole "
                     "day or the queue's idea of the time is wrong. The fixer needs "
                     "to look at job-queue.py and the wake times." % len(skipped))
    if ran:
        lines.append("Worked: " + ", ".join(sorted(ran)))

    if open_findings:
        crit = [f for f in open_findings if f.get("severity") in ("critical", "high")]
        lines.append("")
        lines.append("*Findings waiting for the fixer: %d* (%d high or critical)"
                     % (len(open_findings), len(crit)))
        for f in crit[:3]:
            lines.append("  • [%s] %s — %s" % (f.get("severity"), f["routine"], f["title"]))
        if len(open_findings) > len(crit):
            lines.append("  • plus %d medium or low" % (len(open_findings) - len(crit)))
        alarm = alarm or bool(crit)

    return "\n".join(lines), alarm


def guard(now_dt=None):
    """--guard mode: has daily-ops actually STARTED today? Early and loud.

    Exists because of 15 Aug 2026: the scheduler stamped lastRunAt at 06:20 and
    delivered the run to no session at all — no transcript, no phase-1 mark, no
    reports. The full digest caught it, but not until its own run time, and
    Kevin noticed first. This is the same check pulled forward: silent when the
    mark exists, one loud message when it does not.

    Since 18 Aug 2026 it asks a SECOND question from 11:00 London: did the run
    finish? See DAILY_OPS_END_NOTE above — a start is not a run, and on 17 Aug
    a start mark was all it took to report a dead morning as healthy.

    The scheduler's lastRunAt is deliberately NOT consulted. It was stamped that
    morning while nothing ran, which makes it an assertion by the component
    being checked. The phase-1 queue mark is written by the run itself doing
    work, so its absence is the ground truth.

    Gated on LONDON time in code, not in the launchd hour: the Mac's local
    timezone moves with Kevin (France now, UK later), and the Cloudflare cron
    incident already proved schedule-time day/hour maths silently drifts.
    Returns an exit code.
    """
    from zoneinfo import ZoneInfo
    now_ldn = (now_dt or datetime.now(ZoneInfo("Europe/London")))
    if now_ldn.tzinfo is None:
        now_ldn = now_ldn.replace(tzinfo=ZoneInfo("Europe/London"))
    # The run fires at 06:05 London and marks within minutes. 08:00 leaves room
    # for a slow wake without letting a dead morning go unreported for hours.
    if now_ldn.hour < 8:
        print("guard: before 08:00 London, too early to judge")
        return 0

    today = now_ldn.strftime("%Y-%m-%d")
    started = False
    finished = False
    for rec in read_jsonl_all(EVENTS):
        if rec.get("job") != "daily-ops":
            continue
        # "state", not "event" — job-queue.py:153 writes {"ts","job","state"}
        # and check-routines.py reads the same key. The first cut of this guard
        # read "event", which matches NOTHING, so it would have alarmed every
        # single morning including healthy ones. It passed a live dry-run only
        # because that morning genuinely had no mark: right answer, wrong
        # reason. Caught when the fixtures were corrected to the real shape.
        if rec.get("state") not in ("acquired", "started", "mark"):
            continue
        ts = rec.get("ts", "")
        try:
            when = datetime.fromisoformat(ts.replace("Z", "+00:00"))
            local_day = when.astimezone(ZoneInfo("Europe/London")).strftime("%Y-%m-%d")
        except ValueError:
            continue
        if local_day == today:
            started = True
            # Phase 9 stamps a second mark noted "end". Keep scanning past the
            # start mark rather than breaking, or the end mark is never seen.
            if (rec.get("note") or "").strip().lower() == DAILY_OPS_END_NOTE:
                finished = True

    if started:
        return guard_completion(now_ldn, today, finished)

    msg = (":rotating_light: *daily-ops has not started today* (%s, checked %s London).\n"
           "The scheduler may claim it ran — its stamp is not evidence, the phase-1 "
           "mark is, and there is none. Nothing has swept, dispatched or reported "
           "today. Open Claude Code in the dashboard repo and say *run daily ops*, "
           "or it next fires tomorrow at 06:05."
           % (today, now_ldn.strftime("%H:%M")))
    print(msg)
    post_to_slack(msg)
    mac_notify("Daily Ops has not started today - open Claude Code and say run daily ops")
    # run-job.sh shouts lines starting ERROR:, giving a second alert path.
    print("\nERROR: daily-ops left no mark by %s London on %s"
          % (now_ldn.strftime("%H:%M"), today))
    return 1


def daily_ops_artefacts(today):
    """(present, missing) of the reports a complete daily-ops leaves for today.

    Independent of anything daily-ops asserts about itself: these are files
    phases 4 and 5 write while doing the work. On 17 Aug 2026 both were absent
    and the guard still said healthy, which is the whole reason this exists.
    """
    expected = ["e2e-sweep-%s.md" % today, "task-sweep-%s.md" % today]
    present, missing = [], []
    for name in expected:
        path = os.path.join(MONITORING_DIR, name)
        (present if os.path.exists(path) else missing).append(name)
    return present, missing


def guard_completion(now_ldn, today, finished):
    """daily-ops STARTED today. Did it finish? Returns an exit code.

    Silent before COMPLETION_HOUR_LONDON: a run still going at 09:00 is normal
    and a guard that cries wolf gets ignored, which costs more than it saves.
    """
    if now_ldn.hour < COMPLETION_HOUR_LONDON:
        print("guard: daily-ops marked today, still within its run window")
        return 0

    if finished:
        print("guard: daily-ops marked and finished today, healthy")
        return 0

    present, missing = daily_ops_artefacts(today)
    if not missing:
        # No end mark, but every artefact is on disk. Most likely an older run
        # that predates the phase-9 end mark. Evidence of work beats the
        # absence of a stamp, so this is a pass — and it says why.
        print("guard: daily-ops left no end mark but today's reports are all "
              "present (%s) — treating as finished" % ", ".join(present))
        return 0

    msg = (":rotating_light: *daily-ops started but did not finish* (%s, checked "
           "%s London).\n"
           "It marked its start, then stopped. No phase-9 end mark, and %d of "
           "today's reports are missing: %s.%s\n"
           "Everything after the phase it died in never ran — no sweep, no "
           "dispatch, no findings, no fix PR. On 17 Aug 2026 this exact failure "
           "cost a full day and nothing alarmed. Open Claude Code in the "
           "dashboard repo and say *run daily ops* to finish today."
           % (today, now_ldn.strftime("%H:%M"), len(missing), ", ".join(missing),
              (" Present: %s." % ", ".join(present)) if present else ""))
    print(msg)
    post_to_slack(msg)
    mac_notify("Daily Ops started but did not finish - open Claude Code and say run daily ops")
    print("\nERROR: daily-ops started on %s but left no end mark and no %s"
          % (today, ", ".join(missing)))
    return 1


def post_to_slack(_msg):
    """RETIRED 1 Sep 2026 (Kevin's Slack cleanup ruling): system alerts no
    longer go to Slack — he was not reading them and they buried the two
    messages he does read. The digest and the guard still print to their
    logs and still exit non-zero on an alarm, and every alarm path raises a
    macOS notification via mac_notify(). Call sites are kept so turning
    Slack back on is a one-function change here."""
    return


def mac_notify(title):
    """The one surface an alarm still reaches a human on this Mac by."""
    os.system('/usr/bin/osascript -e \'display notification '
              '"%s" with title "Operations Director"\' >/dev/null 2>&1'
              % title.replace('"', "'"))


def main():
    if "--guard" in sys.argv:
        return guard()
    msg, alarm = build()
    print(msg)
    if "--no-post" not in sys.argv:
        post_to_slack(msg)
        if alarm:
            os.system('/usr/bin/osascript -e \'display notification '
                      '"Scheduled jobs need a look." with title "Morning digest"\' '
                      '>/dev/null 2>&1')
    return 1 if alarm else 0


if __name__ == "__main__":
    sys.exit(main())
