#!/bin/bash
# Hand-back poller — every 30 minutes, launchd com.kevinbrittain.handback-poll,
# wrapped by job-queue.py run.
#
# WHY (Kevin's call, 26 Aug 2026, from the measurement in that session):
# once he approves a piece of agent work, the agent's own effort to carry it out
# is a median of FIVE MINUTES. What he actually waited was a median of 3.6 hours
# over 1-26 Aug, and 99% of that was queue time, not work. Dispatch only opened
# the hand-back queue inside daily-ops (07:00) and the three inbound-triage slots
# (09:00 / 13:00 / 17:00), so a tap on Slack at 09:05 sat until 13:00.
#
# THE JOB NAME IS NOT A SKILL FOLDER NAME, deliberately — same reason as
# inbound-triage. check-routines.py calls anything with a folder under
# ~/.claude/scheduled-tasks/ a Claude ROUTINE and fails the build if a second one
# runs. This is a registered SHELL job that happens to invoke Claude, which is
# the sanctioned route in project_daily_ops_one_routine's "adding new scheduled
# work" table. Never create ~/.claude/scheduled-tasks/handback-poll/.
#
# HAND-BACKS ONLY. New work, routing and escalation stay in the daily slots.
# Polling those every half hour would spend Kevin's tokens re-deciding questions
# nobody has answered since the last tick; a hand-back, by contrast, exists
# precisely because he just answered one.
#
# The expensive half only runs when there is work: the gate below is a single
# Airtable read, and on a quiet tick this script costs no Claude tokens at all.
set -uo pipefail

# Tool policy is shared, never hand-rolled here — see scripts/agent-tools.sh
# for why the old two-tool cap made every agent look like it could only
# draft emails. Guarded by tests/agent-tools-parity.test.js.
. "$(dirname "$0")/agent-tools.sh"


CLAUDE="/Users/kevinbrittain/.local/bin/claude"
REPO="/Users/kevinbrittain/Projects/leadership-dashboard"
LOG_DIR="/Users/kevinbrittain/knowledge-os/logs/handback-poll"
SCRATCH="$LOG_DIR/scratch"
LOG="$LOG_DIR/runs.log"
BEATS="$LOG_DIR/heartbeat.jsonl"
POLL="$REPO/scripts/handback-poll.py"
mkdir -p "$SCRATCH"

beat() {  # decision reason handbacks spawned
  /usr/bin/python3 "$POLL" beat --log "$BEATS" --decision "$1" --reason "$2" \
    --handbacks "$3" --spawned "$4" || true
}

cd "$REPO" || { echo "ERROR: repo not found at $REPO" >&2; exit 1; }

# --- free half: store the lessons Kevin asked to be remembered -------------
# Runs on EVERY tick, including the quiet ones that exit before Claude starts.
# It costs one Airtable read and no model tokens, which is why it sits above
# the gate rather than inside the expensive half: a "reject and remember" is
# most often the LAST thing Kevin does before closing the queue, so the tick
# that follows it is usually an idle one. Gating the write on there being
# hand-back work would have delayed every lesson until the next real run.
#
# Deterministic and idempotent. A failure here must be loud but must not stop
# the hand-backs Kevin is waiting on, so it is reported and the poll continues.
if ! /usr/bin/python3 "$REPO/scripts/agent-dispatch.py" lessons > "$SCRATCH/lessons.json" 2>"$SCRATCH/lessons.err"; then
  echo "WARNING: lesson write failed — Kevin's feedback is NOT yet in the agent files" >&2
  tail -c 500 "$SCRATCH/lessons.err" >&2
  tail -c 500 "$SCRATCH/lessons.json" >&2
fi

# --- free half: settle trial cards (2 Oct 2026) -----------------------------
# A trial agent's card is checked by Kevin and never sent (TRIAL_AGENTS in
# scripts/agent_email_format.py). An approved one needs no agent and no carry-out:
# this closes it with his verdict in Notes. After `lessons`, so a note he ticked
# Remember on is stored first. No model tokens. Loud on failure, never blocking.
if ! /usr/bin/python3 "$REPO/scripts/agent-dispatch.py" trial-settle > "$SCRATCH/trial.json" 2>"$SCRATCH/trial.err"; then
  echo "WARNING: trial-settle failed: approved trial cards are still open" >&2
  tail -c 500 "$SCRATCH/trial.err" >&2
fi

# --- free half: standing holds (Kevin, 24 Sep 2026) ------------------------
# A ruling that stays true only until an event ("nothing on that council's tax
# until the officer replies") is written ONCE in ~/.config/od/standing-holds.json.
# This parks every open task a hold covers, lifts a hold when the awaited reply
# lands in Gmail or its review date passes, and hands the parked tasks back to
# their owners. BEFORE the queue read, so a held task is off the board before
# anything is dispatched. No model tokens. A failure is loud but never stops
# the hand-backs; the queue re-checks every hold itself as the belt.
if ! /usr/bin/python3 "$REPO/scripts/standing_holds.py" run > "$SCRATCH/holds.json" 2>"$SCRATCH/holds.err"; then
  echo "WARNING: standing holds run failed — a held matter may reach an agent, or a lifted one stay parked" >&2
  tail -c 500 "$SCRATCH/holds.err" >&2
  tail -c 800 "$SCRATCH/holds.json" >&2
fi

# --- free half: keep short sessions warm (Kevin, 16 Oct 2026) ---------------
# He gives the robot access once, and the estate keeps it. Xero signs the robot
# out after 60 minutes without use, and the daily 06:40 keep-alive cannot hold
# that: four of his Xero sign-ins in a week were for a session the robot had
# just let lapse. This visits each site with `idleMinutes` while it is in use
# (session-keepalive.py warm). No model tokens; a failure is loud but never
# stops hand-backs.
if ! /usr/bin/python3 "$REPO/scripts/session-keepalive.py" warm > "$SCRATCH/warm.json" 2>"$SCRATCH/warm.err"; then
  echo "WARNING: keep-warm failed — a short-session site (Xero) may lapse and ask Kevin to sign in again" >&2
  tail -c 500 "$SCRATCH/warm.err" >&2
fi

# --- free half: the blocker loop (Kevin, 25 Sep 2026) ----------------------
# A task an agent could not finish carries a BLOCKER OPEN line with its kind
# (SIGN-IN, SITE, TOOL, KEVIN). This clears every wall whose cause is gone (the
# site is on the robot's list now, the TOOL finding closed fixed) and hands the
# task back WITH Kevin's verdict, so the queue read below already sees it.
# Before this, a fix never woke anything: 6 Chedburgh Place stayed parked after
# TopCashback was added and Kevin had signed in. No model tokens. The output is
# the Estate status row's source; a failure is loud but never stops hand-backs.
#
# Built in a temp file and renamed over the last one (4 Nov 2026, finding
# 20261027-agent-dispatch-1097). A plain `>` redirect TRUNCATES blockers.json to
# 0 bytes the moment the sweep starts and holds it empty for the whole Airtable
# read, seconds to minutes. estate-status.py blockers_row (every 10 minutes) and
# ai_team_health.py json.load the same file: landing in that window gives
# "Expecting value: line 1 column 1 (char 0)" and the Robots blocked row reads
# Failed while nothing is actually wrong. A failed sweep left it empty for good.
# A rename is atomic, so a reader sees the last whole report or the new whole
# report, and a failed or unparsable build leaves the last whole report to age
# into the row's own staleness check. Same pattern as queue.json below.
# Rule: .claude/rules/python-scripts.md — truncate-then-write is not atomic.
if ! /usr/bin/python3 "$REPO/scripts/agent-dispatch.py" blockers --sweep > "$SCRATCH/blockers.json.tmp" 2>"$SCRATCH/blockers.err"; then
  rm -f "$SCRATCH/blockers.json.tmp"
  echo "WARNING: blocker sweep failed — a fixed wall may not have woken its task" >&2
  tail -c 500 "$SCRATCH/blockers.err" >&2
elif ! /usr/bin/python3 -m json.tool "$SCRATCH/blockers.json.tmp" >/dev/null 2>&1; then
  rm -f "$SCRATCH/blockers.json.tmp"
  echo "WARNING: blocker sweep wrote no readable JSON — the last report is kept" >&2
else
  mv -f "$SCRATCH/blockers.json.tmp" "$SCRATCH/blockers.json"
fi

# --- free half: merge what Kevin approved (7 Oct 2026) ----------------------
# A protected-path fix reaches Kevin as one MERGE card. Once he approves it, this
# runs merge-pr.py on it, lands its findings (the next sweep wakes every TOOL wall
# on them) and closes the card with the merge commit. No model tokens. It is QUEUED
# through job-queue.py (job merge-approved, lease 60 minutes) and this tick returns at
# once: a gate takes 5 to 15 minutes, must never overlap the night render, and is never
# time-critical. Its queued.pid stops two being queued. Loud on failure, never blocking.
if ! /usr/bin/python3 "$REPO/scripts/merge-approved.py" run --detach > "$SCRATCH/merge-approved.json" 2>"$SCRATCH/merge-approved.err"; then
  echo "WARNING: merge-approved could not start: approved MERGE cards are waiting" >&2
  tail -c 500 "$SCRATCH/merge-approved.err" >&2
  tail -c 500 "$SCRATCH/merge-approved.json" >&2
fi

# --- cheap half: is anything actually handed back? -------------------------
# One read, through the SAME command the real run uses, so the gate and the run
# can never disagree about what is queued. cmd_queue has its own control and
# exits non-zero when the read is broken rather than returning an empty queue.
QJSON="$SCRATCH/queue.json"
# Built in a temp file and renamed over the last one (14 Oct 2026). A redirect
# empties the file first, and the build takes about 14 seconds, while
# scripts/loop-health.py (the Agent Work card, every 10 minutes, on the half
# hour too) reads this file for the tasks held under a lead task. A rename is
# atomic, so a reader sees the last whole queue or the new whole queue. A failed
# build leaves the last whole queue, which ages until the reader calls it stale.
if ! /usr/bin/python3 "$REPO/scripts/agent-dispatch.py" queue > "$QJSON.tmp" 2>"$SCRATCH/queue.err"; then
  rm -f "$QJSON.tmp"
  echo "ERROR: agent-dispatch queue failed — the queue read is broken, not empty" >&2
  tail -c 500 "$SCRATCH/queue.err" >&2
  beat broken "queue read failed" 0 no
  exit 1
fi
mv -f "$QJSON.tmp" "$QJSON"

GATE="$(/usr/bin/python3 "$POLL" gate --queue "$QJSON" 2>"$SCRATCH/gate.err")"
GRC=$?
DECISION=$(printf '%s' "$GATE" | /usr/bin/python3 -c 'import json,sys;print(json.load(sys.stdin).get("decision","broken"))' 2>/dev/null || echo broken)
REASON=$(printf '%s' "$GATE" | /usr/bin/python3 -c 'import json,sys;print(json.load(sys.stdin).get("reason",""))' 2>/dev/null || echo "gate output unreadable")
TOTAL=$(printf '%s' "$GATE" | /usr/bin/python3 -c 'import json,sys;print(json.load(sys.stdin).get("total",0))' 2>/dev/null || echo 0)

if [ "$GRC" -eq 1 ]; then
  echo "ERROR: hand-back gate BROKEN — $REASON" >&2
  tail -c 500 "$SCRATCH/gate.err" >&2
  beat broken "$REASON" 0 no
  exit 1
fi
if [ "$GRC" -eq 3 ]; then
  # Idle or already busy. Both are healthy; the heartbeat is the proof the tick
  # happened, so a stopped poller cannot look like a quiet afternoon.
  beat "$DECISION" "$REASON" "$TOTAL" no
  echo "handback-poll: $DECISION — $REASON"
  exit 0
fi

# --- the allowance guard (Kevin, 14 Sep 2026) -------------------------------
# While the Claude allowance is out (scripts/allowance.py, set by the run that
# hit the limit), waking an agent only burns the start-up cost and dies. A
# paused tick beats and exits 0; the hand-backs stay queued for the reset.
if ! __PAUSE=$(/usr/bin/python3 "$REPO/scripts/allowance.py" check --job handback-poll); then
  beat skip "the Claude allowance is out; paused" "$TOTAL" no
  echo "handback-poll: skip — the Claude allowance is out ($__PAUSE)"
  exit 0
fi

# --- expensive half: wake the agents that owe Kevin an action ---------------
if [ -f "/Users/kevinbrittain/.config/od/claude_oauth_token" ]; then
  export CLAUDE_CODE_OAUTH_TOKEN="$(cat /Users/kevinbrittain/.config/od/claude_oauth_token)"
else
  echo "ERROR: claude OAuth token missing at ~/.config/od/claude_oauth_token" >&2
  beat broken "oauth token missing" "$TOTAL" no
  exit 1
fi

RUNDIR="$HOME/knowledge-os/logs/agent-dispatch/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$RUNDIR"
cp "$QJSON" "$RUNDIR/queue.json"
# This run ignores new work by design, so verify counts only the hand-backs in
# queue.json as work it owed. Written here, never by the agent (27 Sep 2026).
: > "$RUNDIR/handback-only"

__START_LINE=$( { wc -l < "$LOG"; } 2>/dev/null || echo 0)
echo "===== handback-poll run $(date) — $REASON =====" >> "$LOG"

# A TICK MUST NOT OUTLAST ITS OWN CADENCE (finding 20260905-content-engine-460)
# -----------------------------------------------------------------------------
# This job holds the queue lock for its whole run. Measured over 510 runs from
# 26 Aug to 9 Sep 2026 the median hold is 6.3 minutes — and the tail is 75, 92,
# 159 and 201 minutes. It fires every 30 minutes, so any of those is a tick that
# outlived its own cadence while everything else on the Mac waited behind it;
# content-engine timed out behind it twice on 4-5 Sep.
#
# 45 minutes is seven times the median and shorter than every one of those four.
# TERM first, KILL only if it lingers, so the run gets the chance to finish the
# step it is on and write its report. Nothing is lost by stopping: the approval
# gate sits BEFORE the action, so an unworked hand-back is simply still waiting,
# and the next tick is thirty minutes away.
HANDBACK_MAX_MINUTES="${HANDBACK_MAX_MINUTES:-45}"

# The run's own queue (review of PR 938): complete --keep-open and status filings compare with exactly this file.
export AGENT_RUN_QUEUE="$RUNDIR/queue.json"
"$CLAUDE" -p "You are a HAND-BACK-ONLY run of the agent dispatch engine, triggered because Kevin has just decided something and an agent owes him the action. Follow /Users/kevinbrittain/.claude/scheduled-tasks/agent-dispatch/SKILL.md, with these differences, which override it:

RUNDIR is $RUNDIR and STEP 1 IS ALREADY DONE — $RUNDIR/queue.json was written moments ago by the same command. Do NOT re-run the queue subcommand and do NOT write queue2.json.

WORK ONLY THE HAND-BACKS. From the worklist, work every item whose kind is carry_out (Approval Outcome is an Approved kind) or redo (Approval Outcome is Changes requested), and every item carrying signinReopened (Kevin signed the robot in for it: its newest note says SIGNED IN; their ids are also listed top-level as signinReopened). For a signinReopened item run node scripts/agent-browser.js session --site <host> FIRST. An item whose Approval Outcome is an Approved kind (a carry-out a sign-in woke: its last note says BLOCKER CLEARED (SIGN-IN ...)) is CARRIED OUT and closed with complete (or complete --keep-open --until YYYY-MM-DD --note <what you did> when the approval says it stays open, where --until is the next real date to look again (the chase date, a reply due, the hearing), at most 14 days ahead), NEVER submitted: a submit wipes Kevin's approval and asks him again. If submit says Kevin approved this exact card, carry it out, or record the wall with block. If its site is still signed out, record it with python3 scripts/agent-dispatch.py block TASKID --kind SIGN-IN --subject <host> --why \"<what you saw>\" and stop. Any other signinReopened item: if signedIn is true carry on from where the agent stopped and submit the finished work; if it is false, say so with the single line SIGN-IN NEEDED: <site> (<login url>) and stop. IGNORE new work entirely, do NO routing and NO escalation — those belong to the 09:00/13:00/17:00 slots and to daily-ops, and re-deciding them every thirty minutes would burn Kevin's tokens on questions nobody has answered since the last tick. If the only items left are new work, write the report and stop.

A LOOK AT A TASK KEPT OPEN (Kevin, 14 Nov 2026). A carry_out item whose Notes already hold a CARRIED OUT (task left open) line is a look, not a repeat of the approved action. It comes on its next-look date, or EARLY because something on the task changed. WOKEN BY A CHANGE: when its queue entry carries wokeByChange, this task woke because something on it changed: wokeByChange.changed names what (Description, Notes, Approval Outcome, Approved At, Due Date, holder) and wokeByChange.added holds the text appended since its last rest. Read the whole task again, and raise what changed as its own card (or carry it out if it is already approved work) BEFORE anything else. Raising the change as its own card answers it. Otherwise its keep-open, or a plain close, is refused unless you add --changed \"<one sentence naming the field that changed, or quoting four words of what was added, and what you did about it>\", which goes on the CARRIED OUT line for Kevin to read. Read what has arrived since that line: the thread, the task's files, the certificate book, the bank, the ledger. Anything that has changed (a reply, dates offered, a document arrived, a refusal) is raised in the SAME run as its own card or task, never left as a note: a reply or dates to answer go to Kevin as a card through submit, a document is filed, new work is a task through the gate. A chase that is due is prepared as a card now, never deferred to the next look. When the approved card carried its own chase (its Notes hold CHASE APPROVED WITH THIS CARD), run python3 scripts/send-email.py chase TASKID instead (add --dry-run first to see what it would do): if it refuses because a reply arrived, read the reply and handle it, and never chase; if it refuses for any other reason, prepare the chase as a card as before. A look where nothing changed ends with complete --keep-open --until <the next real date> --note <what you checked> and nothing else. The task then rests until that date with no run; it wakes sooner by itself when anything on it changes (a reply or a note added, a twin folded in, Kevin's verdict, its due date, its holder) or a wall opens. If the task changed while you were working, complete refuses with \"the task changed while you were working\": read it again and raise what changed.

Everything else in the skill still applies in full and must not be weakened: the gate sits BEFORE the action; step 2's tier-1 labelling pass on every item you work, submitting tier-1 redos with --tier1; the carry_out intent/verify-first/complete discipline, including the never-automated list (payments, credentials, signatures, phone calls) which are parked and listed in parkedFlags, never retried (when a carry-out hits a wall, record it with the block subcommand and its kind, never a PARKED note, which annotate now refuses: SIGN-IN for a signed-out site on the robot's list, SITE for a site the list cannot reach, TOOL for the robot's own setup being broken, KEVIN for a payment, purchase, signature, credential, identity or physical step, or a review Kevin asked for himself (a new KEVIN wall needs its Your turn plan file or --steps with numbered written steps, and on an approved task it goes back to Kevin's queue as Your step); the queue rests the task until the wall clears, the fix is routed to whoever clears it, and the task wakes by itself when it is fixed. A task whose last Note says BLOCKER CLEARED is to be FINISHED from where it stopped. complete refuses a blocked task: clear a KEVIN wall only with unblock --evidence once you have SEEN the proof); the MINOR-EDITS branch on every carry_out (an Approved with minor edits carrying a note means Kevin typed an edit: apply only that change, run the revise subcommand, and carry out the REVISED text — complete refuses otherwise); the mandatory closing 'Carrying this out will involve:' line under 400 characters on every redo; and step 4b's CEO review pass over non-tier-1 redos before they are submitted.

Step 5: write $RUNDIR/report.json exactly as the skill specifies, copying queueCounts, roleAgentsError and skippedTier2 VERBATIM from queue.json. Step 6's escalation DM applies as written. Step 7 (verify) is MANDATORY — run it and do not swallow its exit code. SKIP step 7b (score): the daily slots compute it and recomputing it forty-eight times a day is waste.

Do not take the queue lock — this run is lock-exempt (14 Sep 2026) and must never queue for it; the intent ledger and the in-flight check are what stop a double carry-out. Do not edit, commit or push code; file anything needing a code change via scripts/findings.py. Working and temp files go under $RUNDIR/TASKID/ only, never in monitoring/ and never anywhere else in the repo. Close with at most ten lines of counts only: no message content, no sender names, no record IDs." \
  --add-dir "$RUNDIR" \
  --settings "$AGENT_SETTINGS_FILE" \
  --permission-mode acceptEdits \
  --allowedTools "${AGENT_ALLOWED_TOOLS[@]}" "Bash(osascript:*)" >> "$LOG" 2>&1 &
__CLAUDE_PID=$!
(
  sleep $((HANDBACK_MAX_MINUTES * 60))
  if kill -0 "$__CLAUDE_PID" 2>/dev/null; then
    echo "===== handback-poll OVERRAN ${HANDBACK_MAX_MINUTES}m, stopping it (finding 460) =====" >> "$LOG"
    kill -TERM "$__CLAUDE_PID" 2>/dev/null
    sleep 20
    kill -KILL "$__CLAUDE_PID" 2>/dev/null
  fi
) &
__WATCHDOG_PID=$!
# Keep-warm while this run works (review, 16 Oct 2026): launchd starts no new tick while this one
# runs, and 6 of 240 runs since 2 Oct ran past 30 minutes, which would leave Xero a gap past its
# 60-minute limit. A visit every 20 minutes until the run ends; a busy profile is skipped. The stop
# waits for a visit in progress (at most 240 s): cut off half-way, its cookies would not be kept.
(
  trap 'exit 0' TERM
  while sleep 1200 & wait $! && kill -0 "$__CLAUDE_PID" 2>/dev/null; do
    /usr/bin/python3 "$REPO/scripts/session-keepalive.py" warm >> "$SCRATCH/warm.json" 2>>"$SCRATCH/warm.err" || true
  done
) >/dev/null 2>&1 &
__WARM_PID=$!
wait "$__CLAUDE_PID"
RC=$?
kill "$__WATCHDOG_PID" 2>/dev/null
kill -TERM "$__WARM_PID" 2>/dev/null
wait "$__WATCHDOG_PID" 2>/dev/null
wait "$__WARM_PID" 2>/dev/null
if [ "$RC" -ge 128 ]; then
  echo "handback-poll: the run was stopped after ${HANDBACK_MAX_MINUTES} minutes (signal $((RC - 128))). Unworked hand-backs stay queued for the next tick." >&2
fi

/usr/bin/python3 "$REPO/scripts/allowance.py" mark --job handback-poll --log "$LOG" --since-line "$__START_LINE" >/dev/null 2>&1 || true
__TAIL=$(tail -n +$((__START_LINE + 1)) "$LOG" 2>/dev/null)
__BAD=$(printf '%s\n' "$__TAIL" | grep -E '"error"|HTTP Error 401|401 Unauthorized|Unauthorized|OAuth access token has expired|BROKEN' || true)
echo "===== done rc=$RC $(date) =====" >> "$LOG"

# A run that produced no report is a blind run, whatever it printed. verify
# refuses to grade a missing report, so check for it here too rather than
# letting an empty $RUNDIR read as a clean tick.
if [ ! -f "$RUNDIR/report.json" ]; then
  echo "ERROR: handback-poll produced no report.json in $RUNDIR — the run was blind" >&2
  # A blind run is still a FAILED run (exit 1 below). But it must not leave an empty folder whose
  # only evidence is its own absence: on 1 Nov 2026 two ticks went this way while hand-backs were
  # arriving, and nothing could say whether either worked any (finding 20261102-phase-3-1165). The
  # report says blind, names this run folder and carries the hand-backs the queue listed as owed.
  /usr/bin/python3 "$REPO/scripts/handback-poll.py" blind-report     --rundir "$RUNDIR" --queue "$RUNDIR/queue.json" --rc "$RC" >/dev/null 2>>"$SCRATCH/blind.err"     || echo "handback-poll: the blind report could not be written either — see $SCRATCH/blind.err" >&2
  beat work "$REASON" "$TOTAL" "failed-no-report"
  exit 1
fi

beat work "$REASON" "$TOTAL" yes
if [ $RC -ne 0 ] || [ -n "$__BAD" ]; then
  printf '%s\n' "$__BAD" | head -5 >&2
  __WHY=""
  [ $RC -ne 0 ] && __WHY="the command exited $RC"
  [ -n "$__BAD" ] && __WHY="${__WHY:+$__WHY; }error text in the log"
  echo "handback-poll run FAILED: $__WHY — see $LOG" >&2
  exit 1
fi
echo "handback-poll run OK — worked $TOTAL hand-back(s)"
