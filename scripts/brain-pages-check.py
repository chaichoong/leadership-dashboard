#!/usr/bin/env python3
"""brain-pages-check.py — is every main brain page checked against live records?

WHY (Kevin, 2 Dec 2026). An audit of the brain vault found every main page over
30 days old with nobody updating it, about half the checkable facts stale, and
two agent files naming a page that does not exist. Nothing errored, because a
page cannot know it is stale. Kevin approved three things: every main page
carries a "checked" date (the NEWEST valid one counts; a nightly job may append
dated entries after it, and a fenced code block is never read),

    Checked against live records: 2 Dec 2026.

(a dated snapshot page carries `Snapshot, not kept current. Marked 2 Dec 2026.`
instead and is exempt from age, but only when it is on SNAPSHOT_PAGES), a check flags any page over 30 days unchecked,
and the Quality Checker gets ONE task to re-check pages that are coming due.

WHICH PAGES. Derived on every run, never from a hand-written register, because a
register goes stale exactly like the pages did:
  (a) every top-level *.md in the vault, and
  (b) every vault-relative page an agent file names: ~/.claude/agents/*.md (not
      backups: names with ".bak" or "-rename"), ~/.claude/skills/*/SKILL.md, and
      the scheduled-task SKILL.md files in ~/.claude and in this repo. A path is
      vault-relative when it starts with one of the vault's own top-level
      folders, read from the vault itself.
Exempt: Decisions/ (a ruling is dated by nature), Daily/ (a dated note),
Archive/ and _system/ (not live pages), Knowledge/frameworks-library.md (a
pipeline writes it), and a path carrying a placeholder (YYYY, <name>).

VERDICTS: MISSING (named, not on disk; the naming file and line are reported),
UNREADABLE, NO CHECK LINE (no line, or a date that does not parse strictly as
`D Mon YYYY`, or a date in the future), OVERDUE (over 30 days), DUE SOON (23 to
30 days), OK, SNAPSHOT.

CONTROL. A vault that cannot be read is its own loud result (exit 2), never
"0 pages, all fine". Fewer than MIN_PAGES pages, or fewer than MIN_SURFACES agent
files read, is the same: a scan that saw almost nothing proves nothing.
A run against the live vault remembers its page count (STATE_FILE); a later run
that finds under 80% of it is the same failure, so a shrinking list is loud.

Exit: 0 clean (DUE SOON included), 1 anything MISSING, UNREADABLE, NO CHECK LINE
or OVERDUE (or a task raise that failed), 2 cannot verify.

Usage:
    python3 scripts/brain-pages-check.py               report; changes nothing
    python3 scripts/brain-pages-check.py --json
    python3 scripts/brain-pages-check.py --raise-task  also raise ONE Quality Checker
                                                        task through the duplicate gate

Daily: called by scripts/agent-estate-drift.py (the wrapped job `estate-drift`),
which counts its reds and raises the task.
"""
import argparse
import datetime as dt
import glob
import importlib.util
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
HOME = os.path.expanduser("~")

MAX_AGE_DAYS = 30
DUE_SOON_DAYS = 23
MIN_PAGES = 10
MIN_SURFACES = 5
QUALITY_CHECKER_FILE = "worker-auditor"   # the gate's --owner resolves the Team Members row
LOG_PAGE = "_system/brain-check-log.md"

# A dated snapshot page is exempt from age ONLY when it is on this list. Any other page
# carrying the snapshot line is NO CHECK LINE, so the line can never be a way out for ever.
SNAPSHOT_PAGES = ("Knowledge/property-business-audit.md",)
# The page count of the last live run. A run that finds under SHRINK_FLOOR of it is a failure:
# a page list that quietly shrank is a scan that quietly went blind.
STATE_FILE = os.path.join(HOME, "knowledge-os", "logs", "brain-pages-check", "state.json")
SHRINK_FLOOR = 0.8

EXEMPT_FOLDERS = ("Decisions", "Daily", "Archive", "_system")
EXEMPT_PAGES = ("Knowledge/frameworks-library.md",)
PLACEHOLDER = re.compile(r"YYYY|<[^>]*>|\{[^}]*\}")

MONTHS = {m: i + 1 for i, m in enumerate(
    ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"))}
DATE_RE = re.compile(r"^(\d{1,2}) (%s) (\d{4})$" % "|".join(MONTHS))
WRAP = " \t*_>"
CHECK_RE = re.compile(r"^Checked against live records:\s*(.*?)\.?$")
SNAP_RE = re.compile(r"^Snapshot, not kept current\. Marked\s*(.*?)\.?$")

MISSING, UNREADABLE, NO_LINE = "MISSING", "UNREADABLE", "NO CHECK LINE"
OVERDUE, DUE_SOON, OK, SNAPSHOT = "OVERDUE", "DUE SOON", "OK", "SNAPSHOT"
RED = (MISSING, UNREADABLE, NO_LINE, OVERDUE)
RECHECK = (NO_LINE, OVERDUE, DUE_SOON)    # what the Quality Checker's task lists


def _estate():
    """scripts/agent-estate-drift.py: the vault path and agent folders live there
    once, so the account address is never retyped here."""
    spec = importlib.util.spec_from_file_location(
        "agent_estate_drift_for_pages", os.path.join(HERE, "agent-estate-drift.py"))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def default_paths():
    e = _estate()
    return {"brain": e.BRAIN, "agents": e.AGENTS, "skills": e.SKILLS,
            "tasks": [e.TASKS, os.path.join(REPO, ".claude", "scheduled-tasks")]}


def fmt(d):
    return "%d %s %d" % (d.day, d.strftime("%b"), d.year)


def parse_date(text):
    """A strict `D Mon YYYY`, or None. Anything looser is not a date."""
    m = DATE_RE.match(text.strip())
    if not m:
        return None
    try:
        return dt.date(int(m.group(3)), MONTHS[m.group(2)], int(m.group(1)))
    except ValueError:
        return None


def check_lines(text):
    """(check dates raw, snapshot dates raw): every whole-line match outside fenced
    code blocks. A nightly job appends dated entries after the check line, so its
    position does not matter."""
    checks, snaps, fenced = [], [], False
    for line in text.splitlines():
        if line.lstrip().startswith(("```", "~~~")):
            fenced = not fenced
            continue
        if fenced:
            continue
        s = line.strip(WRAP)
        m = CHECK_RE.match(s)
        if m:
            checks.append(m.group(1).strip(WRAP + "."))
            continue
        m = SNAP_RE.match(s)
        if m:
            snaps.append(m.group(1).strip(WRAP + "."))
    return checks, snaps


def newest_valid(raws, today):
    """(newest valid date or None, why none was valid). A future date is not valid."""
    dates, why = [], ""
    for raw in raws:
        when = parse_date(raw)
        if when is None:
            why = why or "the date %r does not parse as D Mon YYYY" % raw
        elif when > today:
            why = why or "the date %s is in the future" % fmt(when)
        else:
            dates.append(when)
    return (max(dates) if dates else None), why


def judge(text, today, page=""):
    """(verdict, checked date or None, note) for one page's text. Pure. The NEWEST
    valid check date decides, not the last line: a quoted older line after a fresh
    one must not read OVERDUE."""
    checks, snaps = check_lines(text)
    if snaps and page in SNAPSHOT_PAGES:
        snap, why = newest_valid(snaps, today)
        if snap:
            return SNAPSHOT, snap, "snapshot marked %s" % fmt(snap)
    when, why = newest_valid(checks, today)
    if when is None:
        if why:
            return NO_LINE, None, why
        if snaps:
            return NO_LINE, None, "a snapshot line on a page not on the snapshot list"
        return NO_LINE, None, "no check line"
    age = (today - when).days
    if age > MAX_AGE_DAYS:
        return OVERDUE, when, "checked %s, %d days ago" % (fmt(when), age)
    if age >= DUE_SOON_DAYS:
        return DUE_SOON, when, "checked %s, %d days ago" % (fmt(when), age)
    return OK, when, "checked %s" % fmt(when)


def surfaces(agents, skills, tasks):
    """Every agent file whose page names are read. Backups are skipped."""
    files = [p for p in sorted(glob.glob(os.path.join(agents, "*.md")))
             if ".bak" not in os.path.basename(p) and "-rename" not in os.path.basename(p)]
    files += sorted(glob.glob(os.path.join(skills, "*", "SKILL.md")))
    for t in ([tasks] if isinstance(tasks, str) else tasks):
        files += sorted(glob.glob(os.path.join(t, "*", "SKILL.md")))
    return files


def page_pattern(folders, spaces=False):
    """A path that starts at one of the vault's own top-level folders. With
    spaces=False (outside backticks) a path has no spaces; spaced names are only
    recognised inside backticks, where the agent files write them. A folder
    segment never carries ".md", so two pages on one line stay two pages."""
    alt = "|".join(re.escape(f) for f in sorted(folders, key=len, reverse=True))
    if not spaces:
        seg = r"(?:(?!\.md(?![\w-]))[^\s,/`'\"()\[\]|*])+?"
        return re.compile(r"(?:^|(?<=[\s'\"(\[/]))((?:%s)/(?:%s/)*%s\.md)(?![\w-]|\.\w)"
                          % (alt, seg, seg))
    # A segment never starts with a space or a comma, so a list of folder names
    # ("People/, Knowledge/, x.md") is not read as one long path.
    seg = r"[^\s,/\n`'\"()\[\]|*](?:(?!\.md(?![\w-]))[^/\n`'\"()\[\]|*])*?"
    # A full stop that ends the sentence still ends the path ("Read Knowledge/x.md.").
    return re.compile(r"(?:^|(?<=[\s`'\"(\[/]))((?:%s)/(?:%s/)*%s\.md)(?![\w-]|\.\w)"
                      % (alt, seg, seg))


def exempt(rel):
    return (rel.split("/", 1)[0] in EXEMPT_FOLDERS or rel in EXEMPT_PAGES
            or bool(PLACEHOLDER.search(rel)))


def named_pages(files, folders):
    """({vault-relative page: [(file, line)]}, files read, files unreadable)."""
    plain, spaced = page_pattern(folders), page_pattern(folders, spaces=True)
    named, read, unreadable = {}, 0, []
    for path in files:
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                text = f.read()
        except OSError:
            unreadable.append(path)
            continue
        read += 1
        for n, line in enumerate(text.splitlines(), 1):
            ticked = re.findall(r"`([^`\n]+)`", line)
            outside = re.sub(r"`[^`\n]+`", " ", line)
            found = [m.group(1) for m in plain.finditer(outside)]
            for t in ticked:
                found += [m.group(1) for m in spaced.finditer(t)]
            for rel in found:
                rel = rel.strip()
                if exempt(rel):
                    continue
                named.setdefault(rel, []).append((path, n))
    return named, read, unreadable


def under_test(env=None):
    """True under a test runner: nothing here may then raise a task or write state."""
    env = os.environ if env is None else env
    return bool(env.get("VITEST") or env.get("CI"))


def read_state(path):
    try:
        with open(path) as f:
            return int(json.load(f).get("pages") or 0)
    except (OSError, ValueError, AttributeError, TypeError):
        return 0


def write_state(path, pages, today):
    """Atomic: a temp file, then os.replace (.claude/rules/python-scripts.md)."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w") as f:
        json.dump({"pages": pages, "date": today.isoformat()}, f)
    os.replace(tmp, path)


def run(brain, agents, skills, tasks, today=None, state_path=None):
    """(code, result). Reads only, except the remembered page count at state_path
    (given only for a run against the live vault)."""
    today = today or dt.date.today()
    res = {"vault": brain, "today": today.isoformat(), "pages": [], "counts": {},
           "surfaces_read": 0, "surfaces_unreadable": []}
    try:
        entries = os.listdir(brain)
    except OSError as exc:
        return 2, dict(res, reason="the brain vault could not be read (%s)" % exc)
    folders = [e for e in entries if not e.startswith(".")
               and os.path.isdir(os.path.join(brain, e))]
    top = sorted(e for e in entries if e.endswith(".md") and not e.startswith(".")
                 and os.path.isfile(os.path.join(brain, e)))
    named, read, unreadable = named_pages(surfaces(agents, skills, tasks), folders)
    res["surfaces_read"], res["surfaces_unreadable"] = read, unreadable
    if read < MIN_SURFACES:
        return 2, dict(res, reason="only %d agent file(s) read (expected %d+), so the pages "
                       "they name are unknown" % (read, MIN_SURFACES))
    pages = sorted(set(top) | set(named))
    for rel in pages:
        row = {"page": rel, "namedBy": ["%s:%d" % (p.replace(HOME, "~"), n)
                                        for p, n in named.get(rel, [])]}
        full = os.path.join(brain, rel)
        if not os.path.isfile(full):
            row.update(verdict=MISSING, note="not on disk; named by %s" % ", ".join(row["namedBy"]))
        else:
            try:
                with open(full, encoding="utf-8", errors="replace") as f:
                    text = f.read()
            except OSError as exc:
                row.update(verdict=UNREADABLE, note="could not read: %s" % exc)
            else:
                verdict, when, note = judge(text, today, rel)
                row.update(verdict=verdict, note=note,
                           checked=when.isoformat() if when else None)
        res["pages"].append(row)
    on_disk = sum(1 for r in res["pages"] if r["verdict"] != MISSING)
    for r in res["pages"]:
        res["counts"][r["verdict"]] = res["counts"].get(r["verdict"], 0) + 1
    if on_disk < MIN_PAGES:
        return 2, dict(res, reason="only %d page(s) found in the vault (expected %d+); a scan "
                       "that saw almost nothing is not a pass" % (on_disk, MIN_PAGES))
    if state_path:
        before = read_state(state_path)
        if before and len(pages) < SHRINK_FLOOR * before:
            return 2, dict(res, reason="the page list shrank from %d to %d (under %d%% of the "
                           "most ever seen); a scan that lost pages is not a pass. If the pages "
                           "were removed on purpose, delete %s and run again"
                           % (before, len(pages), SHRINK_FLOOR * 100,
                              state_path.replace(HOME, "~")))
        # The HIGHEST count seen, never a lower one: a list that loses a few pages a
        # run would otherwise walk down under the floor one small step at a time.
        write_state(state_path, max(before, len(pages)), today)
    code = 1 if any(r["verdict"] in RED for r in res["pages"]) else 0
    return code, res


# ─── THE QUALITY CHECKER'S TASK ─────────────────────────────────────────────
# Write-side Task field ids (js/config.js TASK_FIELDS; the same ids
# scripts/create-agent-task.py F and certificate_watch.py TF use).
TF = {"name": "fldgFjGBw6bTKJFCD", "status": "fldx4qCw17UfrKpaN", "due": "fld7XP8w8kbxfETV4",
      "priority": "fldS21RwmwOqt71LI", "desc": "fldRGhBQViKZKtkQ6",
      "estimate": "fld10VzzbiNNgRmIi"}


def recheck_list(res):
    return [r for r in res["pages"] if r["verdict"] in RECHECK]


def due_by(rows, today):
    """The day the first listed page falls over 30 days, never before today."""
    days = [dt.date.fromisoformat(r["checked"]) + dt.timedelta(days=MAX_AGE_DAYS)
            for r in rows if r.get("checked")]
    if len(days) < len(rows):
        return today            # a page with no usable line is due now
    return max(today, min(days))


def task_fields(res, today):
    """The create payload for ONE re-check task, or None when nothing is due. Pure."""
    rows = recheck_list(res)
    if not rows:
        return None
    by = due_by(rows, today)
    listed = "\n".join("- %s (%s: %s)" % (r["page"], r["verdict"], r["note"]) for r in rows)
    desc = (
        "BRAIN CHECK, raised by the daily brain page check (scripts/brain-pages-check.py). "
        "When raised, %d brain page(s) were due to be checked against live records by %s:\n%s\n\n"
        "That list goes stale. Start by running `python3 scripts/brain-pages-check.py` in the "
        "leadership-dashboard repo for the live list, and work EVERY page it prints as DUE SOON, "
        "OVERDUE or NO CHECK LINE. A MISSING page is an agent file naming a page that does not "
        "exist: report it, do not create it. Run it again at the end: done is when it prints "
        "none of those three.\n\n"
        "Method, for each page:\n"
        "1. Read every factual line on the page.\n"
        "2. Check each line against live sources in this order: the master prompt "
        "~/.claude/CLAUDE.md, ~/.claude/agents/ESTATE.md, the memory folder, the vault's newest "
        "Decisions notes, then Airtable (read only).\n"
        "3. Change a line only when a source you read contradicts it. Never guess. A line no "
        "source covers stays as it is.\n"
        "4. Leave every line about Kevin's private legal matter alone.\n"
        "5. Set the page's last line to: Checked against live records: <the day you checked "
        "it, written like %s>.\n"
        "6. Append what you changed, page by page, to the vault file %s.\n\n"
        "Finish with complete and no card. Raise one card only if a question remains that no "
        "record can answer, and put that question on it."
        % (len(rows), fmt(by), listed, fmt(today), LOG_PAGE))
    name = "BRAIN CHECK: %d pages to re-check against live records by %s" % (len(rows), fmt(by))
    return {TF["name"]: name, TF["status"]: "Today", TF["due"]: by.isoformat(),
            TF["priority"]: "Medium", TF["estimate"]: "1 hr", TF["desc"]: desc}


def _gate(fields, flags):
    """(ok, result) from scripts/create-agent-task.py (the duplicate gate). Under a test
    runner it refuses: a test must never reach the real Tasks table (a test once would have)."""
    if under_test():
        return False, {"action": "error",
                       "why": "refused: the real task gate is never called under a test runner"}
    cmd = [sys.executable, os.path.join(HERE, "create-agent-task.py"), "create",
           "--fields-json", json.dumps(fields), "--owner", QUALITY_CHECKER_FILE] + list(flags)
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=240)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return False, {"action": "error", "why": str(exc)[:200]}
    lines = [ln for ln in r.stdout.splitlines() if ln.strip().startswith("{")]
    try:
        out = json.loads(lines[-1]) if lines else {}
    except ValueError:
        out = {}
    if r.returncode != 0:
        out = dict(out, action=out.get("action") or "error", exit=r.returncode,
                   why=(out.get("reason") or r.stderr.strip()[-300:] or "no output"))
    return r.returncode == 0, out


def raise_task(res, today, gate=None):
    """ONE task through the gate. The gate is asked with --dry-run first: when it
    would fold into an open task, that task already carries the job and nothing
    is written (no daily append to its description). Returns a result dict."""
    gate = gate or _gate
    fields = task_fields(res, today)
    if fields is None:
        return {"action": "none", "why": "no page is due"}
    ok, out = gate(fields, ["--dry-run"])
    if not ok:
        return dict(out, ok=False, name=fields[TF["name"]])
    if out.get("action") in ("updated", "exists"):
        return {"ok": True, "action": "open task exists", "taskId": out.get("taskId", ""),
                "name": out.get("matchedName") or fields[TF["name"]]}
    ok, out = gate(fields, [])
    return dict(out, ok=ok, name=fields[TF["name"]])


def report(code, res):
    if code == 2:
        return "BRAIN PAGES: CANNOT VERIFY: %s" % res["reason"]
    lines = []
    for r in res["pages"]:
        if r["verdict"] in (OK, SNAPSHOT):
            continue
        lines.append("%-13s %s  (%s)" % (r["verdict"], r["page"], r["note"]))
    counts = ", ".join("%d %s" % (v, k) for k, v in sorted(res["counts"].items()))
    lines.append("brain pages: %d checked (%s); %d agent files read"
                 % (len(res["pages"]), counts or "none", res["surfaces_read"]))
    return "\n".join(lines)


def default_state(brain, live_brain, env=None):
    """The live state file, but only for a run against the live vault outside a test runner."""
    if os.path.abspath(brain) == os.path.abspath(live_brain) and not under_test(env):
        return STATE_FILE
    return None


def main(argv=None):
    d = default_paths()
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--json", action="store_true")
    p.add_argument("--raise-task", action="store_true")
    p.add_argument("--brain", default=d["brain"])
    p.add_argument("--agents", default=d["agents"])
    p.add_argument("--skills", default=d["skills"])
    p.add_argument("--tasks", action="append", default=None)
    p.add_argument("--today", default=None, help="ISO date to judge ages on (tests)")
    p.add_argument("--state", default=None,
                   help="remembered page count file (default: the live one, live vault only)")
    a = p.parse_args(argv)
    today = dt.date.fromisoformat(a.today) if a.today else dt.date.today()
    state = a.state or default_state(a.brain, d["brain"])
    code, res = run(a.brain, a.agents, a.skills, a.tasks or d["tasks"], today, state)
    if a.raise_task and code != 2:
        res["task"] = raise_task(res, today)
        if res["task"].get("ok") is False:
            code = code or 1
    if a.json:
        print(json.dumps(res, indent=2))
    else:
        print(report(code, res))
        if "task" in res:
            print("task: %s %s" % (res["task"].get("action"), res["task"].get("name", "")))
    return code


if __name__ == "__main__":
    sys.exit(main())
