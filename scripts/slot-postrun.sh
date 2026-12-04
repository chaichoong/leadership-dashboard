#!/bin/bash
# Shared epilogue for every role-agent slot wrapper (task-manager-run.sh,
# inbound-triage-run.sh, agent-slot-run.sh). One copy, because on 26 Aug 2026
# three diverging copies of this block turned a SUCCESSFUL 17:00 board pass
# into "task-manager run FAILED (rc=0)" (finding 20260827-phase-2-381): the
# privacy sweep quarantined monitoring/schema-2026-08-26.json (the drift
# scanner's Airtable schema snapshot, whose field DESCRIPTIONS matched the
# '"description":' leak pattern) and the failure branch then reported the run
# as failed even though the agent's own exit code was 0.
#
# The contract now:
#   - The run's REAL exit code is preserved. rc!=0 fails with that rc.
#   - Auth or broken markers in the log tail fail the run (exit 1) even on
#     rc=0, because a headless claude exits 0 after printing a 401.
#   - A privacy quarantine alone is INFORMATIONAL: the file is moved to
#     scratch and reported loudly on stderr (which lands in the job-status
#     tail), but a successful run is still reported as successful. The old
#     hard-fail did not teach anyone anything; it mislabelled good runs.
#   - Drift's schema snapshots (monitoring/schema-YYYY-MM-DD.json) are never
#     quarantined: they carry field NAMES and DESCRIPTIONS from the table
#     structure, not message content. They false-positived on 25 Aug 2026
#     (41 committed files, saved only by the git-tracked exemption) and again
#     on 26 Aug (that day's file, untracked until the nightly fixer commits
#     it, so the git-tracked exemption could not save it).
#   - Git-tracked files are never quarantined (as before): moving one re-arms
#     the failure for the next slot after a git restore.
#
#   - A line matching <tolerated_ere> is NOT a failure marker even when it also
#     matches <bad_ere>. Added 16 Sep 2026, finding 20260915-daily-ops-exceptions-531:
#     the bare `"error"` pattern in the inbound-triage marker list matched the
#     triage scan's own tolerated retry line — `{"error": "GMAIL RATE METRIC
#     STILL FULL after 585s ... The watermark is NOT advanced, so no mail is
#     lost"` — and marked the 14 Sep 13:00 slot FAILED (exit 1) although it
#     completed. Dropping the bare `"error"` pattern instead would have blinded
#     the check that catches a headless claude printing `API Error:
#     {"type":"error",...}` and then exiting 0, which is why it is a subtraction
#     and not a deletion. Nothing is blinded by tolerating a line that names
#     itself as survivable: the real outcome is decided independently by each
#     wrapper's own verify step (__verify_slot), which supersedes rc when the
#     work genuinely did not finish.
#
# Usage:
#   slot-postrun.sh <job> <rc> <log> <start_line> <marker> <scratch> \
#                   <leak_ere> <bad_ere> [tolerated_ere]
# SLOT_POSTRUN_REPO overrides the repo root (used by tests/slot-postrun.test.js).
set -u
JOB="${1:?job}"
RC="${2:?rc}"
LOG="${3:?log}"
START_LINE="${4:?start_line}"
MARKER="${5:?marker}"
SCRATCH="${6:?scratch}"
LEAK_ERE="${7:?leak_ere}"
BAD_ERE="${8:?bad_ere}"
# Optional. Empty means "tolerate nothing", which is the old behaviour exactly.
TOLERATED_ERE="${9:-}"
REPO="${SLOT_POSTRUN_REPO:-/Users/kevinbrittain/Projects/leadership-dashboard}"

# Privacy sweep: quarantine content-bearing files THIS RUN left in
# monitoring/ (files newer than the start marker only), never git-tracked
# files, never the drift scanner's schema snapshots.
LEAKED=""
while IFS= read -r f; do
  [ -z "$f" ] && continue
  case "$(basename "$f")" in
    schema-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].json) continue ;;
  esac
  if git -C "$REPO" ls-files --error-unmatch "${f#"$REPO"/}" >/dev/null 2>&1; then
    continue
  fi
  if grep -qlE "$LEAK_ERE" "$f" 2>/dev/null; then
    mv "$f" "$SCRATCH/" && LEAKED="$LEAKED $f"
  fi
done < <(find "$REPO/monitoring" -type f -newer "$MARKER" 2>/dev/null)

# Repo TOP-LEVEL sweep (1 Sep 2026): the 13:00 and 17:00 task-manager slots
# wrote report-*.json/md into the repo root — the skill referenced $LOG_DIR
# and $SCRATCH, which the runner never exported under those names, so
# relative writes landed in the wrapper's cwd (the repo). The variable names
# are fixed in the skill, but an instruction is not a gate: any top-level
# file THIS RUN created that is named like a slot-run artifact, or that
# carries leak content, is quarantined. Scoped to -maxdepth 1 and -newer so
# another session's repo work is never touched; git-tracked files stay
# exempt, same as everywhere else.
while IFS= read -r f; do
  [ -z "$f" ] && continue
  if git -C "$REPO" ls-files --error-unmatch "${f#"$REPO"/}" >/dev/null 2>&1; then
    continue
  fi
  case "$(basename "$f")" in
    report*|board*.json|gate*.json|dispatch-queue*.json) : ;;
    *) grep -qlE "$LEAK_ERE" "$f" 2>/dev/null || continue ;;
  esac
  mv "$f" "$SCRATCH/" && LEAKED="$LEAKED $f"
done < <(find "$REPO" -maxdepth 1 -type f -newer "$MARKER" 2>/dev/null)

# Repo-WIDE sweep (2 Sep 2026, finding 20260902-task-manager-17-435): the
# 17:00 task-manager slot ignored its scratch dir and wrote ten helper
# scripts into scripts/_tm_*.py, a close-proposal text and a task briefing
# (message content) into the public checkout. The top-level sweep above
# could not see any of it. Two rules, both scoped to files THIS RUN created
# (newer than the marker) that git does not track:
#   1. by NAME anywhere: an underscore-prefixed file under scripts/ (the
#      agents' own helper-script habit), a rec*-output.md briefing, or a
#      slot artifact (report*/board*/gate*/dispatch-queue*/close_*);
#   2. by CONTENT anywhere except tests/ (fixtures legitimately carry the
#      leak markers) and the scratch dir itself.
# Never .git, node_modules, or another session's worktree under .claude/.
# Quarantined, never deleted, and reported — same informational contract.
while IFS= read -r f; do
  [ -z "$f" ] && continue
  rel="${f#"$REPO"/}"
  case "$rel" in
    monitoring/*|tests/*) continue ;;
  esac
  case "$f" in
    "$SCRATCH"/*) continue ;;
  esac
  if git -C "$REPO" ls-files --error-unmatch "$rel" >/dev/null 2>&1; then
    continue
  fi
  base="$(basename "$f")"
  named=0
  case "$base" in
    report*|board*.json|gate*.json|dispatch-queue*.json|close_*|rec*-output.md) named=1 ;;
  esac
  case "$rel" in
    scripts/_*) named=1 ;;
  esac
  if [ "$named" -eq 0 ]; then
    grep -qlE "$LEAK_ERE" "$f" 2>/dev/null || continue
  fi
  mv "$f" "$SCRATCH/" && LEAKED="$LEAKED $rel"
done < <(find "$REPO" -mindepth 2 -type f -newer "$MARKER" \
           -not -path "$REPO/.git/*" -not -path "*/node_modules/*" \
           -not -path "$REPO/.claude/worktrees/*" 2>/dev/null)
rm -f "$MARKER"

# WHATSAPP LOOKUPS, READ OUTSIDE CLAUDE (finding 20261011-agent-dispatch-834). macOS Full Disk
# Access belongs to the job's own /usr/bin/python3, never to the claude binary, so an agent's
# `whatsapp-sweep.py lookup` fails "authorization denied". The refused lookup queues a request
# (whatsapp-sweep.py writes it); this step reads each one HERE, after claude has exited, the same
# way inbound-triage-run.sh pre-reads iMessage, and leaves the answer where the same lookup
# command finds it on the agent's next run. At most five a run, one contact each. A lookup never
# fails the slot, and answers older than whatsapp-sweep.py's LOOKUP_FRESH_HOURS are deleted.
if [ -f "$REPO/scripts/whatsapp-sweep.py" ]; then
  /usr/bin/python3 - "$REPO/scripts/whatsapp-sweep.py" \
    "${WHATSAPP_LOOKUP_DIR:-$HOME/knowledge-os/logs/whatsapp-lookup}" <<'WA_LOOKUPS' || true
import json, os, subprocess, sys, time
from datetime import datetime, timezone
sweep, root = sys.argv[1], sys.argv[2]
reqs, results = os.path.join(root, "requests"), os.path.join(root, "results")
for n in (os.listdir(results) if os.path.isdir(results) else []):
    try:
        if time.time() - os.path.getmtime(os.path.join(results, n)) > 72 * 3600: os.remove(os.path.join(results, n))
    except OSError as ex: print("whatsapp lookups: an old answer could not be deleted: %s" % ex, file=sys.stderr)
names = sorted(n for n in os.listdir(reqs) if n.endswith(".json"))[:5] if os.path.isdir(reqs) else []
env = dict({k: v for k, v in os.environ.items() if k != "CLAUDECODE"}, WHATSAPP_LOOKUP_SERVING="1")
filed = 0
for n in names:
    try:                                                      # everything per request, so one bad file never jams the rest
        req = {}                                              # never the previous request's fields on this one's answer
        try:                                                  # a broken request is answered with why and removed
            with open(os.path.join(reqs, n)) as fh: loaded = json.load(fh)
            if not isinstance(loaded, dict): raise ValueError("not a JSON object")
            req = loaded
            # No cap unless the request named one (finding 20261119-agent-dispatch-1367): this step used to force
            # --limit 40 on every request, which cut a 90-day window back to the newest 40 messages.
            who, days = str(req["who"]).strip(), str(int(req.get("days") or 60))
            argv = [sys.executable, sweep, "lookup", "--who", who, "--days", days]
            if req.get("limit"): argv += ["--limit", str(int(req["limit"]))]
            if req.get("before"): argv += ["--before", str(req["before"])]
            r = subprocess.run(argv, capture_output=True, text=True, timeout=120, env=env)
            try: out = json.loads(r.stdout)
            except ValueError: out = {"error": "the lookup outside claude printed no JSON (rc=%s)" % r.returncode, "stderr": r.stderr[-500:]}
        except Exception as ex:                               # noqa: BLE001
            out = {"error": "the request could not be read outside claude: %s" % ex}
        if not isinstance(out, dict): out = {"error": "the lookup outside claude printed JSON that is not an object"}
        out.update({k: req.get(k) for k in ("task", "who", "days", "limit", "before", "asked", "attempts")})
        out["answered"] = datetime.now(timezone.utc).isoformat(timespec="microseconds")
        os.makedirs(results, mode=0o700, exist_ok=True)
        with open(os.path.join(results, n + ".tmp"), "w") as fh: json.dump(out, fh, indent=1)
        os.replace(os.path.join(results, n + ".tmp"), os.path.join(results, n))
        os.remove(os.path.join(reqs, n))
        filed += 1
    except Exception as ex:                                   # noqa: BLE001
        print("whatsapp lookups: request %s not filed (%s); it stays for the next slot" % (n, ex), file=sys.stderr)
if names: print("whatsapp lookups: %d of %d queued request(s) read outside claude" % (filed, len(names)), file=sys.stderr)
# AN ANSWER WAKES ITS TASK (finding 20261122-agent-dispatch-1417). On 22 Nov 2026 a lookup was answered here at
# 13:40, but its task sat behind a TOOL wall that only a closed finding wakes, and the answer was deleted unread
# 72 hours later. Each filed answer not yet given to its agent now asks whatsapp-sweep.py lookup-wake to clear
# that task's lookup wall: only a TOOL wall whose subject is exactly whatsapp-lookup, on an AI-held task that
# queued this request, never any other wall. A wake that should be retried (exit 1) is tried next slot, at most
# five a run, and never fails the slot.
woken = 0
for n in sorted(os.listdir(results) if os.path.isdir(results) else [])[:50]:
    if woken >= 5 or not n.endswith(".json"): continue
    p = os.path.join(results, n)
    try:
        with open(p) as fh: ans = json.load(fh)
        if not isinstance(ans, dict) or ans.get("served") or ans.get("woken") or not ans.get("task"): continue
        w = subprocess.run([sys.executable, sweep, "lookup-wake", "--task", str(ans["task"]), "--result", n,
                            "--results-dir", results],
                           capture_output=True, text=True, timeout=120, env=env)
        if w.returncode != 0:
            print("whatsapp lookups: the wake for %s failed (rc=%s): %s" % (ans["task"], w.returncode, (w.stderr or w.stdout)[-300:]), file=sys.stderr)
            continue
        ans["woken"] = datetime.now(timezone.utc).isoformat(timespec="microseconds")   # settled: woken or refused for good
        try: ans["wake"] = json.loads((w.stdout or "").strip().splitlines()[-1])
        except (ValueError, IndexError): ans["wake"] = {"raw": (w.stdout or "")[-300:]}
        with open(p + ".tmp", "w") as fh: json.dump(ans, fh, indent=1)
        os.replace(p + ".tmp", p)
        woken += 1
    except Exception as ex:                                   # noqa: BLE001
        print("whatsapp lookups: answer %s not checked for a wake (%s)" % (n, ex), file=sys.stderr)
if woken: print("whatsapp lookups: %d answer(s) handed back to their task" % woken, file=sys.stderr)
WA_LOOKUPS
fi

TAIL_TEXT=$(tail -n +$((START_LINE + 1)) "$LOG" 2>/dev/null)
BAD=$(printf '%s\n' "$TAIL_TEXT" | grep -E "$BAD_ERE" || true)
# Subtract the lines the caller has declared survivable. Done AFTER the match,
# never by weakening BAD_ERE, so the pattern that catches a real error JSON
# stays exactly as strict as it was.
if [ -n "$TOLERATED_ERE" ] && [ -n "$BAD" ]; then
  BAD=$(printf '%s\n' "$BAD" | grep -Ev "$TOLERATED_ERE" || true)
fi
# The done line records the code this wrapper actually EXITS with, not the raw
# code of the wrapped script (finding 20261001-exceptions-676). It used to
# print rc=$RC before the BAD verdict below was acted on, so a run that failed
# on log markers wrote "done rc=0" and then exited 1: runs.log said the slot
# succeeded while the queue recorded it as died, and every reader that parses
# this line (check-routines.py death_causes, estate-status.py) believed the log.
# The first marker goes on the line too, so the cause is in the log, not only
# on a stderr stream nothing keeps.
EXIT_RC="$RC"
EXIT_WHY=""
if [ "$RC" -eq 0 ] && [ -n "$BAD" ]; then
  EXIT_RC=1
  EXIT_WHY=" (rc=0 but log tail carried failure markers: $(printf '%s\n' "$BAD" | head -1 | cut -c1-120))"
fi
echo "===== done rc=${EXIT_RC}${EXIT_WHY} $(date) =====" >> "$LOG"

if [ -n "$LEAKED" ]; then
  echo "PRIVACY: content-bearing files quarantined from monitoring/ to $SCRATCH:$LEAKED" >&2
fi

if [ "$RC" -ne 0 ]; then
  printf '%s\n' "$BAD" | head -5 >&2
  echo "$JOB run FAILED (rc=$RC) — see $LOG" >&2
  exit "$RC"
fi
if [ -n "$BAD" ]; then
  printf '%s\n' "$BAD" | head -5 >&2
  echo "$JOB run FAILED (rc=0 but the log tail carries failure markers) — see $LOG" >&2
  exit 1
fi
# What the slot actually read and decided, so "OK" means something. The inbox sort used to say
# only "inbound-triage run OK", so a run that decided sixty messages and one that decided none
# wrote the identical line (finding 20261111-daily-ops-1278). scripts/slot-tally.py holds the rule
# and says "tally unavailable" rather than a zero when it cannot read. It must never fail a green
# slot, so its own failure is swallowed to an empty clause.
slot_tally() {
  python3 "$(dirname "$0")/slot-tally.py" "$JOB" 2>/dev/null || true
}

if [ -n "$LEAKED" ]; then
  echo "$JOB run OK$(slot_tally) (with privacy quarantine — a file-writing behaviour needs fixing, see stderr)"
  exit 0
fi
echo "$JOB run OK$(slot_tally)"
