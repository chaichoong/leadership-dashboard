#!/usr/bin/env python3
"""Bring the main checkout up to origin/main before daily-ops runs its scripts.

Why (finding 20260914-daily-ops-528): daily-ops runs phases 1-3 from the main
checkout, which sits on a working branch (chore/main-checkout) because `main`
itself is held by the content-engine-runtime worktree. Nothing moved that
branch forward, so on 14 Sep 2026 it was 33 commits behind origin/main: every
guard daily-ops ran was yesterday's code, and a merged fix never reached the
routine that is meant to prove it.

What it does, in order, and it never loses work:
  1. git fetch origin
  2. if HEAD is already at or ahead of origin/main with nothing behind: CURRENT
  3. if the branch is `main`, or holds commits that are not on origin/main
     (git cherry lines starting "+"): REFUSED, nothing touched
  4. clear any untracked file that origin/main is about to add and whose
     contents already hash identically to the version being added (finding
     20261019-phase-4-994). Nothing can be lost: the bytes are on origin/main.
     One byte of difference and the file is left, and step 5 refuses.
  5. git reset --keep origin/main. --keep refuses rather than overwrite a
     modified file, so another session's uncommitted edits survive; a refusal
     is reported, never forced.

Usage:
    refresh-main-checkout.py            # refresh, or refuse and say why
    refresh-main-checkout.py --check    # report only, change nothing
    refresh-main-checkout.py --at-start # the unattended runs' own refresh (see AT THE START OF A RUN below)
    refresh-main-checkout.py --repo DIR # act on another checkout (tests)

AT THE START OF A RUN (findings 20261129-agent-dispatch-1492 and -1493, 2 Dec 2026)
-----------------------------------------------------------------------------------
Nothing called this script on a clock, so the hand-back poll, the slots and estate-status ran old code: on 29 Nov
2026 two approved jobs met a checkout 3 commits behind whose fix had merged but was not on disk. Every runner that
starts claude now exports AGENT_REFRESH_MAIN_CHECKOUT=1 and sources scripts/agent-tools.sh, which calls
`--at-start` (a plain `source` of agent-tools.sh, as tests do, never refreshes). Its rules, after an independent
attack on the first version (review of PR 1067) showed `git cherry` misses a local merge commit and a reset drops
a commit made after the checks:
  * it only ever FAST-FORWARDS (`git merge --ff-only <the commit it checked>`), never resets, so a commit of this
    checkout's own can never be dropped: one made after the checks makes the fast-forward itself refuse;
  * it refuses unless the branch is chore/main-checkout, no rebase, merge, cherry-pick, revert or bisect is in
    progress, HEAD is an ancestor of origin/main, no tracked file holds an uncommitted or staged change, and no
    path origin/main adds already exists on disk (untracked OR ignored: a merge overwrites an ignored file);
  * it defers while another run is working from the checkout: a script of this checkout run by its path, or a
    python, bash, zsh or node process (vitest included) whose working folder is in the checkout and that is
    running something (an idle interactive shell sitting there is not). A job waiting for the queue lock is not;
  * a fetch made in the last 15 minutes is reused, and a fetch that hangs is stopped with TERM (so git removes its
    own lock files) and any lock it left is cleared;
  * every result is one line in ~/knowledge-os/logs/job-status.jsonl (job "main-checkout-refresh"), and
    estate-status.py's "main-checkout" row goes red when the checkout has been behind for more than 6 hours.
The reset the finding 1193 hazard feared is gone: a fast-forward writes each changed file as a new file, so a bash
reading its script keeps the bytes it opened (checked by hand on a real repo on 2 Dec 2026).
Exit for --at-start: 0 current or refreshed, 1 refused or deferred (said why), 2 could not tell.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def git(repo, *args):
    return subprocess.run(["git", *args], cwd=repo, capture_output=True, text=True, timeout=300)


def duplicate_untracked(repo, ref="origin/main"):
    """Untracked files that `ref` is about to add and whose contents are ALREADY byte-identical to what it adds.

    Why (finding 20261019-phase-4-994): the fix phase copies a monitoring report into its worktree and commits it,
    and the original stays untracked here. The moment that path lands on origin/main, `reset --keep` refuses — and it
    is right to, because it cannot know the two files are the same. On 19 Oct 2026 both were sha 963457ba and this
    checkout sat 3 behind with no route out of it: a bare reset and a plain rm both want a person, and this script
    refuses by design, so the 14 Sep incident (33 behind, every guard a day old) was forming again.

    An EXACT duplicate is the one case where clearing it can lose nothing, because the bytes are already on
    origin/main. One byte of difference and the file is left alone and the refusal stands."""
    untracked = {l for l in git(repo, "ls-files", "--others", "--exclude-standard").stdout.splitlines() if l}
    adding = {l for l in git(repo, "diff", "--name-only", "--diff-filter=A", "HEAD", ref).stdout.splitlines() if l}
    same = []
    for path in sorted(untracked & adding):
        theirs = git(repo, "rev-parse", "%s:%s" % (ref, path))
        mine = git(repo, "hash-object", "--", os.path.join(repo, path))
        if theirs.returncode or mine.returncode: continue
        if theirs.stdout.strip() and theirs.stdout.strip() == mine.stdout.strip():
            same.append(path)
    return same


def duplicate_tracked(repo, ref="origin/main"):
    """TRACKED files edited here whose working-tree bytes are ALREADY exactly what `ref` holds.

    Why (finding 20261020-queue-fixer-1009): the scheduled-task drift guard makes this routine,
    not rare. A repo-side change to a routine SKILL.md needs the same mirror edit in the main
    checkout to satisfy the guard before a commit, so on 20 Oct 2026
    `.claude/scheduled-tasks/daily-ops/SKILL.md` was edited here to exactly the bytes landing on
    origin/main. `reset --keep` then refused with "Entry ... not uptodate. Cannot merge." and the
    checkout sat 3 behind; it was cleared by hand, which no scheduled run would do.

    Restoring such a file loses nothing: the bytes the edit produced are the bytes `ref` is about
    to install. One byte of difference and the file is left alone and the refusal stands.

    A path with a STAGED change is never touched, whatever its working tree holds: the index may
    hold a third version, and discarding that is a loss this routine must not take."""
    changed = {l for l in git(repo, "diff", "--name-only", "HEAD").stdout.splitlines() if l}
    staged = {l for l in git(repo, "diff", "--name-only", "--cached", "HEAD").stdout.splitlines() if l}
    same = []
    for path in sorted(changed - staged):
        theirs = git(repo, "rev-parse", "%s:%s" % (ref, path))
        mine = git(repo, "hash-object", "--", os.path.join(repo, path))
        if theirs.returncode or mine.returncode: continue
        if theirs.stdout.strip() and theirs.stdout.strip() == mine.stdout.strip():
            same.append(path)
    return same


MAIN_BRANCH = "chore/main-checkout"
MAIN_CHECKOUT = "/Users/kevinbrittain/Projects/leadership-dashboard"
STATUS_JOB = "main-checkout-refresh"
STALE_RED_HOURS = 6
FETCH_FRESH_MINUTES = 15
FETCH_TIMEOUT_S = int(os.environ.get("AT_START_FETCH_TIMEOUT") or 90)
BUSY_NAMES = ("python", "Python", "bash", "zsh", "node")
IN_PROGRESS = ("rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG")


# No run from this checkout lasts this long. A process still here after it is an
# orphan, not a run: on 8 Dec 2026 a desktop session left three shell wait loops
# behind, each polling for a pgrep pattern its own command line matches, so each
# waited for itself for ever. They took the checkout's working folder with them and
# every refresh from 8 to 13 Dec deferred to them (finding 20261213-agent-dispatch-1672).
# The longest real thing here is the full test gate, well under an hour.
ORPHAN_HOURS = 4


# macOS ps has no etimes, only etime: [[dd-]hh:]mm:ss.
ETIME_RE = re.compile(r"^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$")


def _age_seconds(text):
    """Seconds alive from a ps age column, or None when the column is not an age."""
    text = str(text or "")
    if text.isdigit():
        return int(text)
    m = ETIME_RE.match(text)
    if not m:
        return None
    d, h, mi, sec = (int(x or 0) for x in m.groups())
    return ((d * 24 + h) * 60 + mi) * 60 + sec


def _ps():
    r = subprocess.run(["ps", "-axo", "pid=,ppid=,etime=,command="], capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        raise RuntimeError("ps failed: %s" % (r.stderr or "").strip()[:200])
    return r.stdout


def _cwds():
    """pid -> working folder for every python, bash, zsh and node process (lsof -d cwd)."""
    args = ["lsof", "-nP", "-a", "-d", "cwd", "-Fpn"]
    for n in BUSY_NAMES:
        args += ["-c", n]
    r = subprocess.run(args, capture_output=True, text=True, timeout=60)
    if r.returncode not in (0, 1) or (r.returncode == 1 and r.stdout.strip() == "" and r.stderr.strip()):
        raise RuntimeError("lsof failed: %s" % (r.stderr or "").strip()[:200])
    out, pid = {}, None
    for line in r.stdout.splitlines():
        if line.startswith("p") and line[1:].isdigit():
            pid = int(line[1:])
        elif line.startswith("n") and pid is not None:
            out[pid] = line[1:]
    return out


def _idle_shell(cmd):
    """An interactive shell with nothing to run: `zsh`, `-zsh`, `/bin/bash --login`, `zsh -il`."""
    parts = cmd.split()
    if not parts:
        return True
    prog = os.path.basename(parts[0].lstrip("-"))
    if prog not in ("bash", "zsh", "sh"):
        return False
    for p in parts[1:]:
        if not p.startswith("-"):
            return False                      # a script or a command argument: it is running something
        if not p.startswith("--") and "c" in p[1:]:
            return False                      # -c / -lc: a command string
    return True


def runs_in_flight(repo, me=None, ps_text=None, cwds=None):
    """Other processes working from this checkout, as (pid, command): a script of this checkout run by its path,
    or a python, bash, zsh or node process whose working folder is inside the checkout and that is running
    something. Left out: the caller and its ancestors (a run never waits for itself), an idle interactive shell,
    a job only waiting in the queue (job-queue.py; a job that has STARTED shows as its child), and another
    checkout under .claude/worktrees."""
    ps_text = _ps() if ps_text is None else ps_text
    cwds = _cwds() if cwds is None else cwds
    # pid -> (ppid, seconds alive, command). A line with no age column (a fixture, or
    # a ps without one) reads as age 0, which counts as young: an unknown age never
    # lets a refresh through on its own.
    procs = {}
    for line in ps_text.splitlines():
        parts = line.strip().split(None, 3)
        if len(parts) < 3 or not (parts[0].isdigit() and parts[1].isdigit()):
            continue
        age = _age_seconds(parts[2])
        if age is None:
            age, cmd = 0, " ".join(parts[2:])
        else:
            cmd = parts[3] if len(parts) == 4 else ""
        if cmd:
            procs[int(parts[0])] = (int(parts[1]), age, cmd)
    mine, pid = set(), me if me is not None else os.getpid()
    while pid and pid not in mine:
        mine.add(pid)
        pid = procs.get(pid, (0, 0, ""))[0]
    roots = {os.path.realpath(repo), os.path.abspath(repo)}
    markers = tuple(os.path.join(r, "scripts") + os.sep for r in roots)
    worktrees = tuple(os.path.join(r, ".claude", "worktrees") + os.sep for r in roots)

    def inside(path):
        path = str(path or "")
        return (path in roots or any(path.startswith(r + os.sep) for r in roots)) and not path.startswith(worktrees)

    def queue_waiter(cmd):
        return any(os.path.basename(t) == "job-queue.py" for t in cmd.split()[:2])

    busy = []
    for p, (_pp, age, cmd) in sorted(procs.items()):
        if p in mine or queue_waiter(cmd):
            continue
        by_path = any(m in cmd for m in markers)
        prog = os.path.basename(cmd.split()[0].lstrip("-")) if cmd.split() else ""
        by_cwd = (inside(cwds.get(p)) and (prog.startswith(BUSY_NAMES) or prog == "sh" or "vitest" in cmd)
                  and not _idle_shell(cmd))
        if not (by_path or by_cwd):
            continue
        if age > ORPHAN_HOURS * 3600:
            # Said out loud, never silently dropped: something is still to be reaped.
            print("  ORPHAN      pid %d has been here %.1f hours, longer than any run: not waited for (%s)"
                  % (p, age / 3600.0, cmd[:120]), file=sys.stderr)
            continue
        busy.append((p, cmd))
    return busy


def behind_age_hours(repo):
    """How long origin/main has held a commit this checkout lacks: the oldest such commit's commit time."""
    r = git(repo, "log", "--reverse", "--format=%ct", "HEAD..origin/main")
    stamps = [int(x) for x in r.stdout.split() if x.isdigit()]
    return round((time.time() - stamps[0]) / 3600, 1) if stamps else 0.0


def fetch(repo, timeout=None):
    """'' when origin is fresh (fetched now, or a fetch in the last FETCH_FRESH_MINUTES); else why not. A fetch that
    hangs gets TERM first, so git removes its own lock files, then KILL; a lock it still left is cleared."""
    head = git(repo, "rev-parse", "--git-path", "FETCH_HEAD").stdout.strip()
    head = head if os.path.isabs(head) else os.path.join(repo, head)
    try:
        if time.time() - os.path.getmtime(head) < FETCH_FRESH_MINUTES * 60:
            return ""
    except OSError:
        pass
    started = time.time()
    p = subprocess.Popen(["git", "fetch", "origin", "--quiet"], cwd=repo, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, text=True, start_new_session=True)
    try:
        _out, err = p.communicate(timeout=timeout or FETCH_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        for sig, wait in ((15, 5), (9, 5)):
            try:
                os.killpg(p.pid, sig)
            except OSError:
                pass
            try:
                p.communicate(timeout=wait)
                break
            except subprocess.TimeoutExpired:
                continue
        cleared = clear_fetch_locks(repo, started)
        return ("git fetch took over %d seconds and was stopped%s"
                % (timeout or FETCH_TIMEOUT_S, "; cleared %d lock file(s) it left" % cleared if cleared else ""))
    if p.returncode != 0:
        return "git fetch failed: %s" % (err or "").strip()[:200]
    return ""


def clear_fetch_locks(repo, since):
    """Lock files a stopped fetch can leave (ref locks, packed-refs.lock, FETCH_HEAD.lock, shallow.lock), only those
    made after it started, so a lock another git command holds is never touched."""
    gdir = git(repo, "rev-parse", "--git-dir").stdout.strip()
    gdir = gdir if os.path.isabs(gdir) else os.path.join(repo, gdir)
    n = 0
    for root, _dirs, files in os.walk(gdir):
        if os.sep + "objects" in root:
            continue
        for f in files:
            if f.endswith(".lock"):
                path = os.path.join(root, f)
                try:
                    if os.path.getmtime(path) >= since - 1:
                        os.remove(path)
                        n += 1
                except OSError:
                    pass
    return n


def in_progress(repo):
    return [n for n in IN_PROGRESS
            if os.path.exists(os.path.join(repo, git(repo, "rev-parse", "--git-path", n).stdout.strip()))]


def record(repo, verdict, rc, seconds, behind=0, age=0.0, log=None):
    """One line in job-status.jsonl, the shape ~/tools/run-job.sh writes, for the main checkout only (or a log a
    test names). ok is false when the run was REFUSED, could not tell, or the checkout is past STALE_RED_HOURS."""
    log = log or os.environ.get("MAIN_CHECKOUT_STATUS_LOG")
    if not log:
        if os.path.realpath(repo) != os.path.realpath(MAIN_CHECKOUT):
            return
        log = os.path.expanduser("~/knowledge-os/logs/job-status.jsonl")
    bad = rc == 2 or "REFUSED" in verdict or (behind and age > STALE_RED_HOURS)
    rec = {"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "job": STATUS_JOB, "seconds": int(seconds),
           "exit": rc, "ok": not bad, "reason": verdict[:200] if bad else "", "tail": verdict[:600],
           "behind": behind, "behindHours": age}
    try:
        with open(log, "a") as fh:
            fh.write(json.dumps(rec) + "\n")
    except OSError as ex:
        print("main checkout: the status line could not be written (%s)" % ex, file=sys.stderr)


def status_row(now_iso, repo=MAIN_CHECKOUT, log=None):
    """estate-status.py's "main-checkout" row: Failed when the checkout has been behind origin/main (as last
    fetched) for more than STALE_RED_HOURS, with the last at-start verdict; Worked otherwise. Never a guess."""
    row = {"key": "main-checkout", "kind": "report", "label": "Main checkout current", "lastRun": now_iso}
    r = git(repo, "rev-list", "--count", "HEAD..origin/main")
    if r.returncode != 0:
        return {**row, "status": "Failed", "detail": "NOT CHECKED: git could not compare the checkout with "
                                                       "origin/main (%s)" % r.stderr.strip()[:160]}
    behind = int(r.stdout.strip() or 0)
    last = ""
    try:
        with open(log or os.path.expanduser("~/knowledge-os/logs/job-status.jsonl"), "rb") as fh:
            fh.seek(0, 2)
            fh.seek(max(0, fh.tell() - 400_000))
            for line in fh.read().decode("utf-8", "replace").splitlines():
                if '"%s"' % STATUS_JOB in line:
                    try:
                        last = json.loads(line).get("tail") or last
                    except ValueError:
                        pass
    except OSError:
        last = "no at-start result readable"
    if not behind:
        return {**row, "status": "Worked", "detail": "At origin/main. Last at-start: %s" % (last or "none yet")[:200]}
    age = behind_age_hours(repo)
    status = "Failed" if age > STALE_RED_HOURS else "Worked"
    return {**row, "status": status,
            "detail": "%d commit(s) behind origin/main for %.1f hours%s. Last at-start: %s"
                      % (behind, age, " (red past %d)" % STALE_RED_HOURS if status == "Failed" else "",
                         (last or "none yet")[:200])}


def at_start(repo, no_fetch=False, hooks=None):
    """The refresh every unattended run makes before it starts (see AT THE START OF A RUN in the header)."""
    t0 = time.time()
    hooks = hooks or {}

    def done(verdict, rc, behind=0, age=0.0):
        print(verdict)
        record(repo, verdict, rc, time.time() - t0, behind, age)
        return rc

    if not no_fetch:
        why = fetch(repo)
        if why:
            return done("MAIN CHECKOUT NOT CHECKED: %s; this run uses the code on disk" % why, 2)
    branch = git(repo, "branch", "--show-current").stdout.strip()
    target_r = git(repo, "rev-parse", "--verify", "--quiet", "origin/main^{commit}")
    behind_r = git(repo, "rev-list", "--count", "HEAD..origin/main")
    if behind_r.returncode != 0 or target_r.returncode != 0:
        return done("MAIN CHECKOUT NOT CHECKED: %s" % (behind_r.stderr or target_r.stderr).strip()[:200], 2)
    target, behind = target_r.stdout.strip(), int(behind_r.stdout.strip() or 0)
    if behind == 0:
        return done("MAIN CHECKOUT CURRENT: %s is at origin/main" % (branch or "detached HEAD"), 0)
    age = behind_age_hours(repo)
    stale = ("MAIN CHECKOUT STALE: %s is %d commit(s) behind origin/main, the oldest merged %s hours ago; this run "
             "works on the OLD code. " % (branch or "detached HEAD", behind, age))

    def refuse(why, rc=1):
        return done(stale + why, rc, behind, age)

    if branch != MAIN_BRANCH:
        return refuse("REFUSED: it is on %s, not %s; only that branch is moved here"
                      % ("a detached HEAD" if not branch else "`%s`" % branch, MAIN_BRANCH))
    busy_op = in_progress(repo)
    if busy_op:
        return refuse("REFUSED: a git operation is in progress (%s); a person finishes it first" % ", ".join(busy_op))
    if git(repo, "merge-base", "--is-ancestor", "HEAD", target).returncode != 0:
        return refuse("REFUSED: it holds work origin/main does not (HEAD is not an ancestor of origin/main, a "
                      "local merge included); a person moves it first")
    dirty = [l for l in git(repo, "status", "--porcelain", "--untracked-files=no").stdout.splitlines() if l.strip()]
    if dirty:
        return refuse("REFUSED: %d tracked file(s) hold uncommitted work, and an unattended refresh never touches "
                      "that: %s%s" % (len(dirty), ", ".join(l[3:] for l in dirty[:5]), " ..." if len(dirty) > 5 else ""))
    adding = [l for l in git(repo, "diff", "--no-renames", "--name-only", "--diff-filter=A", "HEAD", target)
              .stdout.splitlines() if l]
    there = [a for a in adding if os.path.lexists(os.path.join(repo, a))]
    if there:
        return refuse("REFUSED: %d file(s) origin/main adds already exist here (untracked or ignored), and a "
                      "fast-forward would overwrite them: %s" % (len(there), ", ".join(there[:5])))
    try:
        busy = (hooks.get("runs_in_flight") or runs_in_flight)(repo)
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as ex:
        return refuse("DEFERRED: could not tell what else is running (%s), so nothing was moved" % ex)
    if busy:
        return refuse("DEFERRED: %d other run(s) are working from this checkout, and a refresh is never made under "
                      "them; the next run's start tries again: %s"
                      % (len(busy), "; ".join("pid %d %s" % (p, c[:80]) for p, c in busy[:3])))
    m = git(repo, "merge", "--ff-only", "--quiet", target)
    if m.returncode != 0:
        return refuse("REFUSED: the fast-forward would not apply (a commit landed here after the checks?): %s"
                      % (m.stderr or m.stdout).strip()[:300])
    if git(repo, "rev-parse", "HEAD").stdout.strip() != target:
        return refuse("REFUSED: after the fast-forward HEAD is not the commit checked; look before the next run")
    return done("MAIN CHECKOUT REFRESHED: %s moved forward %d commit(s) to origin/main before this run"
                % (branch, behind), 0)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--at-start", action="store_true", help="the unattended runs' refresh: never under another run, never over uncommitted work")
    ap.add_argument("--repo", default=REPO)
    ap.add_argument("--no-fetch", action="store_true", help="tests only")
    a = ap.parse_args(argv)

    if a.at_start:
        return at_start(a.repo, a.no_fetch)

    if not a.no_fetch:
        f = git(a.repo, "fetch", "origin", "--quiet")
        if f.returncode != 0:
            print(f"CANNOT TELL: git fetch failed: {f.stderr.strip()[:200]}")
            return 2

    branch = git(a.repo, "branch", "--show-current").stdout.strip()
    behind_r = git(a.repo, "rev-list", "--count", "HEAD..origin/main")
    if behind_r.returncode != 0:
        print(f"CANNOT TELL: {behind_r.stderr.strip()[:200]}")
        return 2
    behind = int(behind_r.stdout.strip() or 0)
    if behind == 0:
        print(f"CURRENT: {branch or 'detached HEAD'} is at origin/main")
        return 0

    if branch == "main":
        print(f"REFUSED: the main checkout is on `main`, {behind} behind; "
              "main belongs to the content-engine-runtime worktree")
        return 1

    unique = [l for l in git(a.repo, "cherry", "origin/main", "HEAD").stdout.splitlines()
              if l.startswith("+")]
    if unique:
        print(f"REFUSED: {branch or 'detached HEAD'} is {behind} behind origin/main but holds "
              f"{len(unique)} commit(s) not on origin/main; move them to a branch first")
        return 1

    if a.check:
        dupes = duplicate_untracked(a.repo)
        extra = (f"; {len(dupes)} untracked file(s) are byte-identical to origin/main and would be cleared: "
                 + ", ".join(dupes)) if dupes else ""
        mirrored = duplicate_tracked(a.repo)
        extra += (f"; {len(mirrored)} tracked file(s) are edited to origin/main's exact bytes and would be "
                  "restored: " + ", ".join(mirrored)) if mirrored else ""
        print(f"STALE: {branch or 'detached HEAD'} is {behind} commits behind origin/main (--check, not moved){extra}")
        return 1

    dupes = duplicate_untracked(a.repo)
    if dupes:
        for path in dupes:
            os.remove(os.path.join(a.repo, path))
        print("CLEARED %d untracked file(s) already byte-identical to origin/main: %s"
              % (len(dupes), ", ".join(dupes)))

    mirrored = duplicate_tracked(a.repo)
    if mirrored:
        c = git(a.repo, "checkout", "--", *mirrored)
        if c.returncode != 0:
            print(f"REFUSED: {behind} behind, and the mirrored edit could not be restored: "
                  f"{c.stderr.strip()[:300]}")
            return 1
        print("RESTORED %d tracked file(s) already edited to origin/main's exact bytes: %s"
              % (len(mirrored), ", ".join(mirrored)))

    r = git(a.repo, "reset", "--keep", "origin/main")
    if r.returncode != 0:
        print(f"REFUSED: {behind} behind, and git reset --keep would overwrite uncommitted "
              f"edits: {r.stderr.strip()[:300]}")
        return 1
    print(f"REFRESHED: {branch or 'detached HEAD'} moved forward {behind} commits to origin/main")
    return 0


if __name__ == "__main__":
    sys.exit(main())
