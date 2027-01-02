#!/bin/bash
# Reap the processes that outlive the session that started them.
#
# Why this exists (6 Aug 2026): Claude Code preview servers are parented to the
# Claude desktop app, not to the session that asked for them. When the session
# ends the server keeps running, holding a port, forever. Playwright browser
# workers survive the same way if a run is interrupted. Neither is large on its
# own; both accumulate across a multi-day uptime.
#
# SAFETY RULES, in order of importance. This script must never cost work:
#   1. It NEVER touches a Claude Code session, a launchd job, or a GUI app.
#      One exception, owned by claude-login-watch.py (step 6): a phone door job
#      (agent-door-*, remote-control-server) is restarted after a new Claude
#      sign-in, or once its link has died on a sign-in error and the sign-in is
#      back. Its chats are already dead then. Nothing else is ever restarted.
#   2. It NEVER kills a test browser while a test run exists.
#   3. It NEVER kills a preview server that something is connected to.
#   4. Anything younger than the grace period is left alone, always.
# A leftover surviving one extra cycle is free. Killing live work is not.
#
# Usage:
#   ./scripts/mac-guard.sh            # reap
#   ./scripts/mac-guard.sh --dry-run  # report only, change nothing

set -uo pipefail

DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && DRY_RUN=1

# Grace periods in seconds. Generous on purpose.
BROWSER_GRACE=600    # 10 min: a test suite run takes ~2 min
# 4 hours, not 30 minutes. A live session's preview server sits idle with no
# connection whenever the browser tab is closed but the session is still going,
# and sessions here routinely run 1-2 hours. At 30 min the guard picked a
# genuinely live server as a kill target in testing. Four hours plus "nothing
# connected" is the point where abandonment stops being a guess.
SERVER_GRACE=14400

KILLED=0
SKIPPED=0

say () { echo "$@"; }

# Age of a process in seconds.
#
# macOS ps has NO `etimes` field (that is GNU/Linux). Asking for it makes ps
# print its keyword list instead of a number, which sails through `-lt` as a
# non-integer and lands on the kill branch. Caught in dry run on 6 Aug 2026,
# one step from killing a live session's preview server. Parse `etime` instead,
# which comes as [[D-]HH:]MM:SS, and return empty on anything unrecognised so
# every caller treats "unknown age" as "leave it alone".
age_seconds () {
  local raw
  raw=$(ps -o etime= -p "$1" 2>/dev/null | tr -d ' ')
  [ -z "$raw" ] && return 1
  echo "$raw" | awk -F'[-:]' '
    { if (NF==4) print $1*86400 + $2*3600 + $3*60 + $4;
      else if (NF==3) print $1*3600 + $2*60 + $3;
      else if (NF==2) print $1*60 + $2;
      else exit 1 }' | grep -E '^[0-9]+$'
}
act () {
  local pid="$1" what="$2"
  if [ "$DRY_RUN" -eq 1 ]; then
    say "  WOULD KILL  $what (pid $pid)"
  else
    if kill "$pid" 2>/dev/null; then
      say "  KILLED      $what (pid $pid)"
      KILLED=$((KILLED + 1))
    else
      say "  GONE        $what (pid $pid) exited on its own"
    fi
  fi
}

say "mac-guard $(date '+%Y-%m-%d %H:%M:%S')${DRY_RUN:+ }$([ "$DRY_RUN" -eq 1 ] && echo '(dry run)')"

# ---------------------------------------------------------------------------
# 1. Orphaned Playwright browser workers
# ---------------------------------------------------------------------------
# Rule 2: if any test run exists at all, every browser is presumed live. This is
# deliberately blunt. A concurrent session's run must not be sabotaged.
if pgrep -f "playwright test" >/dev/null 2>&1; then
  N=$(pgrep -f chrome-headless-shell 2>/dev/null | wc -l | tr -d ' ')
  say "  SKIP        $N test browser(s): a test run is in progress"
  SKIPPED=$((SKIPPED + N))
else
  while read -r pid; do
    [ -z "$pid" ] && continue
    AGE=$(age_seconds "$pid") || AGE=""
    if [ -z "$AGE" ]; then
      say "  SKIP        test browser pid $pid: age unknown, leaving alone"
      SKIPPED=$((SKIPPED + 1)); continue
    fi
    if [ "$AGE" -lt "$BROWSER_GRACE" ]; then
      say "  SKIP        test browser ${AGE}s old, under the ${BROWSER_GRACE}s grace period"
      SKIPPED=$((SKIPPED + 1))
    else
      act "$pid" "orphaned test browser, ${AGE}s old, no test run"
    fi
  done < <(pgrep -f chrome-headless-shell 2>/dev/null)
fi

# ---------------------------------------------------------------------------
# 2. Abandoned preview servers
# ---------------------------------------------------------------------------
# A live preview has a browser attached, so an ESTABLISHED connection on the
# port is the liveness test. No connection plus old enough means abandoned.
while read -r pid port; do
  [ -z "$pid" ] && continue

  # Rule 1: only reap servers owned by the Claude desktop app. A dev server the
  # user started by hand has a different parent and is none of our business.
  # NB: not PPID — bash reserves that name and assigning to it is a fatal error.
  OWNER_PID=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
  PARENT=$(ps -o args= -p "${OWNER_PID:-0}" 2>/dev/null || true)
  case "$PARENT" in
    *Claude.app*) ;;
    *) say "  SKIP        port $port: not started by Claude, leaving alone"
       SKIPPED=$((SKIPPED + 1)); continue ;;
  esac

  AGE=$(age_seconds "$pid") || AGE=""
  if [ -z "$AGE" ]; then
    say "  SKIP        preview server port $port: age unknown, leaving alone"
    SKIPPED=$((SKIPPED + 1)); continue
  fi
  if [ "$AGE" -lt "$SERVER_GRACE" ]; then
    say "  SKIP        preview server port $port, ${AGE}s old, under grace period"
    SKIPPED=$((SKIPPED + 1)); continue
  fi

  CONNS=$(lsof -nP -iTCP:"$port" -sTCP:ESTABLISHED 2>/dev/null | grep -c . || true)
  if [ "${CONNS:-0}" -gt 0 ]; then
    say "  SKIP        preview server port $port: $CONNS live connection(s)"
    SKIPPED=$((SKIPPED + 1)); continue
  fi

  act "$pid" "abandoned preview server on port $port, ${AGE}s old"
  [ -n "${OWNER_PID:-}" ] && [ "$DRY_RUN" -eq 0 ] && kill "$OWNER_PID" 2>/dev/null
done < <(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null \
         | awk '/[Pp]ython/ {split($9,a,":"); print $2, a[length(a)]}' | sort -u)

# ---------------------------------------------------------------------------
# 3. Advisory only. Sessions are the user's work; the guard never closes them.
# ---------------------------------------------------------------------------
SESSIONS=$(( $(pgrep -f "claude-code/.*claude.app" 2>/dev/null | wc -l | tr -d ' ') / 2 ))
if [ "$SESSIONS" -gt 3 ]; then
  # Read the size off the host rather than printing a figure. This line said "16 GB Mac" for a
  # month after the estate moved to the 24 GB Mac mini on 15 Oct 2026, overstating the pressure
  # and understating the headroom by 8 GB (finding 20261110-phase-2-1262).
  MEMBYTES=$(sysctl -n hw.memsize 2>/dev/null || echo 0)
  if [ "$MEMBYTES" -gt 0 ]; then
    HOSTGB="$(( MEMBYTES / 1073741824 )) GB"
  else
    HOSTGB="this"
  fi
  say "  ADVISORY    $SESSIONS Claude Code sessions open. Not touching them, but"
  say "              this is the main cause of memory pressure on a $HOSTGB Mac."
fi

# ---------------------------------------------------------------------------
# 4. Credential copies. Rule 1 of the credential rules is one copy per secret,
#    at ~/.config/od. It keeps being broken by hand inside slot runs rather
#    than by code, so there is no call site to fix and nothing was LOOKING:
#    the live Airtable token sat world-readable in two different agent scratch
#    directories for weeks (findings 20260924-report-597, 20261010-phase-5-822).
#    The guard reads nothing aloud and takes the world-readable bit off what it
#    finds. A real run also passes --delete-unread, which removes ONLY a file
#    whose whole content is the secret, that no durable code references, and
#    that never had a route off this Mac; anything else is reported and kept,
#    because rule 1 of this script is that it never costs work.
#    Why that is not the old caution: a PAT copy sat in a scratch folder from
#    29 Sep to 21 Oct 2026 and this job exited 1 on every hourly run for three
#    weeks, so its red light meant nothing and would have buried a real one
#    (findings 20261019-phase-2-990, 20261020-phase-2-1007). No unattended run
#    could clear it either, because a bare rm is refused by the permission
#    settings the robots are started with (20261015-agent-dispatch-902,
#    20261020-agent-dispatch-1013). The delete belongs where the proof is.
# ---------------------------------------------------------------------------
#    A dry run LOOKS and nothing more: --dry-run means this script changes
#    nothing, so it must not tighten a mode either, and it must still exit 0.
#    (Caught by the existing "dry run changes nothing" test on the first wiring
#    of this step, 11 Oct 2026.)
HERE_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SECRET_COPIES=0
if [ -f "$HERE_DIR/secret-copy-guard.py" ]; then
  GUARD_ARGS=(--delete-unread)
  [ "$DRY_RUN" -eq 1 ] && GUARD_ARGS=(--no-chmod)
  GUARD_OUT=$(python3 "$HERE_DIR/secret-copy-guard.py" "${GUARD_ARGS[@]+"${GUARD_ARGS[@]}"}" 2>&1); GUARD_RC=$?
  while IFS= read -r line; do [ -n "$line" ] && say "  $line"; done <<< "$GUARD_OUT"
  [ "$GUARD_RC" -eq 1 ] && [ "$DRY_RUN" -eq 0 ] && SECRET_COPIES=1
else
  say "  SKIP        secret-copy-guard.py not in $HERE_DIR"
fi

# ---------------------------------------------------------------------------
# 5. Memory alarm (22 Nov 2026). The Mac froze that morning. fseventsd, the
#    macOS file-change tracker, had grown from under 0.4 GB on 18 Nov to
#    14.4 GB of 24 GB (shutdown-stall spindump). This guard never looked at
#    memory, so it ran clean every hour while the Mac filled up. It now reads:
#      - the share of memory still free (kern.memorystatus_level), and
#      - the three biggest processes from `top`. Its MEM column counts
#        compressed memory and root daemons. `ps` RSS leaves compressed memory
#        out, which is exactly where a slow leak hides.
#    Either crossing its limit turns the job red, with the reason as the last
#    line of the run. It reads and reports. It never kills anything (rule 1).
# ---------------------------------------------------------------------------
FREE_FLOOR_PCT=15     # below this the Mac squashes and swaps instead of working
PROC_LIMIT_MB=4096    # one process past 4 GB on a 24 GB Mac is a leak
VM_LIMIT_MB=9216      # the Home Assistant VM holds about 6.6 GB by design

gb_text () { awk -v m="$1" 'BEGIN{printf "%.1f GB", m/1024}'; }

# top's MEM value ("6609M", "14G", "895M+", "512K") as whole megabytes.
# Prints nothing and fails on anything it cannot read.
to_mb () {
  echo "$1" | awk '{
    v=$1; sub(/[+-]$/, "", v); u=substr(v, length(v)); n=substr(v, 1, length(v)-1)
    if (n !~ /^[0-9]+(\.[0-9]+)?$/) exit 1
    if (u=="G") printf "%d\n", n*1024
    else if (u=="M") printf "%d\n", n
    else if (u=="K") printf "%d\n", n/1024
    else if (u=="B") printf "%d\n", n/1048576
    else exit 1 }' | grep -E '^[0-9]+$'
}

# $1 = percent of memory free, $2 = top rows, biggest first, as "MEM COMMAND".
# Prints one MEMORY line. On a breach, sets MEM_ALARM_TEXT and returns 1.
# The ADVICE for a breach, which is not the same for every program (finding
# 20261221-agent-dispatch-1767). A Chrome renderer that has grown past its limit is a
# leaking TAB: quitting and reopening Chrome frees it in seconds, and the Mac does not
# need restarting at all. mac-guard sat red for two days telling Kevin to restart the
# Mac for one, and the Monday restart then gave up on its own. top truncates the
# command to 15 characters, so a renderer reads as "Google Chrome He".
mem_advice () {
  case "$1" in
    "Google Chrome"*) echo "A Chrome tab is leaking: quit and reopen Chrome, which frees it without a restart." ;;
    *) echo "Restart the Mac today, or it will slow to a crawl." ;;
  esac
}

memory_verdict () {
  local free="$1" rows="$2" alarm="" alarm_name="" biggest="" mem name mb limit
  while read -r mem name; do
    [ -z "$mem" ] && continue
    mb=$(to_mb "$mem") || continue
    biggest="${biggest:+$biggest, }$name $(gb_text "$mb")"
    limit=$PROC_LIMIT_MB
    case "$name" in VBoxHeadless*) limit=$VM_LIMIT_MB ;; esac
    if [ -z "$alarm" ] && [ "$mb" -gt "$limit" ]; then
      alarm="$name is using $(gb_text "$mb"), over its $(gb_text "$limit") limit. One program that size is a leak (fseventsd reached 14.4 GB and froze the Mac on 22 Nov 2026)"
      alarm_name="$name"
    fi
  done <<< "$rows"
  if ! [[ "$free" =~ ^[0-9]+$ ]]; then
    free=""
  fi
  if [ -z "$free" ] && [ -z "$biggest" ]; then
    say "  SKIP        memory: could not read it, leaving alone"
    return 0
  fi
  [ -n "$free" ] && [ -n "$biggest" ] && MEM_READ=1
  say "  MEMORY      ${free:-unknown}% free. Biggest: ${biggest:-unknown}"
  if [ -z "$alarm" ] && [ -n "$free" ] && [ "$free" -lt "$FREE_FLOOR_PCT" ]; then
    alarm="only ${free}% of memory is free (the alarm is below ${FREE_FLOOR_PCT}%). Biggest: ${biggest:-unknown}"
  fi
  [ -z "$alarm" ] && return 0
  MEM_ALARM_TEXT="MEMORY ALARM: $alarm. $(mem_advice "$alarm_name")"
  return 1
}

MEM_ALARM_TEXT=""
MEM_READ=0
NUDGE_FAILED=0
# Tests set these two, so a real run in a test cannot go red on this Mac's memory.
FREE_NOW=${MAC_GUARD_FREE_PCT-$(sysctl -n kern.memorystatus_level 2>/dev/null || true)}
TOP_NOW=${MAC_GUARD_TOP-$(top -l 1 -o mem -n 3 -stats mem,command 2>/dev/null | awk 'seen && NF {print} /^MEM/ {seen=1}')}
memory_verdict "$FREE_NOW" "$TOP_NOW" || true

# A red job reaches nobody on its own, so the alarm goes on Kevin's phone. It
# clears only when BOTH readings worked: "could not read it" is not "healthy".
send_nudge () {
  local out rc
  if [ ! -f "$HERE_DIR/mac-nudge.py" ]; then
    say "  SKIP        mac-nudge.py not in $HERE_DIR"
    return 0
  fi
  out=$(python3 "$HERE_DIR/mac-nudge.py" "$@" 2>&1); rc=$?
  [ -n "$out" ] && say "  NUDGE       $out"
  [ "$rc" -ne 0 ] && NUDGE_FAILED=1
  return 0
}
if [ "$DRY_RUN" -eq 0 ]; then
  if [ -n "$MEM_ALARM_TEXT" ]; then
    send_nudge raise memory "$MEM_ALARM_TEXT"
  elif [ "$MEM_READ" -eq 1 ]; then
    send_nudge clear memory
  fi
  # A restart in the last 2 days, by the Monday job or by Kevin, settles any
  # reminder to do one. Here rather than at login, so it cannot delay the catch-up
  # and a failed clear is tried again next hour. Otherwise a reminder he ticked off
  # without restarting comes back the next day, not next Monday.
  BOOT_S=$(sysctl -n kern.boottime 2>/dev/null | sed -nE 's/^\{ sec = ([0-9]+),.*/\1/p')
  if [[ "$BOOT_S" =~ ^[0-9]+$ ]]; then
    if [ $(( $(date +%s) - BOOT_S )) -lt 172800 ]; then
      send_nudge clear restart
    else
      send_nudge again restart
    fi
  fi
fi

# ---------------------------------------------------------------------------
# 6. Claude sign-in for the phone doors (22 Dec 2026). Kevin's phone reaches his
#    agent chats through launchd "doors" that run on the Mac's own Claude
#    sign-in. It has a fixed end date. It ran out at 03:23 UTC on 20 Dec, every
#    door's link died at 06:31, and the doors kept printing "Ready", so nothing
#    went red. Kevin found out from his phone the next day (the 18 Nov lapse went
#    two days unseen the same way). claude-login-watch.py reads the end date,
#    puts a reminder on Kevin's phone 7 days ahead or the moment it breaks, and
#    restarts the doors once he has signed back in. A dry run only reports.
#    Since 27 Dec 2026 it also reads the DESKTOP app's own sign-in, a separate
#    one that every scheduled task runs on: it died at 09:05 on 26 Dec 2026 and
#    daily-ops and both build slots were skipped for four days while this step
#    said HEALTHY, because the CLI sign-in it read was still valid.
CLAUDE_LOGIN_RED=0
LOGIN_VERDICT=""
if [ -f "$HERE_DIR/claude-login-watch.py" ]; then
  LOGIN_ARGS=()
  [ "$DRY_RUN" -eq 1 ] && LOGIN_ARGS=(--dry-run)
  LOGIN_OUT=$(python3 "$HERE_DIR/claude-login-watch.py" "${LOGIN_ARGS[@]+"${LOGIN_ARGS[@]}"}" 2>&1); LOGIN_RC=$?
  while IFS= read -r line; do [ -n "$line" ] && say "  $line"; done <<< "$LOGIN_OUT"
  LOGIN_VERDICT=$(printf '%s\n' "$LOGIN_OUT" | grep '^claude-login:' | tail -1)
  [ "$LOGIN_RC" -ne 0 ] && [ "$DRY_RUN" -eq 0 ] && CLAUDE_LOGIN_RED=1
else
  say "  SKIP        claude-login-watch.py not in $HERE_DIR"
fi

say "mac-guard done: $KILLED reaped, $SKIPPED left alone"
# The job log keeps the last 600 characters: a red sign-in line goes near the end.
[ "$CLAUDE_LOGIN_RED" -eq 1 ] && [ -n "$LOGIN_VERDICT" ] && say "$LOGIN_VERDICT"
# Last on purpose: the job log keeps only the final 600 characters of a run.
[ -n "$MEM_ALARM_TEXT" ] && say "$MEM_ALARM_TEXT"

# A dry run reports and changes nothing, so it always exits 0.
[ "$DRY_RUN" -eq 1 ] && exit 0
# A live credential sitting outside ~/.config/od is worth a red job: the
# exposure is off it, but only Kevin can rotate the value, so the run must not
# read as clean until he has.
[ "$SECRET_COPIES" -eq 1 ] && exit 1
# A memory breach is the other: left alone it ends in a frozen Mac.
[ -n "$MEM_ALARM_TEXT" ] && exit 1
# The phone doors' Claude sign-in is gone, a door stays down, or the check is blind.
[ "$CLAUDE_LOGIN_RED" -eq 1 ] && exit 1
# An alarm that could not reach Kevin, or a reminder that could not be cleared.
[ "$NUDGE_FAILED" -eq 1 ] && exit 1
exit 0
