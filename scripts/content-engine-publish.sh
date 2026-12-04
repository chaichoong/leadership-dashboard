#!/bin/bash
# Content Engine, the DAYTIME publisher (Kevin, 8 Sep 2026: an episode approved in the morning goes out the same
# day). Light API work only, no rendering, so it may run in working hours: Kevin's verdicts -> the record,
# GHL post statuses -> links, every approved episode (lowest day first) -> YouTube now, its clips -> the socials, blog and
# podcast later the same day. Hourly 07:15-20:15 as the wrapped job `content-engine-publish`.
set -uo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
SELF="$(cd "$(dirname "$0")" && pwd)/${0##*/}"   # absolute, before the cd below: the runtime update restarts this file
cd "$REPO" || exit 1
# NODE FOR THE BROWSER LANE (finding 20260911-daily-ops-phase-2-523). launchd starts this job with
# PATH=/usr/bin:/bin:/usr/sbin:/sbin and node lives under nvm, so every `node` call (Spotify, the
# Facebook share, the OD pictures) died with FileNotFoundError on all 8 runs of 10 Sep 2026. Put the
# newest nvm node on PATH, and say so loudly here if there is none, not in a Python traceback later.
if ! command -v node >/dev/null 2>&1; then
  __NODE_BIN="$(ls -d "$HOME"/.nvm/versions/node/v*/bin 2>/dev/null | sort -t. -k1,1V -k2,2n -k3,3n | tail -1)"
  [ -n "$__NODE_BIN" ] && [ -x "$__NODE_BIN/node" ] && export PATH="$__NODE_BIN:$PATH"
fi
command -v node >/dev/null 2>&1 || echo "ERROR: node not found on PATH or under ~/.nvm; every browser-lane step will fail this run" >&2
# The runtime checkout is a worktree kept on main (the main checkout is often on a session's branch):
# take the latest merged code before every run. The same block as content-engine-run.sh: until 15 Sep 2026 this job
# refused to update whenever `git status` printed anything, and runpreneur-map/data/progress.json is always modified
# in the runtime worktree, so the hourly publisher ran whatever the night had pulled (14 commits behind at 15:50).
# --- runtime-update-block (extracted verbatim by tests/content-engine-runtime-update.test.js) ---
CE_RUNTIME_UPDATED=
if [ "${CE_RUNTIME_REEXEC:-}" = "$$" ]; then
  echo "runtime: restarted on the updated script"   # this pass runs what the first pulled; it never pulls again
elif [ "$(git -C "$REPO" branch --show-current 2>/dev/null)" = "main" ]; then
  git -C "$REPO" fetch -q origin main 2>/dev/null || true
  BEHIND=$(git -C "$REPO" rev-list --count HEAD..origin/main 2>/dev/null || echo 0)
  if [ "${BEHIND:-0}" -gt 0 ]; then
    if git -C "$REPO" pull -q --ff-only origin main 2>/dev/null; then
      echo "runtime: fast-forwarded $BEHIND commit(s) onto origin/main"; CE_RUNTIME_UPDATED=1
    else
      # THE ONE CASE THAT IS SAFE TO CLEAR, AND THE ONE THAT KEEPS HAPPENING.
      # The blocker is almost always a generated file the engine rewrote to
      # EXACTLY what origin already holds — on 10 Sep 2026 that was
      # runpreneur-map/data/progress.json, regenerated locally to the same
      # figures a committed [auto] commit already carried. Discarding a working
      # copy that is byte-identical to origin's version loses nothing at all, so
      # restore only those paths and try once more. Anything with real local
      # content is left alone and the run says so.
      RESTORED=0
      while IFS= read -r f; do
        [ -z "$f" ] && continue
        if git -C "$REPO" show "origin/main:$f" 2>/dev/null | cmp -s - "$REPO/$f"; then
          git -C "$REPO" checkout -- "$f" 2>/dev/null && RESTORED=$((RESTORED + 1))
        fi
      done <<EOF
$(git -C "$REPO" diff --name-only 2>/dev/null)
EOF
      if [ "$RESTORED" -gt 0 ] && git -C "$REPO" pull -q --ff-only origin main 2>/dev/null; then
        echo "runtime: fast-forwarded $BEHIND commit(s) after restoring $RESTORED generated file(s) already identical to origin"; CE_RUNTIME_UPDATED=1
      else
        echo "RUNTIME CHECKOUT IS $BEHIND COMMIT(S) BEHIND origin/main and could not fast-forward — this run is executing STALE code:" >&2
        git -C "$REPO" status --porcelain 2>/dev/null | head -5 >&2
      fi
    fi
  else
    echo "runtime: up to date with origin/main"
  fi
else
  echo "RUNTIME CHECKOUT IS NOT ON main ($(git -C "$REPO" branch --show-current 2>/dev/null)) — running whatever is here, unupdated" >&2
fi
# BASH KEEPS READING THE FILE IT OPENED (30 Sep 2026). The pull above replaces this script on disk, but bash is still
# reading its old copy, so every step below ran as it was before the merge: PR #647's new card-close step first ran
# an hour after it merged. Start once more from the top on the new file. exec keeps this process id, so the guard is
# this run's own: a value inherited from a parent can never stop a restart, and the second pass never pulls again.
if [ -n "$CE_RUNTIME_UPDATED" ] && [ "${CE_RUNTIME_REEXEC:-}" != "$$" ]; then
  export CE_RUNTIME_REEXEC=$$
  echo "runtime: restarting on the updated script"
  exec /bin/bash "$SELF" "$@"
fi
# --- end runtime-update-block ---
# THE RUN'S TIME BUDGET (18 Nov 2026). This job holds the whole job queue while it runs, so its length is every other
# job's wait: on 18 Nov it held the queue from 07:15 to past 10:00, and the 07:30 rent check and the 09:00 inbox run gave
# up behind it. Thirty minutes after the start no new piece of work begins (a YouTube Studio visit, a Facebook share, the
# next episode); the piece in hand finishes and the rest waits for the next hourly run (publish.py budget_left). The
# queue's own ceiling, maxRuntimeMinutes 60 in job-schedule.json, stops the run outright if anything still overruns.
# Set after the runtime update, so the pass that does the work is the one that sets it.
export CE_PUBLISH_DEADLINE=$(( $(date +%s) + 30 * 60 ))
# Strava and the How far I've run numbers, every hour (15 Sep 2026). They lived only in the nightly render job, so the
# four nights the disk rule skipped it (9-12 Sep) renamed no run until the 13th. A run is renamed within the hour of
# reaching Strava; the map is redrawn only when a new run was folded, so main gets one map commit a day, not fourteen.
# It runs FIRST: the publishing steps below stop the run on a failure, and that must never cost a rename.
python3 scripts/content-engine/runpreneur_sync.py run --then-map || echo "runpreneur sync: skipped this run (see above)"
python3 scripts/content-engine/approval.py sync || exit 1
# A card held by the output gate (files on Drive that this Mac could not read yet) goes up within the HOUR, not at
# the next night's run: 2057 and 2058 rendered fine on 15 Sep 2026 and sat cardless all day, so nothing published.
python3 scripts/content-engine/approval.py run --pending --limit 2 || echo "approval run: a card was not raised this run (see above)"
python3 scripts/content-engine/publish.py sync || exit 1
# An episode out on all seven sections closes its own card (30 Sep 2026: 2059-2077 sat open for up to two weeks and
# the Task Manager asked Kevin to approve 2059 again). Before `run`, whose failure ends the job.
python3 scripts/content-engine/publish.py close-cards || echo "card close: skipped this run (see above)"
python3 scripts/content-engine/publish.py run --limit 3 || exit 1
python3 scripts/content-engine/approval.py report
python3 scripts/content-engine/publish.py report
python3 scripts/content-engine/runpreneur_sync.py report
# The publishing report (Kevin, 15 Sep 2026): one Airtable row read by the Publishing page and the 08:00 DM.
python3 scripts/content-engine/content_report.py write || echo "content report: not written this run (see above)"
