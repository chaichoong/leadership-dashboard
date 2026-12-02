#!/usr/bin/env python3
"""Find a command-line tool the way an unattended run cannot: by its usual absolute locations.

WHY THIS EXISTS (finding 20261128-agent-dispatch-1483, 2 Dec 2026)
------------------------------------------------------------------
launchd starts every job with PATH=/usr/bin:/bin:/usr/sbin:/sbin. `gh` lives in ~/tools/bin on the Mac mini,
so on 28 Nov 2026 `fixer-merge.py merge --pr 1026` died at its first `gh pr diff` with FileNotFoundError,
before it decided anything, and raised no card. Eleven scripts call `gh` by its bare name; this module is
the one place that turns that name into a path, so a missing PATH entry can never stop a merge again, and a
`gh` that is truly absent fails with one plain sentence instead of a traceback.

Same shape as the node fix in agent-tools.sh (25 Sep 2026) and key-register.py's own `_tool` (PR #799).

Usage, inside a script's own subprocess helper:
    import tool_path
    subprocess.run(tool_path.argv(["gh", "pr", "view", "1"]), ...)
`argv` leaves any command it does not know alone, so a helper can pass every call through it.
"""

import os
import shutil
import sys

# The places each tool is installed on Kevin's Macs, in the order they are tried AFTER the PATH.
# ~/tools/bin is where gh is on the Mac mini (read 2 Dec 2026: /Users/<user>/tools/bin/gh, nothing in
# /opt/homebrew/bin or /usr/local/bin). The Homebrew folders cover a reinstall on either chip.
KNOWN_TOOLS = {
    "gh": ("~/tools/bin/gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"),
}


class ToolMissing(FileNotFoundError):
    """A tool found neither on PATH nor at any known location. A FileNotFoundError, so a caller that already
    handles "cannot run the command" (`except OSError`) still does; its message is one plain sentence."""

    def __str__(self):
        return self.args[0] if self.args else "tool not found"


def find(name, path=None):
    """The absolute path to NAME: the PATH first (`path` overrides os.environ's), then its known locations.
    None when it is in neither."""
    hit = shutil.which(name, path=path)
    if hit:
        return os.path.abspath(hit)
    for cand in KNOWN_TOOLS.get(name, ()):
        cand = os.path.expanduser(cand)
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return None


def require(name, path=None):
    """The absolute path to NAME, or ToolMissing saying where it was looked for."""
    hit = find(name, path=path)
    if hit:
        return hit
    places = [os.path.expanduser(c) for c in KNOWN_TOOLS.get(name, ())]
    found = [c for c in places if os.path.isfile(c)]
    if found:
        # It is there but cannot be run: say that, not "not installed", or someone reinstalls a tool that is fine.
        raise ToolMissing(f"{name} is at {found[0]} but is not executable by this run (check its permissions); "
                          "nothing was run.")
    where = ", ".join(places or ["(no known locations)"])
    raise ToolMissing(f"{name} is not installed where this run can find it: not on PATH "
                      f"({path if path is not None else os.environ.get('PATH', '')}) and not at {where}. "
                      f"Install it there or add its folder to the job's PATH; nothing was run.")


def argv(args, env=None):
    """ARGS with a known tool's bare name (args[0]) replaced by its absolute path. Any other command, or one
    already given as a path, is returned unchanged. `env`, when the caller passes one to subprocess, is the
    PATH that is searched first, as subprocess itself would."""
    args = list(args)
    if args and args[0] in KNOWN_TOOLS:
        path = (env or {}).get("PATH") if env is not None else None
        args[0] = require(args[0], path=path)
    return args


def main_guard(fn):
    """Run a script's main(); a missing tool ends it with its plain sentence and exit 2, never a traceback."""
    try:
        return fn()
    except ToolMissing as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    # `python3 scripts/tool_path.py gh` prints where gh is, or why it is not found (exit 2).
    try:
        for n in sys.argv[1:] or ["gh"]:
            print(require(n))
    except ToolMissing as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(2)
