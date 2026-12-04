#!/bin/bash
# Content Engine, Runpreneur 360 lane, nightly Go Signal (R1 folder watch + the pull for R2).
# launchd com.kevinbrittain.content-engine at 22:00 (checked against the plist, 20 Sep 2026; this
# comment said 02:00 for months), wrapped by job-queue.py run so it never
# overlaps another job. No Claude in this step: it is deterministic (Chen's assignment matrix),
# so it is listed in js/automations-data.js, not on the AI Agents register.
#
# What one run does:
#   1. scan --create : every new clip in the raw Drive folder (newest batch onwards) gets a
#                      ledger entry; every new shooting day gets ONE "Episode N Full Episode"
#                      record at New Upload with the Drive link of its first clip.
#   2. next          : pulls the oldest waiting clip to the local work folder, one per run,
#                      never more than two waiting locally (disk is ~60 GB, clips 0.3-5 GB,
#                      Drive streams cold files at ~1 GB per 15 min).
#   3. render run    : ONE pulled clip through transcript -> episode number check -> 16:9 and
#                      9:16 renders -> captions and banners -> edited Drive folder -> record
#                      links (R2, R3, R5). About 10 minutes for a 40 s clip. Never publishes.
#   4. platform_copy : platform copy for episodes whose transcript is in and whose copy is not
#                      (R7 + R8; the Content Machine's own prompts, headless Claude, rules check).
#   5. approval sync : Kevin's verdicts on open cards -> the episode record (Approved for Publishing,
#                      or his words into Feedback). Never publishes.
#   6. approval run  : one approval card per finished episode (video + thumbnail + copy all in),
#                      through the duplicate gate and agent-dispatch submit, so the 08:00 digest
#                      counts it and Kevin decides on the AI Agents page (R9).
#   7. publish sync  : GHL post statuses -> published links on the record; the YouTube link unlocks
#                      the socials; every post out -> "Published".
#   8. publish run   : approved episodes only (R10): night one the full episode to YouTube (06:00),
#                      the night after YouTube publishes the Summary (09:00) and Learnings (17:00)
#                      clips to every connected social channel, all through GoHighLevel. Holds with a
#                      digest line until a YouTube account is connected in GHL.
#   9. OD lane       : Operations Director brand profile (od_lane.py): mine, sync, draft, cards, publish, points.
#  10. report        : one line each for the morning digest.
set -uo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"   # the checkout this script lives in, so a worktree run uses its own code
SELF="$(cd "$(dirname "$0")" && pwd)/${0##*/}"   # absolute, before the cd below: the runtime update restarts this file
LOG_DIR="/Users/kevinbrittain/knowledge-os/logs/content-engine"
mkdir -p "$LOG_DIR"
cd "$REPO" || exit 1
# Node for the browser lane: launchd's PATH has none (finding 20260911-daily-ops-phase-2-523,
# same fix as content-engine-publish.sh).
if ! command -v node >/dev/null 2>&1; then
  __NODE_BIN="$(ls -d "$HOME"/.nvm/versions/node/v*/bin 2>/dev/null | sort -t. -k1,1V -k2,2n -k3,3n | tail -1)"
  [ -n "$__NODE_BIN" ] && [ -x "$__NODE_BIN/node" ] && export PATH="$__NODE_BIN:$PATH"
fi
command -v node >/dev/null 2>&1 || echo "ERROR: node not found on PATH or under ~/.nvm; every browser-lane step will fail this run" >&2
# The runtime checkout is a worktree kept on main (the main checkout is often on a session's branch):
# take the latest merged code before every run, never anything uncommitted.
#
# THE UPDATE MUST NEVER SKIP SILENTLY (finding 20260909-queue-fixer-504).
# The old gate refused to pull whenever `git status --porcelain` printed
# ANYTHING. The engine writes `runpreneur-map/data/progress.json` as it runs, so
# that file is permanently modified in the runtime worktree — which meant the
# self-update had been switched off by the engine's own working file, silently,
# for as long as that file had been dirty. Measured 9 Sep 2026: the worktree read
# `main...origin/main [behind 5]` while every queue fix of that day, including the
# diskGB precondition written FOR this job, sat unreachable on origin.
#
# So: no blanket dirty-tree veto. `--ff-only` already refuses to clobber a local
# change it would have to overwrite, which is the protection that was actually
# wanted. And whichever way it goes, the run SAYS so — a checkout running stale
# code is the failure this whole queue exists to catch, and it must not be quiet.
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

# WORKING-HOURS GUARD (Kevin, 4 Sep 2026)
# -----------------------------------------------------------------------------
# A render saturates every core for hours: on 4 Sep two of them ran together from
# 11:35 and the Mac went to load 47 with 0.2 GB free while Kevin was working. The
# 22:00 slot is not the problem. The problem is every path that can start a run
# LATE: retry-deferred re-fires an opted-in job hourly inside maxLateMinutes, and
# a session can launch this script by hand (one did, at 10:30, straight past the
# queue). Capping the lateness window alone would fix only the first path, so the
# refusal lives HERE, where every path passes through.
#
# Blocks 07:00-21:59 local. Set CE_ALLOW_DAYTIME=1 to override for a deliberate test.
HOUR=$(date +%-H)
if [ "${CE_ALLOW_DAYTIME:-0}" != "1" ] && [ "$HOUR" -ge 7 ] && [ "$HOUR" -lt 22 ]; then
  echo "SKIPPED: working hours ($(date +%H:%M)). Renders run 22:00-07:00 only."
  echo "         Next scheduled slot 22:00. Override with CE_ALLOW_DAYTIME=1."
  exit 0
fi
python3 scripts/content-engine/watch.py scan --create || exit 1
# Episodes a night (Kevin, 8 Sep 2026): three during the catch-up from day 2054, one once we are a month behind.
EPISODES="${CE_EPISODES_PER_NIGHT:-$(cat "$HOME/.config/od/content_engine_episodes_per_night" 2>/dev/null || echo 1)}"
# Kevin's night order (8 Sep 2026): slot 1 continues the run from where Ericamae stopped; the other slots take
# the oldest days missing from YouTube (the gap list, ~/.config/od/content_engine_gap_days), or the next
# continuity days when no gap day fits on the disk. Each slot is a whole DAY: every clip of that day is pulled
# and rendered before the next slot starts, so the episode, its summary and its Learnings clip all exist together.
DAYS="$(python3 scripts/content-engine/watch.py plan --slots "$EPISODES")" || DAYS=""
[ -z "$DAYS" ] && echo "plan: nothing waiting to render"
# --- last-start-block (extracted verbatim by tests/content-engine-watch.test.js) ---
# No day starts rendering from 04:00 (Kevin, 2 Oct 2026: three a night). A day takes about two hours, up to four, and
# the job is stopped at 07:00. A day begun late is killed mid-render, and the steps after this loop (copy, cards,
# publishing, the report) never run: no cards in the morning, nothing to publish. Since PR 723 watch.plan puts the
# night's ONE redo FIRST (Kevin, 7 Oct 2026: a sent-back episode goes to the front), and still keeps MIN_NEW new days
# after it, so the day listed LAST is a new day, not the redo. CE_ALLOW_DAYTIME=1 lifts it with the daytime rule.
# TIME LOST TO GUESTS COUNTS (review of PR #788, 15 Oct 2026). Each render is a background phase, and it can end waiting
# for a light job still running beside it (at most that job's 20-minute ceiling). job-queue.py writes every such wait,
# in seconds, to the file below, and the last start moves earlier by the minutes the night has spent that way. A night
# with no wait keeps exactly 04:00.
CE_GUEST_WAIT_FILE="${CE_GUEST_WAIT_FILE:-${LOG_DIR:-/tmp}/guest-wait.txt}"
ce_guest_wait_minutes() {   # whole minutes this night has waited for guests; no record reads as 0
  [ -s "$CE_GUEST_WAIT_FILE" ] || { echo 0; return; }
  awk '{ s += $1 } END { printf "%d\n", s / 60 }' "$CE_GUEST_WAIT_FILE" 2>/dev/null || echo 0
}
ce_may_start_day() {   # $1 = the hour now, 0-23; $2 = the minute (default 0); $3 = minutes waited for guests (default 0)
  [ "${CE_ALLOW_DAYTIME:-0}" = "1" ] && return 0
  [ "$1" -ge 22 ] && return 0
  [ $(( $1 * 60 + 10#${2:-0} )) -lt $(( 10#${CE_LAST_START_HOUR:-4} * 60 - ${3:-0} )) ]
}
# --- end last-start-block ---
export JOB_QUEUE_DRAIN_FILE="$CE_GUEST_WAIT_FILE"; : > "$CE_GUEST_WAIT_FILE"
for day in $DAYS; do
  if ! ce_may_start_day "$(date +%-H)" "$(date +%-M)" "$(ce_guest_wait_minutes)"; then
    echo "plan: day $day NOT started at $(date +%H:%M): no day starts from $(printf '%02d' "$((10#${CE_LAST_START_HOUR:-4}))"):00, less the $(ce_guest_wait_minutes) min this night waited for light jobs beside its renders, so the copy, cards and publishing steps run before the job's stop. It waits for the next night."
    continue
  fi
  echo "== day $day"
  for i in 1 2 3 4 5 6; do
    python3 scripts/content-engine/watch.py next --day "$day" || break    # exit 3: the day is done; 4: the clip did not come down; anything else: the pull was refused. All move on
    # The render is a BACKGROUND PHASE (15 Oct 2026): this job keeps the queue lock, and the short night jobs declared
    # backgroundSafe (the brain feeds) may run beside it instead of waiting hours; the next pull waits for any such job
    # to finish. Same render, same exit code. Outside a queue run, and on the first night after a merge, it simply runs.
    python3 scripts/job-queue.py background -- python3 scripts/content-engine/render.py run --limit 1 || exit 1
  done
done
# Learnings clips Kevin asked to be rebuilt (content_engine_redo_lfmd, one day per line). A success releases the
# day's publishing hold; a failure stays listed for the next night (2060, 17 Sep 2026).
python3 scripts/content-engine/render.py redo-requested || echo "redo: Learnings rebuilds skipped this run (see above)"
# A failed copy run is said and retried next night; it never ends the night (24 Sep 2026: 2071's Learnings copy failed
# and nothing after this line ran: no card sync, no cards, no publish, no report until the hourly job came round).
# The night renders its new days plus, after them, a day Kevin sent back (2 Oct 2026), so the copy step takes as many
# episodes as the plan held, never fewer than two: at a fixed two, a three-render night left one episode with no copy
# and so no card, every night after.
COPY_LIMIT=$(echo $DAYS | wc -w | tr -d ' '); [ "${COPY_LIMIT:-0}" -lt 2 ] && COPY_LIMIT=2
python3 scripts/content-engine/platform_copy.py run --pending --limit "$COPY_LIMIT" || echo "copy: some copy NOT written this run, retried next run (see above)"
# A card Kevin sent back goes back to him once its fix has rendered and its copy is rewritten (receipt in content_engine_resubmit/)
python3 scripts/content-engine/render.py resubmit-ready || echo "resubmit: skipped this run (see above)"
python3 scripts/content-engine/approval.py sync || exit 1
# 5b. Performance read (Kevin, 8 Sep 2026: once a month, last 30 days, three recommendations that become lessons).
#     Every night: his verdict on an open read -> lessons. Mondays: GoHighLevel's 7-day platform totals stored
#     (the API answers for seven days only). The 1st: the month's read as ONE card. Never stops the lane.
python3 scripts/content-engine/performance.py sync || echo "performance sync: skipped this run (see above)"
[ "$(date +%u)" = "1" ] && { python3 scripts/content-engine/performance.py snapshot || echo "performance snapshot: skipped (see above)"; }
[ "$(date +%d)" = "01" ] && { python3 scripts/content-engine/performance.py run || echo "performance read: skipped (see above)"; }
# As many cards as the night planned episodes, never fewer than two (2 Oct 2026: at a fixed two, the third episode of a
# three-a-night run waited for the 07:15 job to get its card).
# A card that cannot be raised never ends the night (4 Dec 2026: 2212's refused resubmit ended `approval.py run` and
# nothing after it ran for two nights). Every other day still gets its card, the steps below still run, and the job
# goes red at the very end so the failure is seen.
python3 scripts/content-engine/approval.py run --pending --limit "$COPY_LIMIT" || CARDS_NOT_RAISED=1
python3 scripts/content-engine/publish.py sync || exit 1
python3 scripts/content-engine/publish.py run --limit 2 || exit 1
# 8b. runpreneur sync: latest Strava run -> running total, Stripe donations -> total raised, the four
#     numbers onto the website's custom values, the run renamed on Strava (SOP 62 / the app's Runpreneur
#     Sync page). Holds harmlessly on Strava's quota (the app is on a -1 tier until Kevin upgrades it).
python3 scripts/content-engine/runpreneur_sync.py run || echo "runpreneur sync: skipped this run (see above)"
# 9. Operations Director lane (od_lane.py, Kevin-approved plan 3 Sep 2026): mine tonight's new transcripts into the
#    bank of OD moments; read Kevin's verdicts on OD cards (one redo on "Changes requested"); fill the coming week's
#    five weekday shapes and the Friday newsletter if they are not drafted yet (idempotent); one card per piece;
#    approved posts to GoHighLevel on the OD brand (drafts in test mode); approved editions to the browser lane;
#    Sunday/Monday: the ten-topic recording brief for Kevin's runs (v2, 4 Sep 2026). Every step falls through with a line, so the OD lane can never stop the Runpreneur lane.
python3 scripts/content-engine/od_lane.py mine --limit 6 || echo "od mine: failed this run (see above)"
python3 scripts/content-engine/od_lane.py sync || echo "od sync: failed this run (see above)"
python3 scripts/content-engine/od_lane.py draft || echo "od draft: failed this run (see above)"
python3 scripts/content-engine/od_lane.py cards || echo "od cards: failed this run (see above)"
python3 scripts/content-engine/od_lane.py publish-sync || echo "od publish sync: failed this run (see above)"
python3 scripts/content-engine/od_lane.py publish || echo "od publish: failed this run (see above)"
python3 scripts/content-engine/od_lane.py newsletter-publish || echo "od newsletter publish: failed this run (see above)"
# The recording brief is PAUSED until 4 Jan 2027 (Kevin, 7 Oct 2026, task recPoUouP5OgTtA3G): its panel is hidden,
# so no Sunday/Monday topics. od_lane.py topics refuses on its own as well (TOPICS_PAUSED_UNTIL); both resume by themselves.
case "$(TZ=Europe/London date +%u)" in 7|1)
  if [ "$(TZ=Europe/London date +%Y%m%d)" -lt 20270104 ]; then echo "od topics: paused until January (Kevin, 7 Oct 2026, task recPoUouP5OgTtA3G)"
  else python3 scripts/content-engine/od_lane.py topics || echo "od topics: failed this run (see above)"; fi;;
esac
python3 scripts/content-engine/runpreneur_map.py run || echo "map: not updated tonight (see above)"
python3 scripts/content-engine/watch.py report
python3 scripts/content-engine/approval.py report
python3 scripts/content-engine/publish.py report
python3 scripts/content-engine/runpreneur_sync.py report
# The publishing report (Kevin, 15 Sep 2026): one Airtable row read by the Publishing page and the 08:00 DM.
python3 scripts/content-engine/content_report.py write || echo "content report: not written this run (see above)"
python3 scripts/content-engine/od_lane.py report
if [ -n "${CARDS_NOT_RAISED:-}" ]; then
  echo "approval run: a card was not raised tonight (see 'content cards NOT raised' above); the rest of the night ran"
  exit 1
fi
