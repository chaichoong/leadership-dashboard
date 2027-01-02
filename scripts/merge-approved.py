#!/usr/bin/env python3
"""Merge what Kevin approved: every approved MERGE card, through merge-pr.py, with no model.

WHY (Kevin, 7 Oct 2026). A fix to a protected file reaches Kevin as one MERGE card
(scripts/merge_card.py, raised by fixer-merge.py on a green gate). His card says "If you
approve, the robot runs merge-pr.py and the deploy, nothing else." This is that robot, and it
does exactly that: deterministic, no Claude tokens, run from the half-hourly hand-back poll.

For each card:
  approved, open      merge-pr.py --pr N, once, behind a lock per PR and a lock for the run.
                      Green: read the merge commit, land the PR's findings (findings.py land,
                      which wakes every TOOL wall on them at the next sweep), watch the Pages
                      deploy, then close the card with `agent-dispatch.py complete --evidence`.
                      Red: write the gate's last 20 lines on the card and leave the PR open. His
                      approval STANDS (13 Nov 2026): the card is not sent back to his queue, and
                      the robot tries again by itself, no sooner than RED_RETRY_HOURS after the
                      last red, at most RED_MAX reds on the same head. After the last one it files
                      ONE high finding and the card rests out of his queue until the PR's head
                      changes; a new head goes back to him through changed(). The card records the
                      PR head that was tested and merge-pr.py merges that head only (--expect-head).
  merged on GitHub    an open card whose PR is already merged lands its findings and is closed with
                      the merge commit when approved; with no verdict, `complete` refuses it, so it
                      is noted once and its approve line says Approve only closes the card.
  edit asked for      "Approved with minor edits" with a note, or "Changes requested": a merge
                      card cannot make an edit, so nothing merges; the change goes to the fixer
                      as a HIGH finding and the card goes back to his queue saying so.
  rejected            the PR is left open and the card says so, once.
  PR closed unmerged  closed on GitHub without merging (14 Nov 2026): nothing can merge, so the robot
                      closes the card itself, once, whatever the verdict, with a dated Notes line, and
                      puts the findings left pending on that PR back in the fixer's queue
                      (findings.py reopen --force). Never sent back: Approve would run nothing.
  PR moved            the head changed after the card was raised: the new code is dry-run tested.
                      Green and the card refreshed: back to Kevin, whose Approve now merges the new
                      head. Anything else (not green, head unreadable, refresh failed) is NOT sent
                      back: the card rests and the robot re-tests by itself on the red clock, at most
                      RED_MAX times on that new head, then ONE stop finding (14 Nov 2026).
  no tested head      the card is whole but its Tested head line is missing (14 Nov 2026): treated
                      like a moved head. The robot dry-run tests the PR's CURRENT head itself; only a
                      green run whose card refresh succeeded goes back to Kevin, now showing the head
                      his Approve merges. Anything else rests on the moved clock, then ONE stop finding.
  any other failure   the merge run raised, the PR could not be read, GitHub gave a state that is not
                      OPEN, MERGED or CLOSED, or merge-pr.py said merged and GitHub disagrees (14 Nov
                      2026): NOT sent back, because his Approve would re-run exactly what failed. His
                      approval stands and the robot retries by itself on the red clock, counted per
                      card head and per kind of failure; the reason goes on the Notes once. At RED_MAX
                      tries, ONE stop finding quoting the last error, then the card rests until the
                      head changes or he approves again.
  no real approval    no Sent For Approval By, no Approved At, or one older than the card:
                      never merged (scripts/approval_evidence.py, the send paths' own check).
  not a card any more its body no longer opens with the MERGE CARD line, lost the approve line, or
                      was not sent by the Builder: never merged.

The only paths that put a card back in Kevin's queue: a green, refreshed card for a moved head or a
card with no tested head (Approve merges that head), and an edit he asked for (note_edit: Approve
merges the PR as it is). A merged PR whose card cannot close changes its approve line to say Approve
only closes the card.

Usage:
    python3 scripts/merge-approved.py run              # work the cards now, one at a time
    python3 scripts/merge-approved.py run --detach     # the poll's form: queue it through job-queue.py
                                                       # (wrapped, behind the render), return at once
    python3 scripts/merge-approved.py list             # what it would do; writes nothing
Exit: 0 done, nothing to do, or a card resting on the robot's own retry clock (red, moved, no head,
a merge whose card would not close, any other failure: each listed in the JSON with its retryAt or
stopped); 1 a step of the run itself failed (a send-back, a close or a stop finding that could not
be written, an edit request not yet filed, and the FIRST try only of a held card: an attempts record
that cannot be read, or findings of a closed PR not yet back in the queue); 2 the card read failed.

Follow-ups to that review (15 Nov 2026, R1 to R10): merge-pr.py re-reads the card just before its
merge call (--card) and a verdict changed during the tests merges nothing (R1); a verdict changed in
the seconds after that read is said as "merged before your change was seen"; the refresh of a moved
card re-reads it first (R2); one error count per card head and approval across every kind (R3); a bad
record and a closed PR's owed reopen rest and stop like any failure (R4, R5); a card with no tested
head keeps its count (R6); a browser run with no failing test is not a red (R7); an edit request is
keyed on the finding filed for that verdict (R8); one failed card read is retried next run (R9); a
closed card the robot closed for a closed PR lets a reopened PR get a new card (finding 5).

15 Nov 2026 independent review, fixed here: a moved card is refreshed and put back in Kevin's queue
in ONE write (1); each card is re-read just before its real merge (2); only a gate that ran and
failed is a red, every other refusal is the error kind gate-refused (3); an edit request is never
said to have gone to the fixer until its finding filed (4); a closed PR's findings are retried until
they are back (6); a failed GitHub read keeps a moved rest and its count (7); a merged card that
will not close rests and stops (10); a red stop never borrows an error stop's finding (11); every
open card for a closed PR is closed (12); one bad attempts record costs only its own PR (15).
"""

import argparse
import fcntl
import json
import os
import signal
import subprocess
import sys
import time
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import merge_card  # noqa: E402
import tool_path  # noqa: E402
from approval_evidence import approval_evidence_problem  # noqa: E402

STATE_DIR = os.environ.get("MERGE_APPROVED_DIR") or os.path.expanduser("~/knowledge-os/logs/merge-approved")
# launchd's PATH is /usr/bin:/bin:/usr/sbin:/sbin and gh lives in ~/tools/bin, so every gh call
# (here and in merge-pr.py, which inherits this) would die "command not found". Node comes on
# PATH from scripts/agent-tools.sh, which the hand-back poll sources first.
for _d in (os.path.expanduser("~/tools/bin"),):
    if os.path.isdir(_d) and _d not in os.environ.get("PATH", "").split(os.pathsep):
        os.environ["PATH"] = _d + os.pathsep + os.environ.get("PATH", "")
ATTEMPTS = "attempts.json"
MERGE_TIMEOUT = 45 * 60          # merge-pr.py takes 5 to 15 minutes; its own suites cap at 30
PAGES_WORKFLOW = "253912194"     # pages-build-deployment (memory reference_deploy_poll.md)
# The Cloudflare stand-in (scripts/od-app-mirror.sh, 28 Nov 2026) writes the main commit it deployed
# here. While GitHub has the account flagged, Pages never runs, so this file is where a deploy shows.
MIRROR_STATE = os.path.expanduser("~/knowledge-os/logs/od-app-mirror/last-deployed-sha")
DEPLOY_WAIT = 15 * 60
DEPLOY_POLL = 20
# A red gate never sends the card back to Kevin (13 Nov 2026). PR #890's card was approved 33
# times in a week and nothing ran: both reds were tests the PR never touched, so the "fix on its
# own branch" the card waited for could never come. His approval of a tested head stands; the
# robot retries by itself on a clock, and stops after RED_MAX reds on the same head.
RED_RETRY_HOURS = merge_card.RED_RETRY_HOURS   # 6; one source, read by agent-dispatch.py's wall row too
RED_MAX = merge_card.RED_MAX                   # 4
# The clock plan() and fail() read. A module name, so a test can move time without touching
# the time module every other caller shares.
clock = time.time
# The queued run (job-queue.py run merge-approved): its process id, so the poll never queues two.
QUEUED_PID = "queued.pid"
QUEUE_LEASE_MIN = 60
# attempts.json results this script writes beside red/error/merged (14 Nov 2026).
CLOSED_RESULT = "closed-unmerged"   # the PR was closed without merging; the robot closed the card
MOVED_RESULT = "moved"              # the PR moved and its new head is not yet a card Kevin can approve
ERROR_RESULT = "error"              # a failure that is not a red gate: the robot retries by itself
REFRESHED_RESULT = "refreshed"      # re-tested green, card refreshed to the new head, sent back to Kevin
# The kinds of ERROR_RESULT, each counted on its own (a different failure starts again).
ERR_RUN = "run-broke"               # the merge run raised
ERR_READ = "pr-unreadable"          # gh could not read the PR
ERR_STATE = "pr-state"              # GitHub's state is not OPEN, MERGED or CLOSED (or MERGED with no commit)
ERR_DISAGREE = "github-disagrees"   # merge-pr.py said merged, GitHub says otherwise
# 15 Nov 2026 review: merge-pr.py refused with no failing test (finding 3): its own timeout or ours,
# tests that could not start, a merge result it could not build, "cannot judge", a draft, a private
# name, main moving onto the same files. Only a gate that ran and failed is a red.
ERR_GATE = "gate-refused"
ERR_CLOSE = "card-not-closed"       # the PR merged but `complete` would not close the card (finding 10)
ERR_REREAD = "card-unreadable"      # the card could not be re-read just before the merge (finding 2)
# merge-pr.py ran and GitHub could not be read afterwards, so whether a merge landed is not known (review
# N10). Never written as "nothing was merged" or "left open": the next run reads GitHub and decides.
ERR_UNCONFIRMED = "merge-unconfirmed"
# What each error kind's stop finding says it is (the default is the merge machinery or GitHub).
ERR_WORDS = {
    ERR_GATE: ("merge-pr.py refused each time without a failing test: no test ran, or the tests passed and "
               "something else stopped it (a conflict with main, a lagging GitHub ref, a busy gate, a draft, a "
               "private name, main changing the same files). Its own words are below, so read them before "
               "blaming the PR's tests."),
    ERR_CLOSE: ("The PR is MERGED; only the card would not close (agent-dispatch.py complete refused it). The "
                "merge and its findings are done."),
    ERR_UNCONFIRMED: ("merge-pr.py ran, and GitHub could not be read afterwards to say whether a merge landed, so "
                      "the card was left as it was each time."),
}
# Written once on a card, so a re-run never stacks the same line.
REJECTED_MARK = "MERGE CARD REJECTED:"
EDIT_MARK = "MERGE CARD NOT MERGED:"
# A card held for something that is not a merge run (15 Nov 2026 review R4, R5): a PR record in
# attempts.json that cannot be read, or a closed PR whose findings are not back in the queue. Counted
# in attempts.json under HELD_KEY (never under the PR's own key, which a bad record must keep as it
# is), on the same clock and cap as every other failure, then ONE stop finding.
HELD_KEY = "held"
HELD_BAD = "bad-record"
HELD_REOPEN = "reopen-owed"


def now_iso(now=None):
    return datetime.fromtimestamp(clock() if now is None else now, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _epoch(iso):
    """Seconds for an ISO time this script wrote, or None for anything it cannot read."""
    try:
        return datetime.strptime(str(iso or "")[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc).timestamp()
    except ValueError:
        return None


def _count(entry, key):
    try:
        return int((entry or {}).get(key) or 0)
    except (TypeError, ValueError):
        return 0


def _reds(entry):
    return _count(entry, "reds")


def _entry(attempts, pr):
    """(the PR's attempts record as a dict, problem words or ""). A record that is not an object is
    NOT read as "never tried" (15 Nov 2026 review finding 15): that would drop a rest or a stop and
    make a merge more likely. plan() holds that one PR instead, and every other card goes on."""
    v = attempts.get(str(pr))
    if v is None:
        return {}, ""
    if not isinstance(v, dict):
        return {}, ("its record in %s is not an object (%s), so what was tried on it cannot be read; "
                    "nothing runs for this PR until the record is fixed or removed" % (ATTEMPTS, repr(v)[:60]))
    return v, ""


def sh(args, timeout=120):
    # gh by its path, not PATH (finding 20261128-agent-dispatch-1483): launchd's PATH has no ~/tools/bin.
    return subprocess.run(tool_path.argv(args), capture_output=True, text=True, timeout=timeout, cwd=REPO)


def py(script, *args, timeout=300):
    return sh([sys.executable, os.path.join(HERE, script)] + list(args), timeout=timeout)


# ─── state: what was tried, so a red PR is not re-run every half hour ─────

def load_attempts():
    try:
        with open(os.path.join(STATE_DIR, ATTEMPTS)) as fh:
            v = json.load(fh)
        return v if isinstance(v, dict) else {}
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as e:
        # Unreadable is not "never tried": say so, and treat every card as untried, which at
        # worst runs a gate once more. Never the other way round.
        print("WARNING: %s unreadable (%s); every card counts as untried" % (ATTEMPTS, e), file=sys.stderr)
        return {}


def save_attempts(att):
    """Atomic: a temp file renamed over the real one (python-scripts.md lock lesson)."""
    os.makedirs(STATE_DIR, exist_ok=True)
    tmp = os.path.join(STATE_DIR, ATTEMPTS + ".tmp-%d" % os.getpid())
    with open(tmp, "w") as fh:
        json.dump(att, fh, indent=1)
    os.replace(tmp, os.path.join(STATE_DIR, ATTEMPTS))


class Lock:
    """An exclusive, non-blocking flock on STATE_DIR/<name>. `held` says whether we got it."""

    def __init__(self, name):
        os.makedirs(STATE_DIR, exist_ok=True)
        self.fh = open(os.path.join(STATE_DIR, name), "a")
        try:
            fcntl.flock(self.fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.held = True
        except OSError:
            self.held = False

    def release(self):
        if self.held:
            fcntl.flock(self.fh, fcntl.LOCK_UN)
            self.held = False
        self.fh.close()


# ─── what each card needs ──────────────────────────────────────────────────

def red_rest(card, last, now):
    """(action, why) while a red on the card's own head is resting, or None to go ahead.
    Pure. A red on another head, or an entry from before 13 Nov 2026 with no head, never rests."""
    if last.get("result") != "red" or not card["head"] or last.get("head") != card["head"]:
        return None
    reds, head = _reds(last), card["head"][:12]
    if reds >= RED_MAX:
        if not last.get("finding"):
            return "file-finding", "the gate failed %d times on %s and the finding is not filed yet" % (reds, head)
        return "skip", ("resting: the gate failed %d times on %s, so the robot stopped retrying (%s); a new "
                        "head brings the card back" % (reds, head, last["finding"]))
    if last.get("approvedAt") and card["approvedAt"] and card["approvedAt"] != last["approvedAt"]:
        return None    # he approved again since the red: his newer press runs now, within the cap
    since = _epoch(last.get("lastRedAt") or last.get("at"))
    if since is not None and now < since + RED_RETRY_HOURS * 3600:
        return "skip", ("red %d of %d on %s; his approval stands and the robot tries again by itself after %s"
                        % (reds, RED_MAX, head, now_iso(since + RED_RETRY_HOURS * 3600)))
    return None


def moved_rest(card, last, live_head, now):
    """(action, why) while re-tests of a MOVED head are resting, or None to go ahead. Pure.
    Keyed on the new head (newHead), so a further push starts the count again; "" is a head
    that could not be read. A card refreshed to that head is no longer moved: its verdict decides."""
    if last.get("result") != MOVED_RESULT or (last.get("newHead") or "") != (live_head or ""):
        return None
    if live_head and card["head"] and live_head.startswith(card["head"]):
        return None
    tries, new = _count(last, "movedTries"), (live_head or "an unreadable head")[:12]
    if tries >= RED_MAX:
        if not last.get("finding"):
            return "file-finding", ("the new code (%s) failed %d re-tests and the finding is not filed yet"
                                    % (new, tries))
        return "skip", ("resting: the PR moved to %s and that code failed %d re-tests, so the robot stopped (%s); "
                        "a new head starts again" % (new, tries, last["finding"]))
    since = _epoch(last.get("lastMovedAt") or last.get("at"))
    if since is not None and now < since + RED_RETRY_HOURS * 3600:
        return "skip", ("the PR moved to %s after the card was raised; re-test %d of %d was not a green card, so "
                        "the robot re-tests by itself after %s" % (new, tries, RED_MAX,
                                                                   now_iso(since + RED_RETRY_HOURS * 3600)))
    return None


def error_rest(card, last, now):
    """(action, why) while a failure that is not a red gate is resting, or None to go ahead. Pure.
    Keyed on the card's head, the kind of failure and his approval (fail() starts the count again
    when any of them changes). A record from before 14 Nov 2026 carries no errKind and is never
    rested here: plan() reads it as the old send-back it was."""
    kind = last.get("errKind")
    if last.get("result") != ERROR_RESULT or not kind or (last.get("head") or "") != (card["head"] or ""):
        return None
    if last.get("approvedAt") and card["approvedAt"] and card["approvedAt"] != last["approvedAt"]:
        return None    # he approved again since: his newer press runs now
    tries, head = _count(last, "errTries"), (card["head"] or "no head")[:12]
    if tries == 1 and kind == ERR_REREAD:
        return None    # one failed card read is a blip: the next run reads again (review R9)
    if tries >= RED_MAX:
        if not last.get("finding"):
            return "file-finding", ("the merge run failed %d times (%s) on %s and the finding is not filed yet"
                                    % (tries, kind, head))
        return "skip", ("resting: the merge run failed %d times (%s) on %s, so the robot stopped retrying (%s); a new "
                        "head or a new approval brings it back" % (tries, kind, head, last["finding"]))
    since = _epoch(last.get("lastErrAt") or last.get("at"))
    if since is not None and now < since + RED_RETRY_HOURS * 3600:
        return "skip", ("the merge run failed (%s, try %d of %d on %s); his approval stands and the robot tries again "
                        "by itself after %s" % (kind, tries, RED_MAX, head, now_iso(since + RED_RETRY_HOURS * 3600)))
    return None


def _held(attempts, pr, kind, about):
    """The count for a card held as KIND (HELD_BAD or HELD_REOPEN) about ABOUT, or {}. A count about
    something else (a record fixed and broken again, a later close) starts again."""
    held = attempts.get(HELD_KEY)
    e = held.get(str(pr)) if isinstance(held, dict) else None
    return e if isinstance(e, dict) and e.get("kind") == kind and e.get("about") == about else {}


def drop_mended_holds(attempts):
    """A bad record that reads cleanly again ends its hold (review N6), so the same breakage later is a
    new episode with its own count, note and stop finding, never a silent rest on an old finding.
    True when anything was dropped (the caller saves)."""
    held = attempts.get(HELD_KEY)
    if not isinstance(held, dict):
        return False
    mended = [k for k, e in held.items() if isinstance(e, dict) and e.get("kind") == HELD_BAD and not _entry(attempts, k)[1]]
    if mended:
        attempts[HELD_KEY] = {k: v for k, v in held.items() if k not in mended}
    return bool(mended)


def held_rest(attempts, pr, kind, about, now):
    """(action, why) while a held card rests, or None to try again. Pure. The same clock and cap as
    error_rest: the first try is retried on the next run (a blip), then RED_RETRY_HOURS apart, and at
    RED_MAX ONE stop finding, then quiet. A stop whose finding did not file goes again, which files it."""
    last = _held(attempts, pr, kind, about)
    tries = _count(last, "tries")
    if not tries:
        return None
    if tries >= RED_MAX:
        if not last.get("finding"):
            return None
        return "skip", "resting: %s, seen %d times, so the robot stopped (%s)" % (kind, tries, last["finding"])
    since = _epoch(last.get("lastAt"))
    if tries > 1 and since is not None and now < since + RED_RETRY_HOURS * 3600:
        return "skip", ("%s (try %d of %d); the robot looks again by itself after %s"
                        % (kind, tries, RED_MAX, now_iso(since + RED_RETRY_HOURS * 3600)))
    return None


def edit_note(card):
    return " ".join(card["feedback"].split())[:600]


def edit_asked(card):
    """True when his verdict asks for a change a merge card cannot make."""
    return card["outcome"] == "Changes requested" or (card["outcome"] == "Approved with minor edits"
                                                       and bool(card["feedback"].strip()))


def edit_filed(last, card):
    """The finding filed for THIS verdict's change request (keyed on its Approved At and note), or ''."""
    asked = last.get("edit") if isinstance(last.get("edit"), dict) else {}
    if (asked.get("approvedAt"), asked.get("note")) != (card["approvedAt"], edit_note(card)):
        return ""
    return asked.get("finding") or ""


def plan(card, attempts, now=None):
    """(action, why) for one card. Pure: the whole decision, so a test can reach it. NOW is the
    clock (seconds); the card may carry prState/prHead, read from GitHub by attach_live."""
    now = clock() if now is None else now
    pr, outcome, status = card["pr"], card["outcome"], card["status"]
    last, bad = _entry(attempts, pr)
    if status == "Cancelled":
        # A cancelled card is not an approval to act on, whatever its verdict says (review N11).
        return "skip", "cancelled"
    if status == "Completed":
        if outcome == "Rejected" and REJECTED_MARK not in card["notes"]:
            return "note-rejected", "Kevin rejected it"
        if last.get("result") == CLOSED_RESULT and last.get("reopenOwed"):
            # The card was closed but its pending findings were not all put back (15 Nov 2026 review
            # finding 6): what is owed is retried, on the held clock and cap (review R5).
            return held_rest(attempts, pr, HELD_REOPEN, last.get("at"), now) or (
                "reopen-owed", "PR #%d was closed unmerged and its pending findings are not back in the queue yet" % pr)
        return "skip", "closed"
    if bad:
        # Held, never read as "never tried" (finding 15), on the held clock and cap (review R4).
        return held_rest(attempts, pr, HELD_BAD, bad, now) or ("bad-record", bad)
    live_state, live_head = card.get("prState") or "", card.get("prHead") or ""
    if card.get("prReadError") and not live_head and last.get("result") == MOVED_RESULT:
        # One failed GitHub read must not break a moved-head rest (15 Nov 2026 review finding 7): with
        # nothing new to go on, the head is the one the rest was counting.
        live_head = last.get("newHead") or ""
    # MERGED with no merge commit is not a merge (it is ERR_STATE in _merge_locked), so it rests on
    # the clock like any other failure. A card with no prSha key (a caller that did not read it)
    # takes MERGED at its word.
    merged_live = live_state == "MERGED" and bool(card.get("prSha", "?"))
    if edit_asked(card) and (merged_live or live_state == "CLOSED") and not edit_filed(last, card):
        # A change he asked for is filed before anything closes the card (review N4, N7): the PR is
        # no longer open, so the finding says it needs new work, never a commit on this PR's branch.
        return "note-edit", "an edit was asked for on a PR that is %s" % ("merged" if merged_live else "closed")
    if merged_live and outcome not in merge_card.APPROVED:
        # Merged outside the card: nothing for his verdict to start (13 Nov 2026). Noted once.
        if last.get("result") == "merged-elsewhere" and last.get("noted"):
            return "skip", "PR #%d is already merged; noted, and Approve only closes the card" % pr
        return "close-merged", "PR #%d is already merged on GitHub" % pr
    if live_state == "CLOSED":
        # Closed without merging (14 Nov 2026): no verdict can merge it, so the card is closed by
        # the robot, once, never sent back with an Approve that runs nothing.
        # Keyed on THIS card (15 Nov 2026 review finding 12): a second open card for the same PR is
        # closed too, never left in his queue with an Approve that runs nothing.
        if last.get("result") == CLOSED_RESULT and card["id"] in (last.get("tasks") or []):
            return "skip", "PR #%d was closed without merging; the robot closed the card at %s" % (pr, last.get("at", "?"))
        return "close-unmerged", "PR #%d was closed on GitHub without merging" % pr
    if edit_asked(card):
        return "note-edit", "an edit was asked for"
    moved = bool(live_head and card["head"] and not live_head.startswith(card["head"]))
    if outcome not in merge_card.APPROVED:
        if moved and live_state == "OPEN" and not merge_card.card_body_problem(card):
            # The card in his queue shows code the PR no longer has (review R11): its Approve would merge
            # nothing. The new head is tested now, on the moved clock, and the card refreshed if it can be.
            # Only a card that is still the MERGE card fixer-merge.py raised (safety review of PR 949): a
            # card whose body no longer passes would be re-tested every poll and never refreshed.
            return moved_rest(card, last, live_head, now) or (
                "retest", "the PR moved while the card waits for Kevin; the robot tests the new code")
        return "skip", "waiting for Kevin"
    if not merged_live:
        rest = moved_rest(card, last, live_head, now) or (
            None if moved else (red_rest(card, last, now) or error_rest(card, last, now)))
        if rest:
            return rest
    elif last.get("errKind") == ERR_CLOSE:
        # Merged, but the card would not close (finding 10): the same clock and cap as every other
        # failure, never every half hour for ever.
        rest = error_rest(card, last, now)
        if rest:
            return rest
    legacy_error = last.get("result") == ERROR_RESULT and not last.get("errKind")
    if (last.get("result") == REFRESHED_RESULT or legacy_error) and last.get("approvedAt") == card["approvedAt"]:
        # The ONE send-back that is still right (14 Nov 2026): a moved or headless card re-tested
        # green and refreshed, whose Approve now merges the head it shows. If the write that puts it
        # in his queue failed, it is re-sent, never merged on his OLD approval of other code (review,
        # 7 Oct 2026). An "error" record with no errKind predates the robot's own retry and could be
        # that same green refresh, so it keeps its old send-back.
        if not last.get("back"):
            return "send-back", "tried at %s (%s); the card is not back in Kevin's queue yet" % (last.get("at", "?"), last.get("result"))
        return "skip", "tried at %s (%s); waiting for Kevin to approve it again" % (last.get("at", "?"), last.get("result"))
    # The card must still BE the card fixer-merge.py raised: a name kept over a DECIDE: or a
    # CLOSE PROPOSAL body would turn his "yes" to that into a merge (review, 7 Oct 2026).
    body = merge_card.card_body_problem(card)
    no_head = bool(body) and merge_card.card_body_problem(dict(card, head="x")) == ""
    if body and not no_head:
        return "skip", "not a MERGE card any more: " + body
    problem = approval_evidence_problem(card.get("fields") or {}, card.get("createdTime") or "")
    if problem:
        return "skip", "not a real approval: " + problem
    if no_head:
        # Only the tested head is missing (14 Nov 2026). Sent back, his Approve would still find no
        # head, for ever. Like a moved head: the robot dry-run tests the PR's current head itself,
        # and only a green run whose card refresh succeeded goes back to him (changed()). Its rest
        # and its cap are moved_rest's, read above.
        return "retest", "the card records no tested head; the robot tests the PR's current head itself"
    if last.get("result") == "red" and last.get("head") == card["head"] and card["head"]:
        return "merge", "approved; retry after red %d of %d" % (_reds(last), RED_MAX)
    return "merge", "approved"


def attach_live(cards):
    """Each open card's PR state and head from GitHub, on the card (prState, prHead), so plan()
    can see a PR merged outside its card or moved under a resting one. A failed read is said on
    the card (prReadError) and plan() decides as it did before."""
    for c in cards:
        if c["status"] == "Completed":
            continue
        try:
            c["prState"], c["prSha"], c["prHead"] = pr_state(c["pr"])
        except Exception as e:  # noqa: BLE001 — NOT CHECKED for this card, never "not merged"
            c["prReadError"] = str(e)[:200]
    return cards


def annotate(task, note):
    r = py("agent-dispatch.py", "annotate", task, "--note", note)
    if r.returncode != 0:
        raise RuntimeError("annotate %s failed: %s" % (task, (r.stderr or r.stdout or "").strip()[-200:]))


def back_to_kevin(card, task_line, approve_line, clear_feedback=False):
    """The card back in his approval queue, saying what happened, so a card that did not merge is
    never stranded at Status Today where nothing shows it (review, 7 Oct 2026). His earlier
    Approved At stays as the record; a new approval writes a new one, which is what a retry needs."""
    merge_card.patch_card(card["id"], {
        merge_card.F["status"]: "Approval",
        merge_card.F["approvalOutcome"]: None,
        merge_card.PLAIN_SUMMARY: "TASK: %s\nIF YOU APPROVE: %s" % (task_line, approve_line),
        # An edit note already passed to the fixer is cleared, or his next plain approval would read
        # it as a new edit request (it stays in Feedback History and on the card's Notes).
        **({merge_card.F["approvalFeedback"]: None} if clear_feedback else {}),
    })


def file_finding(title, detail, fix, where, holds_pr=None):
    """A HIGH finding for the fixer (the cap never refuses high). Returns findings.py's words.
    WHERE names the PR and its branch, never this script (review, 7 Oct 2026). HOLDS_PR marks a
    stop finding: it holds that PR's MERGE card, so the worklist ranks it by what that PR unblocks."""
    r = py("findings.py", "add", "--routine", "merge-approved", "--severity", "high", "--touches-code",
           "--title", title[:160], "--where", where[:300],
           "--detail", detail[:1500], "--fix", fix,
           *(["--holds-merge-pr", str(holds_pr)] if holds_pr else []))
    if r.returncode != 0:
        # Not filed is "", never findings.py's error words passed off as a finding id.
        print("WARNING: finding not filed: %s" % (r.stderr or r.stdout or "").strip()[-200:], file=sys.stderr)
        return ""
    return ((r.stdout or "").strip().splitlines() or [""])[0][:120]


def pr_state(pr):
    """(state, merge commit sha, head sha) from GitHub, or raises with gh's words (a PR that does
    not exist)."""
    r = sh(["gh", "pr", "view", str(pr), "--json", "state,mergeCommit,headRefOid"])
    if r.returncode != 0:
        raise RuntimeError("gh cannot read PR #%d: %s" % (pr, (r.stderr or "").strip()[:200]))
    v = json.loads(r.stdout or "{}")
    return v.get("state") or "", ((v.get("mergeCommit") or {}).get("oid") or ""), (v.get("headRefOid") or "")


def run_merge_pr(pr, head, dry_run=False, card=None):
    """merge-pr.py on PR at HEAD only (with dry_run, the gate alone: it never merges). It cleans
    up its worktree, server and port on TERM, never on KILL, so a run past MERGE_TIMEOUT gets TERM
    and a grace before KILL (review, 7 Oct 2026). With CARD, merge-pr.py re-reads that card just
    before its merge call and refuses unless it still holds this approval (15 Nov 2026 review R1)."""
    args = [sys.executable, os.path.join(HERE, "merge-pr.py"), "--pr", str(pr), "--expect-head", head] + \
        (["--dry-run"] if dry_run else []) + \
        (["--card", card["id"], "--card-approved-at", card["approvedAt"]] if card and not dry_run else [])
    p = subprocess.Popen(args, cwd=REPO, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                         start_new_session=True)
    try:
        out, err = p.communicate(timeout=MERGE_TIMEOUT)
        return subprocess.CompletedProcess(args, p.returncode, out, err)
    except subprocess.TimeoutExpired:
        os.killpg(p.pid, signal.SIGTERM)
        try:
            out, err = p.communicate(timeout=120)
        except subprocess.TimeoutExpired:
            os.killpg(p.pid, signal.SIGKILL)
            out, err = p.communicate()
        return subprocess.CompletedProcess(args, 124, out, (err or "") + "\nstopped after %d minutes" % (MERGE_TIMEOUT // 60))


def gate_failed(returncode, res):
    """True only when merge-pr.py RAN its tests (or its page walk) and they failed (15 Nov 2026 review
    finding 3). Read from merge-pr.py's own exit code and JSON fields, never its prose: exit 1 with a
    vitest result that is not ok, a browser result that is not ok after its retry, or a walk that
    found new failures. Exit 2 (the gate broke), 124 (stopped at MERGE_TIMEOUT, usually waiting for
    the gate ahead), and an exit 1 that ran no test or whose tests passed are not reds."""
    if returncode != 1 or not isinstance(res, dict):
        return False
    vitest, browser, walk = res.get("vitest"), res.get("browser"), res.get("walk")
    if isinstance(vitest, dict) and vitest.get("ok") is False:
        return True
    if isinstance(browser, dict) and browser.get("ok") is False and not browser.get("okAfterRetry"):
        # A retry that re-ran no test means no failing test was recorded (the web server did not
        # start, a setup failure): not a red (15 Nov 2026 review R7). Unless the first run named its
        # failing tests (browser.failed): a retry that could not read them is still a red (review N12).
        retry = browser.get("retry")
        if not (isinstance(retry, dict) and not retry.get("retried")) or browser.get("failed"):
            return True
    return bool(isinstance(walk, dict) and walk.get("newFailures"))


def card_moved_on(card):
    """'' when the card Airtable holds now is the one this run planned on, else what changed. Raises
    when it cannot be read."""
    return card_change(card, merge_card.get_card(card["id"]))


def card_change(card, fresh):
    """'' when FRESH (the card as read now) is the card this run planned on, else what changed: his
    verdict and Approved At are named before a status (review N9: a rejection moves both). Pure."""
    for key, what in (("pr", "PR number"), ("outcome", "verdict"), ("approvedAt", "Approved At"),
                      ("head", "tested head"), ("status", "status")):
        if (fresh.get(key) or "") != (card.get(key) or ""):
            return "the card's %s changed (%s, now %s)" % (what, str(card.get(key) or "blank")[:40],
                                                           str(fresh.get(key) or "blank")[:40])
    # A card that had no tested head still has none (compared above): only the rest of its body counts.
    body = merge_card.card_body_problem(fresh if fresh.get("head") else dict(fresh, head="x"))
    if body:
        return "the card is not a MERGE card any more (%s)" % body
    return ""


def verdict_changed_in_gate(card, res):
    """merge-pr.py re-read the card just before its merge call and found Kevin's verdict had moved
    while it tested (15 Nov 2026 review R1): nothing merged. Not a red and not a counted failure: no
    record is written, so the next run decides from the card as it is now. The Notes say so."""
    out = {"pr": card["pr"], "task": card["id"], "result": "skip", "verdictChanged": True,
           "why": "Kevin's verdict changed during the tests, so nothing was merged: %s" % str(res.get("why"))[:300]}
    try:
        annotate(card["id"], "MERGE NOT DONE: Kevin's verdict on this card changed while merge-pr.py was testing PR #%d, "
                             "so nothing was merged (%s). The PR is left open; the next run decides from the card as it "
                             "is now." % (card["pr"], str(res.get("why"))[:200]))
    except Exception as e:  # noqa: BLE001 — the result still says what happened
        out["annotateError"] = str(e)[:200]
        print("WARNING: %s" % e, file=sys.stderr)
    return out


def merged_before_change(card, attempts, sha, moved_on, landed, deploy):
    """The PR merged, and the card no longer holds the approval this run acted on (review R1, the
    remaining window). Said as it is: merged before his change was seen. Never "his approval stands",
    and never "nothing was merged" afterwards (the record says merged, with the commit). It does not
    claim WHEN he changed it or what merge-pr.py read (review N9): only that the merge stands. A change
    he asked for is filed on the next run (plan(): note-edit on a merged PR, review N4)."""
    pr = card["pr"]
    attempts[str(pr)] = {"result": "merged", "sha": sha, "approvedAt": card["approvedAt"], "at": now_iso(),
                         "verdictMovedFirst": True}
    save_attempts(attempts)
    out = {"pr": pr, "task": card["id"], "result": "merged-before-change", "sha": sha, "deploy": deploy,
           "findings": landed, "why": "%s while the merge went through" % moved_on}
    try:
        annotate(card["id"], "MERGED BEFORE YOUR CHANGE WAS SEEN: PR #%d merged as %s; meanwhile %s, so the card was "
                             "not closed and keeps your newer verdict. The merge stands (undoing it is a new PR that "
                             "reverts it). Findings: %s. Deploy: %s."
                 % (pr, sha[:12], moved_on, landed or "none pending", deploy))
    except Exception as e:  # noqa: BLE001 — the result still says what happened
        out["annotateError"] = str(e)[:200]
        print("WARNING: %s" % e, file=sys.stderr)
    out["workspace"] = teardown_worktree(pr)
    return out


def mirror_deployed(sha):
    """Whether the Cloudflare stand-in has deployed SHA, or a later main that contains it."""
    try:
        with open(MIRROR_STATE) as fh:
            live = fh.read().strip()
    except OSError:
        return False
    if not live or not sha:
        return False
    if live.startswith(sha):
        return True
    return sh(["git", "merge-base", "--is-ancestor", sha, live]).returncode == 0


def deploy_state(sha, wait=DEPLOY_WAIT, poll=DEPLOY_POLL, clock=time.time, sleep=time.sleep):
    """Whether GitHub Pages deployed SHA: 'live', 'failed (<why>)' or 'not confirmed in N minutes'.
    A run cancelled because a newer push superseded it counts once a newer run succeeds.
    The Cloudflare stand-in's record counts too (28 Nov 2026): 'live (Cloudflare stand-in)'."""
    end = clock() + wait
    while True:
        r = sh(["gh", "run", "list", "--workflow", PAGES_WORKFLOW, "--branch", "main", "--limit", "10",
                "--json", "headSha,status,conclusion,createdAt"])
        runs = []
        if r.returncode == 0:
            try:
                runs = json.loads(r.stdout or "[]")
            except ValueError:
                runs = []
        mine = [x for x in runs if str(x.get("headSha", "")).startswith(sha)]
        if mine and mine[0].get("status") == "completed":
            c = mine[0].get("conclusion")
            if c == "success":
                return "live"
            if c != "cancelled":
                return "failed (%s)" % c
            newer = [x for x in runs if x.get("createdAt", "") > mine[0].get("createdAt", "")
                     and x.get("status") == "completed" and x.get("conclusion") == "success"]
            if newer:
                return "live (through a newer deploy)"
        if mirror_deployed(sha):
            return "live (Cloudflare stand-in)"
        if clock() >= end:
            return "not confirmed in %d minutes" % (wait // 60)
        sleep(poll)


def last_lines(text, n=20):
    lines = [ln for ln in str(text or "").splitlines() if ln.strip()]
    return "\n".join(lines[-n:])


def merge_one(card, attempts):
    """Merge one approved card. Returns a result dict; never raises."""
    pr, task = card["pr"], card["id"]
    lock = Lock("pr-%d.lock" % pr)
    if not lock.held:
        return {"pr": pr, "task": task, "result": "busy", "why": "another run is merging this PR"}
    try:
        return _merge_locked(card, attempts)
    except Exception as e:  # noqa: BLE001 — a broken step is a failed card, written on it
        return fail(card, attempts, ERROR_RESULT, "the merge run broke on PR #%d: %s: %s" % (pr, type(e).__name__, str(e)[:200]),
                    kind=ERR_RUN)
    finally:
        lock.release()


def _merge_locked(card, attempts):
    """The merge itself, under the PR's lock. A PR merged by hand is completed, never re-run."""
    pr, task = card["pr"], card["id"]
    try:
        state, sha, head = pr_state(pr)
    except Exception as e:  # noqa: BLE001 — a PR that does not exist lands here
        return fail(card, attempts, ERROR_RESULT, "PR #%d could not be read, so nothing was merged: %s" % (pr, e),
                    kind=ERR_READ)
    if state == "MERGED" and sha:
        gate_note = "already merged on GitHub (merged outside this run)"
    elif state == "CLOSED":
        try:
            return _close_unmerged_locked(card, attempts)
        except Exception as e:  # noqa: BLE001 — never fail() here: that sends a closed PR's card back to Kevin
            return {"pr": pr, "task": task, "result": "error",
                    "why": "PR #%d is closed unmerged; closing its card failed: %s: %s" % (pr, type(e).__name__, str(e)[:200])}
    elif state != "OPEN":
        return fail(card, attempts, ERROR_RESULT, "PR #%d is %s, not open, so nothing was merged."
                    % (pr, "MERGED with no merge commit" if state == "MERGED" else (state or "unknown")), kind=ERR_STATE)
    elif not head or not card["head"] or not head.startswith(card["head"]):
        # Moved, or a card with no tested head (14 Nov 2026): the PR's current head is dry-run tested.
        return changed(card, attempts, head)
    elif card.get("outcome") not in merge_card.APPROVED:
        # A waiting card reaches here only to test a moved head (review R11). The PR is back at the head
        # the card shows, so there is nothing to test, and nothing merges without his approval.
        return {"pr": pr, "task": task, "result": "skip", "why": "waiting for Kevin; the PR is at the head the card shows"}
    else:
        # The cards were read once, at the start of the run, and an earlier card's gate can take an
        # hour (15 Nov 2026 review finding 2). Read this one again now: a verdict, an Approved At or a
        # head that moved since is not the approval this run planned on.
        try:
            moved_on = card_moved_on(card)
        except Exception as e:  # noqa: BLE001 — not re-read is not "unchanged": nothing merges
            return fail(card, attempts, ERROR_RESULT, "the card for PR #%d could not be read again just before the "
                        "merge, so nothing was merged: %s" % (pr, str(e)[:200]), kind=ERR_REREAD)
        if moved_on:
            return {"pr": pr, "task": task, "result": "skip",
                    "why": "%s since this run read it, so nothing was merged; the next run decides afresh" % moved_on}
        # Nothing merges a fixer PR without the second reviewer's pass for this exact head, on every
        # path (second review V3): a card raised before the reviewer existed waits too. A plain rest,
        # never counted: nothing failed, the review has not happened.
        problem = second_review_problem(pr, card["head"])
        if problem:
            return {"pr": pr, "task": task, "result": "skip",
                    "why": "waiting for the second review of this code (%s), so nothing was merged" % problem}
        r = run_merge_pr(pr, card["head"], card=card)
        try:
            res = json.loads(r.stdout or "{}")
        except ValueError:
            res = {}
        if not isinstance(res, dict):
            res = {}
        if r.returncode != 0 or not res.get("merged"):
            # A merge that landed just before a timeout is still a merge: ask GitHub, never assume.
            try:
                state, sha, _ = pr_state(pr)
                unread = ""
            except Exception as e:  # noqa: BLE001 — said below; a red or a card check never reached the merge call
                state, sha, unread = "", "", str(e)[:200]
            if state != "MERGED" or not sha:
                tail = last_lines((r.stderr or "") + "\n" + "why: " + str(res.get("why") or (r.stdout or "")[-300:]))
                if res.get("cardCheck") == "changed":
                    return verdict_changed_in_gate(card, res)
                if res.get("cardCheck") == "unreadable":
                    # Counted like the re-read before the gate (R9: the first is retried next run).
                    return fail(card, attempts, ERROR_RESULT, "merge-pr.py could not read the card for PR #%d just before "
                                "its merge call, so nothing was merged: %s" % (pr, str(res.get("why"))[:200]), kind=ERR_REREAD)
                if gate_failed(r.returncode, res):
                    return fail(card, attempts, "red", "merge-pr.py did not merge PR #%d (exit %d). Its last lines:\n%s"
                                % (pr, r.returncode, tail))
                if unread:
                    # Not known either way (review N10): never "nothing was merged" or "left open".
                    return fail(card, attempts, ERROR_RESULT, "merge-pr.py did not say it merged PR #%d (exit %d), and "
                                "GitHub could not be read to check that no merge landed: %s. The next run reads GitHub "
                                "again. Its last lines:\n%s" % (pr, r.returncode, unread, tail), kind=ERR_UNCONFIRMED)
                return fail(card, attempts, ERROR_RESULT, "merge-pr.py did not merge PR #%d (exit %d) and no test failed: "
                            "it stopped before a test ran, or something other than a test stopped it. Its last "
                            "lines:\n%s" % (pr, r.returncode, tail), kind=ERR_GATE)
            gate_note = "merged, though merge-pr.py exited %d" % r.returncode
        else:
            try:
                state, sha, _ = pr_state(pr)
            except Exception as e:  # noqa: BLE001 — merged by merge-pr.py's word, unconfirmed: said, never "not done"
                return fail(card, attempts, ERROR_RESULT, "merge-pr.py said PR #%d merged, but GitHub could not be read "
                            "to confirm it or to find the merge commit, so the card was not closed: %s. The next run "
                            "reads GitHub again and closes the card if the PR is merged." % (pr, str(e)[:200]),
                            kind=ERR_UNCONFIRMED)
            if state != "MERGED" or not sha:
                return fail(card, attempts, ERROR_RESULT, "merge-pr.py said merged but GitHub says PR #%d is %s"
                            % (pr, state or "unknown"), kind=ERR_DISAGREE)
            gate_note = "merge-pr.py: " + str(res.get("why") or "merged")[:200]
    land = py("findings.py", "land", "--pr", str(pr))
    landed = (land.stdout or land.stderr or "").strip()[-200:]
    deploy = deploy_state(sha)
    if deploy.startswith("failed"):
        # Merged and landed, so the card closes; the broken deploy is its own fix (review).
        file_finding("Pages deploy %s after MERGE card PR #%d" % (deploy, pr),
                     "PR #%d merged as %s through its MERGE card, and the GitHub Pages deploy %s."
                     % (pr, sha[:12], deploy),
                     "Find why the Pages deploy failed and redeploy; the merge itself is done.",
                     "GitHub Pages deploy of %s (PR #%d)" % (sha[:12], pr))
    evidence = ("PR #%d merged as %s (%s). Findings: %s. Deploy: %s."
                % (pr, sha[:12], gate_note, landed or "none pending", deploy))
    c = py("agent-dispatch.py", "complete", task, "--evidence", evidence)
    closed_warning = ""
    if c.returncode != 0:
        refused = (c.stderr or c.stdout or "").strip()[-300:]
        try:
            fresh = merge_card.get_card(task)
        except Exception as e:  # noqa: BLE001 — unread: the plain "would not close" path below says so
            fresh = None
            print("WARNING: card %s not re-read after the merge: %s" % (task, e), file=sys.stderr)
        if fresh and fresh.get("status") == "Completed" and (fresh.get("outcome"), fresh.get("approvedAt") or "") == (
                card["outcome"], card["approvedAt"] or ""):
            # complete's own write closed the card and it failed after that (its reply or its ledger): the
            # card is closed with his verdict as it was, which is not a change of his (review N9).
            closed_warning = "agent-dispatch.py complete closed the card and then exited %d: %s" % (c.returncode, refused)
        else:
            moved_on = card_change(card, fresh) if fresh else ""
            if moved_on:
                return merged_before_change(card, attempts, sha, moved_on, landed, deploy)
            return fail(card, attempts, "merged-open", "PR #%d merged as %s, but the card would not close: %s"
                        % (pr, sha[:12], refused), merged=True)
    attempts[str(pr)] = {"result": "merged", "sha": sha, "approvedAt": card["approvedAt"], "at": now_iso()}
    save_attempts(attempts)
    # The card is closed and the findings have landed, so the workspace is debris.
    # Last, and after the card: a teardown that broke must never cost the merge.
    workspace = teardown_worktree(pr)
    return {"pr": pr, "task": task, "result": "merged", "sha": sha, "deploy": deploy,
            "findings": landed, "workspace": workspace, **({"completeWarning": closed_warning} if closed_warning else {})}


# ─── tear the merged workspace down ───────────────────────────────────────
#
# Finding 20261109-queue-fixer-1250. queue-fixer STEP 5b removes its workspace
# after a SELF-merge, and a protected PR never self-merges: it waits for Kevin's
# MERGE card and lands here instead, so nothing ever took its worktree down. By
# 9 Nov 2026 five clean protected workspaces had piled up in .claude/worktrees,
# each a checkout something could be run from by mistake (finding
# 20260909-queue-fixer-504 is exactly that: content-engine ran from a worktree
# five commits behind main).
#
# worktree.sh done already REFUSES while anything would be lost — uncommitted
# files, commits that exist nowhere else, a branch not merged into origin/main —
# so its refusal is reported, never forced past. Nothing here ever passes
# --force.
# content-engine-runtime is pinned to main for the nightly jobs, and main-checkout
# is the branch the main checkout itself sits on. Neither is ever removed, whatever
# a branch name implies. away-1 and away-2 are kept for Kevin's remote sessions.
PINNED_WORKTREES = ("content-engine-runtime", "main-checkout", "main", "away-1", "away-2")


def removable_branch(branch):
    """BRANCH when its workspace may go, or "" for an unreadable or pinned one.

    The folder is looked up by the branch it holds (worktree-sweep.py branch), so nothing here
    guesses a folder name, and a branch with no slash (pr763-fix) is as good as any other."""
    branch = (branch or "").strip()
    last = branch.rsplit("/", 1)[-1]
    return branch if last and last not in PINNED_WORKTREES else ""


def teardown_worktree(pr):
    """Remove the merged PR's workspace. Returns a line for the result, never raises."""
    try:
        r = sh(["gh", "pr", "view", str(pr), "--json", "headRefName", "-q", ".headRefName"])
        read = (r.stdout or "").strip() if r.returncode == 0 else ""
        branch = removable_branch(read)
        if not branch:
            return "no workspace to remove (branch %r)" % (read or "unreadable")
        d = sh([sys.executable, os.path.join(REPO, "scripts", "worktree-sweep.py"), "branch", branch],
               timeout=360)
        try:
            told = json.loads((d.stdout or "").strip().splitlines()[-1])
        except (IndexError, ValueError):
            return "workspace not removed: worktree-sweep.py gave no answer: %s" % (
                (d.stderr or d.stdout or "").strip()[-200:] or "nothing said")
        if told.get("skipped") == "no workspace":
            return "no workspace for %s" % branch
        if told.get("skipped"):
            return "workspace kept: %s" % told["skipped"]
        if told.get("removed") is not True:
            # A refusal is information: something would be lost, so it stays.
            return "workspace %s kept: %s" % (
                told.get("folder"), str(told.get("say") or "")[-200:] or "worktree.sh refused")
        return "workspace %s removed" % told.get("folder")
    except Exception as e:  # noqa: BLE001 — teardown never fails a merge that landed
        return "workspace not removed: %s: %s" % (type(e).__name__, str(e)[:120])


def send_back(card, task_line, approve_line):
    """back_to_kevin, never raising. True when the card is back in his queue."""
    try:
        back_to_kevin(card, task_line, approve_line)
        return True
    except Exception as e:  # noqa: BLE001 — reported, and plan() sends it back next run
        print("WARNING: card %s not sent back to Kevin: %s" % (card["id"], e), file=sys.stderr)
        return False


def stop_finding(card, tries, why, kind="red"):
    """The ONE high finding filed when the robot stops retrying a head. It quotes the last failure
    and does not guess where it is: on PR #890 both reds were tests the PR never touched (13 Nov
    2026). KIND: "red" (merge-pr.py failed on the approved head), "moved" (the head is one the PR
    moved to after Kevin approved an older one, re-tested by dry run), "nohead" (the card recorded no
    tested head, so the PR's current head was dry-run tested) or an ERR_* kind (a failure that is
    not a red gate). Returns findings.py's id line, or "" when it was not filed (14 Nov 2026)."""
    pr, head = card["pr"], (card["head"] or "?")[:12]
    if kind in ("red", "moved", "nohead"):
        title = {"red": "PR #%d failed its gate %d times on its MERGE card; the robot stopped retrying",
                 "moved": "PR #%d's new code failed %d re-tests after its MERGE card; the robot stopped",
                 "nohead": "PR #%d's MERGE card had no tested head and its code failed %d re-tests; the robot stopped"}[kind]
        what = {"red": "Kevin approved the MERGE card for PR #%d (head %s). merge-pr.py failed %d times on that head, at "
                       "least %d hours apart",
                "moved": "PR #%d moved after Kevin approved its MERGE card, and its new code (head %s) was re-tested %d "
                         "times, at least %d hours apart, without a green card he could approve",
                "nohead": "The MERGE card for PR #%d recorded no tested head, so the robot dry-run tested the PR's current "
                          "code (head %s) %d times, at least %d hours apart, without a green card he could approve"}[kind]
        return file_finding(
            title % (pr, tries),
            (what + ", so the robot stopped retrying it. Whether the failure is in this PR's own code or in "
             "tests it does not touch is not known here: read the gate lines. Last:\n%s")
            % (pr, head, tries, RED_RETRY_HOURS, why[:1000]),
            "Fix it in a working session. If the failing lines are PR #%d's own code, push the fix to its branch "
            "(fixer-merge.py merge --pr %d refreshes the card for the new head). If they are tests the PR does not "
            "touch, fix main in its own PR, then update PR #%d's branch from main so its head changes and the card "
            "comes back to Kevin for the new code." % ((pr,) * 3),
            "PR #%d (its branch), from its MERGE card" % pr, holds_pr=pr)
    # KIND may name several kinds, comma-separated: one cap counts them all (review R3).
    kinds = [k.strip() for k in kind.split(",") if k.strip()]
    what = " ".join([ERR_WORDS[k] for k in kinds if k in ERR_WORDS] + (
        ["Otherwise this is the merge machinery or GitHub, not the PR's tests."] if any(k not in ERR_WORDS for k in kinds) else []))
    return file_finding(
        ("PR #%d merged but its MERGE card would not close %d times; the robot stopped" % (pr, tries)) if kind == ERR_CLOSE
        else "PR #%d's MERGE card: the merge run failed %d times (%s); the robot stopped" % (pr, tries, kind),
        ("Kevin approved the MERGE card for PR #%d (head %s). The merge run failed %d times, at least %d hours apart "
         "(kinds of failure: %s), none of them a red gate, so the robot stopped retrying it. %s Last "
         "error:\n%s")
        % (pr, head, tries, RED_RETRY_HOURS, kind, what, why[:1000]),
        "Fix the cause in a working session (scripts/merge-approved.py, merge-pr.py, agent-dispatch.py complete or the "
        "gh read, whichever the last error names). The card rests until PR #%d's head changes or Kevin approves the "
        "card again, and then the robot tries once more." % pr,
        "PR #%d's MERGE card (scripts/merge-approved.py)" % pr, holds_pr=pr)


def errors_text(seen):
    """The last error of each kind seen on one count, for its stop finding (review R3)."""
    return "\n".join("%s: %s" % (k, v) for k, v in seen.items())


def fail(card, attempts, result, why, merged=False, kind=""):
    """Write WHY on the card, record the attempt, and report it. NOTHING here sends a card back to
    Kevin's queue (14 Nov 2026): his Approve would only re-run what just failed.
    A RED gate leaves his approval standing (13 Nov 2026): the card stays where it is, and the robot
    retries by itself (plan() reads the clock) until RED_MAX reds on this head, when it files ONE
    finding and the card rests until the head changes. Every other failure (ERROR_RESULT, with KIND
    one of the ERR_* names) is retried the same way: RED_RETRY_HOURS apart, at most RED_MAX tries,
    counted per card head, per kind and per approval, so a different failure or a new approval starts
    again; the reason is written on the Notes once, on the first try of its kind, and again at the
    stop, with ONE finding quoting the last error (error_rest() reads it). One that merged but would
    not close is the error kind ERR_CLOSE (15 Nov 2026 review finding 10): the same clock, cap and
    one stop finding, never a close tried and a Notes line written every half hour for ever."""
    out = {"pr": card["pr"], "task": card["id"], "result": result, "why": why[:400]}
    prev, _ = _entry(attempts, card["pr"])
    # A card with NO tested head compares as "" too (15 Nov 2026 review R6), as moved_wait() does.
    same_head = (prev.get("head") or "") == (card["head"] or "")
    reds = (_reds(prev) if same_head else 0) + (result == "red" and not merged)
    at = clock()
    # A merged card that would not close is recorded as an error of its own kind (15 Nov 2026 review
    # finding 10), so it rests and stops like every other failure.
    entry = {"result": ERROR_RESULT if merged else result, "approvedAt": card["approvedAt"], "at": now_iso(at),
             "back": False, "head": card["head"], "reds": reds}
    if prev.get("movedTries") and same_head and prev.get("result") in (MOVED_RESULT, ERROR_RESULT):
        # An error in the middle of a moved-head count (one failed GitHub read) keeps the count, so the
        # 4-try stop cannot be put off by blips (15 Nov 2026 review finding 7).
        entry.update({k: prev[k] for k in ("newHead", "movedTries", "lastMovedAt", "noHead") if k in prev})
    note = True
    if result == "red" and not merged:
        entry["lastRedAt"] = entry["at"]
        if reds >= RED_MAX:
            # Reused only when the earlier record was itself a red stop on this head (finding 11): an
            # error stop's finding says "not the PR's tests", which is not this.
            filed = (prev.get("finding") if same_head and prev.get("finding") and prev.get("result") == "red"
                     else stop_finding(card, reds, why))
            entry["finding"] = filed
            out["stopped"] = True
            why += (" The gate has now failed %d times on this code (head %s), so the robot has stopped retrying it "
                    "(%s). The card rests out of Kevin's queue until the PR's head changes."
                    % (reds, (card["head"] or "?")[:12], filed or "finding not filed; the next run files it"))
        else:
            out["retryAt"] = now_iso(at + RED_RETRY_HOURS * 3600)
            why += (" Kevin's approval stands: the robot tries again by itself after %s (red %d of %d on this code)."
                    % (out["retryAt"], reds, RED_MAX))
    else:
        kind = ERR_CLOSE if merged else (kind or ERR_RUN)
        # ONE count per card head and approval across every kind BEFORE a merge (15 Nov 2026 review
        # R3): two failures taking turns used to restart each other's count and never reach the stop.
        # A merged card that will not close is a different job (review N2): it keeps a count of its
        # own, as before R3, and never shares a count or a stop finding with anything before the merge.
        same = (prev.get("result") == ERROR_RESULT and same_head and prev.get("approvedAt") == card["approvedAt"]
                and (prev.get("errKind") == ERR_CLOSE) == (kind == ERR_CLOSE))
        tries = (_count(prev, "errTries") if same else 0) + 1
        seen = dict(prev["lastErrors"]) if same and isinstance(prev.get("lastErrors"), dict) else {}
        new_kind = kind not in seen
        seen[kind] = why[:300]
        entry.update(errKind=kind, errTries=tries, lastErrAt=entry["at"], lastError=why[:500], lastErrors=seen)
        out["kind"] = kind
        if tries >= RED_MAX:
            filed = prev.get("finding") if same and prev.get("finding") else stop_finding(
                card, tries, errors_text(seen), kind=", ".join(seen))
            entry["finding"] = filed
            out["stopped"] = True
            why += (" It has now failed %d times (%s), so the robot has stopped retrying (%s). The card rests out "
                    "of Kevin's queue until the PR's head changes or he approves it again."
                    % (tries, ", ".join(seen), filed or "finding not filed; the next run files it"))
        else:
            # One failed card read is a blip: the next run reads again (review R9).
            soon = tries == 1 and kind == ERR_REREAD
            out["retryAt"] = now_iso(at if soon else at + RED_RETRY_HOURS * 3600)
            why += (" Kevin's approval stands, so the card is not sent back for an Approve that would re-run the same "
                    "thing: the robot tries again by itself %s (try %d of %d since his approval, whatever failed)."
                    % ("on its next run" if soon else "after " + out["retryAt"], tries, RED_MAX))
            note = new_kind       # each kind's reason is written once; the retries are in the run's output
    out["why"] = why[:700]
    attempts[str(card["pr"])] = entry
    save_attempts(attempts)
    if note:
        try:
            annotate(card["id"], ("MERGED, CARD NOT CLOSED: %s" if merged
                                  else "MERGE NOT CONFIRMED: %s" if out.get("kind") == ERR_UNCONFIRMED
                                  else "MERGE NOT DONE: %s The PR is left open.") % why)
        except Exception as e:  # noqa: BLE001 — the result still says what happened
            out["annotateError"] = str(e)[:200]
            print("WARNING: %s" % e, file=sys.stderr)
    return out


def file_stop(card, attempts):
    """The stop finding a 4th red (or a 4th re-test of a moved or headless card, or a 4th failure of
    one kind) could not file, filed now, once."""
    last = dict(attempts.get(str(card["pr"])) or {})
    gate = "(the gate lines are on the card's Notes, MERGE NOT DONE)"
    if last.get("result") == MOVED_RESULT:
        fid = stop_finding(dict(card, head=last.get("newHead") or "?"), _count(last, "movedTries"), gate,
                           kind="nohead" if last.get("noHead") else "moved")
    elif last.get("result") == ERROR_RESULT and last.get("errKind"):
        seen = last.get("lastErrors") if isinstance(last.get("lastErrors"), dict) and last.get("lastErrors") else None
        fid = stop_finding(card, _count(last, "errTries"), errors_text(seen) if seen else (last.get("lastError") or gate),
                           kind=", ".join(seen) if seen else last["errKind"])
    else:
        fid = stop_finding(card, _reds(last), gate)
    if not fid:
        return {"pr": card["pr"], "task": card["id"], "result": "error", "why": "the stop finding was not filed"}
    attempts[str(card["pr"])] = dict(last, finding=fid)
    save_attempts(attempts)
    try:
        head = last.get("newHead") if last.get("result") == MOVED_RESULT else card["head"]
        annotate(card["id"], "MERGE NOT DONE: the robot stopped retrying PR #%d on head %s and filed %s. The PR is "
                             "left open." % (card["pr"], (head or "?")[:12], fid))
    except Exception as e:  # noqa: BLE001
        print("WARNING: %s" % e, file=sys.stderr)
    return {"pr": card["pr"], "task": card["id"], "result": "finding-filed", "finding": fid}


def held_fail(card, attempts, kind, about, why, noted=False):
    """Count one more try of a held card (HELD_BAD or HELD_REOPEN, review R4 and R5) and say what is
    next: the next run after the first try, then RED_RETRY_HOURS apart, and at RED_MAX ONE stop finding
    saying what is wrong and how to clear it. Written under HELD_KEY only, so a bad PR record is kept
    exactly as it is: nothing here can make a merge more likely. The card's Notes get the reason on
    the first try (unless NOTED, already said) and the stop."""
    pr = card["pr"]
    prev = _held(attempts, pr, kind, about)
    tries = _count(prev, "tries") + 1
    at = clock()
    entry = {"kind": kind, "about": about, "tries": tries, "lastAt": now_iso(at), "lastError": why[:500]}
    out = {"pr": pr, "task": card["id"], "result": ERROR_RESULT, "kind": kind, "held": True, "tries": tries}
    note = tries == 1 and not noted
    if tries >= RED_MAX:
        filed = prev.get("finding") or held_finding(card, kind, tries, why)
        entry["finding"] = filed
        out["stopped"] = True
        # ONE stop line per episode (review N3): a finding that will not file is retried silently.
        note = not prev.get("stopNoted")
        if prev.get("stopNoted"):
            entry["stopNoted"] = True
        why += (" Seen %d times, so the robot has stopped looking (%s)."
                % (tries, filed or "finding not filed; the robot files it on a later run"))
    else:
        out["retryAt"] = now_iso(at if tries == 1 else at + RED_RETRY_HOURS * 3600)
        why += " The robot looks again by itself %s (try %d of %d)." % (
            "on its next run" if tries == 1 else "after " + out["retryAt"], tries, RED_MAX)
    out["why"] = why[:700]
    held = attempts.get(HELD_KEY) if isinstance(attempts.get(HELD_KEY), dict) else {}
    attempts[HELD_KEY] = dict(held, **{str(pr): entry})
    save_attempts(attempts)
    if note:
        try:
            annotate(card["id"], "MERGE CARD HELD: %s" % why)
            if out.get("stopped"):
                entry["stopNoted"] = True     # recorded only once the line is on the card
                save_attempts(attempts)
        except Exception as e:  # noqa: BLE001 — the result still says what happened
            out["annotateError"] = str(e)[:200]
            print("WARNING: %s" % e, file=sys.stderr)
    return out


def held_finding(card, kind, tries, why):
    """The ONE stop finding for a held card: what is wrong and how to clear it."""
    pr = card["pr"]
    if kind == HELD_BAD:
        return file_finding(
            "PR #%d's MERGE card is held: its merge-approved record cannot be read (seen %d times)" % (pr, tries),
            "Kevin's MERGE card for PR #%d cannot run: %s" % (pr, why[:1000]),
            "Open %s and fix or delete the key \"%d\". Deleting it makes the robot treat the card as never tried: if "
            "Kevin's approval is still on it, its gate runs once more and it merges when green. Nothing runs for PR #%d "
            "until then." % (os.path.join(STATE_DIR, ATTEMPTS), pr, pr),
            "PR #%d's MERGE card (scripts/merge-approved.py, %s)" % (pr, ATTEMPTS), holds_pr=pr)
    return file_finding(
        "PR #%d was closed unmerged and its pending findings could not be put back (%d tries)" % (pr, tries),
        "PR #%d was closed on GitHub without merging, so its pending findings must go back to the fixer's queue. "
        "That failed %d times: %s" % (pr, tries, why[:1000]),
        "Make `python3 scripts/findings.py list --status pending --json` work again, then put PR #%d's pending "
        "findings back with `findings.py reopen <id> --force`. The robot has stopped trying by itself." % pr,
        "PR #%d's closed MERGE card (scripts/merge-approved.py reopen)" % pr)


def close_merged(card, attempts):
    """An open card whose PR GitHub reports MERGED, with no verdict (13 Nov 2026): land its findings
    and try the same close _merge_locked runs. `agent-dispatch.py complete` refuses any task whose
    outcome is not an approval, and no verdict is ever written here, so when it refuses the card is
    noted ONCE and its approve line says what Approve does now: close the card, nothing else."""
    pr, task = card["pr"], card["id"]
    lock = Lock("pr-%d.lock" % pr)
    if not lock.held:
        return {"pr": pr, "task": task, "result": "busy", "why": "another run is working on this PR"}
    try:
        state, sha, _ = pr_state(pr)
        if state != "MERGED" or not sha:
            return {"pr": pr, "task": task, "result": "skip", "why": "GitHub no longer says merged (%s)" % state}
        land = py("findings.py", "land", "--pr", str(pr))
        landed = (land.stdout or land.stderr or "").strip()[-200:] or "none pending"
        evidence = ("PR #%d merged as %s (already merged on GitHub before the card was approved). Findings: %s."
                    % (pr, sha[:12], landed))
        c = py("agent-dispatch.py", "complete", task, "--evidence", evidence)
        if c.returncode == 0:
            attempts[str(pr)] = {"result": "merged", "sha": sha, "approvedAt": card["approvedAt"], "at": now_iso()}
            save_attempts(attempts)
            return {"pr": pr, "task": task, "result": "merged", "sha": sha, "findings": landed}
        refused = (c.stderr or c.stdout or "").strip()[-200:]
        merge_card.patch_card(task, {merge_card.PLAIN_SUMMARY: (
            "TASK: PR #%d is already merged (as %s); this card only needs closing.\n"
            "IF YOU APPROVE: the robot closes this card with the merge commit. Nothing is merged or run. "
            "Reject leaves it as it is." % (pr, sha[:12]))})
        before = attempts.get(str(pr)) if isinstance(attempts.get(str(pr)), dict) else {}
        # This robot merged it through this card, before his newer verdict was seen (review N4): never
        # "merged outside this card".
        ours = before.get("result") == "merged" and before.get("sha") == sha
        attempts[str(pr)] = dict(before, result="merged-elsewhere", sha=sha, noted=True, at=now_iso())
        save_attempts(attempts)
        annotate(task, "%s: PR #%d is merged on GitHub as %s. Findings: %s. The card could not close without Kevin's "
                       "verdict (%s), so Approve now only closes it." % (
                           "MERGED, CARD STILL OPEN" if ours else "MERGED OUTSIDE THIS CARD", pr, sha[:12], landed, refused))
        return {"pr": pr, "task": task, "result": "merged-noted", "sha": sha, "findings": landed, "completeRefused": refused}
    except Exception as e:  # noqa: BLE001 — said in the run's output; the next run tries again
        return {"pr": pr, "task": task, "result": "error", "why": "%s: %s" % (type(e).__name__, str(e)[:200])}
    finally:
        lock.release()


def changed(card, attempts, head):
    """The PR moved after its card was raised: his approval was of the old head, so nothing merges.
    The new code is re-tested with `merge-pr.py --dry-run --expect-head <new head>`, which never
    merges (review, 7 Oct 2026: never fixer-merge.py, which merges an unprotected PR itself).
    Only a GREEN dry run whose card refresh succeeded goes back to Kevin: the card then shows the
    new head and his Approve merges it, a real question. Anything else rests (14 Nov 2026): sent
    back, his Approve would merge nothing and the next run would send it back again, for ever.
    A card with NO tested head comes here too (14 Nov 2026): the PR's current head is tested the
    same way, so Kevin is only ever asked about a head that was tested."""
    pr = card["pr"]
    if card["head"]:
        why = ("PR #%d changed after this card was raised (it tested %s, the PR is now at %s), so nothing was "
               "merged." % (pr, card["head"][:12], (head or "?")[:12]))
    else:
        why = ("This card records no tested head (the PR is at %s), so nothing was merged."
               % (head or "an unreadable head")[:12])
    if not head:
        return moved_wait(card, attempts, head, why + " The new head could not be read.")
    problem = second_review_problem(pr, head)
    if problem:
        # Never a card for code the second reviewer has not passed (review B1, 15 Nov 2026): the
        # fixer's own `fixer-merge.py merge` reviews the new head and refreshes the card if it passes.
        return moved_wait(card, attempts, head, why + " The new code was not put on the card because %s. The queue "
                          "fixer's next `fixer-merge.py merge --pr %d` reviews it and refreshes this card if it passes."
                          % (problem, pr))
    r = run_merge_pr(pr, head, dry_run=True)
    try:
        res = json.loads(r.stdout or "{}")
    except ValueError:
        res = {}
    if r.returncode == 0 and isinstance(res, dict) and str(res.get("head") or "").startswith(head):
        try:
            refresh_card(card, head, res)
        except CardMoved as e:
            # His verdict moved since this run read the card (review R2, N13): nothing is written over it.
            return {"pr": pr, "task": card["id"], "result": "skip",
                    "why": "%s since this run read it, so the card was not refreshed and nothing was merged; the next "
                           "run decides afresh" % e}
        except Exception as e:  # noqa: BLE001 — said on the card; the old head stays, so it cannot merge
            return moved_wait(card, attempts, head,
                              why + " Re-tested green, but the card could not be refreshed: %s" % str(e)[:160])
        return refreshed_back(card, attempts, head, why + " Re-tested green on the new code; the card now shows it.")
    if not isinstance(res, dict):
        res = {}
    return moved_wait(card, attempts, head, why + " The new code was re-tested and is not green: %s" % last_lines(
        (r.stderr or "") + "\nwhy: " + str(res.get("why") or ""), 5).replace("\n", " | ")[:300])


def second_reviewer():
    """scripts/fixer-review.py: the one record of which fixer PR heads the second reviewer passed."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("fixer_review", os.path.join(HERE, "fixer-review.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def second_review_problem(pr, head):
    """None when the second reviewer passed exactly this head of the PR, else the plain reason why not.
    A record that cannot be read is a reason, never a pass."""
    try:
        reviewer = second_reviewer()
        reviewer.load_state()             # an unreadable record is named as such, not as "not passed"
        if reviewer.passed(pr, head):
            return None
    except Exception as e:  # noqa: BLE001 — said on the card's note, and the card rests
        return "the second reviewer's record could not be read (%s)" % str(e)[:160]
    return "the second reviewer has not passed head %s" % head[:12]


def refreshed_back(card, attempts, head, why):
    """The one failure that still goes back to Kevin (14 Nov 2026): a moved or headless card whose
    current head re-tested green and whose card now shows that head. His Approve merges it, a real
    question. refresh_card already put it back in his queue in the SAME write that changed its head
    (15 Nov 2026 review finding 1), so `back` is true by construction; this only records it."""
    pr = card["pr"]
    at = now_iso()
    out = {"pr": pr, "task": card["id"], "result": REFRESHED_RESULT, "head": head, "backToKevin": True}
    entry = {"result": REFRESHED_RESULT, "approvedAt": card["approvedAt"], "at": at, "head": head, "back": True}
    out["why"] = why[:700]
    attempts[str(pr)] = entry
    save_attempts(attempts)
    try:
        annotate(card["id"], "MERGE NOT DONE: %s The PR is left open; the card is back with Kevin for the new head." % why)
    except Exception as e:  # noqa: BLE001 — the result still says what happened
        out["annotateError"] = str(e)[:200]
        print("WARNING: %s" % e, file=sys.stderr)
    return out


def moved_wait(card, attempts, head, why):
    """A moved head (or a card with no tested head) that is not a green, refreshed card: never sent
    back. Counted per NEW head on the red clock (RED_RETRY_HOURS apart, at most RED_MAX), then ONE
    stop finding, then rest until the head changes again. moved_rest() in plan() reads what this
    records; noHead says which of the two it was, for the stop finding's words."""
    pr = card["pr"]
    why = why.rstrip() if why.rstrip().endswith((".", ")")) else why.rstrip() + "."
    prev, _ = _entry(attempts, pr)
    # An error record that kept a moved count (fail(), finding 7) continues it.
    same = ((prev.get("result") == MOVED_RESULT
             or (prev.get("result") == ERROR_RESULT and prev.get("movedTries")
                 and (prev.get("head") or "") == (card["head"] or "")))
            and (prev.get("newHead") or "") == (head or ""))
    tries = (_count(prev, "movedTries") if same else 0) + 1
    at = clock()
    entry = {"result": MOVED_RESULT, "approvedAt": card["approvedAt"], "at": now_iso(at), "back": False,
             "head": card["head"], "newHead": head or "", "movedTries": tries, "lastMovedAt": now_iso(at),
             **({"noHead": True} if not card["head"] else {})}
    out = {"pr": pr, "task": card["id"], "result": MOVED_RESULT}
    if tries >= RED_MAX:
        filed = prev.get("finding") if same and prev.get("finding") and prev.get("result") == MOVED_RESULT else stop_finding(
            dict(card, head=head or "?"), tries, why, kind="moved" if card["head"] else "nohead")
        entry["finding"] = filed
        out["stopped"] = True
        why += (" The new code has now been re-tested %d times without a green card, so the robot has stopped (%s). "
                "The card rests out of Kevin's queue until the PR's head changes again."
                % (tries, filed or "finding not filed; the next run files it"))
    else:
        out["retryAt"] = now_iso(at + RED_RETRY_HOURS * 3600)
        why += ((" Kevin's approval was not of this code, so the card is not sent back for an Approve that would "
                 "merge nothing" if card.get("outcome", merge_card.APPROVED[0]) in merge_card.APPROVED else
                 " The card waiting for Kevin still shows the old code, so its Approve merges nothing until the new "
                 "code is a green card")    # review R11: a waiting card is re-tested too
                + ": the robot re-tests the new code by itself after %s (try %d of %d on this code)."
                % (out["retryAt"], tries, RED_MAX))
    out["why"] = why[:700]
    attempts[str(pr)] = entry
    save_attempts(attempts)
    try:
        annotate(card["id"], "MERGE NOT DONE: %s The PR is left open." % why)
    except Exception as e:  # noqa: BLE001 — the result still says what happened
        out["annotateError"] = str(e)[:200]
        print("WARNING: %s" % e, file=sys.stderr)
    return out


def reopen_pending(pr):
    """Findings left `pending --pr PR` when PR closed unmerged would never land (only a merge lands
    them) and the fixer never takes a pending one, so they go back to open with findings.py's own
    `reopen --force`. Returns (ids reopened, problem words or "")."""
    r = py("findings.py", "list", "--status", "pending", "--json")
    if r.returncode != 0:
        return [], "the pending findings could not be read: %s" % (r.stderr or r.stdout or "").strip()[-160:]
    try:
        rows = json.loads(r.stdout or "[]")
    except ValueError:
        return [], "the pending findings list was not JSON"
    done, bad = [], []
    for fid in sorted(x.get("id") for x in rows if isinstance(x, dict) and x.get("id")
                      and str(x.get("pr", "")) == str(pr)):
        rr = py("findings.py", "reopen", fid, "--force", "--note",
                "PR #%d was closed on GitHub without merging, so this fix never landed; back in the queue." % pr)
        (done if rr.returncode == 0 else bad).append(fid)
    return done, ("not reopened: %s" % ", ".join(bad)) if bad else ""


def close_unmerged(card, attempts):
    """An open card whose PR GitHub reports CLOSED without merging (14 Nov 2026), whatever the verdict."""
    pr, task = card["pr"], card["id"]
    lock = Lock("pr-%d.lock" % pr)
    if not lock.held:
        return {"pr": pr, "task": task, "result": "busy", "why": "another run is working on this PR"}
    try:
        return _close_unmerged_locked(card, attempts)
    except Exception as e:  # noqa: BLE001 — said in the run's output; the next run tries again
        return {"pr": pr, "task": task, "result": "error", "why": "%s: %s" % (type(e).__name__, str(e)[:200])}
    finally:
        lock.release()


def reopen_owed(card, attempts):
    """A closed-unmerged PR whose pending findings did not all go back at the close (finding 6): try
    again. The record keeps reopenOwed until the read and every reopen succeed."""
    pr, task = card["pr"], card["id"]
    lock = Lock("pr-%d.lock" % pr)
    if not lock.held:
        return {"pr": pr, "task": task, "result": "busy", "why": "another run is working on this PR"}
    try:
        last, _ = _entry(attempts, pr)
        if not last.get("reopenOwed"):
            return {"pr": pr, "task": task, "result": "skip", "why": "nothing owed any more"}
        reopened, problem = reopen_pending(pr)
        entry = dict(last, reopened=sorted(set(last.get("reopened") or []) | set(reopened)))
        if problem:
            entry["reopenProblem"] = problem
            attempts[str(pr)] = entry
            # The held clock and cap, then ONE stop finding (review R5), never every half hour for ever.
            return dict(held_fail(card, attempts, HELD_REOPEN, last.get("at"), "PR #%d's pending findings are still "
                                  "not all back in the queue: %s." % (pr, problem)), reopened=reopened)
        entry.pop("reopenOwed", None)
        entry.pop("reopenProblem", None)
        attempts[str(pr)] = entry
        held = attempts.get(HELD_KEY)
        if isinstance(held, dict) and (held.get(str(pr)) or {}).get("kind") == HELD_REOPEN:
            attempts[HELD_KEY] = {k: v for k, v in held.items() if k != str(pr)}
        save_attempts(attempts)
        out = {"pr": pr, "task": task, "result": "reopened", "reopened": reopened}
        try:
            annotate(task, "%s the findings left pending on PR #%d are now back in the fixer's "
                           "queue: %s." % (merge_card.CLOSED_MARK, pr, ", ".join(reopened) or "none were still pending"))
        except Exception as e:  # noqa: BLE001 — recorded; the run's output says the note failed
            out["annotateError"] = str(e)[:200]
            print("WARNING: %s" % e, file=sys.stderr)
        return out
    except Exception as e:  # noqa: BLE001 — said in the run's output; the record still owes it
        return {"pr": pr, "task": task, "result": "error", "why": "%s: %s" % (type(e).__name__, str(e)[:200])}
    finally:
        lock.release()


def _close_unmerged_locked(card, attempts):
    """Re-read GitHub, put the PR's pending findings back, close the card with its own fields (no
    verdict, no merge evidence: `complete` refuses a MERGE card without them, and neither is true),
    record it once, then say so on the card in plain words."""
    pr, task = card["pr"], card["id"]
    state, _, head = pr_state(pr)
    if state != "CLOSED":
        return {"pr": pr, "task": task, "result": "skip", "why": "GitHub no longer says closed (%s)" % state}
    reopened, problem = reopen_pending(pr)
    merge_card.patch_card(task, {merge_card.F["status"]: "Completed", merge_card.F["completionDate"]: now_iso()})
    prev, _ = _entry(attempts, pr)
    earlier = prev if prev.get("result") == CLOSED_RESULT else {}
    # `tasks`: every card closed for this PR, so a second open card is closed too (finding 12).
    # `reopenOwed`: the findings could not all be put back, so plan() retries that on every later
    # run until they are (finding 6), never "closed" with them stuck at pending for ever.
    attempts[str(pr)] = {"result": CLOSED_RESULT, "head": head, "approvedAt": card["approvedAt"], "at": now_iso(),
                         "reopened": sorted(set(earlier.get("reopened") or []) | set(reopened)),
                         "tasks": sorted(set(earlier.get("tasks") or []) | {task}),
                         **({"reopenOwed": True, "reopenProblem": problem} if problem else {})}
    save_attempts(attempts)
    words = ("Its pending finding(s) went back to the fixer's queue: %s." % ", ".join(reopened) if reopened
             else "No finding was left pending on it.")
    out = {"pr": pr, "task": task, "result": CLOSED_RESULT, "reopened": reopened}
    if problem:
        words += " Findings %s. The robot tries that again by itself until they are back." % problem
        out["findingsProblem"] = problem
        out["reopenOwed"] = True
        # Try 1 on the held clock (review R5); this close's own note below says why.
        out.update({k: v for k, v in held_fail(card, attempts, HELD_REOPEN, attempts[str(pr)]["at"], problem,
                                               noted=True).items() if k in ("retryAt", "tries", "held")})
    try:
        annotate(task, "%s PR #%d was closed on GitHub without merging, so nothing was merged. "
                       "The robot closed this card; there is nothing to approve. %s" % (merge_card.CLOSED_MARK, pr, words))
    except Exception as e:  # noqa: BLE001 — closed and recorded; the run's output says the note failed
        out["annotateError"] = str(e)[:200]
        print("WARNING: %s" % e, file=sys.stderr)
    return out


class CardMoved(Exception):
    """The card changed since this run read it (its words say what), so refresh_card wrote nothing."""


def refresh_card(card, head, res):
    """Rebuild the card's work for HEAD from GitHub and the findings queue, with the dry run's result,
    and put it back in Kevin's queue in the SAME write (15 Nov 2026 review finding 1): the new body,
    the plain lines, his verdict and Approved At cleared and Status Approval are one PATCH
    (merge_card.refreshed_fields). Before, the body and the send-back were two writes, and a run killed
    between them left the new head on show beside his approval of the old one, which the next run
    merged. Now the card shows either the old head with his approval of it, or the new head with no
    verdict at all: an approval is only ever honoured for the head the card showed when he gave it."""
    import findings
    r = sh(["gh", "pr", "view", str(card["pr"]), "--json", "title,url,files"])
    if r.returncode != 0:
        raise RuntimeError("gh cannot read PR #%d: %s" % (card["pr"], (r.stderr or "").strip()[:160]))
    v = json.loads(r.stdout or "{}")
    files = [f.get("path") for f in v.get("files") or [] if isinstance(f, dict) and f.get("path")]
    pending = sorted((x["id"], x.get("title", "")) for x in findings.current_state().values()
                     if x.get("status") == "pending" and str(x.get("pr", "")) == str(card["pr"]))
    prot = set(merge_card.protected_paths())
    protected = [f for f in files if f in prot or any(p.endswith("/") and f.startswith(p) for p in prot)]
    gate = {"vitest": {"tail": (res.get("vitest") or {}).get("tail", "") or "green"},
            "browser": {"tail": (res.get("browser") or {}).get("tail", "") or "green"}}
    output = merge_card.card_output(card["pr"], v.get("title") or "", v.get("url") or "", pending, files,
                                    protected, gate, head)
    plain = ("TASK: PR #%d was tested again on its current code (head %s) and is green; the card now shows that "
             "head.\nIF YOU APPROVE: the robot runs merge-pr.py on PR #%d at head %s, and the deploy. Reject leaves "
             "the PR open." % (card["pr"], head[:12], card["pr"], head[:12]))
    # The refresh clears his verdict, so the card is read again as the LAST step before the write
    # (review R2, then N13: the dry run, the gh read and the findings read all come before it).
    try:
        moved_on = card_moved_on(card)
    except Exception as e:  # noqa: BLE001 — raised with words: not re-read is never "unchanged"
        raise RuntimeError("the card could not be read again before its refresh, so it was not refreshed: %s"
                           % str(e)[:160]) from None
    if moved_on:
        raise CardMoved(moved_on)
    merge_card.patch_card(card["id"], merge_card.refreshed_fields(output, plain))


def note_edit(card, attempts):
    """Kevin asked for a change a merge card cannot make. The change goes to the fixer as a HIGH
    finding, the card says so, and it goes back to his queue: approve merges the PR as it is,
    reject leaves it. Nothing merges on an edit request (review, 7 Oct 2026).
    "Already passed on" is keyed on the finding filed for THIS verdict's Approved At, stored in
    attempts.json before the Notes write (15 Nov 2026 review R8), never on his words already being in
    the Notes: the same words asked again are a new request, and a Notes write that failed is retried
    without filing the finding twice."""
    pr = card["pr"]
    note = edit_note(card)
    prev, _ = _entry(attempts, pr)
    fid = edit_filed(prev, card)
    # The PR is no longer open (review N4, N7): the change cannot go on its branch, so the finding asks
    # for new work and the card is left for the merged or closed path to finish. Our own record of a
    # merge counts when GitHub could not be read this run.
    sha = card.get("prSha") if card.get("prState") == "MERGED" else (
        prev.get("sha") if prev.get("result") == "merged" else "")
    closed = not sha and card.get("prState") == "CLOSED"
    if not fid:
        if sha:
            fid = file_finding("Kevin asked for a change to PR #%d, which had already merged" % pr,
                               "On the MERGE card for PR #%d (%s) Kevin wrote: %s. PR #%d is already merged (as %s)."
                               % (pr, card["outcome"], note or "(no note)", pr, (sha or "?")[:12]),
                               "PR #%d is merged and its branch is gone, so make the change as a new PR from main, through "
                               "fixer-merge.py as usual. Nothing on PR #%d's card can merge it." % (pr, pr),
                               "the code PR #%d merged (as %s), from its MERGE card" % (pr, (sha or "?")[:12]))
        elif closed:
            fid = file_finding("Kevin asked for a change to PR #%d, which was closed without merging" % pr,
                               "On the MERGE card for PR #%d (%s) Kevin wrote: %s. PR #%d was closed on GitHub without "
                               "merging." % (pr, card["outcome"], note or "(no note)", pr),
                               "PR #%d's code never reached main and its pending findings go back to the queue. When they "
                               "are redone in a new PR, make this change in it too." % pr,
                               "the work of closed PR #%d, from its MERGE card" % pr)
        else:
            fid = file_finding("Kevin asked for a change to PR #%d" % pr,
                               "On the MERGE card for PR #%d (%s) Kevin wrote: %s" % (pr, card["outcome"], note or "(no note)"),
                               "Make the change as a new commit on PR #%d's own branch (gh pr checkout %d), never a new PR. "
                               "fixer-merge.py merge --pr %d then refreshes the MERGE card for the new head." % ((pr,) * 3),
                               "PR #%d (its branch), from its MERGE card" % pr)
        if not fid:
            # Never say it went to the fixer until it did (15 Nov 2026 review finding 4): his note stays
            # where it is, the card is not moved, and the next run files it again.
            raise RuntimeError("Kevin's change request on PR #%d was not filed as a finding, so his note stays on the "
                               "card and the next run tries again" % pr)
        attempts[str(pr)] = dict(prev, edit={"approvedAt": card["approvedAt"], "note": note, "finding": fid})
        save_attempts(attempts)
    if sha or closed:
        if fid not in card["notes"]:
            annotate(card["id"], "%s Kevin's note asks for a change (%s), but PR #%d %s, so the change cannot go on its "
                                 "branch. It went to the fixer as new work (%s). Note: %s"
                     % ("MERGED, CHANGE FILED:" if sha else "PR CLOSED, CHANGE FILED:", card["outcome"], pr,
                        "had already merged as %s" % sha[:12] if sha else "was closed without merging", fid, note))
        if sha:
            # Like the open path, his verdict and note are cleared once passed on, so nothing reads them as a
            # new request; what Approve does now is only close the card (a closed PR's card closes itself).
            back_to_kevin(card, "PR #%d had already merged when you asked for a change, so it went to the fixer as new "
                                "work (%s)." % (pr, fid),
                          "the robot closes this card with the merge commit. Nothing is merged or run. Reject leaves it "
                          "as it is.", clear_feedback=True)
        return
    if fid not in card["notes"]:
        annotate(card["id"], "%s Kevin's note asks for a change (%s), which a merge card cannot make, so nothing "
                             "merged. It went to the fixer (%s). Note: %s"
                 % (EDIT_MARK, card["outcome"], fid, note))
    back_to_kevin(card, "You asked for a change to PR #%d. A merge card cannot make one, so it went to the fixer."
                  % card["pr"], "the robot merges PR #%d as it is now. Reject leaves the PR open." % card["pr"],
                      clear_feedback=True)


def run_failed(res):
    """True when a card's result is a failure of the RUN, not a card resting on the robot's own clock
    (14 Nov 2026). A red gate, a moved or headless card that is not a green card yet, and any other
    failure with a retryAt or a stop are normal outcomes, listed in the JSON: job-queue.py records a
    non-zero exit as outcome "failed", and a rest that retries every 6 hours is not that. A merge
    whose card would not close, a refreshed card whose send-back did not write, and an error the
    robot could not schedule (no retryAt, no stop) are."""
    result = res.get("result")
    if res.get("held") and res.get("tries") == 1:
        return True    # a held card's first try is loud once (review R4, R5); its retries rest
    if result == REFRESHED_RESULT:
        return not res.get("backToKevin")
    if result in ("red", ERROR_RESULT, MOVED_RESULT, "merged-open"):
        return not (res.get("retryAt") or res.get("stopped"))
    return False


def cmd_run(args):
    run_lock = Lock("run.lock")
    if not run_lock.held:
        print(json.dumps({"busy": True, "why": "another merge-approved run is working"}))
        return 0
    try:
        try:
            control = merge_card.read_tasks("NOT({Status}='Completed')", [merge_card.F["name"]], max_records=1)
            cards = merge_card.list_cards()
        except Exception as e:  # noqa: BLE001 — NOT CHECKED, never "no cards"
            print(json.dumps({"error": "NOT CHECKED: the MERGE card read failed: %s" % str(e)[:300]}))
            return 2
        if not control:
            print(json.dumps({"error": "NOT CHECKED: the control read found no open task at all, so the "
                                       "card read is blind, not empty"}))
            return 2
        attempts = load_attempts()
        if not args.dry_run and drop_mended_holds(attempts):
            save_attempts(attempts)
        attach_live(cards)
        done, failed = [], 0
        for card in sorted(cards, key=lambda c: c["pr"]):
            action, why = plan(card, attempts)
            if args.dry_run or action == "skip":
                done.append({"pr": card["pr"], "task": card["id"], "action": action, "why": why,
                             **({"prReadError": card["prReadError"]} if card.get("prReadError") else {})})
                continue
            if action == "bad-record":
                # One unreadable record costs only its own PR (finding 15), counted on the held clock
                # and cap with ONE stop finding (review R4); loud on the first try only.
                res = held_fail(card, attempts, HELD_BAD, why, why)
                failed += run_failed(res)
                done.append(dict(res, action=action))
                continue
            if action in ("close-merged", "close-unmerged", "file-finding", "reopen-owed"):
                res = {"close-merged": close_merged, "close-unmerged": close_unmerged,
                       "file-finding": file_stop, "reopen-owed": reopen_owed}[action](card, attempts)
                failed += run_failed(res)
                done.append(dict(res, action=action))
                continue
            if action == "send-back":
                # A green, refreshed card (plan()): its Approve merges the head it shows. A record from
                # before 14 Nov 2026 (result "error", no errKind) keeps its old words, since it may not
                # have been a green run at all.
                head12 = (card["head"] or "?")[:12]
                if (attempts.get(str(card["pr"])) or {}).get("result") == REFRESHED_RESULT:
                    task_line = ("PR #%d was tested again on its current code (head %s) and is green; the card now "
                                 "shows that head." % (card["pr"], head12))
                else:
                    task_line = "The merge of PR #%d did not go through (%s)." % (card["pr"], why[:160])
                ok = send_back(card, task_line,
                               "the robot runs merge-pr.py on PR #%d at head %s, and the deploy. Reject leaves the PR "
                               "open." % (card["pr"], head12))
                if ok:
                    last = attempts.get(str(card["pr"])) or {}
                    attempts[str(card["pr"])] = dict(last, back=True, approvedAt=last.get("approvedAt", card["approvedAt"]),
                                                     result=last.get("result", REFRESHED_RESULT), at=last.get("at", now_iso()))
                    save_attempts(attempts)
                failed += not ok
                done.append({"pr": card["pr"], "task": card["id"], "action": action, "ok": ok, "why": why})
                continue
            if action in ("note-rejected", "note-edit"):
                try:
                    last, _ = _entry(attempts, card["pr"])
                    if action == "note-rejected" and last.get("result") == "merged" and last.get("sha"):
                        # Merged before his rejection was seen (review R1): never "nothing was merged".
                        annotate(card["id"], "%s Kevin rejected the merge card, but PR #%d had already merged as %s "
                                             "before the rejection was seen. Nothing more runs."
                                 % (REJECTED_MARK, card["pr"], last["sha"][:12]))
                    elif action == "note-rejected":
                        annotate(card["id"], "%s Kevin rejected the merge card, so PR #%d is left open and "
                                             "nothing was merged." % (REJECTED_MARK, card["pr"]))
                    else:
                        note_edit(card, attempts)
                    done.append({"pr": card["pr"], "task": card["id"], "action": action})
                except Exception as e:  # noqa: BLE001
                    failed += 1
                    done.append({"pr": card["pr"], "task": card["id"], "action": action, "error": str(e)[:200]})
                continue
            res = merge_one(card, attempts)   # "merge", or "retest" for a card with no tested head
            failed += run_failed(res)
            done.append(dict(res, action=action))
        print(json.dumps({"cards": len(cards), "done": done, "dryRun": bool(args.dry_run)}, indent=1))
        return 1 if failed else 0
    finally:
        run_lock.release()


# ─── A PID IS NOT AN IDENTITY ────────────────────────────────────────
#
# 29 Oct 2026, finding 20261029-phase-2-1121. `queued.pid` held 60933, written
# at 00:30 on 19 Oct when that run was queued behind the night render. The run
# died. macOS then recycled the number onto /usr/libexec/trustd, which is alive
# and always will be, so `os.kill(pid, 0)` succeeded, `queued_alive()` reported
# a live holder, and `cmd_detach` printed {"busy": true} and started NOTHING on
# every half-hourly poll for ten days. merge-approved merged nothing in that
# time and said so to nobody: Kevin approved the MERGE card for PR #845 at
# 09:33 on 28 Oct and it never reached a gate. The whole protected-path drain
# ran through a number the OS had given away.
#
# `os.kill(pid, 0)` answers "does some process hold this number", which is not
# the question. The question is "is MY process still running", and the answer
# needs something the OS cannot hand to a stranger: the start time it records
# for that pid. A recycled pid carries a different one by construction, because
# the new process started after the old one exited.
#
# WHICH WAY TO FAIL. A holder this code cannot verify reads as NOT HOLDING, so
# a poll starts a run rather than skipping one. That is the safe direction here
# and it is not the only guard: `run.lock` and the `job-queue.py` lease are
# what actually stop two merges overlapping, and `cmd_detach` probes the lock
# in the same breath. The pid file only decides whether to bother starting.
# A file with no identity recorded in it (every file the old code wrote, and
# any write where `ps` would not answer) is respected for one queue lease and
# treated as debris after that, so neither direction can jam for ever.
# The real Popen, held from import time. `_proc_started` asks the OS a question
# and must not travel through the same seam a caller or a test replaces to
# launch (or to pretend to launch) a queued run.
_POPEN = subprocess.Popen


def _proc_started(pid):
    """What the OS says about WHEN process `pid` started, or None when there is
    no such process or it will not say. Compared as the opaque string `ps`
    prints, never parsed: it is an identity token, not a date."""
    try:
        proc = _POPEN(["ps", "-p", str(int(pid)), "-o", "lstart="],
                      stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        out, _ = proc.communicate(timeout=20)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    started = (out or b"").decode("utf-8", "replace").strip()
    return started or None


def queued_alive():
    """The pid of a queued or running merge-approved job, or None.

    Proven by the process's own start time, never by the bare number: see the
    note above. Returns None for a pid the OS has recycled onto something else.
    """
    path = os.path.join(STATE_DIR, QUEUED_PID)
    try:
        with open(path) as fh:
            recorded = fh.read().strip()
    except OSError:
        return None
    parts = recorded.split(None, 1)
    if not parts:
        return None
    try:
        pid = int(parts[0])
    except ValueError:
        return None
    started = parts[1].strip() if len(parts) > 1 else ""
    if not started:
        # No identity to check it against. Trust it for one lease, then treat
        # it as debris: this is the shape the file had for ten days.
        try:
            age_min = (time.time() - os.path.getmtime(path)) / 60.0
        except OSError:
            return None
        if age_min > QUEUE_LEASE_MIN:
            return None
        try:
            os.kill(pid, 0)
        except OSError:
            return None
        return pid
    if _proc_started(pid) != started:
        return None
    return pid


def cmd_detach(args):
    """Queue a run through job-queue.py (wrapped, lease QUEUE_LEASE_MIN) and return at once, so
    the half-hourly poll is never held by a 15-minute gate and a merge never overlaps the night
    render (review, 7 Oct 2026: a merge is never time-critical). Starts nothing when there is
    nothing to merge, or a run is already queued or working."""
    pid = queued_alive()
    probe = Lock("run.lock")
    busy = not probe.held
    probe.release()
    if busy or pid:
        print(json.dumps({"busy": True, "queued": pid}))
        return 0
    try:
        control = merge_card.read_tasks("NOT({Status}='Completed')", [merge_card.F["name"]], max_records=1)
        cards = merge_card.list_cards()
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"error": "NOT CHECKED: the MERGE card read failed: %s" % str(e)[:300]}))
        return 2
    if not control:
        # A read that reaches no task at all is blind: "no cards" from it would be a silent zero.
        print(json.dumps({"error": "NOT CHECKED: the control read found no open task at all, so the "
                                   "card read is blind, not empty"}))
        return 2
    attempts = load_attempts()
    attach_live(cards)
    plans = [(c, plan(c, attempts)) for c in cards]
    # A bad record is queued like any other try (review R4): the run counts it, says it on the card
    # once and files ONE stop finding; resting, plan() says skip. Never exit 1 on every poll.
    todo = [c["pr"] for c, (action, _) in plans if action != "skip"]
    bad = [{"pr": c["pr"], "why": why} for c, (action, why) in plans if action == "bad-record"]
    if not todo:
        print(json.dumps({"cards": len(cards), "todo": []}))
        return 0
    os.makedirs(STATE_DIR, exist_ok=True)
    log = open(os.path.join(STATE_DIR, "runs.log"), "a")
    log.write("===== merge-approved queued %s for PR %s =====\n" % (now_iso(), todo))
    log.flush()
    p = subprocess.Popen([sys.executable, os.path.join(HERE, "job-queue.py"), "run", "merge-approved",
                          "--lease", str(QUEUE_LEASE_MIN), "--", sys.executable, os.path.abspath(__file__), "run"],
                         cwd=REPO, stdout=log, stderr=log, stdin=subprocess.DEVNULL, start_new_session=True)
    tmp = os.path.join(STATE_DIR, QUEUED_PID + ".tmp")
    with open(tmp, "w") as fh:
        # The pid AND the identity it will be checked against (see the note on
        # queued_alive): a bare number is what a recycled pid walked through.
        fh.write("%s %s" % (p.pid, _proc_started(p.pid) or ""))
    os.replace(tmp, os.path.join(STATE_DIR, QUEUED_PID))
    print(json.dumps({"cards": len(cards), "todo": todo, "queued": p.pid, **({"badRecords": bad} if bad else {})}))
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--detach", action="store_true")
    r.add_argument("--dry-run", action="store_true")
    sub.add_parser("list")
    a = p.parse_args(argv)
    if a.cmd == "list":
        a.dry_run = True
        return cmd_run(a)
    if a.detach:
        return cmd_detach(a)
    return cmd_run(a)


if __name__ == "__main__":
    sys.exit(tool_path.main_guard(main))
