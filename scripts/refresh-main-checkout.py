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
Nothing called this script on a clock. The main checkout moved only when a person's session refreshed it, so the
30-minute hand-back poll, the slots and the 10-minute estate-status ran yesterday's code: on 29 Nov 2026 two
approved jobs met a checkout 3 commits behind, the command each needed had merged but was not on disk, and the
run could not refresh it. Finding 20261104-agent-dispatch-1193 left this open because the two places to put a
refresh each carried a hazard. scripts/agent-tools.sh, which every agent runner sources before claude starts,
now calls `--at-start`, which answers both:
  * "a reset under the running runner's own bash corrupts it": git never rewrites a file in place. It removes
    the old file and writes a new one, so a bash that has the old file open keeps reading the old bytes to the
    end (proved by tests/main-checkout-at-start.test.js on a real repo, not assumed). The runner finishes as it
    began; only the claude run it starts afterwards sees the new code.
  * "a refresh lands mid-run of whatever else is going": --at-start refuses while ANY other process runs a
    script from this checkout by its path (every launchd job and runner is started that way; their children,
    claude and the python it calls, live under them), and while any tracked file holds an uncommitted edit or
    a staged change (it never touches uncommitted work: no clearing of duplicates, no restores, nothing). A
    refusal is printed on one MAIN CHECKOUT STALE line with how far behind and why, and the next run's start
    tries again, so a busy minute costs minutes, not days.
Exit for --at-start: 0 current or refreshed, 1 refused or deferred (said why), 2 could not tell.

Exit: 0 current or refreshed, 1 refused (report it; the scripts that follow
run on stale code), 2 could not tell (fetch or git failed).
"""

import argparse
import os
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


def runs_in_flight(repo, me=None, ps_text=None):
    """Other processes running a script from this checkout by its path, as (pid, command). The caller and its
    ancestors (the runner that sourced agent-tools.sh, run-job.sh, launchd's own chain) are left out, because a
    run never waits for itself. A worktree under .claude/worktrees is another checkout and does not count."""
    if ps_text is None:
        r = subprocess.run(["ps", "-axo", "pid=,ppid=,command="], capture_output=True, text=True, timeout=30)
        if r.returncode != 0:
            raise RuntimeError("ps failed: %s" % (r.stderr or "").strip()[:200])
        ps_text = r.stdout
    procs = {}
    for line in ps_text.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) == 3 and parts[0].isdigit() and parts[1].isdigit():
            procs[int(parts[0])] = (int(parts[1]), parts[2])
    mine, pid = set(), me if me is not None else os.getpid()
    while pid and pid not in mine:
        mine.add(pid)
        pid = procs.get(pid, (0, ""))[0]
    marker = os.path.join(os.path.realpath(repo), "scripts") + os.sep
    plain = os.path.join(repo, "scripts") + os.sep
    # job-queue.py itself is left out: a job WAITING for the lock is that process alone and runs nothing from the
    # checkout yet (a long render can keep one waiting for hours), and a job that HAS started shows as its child,
    # whose command (run-job.sh ... <checkout>/scripts/<runner>) is caught here on its own.
    queue = ("%sjob-queue.py" % marker, "%sjob-queue.py" % plain)
    return [(p, cmd) for p, (_pp, cmd) in sorted(procs.items())
            if p not in mine and (marker in cmd or plain in cmd)
            and not any(cmd.split(None, 2)[1:2] == [q] or cmd.startswith(q) for q in queue)]


def behind_age_hours(repo):
    """How long origin/main has held a commit this checkout lacks: the oldest such commit's commit time."""
    r = git(repo, "log", "--reverse", "--format=%ct", "HEAD..origin/main")
    stamps = [int(x) for x in r.stdout.split() if x.isdigit()]
    return round((time.time() - stamps[0]) / 3600, 1) if stamps else 0.0


def at_start(repo, no_fetch=False):
    """The refresh every unattended run makes before it starts (see AT THE START OF A RUN in the header)."""
    if not no_fetch:
        try:
            f = subprocess.run(["git", "fetch", "origin", "--quiet"], cwd=repo, capture_output=True, text=True,
                               timeout=90)
        except subprocess.TimeoutExpired:
            print("MAIN CHECKOUT NOT CHECKED: git fetch took over 90 seconds; this run uses the code on disk")
            return 2
        if f.returncode != 0:
            print(f"MAIN CHECKOUT NOT CHECKED: git fetch failed: {f.stderr.strip()[:200]}")
            return 2
    branch = git(repo, "branch", "--show-current").stdout.strip() or "detached HEAD"
    behind_r = git(repo, "rev-list", "--count", "HEAD..origin/main")
    if behind_r.returncode != 0:
        print(f"MAIN CHECKOUT NOT CHECKED: {behind_r.stderr.strip()[:200]}")
        return 2
    behind = int(behind_r.stdout.strip() or 0)
    if behind == 0:
        print(f"MAIN CHECKOUT CURRENT: {branch} is at origin/main")
        return 0
    stale = (f"MAIN CHECKOUT STALE: {branch} is {behind} commit(s) behind origin/main, the oldest merged "
             f"{behind_age_hours(repo)} hours ago; this run works on the OLD code. ")
    if branch == "main":
        print(stale + "REFUSED: it is on `main`, which belongs to the content-engine-runtime worktree")
        return 1
    unique = [l for l in git(repo, "cherry", "origin/main", "HEAD").stdout.splitlines() if l.startswith("+")]
    if unique:
        print(stale + f"REFUSED: it holds {len(unique)} commit(s) not on origin/main; a person moves them first")
        return 1
    dirty = [l for l in git(repo, "status", "--porcelain", "--untracked-files=no").stdout.splitlines() if l.strip()]
    if dirty:
        print(stale + f"REFUSED: {len(dirty)} tracked file(s) hold uncommitted work, and an unattended refresh "
              "never touches that: " + ", ".join(l[3:] for l in dirty[:5]) + (" ..." if len(dirty) > 5 else ""))
        return 1
    try:
        busy = runs_in_flight(repo)
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as ex:
        print(stale + f"DEFERRED: could not tell what else is running ({ex}), so nothing was moved")
        return 1
    if busy:
        print(stale + f"DEFERRED: {len(busy)} other run(s) are working from this checkout, and a refresh is "
              "never made under them; the next run's start tries again: "
              + "; ".join("pid %d %s" % (p, c[:80]) for p, c in busy[:3]))
        return 1
    r = git(repo, "reset", "--keep", "origin/main")
    if r.returncode != 0:
        print(stale + f"REFUSED: git reset --keep would not move it: {r.stderr.strip()[:300]}")
        return 1
    print(f"MAIN CHECKOUT REFRESHED: {branch} moved forward {behind} commit(s) to origin/main before this run")
    return 0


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
