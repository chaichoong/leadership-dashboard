#!/usr/bin/env python3
"""Agent estate drift: are the CEO, the board and the files they read still current?

Kevin, 7 Sep 2026: "I haven't really been using my CEO at all because I felt that he
is outdated." The audit that day found the CEO's own file was fresh but the door
Kevin talks to him through (the /ceo skill), the four brain files the CEO loads
first, the 09:00 brief worker's prompt, the huddle instructions and eight of the
eleven department heads still carried rules retired between 25 Aug and 7 Sep. On
4 Sep the 09:00 brief handed a credit card payment to Mica, which the 25 Aug
ruling forbids. Nothing errored. A prompt does not know it is stale.

This script is the mechanical half of the fix. Two checks:

1. RETIRED PHRASES. Every file the strategic layer reads or runs on is scanned
   for wording that a dated ruling retired. Each entry says what replaced it, so
   a hit is a one-line fix, never a research job. A "Lessons from Kevin" line is
   exempt (a lesson is archived, never lost, and only with Kevin's approval), and so is a line that quotes the old rule
   as history ("lowered from", "superseded", "previous rule").

   Since 21 Sep 2026 the scan also reads what every Claude Code session loads
   before it acts: Kevin's global `~/.claude/CLAUDE.md` and the project memory
   folder (`MEMORY.md` and every topic `.md`). The agent files had been cleaned
   while the memory kept telling sessions to route to Mica and to post to
   #agent-approvals. Memory topic files deliberately keep history, so in a TOPIC
   file a dated marker line (`**SUPERSEDED in part (noted 21 Sep 2026):** ...`,
   `SUPERSEDED 16 Sep 2026: ...`) ends the scan of that file: what sits below
   it is the record, what sits above it is live. The marker must carry a date,
   so it records a ruling rather than acting as a mute switch. `MEMORY.md` and
   `~/.claude/CLAUDE.md` are loaded whole into every session, so they are fully
   live: a marker in either exempts nothing.

2. THE STAMP. `~/.claude/agents/ESTATE.md` carries `As at: YYYY-MM-DD`. Any
   ruling file in the brain's Decisions/ folder dated after that stamp whose
   text touches the estate (agents, approvals, routing, levels, the money rule,
   Slack, the huddle) means the estate file is behind a ruling. The fix is to
   fold the ruling in and bump the stamp, or bump the stamp after confirming the
   ruling changes nothing here.

CONTROLS, because a scan that sees nothing looks exactly like a clean scan:
- fewer than MIN_FILES readable estate surfaces exits 2 (cannot verify), never
  0; the memory topic files do not count toward that floor, so two hundred of
  them cannot hide an emptied agents folder;
- a missing `~/.claude/CLAUDE.md` or `MEMORY.md` is an unreadable surface (2);
- the retired list must fire on the built-in fixture (`--selftest`);
- a missing or unstamped ESTATE.md is an exception, not a pass;
- any unreadable surface, or a missing Decisions/ folder (the Drive mount is
  sometimes absent), exits 2. "0 rulings behind" off an empty folder is not a pass.

Exit 0 clean, 1 drift found (listed on stdout, summary on stderr), 2 cannot verify.
Runs daily as the wrapped launchd job `estate-drift` (07:00 — AFTER the CEO memory
sweep that writes the rulings it reads, finding 20261101-phase-1-1156), and by hand:

    python3 scripts/agent-estate-drift.py            # scan the live estate
    python3 scripts/agent-estate-drift.py --selftest # prove the patterns fire
    python3 scripts/agent-estate-drift.py --json
    python3 scripts/agent-estate-drift.py --sweep-done  # caller's memory sweep has written
"""
import argparse
import datetime as dt
import glob
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import brain_vault  # noqa: E402  the one twin rule, shared with the brain publisher

HOME = os.path.expanduser("~")
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BRAIN = os.path.join(HOME, "Library/CloudStorage/GoogleDrive-kevin@runpreneur.org.uk",
                     "My Drive/00 AI Context")
AGENTS = os.path.join(HOME, ".claude/agents")
SKILLS = os.path.join(HOME, ".claude/skills")
TASKS = os.path.join(HOME, ".claude/scheduled-tasks")
CLAUDE_MD = os.path.join(HOME, ".claude/CLAUDE.md")
MEMORY = os.path.join(HOME, ".claude/projects",
                      "-Users-kevinbrittain-Projects-leadership-dashboard", "memory")

MIN_FILES = 20

# ─── A READ TAKEN BEFORE TODAY'S RULINGS ARE WRITTEN IS NOT A PASS ──────────
#
# Finding 20261101-phase-1-1156. The rulings this check reads are written into the
# Drive Decisions folder by the CEO memory sweep in the ceo-agent slot, which ran
# 06:46 to 06:52 on 1 Nov 2026. The launchd job was at 06:25, so it read a folder
# that did not yet hold that day's four ruling notes and printed "0 rulings behind",
# exit 0 — reading identically to a genuinely clean estate. The same code by hand at
# 07:13 exited 1 and named the ruling. Every ruling was invisible to the morning
# check on the day it was written, one day late, and CLAUDE.md's rule is that red is
# fixed the same day.
#
# The job has moved to 07:00. This is the belt: a run that starts before the sweep
# can have written says CANNOT VERIFY instead of green, so re-scheduling it back
# into the stale window can never again read as a clean estate.
SWEEP_WRITES_BY_HOUR = 7       # London; the ceo-agent slot is 06:45 and takes minutes

# THE CLOCK IS THE FALLBACK, NOT THE TEST (findings 20261109-ceo-huddle-1247 and
# 20261108-ceo-agent-1244). An hour test cannot answer "has the sweep written
# yet", only "is it usually finished by now", and the slot does not keep to the
# hour: on 9 Nov 2026 ceo-agent finished at 07:01:19Z, so a 07:00 estate-drift
# run passed the hour test and still read the folder before that day's notes
# existed — the very failure the hour test was added for. And Step 0 of the
# 06:45 slot itself can never pass an hour test, so the CEO's own drift check
# read CANNOT VERIFY every weekday.
#
# The real record is job-status.jsonl: the wrapped ceo-agent job writes one line
# per run with its own timestamp. Unreadable is NOT "it ran" — the clock decides
# then, so a missing log can never turn a stale read green.
JOB_STATUS = os.path.join(HOME, "knowledge-os/logs/job-status.jsonl")
SWEEP_JOB = "ceo-agent"
# The slot exports this once its own memory sweep has written, so Step 0 run
# from inside the slot can verify without waiting for the slot to end.
SWEEP_DONE_ENV = "ESTATE_DRIFT_SWEEP_DONE"


def sweep_ran_today(now, status_path=None, env=None):
    """(True/False/None, how we know). None means the record could not be read."""
    env = os.environ if env is None else env
    if (env.get(SWEEP_DONE_ENV) or "").strip() not in ("", "0", "false", "False"):
        return True, "the slot said its memory sweep has written (%s)" % SWEEP_DONE_ENV
    path = status_path or JOB_STATUS
    today = now.date()
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.readlines()
    except OSError as e:
        return None, "%s could not be read (%s)" % (path.replace(HOME, "~"), e)
    seen = False
    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue            # one bad line is not a verdict about the rest
        if rec.get("job") != SWEEP_JOB:
            continue
        raw = (rec.get("ts") or "").replace("Z", "+00:00")
        try:
            when = dt.datetime.fromisoformat(raw)
        except ValueError:
            continue
        seen = True
        local = when.astimezone().replace(tzinfo=None)
        # On this day AND already finished by the moment being judged. The date
        # alone is not enough: a 01:21 run would otherwise be cleared by the
        # slot that went on to finish at 06:51 the same morning, which is the
        # overnight-red regression (finding 20261105-agent-dispatch-1210).
        if local.date() == today and local <= now:
            return True, "the %s slot finished today at %s" % (
                SWEEP_JOB, local.strftime("%H:%M"))
    if not seen:
        # No line for this job in the whole log: that is a broken read of the
        # record, not proof the slot never runs.
        return None, "%s holds no %s line at all" % (path.replace(HOME, "~"), SWEEP_JOB)
    return False, "the %s slot has not finished today" % SWEEP_JOB


def read_may_be_stale(now=None, status_path=None, env=None):
    """The reason this read may predate today's rulings, or "" when it cannot.

    Local time on purpose: the slot times are London times, and this is the same
    clock the sweep that writes the rulings runs on."""
    now = now or dt.datetime.now()
    ran, how = sweep_ran_today(now, status_path, env)
    if ran:
        return ""
    if ran is False:
        return ("this run started at %s and %s, so today's ruling notes are not in the "
                "Decisions folder yet and '0 rulings behind' would only mean "
                "'not yet written'" % (now.strftime("%H:%M"), how))
    # The record could not be read. Fall back to the clock, and say which.
    if now.hour < SWEEP_WRITES_BY_HOUR:
        return ("this run started at %s, before the CEO memory sweep (the ceo-agent slot, "
                "06:45) is normally finished, and %s, so '0 rulings behind' would only "
                "mean 'not yet written'" % (now.strftime("%H:%M"), how))
    return ""

# (regex, retired on, what replaced it). Keep each pattern specific enough that
# it cannot match a sentence describing the rule as history. Add a line here in
# the same change that retires the rule; that is the whole protocol.
SIGNOFF_FIX = ("property mail and texts from info@ are written as \"we\" and signed Agile Lets alone; the head "
               "of property may be named in the body, in the third person, as the contact for access")

RETIRED = [
    # Slack paused for everyone (Decisions/2026-12-16 Slack paused for everyone). No robot sends a
    # Slack message; the 09:00 CEO brief is stored and shown on Home, never DMed.
    (r"On a normal day, at most three messages", "2026-12-16",
     "Slack is paused for everyone since 16 Dec 2026: no robot sends a Slack message"),
    (r"09:05 Duckworth electric", "2026-12-16",
     "the Duckworth electric watch is switched off; Instinct reads the meters and texts Roy"),
    # The certificate price cap (Decisions/2026-10-19 Delete the certificate booking price cap;
    # findings 20261020-phase-2-1006 and 20261018-phase-5-976). Every certificate booking is a
    # card whatever the quote. The four figures survive only as a warning line ON the card, so a
    # surface that still reads them as a no-card threshold is stale.
    (r"no card up to gas £100", "2026-10-19",
     "every certificate booking is a card whatever the quote; the figures are a warning line only"),
    (r"certificate caps gas £100", "2026-10-19",
     "they are warning figures, not caps: every certificate booking is a card"),
    (r"through Roy up to £100, a card above", "2026-10-19",
     "cheapest of three through Roy, and a card EVERY time whatever the quote"),
    (r"09:15 prospecting", "2026-09-27",
     "the prospecting slot is parked with Operations Director until January 2027"),
    (r"then Mica or Ericamae", "2026-08-25",
     "routing is AI only; property residue goes to Roy; Kevin is the last resort"),
    (r"Mica \(operations\), Ericamae \(marketing\)", "2026-08-25",
     "routing is AI only (Decisions/2026-08-25 Stop routing work to Mica and Ericamae)"),
    (r"Ericamae/Mica second", "2026-08-25",
     "routing is AI only; no human fallback except Roy for property"),
    (r"Human task \(Mica/Ericamae/Kevin\)", "2026-08-25",
     "tasks go to an AI agent or, fully prepared, to Kevin; never Mica or Ericamae"),
    (r"needs you or Mica", "2026-08-25",
     "an escalation off the agents needs Kevin; no work routes to Mica"),
    (r"^\s*\d\.\s+Mica\s+[—-]", "2026-08-25",
     "Mica is not a delegation destination"),
    (r"^\s*\d\.\s+Ericamae\s+[—-]", "2026-08-25",
     "Ericamae is not a delegation destination"),
    (r"#agent-approvals", "2026-09-01",
     "Kevin decides in the dashboard approval queue (os/agents/index.html#tab=approvals); Slack cards are retired"),
    (r"approves by ✅", "2026-09-01",
     "approval happens in the dashboard queue, never by emoji"),
    (r"makes the Slack card appear", "2026-09-01",
     "a submit reaches the dashboard queue and the 08:00 digest; there is no card"),
    (r"one tap in Slack", "2026-09-01",
     "one tap in the approval queue on the AI Agents page"),
    (r"under £50 act", "2026-09-07",
     "money rule is £25 / £100 (GUARDRAILS.md, Autonomy levels)"),
    (r"£50 to £250", "2026-09-07",
     "money rule is £25 to £100 act and inform"),
    (r"over £250 escalate", "2026-09-07",
     "over £100 is a card; recurring is always Kevin's"),
    (r"£50/£250 thresholds", "2026-09-07",
     "the £25/£100 thresholds"),
    (r"Silent at zero", "2026-09-15",
     "the 08:00 DM goes every morning; with no cards it carries the content publishing line alone"),
    (r"Fifteen at 24 Aug 2026", "2026-09-07",
     "never state a register count in a prompt; the register is read live"),
    (r"Wickman's Integrator running Gary Keller", "2026-07-29",
     "the CEO leads, with Dan Martell's method (org chart v3); the Head of Operations works Wickman's method"),
    (r"Michalowicz cash, Jenyns systems, Martell AI-leverage", "2026-07-29",
     "the v2 seat list; the live board is the dept-* files in ~/.claude/agents/"),
    (r"Never an agent for a tier 1 or tier 2 matter", "2026-08-25",
     "tier 1 is PREPARED by an agent and lands with Kevin labelled; tier 2 no longer exists"),
    (r"Mica handles ALL creditor and debt correspondence", "2026-08-25",
     "the Accounts Payable agent prepares every creditor matter; Kevin approves"),
    # Case-insensitive on purpose: the retired name appears as both "the
    # teardown call" and "The Teardown call" (dept-sales.md, 21 Sep 2026).
    (r"(?i)teardown call", "2026-07-31",
     "the sales call is the Operations Review Call, everywhere, with no exceptions"),
    # The blocker loop (Decisions/2026-09-25 Agent blockers are named, fixed and
    # resumed). Both lines told an agent how to STOP, never who fixes the wall.
    (r"The robot has no access to", "2026-09-25",
     "a site the robot cannot reach is a SITE wall: agent-dispatch.py block --kind SITE, and the task wakes when Kevin adds it"),
    (r"OPENS with 'PARKED:'", "2026-09-25",
     "a wall is recorded with agent-dispatch.py block and its kind; annotate refuses a PARKED note"),
    # Texts to tenants (Kevin, 5 Oct 2026: "Email-to-text"): GoHighLevel holds no Agile Lets location.
    (r"(?i)GoHighLevel number|texts? (go|goes|sent) (through|via|by) GoHighLevel", "2026-10-05",
     "texts go by ClickSend email-to-text from info@agilelets.co.uk, from the Agile Lets number +447984393339"),
    # Roy cannot send as info@ (Decisions/2026-10-06 Roy asks for help from his own Gmail, the
    # info@ assistant is paused): a line telling anyone Roy works by forwarding FROM info@.
    (r"(?i)Roy forwards? (a message |the message |a tenant'?s? \w+ |it )?FROM info@", "2026-10-06",
     "Roy emails info@ from his own Gmail and Inbox Triage works it; the info@-to-info@ door is paused"),
    # Every wall gets a door (Kevin, 7 Oct 2026): a protected-file fix is no longer a session
    # Kevin has to open. 19 TOOL walls sat behind this wording for up to twelve days.
    (r"(?i)a fix to a protected file needs a Claude Code session|needs? a Claude Code session to fix the robot",
     "2026-10-07",
     "the fixer opens the PR and a MERGE card comes to Kevin"),
    # The 1st-of-month rent due-date job reports and never writes (Decisions/2026-09-24 Property rulings
    # from the Book 4 audit, ruling 5). A blanket month forward hides exactly the tenancies that have not paid.
    (r"(?i)advances? rent due dates|advance it forward by one month", "2026-09-24",
     "the 1st-of-month rent due-date job is a read-only drift report: it counts blank and past dates and never writes one"),
    # The board trim (Kevin, 9 Oct 2026; Decisions/2026-10-09). Four heads stay: Strategy,
    # Operations (with systemisation), Finance (with wealth), Legal and Compliance. HR,
    # Productivity and Mindset retired; Marketing, Sales and the Writer parked to January.
    (r"(?i)\beleven(-seat)? (department )?(heads|seats|board)\b", "2026-10-09",
     "the board is four heads (Head of Strategy, Head of Operations, Head of Finance, Head of Legal) and four workers"),
    (r"(?i)\ball eleven\b", "2026-10-09",
     "the board is four heads; convene the ones with live work"),
    (r"(?i)\bfive workers\b", "2026-10-09",
     "four workers: builder, auditor, analyst, researcher; the Writer is parked to January"),
    (r"dept-marketing, dept-sales", "2026-10-09",
     "the default huddle is dept-strategy and dept-operations; Marketing and Sales are parked to January"),
    # The signing route exists (Kevin's 16 Oct 2026 ruling, built the same day): an Adobe agreement waiting
    # for info@agilelets.co.uk in Kevin's box is a SIGN AS KEVIN card the robot signs on his approval.
    (r"until one does, the signature is his Your step", "2026-10-16",
     "a SIGN AS KEVIN card is signed by the robot on his approval; only a signature with no route is his Your step"),
    (r"until one exists it stays his Your", "2026-10-16",
     "a SIGN AS KEVIN card is signed by the robot on his approval (GUARDRAILS.md \"Signing for Kevin\")"),
    (r"Until a signing route exists", "2026-10-16",
     "the route exists: SIGN AS KEVIN cards (agent-browser.js sign)"),
    # A diary entry is a card again (Kevin, 18 Oct 2026; Decisions/2026-10-18 A date in the inbox
    # becomes an add-to-your-diary card, written only on Kevin's yes). Level A from 7 Sep to 18 Oct.
    (r"written the moment you submit", "2026-10-18",
     "a diary entry is an add-to-your-diary card; calendar-write.py writes it only on Kevin's approval"),
    (r"written to the diary at submit", "2026-10-18",
     "a CALENDAR output is a card (GUARDRAILS.md \"Creating a diary entry\")"),
    (r"report, diary entry, PASS TO ROY", "2026-10-18",
     "Level A is the two closes, the information-only report and PASS TO ROY; a diary entry is a card"),
    (r"a valid CALENDAR output typed Admin, and a", "2026-10-18",
     "a valid CALENDAR output typed Admin is a card, carried out by calendar-write.py on approval"),
    # The Knowledge Base Manager (Meetings) agent and its 22:45 job (Kevin, 14 Oct 2026;
    # Decisions/2026-10-14). Fires on wording that says the job still runs, never on the name.
    (r"(?i)feed-brain (stays|is|remains) (on|live|running)|(nightly|22:45) (feed-brain|Brain Feeder)",
     "2026-10-14",
     "the Knowledge Base Manager (Meetings) agent and its 22:45 feed-brain job are retired; "
     "file a meeting by hand with /feed-brain"),
    # A kept-open hand-back no longer gets a daily AI look (Kevin, 14 Nov 2026; estate review fix 2).
    (r"kept open RESTS for 24 hours", "2026-11-14",
     "a hand-back carried out and kept open rests until the next look its carry-out named "
     "(complete --keep-open --until, at most 14 days), not 24 hours"),
    # The RightSure declarations build and the two sites off the robot (Decisions/2026-11-15
    # RightSure declarations answered by the robot under exact covers). A surface that still says
    # the robot never uses his standing answers, or still routes work to either site's robot window,
    # is stale.
    (r"does not use them live yet", "2026-11-15",
     "RightSure's Your Details page is mapped: the robot ticks the declarations Kevin covered there; "
     "every other declarations page is still his whole"),
    (r"sign in to Swinton Business", "2026-11-15",
     "Swinton is off the robot: ask Swinton by email, never a sign-in window"),
    (r"Everywhen Your turn window", "2026-11-15",
     "Everywhen is off the robot: quote through RightSure via TopCashback, or a broker by email"),
    # Kevin's six rulings (decision card recinoFWz6fQ6JVVB, approved as-is, option A; written into the
    # robots' files 18 Nov 2026). Four of the losing lines, so a surface that still states one is stale.
    (r"(?i)knows? him as the landlord", "2026-11-16",
     "every email to a letting agent, AGENT RENT LATE included, goes from info@agilelets.co.uk signed "
     "Agile Lets"),
    (r"(?i)one to three (recipients|tradespeople|companies)", "2026-11-16",
     "a quote request is one company per email; several companies are several separate emails"),
    (r"(?i)out of agent work entirely", "2026-11-16",
     "WhatsApp: read one contact for the task in hand, never send"),
    (r"90%\+, 30 days", "2026-11-16",
     "the trust bar (20+ decisions, 90%+, clean last 10, rolling 30 days) must hold on every day of "
     "the last 90 days before any robot or category moves up a level"),
    (r"(?i)should its agent finish it now", "2026-12-01",
     "no 'shall I?' cards: a task with nothing landed goes back to its agent once to land it, and only a "
     "second miss (or 48 hours with nothing landed) reaches Kevin, as one card carrying what the robots wrote"),
    # Property mail is signed Agile Lets (Kevin, 26 Nov 2026, decision card recVkxhoYY0BrTSJU), retiring the
    # sign-off in the head of property's name (16 Nov 2026) and the first-person rule (22 Oct 2026). A surface
    # that still tells a robot to sign in his name, or to write as him, is stale. "never sign as Roy" (the
    # signature rule in BINDING-RULES) does not fire: it forbids the old shape. Each carries the exemption
    # signoff_line_exempt (the attack on PR 1066, finding 8): a dated line from before the ruling, a line that
    # says the rule changed, and any line about Adobe or the signer box, whose wording is protected.
    (r"(?i)signed \"?Roy\b", "2026-11-26", SIGNOFF_FIX),
    (r"(?i)ends \"?Roy Lavin\"? then", "2026-11-26", SIGNOFF_FIX),
    (r"(?i)\bRoy(?: Lavin)?,? ?(?:[-–|/]|then|at|of|from|for)? ?Agile Lets\b", "2026-11-26", SIGNOFF_FIX),
    (r"(?i)writing as Roy\b|written as Roy\b|written by Roy\b|write as Roy\b|in Roy['’]s voice", "2026-11-26",
     SIGNOFF_FIX),
    (r"^\s*(?:Roy(?: Lavin)?|R\.? ?Lavin|Mr\.? R\.? Lavin)\s*$", "2026-11-26", SIGNOFF_FIX),
    (r"(?i)\bsign(?:s|ed|ing)?[ -]?off (?:as|with|by|in the name of|under) \"?(?:Mr\.? )?R(?:oy\b|\.? ?Lavin\b)",
     "2026-11-26", SIGNOFF_FIX),
    (r"(?i)\bsign-?off ?(?:is|reads|will be|should be|stays|remains|of|:) ?\"?(?:Mr\.? )?R(?:oy\b|\.? ?Lavin\b)",
     "2026-11-26", SIGNOFF_FIX),
    (r"(?i)\b(?:regards|thanks|thank you|wishes|cheers|sincerely|faithfully|best)[,.]?\s*\"?Roy\b(?!['’]s)",
     "2026-11-26", SIGNOFF_FIX),
    (r"(?i)\b(?:in|under) Roy(?: Lavin)?['’]s name\b", "2026-11-26", SIGNOFF_FIX),
    (r"(?i)(?<!never )\bsign(?:s|ed)? (?:emails?|mail|messages?|texts?|letters?|it|them|each) (?:as|for) Roy\b",
     "2026-11-26", SIGNOFF_FIX),
    (r"(?i)\bfirst person\b.{0,40}\bRoy\b|\bRoy\b.{0,40}\bfirst person\b", "2026-11-26", SIGNOFF_FIX),
    (r"(?i)\b(?:from|as) Roy(?: Lavin)?,? (?:at|of) Agile Lets\b", "2026-11-26", SIGNOFF_FIX),
    (r"(?i)\bsignature (?:is|reads|of) \"?Roy\b", "2026-11-26", SIGNOFF_FIX),
]

# The sign-off patterns read a line about the OLD rule the same as a line stating it, so they carry their own
# exemptions (the attack on PR 1066, finding 8). A line that starts with a date before the ruling is history (the
# decision logs); a line with a history word ANYWHERE in it describes the change ("Until 26 Nov 2026 mail was
# signed Roy Lavin"); and a line about Adobe or the signer box is never read, because "Roy Lavin" is the protected
# Adobe signer anchor there and a "fix" to it would break the signing.
SIGNOFF_RULING_DAY = "2026-11-26"
SIGNOFF_HISTORY_RE = re.compile(
    r"\b(?:supersed\w*|retired|retire[sd]?|replac\w*|until|previously|formerly|used to|no longer|old rule|"
    r"was signed|were signed|before 26 Nov|history)\b", re.I)
SIGNOFF_ADOBE_RE = re.compile(r"\badobe\b|\bsigner box\b|\bsigner[- ]field\b|\bsignature box\b|\bsigner anchor\b|"
                              r"\bASSIGN_ANCHOR\b|\be-?signature\b", re.I)
_MONTHS = {m: i for i, m in enumerate(("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov",
                                       "dec"), 1)}
LINE_DATE_RE = re.compile(r"^[\s>*#|_\[(-]*(?:(20\d\d)-(\d\d)-(\d\d)|(\d{1,2}) ([A-Za-z]{3})[a-z]* (20\d\d))")


def line_date(line):
    """The ISO date a line STARTS with (2026-10-22, [22 Oct 2026, - 22 October 2026), or ""."""
    m = LINE_DATE_RE.match(line or "")
    if not m:
        return ""
    if m.group(1):
        return "%s-%s-%s" % (m.group(1), m.group(2), m.group(3))
    mon = _MONTHS.get(m.group(5).lower())
    return "%s-%02d-%02d" % (m.group(6), mon, int(m.group(4))) if mon else ""


# The new rule as the live files state it (round 4 of PR 1066, 2 Dec 2026): a line that carries the ruling's own
# date or card id, or that forbids the old way ("never in Roy's name", "not as Roy"), states the new rule.
SIGNOFF_RULING_MARK_RE = re.compile(r"\b26 Nov(?:ember)? 2026\b|\b2026-11-26\b|\brecVkxhoYY0BrTSJU\b", re.I)
SIGNOFF_FORBIDS_RE = re.compile(
    r"\b(?:never|not|nor|no longer)\b[ \t]+(?:[\w'’-]+[ \t]+){0,3}?(?:in|as|under|with|from|by)[ \t]+(?:the[ \t]+)?"
    r"Roy\b", re.I)
ISO_DATE_RE = re.compile(r"\b(20\d\d-\d\d-\d\d)\b")


def signoff_line_exempt(line):
    """True when a sign-off pattern's hit on this line is history, Adobe's, or the new rule, never the old rule."""
    line = line or ""
    day = line_date(line)
    # A date before the ruling anywhere in the line (a past ruling's file name, a log line) makes it history.
    earlier = any(d < SIGNOFF_RULING_DAY for d in ISO_DATE_RE.findall(line))
    return bool((day and day < SIGNOFF_RULING_DAY) or earlier or SIGNOFF_HISTORY_RE.search(line)
                or SIGNOFF_ADOBE_RE.search(line) or SIGNOFF_RULING_MARK_RE.search(line)
                or SIGNOFF_FORBIDS_RE.search(line))


# The patterns signoff_line_exempt applies to: every RETIRED entry dated the day of the ruling.
SIGNOFF_PATTERNS = frozenset(pat for pat, since, _fix in RETIRED if since == SIGNOFF_RULING_DAY)

# A line that is describing the old rule, not stating it.
HISTORY = re.compile(
    r"(lowered from|back up to|previous rule|previously|superseded|supersedes|"
    r"kept for history|used to |no longer|retired|RETIRED|was \d|history)", re.I)
LESSON = re.compile(r"^\s*- 20\d\d-\d\d-\d\d:")
# In a memory TOPIC file, a line that OPENS with SUPERSEDED (after list, bold or
# heading marks) and carries a date marks everything below it as kept history.
# Upper case on purpose: prose that says "superseded" mid-sentence is not a
# marker. No date, no exemption.
SUPERSEDED = re.compile(
    r"^[\s#>*_-]*SUPERSEDED\b.*?"
    r"(\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* 20\d\d"
    r"|20\d\d-\d\d-\d\d)")

ESTATE_WORDS = re.compile(
    r"\b(agent|agents|approval|approvals|gate|route|routing|autonomy|level [ABC]|"
    r"huddle|CEO|board|Slack|money rule|withdrawal|dispatch|register|workforce|"
    r"Mica|Ericamae|Roy)\b", re.I)


def surfaces(agents=AGENTS, skills=SKILLS, tasks=TASKS, brain=BRAIN, repo=REPO):
    files = sorted(glob.glob(os.path.join(agents, "*.md")))
    files += [os.path.join(skills, s, "SKILL.md") for s in ("ceo", "huddle", "agent-gate")]
    # daily-ops and monthly-rent-due-date since 9 Oct 2026: they carried the rent due-date write
    # that RETIRED now names, and a pattern no scan reads guards nothing.
    files += [os.path.join(tasks, t, "SKILL.md") for t in
              ("ceo-agent", "ceo-huddle", "ceo-memory-sweep", "agent-dispatch",
               "task-manager-board", "daily-ops", "monthly-rent-due-date")]
    files += [os.path.join(brain, p) for p in
              ("founder-profile.md", "current-priorities.md",
               "constraints-and-red-lines.md", "Knowledge/escalation-policy.md",
               "Knowledge/daily-triage-doctrine.md")]
    files += [os.path.join(repo, "scripts/slack-automation/money-daily-worker.js")]
    return files


def memory_surfaces(claude_md=CLAUDE_MD, memory=MEMORY):
    """Kevin's global CLAUDE.md, then MEMORY.md, then every memory topic file.
    The first two are named outright so a missing one reads as unreadable."""
    index = os.path.join(memory, "MEMORY.md")
    topics = [p for p in sorted(glob.glob(os.path.join(memory, "*.md"))) if p != index]
    return [claude_md, index] + topics


def keeps_history(path, memory=MEMORY):
    """True for a memory TOPIC file, the only kind whose SUPERSEDED marker
    exempts what follows it. MEMORY.md and ~/.claude/CLAUDE.md are fully live."""
    return (os.path.dirname(os.path.abspath(path)) == os.path.abspath(memory)
            and os.path.basename(path) != "MEMORY.md")


def scan_text(text, path, retired=RETIRED, history_below_marker=False):
    """Every line of `text` against RETIRED. A Lessons line is exempt outright.
    A history word exempts a match only when it comes BEFORE the match on the
    line ("lowered from £50/£250"); a stale rule followed by an unrelated
    "retired" later in the sentence still fires (review finding, 7 Sep 2026).
    With `history_below_marker` (memory topic files only) the scan stops at the
    first dated SUPERSEDED marker line: below it is the record, not a rule."""
    hits = []
    for n, line in enumerate(text.splitlines(), 1):
        if history_below_marker and SUPERSEDED.match(line):
            break
        if LESSON.match(line):
            continue
        hist = HISTORY.search(line)
        for pat, since, fix in retired:
            m = re.search(pat, line)
            if not m:
                continue
            if hist and hist.start() < m.start():
                continue
            if pat in SIGNOFF_PATTERNS and signoff_line_exempt(line):
                continue
            hits.append({"file": path, "line": n, "pattern": pat,
                         "retired": since, "fix": fix,
                         "text": line.strip()[:140]})
    return hits


def stamp_of(estate_path):
    try:
        with open(estate_path) as f:
            head = f.read(4000)
    except OSError:
        return None
    m = re.search(r"As at:\s*(\d{4}-\d{2}-\d{2})", head)
    return m.group(1) if m else None


LOOKBACK_DAYS = 14


def _squash(text):
    """Whitespace squashed to single spaces, so a file name wrapped across two
    lines of ESTATE.md still counts as named."""
    return " ".join((text or "").split())


# `estate: none` in a ruling's own YAML frontmatter: the writer stating it touches
# none of the six estate things. Only `none` counts, so `estate: routing` or a
# missing key is judged on the words as before, and the key is read only from the
# frontmatter block at the top of the file — the phrase in prose decides nothing.
NO_ESTATE_RE = re.compile(r"^estate:\s*none\s*$", re.I | re.M)


def declares_no_estate(body):
    """True when the file's own frontmatter says it touches no estate thing."""
    text = body or ""
    if not text.startswith("---"):
        return False
    end = text.find("\n---", 3)
    if end == -1:
        return False
    return bool(NO_ESTATE_RE.search(text[3:end]))


def rulings_after(stamp, decisions_dir, estate_text=""):
    """Decisions files that the estate page has not absorbed.

    A file dated AFTER the stamp always counts as behind. A file dated on the
    stamp day or in the 14 days before it counts as absorbed only when
    ESTATE.md names it (Kevin, 2 Oct 2026). The old rule looked back zero days,
    so a ruling written after the page was stamped but dated a day or more
    earlier — a decision minuted late, which is the normal case — was invisible
    for ever. The window is bounded so the check never re-raises the whole
    archive, and names are compared with whitespace squashed because ESTATE.md
    wraps long lines."""
    floor = (dt.date.fromisoformat(stamp) - dt.timedelta(days=LOOKBACK_DAYS)).isoformat()
    page = _squash(estate_text)
    out = []
    for p in sorted(glob.glob(os.path.join(decisions_dir, "*.md"))):
        # A Drive sync twin ("<ruling> 2.md") is a copy, not a second ruling, and
        # ESTATE.md never names it, so it would fire as unabsorbed (29 Sep 2026).
        if brain_vault.is_twin(p):
            continue
        name = os.path.basename(p)
        m = re.match(r"(\d{4}-\d{2}-\d{2})", name)
        if not m or m.group(1) < floor:
            continue
        if m.group(1) <= stamp and _squash(name[:-3]) in page:
            continue
        try:
            with open(p) as f:
                body = f.read(6000)
        except OSError:
            continue
        # A ruling may declare, in its own frontmatter, that it touches none of the
        # six things CLAUDE.md says ESTATE.md must carry (finding 20261030-ceo-agent-1131).
        # ESTATE_WORDS is a word match, so a tenancy or a wardrobe ruling written up by
        # an AGENT, or mentioning Roy, fires on it: on 30 Oct 2026 the 06:52 memory
        # sweep wrote four 29 Oct Decisions files and the 06:55 re-run read "4 rulings
        # behind", none of which changed routing, autonomy, the money rule, where Kevin
        # decides, the workforce shape or the clocks. Red every morning on rulings with
        # no estate content teaches readers to ignore red. The declaration is the
        # writer's, so it is never inferred here: a file without it is judged as before.
        if declares_no_estate(body):
            continue
        if ESTATE_WORDS.search(name) or ESTATE_WORDS.search(body):
            out.append(name)
    return out


# THE WITHDRAWAL PHASE FOLLOWS KEVIN'S RULINGS (approved build recmWkW7gAbJVQuQu, 10 Dec 2026).
# The AI Agents page reads the phase from WITHDRAWAL_RULINGS in js/agent-accuracy.js, one dated
# line per checkpoint ruling. A ruling filed in the brain but never added there would leave the
# page showing a phase he did not choose, so the newest Decisions file whose title holds
# "Gradual Withdrawal" must have a line with its date. None of it readable is NOT CHECKED.
WITHDRAWAL_TITLE = "gradual withdrawal"
_RULINGS_BLOCK = re.compile(r"WITHDRAWAL_RULINGS\s*=\s*\[(.*?)\];", re.S)
_RULING_DATE = re.compile(r"date:\s*'(\d{4}-\d{2}-\d{2})'")


def withdrawal_ruling_behind(decisions_dir, repo):
    """(code, message): 0 with '' when the newest Gradual Withdrawal ruling has its line in
    js/agent-accuracy.js, 1 naming the file when it has none, 2 when either side is unreadable."""
    try:
        names = sorted(n for n in os.listdir(decisions_dir)
                       if n.endswith(".md") and WITHDRAWAL_TITLE in n.lower()
                       and re.match(r"\d{4}-\d{2}-\d{2} ", n))
    except OSError as exc:
        return 2, "withdrawal rulings NOT CHECKED: Decisions folder unreadable (%s)" % exc
    if not names:
        # Nothing ruled yet in this folder (a fixture estate): nothing can be behind.
        return 0, ""
    newest = names[-1]
    path = os.path.join(repo, "js", "agent-accuracy.js")
    try:
        with open(path) as f:
            block = _RULINGS_BLOCK.search(f.read())
    except OSError as exc:
        return 2, "withdrawal rulings NOT CHECKED: %s unreadable (%s)" % (path, exc)
    if not block:
        return 2, "withdrawal rulings NOT CHECKED: no WITHDRAWAL_RULINGS list in %s" % path
    if newest[:10] not in set(_RULING_DATE.findall(block.group(1))):
        return 1, ("WITHDRAWAL BEHIND: Decisions/%s has no dated line in WITHDRAWAL_RULINGS "
                   "(js/agent-accuracy.js), so the AI Agents page shows a phase Kevin did not rule"
                   % newest)
    return 0, ""


def run(agents=AGENTS, skills=SKILLS, tasks=TASKS, brain=BRAIN, repo=REPO,
        claude_md=CLAUDE_MD, memory=MEMORY):
    res = {"hits": [], "stamp": None, "rulings_behind": [], "files_scanned": 0,
           "memory_files_scanned": 0, "files_missing": []}
    core = surfaces(agents, skills, tasks, brain, repo)
    for p in core + memory_surfaces(claude_md, memory):
        try:
            with open(p) as f:
                text = f.read()
        except OSError:
            res["files_missing"].append(p)
            continue
        res["files_scanned"] += 1
        if p not in core:
            res["memory_files_scanned"] += 1
        res["hits"] += scan_text(text, p,
                                 history_below_marker=keeps_history(p, memory))
    estate_read = res["files_scanned"] - res["memory_files_scanned"]
    if estate_read < MIN_FILES:
        return 2, dict(res, reason="only %d estate surfaces readable (floor %d)"
                       % (estate_read, MIN_FILES))
    # A surface that cannot be read is a scan that cannot see it. The brain
    # lives on a Drive mount that is sometimes absent; with it gone the five
    # brain files and Decisions/ vanish and the old version printed
    # "0 rulings behind" and exited 0 (review finding, 7 Sep 2026).
    decisions = os.path.join(brain, "Decisions")
    if res["files_missing"] or not os.path.isdir(decisions):
        missing = list(res["files_missing"])
        if not os.path.isdir(decisions):
            missing.append(decisions)
        return 2, dict(res, reason="%d surface(s) unreadable: %s"
                       % (len(missing), ", ".join(
                           m.replace(HOME, "~") for m in missing)))
    estate = os.path.join(agents, "ESTATE.md")
    res["stamp"] = stamp_of(estate)
    if not res["stamp"]:
        res["hits"].append({"file": estate, "line": 0, "pattern": "As at:",
                            "retired": "", "fix": "ESTATE.md missing or has no "
                            "'As at: YYYY-MM-DD' stamp", "text": ""})
    else:
        try:
            with open(estate) as f:
                estate_text = f.read()
        except OSError:
            estate_text = ""
        res["rulings_behind"] = rulings_after(res["stamp"], decisions, estate_text)
    wcode, wmsg = withdrawal_ruling_behind(decisions, repo)
    res["withdrawal"] = {"code": wcode, "message": wmsg}
    if wcode == 2:
        return 2, dict(res, reason=wmsg)
    code = 1 if (res["hits"] or res["rulings_behind"] or wcode == 1) else 0
    return code, res


FIXTURE = """# fixture
- 2026-08-27: INBOUND: something — under £50 act, said Kevin
Previous rule, kept for history: under £50 act; over £250 escalate.
Delegation order: AI first, then Mica or Ericamae, then Kevin.
Verify the card posted by reading #agent-approvals.
Spending over £250 escalate.
Delegation: AI first, then Mica or Ericamae, then Kevin (Slack cards retired 1 Sep).
"""

# The old sign-off in the shapes an agent file states it (the attack on PR 1066, finding 8): each must fire.
SIGNOFF_VARIANTS = (
    "- From info@agilelets.co.uk, signed Roy Lavin, then Agile Lets on the next line.",
    "Submit with --plain-approve \"The email goes from info@agilelets.co.uk, signed Roy.\"",
    'Property mail goes from info@agilelets.co.uk signed "Roy Lavin, Agile Lets".',
    'Property mail goes FROM info@agilelets.co.uk and ends "Roy Lavin" then "Agile Lets".',
    "TEXT: Hello Sam, your rent has not reached us. Roy, Agile Lets",
    "**Writing as Roy:** plain, warm, short.",
    "   Roy Lavin",
    "Sign off as Roy Lavin on every tenant email.",
    "Sign-off with Roy, then Agile Lets.",
    "Close with Regards, Roy",
    "End every email Kind regards, Roy Lavin.",
    "Write it in Roy's name, from info@.",
    "The sign-off is Roy Lavin, Agile Lets.",
    "Sign-off: Roy Lavin",
    "Sign emails as Roy from info@agilelets.co.uk.",
    "Write in the first person as Roy.",
    "The email goes from Roy at Agile Lets.",
    "Roy - Agile Lets",
    "Roy Lavin | Agile Lets",
    "Write in Roy's voice.",
    "Under Roy's name, every letting-agent chase.",
    "   R. Lavin",
    # Real old-rule lines found live on 2 Dec 2026 (round 4 of PR 1066).
    'Texts to tenants are signed "Roy, Agile Lets".',
    'Every chase text ending "Roy, Agile Lets" goes by ClickSend.',
    "Letting-agent chases go from info@, signed Roy.",
    "Contractor emails are signed Roy Lavin, each one a card.",
    "The sign-off is still Roy Lavin then Agile Lets, in his voice.",
)
# Lines that name the old sign-off and are NOT stale: each must not fire.
SIGNOFF_NOT_STALE = (
    "Property mail goes from info@agilelets.co.uk, written as \"we\" and signed Agile Lets.",
    "  company's site, paper) is his Your step, and never sign as Roy or anyone else.",
    "For access, please contact Roy Lavin on the day.",
    "Roy Lavin, head of property, gives access on the day.",
    "Adobe sends the signed copy to the tenant and Roy.",
    "- 2026-10-22 OUTBOUND: \"An email sent as Roy is written by Roy, from info@agilelets.co.uk\".",
    "[16 Nov 2026] Letting-agent mail goes from info@ signed Roy Lavin, Agile Lets.",
    "Until 26 Nov 2026 mail was signed Roy Lavin, then Agile Lets.",
    "Mail from info@ used to be signed Roy Lavin, Agile Lets; it is now signed Agile Lets.",
    "The 22 Oct rule (written as Roy) was retired on 26 Nov 2026.",
    "The Adobe signer box reads Roy Lavin: info@agilelets.co.uk signs first.",
    "ASSIGN_ANCHOR falls back to Roy Lavin for the signature box.",
    "Roy's assistant answers from info@.",
    "Thanks to Roy's work, the house is let.",
    # The new rule as the live files word it, a past ruling's file name, and a dated brain link (round 4).
    'Property mail is written as "we" and signed "Agile Lets", never in Roy\'s name (26 Nov 2026, card '
    'recVkxhoYY0BrTSJU), and goes from info@agilelets.co.uk',
    "signed `Agile Lets`, never in Roy's name (Kevin, 26 Nov 2026, card recVkxhoYY0BrTSJU). The",
    "Mail to tenants is signed Agile Lets, not as Roy.",
    "Absorbed today: 2026-10-22 An email sent as Roy is written by Roy, from info@agilelets.co.uk",
    "Brain: `Decisions/2026-10-22 An email sent as Roy is written by Roy, from info@agilelets.co.uk.md`.",
)


def selftest():
    hits = scan_text(FIXTURE, "fixture")
    lines = sorted(set(h["line"] for h in hits))
    # Line 2 is a lesson and line 3 quotes the old rule after a history word:
    # both exempt even though both contain retired wording. 4, 5, 6 fire. Line
    # 7 fires too: its history word comes AFTER the stale rule.
    assert lines == [4, 5, 6, 7], "selftest: expected hits on 4,5,6,7 got %s" % lines
    assert not scan_text("Route to the Accounts Payable agent.", "x")
    assert scan_text("Use for the teardown call.", "x")
    assert scan_text("The Teardown Call runs first.", "x")
    # Texts to tenants (5 Oct 2026): the GoHighLevel route fires; GoHighLevel itself, for OD sales, does not.
    assert scan_text("Texts go from the Agile Lets GoHighLevel number.", "x")
    assert scan_text("Each text goes through GoHighLevel to the tenant.", "x")
    assert not scan_text("Sales follow-ups run in GoHighLevel workflows for Operations Director.", "x")
    # Roy's requests (6 Oct 2026): the old front door fires; his Gmail route does not.
    assert scan_text("Roy forwards a message FROM info@agilelets.co.uk TO itself.", "x")
    assert scan_text("Roy forwards from info@ to info@ with one line.", "x")
    assert not scan_text("Roy emails info@ from his own Gmail and Inbox Triage works it.", "x")
    # Property mail is signed Agile Lets (26 Nov 2026): every old sign-off instruction fires; the new rule,
    # the signature rule's "never sign as Roy", and naming him for access do not.
    assert scan_text("- From info@agilelets.co.uk, signed Roy Lavin, then Agile Lets on the next line.", "x")
    assert scan_text("Submit with --plain-approve \"The email goes from info@agilelets.co.uk, signed Roy.\"", "x")
    assert scan_text('Property mail goes from info@agilelets.co.uk signed "Roy Lavin, Agile Lets".', "x")
    assert scan_text('Property mail goes FROM info@agilelets.co.uk and ends "Roy Lavin" then "Agile Lets".', "x")
    assert scan_text("TEXT: Hello Sam, your rent has not reached us. Roy, Agile Lets", "x")
    assert scan_text("**Writing as Roy:** plain, warm, short.", "x")
    assert scan_text("   Roy Lavin", "x")
    for variant in SIGNOFF_VARIANTS:
        assert scan_text(variant, "x"), variant
    for fine in SIGNOFF_NOT_STALE:
        assert not scan_text(fine, "x"), fine
    # Every wall gets a door (7 Oct 2026): the dead-end wording fires; the MERGE card route does not.
    assert scan_text("TOOL: the setup is repaired; a fix to a protected file needs a Claude Code session.", "x")
    assert scan_text("3 tasks need a Claude Code session to fix the robot.", "x")
    assert not scan_text("For a protected file, the fixer opens the PR and a MERGE card comes to Kevin.", "x")
    assert not scan_text("Kevin opened a Claude Code session on the Mac mini.", "x")
    # The rent due-date job reports only (24 Sep 2026): the write wording fires; the report wording does not.
    assert scan_text("  Advances rent due dates for every active tenancy.", "x")
    assert scan_text("4. If it is in the past, advance it forward by one month", "x")
    assert not scan_text("A read-only drift report on rent due dates. It never writes a date.", "x")
    assert not scan_text("4. Write nothing. A past date is the arrears signal, never something to advance.", "x")
    assert stamp_of(os.devnull) is None
    assert rulings_after("2026-09-07", os.devnull) == []
    # `estate: none` is the writer's declaration, read only from the frontmatter.
    assert declares_no_estate("---\nestate: none\n---\nRoy and the approval gate.\n")
    assert declares_no_estate("---\ndate: 2026-10-29\nestate: None\n---\nAn agent wrote this.\n")
    assert not declares_no_estate("---\nestate: routing\n---\nThe approval gate moves.\n")
    assert not declares_no_estate("---\ndate: 2026-10-29\n---\nestate: none, but the gate moves.\n")
    assert not declares_no_estate("The ruling says estate: none in its prose only.\n")
    assert not declares_no_estate("---\nestate: none\n")        # unterminated block
    # feed-brain retired (14 Oct 2026): wording that says the job still runs fires;
    # the by-hand route does not.
    assert scan_text("feed-brain stays on.", "x")
    assert scan_text("The nightly feed-brain job writes Meetings notes.", "x")
    assert not scan_text("Kevin can file a meeting by hand with /feed-brain.", "x")
    memory_selftest()
    print("selftest ok: %d retired patterns, fixture fires on lines 4, 5, 6, 7; "
          "memory rule: CLAUDE.md and MEMORY.md live, topic history below a "
          "dated SUPERSEDED marker exempt" % len(RETIRED))
    return 0


STALE = "Delegation order: AI first, then Mica or Ericamae, then Kevin."
MARKER = ("**SUPERSEDED in part (noted 21 Sep 2026):** no work routes to Mica "
          "since 25 Aug 2026. The order below is history.")


def memory_selftest():
    """Drive the real file-level rule on a throwaway ~/.claude layout."""
    import tempfile
    with tempfile.TemporaryDirectory() as root:
        memory = os.path.join(root, "memory")
        os.makedirs(memory)
        claude_md = os.path.join(root, "CLAUDE.md")
        files = {
            claude_md: "# global\n%s\n" % STALE,
            os.path.join(memory, "MEMORY.md"): "- index\n%s\n%s\n" % (MARKER, STALE),
            os.path.join(memory, "topic_history.md"): "# t\n%s\n%s\n" % (MARKER, STALE),
            os.path.join(memory, "topic_live.md"): "# t\n%s\n%s\n" % (STALE, MARKER),
            os.path.join(memory, "topic_undated.md"):
                "# t\n**SUPERSEDED:** see below.\n%s\n" % STALE,
        }
        for p, body in files.items():
            with open(p, "w") as f:
                f.write(body)
        got = {}
        for p in memory_surfaces(claude_md, memory):
            with open(p) as f:
                got[os.path.basename(p)] = [h["line"] for h in scan_text(
                    f.read(), p, history_below_marker=keeps_history(p, memory))]
    # A retired phrase in ~/.claude/CLAUDE.md fires.
    assert got["CLAUDE.md"] == [2], "selftest: CLAUDE.md %s" % got["CLAUDE.md"]
    # MEMORY.md is fully live: its marker exempts nothing.
    assert got["MEMORY.md"] == [3], "selftest: MEMORY.md %s" % got["MEMORY.md"]
    # The same phrase under a dated marker in a topic file is history.
    assert got["topic_history.md"] == [], "selftest: history %s" % got["topic_history.md"]
    # Above the marker it is still a live instruction.
    assert got["topic_live.md"] == [2], "selftest: live %s" % got["topic_live.md"]
    # An undated marker is a mute switch, not a record: it exempts nothing.
    assert got["topic_undated.md"] == [3], "selftest: undated %s" % got["topic_undated.md"]


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--json", action="store_true")
    p.add_argument("--selftest", action="store_true")
    p.add_argument("--agents", default=AGENTS)
    p.add_argument("--skills", default=SKILLS)
    p.add_argument("--tasks", default=TASKS)
    p.add_argument("--brain", default=BRAIN)
    p.add_argument("--repo", default=REPO)
    p.add_argument("--claude-md", default=CLAUDE_MD)
    p.add_argument("--memory", default=MEMORY)
    # The clock the "read may be stale" downgrade is judged on. Real time by default, so
    # production behaviour is unchanged; a test pins it instead of inheriting the hour the
    # suite happens to run at. Before this existed, every clean-run case in
    # tests/agent-estate-drift.test.js exited 2 between 00:00 and 06:59 London, so npm test
    # was red overnight and merge-pr.py refused PR #884 at 01:21 on 5 Nov 2026
    # (finding 20261105-agent-dispatch-1210).
    p.add_argument("--now", default=None,
                   help="ISO timestamp to judge the pre-sweep staleness window on (tests)")
    # Same signal as ESTATE_DRIFT_SWEEP_DONE=1, as a FLAG (finding
    # 20261114-agent-dispatch-1310 / 1308). The ceo-agent slot ran
    # `ESTATE_DRIFT_SWEEP_DONE=1 python3 .../agent-estate-drift.py`, and the
    # headless allowlist in scripts/agent-tools.sh grants `Bash(python3:*)`,
    # which matches on the command's first word. An env assignment in front of
    # it is not `python3`, so the permission layer refused Step 0 and the 06:45
    # CEO slot died on four mornings running (13-15 Nov 2026), taking the daily
    # huddle and the nightly memory sweep with it. A flag needs no prefix, so
    # the command the slot runs starts with python3 and is allowed.
    p.add_argument("--sweep-done", action="store_true",
                   help="the caller's memory sweep has already written today's ruling notes "
                        "(same meaning as %s=1)" % SWEEP_DONE_ENV)
    # CHECK 4 — IS EVERY MAIN BRAIN PAGE CHECKED? (Kevin, 2 Dec 2026). scripts/brain-pages-check.py.
    # auto: against another --brain (a fixture estate built for checks 1 to 3) it is off. Against
    # the LIVE vault it raises the Quality Checker's one task ONLY as the real scheduled job (see
    # live_job); with --now, or under a test runner, it reports and never raises. A test once ran
    # this with --now and no --brain and would have created a real task. `report` never raises;
    # `on` always does; `off` skips it.
    p.add_argument("--brain-pages", choices=("auto", "on", "report", "off"), default="auto")
    a = p.parse_args(argv)
    now = None
    if a.now:
        try:
            now = dt.datetime.fromisoformat(a.now)
        except ValueError:
            p.error("--now is not an ISO timestamp: %s" % a.now)
    if a.selftest:
        return selftest()
    code, res = run(a.agents, a.skills, a.tasks, a.brain, a.repo,
                    a.claude_md, a.memory)
    # Before the sweep has written, a clean answer is only an early one (1156).
    stale = read_may_be_stale(
        now, env=dict(os.environ, **{SWEEP_DONE_ENV: "1"}) if a.sweep_done else None)
    if stale and code == 0:
        code, res = 2, dict(res, reason=stale)
    if a.json:
        print(json.dumps(res, indent=2))
    if code == 2:
        print("CANNOT VERIFY: %s" % res["reason"], file=sys.stderr)
        return 2
    if not a.json:
        for h in res["hits"]:
            print("STALE  %s:%d  [%s]  ->  %s\n       %s"
                  % (h["file"].replace(HOME, "~"), h["line"], h["retired"],
                     h["fix"], h["text"]))
        for r in res["rulings_behind"]:
            print("BEHIND ESTATE.md (as at %s) has not absorbed: %s"
                  % (res["stamp"], r))
        if res.get("withdrawal", {}).get("code") == 1:
            print(res["withdrawal"]["message"])
    # CHECK 3 — DID THE NEW RULE ARRIVE? (Kevin, 7 Oct 2026)
    #
    # Checks 1 and 2 are both NEGATIVE: retired wording must be gone, and ESTATE.md must not be
    # behind a ruling. Neither can see an ABSENCE. On 7 Oct the reporting rule that forbids
    # presenting an unread figure as checked was in Kevin's global file and in the CEO's own
    # instructions, and in 0 of the 24 agent definitions — so three heads wrote that morning's
    # brief from figures they had not read and the run reported green. His ruling: find the
    # overarching fix, not another patch. This is the positive half.
    binding = binding_rules_verdict()
    if not a.json and binding["code"]:
        print(binding["message"])
    if binding["code"] == 2 and code == 0:
        print("CANNOT VERIFY: %s" % binding["message"], file=sys.stderr)
        return 2
    if binding["code"] == 1:
        code = code or 1

    mode = a.brain_pages
    if mode == "auto":
        if os.path.abspath(a.brain) != os.path.abspath(BRAIN):
            mode = "off"
        else:
            mode = "on" if live_job(a.brain, a.now) else "report"
    pages = {"code": 0, "red": 0, "message": ""}
    if mode != "off":
        pages = brain_pages_verdict(a.brain, a.agents, a.skills,
                                    [a.tasks, os.path.join(a.repo, ".claude", "scheduled-tasks")],
                                    raise_task=(mode == "on"), today=now.date() if now else None,
                                    live=live_job(a.brain, a.now))
        if not a.json and pages["code"]:
            print(pages["message"])
        if pages["code"] == 2 and code == 0:
            print("CANNOT VERIFY: %s" % pages["message"], file=sys.stderr)
            return 2
        if pages["code"] == 1:
            code = code or 1

    summary = ("estate drift: %d stale lines, %d rulings behind, %d agents missing the binding "
               "rules, %d brain pages red, %d files scanned (%d of them CLAUDE.md and memory)"
               % (len(res["hits"]), len(res["rulings_behind"]), binding["offenders"],
                  pages["red"], res["files_scanned"], res["memory_files_scanned"]))
    # In --json mode stdout is the JSON document and nothing else, or the caller
    # cannot parse a clean run (the first version printed the summary after it).
    print(summary, file=sys.stderr if (code or a.json) else sys.stdout)
    return code


def live_job(brain, now_arg, env=None):
    """True only for the real scheduled run: the live vault, no pinned --now, and no test
    runner (VITEST or CI) in the environment. Only then may check 4 write anything."""
    env = os.environ if env is None else env
    return (os.path.abspath(brain) == os.path.abspath(BRAIN) and not now_arg
            and not env.get("VITEST") and not env.get("CI"))


def brain_pages_verdict(brain, agents, skills, tasks, raise_task=False, today=None,
                        live=False, gate=None):
    """Check 4: every main brain page carries a check line under 30 days old.

    Delegated to scripts/brain-pages-check.py, so the daily job and the script run by hand
    can never disagree. A red page makes this job red; a vault it cannot read is code 2."""
    import importlib.util
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "brain-pages-check.py")
    try:
        spec = importlib.util.spec_from_file_location("brain_pages_check", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        today = today or dt.date.today()
        code, res = mod.run(brain, agents, skills, tasks, today,
                            state_path=mod.STATE_FILE if live else None)
        if raise_task and code != 2:
            res["task"] = mod.raise_task(res, today, gate=gate)
    except Exception as exc:                                    # noqa: BLE001 - any failure here is "cannot verify"
        return {"code": 2, "red": 0,
                "message": "the brain page check could not run (%s)" % str(exc)[:200]}
    if code == 2:
        return {"code": 2, "red": 0, "message": "brain pages: %s" % res["reason"]}
    red = sum(1 for r in res["pages"] if r["verdict"] in mod.RED)
    task = res.get("task") or {}
    if task.get("ok") is False:
        code = 1
    message = mod.report(code, res)
    if task:
        message += "\nbrain check task: %s %s" % (task.get("action"), task.get("name", ""))
        if task.get("ok") is False:
            message += " (FAILED: %s)" % str(task.get("why") or "")[:200]
    return {"code": code, "red": red, "message": message}


def binding_rules_verdict():
    """Check 3: every agent carries the current block from BINDING-RULES.md.

    Delegated to scripts/agent-binding-rules.py rather than reimplemented, so the daily job and
    the test gate can never disagree with the pusher about what "current" means.
    """
    import importlib.util
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agent-binding-rules.py")
    try:
        spec = importlib.util.spec_from_file_location("agent_binding_rules", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    except Exception as exc:                                    # noqa: BLE001 - any failure here is "cannot verify"
        return {"code": 2, "offenders": 0,
                "message": "the binding-rules check could not be loaded (%s)" % str(exc)[:200]}
    block = mod.source_block()
    files = mod.agent_files()
    if not block:
        return {"code": 2, "offenders": 0,
                "message": "no binding-rules block found in %s" % mod.SOURCE_NAME}
    if len(files) < mod.MIN_AGENTS:
        return {"code": 2, "offenders": 0,
                "message": "only %d agent file(s) readable (expected %d+); "
                           "'every agent is compliant' off an emptied folder is not a pass"
                           % (len(files), mod.MIN_AGENTS)}
    bad = []
    for f in files:
        have, markers = mod.agent_block(f)
        if not markers or have != block:
            bad.append(f.name)
    if not bad:
        return {"code": 0, "offenders": 0,
                "message": "binding rules: all %d agents current" % len(files)}
    return {"code": 1, "offenders": len(bad),
            "message": ("BINDING RULES missing or stale in %d of %d agents: %s\n"
                        "       Fix with: python3 scripts/agent-binding-rules.py --push"
                        % (len(bad), len(files), ", ".join(bad)))}


if __name__ == "__main__":
    sys.exit(main())
