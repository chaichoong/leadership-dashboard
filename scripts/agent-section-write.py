#!/usr/bin/env python3
"""The robots' door for adding ONE approved section to an agent file in ~/.claude/agents/.

WHY THIS EXISTS (approved build recCigVR9IC5dh1Sh, Kevin, 20 Nov 2026).
An unattended build slot cannot Edit anything under ~/.claude/: the permission system refuses those
paths as sensitive files. That is how approved ESTATE.md edits were lost on 11 and 20 Oct 2026, and
the estate's answer was scripts/estate-write.py, a named script run with the python3 the robots
already hold. This is the same kind of door for an agent's own instruction file, and it can only ADD:

  * one "## " section whose heading ends in a dated ruling in brackets, e.g. "(Kevin, 20 Nov 2026)";
  * placed just before the next "## " heading after an exact anchor line, which must sit above
    "## Lessons" and above the binding-rules block (neither is ever touched);
  * never into ESTATE.md, GUARDRAILS.md or BINDING-RULES.md (each has its own door or owner);
  * only when --approved-on names a task carrying the marks of a real approval
    (approval_evidence.approval_evidence_problem);
  * never a result that drops any line of the old file.

Every write keeps the previous file under ~/knowledge-os/logs/agent-files/ and appends one JSON line to
its write.log. A run is done only when it prints "written: <path>".

Usage:
    agent-section-write.py --agent SLUG --after "EXACT HEADING LINE" --from SECTION.md --approved-on recX
    agent-section-write.py ... --check          # say what would happen, write nothing
    agent-section-write.py --selftest

Exit: 0 written (or already present, or the check passed), 1 refused with the reason, 2 could not read.
Tests: OD_AGENTS_DIR points the door at a test folder; only then may OD_TASK_JSON stand in for the
Airtable read, and never for a file that resolves inside the real ~/.claude (read from the account,
not $HOME). OD_TASK_JSON anywhere else is refused (exit 2), never silently ignored.
"""

import argparse
import datetime as dt
import json
import os
import pwd
import re
import shutil
import sys
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from approval_evidence import approval_evidence_problem  # noqa: E402

HOME = os.path.expanduser("~")
TEST_DIR = os.environ.get("OD_AGENTS_DIR")
# The real ~/.claude, from the account database, NOT from $HOME: a forger can set HOME as easily as
# OD_AGENTS_DIR. The test stub (OD_TASK_JSON) is never honoured for a file that resolves inside it
# (second reviewer, PR #1112, 18 Dec 2026: the stub was taken whenever OD_AGENTS_DIR was set, so
# OD_AGENTS_DIR=~/.claude/agents plus a forged stub wrote a real agent file with no approval read).
REAL_CLAUDE = os.path.realpath(os.path.join(pwd.getpwuid(os.getuid()).pw_dir, ".claude"))
AGENTS_DIR = TEST_DIR or os.path.join(HOME, ".claude/agents")
BACKUPS = os.path.join(HOME, "knowledge-os/logs/agent-files")
REFUSED_FILES = {"ESTATE.md", "GUARDRAILS.md", "BINDING-RULES.md"}
BINDING_START = "<!-- BINDING RULES: BLOCK START -->"
BINDING_MARK = "BINDING RULES:"
LESSONS_RE = re.compile(r"^## Lessons", re.M)
HEADING_RE = re.compile(r"^## .+\((?:Kevin|[A-Z][a-z]+)[^()]*\b\d{1,2} [A-Z][a-z]{2,8} \d{4}\)\s*$")
CARD_RE = re.compile(r"^rec[A-Za-z0-9]{14}$")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
BASE = "appnqjDpqDniH3IRl"
TASKS = "tblqB8b22hKBL4PF1"
PAT_PATH = os.path.expanduser("~/.config/od/airtable_pat")


class CannotRead(Exception):
    pass


def stub_allowed(target, real_claude=None):
    """True only for a test run: OD_AGENTS_DIR set, and the target file (symlinks followed) is not
    inside the real ~/.claude."""
    real = real_claude or REAL_CLAUDE
    if not TEST_DIR:
        return False
    t = os.path.realpath(target)
    return t != real and not t.startswith(real.rstrip(os.sep) + os.sep)


def read_task(card, target):
    """(fields keyed by field id, createdTime). Raises CannotRead on any failure."""
    stub = os.environ.get("OD_TASK_JSON")
    if stub and not stub_allowed(target):
        raise CannotRead("OD_TASK_JSON stands in for the Airtable read only in a test folder outside "
                         "~/.claude; refused for %s" % target)
    if stub:
        try:
            with open(stub) as fh:
                d = json.load(fh)
        except (OSError, ValueError) as e:
            raise CannotRead("task stub unreadable (%s)" % e)
        return d.get("fields") or {}, d.get("createdTime") or ""
    try:
        with open(PAT_PATH) as fh:
            pat = fh.read().strip()
        url = "https://api.airtable.com/v0/%s/%s/%s?returnFieldsByFieldId=true" % (BASE, TASKS, card)
        req = urllib.request.Request(url, headers={"Authorization": "Bearer " + pat})
        with urllib.request.urlopen(req, timeout=60) as r:
            d = json.loads(r.read())
    except (OSError, ValueError, urllib.error.URLError) as e:
        # Never echo headers: they carry the PAT.
        raise CannotRead("task %s could not be read (%s)" % (card, str(e)[:200]))
    if not isinstance(d.get("fields"), dict):
        raise CannotRead("task %s read returned no fields" % card)
    return d["fields"], d.get("createdTime") or ""


def section_problems(section):
    lines = section.strip("\n").splitlines()
    bad = []
    if not lines or not HEADING_RE.match(lines[0]):
        bad.append("the section must open with one '## ' heading ending in a dated ruling in brackets, "
                   "e.g. '(Kevin, 20 Nov 2026)'")
    if any(l.startswith("## ") for l in lines[1:]):
        bad.append("the section holds more than one '## ' heading")
    if BINDING_MARK in section:
        bad.append("the section holds a binding-rules marker")
    if LESSONS_RE.search(section):
        bad.append("the section holds a '## Lessons' heading")
    return bad


def place(old, anchor, section):
    """(new text, None) or (None, refusal) or (old, 'already present')."""
    lines = old.splitlines()
    heading = section.strip("\n").splitlines()[0]
    body = section.strip("\n")
    if heading in lines:
        i = lines.index(heading)
        j = next((k for k in range(i + 1, len(lines)) if lines[k].startswith("## ") or
                  lines[k].startswith(BINDING_START)), len(lines))
        have = "\n".join(lines[i:j]).strip("\n")
        if have == body:
            return old, "already present"
        return None, "the heading %r is already in the file with different text" % heading
    hits = [i for i, l in enumerate(lines) if l == anchor]
    if len(hits) != 1:
        return None, "--after must match exactly one whole line; it matches %d" % len(hits)
    at = hits[0]
    lessons = next((i for i, l in enumerate(lines) if LESSONS_RE.match(l)), len(lines))
    binding = next((i for i, l in enumerate(lines) if l.startswith(BINDING_START)), len(lines))
    if at >= lessons or at >= binding:
        return None, "--after sits below '## Lessons' or the binding-rules block"
    nxt = next((k for k in range(at + 1, len(lines)) if lines[k].startswith("## ") or
                lines[k].startswith(BINDING_START)), len(lines))
    new_lines = lines[:nxt]
    while new_lines and new_lines[-1] == "":
        new_lines.pop()
    new_lines += [""] + body.splitlines() + [""] + lines[nxt:]
    new = "\n".join(new_lines) + ("\n" if old.endswith("\n") else "")
    return new, None


def drops_a_line(old, new):
    from collections import Counter
    o, n = Counter(old.splitlines()), Counter(new.splitlines())
    return any(n[k] < v for k, v in o.items())


def write(slug, anchor, section, card, check=False, agents_dir=None, backups=BACKUPS, now=None):
    """(exit code, message)."""
    agents_dir = agents_dir or AGENTS_DIR
    now = now or dt.datetime.now(dt.timezone.utc)
    if not SLUG_RE.match(slug or "") or ".." in slug or "/" in slug:
        return 1, "refused: %r is not an agent slug" % slug
    name = slug + ".md"
    if name in REFUSED_FILES or slug.upper() + ".md" in REFUSED_FILES:
        return 1, "refused: %s has its own door or owner" % name
    path = os.path.join(agents_dir, name)
    if not os.path.isfile(path):
        return 1, "refused: no agent file %s" % path.replace(HOME, "~")
    bad = section_problems(section)
    if bad:
        return 1, "refused: " + "; ".join(bad)
    if not CARD_RE.match(card or ""):
        return 1, "refused: --approved-on must be the Airtable record id of the approved card"
    try:
        old = open(path, encoding="utf-8").read()
    except OSError as e:
        return 2, "could not read %s (%s)" % (path, e)
    new, why = place(old, anchor, section)
    if why == "already present":
        return 0, "already present: %s holds the section, nothing written" % path.replace(HOME, "~")
    if why:
        return 1, "refused: " + why
    if drops_a_line(old, new):
        return 1, "refused: the result drops a line of the old file; this door only adds"
    try:
        fields, created = read_task(card, path)
    except CannotRead as e:
        return 2, "could not read the approving card: %s" % e
    problem = approval_evidence_problem(fields, created)
    if problem:
        return 1, "refused: card %s carries no real approval (%s)" % (card, problem)
    added = len(new.splitlines()) - len(old.splitlines())
    if check:
        return 0, "would add %d lines to %s" % (added, path.replace(HOME, "~"))
    os.makedirs(backups, exist_ok=True)
    stamp = now.strftime("%Y%m%dT%H%M%SZ")
    kept = os.path.join(backups, "%s-%s.md" % (slug, stamp))
    shutil.copy2(path, kept)
    tmp = path + ".new"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(new)
    os.replace(tmp, path)
    back = open(path, encoding="utf-8").read()
    if section.strip("\n") not in back:
        shutil.copy2(kept, path)
        return 1, "refused: the section did not land; the previous file was restored from %s" % kept
    heading = section.strip("\n").splitlines()[0]
    with open(os.path.join(backups, "write.log"), "a", encoding="utf-8") as fh:
        fh.write(json.dumps({"slug": slug, "heading": heading, "card": card, "time": now.isoformat(),
                             "linesBefore": len(old.splitlines()), "linesAfter": len(back.splitlines())}) + "\n")
    return 0, "written: %s (+%d lines; previous kept at %s)" % (path.replace(HOME, "~"), added,
                                                                kept.replace(HOME, "~"))


def selftest():
    import tempfile
    box = tempfile.mkdtemp()
    page = os.path.join(box, "agent.md")
    open(page, "w").write("# Agent\n\n## One (Kevin, 1 Oct 2026)\ntext\n\n## Two\nmore\n\n## Lessons\n")
    sec = "## New (Kevin, 20 Nov 2026)\nDo the thing.\n"
    new, why = place(open(page).read(), "## One (Kevin, 1 Oct 2026)", sec)
    assert why is None and new.index("## New") < new.index("## Two"), new
    assert not drops_a_line(open(page).read(), new)
    again, why = place(new, "## One (Kevin, 1 Oct 2026)", sec)
    assert why == "already present", why
    assert section_problems("## No date\nx") and not section_problems(sec)
    print("selftest ok")
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--agent")
    p.add_argument("--after", help="the exact heading line the section goes after")
    p.add_argument("--from", dest="src", help="file holding the one section")
    p.add_argument("--approved-on", dest="card", default="")
    p.add_argument("--check", action="store_true")
    p.add_argument("--selftest", action="store_true")
    a = p.parse_args(argv)
    if a.selftest:
        return selftest()
    if not (a.agent and a.after and a.src):
        p.error("--agent, --after and --from are required")
    try:
        section = open(a.src, encoding="utf-8").read()
    except OSError as e:
        print("CANNOT READ %s (%s)" % (a.src, e), file=sys.stderr)
        return 2
    code, msg = write(a.agent, a.after, section, a.card, check=a.check)
    print(msg, file=sys.stderr if code else sys.stdout)
    return code


if __name__ == "__main__":
    sys.exit(main())
