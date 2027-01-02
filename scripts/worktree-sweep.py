#!/usr/bin/env python3
"""worktree-sweep.py: remove merged workspaces, found by the branch they HOLD.

    worktree-sweep.py branch <branch>    the workspace of a branch the caller just saw merge
    worktree-sweep.py sweep [--dry-run]  every workspace whose work is proven landed

WHY (approved build rec59mnNSwe91VJtE, finding 20261128-build-lane-1484). Both merge paths
already tore a workspace down, and merged ones still piled up in .claude/worktrees. They
guessed the folder from the branch name, and the two often differ: folder
queue-fixes-2026-11-10 held fix/queue-fixes-2026-11-10-protected, and folder
queue-fixes-2026-10-14 held pr763-fix. Git knows which folder holds which branch, so this
asks git.

THE TRAP a sweep has to avoid: a workspace made a minute ago has no commits, so worktree.sh
reads it as landed (nothing in it differs from main). `sweep` therefore needs its own proof
first: a merged pull request on exactly the commit the workspace holds, or a commit that came
into main through a merge. `branch` skips that proof because its caller has just seen the
merge.

Removal is only ever `worktree.sh done`, which refuses uncommitted, unpushed and unlanded
work. Its refusal is reported and never overridden.
"""
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# content-engine-runtime is on main on purpose: two launchd jobs run from it, and removing it
# breaks both with no error. away-1 and away-2 are kept for Kevin's remote sessions.
PINNED_FOLDERS = ("content-engine-runtime", "away-1", "away-2", "main-checkout")
PINNED_BRANCHES = ("main", "chore/away-1", "chore/away-2", "chore/main-checkout",
                   "content-engine-runtime")

# Git-ignored things any test run remakes. Anything else git ignores (a private playbook, a local
# settings file) exists nowhere else, worktree.sh cannot see it, and it would go with the folder.
REMADE = ("node_modules", "test-results", "playwright-report", "__pycache__", ".DS_Store")


def sh(args, cwd=None, timeout=120):
    """Run a command. A command that cannot run or times out reads as a failure, never a crash."""
    try:
        return subprocess.run(args, cwd=cwd or REPO, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e:
        return subprocess.CompletedProcess(args, 127, "", "%s: %s" % (type(e).__name__, e))


def tail(result):
    """The last thing a command said, for a reason line."""
    said = (result.stderr or "").strip() or (result.stdout or "").strip()
    return " ".join(said.split())[-300:]


def workspaces():
    """(main checkout path, [{path, folder, branch, head}]) for the folders under .claude/worktrees.
    BRANCH is "" on a detached HEAD. Raises when git cannot list them: that is a broken tool."""
    r = sh(["git", "worktree", "list", "--porcelain"])
    if r.returncode != 0:
        raise RuntimeError("git worktree list failed: %s" % tail(r))
    entries = []
    for line in r.stdout.splitlines():
        if line.startswith("worktree "):
            entries.append({"path": line[len("worktree "):], "branch": "", "head": ""})
        elif line.startswith("HEAD ") and entries:
            entries[-1]["head"] = line[len("HEAD "):]
        elif line.startswith("branch refs/heads/") and entries:
            entries[-1]["branch"] = line[len("branch refs/heads/"):]
    if not entries:
        raise RuntimeError("git worktree list named no checkout at all")
    main_root = entries[0]["path"]                       # git always lists the main checkout first
    home = os.path.join(main_root, ".claude", "worktrees")
    ours = []
    for e in entries[1:]:
        if os.path.dirname(e["path"]) == home:
            ours.append(dict(e, folder=os.path.basename(e["path"])))
    return main_root, ours


def pinned(folder, branch):
    return folder in PINNED_FOLDERS or branch in PINNED_BRANCHES


def remove(main_root, folder):
    """worktree.sh done, as it is. Returns (removed, what it said)."""
    r = sh(["bash", os.path.join(REPO, "scripts", "worktree.sh"), "done", folder],
           cwd=main_root, timeout=300)
    return r.returncode == 0, tail(r)


# ─── proof that the work landed ───────────────────────────────────────────

def _pull_requests(args):
    """(list, None), or (None, why) when GitHub could not be read. Never a guess."""
    r = sh(["gh"] + args)
    if r.returncode != 0:
        return None, tail(r) or "gh failed"
    try:
        rows = json.loads(r.stdout)
    except ValueError:
        return None, "gh gave an answer that is not JSON"
    if not isinstance(rows, list):
        return None, "gh gave an answer that is not a list"
    return rows, None


def landed_proof(ws):
    """("landed" | "kept" | "NOT CHECKED", why) for one workspace."""
    head, branch = ws["head"], ws["branch"]
    seen = ""
    if branch:
        rows, err = _pull_requests(["pr", "list", "--state", "all", "--head", branch,
                                    "--json", "number,state,headRefOid"])
        if err:
            return "NOT CHECKED", "GitHub could not be read: %s" % err
        still_open = [p for p in rows if p.get("state") == "OPEN"]
        if still_open:
            return "kept", "PR #%s is still open" % still_open[0].get("number")
        for p in rows:
            if p.get("state") == "MERGED" and p.get("headRefOid") == head:
                return "landed", "PR #%s merged on this exact commit" % p.get("number")
        if rows:
            seen = "; PR #%s was %s" % (rows[0].get("number"),
                                        "merged on a different commit" if rows[0].get("state") == "MERGED"
                                        else "closed without merging")
    # A detached HEAD, or a local branch named differently from the pull request's (pr763-fix):
    # ask by the commit instead.
    rows, err = _pull_requests(["api", "repos/{owner}/{repo}/commits/%s/pulls" % head])
    if err and "No commit found" not in err:             # GitHub not knowing the commit IS an answer
        return "NOT CHECKED", "GitHub could not be read: %s" % err
    here = [p for p in rows or [] if (p.get("head") or {}).get("sha") == head]
    still_open = [p for p in here if p.get("state") == "open"]
    if still_open:
        return "kept", "PR #%s is still open" % still_open[0].get("number")
    for p in here:
        if p.get("merged_at"):
            return "landed", "PR #%s merged on this exact commit" % p.get("number")
    if sh(["git", "merge-base", "--is-ancestor", head, "origin/main"]).returncode == 0:
        # A brand-new workspace also sits on a commit of main. Only a commit that came in
        # through a merge is OFF main's own first-parent line, and only that proves work landed.
        line = sh(["git", "rev-list", "--first-parent", "origin/main"])
        if line.returncode != 0:
            return "NOT CHECKED", "git could not read main's history: %s" % tail(line)
        if head not in line.stdout.split():
            return "landed", "its commit came into main through a merge"
        return "kept", "it holds no work of its own yet, so it may be a new session's"
    return "kept", "no merged pull request on its commit" + seen


def judge(ws):
    """The verdict on one workspace before anything is removed."""
    if pinned(ws["folder"], ws["branch"]):
        return "kept", "pinned, never removed"
    status = sh(["git", "status", "--porcelain"], cwd=ws["path"])
    if status.returncode != 0:
        return "NOT CHECKED", "git status failed: %s" % tail(status)
    if status.stdout.strip():
        return "kept", "%d uncommitted file(s)" % len(status.stdout.strip().splitlines())
    private = only_copies(ws)
    if private is None:
        return "NOT CHECKED", "git could not list its ignored files"
    verdict, why = landed_proof(ws)
    if verdict == "landed" and private:
        return "kept", "%s, but git-ignored files live only here: %s" % (why, ", ".join(private[:8]))
    return verdict, why


def only_copies(ws):
    """Git-ignored files here that nothing remakes, or None when git could not say."""
    r = sh(["git", "status", "--porcelain", "--ignored"], cwd=ws["path"])
    if r.returncode != 0:
        return None
    names = [line[3:] for line in r.stdout.splitlines() if line.startswith("!! ")]
    return [n for n in names if os.path.basename(n.rstrip("/")) not in REMADE]


# ─── the two commands ─────────────────────────────────────────────────────

def cmd_branch(branch):
    out = {"branch": branch}
    if not branch or pinned("", branch):
        out["skipped"] = "never torn down: %s" % (branch or "no branch name")
    else:
        main_root, ours = workspaces()
        held = [w for w in ours if w["branch"] == branch]
        if not held:
            out["skipped"] = "no workspace"
        elif pinned(held[0]["folder"], branch):
            out["folder"] = held[0]["folder"]
            out["skipped"] = "never torn down: %s" % held[0]["folder"]
        else:
            out["folder"] = held[0]["folder"]
            out["removed"], out["say"] = remove(main_root, held[0]["folder"])
    print(json.dumps(out))
    return 0


def cmd_sweep(dry_run):
    main_root, ours = workspaces()
    fetched = sh(["git", "fetch", "-q", "origin", "main"], cwd=main_root)
    if fetched.returncode != 0:
        print("NOTE: could not fetch main (%s). Judging on the last copy, which can only keep more."
              % tail(fetched))
    # Reads run side by side; removals run one at a time, because each one writes to .git.
    with ThreadPoolExecutor(max_workers=6) as pool:
        verdicts = list(pool.map(judge, ours))
    counts = {}
    for ws, (verdict, why) in zip(ours, verdicts):
        if verdict == "landed":
            if dry_run:
                verdict, why = "WOULD REMOVE", why + ", if worktree.sh agrees"
            else:
                gone, said = remove(main_root, ws["folder"])
                verdict = "removed" if gone else "kept"
                if not gone:
                    why = "%s, but worktree.sh refused: %s" % (why, said)
        counts[verdict] = counts.get(verdict, 0) + 1
        print("%-12s %s [%s]: %s" % (verdict, ws["folder"], ws["branch"] or "detached", why))
    print("SWEEP%s: %d workspaces; %s" % (
        " (dry run)" if dry_run else "", len(ours),
        ", ".join("%d %s" % (n, k) for k, n in sorted(counts.items())) or "nothing to judge"))
    return 0


def main(argv):
    if len(argv) == 2 and argv[0] == "branch":
        return cmd_branch(argv[1].strip())
    if argv and argv[0] == "sweep" and argv[1:] in ([], ["--dry-run"]):
        return cmd_sweep(bool(argv[1:]))
    print("usage: worktree-sweep.py branch <branch> | sweep [--dry-run]", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
