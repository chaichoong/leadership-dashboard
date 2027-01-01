#!/usr/bin/env python3
"""create-agent-task.py — THE create-time duplicate gate for agent-raised tasks.

Kevin's rule (25 Aug 2026): one subject = one open task. Chasers, follow-ups
and new developments on a matter are folded into the existing task, never
raised as siblings. The AI Agents page DETECTS leaks after the fact (the
Duplicates lane, keyed by dupeTaskKey in os/agents/index.html); this script
is the PREVENTION half, sitting in front of every scripted task create.

Every skill that creates agent tasks (inbound-email-triage Step 4/4b,
inbound-messages-sweep Step 5) calls this instead of a bare curl POST:

    python3 scripts/create-agent-task.py create --fields-json '<json keyed by
        Airtable field ID, exactly the payload the skill already specifies>'

    An approved task whose job is to raise a new task of its own (one email per
    contractor) adds `--parent <approved task id>`: never folded into a sibling.

Behaviour:
  * No open task shares the subject  -> POST creates it (unchanged payload).
  * An open task shares the subject AND the sender agrees -> PATCH folds the
    new item into that task (description appended, status/due/priority
    refreshed, an audit comment left) and NOTHING is created.
  * The subject matches but the sender differs -> CREATE anyway. Folding two
    different counterparties' matters into one task is worse than a
    duplicate: a tier-1 creditor letter must never land inside another
    creditor's thread. The page's Duplicates lane flags the pair for Kevin.

The subject key is dupe_task_key(), a line-for-line port of dupeTaskKey in
os/agents/index.html; tests/agents-dupe-task-key.test.js runs BOTH on the
same corpus and fails if they ever disagree, so the detector and this
preventer can never classify the same title differently.

CONTROL (the silent-zero trap, CLAUDE.md Airtable conventions): the gate
reads the open board, which always carries hundreds of tasks. Zero rows
means the read broke, not an empty business, and a broken existence check
that gates a create is exactly how duplicates get minted. On zero rows or
any API error the script EXITS NON-ZERO and creates nothing; the calling
skill counts the item unhandled and reports the failure.

  * The task IS an auto-reply (its name carries an "Automatic reply:"
    subject, or the scan flagged every message on its thread) -> REFUSED,
    exit 3, nothing created or updated. A machine receipt of something we
    sent is never a matter; the reference it carries belongs on the open
    task or the creditor plan, not in Kevin's approval gate (2 Sep 2026).

  * The Team Member is an AI agent no robot works (not dispatched, paused,
    planned or retired: the AI Bookkeeper is the known case) -> CREATED with
    a working agent instead (the Bookkeeper's work goes to the AI Analyst,
    anything else to the AI CEO), exit 0, `rerouted` in the JSON and a dated
    REROUTED line in Notes. Never a refusal: exit 3 means "auto-reply" to the
    inbox skills. A person or a blank owner is never moved, and anything that
    cannot be checked creates as given and says NOT CHECKED (15 Oct 2026).

    `--owner <agent file>` (e.g. `--owner worker-analyst`) sets Team Member to
    the agent the dispatcher works under that file, read from its own roster
    and confirmed live, so a skill never types a Team Members id.

Exit codes: 0 created/updated (JSON on stdout), 2 gate could not run
(broken read), 3 refused (auto-reply, never-a-card, a bad --parent; never an
owner problem), 4 created but a field did not stick, 1 anything else.
"""

import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta

BASE_ID = "appnqjDpqDniH3IRl"
TASKS = "tblqB8b22hKBL4PF1"

# Write-side field IDs, matching the triage create spec (the same map
# agent-dispatch.py's REVIEW_TASK_FIELDS mirrors).
F = {
    "name":         "fldgFjGBw6bTKJFCD",
    "status":       "fldx4qCw17UfrKpaN",
    "due":          "fld7XP8w8kbxfETV4",
    "hardDeadline": "fldZKzIxgyrQ8CG8a",
    "team":         "flduCtmQGpOA4eWaj",
    "priority":     "fldS21RwmwOqt71LI",
    "desc":         "fldRGhBQViKZKtkQ6",
    "inboundSender": "fldzf4xlbrQuktx0i",
    "inboundUrl":   "fldXf1p0vtHqOZcKl",
    "notes":        "fldR7apBzSp3oxFxz",
    # Same id as AF["sentForApprovalBy"] in agent-dispatch.py; the gate hides
    # an Approval row without it.
    "sentForApprovalBy": "fld30Yw8SWYVp049g",
    # Checkbox: Maintenance Ticket (js/config.js `maintenance`). A ticked task
    # is a repair, whatever its name says; the fold lane reads it first.
    "maintenance":  "fldSEUvVA98as1HW6",
    # Read only for --parent (25 Sep 2026): is the parent really approved?
    "approvalOutcome": "fldrHBSr6qoUfaKuZ",
    "approvedAt":   "fldr4Mvf2RzKvhZhi",
    # Links that say WHICH tenancy, tenant, house or room (28 Sep 2026): two
    # tasks linked to different records are two matters and never fold.
    "tenancies":    "fldmne4RYJU22ICub",
    "tenants":      "fld6ZcfEogJmeQj2c",
    "properties":   "fldZKFvEpJ6NZeFKz",
    "units":        "fldEW648YtTZ6j01n",
    # Read only when a new item repeats a task completed in the last
    # COMPLETED_JOIN_DAYS (16 Nov 2026): when it was completed, and why Kevin
    # decided as he did (agent-dispatch.py AF["verdictReason"]).
    "completion":   "fldFOi1SwEKuJRmdN",
    "verdictReason": "fldF9Bs4N5mttQvtl",
}

# Roy Lavin's Team Members row (same id as ROY_REC in task-manager.py and
# ROY_TEAM_MEMBER in inbound-triage.py). A task Roy holds is a repair job.
ROY_TEAM_MEMBER = "reclbdjfVev3bqNHS"

PRIORITY_RANK = {"Low": 0, "Medium": 1, "High": 2, "Urgent": 3}

# THE STATUSES A NEW TASK MAY CARRY (15 Sep 2026). Every surface reads Status:
# dispatch and loop-health key on Today/Overdue (plus due Upcoming), the gate
# on Approval, Kevin's board on the same three. The create used to POST
# whatever Status the agent passed with typecast on, so "Open" and
# "2026-09-10" became NEW select options silently and the tasks carrying them
# were on no surface at all (recOkNN9Ww0gGLUYT, recDlEl2CwfONU9VL,
# recHk3VZZ9d8utk7w, recaCaQJvw17iDhKm). Anything outside this set — or no
# Status at all — becomes Today, with a Notes line saying what was passed, and
# the create is sent with typecast OFF so a select field can never grow an
# option from a typo again. Overdue is derived by the board, never set on
# create. Guarded by the selftest and the open-task-status-is-a-board-status
# invariant in scripts/check-data-invariants.py.
NEW_TASK_STATUSES = ("Today", "Upcoming", "Approval")
STATUS_FIX_MARK = "— create-agent-task] Status "


def normalise_status(fields, stamp):
    """Force a board status onto a new task's fields, in place. Returns the
    note line written when the passed value was replaced, else None."""
    raw = _sel_name(fields.get(F["status"]))
    # Approval is a board status ONLY with a sender: the gate formula requires
    # Sent For Approval By, so an Approval row without one is exactly the
    # invisible card the approval-row-carries-its-sender invariant hunts.
    has_sender = bool([x for x in (fields.get(F["sentForApprovalBy"]) or []) if x])
    if raw in NEW_TASK_STATUSES and (raw != "Approval" or has_sender):
        fields[F["status"]] = raw
        return None
    passed = f"{raw!r}" if raw else "nothing"
    why = ("Approval with no Sent For Approval By is on no surface"
           if raw == "Approval" else
           f"not a board status (allowed: {', '.join(NEW_TASK_STATUSES)})")
    line = (f"[{stamp} {STATUS_FIX_MARK}{passed} was passed on create; {why}, so "
            "this task was set to Today rather than left invisible.")
    fields[F["status"]] = "Today"
    existing = str(fields.get(F["notes"]) or "").rstrip()
    fields[F["notes"]] = (existing + "\n\n" + line).strip()
    return line

# Personal-mailbox providers: a shared domain proves nothing about identity,
# so only an EXACT address match folds. A private (corporate) domain match
# is enough — creditors rotate individual senders behind one domain.
PUBLIC_MAIL_DOMAINS = {
    "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.co.uk",
    "live.com", "live.co.uk", "yahoo.com", "yahoo.co.uk", "icloud.com",
    "me.com", "mac.com", "aol.com", "btinternet.com", "sky.com", "proton.me",
    "protonmail.com",
}

# Statuses that mean the task is finished with; everything else is "open".
CLOSED_STATUSES = {"Completed", "Cancelled"}


# ─── AN AUTO-REPLY NEVER BECOMES A TASK (2 Sep 2026) ────────────────
#
# Between 28 Aug and 1 Sep 2026 Kevin was asked to approve FOUR tasks whose
# only content was a council's automatic receipt of an email he had already
# approved and sent (Burnley "Automatic reply: Liability Order…", three Fylde
# "Thank you for contacting… logged with reference CSV-…"). Each one had
# been created by the triage skill's stranded-mail rescue (a labelled thread
# with no OPEN task looks stranded once the real task completes), handed to
# a role agent, and came back as a "NO ACTION REQUIRED" briefing or a CLOSE
# PROPOSAL that still needed his tap. Kevin's ruling: these must never reach
# the approval gate.
#
# The machine signal is read here, in the gate every task create passes
# through, and shared with the triage scan (inbound-triage.py imports it) so
# the flag and the refusal can never disagree. Three signals, strongest
# first: RFC 3834 / Exchange headers, the "Automatic reply:" subject family,
# and an acknowledgement-shaped body (a receipt phrase, no question, no ask).
# The ONE header that is a signal on its own: "auto-replied" is the RFC 3834
# word for "a mailbox answered by itself". Nothing else is. "auto-generated"
# and Exchange's x-auto-response-suppress ride on bank alerts, e-signature
# requests, Stripe notices and spam too — mail that can carry a real ask —
# and on the live lane-12 corpus (2 Sep 2026) x-auto-response-suppress alone
# flagged a phishing mail and nothing useful. The worker still returns those
# headers; they are evidence for a human reading the digest, not a rule.
AUTO_REPLY_DEFINITIVE_HEADER = ("auto-submitted", "auto-replied")

# A bounce is auto-replied too (mailer-daemon sets it), but a bounce means
# something Kevin sent did NOT arrive — that is a task, never a receipt.
BOUNCE_SENDER_RE = re.compile(r"^(?:mailer-daemon|postmaster)@", re.I)
BOUNCE_SUBJECT_RE = re.compile(
    r"delivery status notification|undeliverable|mail delivery fail|"
    r"delivery failure|returned mail|delivery has failed", re.I)

# Anchored at the START on purpose: "RE: Automatic reply: …" is a human
# writing back inside the auto-reply's thread, and that is live conversation.
AUTO_REPLY_SUBJECT_RE = re.compile(
    r"^\s*(?:\[[^\]]{1,40}\]\s*)?"
    r"(?:automatic reply|automated (?:reply|response)|auto[- ]?(?:reply|response)"
    r"|autoreply|autoresponse|out of (?:the )?office|ooo\s*[:\-\u2013\u2014])\b",
    re.I,
)

# Receipt phrases as they actually arrive (Fylde, Burnley, SSE, UK Search,
# 28 Aug – 1 Sep 2026). The body test needs one of these in the UNQUOTED
# part AND no question AND no instruction phrase — a human who acknowledges
# and then asks for something is a task.
# RECEIPT language only — "we got what you sent". Generic machine markers
# ("do not reply to this email", "this is an automated message") are NOT
# here on purpose: a bank alert or a Stripe "action required" notice carries
# them too, and those can hold a real ask. Back-tested 2 Sep 2026 against
# the 100 most recent lane-12 messages: the 8 behind the four wrongly-gated
# tasks flag, nothing human does.
ACK_BODY_PHRASES = (
    "thank you for contacting", "thanks for contacting",
    "your email has been received", "your message has been received",
    "your request has been received", "your enquiry has been received",
    "we have received your", "has been logged with reference",
    "your request has been logged", "your email has reached",
    "we aim to respond", "we aim to reply", "we aim to send an initial reply",
    "will receive an initial response", "we will respond within",
    "has been forwarded to our", "we have forwarded your",
    "acknowledgement of receipt", "acknowledge receipt",
)
# An ask, or a position taken, means a person is talking — task it.
ACK_BODY_VETO_PHRASES = (
    "please provide", "please send", "please confirm", "please complete",
    "please sign", "please pay", "you must", "you need to", "you are required",
    "we require", "we need you to", "by return",
    "not accept", "do not agree", "disagree", "dispute", "reject", "refuse",
    "deny", "withdraw", "terminate", "breach", "proceedings", "court",
)
QUOTED_BODY_RE = re.compile(
    r"(?:^|\n)\s*(?:>|from:|-----original message-----|on .{5,120} wrote:)",
    re.I,
)


def unquoted_body(body):
    """The sender's own words: everything above the first quoted block."""
    text = str(body or "").replace("\r", "")
    m = QUOTED_BODY_RE.search(text)
    if m:
        text = text[:m.start()]
    return text


def auto_reply_signal(headers, subject, body):
    """The reason this message is a machine reply, or None. Pure.

    Order: a bounce is never one; then the definitive header; the subject
    family; then a receipt phrase in the sender's own words — and the body
    disagrees the moment it asks a question, gives an instruction, or takes
    a position."""
    hdrs = {str(k).lower(): str(v) for k, v in (headers or {}).items()}
    sender = hdrs.get("from", "")
    sender = sender[sender.rfind("<") + 1:].rstrip("> ").strip().lower()
    if BOUNCE_SENDER_RE.search(sender) or BOUNCE_SUBJECT_RE.search(str(subject or "")):
        return None
    dname, dvalue = AUTO_REPLY_DEFINITIVE_HEADER
    if hdrs.get(dname, "").strip().lower().startswith(dvalue):
        return "header %s: %s" % (dname, hdrs[dname].strip()[:40])
    if AUTO_REPLY_SUBJECT_RE.search(str(subject or "")):
        return "subject: %s" % str(subject).strip()[:50]
    own = unquoted_body(body)[:1200].lower()
    if "?" in own or any(v in own for v in ACK_BODY_VETO_PHRASES):
        return None
    for phrase in ACK_BODY_PHRASES:
        if phrase in own:
            return "body: %s" % phrase
    return None


# Task-name prefixes the skills add before the subject; the subject test
# must see past them.
TASK_NAME_PREFIX_RE = re.compile(
    r"^\s*(?:inbound(?:\s*\(follow-up\))?|maintenance|post|calendar|sourcing)\s*:\s*", re.I)

THREAD_URL_RE = re.compile(r"#(?:all|inbox)/([0-9a-f]{8,})")

# The diary lane's task name (inbound-email-triage Step 4d, Kevin 18 Oct 2026).
CALENDAR_TASK_PREFIX = "CALENDAR:"


def calendar_task(name):
    """True for a diary task: its name opens with the CALENDAR: lane prefix."""
    return str(name or "").lstrip().upper().startswith(CALENDAR_TASK_PREFIX)


# The buying lane's task name (inbound-email-triage rule 1d, Kevin 13 Nov 2026). The same prefix
# as agent_sourcing_format.SOURCING_TASK_PREFIX, which the dispatcher reads; this script imports
# no sibling, so the two are held equal by tests/sourcing-task-lane.test.js.
SOURCING_TASK_PREFIX = "SOURCING:"


def sourcing_task(name):
    """True for a buying task: its name opens with the SOURCING: lane prefix."""
    return str(name or "").lstrip().upper().startswith(SOURCING_TASK_PREFIX)


# A room enquiry (Kevin, 1 Dec 2026, build recOGFYwu0YZUiy3B): one person asking about the room on one site. Each
# person is answered once, by name of address, so two people must never share a task. The prefix and the reply are
# the same as in agent_email_format.py, which the send door reads; this script imports no sibling, so they are
# held equal by tests/room-enquiry-rule.test.js.
ROOM_ENQUIRY_PREFIX = "INBOUND: room enquiry"
ROOM_ENQUIRY_BODY = ("Hi, thanks for your message about the room on Chedburgh Place. Please fill in our two-minute form "
                     "and we will come back to you: www.agilelets.co.uk. Thanks, Roy, Agile Lets")


def room_enquiry_task(name):
    """True for a room enquiry task: its name opens with ROOM_ENQUIRY_PREFIX, in any case."""
    return str(name or "").lstrip().lower().startswith(ROOM_ENQUIRY_PREFIX.lower())


def room_enquiry_block(name):
    """What Customer Service does with this enquiry, by the site in the task's name, or "" for a site with no
    answer route. Written here, in our own code, so it is never outside content. It names no house outside the
    fixed reply: the send rule takes that reply out before it reads which house the task is about."""
    site = str(name or "").lower()
    if "gumtree" in site:
        return ("ROOM REPLY: Gumtree gives no reply address. Prepare this text for Kevin to paste into Gumtree, "
                "word for word:\n" + ROOM_ENQUIRY_BODY)
    if "openrent" in site:
        to = "the sender address of this task"
    elif "dssmove" in site or "dss move" in site:
        to = "the address on the Email line of the Details Requested email"
    else:
        return ""
    return ("ROOM REPLY: if this is a plain enquiry (no question beyond whether the room is available, no complaint, no "
            "other house or room, and this person has not had this reply before), submit a Correspondence email:\n"
            "FROM info@agilelets.co.uk\n"
            "TO the enquirer: " + to + "\n"
            "SUBJECT Re: followed by the email's subject\n"
            "Body exactly this, on one line, with nothing added:\n" + ROOM_ENQUIRY_BODY + "\n"
            "Anything else, write your usual card.")


# The date a diary task's name ends with ("CALENDAR: Dentist, Example Dental - Tue 27 Oct").
DIARY_DATE_RE = re.compile(
    r"\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b", re.I)


def diary_date(name):
    """(day, month) of a diary task's date, or None. The date is the FIRST one in the
    name's last " - " part ("... - Sat 31 Oct (was 24 Oct)" is 31 Oct), so a street
    or a note earlier in the name is never read as the date."""
    tail = str(name or "").rsplit(" - ", 1)[-1]
    found = DIARY_DATE_RE.findall(tail) or DIARY_DATE_RE.findall(str(name or ""))[-1:]
    return (int(found[0][0]), found[0][1].lower()) if found else None


def fold_on_another_date(name_a, name_b):
    """Why two diary tasks may not fold into one, or "" (Kevin, 18 Oct 2026).

    Fold-only and Python-only, like fold_on_a_number_only. The word pass drops
    weekday and month words and bare numbers, so "Hygienist - Thu 12 Nov" and
    "Dentist check-up - Tue 27 Oct" from one surgery read as one matter; folded,
    the second appointment never reaches Kevin's diary. Two diary tasks fold
    only when both names carry the same date. Quiet on any other pair."""
    if not (calendar_task(name_a) and calendar_task(name_b)):
        return ""
    a, b = diary_date(name_a), diary_date(name_b)
    if not a or not b:
        return "a diary task whose name carries no date is never folded"
    if a != b:
        return "two diary tasks on different dates are two diary entries"
    return ""


def scan_cache_path():
    """The triage scan cache (message id -> sender, subject, threadId,
    auto_reply), written by inbound-triage.py scan. Same env override so a
    test can point both scripts at one directory."""
    base = os.environ.get("INBOUND_TRIAGE_DIR") or os.path.join(
        os.path.expanduser("~"), "knowledge-os/logs/inbound-triage")
    return os.path.join(base, "scan-cache.json")


def load_scan_cache():
    try:
        with open(scan_cache_path()) as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


# ─── THE LETTER'S OWN `Deadline:` LINE IS NOT A JUDGEMENT CALL ──────────
#
# 4 Sep 2026, finding 20260904-daily-ops-450. The post-manager routine OCRs
# every scanned letter, lifts the one date that matters out of its prose and
# emails it to Kevin on a line of its own:
#
#     Deadline: 2026-09-29          (or "Deadline: none")
#
# Nothing in the AGENT path ever read that line. follow-up.html has read it
# since 25 Aug 2026 (parseDeadlineLine), but inbound triage — the path that
# has created every post task since the labels started routing to agents on
# 24 Aug — left both Due Date and Hard Deadline entirely to the model's
# judgement. Measured on 4 Sep 2026: 448 tasks carry `POST:` in their name and
# SIX are marked Hard Deadline, and not one of the 448 has a `Deadline:` line
# anywhere in its description, because the description only ever held a
# truncated Gmail snippet that stops before the line. So the date never
# reached Airtable at all, and every downstream guard that keys on Hard
# Deadline — loop-health's "deadline" rule, the daily
# `hard-deadline-passed-still-open` invariant — has been looking at an empty
# field and reporting nothing wrong.
#
# The fix is deterministic on purpose. A stated date is read by regex out of
# the full email body at scan time and stamped here; the model is not asked.
# `hard_deadline_correction` below stays as the fallback for mail that carries
# no such line, and never overrides a parsed one.
DEADLINE_MARKER = "DEADLINE FROM THE LETTER: "

# The line survives quoting (`> Deadline: …`) and HTML-escaped quoting
# (`&gt; Deadline: …`), which is the shape it actually arrives in.
POST_DEADLINE_LINE_RE = re.compile(
    r"^[>\s]*(?:DEADLINE FROM THE LETTER|Deadline)\s*:\s*(\S+)",
    re.I | re.M)

# What the post-manager writes when the letter genuinely names no date.
DEADLINE_NO_DATE_WORDS = {"none", "n/a", "na", "nil", "unknown", "tbc", "-", ""}


def _iso_or_none(value):
    """A whole YYYY-MM-DD date, or None. Anchored at both ends: the
    post-manager is told to write exactly that, and half-reading something
    longer ("2026-09-29/2026-10-02") would invent a hard date, which is the
    one date the rest of the system refuses to move. A missing zero
    ("2026-9-5") is still unambiguous, so it is read rather than dropped —
    dropping a real deadline is the bug this whole path exists to fix."""
    m = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})$", str(value or "").strip())
    return _mk(int(m.group(1)), int(m.group(2)), int(m.group(3))) if m else None


def parse_deadline_line(text):
    """The date stated on a `Deadline:` line, as YYYY-MM-DD, or None.

    Deterministic twin of parseDeadlineLine() in follow-up.html. Returns None
    for: no line, `Deadline: none`, an unparseable date, and — deliberately —
    two lines stating DIFFERENT dates, because we then do not know which one
    the letter meant. A past date is returned like any other: a response
    window that has already closed is exactly what Kevin must be shown."""
    body = str(text or "").replace("\r", "").replace("&gt;", ">")
    found = set()
    for m in POST_DEADLINE_LINE_RE.finditer(body):
        value = m.group(1).strip()
        if value.lower().strip(".,;") in DEADLINE_NO_DATE_WORDS:
            continue
        parsed = _iso_or_none(value)
        if parsed:
            found.add(parsed)
    return found.pop().isoformat() if len(found) == 1 else None


def deadline_from_letter(fields, cache):
    """(iso, where it was read) for the deadline this task's mail states.

    Two sources, in order of authority: the task's own name and description
    (a caller that pasted the letter through), then the triage scan cache,
    which parses the line out of the FULL Gmail body at scan time — the only
    moment the whole body exists. The description never holds it, because it
    carries a truncated snippet."""
    text = "%s\n%s" % (fields.get(F["name"], ""), fields.get(F["desc"], ""))
    iso = parse_deadline_line(text)
    if iso:
        return (iso, "the task's own text")
    threads = THREAD_URL_RE.findall(str(fields.get(F["inboundUrl"], "")))
    found = set()
    for tid in threads:
        for v in (cache or {}).values():
            if isinstance(v, dict) and v.get("threadId") == tid and v.get("deadline"):
                found.add(str(v["deadline"]))
    return (found.pop(), "the scanned email body") if len(found) == 1 else None


def apply_letter_deadline(fields, cache):
    """Stamp Due Date and Hard Deadline from the letter's stated deadline.

    Mutates `fields` and returns the explanation, or None when the mail states
    no date. Both writes happen together: a Due Date without the flag is a
    date the auto-rescheduler rolls away, and the flag without the date is a
    guard with nothing to check. The marker line is appended so the date is
    visible on the task itself, and so the live invariant can see it."""
    got = deadline_from_letter(fields, cache)
    if not got:
        return None
    iso, source = got
    fields[F["due"]] = iso
    fields[F["hardDeadline"]] = True
    desc = str(fields.get(F["desc"], "") or "")
    if DEADLINE_MARKER not in desc:
        fields[F["desc"]] = (desc.rstrip() + "\n\n" + DEADLINE_MARKER + iso).strip()
    return ("Due Date set to %s and Hard Deadline ticked from the `Deadline:` "
            "line in %s" % (iso, source))


# ─── A HARD DEADLINE IS THE DATE THE LETTER STATES ───────────────────────
#
# 4 Sep 2026, finding 20260904-daily-ops-phase2-447. The daily
# `hard-deadline-passed-still-open` invariant showed nine open tasks past their
# date, and two of them were not late at all:
#
#   "INBOUND: Simarc - pay ground rent GBP 6 by 29 Sep …"   Due Date 2026-09-01
#   "INBOUND: HMRC formal compliance check … respond by Sep 17"  Due Date 2026-09-01
#
# Both carried the day the MAIL ARRIVED, not the deadline the mail states — the
# deadline was sitting in the task's own name the whole time. Two costs, and the
# second is the worse one: Kevin is chased about work that is not yet due, and
# the invariant that exists to catch genuinely missed legal windows fills with
# false alarms until nobody reads it.
#
# The correction is deliberately timid. It only ever moves a due date LATER, and
# only when the text states one unambiguous date with a real deadline word in
# front of it. Two different dates in one message means we do not know which is
# the deadline, so nothing is touched — a wrong hard date is worse than a
# receipt date, because a hard date is what other code refuses to move.
MONTHS = {m: i for i, m in enumerate(
    ["jan", "feb", "mar", "apr", "may", "jun",
     "jul", "aug", "sep", "oct", "nov", "dec"], start=1)}

# "by 29 Sep", "before 17 September 2026", "no later than 29/09/2026",
# "due by 2026-09-29", "deadline 17 Sep".
_LEAD = r"(?:by|before|due(?:\s+by)?|no\s+later\s+than|deadline(?:\s+of|\s+is)?|on\s+or\s+before|not\s+later\s+than)"
_MON = r"(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*"
DEADLINE_RES = (
    # by 29 Sep 2026 / by 29 September
    re.compile(_LEAD + r"\s+(\d{1,2})(?:st|nd|rd|th)?\s+" + _MON + r"\.?(?:\s+(\d{4}))?", re.I),
    # by Sep 17 2026 / by September 17th
    re.compile(_LEAD + r"\s+" + _MON + r"\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?", re.I),
    # by 2026-09-29
    re.compile(_LEAD + r"\s+(\d{4})-(\d{2})-(\d{2})", re.I),
    # by 29/09/2026 or 29/09/26 — UK order, which is what every letter here uses
    re.compile(_LEAD + r"\s+(\d{1,2})/(\d{1,2})/(\d{2,4})", re.I),
)


def _mk(year, month, day):
    try:
        return date(year, month, day)
    except ValueError:
        return None


# A bare "by 29 Sep" has to be given a year, and getting that wrong is how a
# timid correction turns into a wild one: anchored to the DUE date, "pay by
# 1 Sep" on a task due 20 Sep resolved to 1 September of the FOLLOWING YEAR.
# So the year is chosen around TODAY, allowing a recently-passed date (a letter
# quoting a deadline that has just gone by is ordinary) but not a distant one.
BACKDATE_GRACE_DAYS = 45
# And a hard deadline more than half a year past the day the item arrived is a
# misparse, not a deadline. Nothing in this domain — pay by, respond by, court
# date, licence renewal chase — lands that far out on a single letter.
MAX_DEADLINE_HORIZON_DAYS = 180


def stated_deadlines(text, today):
    """Every explicit deadline date the text states, as a sorted list.

    `today` anchors a bare month-and-day: the occurrence nearest to now, which
    may be up to BACKDATE_GRACE_DAYS in the past but is otherwise in the
    future."""
    text = str(text or "")
    found = set()
    floor = today - timedelta(days=BACKDATE_GRACE_DAYS)

    def resolve(month, day, year=None):
        if year:
            year = int(year)
            if year < 100:
                year += 2000
            return _mk(year, month, day)
        cands = [d for d in (_mk(y, month, day)
                             for y in (today.year - 1, today.year, today.year + 1))
                 if d and d >= floor]
        return min(cands) if cands else None

    for m in DEADLINE_RES[0].finditer(text):
        mon = MONTHS.get(m.group(2)[:3].lower())
        if mon:
            found.add(resolve(mon, int(m.group(1)), m.group(3)))
    for m in DEADLINE_RES[1].finditer(text):
        mon = MONTHS.get(m.group(1)[:3].lower())
        if mon:
            found.add(resolve(mon, int(m.group(2)), m.group(3)))
    for m in DEADLINE_RES[2].finditer(text):
        found.add(_mk(int(m.group(1)), int(m.group(2)), int(m.group(3))))
    for m in DEADLINE_RES[3].finditer(text):
        found.add(resolve(int(m.group(2)), int(m.group(1)), m.group(3)))
    return sorted(d for d in found if d)


def hard_deadline_correction(fields, today):
    """(iso_date, why) when a hard-deadline Due Date contradicts the date the
    task's own text states, else None.

    Fires only when ALL of these hold, because each one is a way to be wrong:
      * the task is marked Hard Deadline and carries a Due Date;
      * its name or description states EXACTLY ONE deadline date;
      * that date is LATER than the Due Date given.
    The last is the whole point: a due date earlier than the stated deadline is
    the receipt date. A stated date EARLIER than the due date is left alone —
    that is a date already dealt with, or a date we have misread, and pulling a
    deadline forward invents an obligation."""
    if not fields.get(F["hardDeadline"]):
        return None
    due = str(fields.get(F["due"]) or "")[:10]
    if not due:
        return None
    try:
        due_date = date.fromisoformat(due)
    except ValueError:
        return None
    text = "%s\n%s" % (fields.get(F["name"], ""), fields.get(F["desc"], ""))
    stated = stated_deadlines(text, today)
    if len(stated) != 1:
        return None
    if stated[0] <= due_date:
        return None
    if (stated[0] - due_date).days > MAX_DEADLINE_HORIZON_DAYS:
        return None
    return (stated[0].isoformat(),
            "Due Date was %s but the task states a deadline of %s; %s is the "
            "date the item arrived, not the date it is due"
            % (due, stated[0].isoformat(), due))


def auto_reply_refusal(fields, cache):
    """Why this create must be refused, or None. Two reads: the task name
    carries an auto-reply subject, or every scanned message on the thread(s)
    the task points at was flagged by the scan."""
    name = str(fields.get(F["name"], ""))
    while TASK_NAME_PREFIX_RE.search(name):      # "INBOUND (follow-up): INBOUND: …"
        name = TASK_NAME_PREFIX_RE.sub("", name, count=1)
    if AUTO_REPLY_SUBJECT_RE.search(name):
        return "task name is an auto-reply subject (%s)" % name.strip()[:60]
    # A DIARY CARD comes from the date, not the reply (Kevin, 18 Oct 2026): a booking
    # confirmation is machine-sent ("we have received your booking for 22 Oct"), and
    # that date is exactly what the CALENDAR: task is for. The name test above holds.
    if calendar_task(fields.get(F["name"])):
        return None
    threads = THREAD_URL_RE.findall(str(fields.get(F["inboundUrl"], "")))
    for tid in threads:
        on_thread = [v for v in cache.values()
                     if isinstance(v, dict) and v.get("threadId") == tid]
        if on_thread and all(v.get("auto_reply") for v in on_thread):
            return ("every scanned message on thread %s is an auto-reply (%s)"
                    % (tid, on_thread[0].get("auto_reply")))
    return None


# NEVER A CARD (Kevin, 17 Sep 2026, tranche 3 interview). Two classes are
# decided by text a machine can read, so they are refused here, at the gate
# every create passes, rather than left to each agent's judgement:
#   * a company that no longer trades (Two Chefs, Cafe @ Highgate, Social
#     Housing Holdings). Anything legal about them (the Official Receiver, a
#     court claim, a liquidator, a solicitor) is still created: a legal matter
#     is never refused on a name match, whichever company it concerns.
#   * a payment or payout failure under £25 (a £1.42 GoCardless payout).
#     Anything mentioning rent, arrears or a tenant is created: a failed rent
#     collection is the rent process, whatever the amount.
# Kevin's evidence: of 37 reasoned inbox rejections from 27 Aug to 17 Sep,
# four were Stripe or Revolut notices for dissolved companies and one a £1.42
# payout. Cold sales and account notices need judgement and stay in
# Knowledge/inbox-decision-protocol.md.
DISSOLVED_COMPANY_RE = re.compile(
    r"\btwo chefs\b|\bcafe\s*@?\s*highgate\b|\bcafehighgate\b|\bsocial housing holdings\b", re.I)
# A TAX ENQUIRY IS A LEGAL MATTER (finding 20261027-inbound-email-triage-1098).
# On 27 Oct 2026 the HMRC officer on compliance check CFS-0000000 sent seventeen
# further questions with a 27 Nov reply date. One question was about Social
# Housing Holdings, so DISSOLVED_COMPANY_RE matched; the pattern below had no
# word for HMRC, a compliance check, an enquiry or a penalty, so the gate
# refused the create and the triage skill archived the message as answered. A
# tier-1 HMRC enquiry with a hard deadline is the worst thing this rule can
# refuse, so the tax words are part of "a legal matter is never refused".
LEGAL_MATTER_RE = re.compile(
    r"official receiver|liquidator|insolvency service|\bcourt\b|\bclaim\b|solicitor|\blegal\b|"
    r"winding.up|disqualif|\bhmcts\b|tribunal|judg(?:e)?ment|bailiff|enforcement|"
    r"\bhmrc\b|compliance check|\benquir(?:y|ies)\b|\binvestigation\b|information notice|"
    r"\bpenalt(?:y|ies)\b|\btax(?:es|ation)?\b", re.I)
PAYMENT_WORD_RE = re.compile(
    r"\b(?:payment|payout|transfer|direct debit|collection)s?\b", re.I)
FAILED_WORD_RE = re.compile(r"\bfail(?:ed|s|ure)?\b", re.I)
RENT_WORD_RE = re.compile(r"\brent\b|arrears|tenan", re.I)
AMOUNT_RE = re.compile(r"(?:£|GBP\s?|\$|USD\s?|EUR\s?|€)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)"
                       r"|\b([0-9][0-9,]*\.[0-9]{2})\b", re.I)
SMALL_FAILURE_LIMIT = 25


# A GATE MUST NOT BE DEFEATED BY ITS OWN EXPLANATION (finding
# 20260925-inbound-email-triage-622). On 25 Sep 2026 the 17:00 triage run
# rescued two stranded items for companies Kevin has ruled never-a-card, and
# both descriptions ended "No legal wording." — so LEGAL_MATTER_RE found the
# bare word `legal` in the agent's own note SAYING there was nothing legal,
# the dissolved-company refusal was skipped, and recA7bNh8Bid06MjC and
# recm06Zfp44UK8Bdr were created and had to be cancelled by hand.
#
# The scan is not moved off the description: the description is real evidence,
# and a legal matter about a dissolved company (a liquidator, a claim form)
# often names it there and nowhere else. Kevin's rule is that such a matter is
# NEVER refused, so losing that text would be the worse bug.
#
# Instead the negation is read. A legal word directly preceded by a negator —
# "no legal wording", "nothing legal in it" — does not count. A legal word
# followed by one, "the liquidator has not yet responded", still does: the
# direction is what tells "there is nothing legal here" from "the legal thing
# has not happened yet".
NEGATED_LEGAL_RE = re.compile(
    r"\b(?:no|not|nothing|none|never|without|lacks?|absent)\b"
    r"(?:\W+\w+){0,2}\W+(?:" + LEGAL_MATTER_RE.pattern + r")", re.I)


def legal_matter_hit(text):
    """True when the text names a real legal matter, ignoring any legal word a
    negator directly introduces. Pure, so the selftest replays 25 Sep 2026."""
    return bool(LEGAL_MATTER_RE.search(NEGATED_LEGAL_RE.sub(" ", text or "")))


def never_a_card_refusal(fields):
    """Why Kevin ruled this create never becomes a card, or None."""
    text = "%s %s" % (fields.get(F["name"], ""), str(fields.get(F["desc"], ""))[:2000])
    company = DISSOLVED_COMPANY_RE.search(text)
    if company and not legal_matter_hit(text):
        return ("about %s, a company that no longer trades, with nothing legal in it "
                "(Kevin, 17 Sep 2026)" % company.group(0))
    if (PAYMENT_WORD_RE.search(text) and FAILED_WORD_RE.search(text)
            and not RENT_WORD_RE.search(text)):
        amounts = []
        for cur, bare in AMOUNT_RE.findall(text):
            try:
                amounts.append(float((cur or bare).replace(",", "")))
            except ValueError:
                continue
        if amounts and max(amounts) < SMALL_FAILURE_LIMIT:
            return ("a payment failure under GBP %d (%.2f) (Kevin, 17 Sep 2026)"
                    % (SMALL_FAILURE_LIMIT, max(amounts)))
    return None


# Words that describe ANY incident and so cannot identify one. Shared
# verbatim with DUPE_GENERIC in os/agents/index.html.
DUPE_GENERIC = {
    "a",
    "an",
    "and",
    "are",
    "as",
    "at",
    "be",
    "been",
    "by",
    "for",
    "from",
    "in",
    "is",
    "it",
    "its",
    "of",
    "on",
    "or",
    "re",
    "that",
    "the",
    "this",
    "to",
    "was",
    "were",
    "with",
    "action",
    "again",
    "asap",
    "check",
    "consider",
    "deal",
    "fix",
    "handle",
    "investigate",
    "look",
    "needs",
    "please",
    "repeatedly",
    "resolve",
    "review",
    "sort",
    "urgent",
    "broken",
    "error",
    "errors",
    "exceed",
    "exceeded",
    "exceeding",
    "fail",
    "failed",
    "failing",
    "failure",
    "failures",
    "issue",
    "issues",
    "problem",
    "problems",
    "api",
    "app",
    "apps",
    "google",
    "script",
    "scripts",
    "service",
    "services",
    "ref",
    "reference",
    "usage",
}

# Words that say WHEN, never WHICH (Kevin's ruling, 15 Sep 2026). The key
# keeps the first two distinctive words, so a card titled "CONTENT (OD): Fri
# 11 Sep, The offer: ..." keyed to `fri sep` and every card on the same
# weekday collided: 19 of the 22 Approval cards on 15 Sep 2026 paired on the
# weekday and month alone. Full and short forms, because the Content Engine
# writes "Fri 11 Sep" and a scan writes "Friday 11 September". Shared verbatim
# with DUPE_DATE_WORDS in os/agents/index.html; drift-tested.
DUPE_DATE_WORDS = {
    "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
    "mon", "tue", "tues", "wed", "weds", "thu", "thur", "thurs", "fri", "sat", "sun",
    "january", "february", "march", "april", "may", "june", "july", "august",
    "september", "october", "november", "december",
    "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
}


def dupe_task_key(name):
    """THE INCIDENT ANCHOR. Line-for-line port of dupeTaskKey in
    os/agents/index.html; drift-tested in tests/agents-dupe-task-key.test.js.

    Rewritten 27 Aug 2026. The old key was "every significant word, in order",
    which caught a task differing only by a reference number and nothing else.
    Measured against the live queue that day it caught ZERO of the real
    duplicates: ten open tasks covering three incidents read as ten distinct
    subjects, because an AI writes the same incident up in fresh words each
    time. The Duplicates lane reported clean while the approvals gate held the
    duplicates.

    Two parts. THE LANE: a leading "INBOUND:" / "MAINTENANCE:" prefix is split
    off and kept, because a maintenance task and an inbound reply task about
    one thread are deliberately separate. Left in the words it ate one of the
    two subject slots and merged "Meetings Intake" with "Meetings to Supabase".
    THE SUBJECT: drop reference-like tokens, drop the generic vocabulary, keep
    the first two survivors, sort them. Falls back to the old full key when
    nothing distinctive survives, since an empty key would collide everything.
    """
    raw = str(name or "")
    lane = ""
    m = re.match(r"^([A-Za-z][A-Za-z ]*(?:\([^)]*\))?)\s*:\s*", raw)
    if m:
        lane = re.sub(r"[^a-z0-9]+", " ", m.group(1).lower()).strip()
        raw = raw[m.end():]
    s = re.sub(r"[^a-z0-9\s]", " ", raw.lower())
    words = [
        w for w in re.split(r"\s+", s)
        if w
        and not re.fullmatch(r"\d+", w)
        and not re.fullmatch(r"(?=(?:[^\d]*\d){3,})[a-z\d]+", w)
    ]
    distinctive = [w for w in words
                   if w not in DUPE_GENERIC and w not in DUPE_DATE_WORDS]
    # AN ADDRESS SAYS WHERE, NOT WHICH (28 Aug 2026). Two slots is not many,
    # and when the address leads the title it takes both: "18 Siddows Avenue —
    # garden complaint" and "18 Siddows Avenue — rent arrears" both keyed to
    # `avenue siddows` and folded into one another. Kevin has ~27 properties
    # with many open tasks each, so this was live. Place words now go to the
    # BACK of the queue for a slot rather than being dropped, because a task
    # whose whole subject is an address still needs a key.
    places = _place_tokens(words)
    ranked = [w for w in distinctive if w not in places] + \
             [w for w in distinctive if w in places]
    subject = " ".join(sorted(ranked[:2])) if ranked else " ".join(words).strip()
    return (lane + "|" + subject) if lane else subject


# ─── THE SECOND PASS: SAME MATTER, DIFFERENT WORDS (28 Aug 2026) ────
#
# Kevin, working the queue that morning: "there's still a lot where I seem to
# see some duplication, something referencing the same issue but with slightly
# different information."
#
# He was right. Measured against the 55 tasks waiting: the key above grouped
# them into 43 cards and missed SEVEN real pairs, every one of them the same
# matter written two different ways —
#
#   "Sefton Council HMO licence fee 150 unpaid 23 Viola St Bootle"
#   "pay Sefton landlord licence fee 150 GBP for 23 Viola Street Bootle"
#
#   "SMS reply from +447700900747"          (INBOUND lane)
#   "SMS from 447700900747 - maintenance"   (MAINTENANCE lane)
#
# Three reasons the key alone could not catch them:
#
#   1. IT KEEPS ONLY THE FIRST TWO DISTINCTIVE WORDS, SORTED. "Sefton Council"
#      and "pay Sefton" therefore differ, because `council` and `pay` both
#      survive as distinctive and only two slots exist.
#   2. IT DELETES EVERY NUMBER. A phone number or a house number is the
#      STRONGEST identity signal there is — two tasks quoting 447700900747 are
#      the same thread, whatever words surround them — and the key strips them
#      as reference noise.
#   3. IT SPLITS ON THE LANE PREFIX. Deliberate, and right for FOLDING (a
#      maintenance job and a reply about one thread are separate pieces of
#      work). Wrong for SHOWING him, which is what he was asking about.
#
# So this does not replace the key. The key is a fast exact bucket and keeps
# every catch it already has; this is a second pass over what it missed. A
# match is either.
#
# STRICTNESS IS A PARAMETER, because the two callers do different things:
#   fold  — destructive, one task absorbs another. Same lane required.
#   group — display only, in the approvals queue. Lane ignored, because a
#           thread appearing in two lanes is exactly the duplication he sees.
#
# THE LANE MEANS REPLY-VS-MAINTENANCE, NOTHING ELSE (Kevin, 15 Sep 2026).
# Until then the fold lane was the raw name prefix, so "INBOUND (follow-up):"
# vs "INBOUND:" and "COMPLIANCE:" vs "CORRESPONDENCE:" read as different lanes
# and refused to fold: rec2nZRQ1Y4ZXj9mA (a COMPLIANCE twin of the
# CORRESPONDENCE keeper recODSge5r6SZ3IqQ, same contractor, same EICR, same
# house) sat in his queue as two cards. Those prefixes say which agent wrote
# the task up, not what kind of obligation it is. The 28 Aug lesson stands:
# a maintenance job absorbed into a reply task is a real obligation lost, so
# there are exactly two fold lanes: `maintenance` (a REPAIR: / MAINTENANCE:
# style prefix, the Maintenance Ticket tick, or Roy as the holder) and
# `reply` (everything else).

# Prefix words that put a task in the maintenance lane. Mirrored verbatim by
# DUPE_MAINTENANCE_LANE_WORDS in os/agents/index.html; drift-tested.
DUPE_MAINTENANCE_LANE_WORDS = {"maintenance", "repair", "repairs"}

# THE DIARY LANE (Kevin, 18 Oct 2026). A CALENDAR: task is a date for Kevin's
# diary that becomes an "add to your diary?" card. Folded into the reply task on
# the same email it never becomes a card, so it is a third fold lane, never
# merged with a reply or a repair. Mirrored verbatim by DUPE_CALENDAR_LANE_WORDS
# in os/agents/index.html; drift-tested.
DUPE_CALENDAR_LANE_WORDS = {"calendar"}

# Words that say what to DO about a matter rather than WHICH matter it is.
# "pay Sefton" and "Sefton Council" are one thing; the verb is not identity.
# Extends DUPE_GENERIC rather than replacing it — kept separate so the key's
# own behaviour, and its tests, are untouched.
DUPE_ACTION_WORDS = {
    "respond", "reply", "replies", "replying", "required", "require",
    "requires", "send", "sending", "sent", "provide", "pay", "paid", "paying",
    "call", "calling", "chase", "chasing", "contact", "unpaid", "outstanding",
    "overdue", "further", "recovery", "notice", "notification", "update",
    "updates", "incoming", "new", "important", "info", "information",
    # A FAULT STATE is not identity either (finding 20260924-agent-dispatch-602).
    # "bathroom extractor fan not working" folded into "bathroom light not
    # working - 25 Abercorn Court" on bathroom/not/working, and the fold
    # overwrote the live task. The object (fan, light, boiler) is the matter.
    "not", "no", "working", "stopped",
}

# A UK phone number in any of the shapes these tasks carry: +447700900747,
# 447700900747, 07700900747. The last nine digits are the same in all three,
# which is what makes them comparable.
DUPE_PHONE_RE = re.compile(r"\b(?:\+?44|0)?(\d{9,12})\b")

DUPE_MIN_SHARED = 2      # one shared word is a coincidence ("emails")
DUPE_MIN_RATIO = 0.5     # of the SHORTER task's distinctive words

# ─── AN ADDRESS SAYS WHERE, NOT WHICH ────────────────────────────────
#
# Caught by this file's own test before it shipped. "Gas safety certificate due
# 23 Viola Street Bootle" folded into "action overdue licensing tasks 23 Viola
# Street Bootle - EICR and Gas" on four shared words — three of which were the
# ADDRESS.
#
# That direction is genuinely dangerous here. Kevin has around 27 properties
# with many open tasks each, so counting address words as evidence would
# eventually fold a garden complaint into a rent arrears chase at the same
# house. The place is context; the matter is what differs.
#
# So place tokens still SHOW in the explanation (they are why a human recognises
# the pair) but never count toward the shared-word threshold.
DUPE_STREET_TYPES = {
    "street", "st", "road", "rd", "avenue", "ave", "lane", "close", "drive",
    "way", "court", "place", "crescent", "grove", "terrace", "gardens",
    "square", "walk", "hill", "park", "row", "view", "rise", "mews",
    "pl",   # "55 Elmdon Pl" (28 Sep 2026)
}


def _place_tokens(words):
    """Tokens naming WHERE: the street type, the name before it, the town
    after it. `23 Viola Street Bootle` -> viola, street, bootle."""
    place = set()
    for i, w in enumerate(words):
        if w not in DUPE_STREET_TYPES:
            continue
        place.add(w)
        if i:
            place.add(words[i - 1])
        if i + 1 < len(words):
            place.add(words[i + 1])
    return place


def _is_calendar_year(digits):
    """True for a plain four-digit year (1900-2099).

    Deliberately narrow: five digits or more is a reference no matter what it
    reads like, and 1899 or 2100 in a task name is not a date anybody is
    writing today.
    """
    return len(digits) == 4 and 1900 <= int(digits) <= 2099


# ─── A POSTCODE IS THE PUREST "WHERE" THERE IS ───────────────────────
#
# Finding 20260925-agent-dispatch-605. `_place_tokens` above recognises a
# place by its STREET TYPE and the words either side of it, so in
# "23 Viola Street Bootle L20 7DR" it correctly sets aside viola, street and
# bootle — and leaves `l20` and `7dr` counting as subject words, because
# nothing marks them as address. That was enough on its own:
#
#   "Send GSC quote requests - Bootle Gas Engineers and Able Group -
#    23 Viola Street Bootle L20 7DR"
#   "COMPLIANCE: Sefton Council HMO licence fee overdue -
#    23 Viola Street Bootle L20 7DR"
#
# shared exactly two telling words, `l20` and `7dr`, at a ratio of 0.5, so
# the fold went ahead and overwrote the licence-fee card's Description with
# gas-safety content WHILE IT SAT AT KEVIN'S APPROVAL GATE. A gas safety
# certificate and a council licence fee are not the same matter; the only
# thing they had in common was the house. This property alone carries around
# thirty tasks across unrelated subjects, so the same trap is live on every
# one of the ~27 properties.
#
# Same family as finding 602 (generic words `bathroom`/`not`/`working`) and
# 427 (the year `2026` read as a strong reference): a token that appears on
# everything cannot identify anything.
DUPE_POSTCODE_OUT_RE = re.compile(r"^[a-z]{1,2}\d[a-z\d]?$")
DUPE_POSTCODE_IN_RE = re.compile(r"^\d[a-z]{2}$")


def _postcode_tokens(name):
    """Both halves of any UK postcode in `name`, plus the word in front of it
    (the town, which a postcode does not always follow a street type).

    Matched as an ADJACENT PAIR (`l20` then `7dr`) on purpose. The outward
    half alone reads like plenty of harmless tokens — `b2`, `q3`, `s1` — and
    only the pair is unambiguously an address.
    """
    words = re.sub(r"[^a-z0-9\s]", " ", str(name or "").lower()).split()
    found = set()
    for i in range(len(words) - 1):
        if (DUPE_POSTCODE_OUT_RE.match(words[i])
                and DUPE_POSTCODE_IN_RE.match(words[i + 1])):
            found.add(words[i])
            found.add(words[i + 1])
            if i:
                found.add(words[i - 1])
    return found


def fold_on_address_only(name_a, name_b, shared):
    """True when the ONLY thing these two task names agree on is the address.

    Deliberately guards FOLDING, not grouping, and so lives here rather than
    inside `dupe_verdict`: the page's Duplicates lane SHOWING Kevin two tasks
    at one house is useful, and one of them silently eating the other is the
    incident. That is this file's own doctrine — "Grouping shows, folding
    destroys, and only the second needs to be careful" — and it keeps
    `dupe_verdict` byte-identical to the page's mirror, which the drift test
    in tests/agents-dupe-task-key.test.js exists to enforce.

    A phone number or a reference number is identity, not address, so a
    strong-id match is never blocked.
    """
    shared = list(shared or [])
    if any(str(s).startswith(("tel:", "num:")) for s in shared):
        return False
    noise = (dupe_signals(name_a)[3] | dupe_signals(name_b)[3]
             | _postcode_tokens(name_a) | _postcode_tokens(name_b))
    return len([w for w in shared if w not in noise]) < DUPE_MIN_SHARED


# ─── A NUMBER ALONE IS NEVER A SUBJECT ───────────────────────────────
#
# 14 Oct 2026, twice in one day. Creating a lender request for a mortgage
# interest certificate ("... for 1406 Oldham Road (account <ref>)") folded it
# into the OPEN, ALREADY-APPROVED "COMPLIANCE: Pest control quote chase ... -
# 1406 Oldham Road M40 1EZ", and the gate exited 0 with {"action":
# "updated"}, so the request looked done and was not. Kevin stripped the
# appended paragraph off the pest-control card by hand and re-created the
# request under a name that did not collide. An approved card is the worst
# place in the system to put new work: he has already read it, so the
# folded-in text is never approved and never done.
#
# The only thing the two names had in common was the HOUSE NUMBER. A run of
# four or more digits is read as a reference number, and 1406 is not a
# calendar year, so it became `num:1406` on both sides; one shared strong id
# is proof of identity on its own, ahead of the address rules and the word
# threshold, and `fold_on_address_only` lets a strong id through by design
# ("a reference number is identity, not address").
#
# Fourth in one family — the address words (28 Aug), the postcode halves
# (finding 605), the year 2026 (1 Sep), the house number (today): a token
# that appears on everything cannot identify anything.
#
# THREE DRAFTS, TWO OF THEM WRONG, BOTH FOUND BY REVIEW RATHER THAN REASONING.
# Each failure is pinned as a test below the fix.
#   1. Demoting house numbers out of the strong set loses the real duplicate
#      the strong pass exists for, because the word pass alone cannot see a
#      pair whose subject words the place reader has eaten.
#   2. Letting ONE shared telling word carry the fold is a LOWER bar than
#      DUPE_MIN_SHARED, so adding a house number to two names re-enabled the
#      very fold finding 605 refuses (a gas quote request and a council
#      licence fee at one house share the TOWN, not the subject).
#   3. Firing only on a number the address reader recognises as a house
#      number FAILED OPEN: six ordinary spellings of one address defeat
#      `DUPE_ADDRESS_RE` ("1406, Oldham Road" with the comma, "1406
#      Deansgate" with no street type, "1406 New Road" because `new` is a
#      stop word, "1406 Old Great Western Road" with three words before the
#      type, "Flat 1406 Duckworth Court" as a unit) and every one of them
#      reproduced the incident. The same reader also invents houses out of
#      "claim 1406 small claims court", because `court` is a street type.
#
# So this asks nothing about addresses. Kevin's rule, in his words: a merge
# needs real subject agreement, not one shared token. When the only thing two
# names agree on is a NUMBER, the fold must stand on their words, at the bar
# the word pass already sets (DUPE_MIN_SHARED telling words, DUPE_MIN_RATIO
# of the shorter name) — never a softer one, or a shared number would buy a
# fold that a pair without one cannot have. A PHONE NUMBER written as a phone
# number is the one exemption: it identifies a thread, which is what the
# strong pass is for.
#
# The cost, measured rather than argued: on the 267 open tasks of 14 Oct 2026
# the verdict would fold 59 pairs, 2 were already refused on the address, and
# 3 are newly refused — every one a different job at 1406 Oldham Road. No
# real duplicate on the live board is lost. The shapes that do lose a fold
# are a chaser whose name repeats nothing of the task it chases ("2nd
# reminder 10045678" against "Acme Roofing invoice 10045678") and two tasks
# at one property agreeing on a single subject word. Both leave Kevin two
# cards he can merge, which is the trade he asked for: never an approved card
# quietly rewritten.
#
# Guards the creation gate's FOLD, like `fold_on_address_only` above and for
# the same reason: grouping shows and may be generous, folding destroys and
# may not. The page's Duplicates lane still groups the pair, and the board
# and dispatch callers put a close proposal in front of Kevin rather than
# rewriting a card, so `dupe_verdict` stays byte-identical to its JS mirror.

# A PHONE NUMBER CARRIES ITS TRUNK PREFIX AND TEN SUBSCRIBER DIGITS; A UTR
# DOES NOT. `dupe_signals` calls any 9-to-12 digit run `tel:` and then
# compares the last NINE digits, so a UTR, a mortgage account number and a
# council tax reference all read as phone numbers — and two different
# 10-digit account numbers whose last nine agree read as ONE thread. The
# thread exemption is therefore spent only on a number whose SHAPE is a UK
# phone number, and the shape is read off the digits rather than matched in
# the text, because people write one number six ways: 07700900747,
# 07700 900318, 07700-900318, +44 7700 900747, +44 (0)7700 900318,
# (07700) 900318, 0044 7700 900318. Two review rounds went on this: the first
# version missed the spaced form and would have refused two real SMS messages
# from one tenant (caught by the live back-test), and the second accepted
# `UTR 0123456789` as a phone because it only counted digits after the 0.
DUPE_PHONE_CANDIDATE_RE = re.compile(r"\+?\d[\d ()\-.]{7,20}\d")

# WHAT A WORD LIST CANNOT DO. "account 01406 536055" is digit-for-digit a
# valid UK landline (01406 is a real area code), so no shape test separates
# it from "call 01406 536055". The first attempt read the word in FRONT of
# the number and refused a list of reference labels; review found it both too
# broad and too narrow in one pass — `mobile no 07700 900318` was denied
# (losing a real SMS thread, because "no" was on the list) while `a/c 01406
# 536055` sailed through (because the list had no entry for it). A list of
# labels will always be both.
#
# So the test is on the MATTER, not on the number: the exemption is for a
# message thread, and a message thread says so. Both names must be about a
# message or a call AND carry the same number. A pest-control card and a
# meter reading are not about a call, whatever reference they quote, and the
# cost of being wrong here is one-sided — a denied exemption makes a second
# card Kevin can merge, a wrong one rewrites a card he has already approved.
# Only words that can mean nothing else. Review found the first version
# firing on `missed` (a missed instalment, appointment, inspection), `ring`
# (a ring main circuit), `mobile` (a mobile home pitch) and `call` (a
# call-out charge), each of which granted the thread exemption to two
# unrelated matters quoting one phone-shaped reference. A phone thread
# written with none of these words simply loses its exemption and makes a
# second card, which is the cheap direction.
DUPE_MESSAGE_WORDS = {
    "sms", "text", "texts", "texted", "texting", "message", "messages",
    "messaged", "voicemail", "answerphone", "caller", "phoned", "telephone",
    "whatsapp", "imessage",
}

# Words that LABEL a reference rather than name a matter. A UTR rides on
# every HMRC task name, so counting it as a subject word let an HMRC filing
# fold into the approved compliance-check response on `hmrc` + `utr` at
# exactly the bar (review, round 5). Same family as the address words and
# the postcode halves: a token that appears on everything cannot identify
# anything. Used only by the word bar BELOW — never to decide what is a
# phone number, which is the mistake above.
DUPE_REFERENCE_LABELS = {
    "account", "accounts", "acct", "acc", "invoice", "inv", "ref", "reference",
    "utr", "case", "claim", "policy", "permit", "licence", "license",
    "number", "no", "nr", "num", "meter", "mpan", "mprn", "uprn", "nino",
    "statement", "docket", "folio", "contract", "agreement", "serial",
}


def _uk_phone_digits(text):
    """The ten subscriber digits of `text` when it is written as a UK phone
    number, else "".

    Three tests separate a phone number from a reference: it carries a trunk
    prefix (0, 44, 0044, or 44 then "(0)"); what follows is exactly ten more
    digits; and the first of those is one a UK number can start with. `UTR
    0123456789` fails the second (nine digits after the 0), `UTR 1234567890`
    the first, and a reference starting 04, 05 or 06 the third.
    """
    d = re.sub(r"[^0-9]", "", str(text or ""))
    prefixed = False
    if d.startswith("0044"):
        d, prefixed = d[4:], True
    elif d.startswith("44"):
        d, prefixed = d[2:], True
    if d.startswith("0"):
        d, prefixed = d[1:], True        # the trunk 0, or the "(0)" after +44
    if not prefixed or len(d) != 10 or d[0] not in "123789":
        return ""
    return d


def _phone_numbers(name):
    """{the ten subscriber digits: the strong ids that number produces} for
    every UK phone number in `name`.

    Keyed on all TEN digits, not on the nine `dupe_signals` compares, so a
    mobile and a landline that agree on their last nine (07700 900318 and
    01700 900318) stay two numbers (review, round 5).

    Grouped BY NUMBER, not flattened, because the pieces are what the strong
    set actually receives: `dupe_signals` reads "07700 900318" as two
    reference numbers rather than one phone number, so every digit run of
    four or more digits is listed under its number — the same floor
    `dupe_signals` uses, so a run of three ("07700 900 318") contributes no
    id of its own. Flattening across numbers let two DIFFERENT mobiles that
    share one digit group read as one thread.
    """
    out = {}
    # Space-like characters and the dashes first, from the list this file
    # already spells out: a number copied out of a PDF or a signature block
    # carries a non-breaking space or an en dash, and the candidate pattern
    # would not see it (review, round 4).
    text = re.sub(DUPE_SPACES, " ", str(name or ""))
    text = re.sub(r"[\u2012-\u2015\u2212]", "-", text)
    for m in DUPE_PHONE_CANDIDATE_RE.finditer(text):
        groups = re.findall(r"\d+", m.group(0))
        for i in range(len(groups)):
            # The candidate is greedy and runs on through any digits that
            # follow the number ("+447700900747 - 1406 Oldham Road" reads as
            # one 16-digit run), so each contiguous span of digit groups is
            # tried, longest first, and the longest span that IS a phone
            # number wins.
            for j in range(len(groups), i, -1):
                digits = _uk_phone_digits("".join(groups[i:j]))
                if not digits:
                    continue
                ids = out.setdefault(digits, {"tel:" + digits[-9:]})
                ids.update("num:" + g for g in groups[i:j] if len(g) >= 4)
                break
    return out


# A REFERENCE'S OWN PREFIX IS PART OF THE REFERENCE, not a subject word.
# "HMRC CFS-0000000 - provide bank statements" and "HMRC CFS-0000000
# response - rental income schedule" are two obligations under the live
# compliance check, and they cleared the word bar on `hmrc` (the
# counterparty) and `cfs` (the case reference's prefix), at exactly the
# ratio. Read structurally rather than from a list, because a list can never
# hold the prefix of a case nobody has opened yet: a short alphabetic token
# joined to three or more digits, directly or by a hyphen or slash, is the
# head of a reference. Two digits are not enough — `UC47` and `v12` are
# names of things, not references.
DUPE_REFERENCE_PREFIX_RE = re.compile(r"\b([a-z]{2,6})[-/]?\d{3,}\b", re.I)


def _reference_prefixes(name):
    """The alphabetic head of every reference in `name`: "CFS-0000000" -> cfs."""
    return {m.group(1).lower() for m in DUPE_REFERENCE_PREFIX_RE.finditer(str(name or ""))}


def _about_a_message(name):
    """True when this task name is about a message or a call."""
    words = re.sub(r"[^a-z0-9]+", " ", str(name or "").lower()).split()
    return any(w in DUPE_MESSAGE_WORDS for w in words)


def _phone_shaped_ids(name):
    """Every strong id in `name` that comes from a UK phone number."""
    out = set()
    for ids in _phone_numbers(name).values():
        out |= ids
    return out


# A shared word is [a-z0-9]+ with at least one letter: `dupe_signals` cleans
# the name down to those characters and drops every all-digit token. So
# anything that is neither a word nor a `num:`/`tel:` id — a bare number
# among them — is evidence this code cannot read, and unreadable evidence
# refuses the fold rather than allowing it. Every earlier draft of this guard
# failed open, which is the direction that cost the lender request.
DUPE_SHARED_WORD_RE = re.compile(r"^(?=[a-z0-9]*[a-z])[a-z0-9]+$")


def fold_into_a_decided_card(fields):
    """Why this open task must never absorb new work, or ''.

    A FOLD IS DESTRUCTIVE AND A DECIDED CARD IS THE ONE PLACE IT MUST NEVER
    LAND (17 Oct 2026, finding 20261016-inbound-email-triage-952, the second
    recorded instance; the first was finding 20261014 at 1406 Oldham Road).
    Kevin has already READ a card he decided, so a paragraph appended to it
    afterwards is invisible by construction: it is never approved, never
    carried out, and the gate exits 0 saying `{"action": "updated"}`, so the
    work looks done. Three unrelated requests from one sender went into one
    APPROVED task on the key `inbound|asks roy`, and on 16 Oct two unrelated
    matters from one counterparty went the same way.

    Any verdict counts, not only an approval. A card Kevin sent back carries
    `Request changes` and he has read that one too; the agent is working to
    his note on it, and new work arriving underneath is work nobody asked
    about. The cheap direction is two cards he can merge, which is his own
    ruling on the number guard.

    Read off the RECORD, like the lane check, because a name says nothing
    about whether Kevin has seen it.
    """
    outcome = _sel_name(fields.get(F["approvalOutcome"])).strip()
    if outcome:
        return "Kevin has already decided it (%s)" % outcome
    if str(fields.get(F["approvedAt"]) or "").strip():
        return "Kevin has already approved it"
    return ""


def fold_on_a_number_only(name_a, name_b, shared):
    """True when the only thing these two task names agree on is a number and
    their words do not agree, so the fold must not go ahead.

    `shared` is the verdict's own evidence: `num:`/`tel:` ids from the strong
    pass, or plain words from the word pass. A word-pass match has already
    cleared the bar below, so it is passed through. Evidence in any other
    shape REFUSES the fold: every earlier draft of this guard failed open,
    which is the direction that cost the lender request.
    """
    ids = [str(s) for s in (shared or [])]
    if not ids:
        return True
    if not all(i.startswith(("num:", "tel:")) for i in ids):
        return not all(DUPE_SHARED_WORD_RE.match(i) for i in ids)
    # ONE MESSAGE THREAD: both names about a message or a call, and the same
    # number in both. Three rounds of review went into this test. Unioning
    # the two names' ids let a reference equal to a run inside somebody's
    # mobile buy a free fold ("Vermguard invoice 536055" into "SMS reply from
    # 07700 900318"); intersecting the flattened ids let two DIFFERENT
    # mobiles sharing a digit group read as one thread ("07700 900318" and
    # "07700 900412"), which the queue has its own test against; and judging
    # the number by the label in front of it was both too broad and too
    # narrow at once.
    if _about_a_message(name_a) and _about_a_message(name_b):
        a_nums, b_nums = _phone_numbers(name_a), _phone_numbers(name_b)
        thread = set()
        for digits in set(a_nums) & set(b_nums):
            thread |= a_nums[digits] | b_nums[digits]
        if any(i in thread for i in ids):
            return False                  # one thread, in both names
    _, _, words_a, places_a = dupe_signals(name_a)
    _, _, words_b, places_b = dupe_signals(name_b)
    if not words_a or not words_b:
        return True
    agreed = words_a & words_b
    noise = (places_a | places_b | DUPE_REFERENCE_LABELS
             | _postcode_tokens(name_a) | _postcode_tokens(name_b)
             | _reference_prefixes(name_a) | _reference_prefixes(name_b))
    # A single letter is never a subject: "a/c 01406" leaves `a` and `c`
    # behind as words, and two of those would clear the bar on their own.
    telling = [w for w in agreed if w not in noise and len(w) > 1]
    ratio = len(agreed) / min(len(words_a), len(words_b))
    return len(telling) < DUPE_MIN_SHARED or ratio < DUPE_MIN_RATIO


# ─── TWO WEAK WORDS ARE NOT A SUBJECT ────────────────────────────────
#
# Finding 20261017-phase-4-962, the half of 20261016-inbound-email-triage-952
# that PR 808 left open and that the number guard's own notes list as "known
# and NOT fixed". On 16-17 Oct 2026 a hard-deadline brief folded into an
# unrelated open task on four shared words: `date`, `past`, `still`, `their`.
# Not one of them is a subject word. They ride on every task name of that
# shape, so DUPE_MIN_SHARED of 2 is met before anything about the matter has
# been compared. The fold appended the brief to a task nobody had read it
# into, and an undecided task absorbs it invisibly (PR 808's guard only stops
# such a fold landing on a card Kevin has already decided).
#
# Same family as the address words (28 Aug), the postcode halves (finding
# 605), the year 2026 (1 Sep), the house number (14 Oct): a token that appears
# on everything cannot identify anything.
#
# Fold-only and Python-only, like fold_on_address_only and
# fold_on_a_number_only, and for the same reason: grouping SHOWS and folding
# DESTROYS. dupe_verdict stays byte-identical to its mirror in
# os/agents/index.html, so the page still groups the pair in the Duplicates
# lane and Kevin sees them together. Raising the bar inside dupe_verdict would
# have needed the protected page changed in the same commit, and would also
# have stopped the page showing him the pair at all.
#
# The cost, which is the cheap direction and Kevin's own ruling: two tasks
# whose only agreement is function words now make two cards. A duplicate he
# can merge beats an approved card quietly rewritten.
DUPE_WEAK_WORDS = {
    # pronouns and possessives
    "their", "theirs", "them", "they", "his", "her", "hers", "our", "ours",
    "your", "yours", "mine", "ours", "who", "whom", "whose",
    # determiners and quantifiers
    "all", "any", "another", "both", "each", "either", "few", "many", "more",
    "most", "much", "neither", "one", "only", "other", "others", "same",
    "some", "such", "very",
    # prepositions and bare adverbs
    "about", "above", "after", "against", "along", "before", "below",
    "beyond", "during", "into", "onto", "over", "per", "then", "there",
    "than", "under", "until", "upon", "via", "within", "without",
    # auxiliaries and modals
    "being", "can", "cannot", "could", "did", "does", "done", "had", "has",
    "have", "having", "may", "might", "must", "shall", "should", "will",
    "would",
    # interrogatives and connectives
    "how", "what", "when", "where", "which", "why",
    # bare temporal and status words: these say WHEN or HOW FAR ALONG, never
    # WHAT. "past due date still outstanding" is the shape of a chaser, not a
    # subject. Named weekdays and months are already struck in DUPE_DATE_WORDS.
    "date", "dated", "dates", "deadline", "deadlines", "due", "last",
    "later", "latest", "now", "old", "older", "ongoing", "outstanding",
    "overdue", "past", "pending", "previous", "previously", "shortly",
    "since", "soon", "still", "today", "tomorrow", "yesterday", "yet",
    "current", "currently", "next", "upcoming", "awaiting", "awaited",
}
# NOT on that list on purpose: a word that can BE the matter. "new" and
# "this" are already in DUPE_GENERIC; "renewal", "reminder", "notice",
# "arrears" and the like name real subjects and stay countable.


def fold_on_weak_words_only(name_a, name_b, shared):
    """True when the word pass's evidence is function words and nothing else,
    so the fold must not go ahead.

    `shared` is the verdict's own evidence. A STRONG id (`num:` / `tel:`) is
    identity, not a word, so it passes straight through: a reference number or
    a phone thread is exactly what the strong pass exists for. Evidence in any
    other shape REFUSES the fold, the same direction fold_on_a_number_only
    settled on after three drafts failed open.

    The bar is the word pass's OWN bar, never a softer one: DUPE_MIN_SHARED
    telling words AND DUPE_MIN_RATIO, counted after the weak words come out.
    """
    ids = [str(s) for s in (shared or [])]
    if not ids:
        return True
    if all(i.startswith(("num:", "tel:")) for i in ids):
        return False
    if not all(DUPE_SHARED_WORD_RE.match(i) for i in ids):
        return True
    return below_the_word_bar(name_a, name_b)


def _subject_noise(name_a, name_b, places_a, places_b):
    """Every token in either name that says WHERE, WHEN or WHICH REFERENCE,
    and so can never count as the subject."""
    return (places_a | places_b | DUPE_WEAK_WORDS | DUPE_REFERENCE_LABELS
            | _postcode_tokens(name_a) | _postcode_tokens(name_b)
            | _reference_prefixes(name_a) | _reference_prefixes(name_b))


def below_the_word_bar(name_a, name_b, require_count=True):
    """True when the two names do not agree on enough SUBJECT to be one matter.

    The word pass's own bar, lifted out whole so every fold guard applies the
    SAME one and none of them can drift to a softer version: DUPE_MIN_SHARED
    telling words AND DUPE_MIN_RATIO of the shorter name, counted after the
    places, the function words, the reference labels, the postcodes and the
    reference prefixes come out.

    `require_count=False` drops the count and keeps the PROPORTION, for a
    caller that has already proved the count another way. The key pass is the
    one such caller: a shared key means the two most distinctive words of each
    name are the same words, so "Chase Acme invoice #9" and "#10" agree on
    everything they say and must still fold, while the count alone would read
    `acme` as one telling word and refuse them.
    """
    _, _, words_a, places_a = dupe_signals(name_a)
    _, _, words_b, places_b = dupe_signals(name_b)
    if not words_a or not words_b:
        return True
    agreed = words_a & words_b
    noise = _subject_noise(name_a, name_b, places_a, places_b)
    # A single letter is never a subject either ("a/c 01406" leaves a and c).
    telling = [w for w in agreed if w not in noise and len(w) > 1]
    ratio = len(agreed) / min(len(words_a), len(words_b))
    if require_count and len(telling) < DUPE_MIN_SHARED:
        return True
    return ratio < DUPE_MIN_RATIO


# ─── TWO SUBJECT SLOTS ARE NOT A SUBJECT ─────────────────────────────
#
# Six findings, one mechanism (20260925-agent-dispatch-623,
# 20261002-inbound-email-triage-711, 20261007-inbound-email-triage-783,
# 20261017-inbound-email-triage-963, 20261019-inbound-email-triage-1000,
# 20261026-inbound-triage-1091). The KEY pass folded on its two subject slots
# with none of the strictness the verdict pass has carried since 25 Sep: every
# `COMPLIANCE: file certificate - <type> - <property>` name reduces to
# `compliance|certificate file`, so ANY two filing tasks folded into each
# other — a PAT certificate into a gas safety record at one house, four gas
# certificates for four properties into one property's filing task, insurance
# schedules for a portfolio into another building's fire alarm task. Two
# replacement-insurance tasks for two properties with two insurers merged on
# `insurance|property replacement`, appending one brief to the other's card
# at Kevin's gate. A landlord-insurance email naming no property went into
# another property's open insurance task on `compliance|insurance landlord`.
# And an inbound request from the head of property about a benefit top-up
# folded into his open, APPROVED request about ordering bins elsewhere, on
# `inbound|asks roy`.
#
# This is the gap `.claude/rules/agent-task-pipeline.md` lists as known and
# NOT fixed: "the key pass folds two different matters from one counterparty
# on its two subject slots". Two slots cannot carry a subject when the lane
# prefix and a fixed naming pattern eat both of them.
#
# TWO GUARDS, because the pairs fail in two different ways:
#
#   * `fold_on_a_shared_key_only` — the key match must also clear the word
#     pass's OWN bar on the full names (`below_the_word_bar`), never a softer
#     one. That is what refuses the filing tasks for different properties and
#     the "asks roy" pair: they agree on `certificate` + `file`, or on the
#     sender's name, and on nothing else.
#   * `fold_on_a_different_qualifier` — a name's segments after the first
#     " - " say WHICH matter it is: the certificate type, the policy, the
#     property. Read structurally, never from a list, because no list can
#     hold the type of a document nobody has filed yet. When one name's
#     qualifier words appear nowhere in the other name, the matters differ,
#     however well the rest of the words agree. That is what refuses the PAT
#     certificate against the gas safety record at ONE house (same property,
#     different document) and the two insurance policies (`pib` appears
#     nowhere in the Swinton name). When a qualifier says nothing but a
#     place, the places must agree, which is what refuses the insurance
#     email naming no property.
#
# Fold-only and Python-only, like `fold_on_address_only`,
# `fold_on_a_number_only` and `fold_on_weak_words_only`, and for the same
# reason: GROUPING SHOWS AND FOLDING DESTROYS. `dupe_verdict` and
# `dupe_task_key` stay byte-identical to their mirrors in the protected
# os/agents/index.html, so the page still groups every pair in the Duplicates
# lane and Kevin sees them together.
#
# The cost, which is Kevin's own ruling and the cheap direction: a chaser that
# repeats nothing of the task it chases, and two filing tasks whose names
# agree on nothing but the pattern, now make two cards. A duplicate he can
# merge beats an approved card quietly rewritten.
DUPE_SEGMENT_RE = re.compile(r"\s+[-\u2012-\u2015\u2212]\s+")


def _strip_lane_prefix(name):
    """`name` with any leading "COMPLIANCE:" / "INBOUND:" prefix removed, the
    same way dupe_signals and dupe_task_key remove it."""
    raw = re.sub(DUPE_SPACES, " ", str(name or ""))
    raw = re.sub(r"[\u2012-\u2015\u2212]", "-", raw)
    m = re.match(r"^([A-Za-z][A-Za-z ]*(?:\([^)]*\))?)\s*:\s*", raw)
    return raw[m.end():] if m else raw


def _telling_words(name):
    """Every word in `name` that could BE the subject: no places, no function
    words, no reference labels, no postcode halves, no reference prefixes."""
    _, _, words, places = dupe_signals(name)
    noise = _subject_noise(name, name, places, places)
    return {w for w in words if w not in noise and len(w) > 1}


def _qualifier_signals(name):
    """(telling, places): the words in `name`'s qualifier segments — everything
    after the FIRST " - " — split into what could be the subject and what only
    says where. ("", "") shaped as two empty sets when the name has no
    qualifier segment at all."""
    segments = DUPE_SEGMENT_RE.split(_strip_lane_prefix(name))
    if len(segments) < 2:
        return set(), set()
    text = " - ".join(seg for seg in segments[1:] if seg.strip())
    if not text.strip():
        return set(), set()
    _, _, words, places = dupe_signals(text)
    noise = _subject_noise(text, text, places, places)
    return ({w for w in words if w not in noise and len(w) > 1}, set(places))


def fold_on_a_shared_key_only(name_a, name_b):
    """True when the key's two subject slots are the only thing these two names
    agree on, so the fold must not go ahead.

    The key is a fast bucket, not a verdict: it keeps the first two surviving
    words of a name, so a lane prefix plus a fixed naming pattern can fill it
    before anything about the matter has been compared.

    What the key cannot see is PROPORTION — how much of the shorter name it
    left out. `COMPLIANCE: file certificate - gas safety record x4 - <four
    properties>` and `COMPLIANCE: file certificate - fire alarm - <a
    building>` agree on two words out of eight. The count is met by the key
    itself, so only the proportion is asked for here.
    """
    return below_the_word_bar(name_a, name_b, require_count=False)


def fold_on_a_different_reference(name_a, name_b):
    """True when the two names each carry a reference and share none of them.

    A policy, account or case reference IS the identity of the matter it names
    (finding 20260925-agent-dispatch-623: two replacement-insurance tasks, two
    properties, two insurers, two policy numbers, folded into one on
    `insurance|property replacement`, which appended one brief to the other's
    card at Kevin's gate). One side carrying a reference the other does not
    decides nothing — a chaser often names one the first task never had — so
    this asks for a reference on BOTH sides before it refuses anything.
    """
    _, strong_a, _, _ = dupe_signals(name_a)
    _, strong_b, _, _ = dupe_signals(name_b)
    return bool(strong_a) and bool(strong_b) and not (strong_a & strong_b)


def fold_on_a_different_qualifier(name_a, name_b):
    """True when the names' qualifier segments say they are different matters.

    Silent when neither name is segmented, so a plain one-line task name is
    judged exactly as before.
    """
    # A REFERENCE OR A PHONE THREAD IS IDENTITY, NOT A QUALIFIER, the same
    # exemption fold_on_address_only has carried since 25 Sep: one SMS thread
    # is one matter however differently the two names describe it.
    _, strong_a, _, _ = dupe_signals(name_a)
    _, strong_b, _, _ = dupe_signals(name_b)
    if strong_a & strong_b:
        return False
    qa, pa = _qualifier_signals(name_a)
    qb, pb = _qualifier_signals(name_b)
    if qa and qb:
        # BOTH names say which matter they are, so they have to say the same
        # thing. Compared qualifier to qualifier, never against the whole
        # other name: "file certificate - PAT certificate - 22 Newton Street"
        # and "file certificate - gas safety record - 22 Newton Street" both
        # carry `certificate` in their subject, and reading that as agreement
        # is how one document folded into another at the same house.
        return not (qa & qb)
    if qa or qb:
        # Only one side qualifies the matter. Extra detail on one name
        # ("- final demand", "- unknown content") is not a different matter,
        # so this guard says nothing and the word bar decides.
        return False
    if pa and pb:
        # Nothing but a place qualifies either name, so the place is all there
        # is to tell them apart and it has to be the same place.
        return not (pa & pb)
    if not (pa or pb):
        return False
    # ONE NAME SAYS WHERE AND THE OTHER DOES NOT. A landlord-insurance email
    # naming no property went into another property's open insurance task on
    # exactly this shape (finding 20261026-inbound-triage-1091), and the gate
    # cannot tell "no property" from "the same property, not repeated". So it
    # asks for more: everything the shorter name says must also be said by the
    # longer one. "Provision of a valid EICR" folds into "COMPLIANCE:
    # Provision of a valid EICR - <a house>" because it adds nothing the other
    # does not carry; "landlord insurance renewal QUOTE NEEDED" does not fold
    # into "landlord insurance renewal - <another house>" because it does.
    _, _, words_a, _ = dupe_signals(name_a)
    _, _, words_b, _ = dupe_signals(name_b)
    if not (words_a and words_b):
        return True
    short, long_ = sorted((words_a, words_b), key=len)
    return not short <= long_


# ─── A DIFFERENT TENANT OR A DIFFERENT HOUSE IS A DIFFERENT MATTER ───
#
# 28 Sep 2026. Creating "Check DWP decision on <tenant A>'s UC47 (55 Elmdon
# Place) and chase if none" folded it into the open "Check DWP decision on
# <tenant B>'s UC47 (Unit 2, 5 Dalham Place) and chase if none". The key keeps
# two words, so both read `decision dwp`, and the word pass matched them on
# decision / dwp / none / s / uc47. The rules above say an address is never
# evidence FOR a match; nothing said two DIFFERENT houses, or two different
# named people, are evidence AGAINST one. Kevin undid the fold by hand.
#
# So each name is read for WHO and WHERE, and two names that both carry one
# and share none of it are never the same matter, in either pass and either
# mode. Deliberately narrow, because a false "different" loses a fold:
#   an address is a house number, one or two street words and a street type
#     ("55 Elmdon Place", "57a West Street", "42 and 32" or "42-44 Elmdon
#     Place", "5 Park Road"), kept as number + street words so "23 Viola St"
#     and "23 Viola Street" agree. A unit or flat number ("Unit 2, 5 Dalham
#     Place", "Flat 3 Elmdon Court") is not a house, and neither is an amount
#     ("£150 Viola Street").
#   a person is two capitalised words before 's ("Jane Smith's"), so a verb in
#     front ("Refund Jane Smith's") is never part of the name. A single word
#     ("Kevin's", "Paul's room") is not enough, and a possessive naming the
#     team, an organisation, a role or an object ("Roy Lavin's quote",
#     "Universal Credit's decision", "New Tenant's rent", "Safety
#     Certificate's expiry") is nobody's matter.
# Only the first 1,000 characters are read: the longest live name is 753, and
# a pasted wall of text would make the house reader slow.
# Mirrored by DUPE_ADDRESS_RE, DUPE_PERSON_RE, DUPE_UNIT_WORDS,
# DUPE_NOT_A_PERSON, dupeIdentity and dupeIdentityConflict in
# os/agents/index.html; drift-tested in tests/agents-dupe-task-key.test.js.
DUPE_ADDRESS_RE = re.compile(
    r"(?:^|[\s&])(\d{1,4}[a-z]?(?:\s*(?:&|and)\s*\d{1,4}[a-z]?)*)\s+((?:[a-z]+\s+){1,2}?)("
    + "|".join(sorted(DUPE_STREET_TYPES)) + r")(?![a-z0-9])")
DUPE_PERSON_RE = re.compile(r"\b([A-Z][a-z]+[ -][A-Z][a-z]+)['\u2019]s\b", re.A)
DUPE_SPACES = "[\t\n\x0b\x0c\r\x1c-\x1f\x85\xa0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff]"
DUPE_UNIT_WORDS = {"unit", "units", "flat", "flats", "room", "rooms", "apartment", "apt", "suite",
                   "studio", "bedsit"}
DUPE_NOT_A_PERSON = {
    "kevin", "roy", "mica", "council", "credit", "universal", "revenues", "energy", "gas",
    "water", "electric", "electrical", "heating", "plumbing", "services", "solutions", "group",
    "ltd", "limited", "agency", "bank", "insurance", "commissioner", "office", "department",
    "landlord", "landlords", "tenant", "tenants", "referrer", "contractor", "company",
    "client", "customer", "certificate", "licence", "license", "policy", "account", "invoice",
    "report", "safety", "alarm", "property", "house", "deposit", "rent", "tax",
}


def dupe_identity(name):
    """{addresses, people}: the houses and the named people in a task name,
    in the order they appear, each once. Mirrored by dupeIdentity."""
    raw = str(name or "")[:1000]
    noise = DUPE_GENERIC | DUPE_ACTION_WORDS | DUPE_DATE_WORDS
    # Every space-like character becomes a plain space first, from one list
    # spelt out, never \s: Python and JavaScript disagree on U+0085, U+001C-1F
    # and U+FEFF (review). After this the only space is " ".
    text = re.sub(DUPE_SPACES, " ", raw.lower())
    text = re.sub(r"[£$€] {0,2}\d[\d,.]*", " ", text, flags=re.A)   # an amount is not a house
    text = re.sub(r"(\d)[-/\u2013\u2014](?=\d)", r"\1&", text, flags=re.A)   # 42-44 or 42–44 is two houses
    text = re.sub(r"\b(no|nr|num)\.", r"\1 ", text, flags=re.A)                # "Flat No. 2"
    # Other punctuation becomes a "|" break, so "2 rooms, 55 Elmdon Place"
    # never reads "rooms" as the word in front of 55 (review).
    text = re.sub(r"[^a-z0-9& ]", " | ", text)
    addresses = []
    for m in DUPE_ADDRESS_RE.finditer(text):
        before = text[:m.start(1)].split()[-2:]
        if before and (before[-1] in DUPE_UNIT_WORDS
                       or (before[-1] in ("no", "nr", "num", "number") and before[0] in DUPE_UNIT_WORDS)):
            continue                      # "Unit 2 Dalham Place", "Flat No. 2": a unit, not a house
        nums = re.split(r"\s*(?:&|and)\s*", m.group(1))
        words = m.group(2).split()
        # "57 A West Street" is 57a West Street.
        if len(nums) == 1 and len(words) == 2 and len(words[0]) == 1 and nums[0][-1].isdigit():
            nums, words = [nums[0] + words[0]], words[1:]
        if any(w in noise for w in words):
            continue
        for n in nums:
            if _is_calendar_year(re.match(r"\d+", n).group(0)):
                continue
            a = n + " " + " ".join(words)
            if a not in addresses:
                addresses.append(a)
    people = []
    for m in DUPE_PERSON_RE.finditer(raw):
        ws = re.split(r"[ -]", m.group(1).lower())
        if ws[-1] in DUPE_STREET_TYPES or any(w in DUPE_NOT_A_PERSON for w in ws):
            continue                      # "Viola Street's bins", "Universal Credit's"
        for w in ws:
            if w not in noise and w not in people:
                people.append(w)
    return {"addresses": addresses, "people": people}


def identity_conflict(name_a, name_b):
    """Why these two names are about a different house or person, or ''.
    Both must carry one: a name that says nothing about who or where leaves
    the call to the words. Mirrored by dupeIdentityConflict."""
    a, b = dupe_identity(name_a), dupe_identity(name_b)
    if a["addresses"] and b["addresses"] and not set(a["addresses"]) & set(b["addresses"]):
        return "different address: %s / %s" % (", ".join(a["addresses"]), ", ".join(b["addresses"]))
    if a["people"] and b["people"] and not set(a["people"]) & set(b["people"]):
        return "different person: %s / %s" % (" ".join(a["people"]), " ".join(b["people"]))
    return ""


def _link_ids(v):
    if isinstance(v, (str, dict)):
        v = [v]                           # a bare id is one link, not its letters
    if not isinstance(v, (list, tuple)):
        return set()                      # a malformed value names no record (review)
    return {x.get("id", "") if isinstance(x, dict) else str(x) for x in v if x}


def links_disagree(fields_a, fields_b):
    """The link field (tenancies, tenants, properties, units) on which two
    task records name different records, or ''. A link on one side only
    decides nothing: the live keeper of 28 Sep 2026 had no Tenancies link."""
    for k in ("tenancies", "tenants", "properties", "units"):
        a, b = _link_ids(fields_a.get(F[k])), _link_ids(fields_b.get(F[k]))
        if a and b and not a & b:
            return k
    return ""


def dupe_signals(name):
    """(lane, strong_ids, distinctive_words, place_words): what identifies
    this matter. `lane` is "maintenance", "calendar" or "reply", never the raw
    prefix: the prefix is split off so it cannot eat a subject word, and the
    only lane differences that may block a fold are repair-vs-reply (Kevin,
    15 Sep 2026) and a diary task (Kevin, 18 Oct 2026).

    Mirrored verbatim by dupeSignals in os/agents/index.html; drift-tested in
    tests/agents-dupe-task-key.test.js.
    """
    raw = str(name or "")
    lane = "reply"
    m = re.match(r"^([A-Za-z][A-Za-z ]*(?:\([^)]*\))?)\s*:\s*", raw)
    if m:
        prefix = re.sub(r"[^a-z0-9]+", " ", m.group(1).lower()).strip()
        raw = raw[m.end():]
        if any(w in DUPE_MAINTENANCE_LANE_WORDS for w in prefix.split()):
            lane = "maintenance"
        elif any(w in DUPE_CALENDAR_LANE_WORDS for w in prefix.split()):
            lane = "calendar"
    strong = set()
    for digits in DUPE_PHONE_RE.findall(raw):
        strong.add("tel:" + digits[-9:])
    for digits in re.findall(r"\b\d{4,}\b", raw):
        # A phone number already claimed above must not also register as a
        # plain reference, or one number would count as two agreements.
        if "tel:" + digits[-9:] in strong:
            continue
        # A YEAR IS NOT A REFERENCE NUMBER. On 1 Sep 2026 an HMRC compliance
        # task folded into a Fylde council tax demand because both names
        # carried "2026", which the 4-digit rule read as a shared reference
        # and treated as proof on its own. Nearly every task name a scan
        # produces carries the current year, so this fired as a match against
        # anything. Years are excluded from the STRONG set only; the word
        # pass below still sees the rest of the name.
        if _is_calendar_year(digits):
            continue
        strong.add("num:" + digits)
    cleaned = re.sub(r"[^a-z0-9\s]", " ", raw.lower())
    words = [
        w for w in cleaned.split()
        if w
        and not re.fullmatch(r"\d+", w)
        and not re.fullmatch(r"(?=(?:[^\d]*\d){3,})[a-z\d]+", w)
        and w not in DUPE_GENERIC
        and w not in DUPE_ACTION_WORDS
        and w not in DUPE_DATE_WORDS
    ]
    # Kept as an ordered list too: a place is recognised by adjacency, and a
    # set has thrown that away.
    return lane, strong, set(words), _place_tokens(words)


def fold_lane(name, team=None, maintenance_ticket=False):
    """"maintenance" | "sourcing" | "calendar" | "reply" for a task RECORD, for the fold
    callers that hold one (the creation gate, the Task Manager board, the dispatch close).

    The name lane alone is not enough: on the live board of 15 Sep 2026 all
    24 ticked Maintenance Tickets were unprefixed ("Clear and tidy garden",
    "Provision of a valid EICR") or "INBOUND:", so a name-only lane read every
    one of them as a reply task and let an agent-written COMPLIANCE task
    absorb Roy's job. The tick and Roy's Team Members row say repair whatever
    the name says; the name lane (dupe_signals) covers the rest.
    """
    if maintenance_ticket or ROY_TEAM_MEMBER in (team or []):
        return "maintenance"
    # A BUYING TASK IS ITS OWN LANE (13 Nov 2026). The dispatcher keeps a task with Customer
    # Service, the agent with the buying rules, by its SOURCING: name. Folded into an open
    # "INBOUND: ... smoke alarms ..." reply task, a request to buy would keep THAT name and go
    # to Compliance or to Roy; and a reply folded into a buying task would never
    # get its answer. Fold-only and Python-only, like fold_on_a_number_only: the page's
    # Duplicates lane still shows the pair to Kevin, because grouping shows and folding destroys.
    if sourcing_task(name):
        return "sourcing"
    return dupe_signals(name)[0]


def dupe_verdict(name_a, name_b, mode="group"):
    """Are these the same matter? Returns {match, why, shared}.

    `why` is written for KEVIN, not for a log: it is shown on the group header
    so he can confirm the call himself rather than trusting it. That is what he
    asked for — "a little bit better confirmation of that".
    """
    lane_a, strong_a, words_a, place_a = dupe_signals(name_a)
    lane_b, strong_b, words_b, place_b = dupe_signals(name_b)

    # THE LANE CHECK COMES FIRST IN FOLD MODE, ahead of even a shared phone
    # number. Folding is destructive — one task absorbs the other — and a
    # maintenance job absorbed into a reply task is a real obligation lost.
    # "SMS reply from +447700900747" and "SMS from 447700900747 - maintenance
    # reply" ARE one thread, and Kevin should SEE them together; that does not
    # mean one may quietly eat the other. Grouping shows, folding destroys, and
    # only the second needs to be careful. The lane is reply-vs-maintenance
    # only (Kevin, 15 Sep 2026): two reply tasks under different agent prefixes
    # ("INBOUND (follow-up):" / "INBOUND:", "COMPLIANCE:" / "CORRESPONDENCE:")
    # are the same lane and fold when the rest of the verdict agrees.
    if mode == "fold" and lane_a != lane_b:
        return {"match": False, "why": "", "shared": []}
    # A DIFFERENT TENANT OR HOUSE (28 Sep 2026), in both modes and ahead of a
    # shared reference: two tenants' UC47 chases are two matters however alike
    # the words, and the lane's advice on a pair is "fold them".
    if identity_conflict(name_a, name_b):
        return {"match": False, "why": "", "shared": []}

    both = sorted(strong_a & strong_b)
    if both:
        label = ", ".join(
            ("phone " + x[4:]) if x.startswith("tel:") else ("reference " + x[4:])
            for x in both)
        return {"match": True, "why": "same " + label, "shared": both}

    if not words_a or not words_b:
        return {"match": False, "why": "", "shared": []}
    shared = sorted(words_a & words_b)
    # The threshold is judged on what is left once the address is set aside.
    places = place_a | place_b
    telling = [w for w in shared if w not in places]
    if len(telling) < DUPE_MIN_SHARED:
        return {"match": False, "why": "", "shared": shared}
    ratio = len(shared) / min(len(words_a), len(words_b))
    if ratio < DUPE_MIN_RATIO:
        # Enough words in common to look related, not enough to be the same
        # matter: "Sefton licence fee" and "Viola Street EICR and Gas" share a
        # property and nothing else.
        return {"match": False, "why": "", "shared": shared}
    return {"match": True, "why": "both about " + ", ".join(telling)
            + (" (at " + ", ".join(w for w in shared if w in places) + ")"
               if any(w in places for w in shared) else ""),
            "shared": shared}


def _sel_name(v):
    return v.get("name", "") if isinstance(v, dict) else str(v or "")


def _bare_addr(s):
    """'Name <a@b.com>' -> 'a@b.com'; anything else lowercased/trimmed.
    Without this, the '>' rides into the domain ('b.com>'), which never
    matches PUBLIC_MAIL_DOMAINS and would let two different public-mailbox
    users fold on 'the same' domain."""
    s = str(s or "").strip().lower()
    m = re.search(r"<([^<>@\s]+@[^<>\s]+)>", s)
    return m.group(1) if m else s


# Public suffixes that are two labels long, so the registrable domain is the
# THIRD label from the right. Without this list "last two labels" would fold
# every .co.uk sender into every other one, which is the opposite of the bug
# being fixed. Kept short and explicit rather than pulling a full public-suffix
# library into a script the robots run.
TWO_LABEL_SUFFIXES = {
    "co.uk", "org.uk", "ac.uk", "gov.uk", "net.uk", "sch.uk", "nhs.uk",
    "ltd.uk", "plc.uk", "me.uk", "police.uk", "mod.uk",
    "com.au", "net.au", "org.au", "co.nz", "co.za", "com.br", "co.jp",
    "co.in", "com.sg", "com.mx", "co.il", "com.tr",
}


def registrable_domain(host):
    """The company's domain, with any sending subdomain stripped.

    mail.example.co.uk and email.example.co.uk both return example.co.uk, so a
    supplier who sends its first mail from one and its chaser from the other is
    recognised as the same counterparty (finding 20261001-inbound-triage-693).
    A host with nothing left to strip returns itself unchanged.
    """
    labels = [x for x in str(host or "").strip().lower().strip(".").split(".") if x]
    if len(labels) < 3:
        return ".".join(labels)
    if ".".join(labels[-2:]) in TWO_LABEL_SUFFIXES:
        return ".".join(labels[-3:]) if len(labels) >= 3 else ".".join(labels)
    return ".".join(labels[-2:])


def senders_agree(incoming, existing):
    """True when the two items are safely the SAME counterparty.
    Missing on both sides counts as agreement (agent-generated tasks carry
    no sender). Missing on one side only does NOT: fold nothing you cannot
    attribute."""
    a = _bare_addr(incoming)
    b = _bare_addr(existing)
    if not a and not b:
        return True
    if not a or not b:
        return False
    if a == b:
        return True
    if "@" in a and "@" in b:
        da, db = a.rsplit("@", 1)[1], b.rsplit("@", 1)[1]
        if da == db:
            return da not in PUBLIC_MAIL_DOMAINS
        # Same company, different sending subdomain. Compared on the
        # registrable domain, never on the full host (finding
        # 20261001-inbound-triage-693). The free-mail exception still applies,
        # and is checked on the registrable domain so a subdomain of a free
        # provider cannot slip past it.
        ra, rb = registrable_domain(da), registrable_domain(db)
        return bool(ra) and ra == rb and ra not in PUBLIC_MAIL_DOMAINS
    return False


def decide(incoming_fields, open_rows):
    """The pure gate: given the create payload and the open board, say what
    to do. Returns {"action": "create"} or
    {"action": "update", "taskId", "matchedName"} or
    {"action": "create", "note": "..."} when a key match was deliberately
    not folded. No network in here — this is what the tests exercise."""
    key = dupe_task_key(incoming_fields.get(F["name"], ""))
    if room_enquiry_task(incoming_fields.get(F["name"])):
        return {"action": "create", "key": key, "note": "each room enquirer is their own task"}
    if not key:
        return {"action": "create", "key": key}
    incoming_sender = incoming_fields.get(F["inboundSender"], "")

    incoming_name = incoming_fields.get(F["name"], "")
    incoming_lane = fold_lane(incoming_name, incoming_fields.get(F["team"]),
                              bool(incoming_fields.get(F["maintenance"])))
    # WHEN THE GATE IS UNSURE IT CREATES, AND SAYS SO (Kevin, 14 Oct 2026).
    # Every fold a guard refuses is recorded here and reported on the create,
    # because the failure that cost him the lender request was a refusal the
    # gate never mentioned either way: success-looking JSON, exit 0, work lost.
    matches, why_matched, not_folded = [], {}, []
    for row in open_rows:
        f = row.get("fields", {})
        if _sel_name(f.get(F["status"])) in CLOSED_STATUSES:
            continue
        other = f.get(F["name"], "")
        # A REPAIR TICKET AND A REPLY TASK ARE TWO OBLIGATIONS (28 Aug 2026,
        # restated 15 Sep 2026). Read off the RECORD, ahead of both passes:
        # the exact key cannot see the Maintenance Ticket tick or Roy, and an
        # unprefixed ticket keys and words like any other task.
        if fold_lane(other, f.get(F["team"]), bool(f.get(F["maintenance"]))) != incoming_lane:
            continue
        # A DIFFERENT TENANCY, TENANT, HOUSE OR PERSON (28 Sep 2026), ahead of
        # both passes: the key pass is the one that folded one tenant's UC47
        # chase into another's. Links first, because a record id is certain.
        if links_disagree(incoming_fields, f) or identity_conflict(incoming_name, other):
            continue
        another_date = fold_on_another_date(incoming_name, other)
        if another_date:
            not_folded.append("%s: %s" % (row["id"], another_date))
            continue
        # A DIARY CARD WAITING ON KEVIN IS NEVER CHANGED UNDER HIM (18 Oct 2026). A fold appends
        # to the Description and leaves the card's diary block as it was, so a moved time would be
        # written at the old time on his yes. The new message becomes its own diary task, drafted
        # as its own card that says what it replaces.
        if calendar_task(incoming_name) and calendar_task(other) \
                and _sel_name(f.get(F["status"])) == "Approval":
            not_folded.append("%s: a diary card waiting on Kevin is never changed under him"
                              % row["id"])
            continue
        # TWO PASSES, and a match is either. The key is the fast exact bucket
        # and keeps every catch it already had; the verdict is the second pass
        # over what it missed — seven real pairs on the live queue of 28 Aug
        # 2026, each the same matter written two different ways.
        # AN ADDRESS IS NOT A SUBJECT, AND A FOLD IS DESTRUCTIVE (25 Sep 2026,
        # finding 605). Applied to BOTH passes, because either can come to rest
        # on the address alone: the key's own subject slots fall back to place
        # words when nothing else survives, and the verdict's threshold counted
        # postcode halves as telling words. Skipping the match leaves the pair
        # to the page's Duplicates lane, where Kevin sees both and decides.
        if dupe_task_key(other) == key:
            if fold_on_address_only(incoming_name, other, key.split("|")[-1].split()):
                not_folded.append("%s: same subject key, but the names agree on "
                                  "nothing but the address" % row["id"])
                continue
            # TWO SUBJECT SLOTS ARE NOT A SUBJECT (29 Oct 2026, six findings).
            # The key is a fast bucket: a lane prefix and a fixed naming
            # pattern can fill both its slots before anything about the matter
            # has been compared, so a key match now clears the word pass's own
            # bar and its qualifier segments too.
            if fold_on_a_shared_key_only(incoming_name, other):
                not_folded.append("%s: same subject key, but the names agree on "
                                  "too little else to be one matter" % row["id"])
                continue
            if fold_on_a_different_qualifier(incoming_name, other):
                not_folded.append("%s: same subject key, but the names differ on "
                                  "what the matter IS (the part after the dash)"
                                  % row["id"])
                continue
            if fold_on_a_different_reference(incoming_name, other):
                not_folded.append("%s: same subject key, but the two names carry "
                                  "different references" % row["id"])
                continue
            decided = fold_into_a_decided_card(f)
            if decided:
                not_folded.append("%s: same subject key, but %s" % (row["id"], decided))
                continue
            why_matched[row["id"]] = "same subject"
            matches.append(row)
            continue
        verdict = dupe_verdict(incoming_name, other, mode="fold")
        if verdict["match"]:
            if fold_on_address_only(incoming_name, other, verdict["shared"]):
                not_folded.append("%s: the names agree on nothing but the address"
                                  % row["id"])
                continue
            # A NUMBER ALONE IS NEVER A SUBJECT (14 Oct 2026): the house
            # number 1406, read as a reference, folded a lender request into
            # an approved pest-control card at the same property.
            if fold_on_a_number_only(incoming_name, other, verdict["shared"]):
                not_folded.append("%s: the names share a number and no subject"
                                  % row["id"])
                continue
            # TWO WEAK WORDS ARE NOT A SUBJECT (finding 20261017-phase-4-962):
            # `date`, `past`, `still`, `their` carried a hard-deadline brief
            # into an unrelated task on 16-17 Oct 2026.
            if fold_on_weak_words_only(incoming_name, other, verdict["shared"]):
                not_folded.append("%s: the names agree on nothing but function "
                                  "words, not on the subject" % row["id"])
                continue
            # A QUALIFIER SEGMENT SAYS WHICH MATTER IT IS (29 Oct 2026): a PAT
            # certificate and a gas safety record at ONE house agree on every
            # word but the document.
            if fold_on_a_different_qualifier(incoming_name, other):
                not_folded.append("%s: the names differ on what the matter IS "
                                  "(the part after the dash)" % row["id"])
                continue
            if fold_on_a_different_reference(incoming_name, other):
                not_folded.append("%s: the two names carry different references"
                                  % row["id"])
                continue
            decided = fold_into_a_decided_card(f)
            if decided:
                not_folded.append("%s: the names look like one matter, but %s"
                                  % (row["id"], decided))
                continue
            why_matched[row["id"]] = verdict["why"]
            matches.append(row)

    # WHEN THE GATE IS UNSURE IT SAYS SO, AND NAMES THE RECORD (14 Oct 2026).
    # No promise about the Duplicates lane: it is filtered to agent-owned
    # tasks, so a card held by a person appears in no lane and a note that
    # said otherwise would be wrong.
    unsure = ""
    if not_folded:
        unsure = ("%d open task(s) looked like a duplicate and the gate was not "
                  "sure, so nothing was folded into them (%s)."
                  % (len(not_folded), "; ".join(sorted(set(not_folded)))))

    if not matches:
        out = {"action": "create", "key": key}
        if unsure:
            out["note"] = ("created rather than folded: " + unsure
                           + " A fold rewrites a task Kevin may already have "
                             "approved, so an unsure gate creates and leaves both "
                             "cards open for him to merge.")
        return out

    matches.sort(key=lambda r: r.get("createdTime", ""))
    for row in matches:
        if senders_agree(incoming_sender, row.get("fields", {}).get(F["inboundSender"], "")):
            return {
                "action": "update",
                "key": key,
                "taskId": row["id"],
                "matchedName": row.get("fields", {}).get(F["name"], ""),
                # WHY it folded, in Kevin's words rather than a key. A fold he
                # cannot audit is a fold he has to take on trust.
                "matchedWhy": why_matched.get(row["id"], "same subject"),
                # A refusal elsewhere on the board rides along: the caller is
                # told about every card the gate looked at and left alone. The
                # wording is the fold path's own — this item was NOT created.
                **({"note": "folded into %s; separately, %s" % (row["id"], unsure)}
                   if unsure else {}),
            }
    return {
        "action": "create",
        "key": key,
        "note": ("subject matches %d open task(s) from a different sender; "
                 "not folding across counterparties. Both cards stay open for "
                 "Kevin." % len(matches))
                + ((" Separately, " + unsure) if unsure else ""),
    }


# A NEW ITEM THAT REPEATS A MATTER JUST CLOSED SAYS SO (inbound-comms-triage lesson
# of 2 Sep 2026: "Before creating a task, check open and recently completed tasks
# for the same matter. Join the existing one. Never raise a second"). Until 16 Nov
# 2026 `decide` read only OPEN tasks, so the fourth automated "overdue licensing
# tasks" email from one council in ten days became a fourth task with nothing on it
# to say the matter had just been closed three times.
#
# It CREATES, and stamps one Notes line naming the closed twin, its outcome and
# Kevin's reason (`SEEN BEFORE:`), so the robot that works it closes it the way the
# twin was closed instead of bringing it back to Kevin. When the twin was rejected,
# or rejected for a relevance reason, the line says so in plain words. Nothing on
# the closed task is touched. The first build REOPENED the closed task and folded
# the item in, and review of PR 959 found it reopened tasks Kevin had REJECTED on
# purpose (a reject marks Completed), wiped a rejection the accuracy figures count,
# left the completion date and Deferred Until behind, overrode decide's refusal to
# fold into a decided card and stamped the archived verdict as his own words. Kevin's
# rule when reviews ratchet: delete the mechanism. It was deleted.
#
# NARROW ON PURPOSE, so the line is right when it appears. The back-test of 16 Nov
# 2026 (586 creates in the 30 days before, each against the tasks completed in the
# 14 days before it) found the open-task fold rules matching 137 (23%) and the
# subject key alone 72 (12%): weekly reviews, each week's mail-out, the next
# episode, repeat chases. Kept to: an inbound item (it has a sender), not a
# follow-up the triage skill names on purpose (`INBOUND (follow-up):`), not a diary
# or buying task, the same sender, the same lane, no other house, tenant or linked
# record, and then EITHER the same subject word for word OR the same subject key
# with a shared reference that is not a house number (six digits or more, or digits
# inside a token such as "L01/0742989"). That marks 5 of the 221 inbound creates,
# all repeats: three copies of one council's automated reminder with the same
# subject, a premium finance notice raised twice, an insurer's second letter on one
# policy number. A looser version (the key and the sender) matched 14; the nine it
# adds include a refund request against a waste quote on the key "inbound|asks
# roy", one flat's council tax against another flat's, two different smoke alarm
# messages and two diary changes.
COMPLETED_JOIN_DAYS = 14
FOLLOW_UP_NAME_RE = re.compile(r"\(follow[- ]?up\)", re.I)


def _same_words(name):
    """The subject as words, lane prefix gone, case and punctuation ignored."""
    return " ".join(re.findall(r"[a-z0-9]+", _strip_lane_prefix(name).lower()))


def _reference_ids(name):
    """The strong ids in `name` that are a REFERENCE, not a house number: six digits or more, or digits
    written inside a token with letters, a slash or a dash ("L01/0742989", "INV-13974"). A bare "1406"
    is the house in "1406 Example Road", and a house is where, never which (14 Oct 2026)."""
    out = set()
    for sid in dupe_signals(name)[1]:
        digits = sid.split(":", 1)[1]
        token = re.search(r"[A-Za-z0-9/\-]*" + re.escape(digits) + r"[A-Za-z0-9/\-]*", str(name or ""))
        if len(digits) >= 6 or (token and token.group(0) != digits):
            out.add(sid)
    return out


def completed_twin(incoming_fields, done_rows, today=None):
    """{"row", "why"} for the task completed in the last COMPLETED_JOIN_DAYS that this
    new item repeats, newest first, or None. Pure: no network."""
    name = str(incoming_fields.get(F["name"]) or "")
    sender = str(incoming_fields.get(F["inboundSender"]) or "").strip()
    if not sender or FOLLOW_UP_NAME_RE.search(name) or calendar_task(name) or sourcing_task(name) \
            or room_enquiry_task(name):
        return None
    key = dupe_task_key(name)
    if not key:
        return None
    lane = fold_lane(name, incoming_fields.get(F["team"]), bool(incoming_fields.get(F["maintenance"])))
    words, strong = _same_words(name), _reference_ids(name)
    since = ((today or date.today()) - timedelta(days=COMPLETED_JOIN_DAYS)).isoformat()
    rows = [r for r in done_rows or []
            if _sel_name((r.get("fields") or {}).get(F["status"])) == "Completed"
            and str((r.get("fields") or {}).get(F["completion"]) or "")[:10] >= since]
    rows.sort(key=lambda r: str((r.get("fields") or {}).get(F["completion"]) or ""), reverse=True)
    for row in rows:
        f = row.get("fields") or {}
        other = str(f.get(F["name"]) or "")
        if fold_lane(other, f.get(F["team"]), bool(f.get(F["maintenance"]))) != lane:
            continue
        if links_disagree(incoming_fields, f) or identity_conflict(name, other):
            continue
        if not str(f.get(F["inboundSender"]) or "").strip() or not senders_agree(sender, f.get(F["inboundSender"])):
            continue
        if _same_words(other) == words:
            return {"row": row, "why": "the same subject, word for word, from the same sender"}
        shared = strong & _reference_ids(other)
        if not shared or dupe_task_key(other) != key:
            continue
        verdict = dupe_verdict(name, other, mode="fold")
        if not verdict["match"] or fold_on_a_number_only(name, other, verdict["shared"]) \
                or fold_on_address_only(name, other, verdict["shared"]) or fold_on_a_different_reference(name, other):
            continue
        return {"row": row, "why": "the same subject and reference (%s) from the same sender"
                                   % ", ".join(sorted(s.split(":", 1)[1] for s in shared))}
    return None


REJECTED_OUTCOME = "Rejected"


def _relevance_reasons():
    """The verdict reasons that say a task should not have existed: agent-dispatch.py's own list,
    imported, so the two can never disagree. A dispatcher that will not load gives none, and the
    line still names the outcome and the reason as they stand."""
    d, _why = load_dispatch()
    return tuple(getattr(d, "RELEVANCE_REASONS", ()) or ()) if d is not None else ()


def seen_before_line(twin, stamp):
    """The one Notes line a new task carries when it repeats a task closed in the last
    COMPLETED_JOIN_DAYS: which task, when it closed, its outcome and Kevin's reason, and, when he
    turned the matter down, that the robot closes this one the same way."""
    row = twin["row"]
    f = row.get("fields") or {}
    outcome = _sel_name(f.get(F["approvalOutcome"])).strip()
    reason = _sel_name(f.get(F["verdictReason"])).strip()
    line = ("[%s — create-agent-task] SEEN BEFORE: %s closed %s, outcome %s, reason %s (%s): %s."
            % (stamp, row.get("id", ""), str(f.get(F["completion"]) or "")[:10] or "on an unknown date",
               outcome or "none", reason or "none", twin["why"], str(f.get(F["name"]) or "")[:120]))
    if outcome == REJECTED_OUTCOME or (reason and reason in _relevance_reasons()):
        line += (" Kevin turned this matter down then%s. Close this one the same way, naming %s, and do not "
                 "bring it back to him unless something in the new item has changed."
                 % ((" (" + reason + ")") if reason else "", row.get("id", "")))
    return line


def fetch_recent_completed(days=COMPLETED_JOIN_DAYS):
    """Every task completed in the last `days`, paginated: Status Completed and the
    Status changed in that window (the Completion field is then checked client-side
    by completed_twin, so a display-name rename cannot silently empty the read)."""
    records, offset = [], None
    formula = ("AND({Status}='Completed', IS_AFTER(LAST_MODIFIED_TIME({Status}), "
               "DATEADD(NOW(), -%d, 'days')))" % (int(days) + 1))
    while True:
        params = [("pageSize", "100"), ("returnFieldsByFieldId", "true"), ("filterByFormula", formula)]
        for fid in (F["name"], F["status"], F["completion"], F["team"], F["inboundSender"], F["maintenance"],
                    F["tenancies"], F["tenants"], F["properties"], F["units"], F["approvalOutcome"],
                    F["verdictReason"]):
            params.append(("fields[]", fid))
        if offset:
            params.append(("offset", offset))
        data = _request("GET", f"/{TASKS}?{urllib.parse.urlencode(params)}")
        # A REPLY WITH NO RECORDS KEY IS AN ERROR, NOT AN EMPTY WINDOW (CLAUDE.md).
        if not isinstance(data, dict) or not isinstance(data.get("records"), list):
            raise RuntimeError("the completed-tasks read returned no records list")
        records.extend(data["records"])
        offset = data.get("offset")
        if not offset:
            return records


# Mirrors KEVIN_PARK_RE in scripts/agent-dispatch.py (tests/agent-dispatch-restore-park.test.js holds them equal).
KEVIN_PARK_LINE_RE = re.compile(r"^\[[^\]\n]*— agent-dispatch\] Parked until (\d{4}-\d{2}-\d{2}) on Kevin's answer", re.M)


def build_update(existing_fields, incoming_fields, today_iso):
    """The pure patch builder for a fold.

    - Description gains a dated update block (total capped well under
      Airtable's long-text limit; oldest history trims first).
    - FOLD TRACE: the incoming item's dedupe key (thread URL / imessage
      guid) is APPENDED to Inbound Note URL Link. Every dedupe that guards
      this pipeline — the skills' Step 3/5 FIND query and the Inbound Comms
      page's own check — matches that field by substring, so without this
      a folded thread reads as unhandled for ever and the stranded sweep
      refolds it three times a day. Space-separated on purpose: FIND still
      matches each URL, and the page's thread grouping reads the FIRST one,
      which stays the original thread.
    - Status: never moves a task OUT of Kevin's Approval queue. (The PATCH
      itself bumps Last Modified Time, so the Slack stale-approval guard
      makes Kevin re-read before approving — that is intended: new material
      on a matter he is about to sign off MUST force a re-read.)
    - Due date and Hard Deadline honour the hard-deadline contract: a hard
      deadline is a real-world date (court date, pay-by) that soft chaser
      dues must never drag around. A soft due only moves a soft due; a hard
      incoming date beats a soft existing one; two hard dates keep the
      earlier.
    - Priority only ever moves UP."""
    patch = {}
    add_desc = str(incoming_fields.get(F["desc"], "") or "").strip()[:6000]
    new_url = str(incoming_fields.get(F["inboundUrl"]) or "").strip()
    block = "\n\nUPDATE %s: new item folded in by the duplicate gate (one subject = one open task)." % today_iso
    if new_url:
        block += "\nSource: %s" % new_url
    if add_desc:
        block += "\n" + add_desc
    full = (str(existing_fields.get(F["desc"], "") or "").rstrip() + block).strip()
    if len(full) > 80000:
        full = "[earlier history trimmed by the duplicate gate]\n" + full[-80000:]
    patch[F["desc"]] = full

    old_url = str(existing_fields.get(F["inboundUrl"]) or "").strip()
    if new_url and new_url not in old_url:
        patch[F["inboundUrl"]] = (old_url + " " + new_url).strip()

    existing_status = _sel_name(existing_fields.get(F["status"]))
    # HIS PARK STANDS (finding 20261105-agent-dispatch-1207). A task Kevin parked to a date (the dispatcher's own
    # "Parked until <date> on Kevin's answer" line, KEVIN_PARK_RE in agent-dispatch.py, mirrored here and
    # drift-tested) keeps its Status and Due Date when something folds into it: on 2 Nov 2026 the weekly trust
    # review folded into a card he had parked for 90 days and put it back in front of him. The fold's text
    # still lands in the Description; it is read on the park's date.
    parked = KEVIN_PARK_LINE_RE.findall(str(existing_fields.get(F["notes"]) or ""))
    park_stands = (existing_status == "Upcoming" and bool(parked) and parked[-1] > today_iso
                   and str(existing_fields.get(F["due"]) or "")[:10] > today_iso)
    # A real deadline beats a park (review of PR #978): a hard date earlier than the park ends it.
    _in_due = str(incoming_fields.get(F["due"]) or "")[:10]
    if park_stands and bool(incoming_fields.get(F["hardDeadline"])) and _in_due and _in_due < parked[-1]:
        park_stands = False
    if park_stands:
        # Said, never silent: what folded in is read on the park's date.
        patch[F["notes"]] = (str(existing_fields.get(F["notes"]) or "").rstrip() + "\n\n[%s — create-agent-task] "
                             "Folded in while Kevin's park stands until %s: read on that date (see the Description)."
                             % (today_iso, parked[-1])).strip()[-90000:]
    if existing_status != "Approval" and not park_stands:
        # Same allowed set as a create: the fold path PATCHes with typecast
        # on, so an unvalidated value here would mint the phantom option the
        # create path now refuses.
        wanted = _sel_name(incoming_fields.get(F["status"]))
        senders = [x for x in (incoming_fields.get(F["sentForApprovalBy"]) or []) if x]
        has_sender = bool(senders)
        patch[F["status"]] = (wanted if wanted in NEW_TASK_STATUSES
                              and (wanted != "Approval" or has_sender) else "Today")
        # A CARD WITHOUT ITS SENDER IS NOT IN THE QUEUE (4 Nov 2026, finding
        # 20261104-agent-dispatch-1189). The fold moved Status to Approval and
        # left Sent For Approval By as the existing task had it — usually
        # empty, because the task it folded into was ordinary work. The gate
        # hides an Approval row with no sender (`has_sender` above is the same
        # test), so the card was at Approval, counted as waiting, and shown to
        # Kevin nowhere. Whenever this patch is the write that makes the row a
        # card, the sender rides along in the SAME write.
        if patch[F["status"]] == "Approval" and has_sender:
            old_senders = [x for x in (existing_fields.get(F["sentForApprovalBy"]) or []) if x]
            if sorted(old_senders) != sorted(senders):
                patch[F["sentForApprovalBy"]] = senders

    ex_due = str(existing_fields.get(F["due"]) or "")[:10]
    in_due = "" if park_stands else str(incoming_fields.get(F["due"]) or "")[:10]
    ex_hard = bool(existing_fields.get(F["hardDeadline"]))
    in_hard = bool(incoming_fields.get(F["hardDeadline"]))
    # WHOSE HARD DATE IS IT (28 Oct 2026, finding 20261024-phase-3-1067). The
    # marker line is written by apply_letter_deadline and by nothing else, so
    # it is the one reliable signal that a date was READ OUT OF THE LETTER in
    # code rather than judged by a model. "Two hard dates keep the earlier" is
    # right between two letter dates and wrong against a judged one: on
    # 23 Oct 2026 four tasks were created at 08:08-08:09 carrying Hard
    # Deadline and the creation day as the due date, the real letters were
    # folded in an hour later with 2026-10-27 and 2026-11-04 stamped, and
    # min() kept the creation day on all four. Hard Deadline plus a creation
    # day makes a task overdue the next morning, which is how
    # hard-deadline-passed-still-open rose to 15 on dates that were never
    # deadlines. A stamped date therefore beats an unstamped one even when it
    # is later; between two stamped dates the earlier still wins.
    ex_stamped = DEADLINE_MARKER in str(existing_fields.get(F["desc"], "") or "")
    in_stamped = DEADLINE_MARKER in str(incoming_fields.get(F["desc"], "") or "")
    if in_hard and in_due:
        if not ex_hard:
            patch[F["due"]] = in_due
            patch[F["hardDeadline"]] = True
        elif not ex_due or in_due < ex_due:
            patch[F["due"]] = in_due
        elif in_stamped and not ex_stamped:
            patch[F["due"]] = in_due
    elif not ex_hard and existing_status != "Approval":
        dues = [d for d in (ex_due, in_due) if d]
        if dues:
            patch[F["due"]] = min(dues)

    old_p = PRIORITY_RANK.get(_sel_name(existing_fields.get(F["priority"])), -1)
    new_p = PRIORITY_RANK.get(_sel_name(incoming_fields.get(F["priority"])), -1)
    if new_p > old_p:
        patch[F["priority"]] = _sel_name(incoming_fields.get(F["priority"]))
    return patch


# ── Airtable transport (network only below this line) ────────────────────

def pat():
    path = os.path.expanduser("~/.config/od/airtable_pat")
    with open(path) as fh:
        return fh.read().strip()


def _request(method, path, body=None):
    url = f"https://api.airtable.com/v0/{BASE_ID}{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": f"Bearer {pat()}",
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as e:
        raise RuntimeError(
            f"Airtable {method} {path} -> HTTP {e.code}: "
            f"{e.read().decode('utf-8', 'replace')[:300]}") from None


def fetch_open_tasks():
    """Every open task, paginated (the one lesson of the recon accuracy
    card: a hand-rolled read that skips the offset token scores one page).
    Server-side filter on Status only; the key match runs client-side, so a
    display-name rename cannot silently empty the gate."""
    records, offset = [], None
    while True:
        params = [("pageSize", "100"), ("returnFieldsByFieldId", "true"),
                  ("filterByFormula", "AND({Status}!='Completed', {Status}!='Cancelled')")]
        for fid in (F["name"], F["status"], F["due"], F["priority"],
                    F["team"], F["inboundSender"], F["maintenance"],
                    F["tenancies"], F["tenants"], F["properties"], F["units"],
                    # A CARD KEVIN HAS DECIDED IS NEVER FOLDED INTO (17 Oct
                    # 2026, finding 952, second recorded instance). The gate
                    # could not refuse what it never read.
                    F["approvalOutcome"], F["approvedAt"]):
            params.append(("fields[]", fid))
        if offset:
            params.append(("offset", offset))
        qs = urllib.parse.urlencode(params)
        data = _request("GET", f"/{TASKS}?{qs}")
        records.extend(data.get("records", []))
        offset = data.get("offset")
        if not offset:
            return records


def post_comment(task_id, text):
    try:
        _request("POST", f"/{TASKS}/{task_id}/comments", {"text": text[:4000]})
    except Exception as e:  # best-effort trail, same as the page's comment
        print(f"comment failed (non-fatal): {e}", file=sys.stderr)


# A CHILD OF AN APPROVED TASK (finding 20260924-agent-dispatch-590, 25 Sep 2026).
# recPFxDmGX5pbonD2 (23 Viola Street EICR) was approved to raise one quote-request
# email per contractor as tasks of their own, each with its own card. The fold
# gate matched the new task to its open sibling on "quote request eicr" and
# folded it in, so the emails could never be raised. `--parent <approved task>`
# creates the child as its own task: the parent must be open and carry the marks
# only a real approval leaves (Sent For Approval By and Approved At), the
# refusals still run, only the fold is skipped, and the child goes to the gate
# itself, because a child of an approved parent is not approved.
APPROVED_OUTCOMES = ("Approved as-is", "Approved with minor edits")


def parent_problem(parent_id):
    """Why PARENT cannot vouch for a new child task, or ''. The approval is
    judged by the ONE shared check (scripts/approval_evidence.py), so an
    Approved At copied from elsewhere and older than the task fails here as it
    does at the send (second review, 25 Sep 2026)."""
    try:
        rec = _request("GET", f"/{TASKS}/{parent_id}?returnFieldsByFieldId=true") or {}
    except RuntimeError as exc:
        return f"the parent {parent_id} could not be read ({str(exc)[:120]})"
    pf = rec.get("fields", {}) or {}
    sel_ = lambda v: v.get("name", "") if isinstance(v, dict) else (v or "")
    status = sel_(pf.get(F["status"]))
    if status in ("Completed", "Cancelled"):
        return f"the parent {parent_id} is {status}"
    if sel_(pf.get(F["approvalOutcome"])) not in APPROVED_OUTCOMES:
        return f"the parent {parent_id} is not approved (outcome {sel_(pf.get(F['approvalOutcome'])) or 'empty'!r})"
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from approval_evidence import approval_evidence_problem
    why = approval_evidence_problem(pf, rec.get("createdTime") or "")
    return f"the parent {parent_id} carries no real approval: {why}" if why else ""


def open_child_of(parent_id, name):
    """An open task already raised as a child of PARENT with the same NAME, or
    None. The fold is off for a child, so this is its duplicate check: an agent
    that retries the same --parent create gets the first child back, never a
    second one. The exact name, not the fold key: the key reads "compliance
    eicr quote" for every contractor, so a second contractor's child would
    have been swallowed, which is finding 590 again (third review)."""
    want = " ".join(str(name or "").lower().split())
    formula = (f"AND(NOT({{Status}}='Completed'), NOT({{Status}}='Cancelled'), "
               f"FIND('CHILD OF {parent_id} ', {{Description}}))")
    offset = None
    while True:
        q = [("filterByFormula", formula), ("pageSize", "100"), ("returnFieldsByFieldId", "true"),
             ("fields[]", F["name"])]
        if offset:
            q.append(("offset", offset))
        page = _request("GET", f"/{TASKS}?" + urllib.parse.urlencode(q)) or {}
        for row in page.get("records", []):
            if " ".join(str((row.get("fields", {}) or {}).get(F["name"], "")).lower().split()) == want:
                return row
        offset = page.get("offset")
        if not offset:
            return None


# A FIELD THAT DID NOT STICK MUST NOT BE SILENT (finding 20260925-daily-ops-613).
#
# On 25 Sep 2026 a create passed Team Member = [recHEt2VPYothaqTd] (Kevin), the
# script printed {"action":"created"} with no warning, and reading the new record
# recrOZw5yeFI9M5hG straight back showed Team Member: None. A direct PATCH of the
# same field with the same id then worked first try, so neither the id nor the
# field was wrong. That silence is the damaging part: a blank Team Member means an
# AI AGENT owns the task, so every task raised FOR KEVIN became agent-owned and
# nothing on any surface said so.
#
# The root cause is still unknown and is deliberately not guessed at here. What is
# fixed is the silence: the record is read back, anything asked for and missing is
# PATCHed once (the route the finding proved works), and whatever still will not
# stick is printed loudly and exits non-zero rather than reporting a clean create.
def unwritten_fields(sent, live):
    """Field ids that were asked for and are absent from the live record.

    Pure, so the selftest covers every shape offline. Only ABSENCE is checked,
    never equality: Airtable legitimately reshapes what it stores (a link field
    comes back as a list of ids, a date normalises), and a mismatch check would
    fail on its own formatting. A falsy value asked for is skipped — clearing a
    field is the one case where absent IS what was asked for."""
    out = []
    for key, want in (sent or {}).items():
        if want is None or want == "" or want == [] or want is False:
            continue
        got = (live or {}).get(key)
        if got is None or got == "" or got == []:
            out.append(key)
    return out


def _field_names(ids):
    """Field ids back to the names in F, so the error names something readable."""
    rev = {v: k for k, v in F.items()}
    return [rev.get(i, i) for i in ids]


# A HOLDER NO ROBOT WORKS IS MOVED AT THE DOOR, NEVER REFUSED (Kevin, 15 Oct 2026, after PR #792).
#
# PR #792 taught the board to move a live task held by an AI agent no robot works: the AI
# Bookkeeper (the Reconciliation tab's own matcher, outside agent-dispatch.py's ALL_AGENTS) held
# tasks daily-ops raised from failed data invariants on 30 Sep, 3, 5, 11 and 15 Oct, and each
# waited up to seven days for the board. This places it right at creation instead. The test is
# agent-dispatch.py's own `no_lane_holders` over its own two reads (`fetch_ai_agents`,
# `fetch_role_roster`), imported, never copied, so the gate, the dispatcher and the Operations
# Manager give one answer to "does any robot work this holder?".
#
# NOTHING CAN BE LOST (review of PR #793). An owner problem never refuses: exit 3 means "an
# auto-reply, archive it" to the inbox skills (inbound-email-triage, inbound-messages-sweep) and
# GUARDRAILS, so a refusal for a paused agent would have archived real mail with no task. Instead
# the task is CREATED with a working agent as Team Member (the Bookkeeper's work goes to the AI
# Analyst, anything else to the AI CEO, which routes it), exit 0, `rerouted` in the JSON and a
# dated REROUTED line in its Notes saying from whom and why.
#
#  * A person (Roy, Kevin), a blank Team Member or a set Assignee is never moved.
#  * An agent on its own schedule (Inbox Triage, the Content Engine) raises its OWN cards: its job
#    creates the task and submits it in the same run, and `route` refuses it as a target, so a task
#    made on its row is its own card, the case no_lane_holders lets through once Kevin answers.
#  * Anything that cannot be checked (the dispatcher will not import, a read fails, the check
#    itself errors) creates the task with the owner it was given and says NOT CHECKED (stderr and
#    `holderCheck` in the JSON). A register read that fails alone is judged by the dispatcher's
#    list, exactly as build_queue judges it, and says so. The board's ownerless step is the
#    backstop.

# Same id as AF["assignee"] in agent-dispatch.py (drift-tested in tests/create-task-no-lane.test.js).
ASSIGNEE_FIELD = "fldELMncVJYPDRJNc"
# Where work goes instead of an agent no robot works, keyed by its live Team Members NAME. The
# value is the dispatcher's agent file, resolved through its own roster (ALL_AGENTS), so no
# Team Members id is typed here. A holder not listed goes to the AI CEO, which routes it.
NO_TASK_SUCCESSOR = {"AI Bookkeeper": "worker-analyst"}
CEO_AGENT_FILE = "od-ceo"
REROUTE_MARK = "— create-agent-task] REROUTED: "

_DISPATCH = None


def _dispatch():
    """agent-dispatch.py as a module, imported once, never copied (task-manager.py's pattern).
    Its reads go through THIS file's `_request`, so the gate has one Airtable client and a test
    that fakes `_request` fakes every read the gate makes. Raises on a failed import: call
    load_dispatch, which never does."""
    global _DISPATCH
    if _DISPATCH is None:
        import importlib.util
        p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agent-dispatch.py")
        spec = importlib.util.spec_from_file_location("od_dispatch_for_gate", p)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        mod._request = lambda method, path, body=None: _request(method, path, body)
        _DISPATCH = mod
    return _DISPATCH


def load_dispatch():
    """(the dispatcher module, '') or (None, the NOT CHECKED line). A dispatcher that will not
    import never blocks a create: the task is made with the owner it was given."""
    try:
        return _dispatch(), ""
    except (Exception, SystemExit) as exc:   # noqa: BLE001 — said in the output, never swallowed
        return None, ("NOT CHECKED: agent-dispatch.py could not be loaded (%s: %s), so whether a "
                      "robot works this Team Member was not checked"
                      % (type(exc).__name__, str(exc)[:160]))


def read_holder_rosters(d):
    """(ai_agents, roster, note) through the dispatcher's own two reads. ai_agents None: the Team
    Members read failed, so nothing can be judged (a person and an agent look alike without it).
    roster None: the register read failed, so the dispatcher's list alone judges, as build_queue
    does. `note` says which, in NOT CHECKED words, or is ''."""
    try:
        ai_agents = d.fetch_ai_agents()
    except (Exception, SystemExit) as exc:   # noqa: BLE001 — said in the output, never swallowed
        return None, None, ("NOT CHECKED: the Team Members read failed (%s), so whether a robot "
                            "works this Team Member was not checked" % str(exc)[:200])
    try:
        roster = d.fetch_role_roster()
        if not roster:
            raise RuntimeError("the register read returned no role agents")
    except (Exception, SystemExit) as exc:   # noqa: BLE001
        return ai_agents, None, ("NOT CHECKED: the AI Agents register read failed (%s); judged by "
                                 "the dispatcher's list alone, so a role agent Kevin paused was "
                                 "not checked" % str(exc)[:200])
    return ai_agents, roster, ""


def agent_for_file(agent_file, d):
    """(Team Members id, name, '') of the one agent the dispatcher's own roster (ALL_AGENTS) runs
    under AGENT_FILE, or (None, '', why). The roster only: whether a robot works it is
    holder_check's question."""
    if agent_file == CEO_AGENT_FILE:
        ids = [d.CEO_REC_ID]
    else:
        ids = [i for i, a in d.ALL_AGENTS.items()
               if a.get("agent") == agent_file and i not in d.OFF_BOARD]
    if len(ids) != 1:
        return None, "", ("the dispatcher works no single agent under %r (%d found)"
                          % (agent_file, len(ids)))
    return ids[0], d.ALL_AGENTS[ids[0]]["name"], ""


def working_agent(agent_file, d, ai_agents=None, roster=None):
    """(Team Members id, name, '') of the agent the dispatcher works under AGENT_FILE, or
    (None, '', why). The id comes from the dispatcher's own roster, never typed here; with a live
    Team Members read it must be a row with Is AI Agent ticked that a robot works (no_lane_holders
    finds no problem). With no read, the dispatcher's id stands unconfirmed."""
    rec, name, why = agent_for_file(agent_file, d)
    if not rec:
        return None, "", why
    if ai_agents is not None:
        if rec not in ai_agents:
            return None, "", ("%s (%s) is not a Team Members row with Is AI Agent ticked"
                              % (name, rec))
        name = ai_agents[rec]
        if d.no_lane_holders([rec], [], ai_agents, False, roster, ""):
            return None, "", ("no robot works %s (%s): %s"
                              % (name, rec, d.holder_problem(rec, roster, "")))
    return rec, name, ""


def _link_list(v):
    """A link field's ids in the order given, each once (the first holder decides the successor)."""
    out = []
    for x in (v if isinstance(v, (list, tuple)) else [v] if isinstance(v, (str, dict)) else []):
        i = x.get("id", "") if isinstance(x, dict) else str(x or "")
        if i and i not in out:
            out.append(i)
    return out


def holder_check(fields, d, reads):
    """What the dispatcher says about the Team Member a create carries: {"problem", "held",
    "use", "note"}. `problem` is '' when a robot works a holder, a person holds it or nobody does;
    otherwise the plain reason, `held` the holders no robot works ([{"id", "name"}]) and `use`
    the working agent to give it to ({"id", "name", "agentFile"}, None if none could be named).
    `note` is the NOT CHECKED line when a read failed. `reads` is read_holder_rosters' answer."""
    out = {"problem": "", "held": [], "use": None, "note": ""}
    team = _link_list(fields.get(F["team"]))
    if not team or fields.get(ASSIGNEE_FIELD) or any(d.own_go_signal(i) for i in team):
        return out
    ai_agents, roster, out["note"] = reads
    if ai_agents is None:
        return out
    # A link given by NAME is linked by the typecast retry to the row of that name, so it is
    # judged as that row: "AI Bookkeeper" is the Bookkeeper, not a person.
    by_name = {str(n).strip().lower(): i for i, n in ai_agents.items()}
    team = [by_name.get(str(t).strip().lower(), t) for t in team]
    if any(d.own_go_signal(i) for i in team):
        return out
    sent_by = [by_name.get(str(t).strip().lower(), t)
               for t in _link_list(fields.get(F["sentForApprovalBy"]))]
    outcome = _sel_name(fields.get(F["approvalOutcome"]))
    held = d.no_lane_holders(team, sent_by, ai_agents, False, roster, outcome)
    if not held:
        return out
    out["held"] = [{"id": i, "name": ai_agents.get(i, i)} for i in held]
    out["problem"] = "%s takes no tasks: %s" % (
        ", ".join("%s (%s)" % (h["name"], h["id"]) for h in out["held"]),
        d.holder_problem(held[0], roster, outcome))
    successors = [NO_TASK_SUCCESSOR[n] for n in (ai_agents.get(i, "") for i in held)
                  if n in NO_TASK_SUCCESSOR]
    for agent_file in successors[:1] + [CEO_AGENT_FILE]:
        rec, name, _ = working_agent(agent_file, d, ai_agents, roster)
        if rec:
            out["use"] = {"id": rec, "name": name, "agentFile": agent_file}
            break
    return out


def _reroute(fields, frm, to, why, stamp):
    """Put TO on the task as its Team Member and say so in a dated Notes line."""
    fields[F["team"]] = [to["id"]]
    line = ("[%s %s%s, so nothing would ever pick this task up on that row. Given to %s (%s) "
            "instead." % (stamp, REROUTE_MARK, why, to["name"], to["id"]))
    existing = str(fields.get(F["notes"]) or "").rstrip()
    fields[F["notes"]] = (existing + "\n\n" + line).strip()
    return {"from": frm, "to": {"id": to["id"], "name": to["name"]}, "why": why}


def settle_owner(fields, owner=None, stamp=""):
    """Who holds the task, settled before the board is read (15 Oct 2026). Never refuses, never
    raises, never drops the task: returns (fields, rerouted, notes). `rerouted` is
    {"from", "to", "why"} when the Team Member was moved to a working agent; `notes` are the lines
    to say on stderr and in `holderCheck` (NOT CHECKED, or an --owner that was not used)."""
    fields = dict(fields)
    team = _link_list(fields.get(F["team"]))
    if not owner and (not team or fields.get(ASSIGNEE_FIELD)):
        return fields, None, []
    d, why = load_dispatch()
    if d is not None and not owner and any(d.own_go_signal(i) for i in team):
        return fields, None, []   # its own card: no read needed (holder_check says the same)
    if d is None:
        if owner and not team:
            why += ("; --owner %s could not be resolved, so the task has no Team Member and the "
                    "Operations Manager's ownerless step places it" % owner)
        return fields, None, [why]
    try:
        notes, rerouted = [], None
        reads = read_holder_rosters(d)
        if owner:
            rec, name, why = agent_for_file(owner, d)
            if team and team != [rec]:
                notes.append("--owner %s was not used: the fields already carry Team Member %s, "
                             "which was kept and checked" % (owner, ", ".join(team)))
            elif rec:
                fields[F["team"]] = [rec]
            else:
                rec, name, _ = working_agent(CEO_AGENT_FILE, d, reads[0], reads[1])
                if rec:
                    rerouted = _reroute(fields, [{"id": "", "name": "--owner " + owner}],
                                        {"id": rec, "name": name}, "--owner " + why, stamp)
                if reads[2]:
                    notes.append(reads[2])
                return fields, rerouted, notes
        check = holder_check(fields, d, reads)
        if check["note"]:
            notes.append(check["note"])
        if check["problem"] and check["use"]:
            rerouted = _reroute(fields, check["held"], check["use"], check["problem"], stamp)
        elif check["problem"]:
            notes.append("NOT PLACED: %s, and no working agent could be named, so it was created "
                         "as given" % check["problem"])
        return fields, rerouted, notes
    except Exception as exc:   # noqa: BLE001 — said in the output, never swallowed
        return fields, None, ["NOT CHECKED: the holder check failed (%s: %s), so the task was "
                              "created with the owner it was given"
                              % (type(exc).__name__, str(exc)[:160])]


def cmd_create(fields, force=False, dry_run=False, parent=None, owner=None):
    if F["name"] not in fields or not str(fields[F["name"]]).strip():
        print("fields JSON must carry the Task Name field " + F["name"], file=sys.stderr)
        return 1
    if parent:
        why = parent_problem(parent)
        if why:
            print(json.dumps({"action": "refused", "reason": f"--parent refused: {why}", "dryRun": dry_run}))
            return 3
        fields = dict(fields)
        fields[F["desc"]] = (f"CHILD OF {parent} (an approved task whose job is to raise this one; "
                             "it goes to the gate itself).\n\n" + str(fields.get(F["desc"]) or "")).strip()

    # WHO HOLDS IT, before the board is read or anything written (15 Oct 2026). Not skipped by
    # --force, and never a refusal: an owner no robot works is replaced and said (settle_owner).
    fields, rerouted, holder_notes = settle_owner(fields, owner, date.today().strftime("%d %b %Y"))
    holder_note = " | ".join(holder_notes)
    if rerouted:
        print("REROUTED: %s; Team Member set to %s (%s)."
              % (rerouted["why"], rerouted["to"]["name"], rerouted["to"]["id"]), file=sys.stderr)
    if holder_note:
        print("HOLDER " + holder_note + ". The Operations Manager's ownerless step is the "
              "backstop.", file=sys.stderr)

    cache = load_scan_cache()

    # The letter's own `Deadline:` line decides the date, in code. Both this
    # and the correction below run BEFORE the board read, because the fold
    # path in build_update compares due dates and would otherwise keep the
    # wrong one as "the earlier hard date".
    stamped = apply_letter_deadline(fields, cache)
    if stamped:
        print("HARD DEADLINE STAMPED: %s" % stamped, file=sys.stderr)
    else:
        # Fallback for mail that states no `Deadline:` line: correct a hard
        # deadline the model set to the receipt date. Never runs over a
        # parsed date — a stated deadline is not a judgement call.
        corrected = hard_deadline_correction(fields, date.today())
        if corrected:
            fields[F["due"]] = corrected[0]
            print("DUE DATE CORRECTED: %s" % corrected[1], file=sys.stderr)

    fixed = normalise_status(fields, date.today().strftime("%d %b %Y"))
    if fixed:
        print("STATUS CORRECTED: %s" % fixed, file=sys.stderr)

    verdict = {"action": "create", "key": dupe_task_key(fields.get(F["name"], ""))}
    if not force:
        # Refuse BEFORE the board read: an auto-reply is not a matter, so the
        # duplicate question never arises. --force is the human override and
        # is logged by the caller's own reason.
        # TWO REFUSALS, TWO EXIT CODES (finding 20261027-inbound-email-triage-1098).
        # Exit 3 means "auto-reply" to inbound-email-triage and
        # inbound-messages-sweep, and both answer it by archiving the message.
        # A never-a-card refusal is a different ruling of Kevin's, so it gets
        # its own code and its own `refusal` field: on 27 Oct 2026 an HMRC
        # compliance-check email was refused as never-a-card and the skill read
        # the 3 as "auto-reply", archiving a tier-1 enquiry with a hard deadline
        # and no task.
        why = auto_reply_refusal(fields, cache)
        kind = "auto-reply"
        if not why:
            why = never_a_card_refusal(fields)
            kind = "never-a-card"
        if why:
            print(json.dumps({"action": "refused", "refusal": kind, "reason": why,
                              "key": verdict["key"], "dryRun": dry_run}))
            return 3 if kind == "auto-reply" else 4
    if parent and not force:
        twin = open_child_of(parent, fields.get(F["name"], ""))
        if twin:
            print(json.dumps({"action": "exists", "taskId": twin["id"], "key": verdict["key"],
                              "why": f"an open child of {parent} with the same subject already exists",
                              "dryRun": dry_run}))
            return 0
    if not force and not parent:
        rows = fetch_open_tasks()
        if not rows:
            # CONTROL: the board carries hundreds of open tasks at all times.
            print("GATE COULD NOT RUN: open-tasks read returned zero rows "
                  "(expected hundreds) — check the Status field name. "
                  "Nothing was created; count this item unhandled.", file=sys.stderr)
            return 2
        verdict = decide(fields, rows)
        # NOTHING OPEN TO FOLD INTO: does it repeat a matter closed in the last two weeks (16 Nov 2026)?
        # Read only for an item completed_twin could match, so most creates cost no second read. It is
        # created either way; a twin only adds the SEEN BEFORE line. A read that fails is NOT CHECKED.
        if verdict["action"] == "create" and str(fields.get(F["inboundSender"]) or "").strip() \
                and not FOLLOW_UP_NAME_RE.search(str(fields.get(F["name"]) or "")):
            try:
                twin = completed_twin(fields, fetch_recent_completed())
            except (RuntimeError, OSError, ValueError) as exc:
                twin = None
                verdict["note"] = ((verdict.get("note", "") + " ").lstrip()
                                   + "NOT CHECKED: the tasks completed in the last %d days could not be read (%s), "
                                     "so a repeat of a closed matter was not looked for." % (COMPLETED_JOIN_DAYS, str(exc)[:120]))
            if twin:
                seen = seen_before_line(twin, datetime.now().strftime("%d %b %Y %H:%M"))
                fields = dict(fields)
                fields[F["notes"]] = (str(fields.get(F["notes"]) or "").rstrip() + "\n\n" + seen).strip()
                verdict["seenBefore"] = twin["row"]["id"]

    if verdict["action"] == "update":
        task_id = verdict["taskId"]
        live = _request("GET", f"/{TASKS}/{task_id}?returnFieldsByFieldId=true")
        patch = build_update(live.get("fields", {}), fields, date.today().isoformat())
        if not dry_run:
            _request("PATCH", f"/{TASKS}/{task_id}",
                     {"typecast": True, "fields": patch})
            post_comment(task_id,
                         "Duplicate gate: folded a new item into this task instead of "
                         "creating a sibling (one subject = one open task). "
                         "New item: " + str(fields.get(F["name"], "")))
            write_track_record(task_id, fields)
        # EVERY FOLD STATES ITS REASON AT THE CALL SITE (14 Oct 2026). The
        # incident's output named the task it folded into and nothing about
        # WHY, so "same reference 1406" — a house number — was invisible to
        # the caller and to the run log.
        folded_out = {"action": "updated", "taskId": task_id,
                      "matchedName": verdict.get("matchedName", ""),
                      "matchedWhy": verdict.get("matchedWhy", ""),
                      "key": verdict.get("key", ""), "dryRun": dry_run}
        if verdict.get("note"):
            folded_out["note"] = verdict["note"]
        if holder_note:
            folded_out["holderCheck"] = holder_note
        print(json.dumps(folded_out))
        print("FOLDED into %s (%s): %s" % (task_id, verdict.get("matchedWhy", ""),
                                           verdict.get("matchedName", "")), file=sys.stderr)
        if verdict.get("note"):
            print("GATE NOTE: " + verdict["note"], file=sys.stderr)
        return 0

    room_block = room_enquiry_block(fields[F["name"]]) if room_enquiry_task(fields[F["name"]]) else ""
    if room_block:
        fields = dict(fields)
        fields[F["desc"]] = (str(fields.get(F["desc"]) or "").rstrip() + "\n\n" + room_block).strip()
    if not dry_run:
        # typecast OFF, deliberately: with it on, a select value nobody has
        # ever seen becomes a new option instead of an error, and the task it
        # rides on is on no surface. Link fields take record ids and select
        # fields take existing option names; a miss is a loud 422 here, never
        # a quiet new option.
        try:
            created = _request("POST", f"/{TASKS}", {"typecast": False, "fields": fields})
        except RuntimeError as exc:
            if "422" not in str(exc):
                raise
            # A 422 with typecast off is a value Airtable will not take as-is
            # (a collaborator passed by email is the known case). Status is
            # already validated above, so the retry can no longer mint a
            # Status option; it is logged so a caller passing a bad select
            # value is seen rather than silently coerced.
            print("TYPECAST FALLBACK: the create was refused with typecast off "
                  f"({str(exc)[:200]}); retrying with typecast on, Status already "
                  "validated", file=sys.stderr)
            created = _request("POST", f"/{TASKS}", {"typecast": True, "fields": fields})
        task_id = created.get("id", "")
        write_track_record(task_id, fields)
    else:
        task_id = "(dry run)"
    out = {"action": "created", "taskId": task_id, "key": verdict.get("key", ""),
           "dryRun": dry_run, "status": fields.get(F["status"])}
    if verdict.get("seenBefore"):
        out["seenBefore"] = verdict["seenBefore"]
    missing, repaired = [], []
    if not dry_run and task_id:
        live = _request("GET", f"/{TASKS}/{task_id}?returnFieldsByFieldId=true")
        missing = unwritten_fields(fields, live.get("fields", {}))
        if missing:
            print("FIELDS DID NOT STICK ON CREATE: %s — retrying as a PATCH"
                  % ", ".join(_field_names(missing)), file=sys.stderr)
            try:
                _request("PATCH", f"/{TASKS}/{task_id}",
                         {"typecast": True,
                          "fields": {k: fields[k] for k in missing}})
                live = _request("GET", f"/{TASKS}/{task_id}?returnFieldsByFieldId=true")
                still = unwritten_fields(fields, live.get("fields", {}))
            except RuntimeError as exc:
                print("REPAIR PATCH FAILED: %s" % str(exc)[:200], file=sys.stderr)
                still = missing
            repaired = [k for k in missing if k not in still]
            missing = still
            if repaired:
                out["fieldsRepaired"] = _field_names(repaired)
        if missing:
            out["fieldsNotWritten"] = _field_names(missing)
    if fixed:
        out["statusCorrected"] = fixed
    if rerouted:
        out["rerouted"] = rerouted
    if holder_note:
        out["holderCheck"] = holder_note
    if verdict.get("note"):
        out["note"] = verdict["note"]
        print("GATE NOTE: " + verdict["note"], file=sys.stderr)
    print(json.dumps(out))
    if missing:
        # The task EXISTS — the caller must not create it again. Exit 4 says
        # "created, but incomplete", so a wrapper grades the run as failed and
        # somebody looks, instead of the drop passing as a clean create.
        print("CREATED BUT INCOMPLETE: %s could not be written on %s. A blank "
              "Team Member means an AI agent owns this task, so an owner that "
              "did not stick changes who holds it."
              % (", ".join(_field_names(missing)), task_id), file=sys.stderr)
        return 4
    return 0


def track_record_for(fields, task_id=None, runner=None):
    """The TRACK RECORD block for a new task: every past task and email with
    the same sender, and any reference-like token in the name or description.
    Kevin's decision (8 Sep 2026): retrieval is a tool the triage step runs
    at creation, so every downstream agent inherits the same record. Returns
    the block text; a failure returns a line that SAYS it failed, so absence
    is visible on the card rather than silent."""
    import subprocess
    sender = str(fields.get(F["inboundSender"]) or "").strip().lower()
    text = " ".join(str(fields.get(k) or "") for k in (F["name"], F["desc"]))
    cmd = [sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "agent-dispatch.py"),
           "history", "--text", "--from-text", text[:2000]]
    if task_id and task_id != "(dry run)":
        cmd += ["--task", task_id]
    if sender and "@" in sender:
        cmd += ["--email", sender]
    run = runner or (lambda c: subprocess.run(c, capture_output=True, text=True, timeout=120))

    # THE REASON FIRST, AND ONE RETRY (findings 20261007-inbound-comms-triage-776
    # and 20261016-inbound-email-triage-954). Three creates across the 7 and 16
    # Oct triage slots wrote "TRACK RECORD: not built (Command [python3 …" into
    # Notes: str(e) cut at 120 characters is the COMMAND, so nobody could tell a
    # timeout from a crash, and one history call failing under Gmail pacing cost
    # the task its record for good. Now the line leads with what went wrong and
    # the call is tried once more before the record is given up.
    def why(e):
        if isinstance(e, subprocess.TimeoutExpired):
            return "timed out after %ss" % (int(e.timeout) if e.timeout else "?")
        return "%s: %s" % (type(e).__name__, str(e).strip()[-160:])

    reason = ""
    for attempt in (1, 2):
        try:
            r = run(cmd)
        except Exception as e:                               # noqa: BLE001
            reason = why(e)
            continue
        if getattr(r, "returncode", 1) == 0 and (r.stdout or "").strip():
            return r.stdout.strip()
        last = ((r.stderr or "").strip().splitlines() or ["no output and no error"])[-1][:160]
        reason = "exit %s: %s" % (getattr(r, "returncode", "?"), last)
    return "TRACK RECORD: not built (%s; tried twice)" % reason


TRACK_BLOCK_RE = re.compile(
    r"^\[[^\]\n]*— create-agent-task\] TRACK RECORD:[^\n]*\n?"
    r"(?:[ \t]*[-*][ \t]+(?:\d{1,2} \w{3,4} \d{4}|\d{4}-\d{2}-\d{2})[^\n]*\n?)*", re.M)


def merge_track_record(notes, block, stamp):
    """One TRACK RECORD block per task: the newest replaces the one this gate
    wrote before (a subject that re-arrives five times must not stack five),
    and the length cap cuts on a line, never mid-stamp (review, 8 Sep 2026)."""
    kept = TRACK_BLOCK_RE.sub("", str(notes or "")).rstrip()
    merged = (kept + f"\n\n[{stamp} — create-agent-task] " + block).strip()
    if len(merged) > 90000:
        merged = merged[-90000:]
        cut = merged.find("\n")
        merged = merged[cut + 1:] if cut != -1 else merged
    return merged


def write_track_record(task_id, fields):
    """Put the TRACK RECORD on the task's Notes, dated, so the card and
    every agent see it. Never raises: a task with no record beats no task."""
    try:
        block = track_record_for(fields, task_id)
        live = _request("GET", f"/{TASKS}/{task_id}?returnFieldsByFieldId=true").get("fields", {}) or {}
        notes = merge_track_record(live.get(F["notes"]), block, date.today().strftime("%d %b %Y"))
        _request("PATCH", f"/{TASKS}/{task_id}", {"typecast": True, "fields": {F["notes"]: notes}})
        print("TRACK RECORD written: %s" % block.splitlines()[0][:120], file=sys.stderr)
    except Exception as e:                                   # noqa: BLE001
        print("TRACK RECORD not written: %s" % str(e)[:200], file=sys.stderr)


def cmd_check(name):
    rows = fetch_open_tasks()
    if not rows:
        print("GATE COULD NOT RUN: open-tasks read returned zero rows", file=sys.stderr)
        return 2
    print(json.dumps(decide({F["name"]: name}, rows)))
    return 0


def selftest():
    checks = []

    def check(label, cond):
        checks.append((label, bool(cond)))

    k = dupe_task_key
    check("references collide", k("Chase Acme invoice #2") == k("Chase Acme invoice #3"))
    check("brand digits kept", "v12" in k("Renew v12 licence"))
    check("pure digits dropped", "4471902" not in k("Pay ref 4471902"))
    check("empty name empty key", k("") == "" and k("#12345") == "")
    # Weekday and month words never count toward the key (Kevin, 15 Sep 2026).
    # Two Content Engine cards on the same weekday are two matters; two cards
    # a week apart with the same subject are still one matter by the verdict.
    fri = "CONTENT (OD): Fri 11 Sep, The offer: Five signs your business runs on you"
    fri2 = "CONTENT (OD): Fri 11 Sep, Newsletter: The map: how AI agents take 90% of your daily work"
    check("two cards on one weekday key apart", k(fri) != k(fri2))
    check("a weekday or month word is never a key slot",
          not ({"fri", "sep"} & set(k(fri).split("|")[-1].split()))
          and k("Monday 7 September rent statement") == k("Friday 11 October rent statement"))
    check("a date-only name still keys by its words, not to empty",
          k("CONTENT (OD): Fri 11 Sep") != "" and k("Fri 11 Sep") != k("Mon 14 Sep"))
    v = dupe_verdict("CONTENT (OD): Fri 11 Sep, The offer: Five signs your business runs on you",
                     "CONTENT (OD): Fri 18 Sep, The offer: Five signs your business runs on you",
                     mode="group")
    check("same subject a week apart still groups on its words",
          v["match"] and "fri" not in v["why"] and "sep" not in v["why"] and "signs" in v["why"])
    check("a shared weekday and month is not a shared subject",
          not dupe_verdict("CONTENT (OD): Fri 11 Sep, Newsletter: Six steps to turn your SOP into an agent",
                           "CONTENT (OD): Fri 18 Sep, The offer: Five signs your business runs on you",
                           mode="group")["match"])
    # Back-test (the reviewer's find): with DUPE_DATE_WORDS emptied this pair
    # matched on "both about fri, sep", the date being the ONLY words shared.
    check("two short cards sharing only a weekday and month never match",
          not dupe_verdict("CONTENT (OD): Fri 11 Sep, Newsletter",
                           "CONTENT (OD): Fri 11 Sep, The offer", mode="group")["match"])

    def row(rid, name, status="Today", sender="", created="2026-08-01T00:00:00.000Z",
            team=None, ticket=False):
        fields = {F["name"]: name, F["status"]: {"name": status}, F["inboundSender"]: sender}
        if team:
            fields[F["team"]] = team
        if ticket:
            fields[F["maintenance"]] = True
        return {"id": rid, "createdTime": created, "fields": fields}

    incoming = {F["name"]: "INBOUND: Outstanding invoices",
                F["inboundSender"]: "billing@acmecollections.co.uk",
                F["status"]: "Today", F["desc"]: "Second chaser.",
                F["priority"]: "Urgent", F["due"]: "2026-08-25"}

    same = row("rec1", "INBOUND: Outstanding invoices #2", sender="legal@acmecollections.co.uk")
    other = row("rec2", "INBOUND: Outstanding invoices", sender="accounts@othercorp.com")
    closed = row("rec3", "INBOUND: Outstanding invoices", status="Completed",
                 sender="billing@acmecollections.co.uk")

    check("same private domain folds", decide(incoming, [same])["action"] == "update")
    d = decide(incoming, [other])
    check("different sender creates with a note", d["action"] == "create" and "note" in d)
    check("closed tasks never match", decide(incoming, [closed])["action"] == "create")
    check("no sender vs sender does not fold",
          decide({F["name"]: "INBOUND: Outstanding invoices"}, [same])["action"] == "create")
    check("no sender both sides folds",
          decide({F["name"]: "Weekly cost review"},
                 [row("rec4", "Weekly cost review")])["action"] == "update")
    gmail_a = {F["name"]: "INBOUND: school fees", F["inboundSender"]: "a@gmail.com"}
    gmail_b = row("rec5", "INBOUND: school fees", sender="b@gmail.com")
    check("public domain never folds on domain alone",
          decide(gmail_a, [gmail_b])["action"] == "create")
    # 28 Sep 2026: one tenant's UC47 chase folded into another's.
    check("a different named tenant at a different house never folds",
          decide({F["name"]: "Check DWP decision on Jane Smith's UC47 (55 Elmdon Place) and chase if none"},
                 [row("rec6", "Check DWP decision on John Brown's UC47 (Unit 2, 5 Dalham Place) "
                              "and chase if none")])["action"] == "create")
    linked = row("rec7", "Weekly cost review")
    linked["fields"][F["tenancies"]] = ["recB"]
    check("a different linked tenancy never folds",
          decide({F["name"]: "Weekly cost review", F["tenancies"]: ["recA"]}, [linked])["action"] == "create")
    check("the same linked tenancy folds",
          decide({F["name"]: "Weekly cost review", F["tenancies"]: ["recB"]}, [linked])["action"] == "update")
    # A HOUSE NUMBER IS NOT A REFERENCE NUMBER (14 Oct 2026). 1406, read as a
    # reference, folded a lender request into an approved pest-control card at
    # the same property. The number says WHERE, so the fold must stand on the
    # words, at the bar the word pass already sets — never a softer one, or a
    # house number would re-enable the fold finding 605 refuses.
    pest = row("recP", "COMPLIANCE: Pest control quote chase - 1406 Oldham Road",
               status="Approval")
    d = decide({F["name"]: "Mortgage lender - request interest certificate "
                           "2019-20 for 1406 Oldham Road (account 90000111)"}, [pest])
    check("a shared house number alone never folds", d["action"] == "create")
    check("an unsure gate says it created, and names the card",
          "created rather than folded" in d.get("note", "") and "recP" in d.get("note", ""))
    check("a shared number never lowers the bar (finding 605)",
          decide({F["name"]: "COMPLIANCE: Send GSC quote requests - Manchester Gas "
                             "Engineers - 1406 Oldham Road M40 1EZ"},
                 [row("recG", "COMPLIANCE: Manchester Council HMO licence fee overdue - "
                              "1406 Oldham Road M40 1EZ")])["action"] == "create")
    # The draft that fired only on an address the house reader RECOGNISED
    # failed open on every one of these spellings. This guard asks nothing
    # about addresses, so none of them can switch it off.
    check("the address spelling cannot switch the guard off",
          all(decide({F["name"]: "Mortgage lender - request interest certificate "
                                 "2019-20 for %s (account 90000111)" % addr},
                     [row("recS", "COMPLIANCE: Pest control quote chase - %s" % addr,
                          status="Approval")])["action"] == "create"
              for addr in ("1406 Oldham Road", "1406, Oldham Road, Manchester",
                           "1406 Deansgate", "1406 New Road", "1406 The Broadway",
                           "1406-1408 Oldham Road", "Flat 1406 Duckworth Court")))
    # NOT in that list: a street name of three or more words. "1406 Old Great
    # Western Road" folds, because `_place_tokens` sets aside only the street
    # type and one word either side, so `old` and `great` count as subject
    # words and the pair clears the bar on them. Measured both ways: it folds
    # with the number on `num:1406` and without it on "both about great, old",
    # so it is a limitation of the place reader, not of this guard, and
    # fixing it means changing a function the JS mirror shares.
    # A PHONE NUMBER IS ONE THREAD, IN BOTH NAMES. The exemption is the only
    # way past the bar above, so it is spent only on a number whose shape is
    # a UK phone number, and only when both names carry it.
    check("a mobile written six ways is still one thread",
          all(decide({F["name"]: "INBOUND: SMS reply from %s" % n},
                     [row("recM", "INBOUND: SMS from %s - unknown content" % n)]
                     )["action"] == "update"
              for n in ("07700 900318", "07700-900318", "07700900318",
                        "+44 (0)7700 900318", "(07700) 900318", "0044 7700 900318")))
    # A 10-digit reference beginning with 0 looks like a phone number until
    # you count the subscriber digits. (Not claimed here: two HMRC tasks that
    # share `hmrc` and `utr` fold on the WORD pass, at exactly the bar, with
    # or without the reference. That is the word lists' business, not this
    # guard's.)
    check("a leading-zero reference is not a phone number",
          decide({F["name"]: "INBOUND: Vectis Water account 0123456789 - "
                             "meter reading needed"},
                 [row("recR", "COMPLIANCE: Pest control quote chase - 1406 Oldham "
                              "Road, acct 0123456789", status="Approval")]
                 )["action"] == "create")
    check("a reference matching a run inside someone's mobile is not that thread",
          decide({F["name"]: "COMPLIANCE: Vermguard invoice 900318 overdue"},
                 [row("recN", "INBOUND: SMS reply from 07700 900318")])["action"] == "create")
    check("two different mobiles sharing a digit group are two threads",
          decide({F["name"]: "INBOUND: SMS reply from 07700 900318"},
                 [row("recQ", "INBOUND: SMS from 07700 900412 - unknown content")]
                 )["action"] == "create"
          and decide({F["name"]: "INBOUND: SMS reply from 07700 900318"},
                     [row("recQ", "INBOUND: SMS from 07701 900318 - unknown content")]
                     )["action"] == "create")
    # THE EXEMPTION IS FOR A MESSAGE THREAD, so the test is on the matter.
    # "account 01406 536055" is digit-for-digit a valid UK landline; what
    # separates it from a phone number is that neither task is about a call.
    # Spelt three ways, because a list of reference labels was both too broad
    # and too narrow at once (review, round 5).
    check("a reference in a task about nothing phoney is never a phone number",
          all(decide({F["name"]: "INBOUND: Vectis Water %s 01406 536055 - meter reading" % lbl},
                     [row("recV", "COMPLIANCE: Pest control quote chase - %s 01406 536055" % lbl,
                          status="Approval")])["action"] == "create"
              for lbl in ("account", "a/c", "customer")))
    # A message thread keeps its fold however the number is written, as long
    # as both names say they are about a message. A task that quotes a mobile
    # without saying so ("tenant reports boiler leak - mobile no 07700
    # 900318") now loses the exemption and makes a second card: the cheap
    # direction, and the price of not letting `missed`, `ring`, `mobile` or
    # `call` speak for a message (review, round 6).
    check("a message thread keeps its fold even when the number is labelled",
          decide({F["name"]: "INBOUND: SMS from tenant - mobile no 07700 900318"},
                 [row("recB", "INBOUND: text from mobile no 07700 900318 - boiler leak")]
                 )["action"] == "update")
    check("a word that only sometimes means a message never speaks for one",
          all(decide({F["name"]: "INBOUND: Vectis Water a/c 01406 536055 - %s" % na},
                     [row("recMi", "COMPLIANCE: Pest control quote chase - %s - "
                                   "a/c 01406 536055" % nb, status="Approval")]
                      )["action"] == "create"
              for na, nb in (("missed meter reading", "missed appointment"),
                             ("missed instalment", "missed inspection"),
                             ("ring main circuit", "call-out charge disputed"))))
    check("a reference prefix is part of the reference, not the subject",
          decide({F["name"]: "INBOUND: HMRC CFS-0000000 - provide bank statements by 16 Oct"},
                 [row("recC", "COMPLIANCE: HMRC CFS-0000000 response - rental income "
                              "schedule", status="Approval")])["action"] == "create")
    check("a mobile and a landline agreeing on nine digits are two numbers",
          decide({F["name"]: "INBOUND: SMS reply from 07700 900318"},
                 [row("recL", "INBOUND: voicemail from 01700 900318 - unknown content")]
                 )["action"] == "create")
    # A reference LABEL rides on every task of its kind, so it is not a
    # subject word: an HMRC filing folded into the APPROVED compliance-check
    # response on `hmrc` + `utr`, at exactly the bar.
    check("a reference label is not a subject word",
          decide({F["name"]: "INBOUND: HMRC self assessment filing due - UTR 0123456789"},
                 [row("recH", "COMPLIANCE: HMRC check CFS-0000000 response - UTR 0123456789",
                      status="Approval")])["action"] == "create")
    check("a separator the text uses instead of a space keeps one thread",
          all(decide({F["name"]: "INBOUND: SMS reply from 07700%s900318" % sep},
                     [row("recW", "INBOUND: SMS from 07700%s900318 - unknown" % sep)]
                     )["action"] == "update"
              for sep in (" ", "\u00a0", "\u2013", "\u2009", ".", "-")))
    check("a shared reference still folds when the words agree",
          decide({F["name"]: "INBOUND: chase Vectis Water on account 44556677"},
                 [row("recI", "INBOUND: Vectis Water account 44556677 - final demand")]
                 )["action"] == "update")
    check("a phone number is one thread and still folds",
          decide({F["name"]: "INBOUND: SMS reply from +447700900747 - 1406 Oldham Road"},
                 [row("recT", "INBOUND: SMS from 447700900747 - 1406 Oldham Road")]
                 )["action"] == "update")
    # `dupe_signals` calls any 9-to-12 digit run a phone number and compares
    # the last NINE digits, so two DIFFERENT 10-digit account numbers read as
    # one thread. The exemption is spent only on a number written as a phone.
    check("two different account numbers are not one thread",
          decide({F["name"]: "INBOUND: Vectis Water account 1234567890 - arrears"},
                 [row("recU", "INBOUND: Marlstone Credit account 9234567890 - statement",
                      status="Approval")])["action"] == "create")
    check("the same matter at the same house still folds when the words agree",
          decide({F["name"]: "INBOUND: Manchester Council HMO licence fee unpaid - "
                             "1406 Oldham Road"},
                 [row("recH", "COMPLIANCE: Manchester Council HMO licence fee overdue - "
                              "1406 Oldham Road")])["action"] == "update")
    oldest = [row("recB", "Chase Acme invoice #9", sender="x@acme.com",
                  created="2026-08-20T00:00:00.000Z"),
              row("recA", "Chase Acme invoice #8", sender="x@acme.com",
                  created="2026-08-10T00:00:00.000Z")]
    check("oldest open task is the canonical fold target",
          decide({F["name"]: "Chase Acme invoice #10",
                  F["inboundSender"]: "y@acme.com"}, oldest)["taskId"] == "recA")

    existing = {F["desc"]: "Original ask.", F["status"]: {"name": "This Week"},
                F["due"]: "2026-08-28", F["priority"]: {"name": "High"}}
    p = build_update(existing, incoming, "2026-08-25")
    check("description appends, keeps original",
          p[F["desc"]].startswith("Original ask.") and "Second chaser." in p[F["desc"]])
    check("status refreshes to Today", p[F["status"]] == "Today")
    check("earliest due wins", p[F["due"]] == "2026-08-25")
    check("priority only moves up", p[F["priority"]] == "Urgent")
    approval = {F["desc"]: "With Kevin.", F["status"]: {"name": "Approval"},
                F["due"]: "2026-08-28", F["priority"]: {"name": "Urgent"}}
    p2 = build_update(approval, incoming, "2026-08-25")
    check("a task at Approval keeps its status and soft due",
          F["status"] not in p2 and F["due"] not in p2)
    check("priority never downgrades", F["priority"] not in p2)

    # The fold lane means reply-vs-maintenance only (Kevin, 15 Sep 2026).
    # The two live shapes that refused to fold on their raw prefixes:
    # rec2nZRQ1Y4ZXj9mA (COMPLIANCE) against keeper recODSge5r6SZ3IqQ
    # (CORRESPONDENCE), and the "INBOUND (follow-up):" / "INBOUND:" pairs.
    fold = lambda a, b: dupe_verdict(a, b, mode="fold")["match"]
    check("COMPLIANCE vs CORRESPONDENCE is one lane and folds",
          fold("COMPLIANCE: EICR quote follow-up - AC1 Electrical Services - 6 Chedburgh Place",
               "CORRESPONDENCE: Reply to AC1 Electrical - EICR bedroom count - 6 Chedburgh Place"))
    check("INBOUND (follow-up) vs INBOUND is one lane and folds",
          fold("INBOUND: 1406 Oldham Road electrical safety cert outstanding - Hester Ray chasing",
               "INBOUND (follow-up): 1406 Oldham Road EICR cert - send to Manchester Council"))
    check("a repair ticket never folds into a reply task (28 Aug lesson stands)",
          not fold("INBOUND: SMS reply from +447700900747", "REPAIR: SMS from 447700900747 - leaking tap")
          and not fold("INBOUND: SMS reply from +447700900747",
                       "MAINTENANCE: SMS from 447700900747 - maintenance reply"))
    check("two repair tickets are one lane (control for the lane test)",
          fold("REPAIR: SMS from 447700900747 - leaking tap", "MAINTENANCE: SMS reply from +447700900747"))
    check("grouping still crosses the repair lane",
          dupe_verdict("INBOUND: SMS reply from +447700900747",
                       "REPAIR: SMS from 447700900747 - leaking tap", mode="group")["match"])
    check("the fold lane is never the raw prefix",
          dupe_signals("COMPLIANCE: x")[0] == "reply" and dupe_signals("no prefix")[0] == "reply"
          and dupe_signals("REPAIR: x")[0] == "maintenance")
    # The RECORD says repair when the name does not: on the live board every
    # ticked Maintenance Ticket is unprefixed or "INBOUND:". Found by the
    # reviewer of the 15 Sep 2026 change, live shape recrKDP4gTq7OpCtt.
    roy_job = row("recRoy", "Provision of a valid EICR", team=[ROY_TEAM_MEMBER])
    ticked = row("recTick", "INBOUND: Inspection Report - 25 Abercorn Court", ticket=True)
    plain = row("recPlain", "Provision of a valid EICR")
    agent_task = {F["name"]: "COMPLIANCE: Provision of a valid EICR - 18 Siddows Avenue Clitheroe"}
    check("fold_lane reads the tick and Roy ahead of the name",
          fold_lane("Clear and tidy garden", [ROY_TEAM_MEMBER]) == "maintenance"
          and fold_lane("INBOUND: x", None, True) == "maintenance"
          and fold_lane("Clear and tidy garden") == "reply")
    check("an agent task never folds into Roy's unprefixed job",
          decide(agent_task, [roy_job])["action"] == "create")
    check("a reply task never folds into a ticked INBOUND ticket, even on the exact key",
          decide({F["name"]: "INBOUND: Inspection Report - 25 Abercorn Court"}, [ticked])["action"] == "create")
    check("a ticked incoming never folds into a reply task",
          decide({F["name"]: "Provision of a valid EICR", F["maintenance"]: True}, [plain])["action"] == "create")
    check("two repair records fold (control: the lane read is not a blanket refusal)",
          decide({F["name"]: "Provision of a valid EICR", F["maintenance"]: True},
                 [roy_job])["action"] == "update")
    check("the same words with no tick and no Roy still fold (control)",
          decide(agent_task, [plain])["action"] == "update")

    check("bracketed sender folds with its bare form",
          senders_agree("Alice Smith <billing@acme.com>", "billing@acme.com"))
    check("two different public-mailbox users never fold, bracketed or not",
          not senders_agree("Alice <alice@gmail.com>", "Bob <bob@gmail.com>"))

    inc_url = dict(incoming)
    inc_url[F["inboundUrl"]] = "https://mail.google.com/mail/u/0/#all/THREAD2"
    ex_url = {F["desc"]: "x", F["status"]: {"name": "Today"},
              F["inboundUrl"]: "https://mail.google.com/mail/u/0/#all/THREAD1"}
    pu = build_update(ex_url, inc_url, "2026-08-25")
    check("fold trace: new thread URL appended to the dedupe field",
          pu[F["inboundUrl"]].endswith("#all/THREAD2") and "#all/THREAD1" in pu[F["inboundUrl"]])
    ex_same = dict(ex_url)
    ex_same[F["inboundUrl"]] = inc_url[F["inboundUrl"]]
    check("fold trace: an already-recorded URL is not appended twice",
          F["inboundUrl"] not in build_update(ex_same, inc_url, "2026-08-25"))

    hard_ex = {F["desc"]: "court", F["status"]: {"name": "Today"},
               F["due"]: "2026-09-10", F["hardDeadline"]: True}
    soft_in = {F["name"]: "chaser", F["desc"]: "chase", F["status"]: "Today",
               F["due"]: "2026-08-25"}
    check("a soft chaser never drags a hard deadline's date",
          F["due"] not in build_update(hard_ex, soft_in, "2026-08-25"))
    hard_in = dict(soft_in)
    hard_in[F["hardDeadline"]] = True
    hard_in[F["due"]] = "2026-09-01"
    soft_ex = {F["desc"]: "x", F["status"]: {"name": "Today"}, F["due"]: "2026-09-15"}
    ph = build_update(soft_ex, hard_in, "2026-08-25")
    check("a hard incoming date beats a soft due and carries the flag",
          ph[F["due"]] == "2026-09-01" and ph[F["hardDeadline"]] is True)
    both = build_update(hard_ex, hard_in, "2026-08-25")
    check("two hard dates keep the earlier", both[F["due"]] == "2026-09-01")

    # THE LETTER'S OWN DATE BEATS A JUDGED ONE (28 Oct 2026, finding
    # 20261024-phase-3-1067). Four live tasks on 23 Oct 2026 held Hard
    # Deadline and the creation day; the folded letter stated 27 Oct and
    # 4 Nov, and min() kept the creation day on every one.
    judged_ex = {F["desc"]: "no marker here", F["status"]: {"name": "Today"},
                 F["due"]: "2026-10-23", F["hardDeadline"]: True}
    stamped_in = {F["name"]: "INBOUND: Simarc ground rent",
                  F["desc"]: "Deadline: 2026-10-27\n\n" + DEADLINE_MARKER + "2026-10-27",
                  F["status"]: "Today", F["due"]: "2026-10-27",
                  F["hardDeadline"]: True}
    pl = build_update(judged_ex, stamped_in, "2026-10-23")
    check("a stamped letter date beats a judged hard date, even when later",
          pl[F["due"]] == "2026-10-27")
    # CONTROL for the same rule: between two STAMPED dates the earlier still
    # wins, so this is not a blanket "the newest date wins".
    stamped_ex = dict(judged_ex)
    stamped_ex[F["desc"]] = DEADLINE_MARKER + "2026-10-23"
    pb = build_update(stamped_ex, stamped_in, "2026-10-23")
    check("control: two stamped dates still keep the earlier",
          F["due"] not in pb)
    # CONTROL for the soft side: an unstamped later date is still refused.
    judged_in = dict(stamped_in)
    judged_in[F["desc"]] = "no marker"
    pc = build_update(judged_ex, judged_in, "2026-10-23")
    check("control: an unstamped later hard date is still refused",
          F["due"] not in pc)
    apv_hard = {F["desc"]: "x", F["status"]: {"name": "Approval"}, F["due"]: "2026-09-15"}
    pa = build_update(apv_hard, hard_in, "2026-08-25")
    check("a hard deadline updates due even at Approval, without moving status",
          pa[F["due"]] == "2026-09-01" and F["status"] not in pa)

    # ── auto-replies never become tasks (2 Sep 2026) ──
    sig = auto_reply_signal
    check("RFC 3834 header wins", sig({"Auto-Submitted": "auto-replied"}, "Re: hi", "") and
          sig({"Auto-Submitted": "auto-replied"}, "Re: hi", "").startswith("header"))
    check("Auto-Submitted: no is not a signal", sig({"auto-submitted": "no"}, "Re: hi", "") is None)
    check("Exchange suppress header on a subject-family reply still flags by subject",
          str(sig({"X-Auto-Response-Suppress": "All"}, "Automatic reply: x", "")).startswith("subject"))
    check("Automatic reply subject (Burnley shape)",
          sig({}, "Automatic reply: Liability Order — 22 Newton Street", "") is not None)
    check("bracketed tag before the prefix",
          sig({}, "[EXTERNAL] Automatic reply: Account IST", "") is not None)
    check("out of office subject", sig({}, "Out of Office", "") is not None)
    check("a human reply inside the auto-reply thread is NOT one",
          sig({}, "RE: Automatic reply: Liability Order", "Hi Kevin, can you resend?") is None)
    fylde = ("Thank you for contacting Fylde Borough Council.\n\nYour request has been "
             "logged with reference CSV-2026-1000. Please quote this reference in any "
             "future correspondence.\n\nYou will receive an initial response within two "
             "working days.")
    check("Fylde receipt body flags", sig({}, "RE: Council Tax Account 20000360", fylde) is not None)
    check("forwarded-to-department body flags",
          sig({}, "RE: Follow-up", "Good Morning,\n\nThank you for your email.\n\nWe have "
              "forwarded your email to our Revenues department for their attention.") is not None)
    check("an acknowledgement with a question is a human",
          sig({}, "RE: x", "Thank you for contacting us. Could you send the order copy?") is None)
    check("an acknowledgement with an instruction is a human",
          sig({}, "RE: x", "Thank you for contacting us. Please provide proof of ID.") is None)
    check("receipt phrase only inside the quoted original does not count",
          sig({}, "RE: x", "We reviewed this and disagree.\n\nFrom: Council\nThank you for "
              "contacting us. Your request has been logged with reference 1.") is None)
    check("plain human mail is not flagged", sig({}, "Rent query", "Hi, the boiler is broken.") is None)
    check("auto-replied header is definitive even with an ask in the body",
          str(sig({"Auto-Submitted": "auto-replied"}, "Re: x", "Please pay £100 by Friday")).startswith("header"))
    check("auto-generated header does NOT override an ask (Stripe/Adobe shape)",
          sig({"auto-submitted": "auto-generated"}, "Action required", "Please complete verification by 9 Oct.") is None)
    check("Exchange suppress header alone is NOT a signal (flagged phishing on the live corpus)",
          sig({"X-Auto-Response-Suppress": "OOF, AutoReply", "list-unsubscribe": "<x>"}, "Visit on August 31",
              "<table><tr><td>Home</td></tr></table>") is None)
    check("a bounce is a task, never a receipt, even with auto-replied set",
          sig({"auto-submitted": "auto-replied", "from": "Mail Delivery Subsystem <mailer-daemon@googlemail.com>"},
              "Delivery Status Notification (Failure)", "Final-Recipient: rfc822; x@y.com\nAction: failed") is None)
    check("an 'Undeliverable' subject is a bounce whoever sent it",
          sig({"auto-submitted": "auto-replied"}, "Undeliverable: Liability Order", "") is None)
    check("a position taken is a human (notice to quit)",
          sig({}, "RE: notice", "We have received your notice to quit. Our client does not accept it.") is None)
    check("a person promising to respond is a human",
          sig({}, "RE: plumber", "Hi Kevin, I will respond within the week once I have spoken to the plumber.") is None)
    check("'Ooo la la' is not out of office", sig({}, "Ooo la la bathroom quote", "") is None)
    check("long external-sender tag before the prefix",
          sig({}, "[EXTERNAL SENDER WARNING] Automatic reply: x", "") is not None)
    check("stacked lane prefixes are all stripped",
          auto_reply_refusal({F["name"]: "INBOUND (follow-up): INBOUND: Automatic reply: x"}, {}) is not None)
    check("gate refuses an auto-reply task name",
          auto_reply_refusal({F["name"]: "INBOUND: Automatic reply: Liability Order"}, {})
          .startswith("task name"))
    check("gate refuses a follow-up-prefixed auto-reply name",
          auto_reply_refusal({F["name"]: "INBOUND (follow-up): Out of office: Jo Bloggs"}, {}))
    cache = {"m1": {"threadId": "1a047d45bad0d05a", "auto_reply": "subject: Automatic reply"},
             "m2": {"threadId": "1a0496b9df667238", "auto_reply": "body: has been logged with reference"},
             "m3": {"threadId": "1a0496b9df667238", "auto_reply": None}}
    fylde_task = {F["name"]: "INBOUND: RE: Council Tax Account 20000360",
                  F["inboundUrl"]: "https://mail.google.com/mail/u/0/#all/1a047d45bad0d05a"}
    check("gate refuses a task whose thread is all auto-replies",
          auto_reply_refusal(fylde_task, cache) and "thread 1a047d45bad0d05a" in
          auto_reply_refusal(fylde_task, cache))
    mixed = dict(fylde_task, **{F["inboundUrl"]: "https://mail.google.com/mail/u/0/#all/1a0496b9df667238"})
    check("a thread with one human message still creates", auto_reply_refusal(mixed, cache) is None)
    unknown = dict(fylde_task, **{F["inboundUrl"]: "https://mail.google.com/mail/u/0/#inbox/deadbeef00"})
    check("an unscanned thread is not assumed to be an auto-reply", auto_reply_refusal(unknown, cache) is None)
    check("a normal task name passes", auto_reply_refusal({F["name"]: "INBOUND: reply to Swinton"}, cache) is None)
    diary = dict(fylde_task, **{F["name"]: "CALENDAR: Dentist, Example Dental - Tue 5 Jan"})
    check("a diary task on a machine-sent thread still creates", auto_reply_refusal(diary, cache) is None)
    check("a diary task named for an auto-reply is still refused",
          auto_reply_refusal({F["name"]: "CALENDAR: Out of office: Jo Bloggs"}, {}) is not None)
    # Never a card (Kevin, 17 Sep 2026): real task names off the rejection log.
    nac = lambda name, desc="": never_a_card_refusal({F["name"]: name, F["desc"]: desc})
    check("a Stripe notice for liquidated Two Chefs is refused",
          nac("INBOUND: Stripe action required - verify Two Chefs Cambridge business") is not None)
    check("a Revolut notice for Social Housing Holdings is refused",
          nac("INBOUND: Revolut failed transfer 13764.44 - Social Housing Holdings (liquidation)") is not None)
    check("the Official Receiver writing about Social Housing Holdings is created",
          nac("INBOUND: POST: Official Receiver - Social Housing Holdings Ltd") is None)
    check("a court claim naming the cafe is created",
          nac("Cafe @ Highgate - HM Courts and Tribunals Service Civil Claims") is None)
    check("a GBP 1.42 payout failure is refused",
          nac("INBOUND: GoCardless payout of 1.42 failed, resend or investigate") is not None)
    check("a failed rent collection is created whatever the amount",
          nac("INBOUND: GoCardless Lex Dorey payment failed rent arrears", "Amount 1.42") is None)
    check("a GBP 250 payment failure is created",
          nac("INBOUND: Barclaycard payment of £250.00 failed") is None)
    check("a failure with no amount is created",
          nac("INBOUND: NatWest payment failed - check account") is None)
    check("an ordinary task passes", nac("INBOUND: Sefton Council licence fee £150") is None)
    # ── the gate's own explanation must not defeat it (finding …-622) ────
    # The two descriptions verbatim off recA7bNh8Bid06MjC and recm06Zfp44UK8Bdr,
    # created by the 25 Sep 17:00 run and cancelled by hand the same run.
    check("25 Sep back-test: 'No legal wording' no longer buys a card (Stripe)",
          nac("INBOUND: Stripe - Two Chefs Cambridge Limited business info verification",
              "Stripe action-required notice for Two Chefs Cambridge Limited "
              "(dissolved/non-trading) asking to verify business owners/directors. "
              "No legal wording.") is not None)
    check("25 Sep back-test: 'No legal wording' no longer buys a card (Cloudflare)",
          nac("INBOUND: Cloudflare - restore nameservers for cafehighgate.co.uk",
              "Cloudflare notice that cafehighgate.co.uk (Cafe @ Highgate, "
              "dissolved/non-trading) has moved off its assigned nameservers and will "
              "be deleted after 7 days unless restored. No legal wording.") is not None)
    check("a legal word the agent found in the DESCRIPTION still creates",
          nac("INBOUND: Two Chefs Cambridge Limited - letter",
              "A claim form has been issued against the company.") is None)
    check("direction matters: a legal thing that has NOT happened yet still creates",
          nac("INBOUND: Two Chefs Cambridge Limited - update",
              "The liquidator has not yet responded to our email.") is None)
    # ── a tax enquiry is a legal matter (finding …-1098) ─────────────────
    # The 27 Oct 2026 create, verbatim in shape: the HMRC officer on compliance
    # check CFS-0000000 asks seventeen further questions, one of them about
    # Social Housing Holdings, with a 27 Nov reply date.
    check("27 Oct back-test: an HMRC compliance check naming a dissolved company creates",
          nac("INBOUND: HMRC compliance check CFS-0000000 - 17 further questions",
              "The HMRC officer has sent seventeen further questions with a reply date of "
              "27 November 2026. One question asks about Social Housing Holdings.") is None)
    check("an HMRC enquiry with no dissolved company still creates",
          nac("INBOUND: HMRC enquiry - information notice", "Reply by 27 November 2026.") is None)
    check("a penalty notice naming a dissolved company creates",
          nac("INBOUND: Two Chefs - late filing penalty notice",
              "A penalty has been charged for the late return.") is None)
    check("'no HMRC enquiry in it' does not buy a card",
          nac("INBOUND: Two Chefs Cambridge Limited - receipt",
              "A receipt only. No HMRC enquiry in it.") is not None)
    check("'nothing legal in it' does not count either",
          nac("INBOUND: Two Chefs Cambridge Limited - receipt",
              "Nothing legal in it, just a receipt.") is not None)

    # ── Hard deadline vs receipt date (finding …-447) ───────────────────
    # The two live tasks that exposed it, verbatim off the board on 4 Sep 2026.
    T = date(2026, 9, 4)

    def corr(name, due, hard=True, desc=""):
        f = {F["name"]: name, F["due"]: due, F["desc"]: desc}
        if hard:
            f[F["hardDeadline"]] = True
        got = hard_deadline_correction(f, T)
        return got[0] if got else None

    check("Simarc: the stated 29 Sep beats the receipt date",
          corr("INBOUND: Simarc - pay ground rent GBP 6 by 29 Sep, 23 Viola Street Bootle",
               "2026-09-01") == "2026-09-29")
    check("HMRC: 'respond by Sep 17' is read month-first too",
          corr("INBOUND: HMRC formal compliance check Self Assessment - respond by Sep 17",
               "2026-09-01") == "2026-09-17")
    check("a UK-order slash date is read day-first",
          corr("INBOUND: pay by 29/09/2026", "2026-09-01") == "2026-09-29")
    check("an ISO date in the body is read",
          corr("INBOUND: hearing", "2026-09-01", desc="attend by 2026-10-02") == "2026-10-02")
    check("TWO stated dates are ambiguous, so nothing is touched",
          corr("INBOUND: by 5 Sep and by 29 Sep", "2026-09-01") is None)
    check("no stated date changes nothing",
          corr("INBOUND: tenant rang about the boiler", "2026-09-01") is None)
    check("a SOFT due date is never rewritten",
          corr("INBOUND: pay by 29 Sep", "2026-09-01", hard=False) is None)
    # The three ways a timid correction turns into a wild one.
    check("a stated date EARLIER than the due date is left alone",
          corr("INBOUND: pay by 1 Sep", "2026-09-20") is None)
    check("a just-passed date resolves to THIS year, not the next",
          stated_deadlines("pay by 1 Sep", T) == [date(2026, 9, 1)])
    check("a task created before it still gets the correction",
          corr("INBOUND: pay by 1 Sep", "2026-08-25") == "2026-09-01")
    check("a deadline beyond the horizon is a misparse, not a deadline",
          corr("INBOUND: renewal by 29 Sep 2027", "2026-09-01") is None)
    check("a genuine year rollover still resolves",
          corr("INBOUND: court by 3 Jan", "2026-12-20") == "2027-01-03")
    check("no due date means nothing to correct",
          corr("INBOUND: pay by 29 Sep", "") is None)

    # ── The letter's stated `Deadline:` line (finding …-450) ────────────
    # The exact shape the post-manager emails, and the exact shape it arrives
    # in once Gmail has quoted it.
    POST_MAIL = ("This document was scanned from physical post on 16 August 2026.\n\n"
                 "Sender: Companies House\n"
                 "Summary: ACTION TO STRIKE OFF SOCIAL HOUSING ESTATES LIMITED\n"
                 "Recommended action: file the outstanding accounts\n"
                 "Urgency: high\n"
                 "Deadline: 2026-09-29\n\n"
                 "The PDF is attached.")
    check("a real date is read off the Deadline line",
          parse_deadline_line(POST_MAIL) == "2026-09-29")
    check("the line survives Gmail quoting and HTML escaping",
          parse_deadline_line("&gt; Urgency: high\n&gt; Deadline: 2026-09-29\n") == "2026-09-29")
    check("'Deadline: none' is not a date",
          parse_deadline_line(POST_MAIL.replace("2026-09-29", "none")) is None)
    check("no Deadline line at all reads as no date",
          parse_deadline_line("Sender: Fylde Council\nUrgency: low\n") is None)
    check("a malformed date is refused rather than guessed",
          parse_deadline_line("Deadline: 2026-13-45\n") is None and
          parse_deadline_line("Deadline: 29 Sept\n") is None)
    check("half a date range is never read as the deadline",
          parse_deadline_line("Deadline: 2026-09-29/2026-10-02\n") is None)
    check("a missing zero is still an unambiguous date",
          parse_deadline_line("Deadline: 2026-9-5\n") == "2026-09-05")
    check("a date already passed is still returned — a closed window is the alarm",
          parse_deadline_line("Deadline: 2026-08-01\n") == "2026-08-01")
    check("two lines stating DIFFERENT dates are ambiguous, so neither is used",
          parse_deadline_line("Deadline: 2026-09-29\nDeadline: 2026-10-02\n") is None)
    check("the same date stated twice is not ambiguous",
          parse_deadline_line("Deadline: 2026-09-29\n"
                              "DEADLINE FROM THE LETTER: 2026-09-29") == "2026-09-29")

    # The stamp itself: Due Date and Hard Deadline move together, or the
    # guards downstream have nothing to read.
    post_fields = {F["name"]: "INBOUND: POST: Companies House - ActionToStrikeOff",
                   F["desc"]: "Review and action inbound email.",
                   F["due"]: "2026-09-05",
                   F["inboundUrl"]: "https://mail.google.com/mail/u/0/#all/1a01446d57c3f497"}
    scan = {"m1": {"threadId": "1a01446d57c3f497", "deadline": "2026-09-29"}}
    f = dict(post_fields)
    why = apply_letter_deadline(f, scan)
    check("the scanned body's deadline becomes Due Date AND Hard Deadline",
          why and f[F["due"]] == "2026-09-29" and f[F["hardDeadline"]] is True)
    check("the date is written onto the task where a human can see it",
          DEADLINE_MARKER + "2026-09-29" in f[F["desc"]])
    check("stamping twice does not duplicate the marker",
          apply_letter_deadline(f, scan) and f[F["desc"]].count(DEADLINE_MARKER) == 1)
    f2 = dict(post_fields, **{F["desc"]: "body says\nDeadline: 2026-10-02"})
    apply_letter_deadline(f2, scan)
    check("the task's own text outranks the cache",
          f2[F["due"]] == "2026-10-02")
    f3 = dict(post_fields)
    check("mail with no stated deadline is left entirely alone",
          apply_letter_deadline(f3, {"m1": {"threadId": "1a01446d57c3f497",
                                            "deadline": None}}) is None and
          f3[F["due"]] == "2026-09-05" and F["hardDeadline"] not in f3)
    f4 = dict(post_fields)
    check("an unscanned thread stamps nothing",
          apply_letter_deadline(f4, {}) is None and F["hardDeadline"] not in f4)
    # The whole point: a parsed date is never a judgement call, so the
    # receipt-date correction must not get to run over it.
    f5 = dict(post_fields, **{F["name"]: "INBOUND: POST: pay by 29 Sep",
                              F["hardDeadline"]: True})
    apply_letter_deadline(f5, scan)
    check("a parsed deadline survives the correction path",
          hard_deadline_correction(f5, T) is None and f5[F["due"]] == "2026-09-29")

    # Status on create (15 Sep 2026): only a board status leaves this script.
    for passed, want in (("Open", "Today"), ("2026-09-10", "Today"), (None, "Today"),
                         ("Completed", "Today"), ("Overdue", "Today"),
                         ("Today", "Today"), ("Upcoming", "Upcoming"), ("Approval", "Today")):
        f6 = {F["name"]: "X", F["notes"]: "kept"}
        if passed is not None:
            f6[F["status"]] = passed
        line = normalise_status(f6, "15 Sep 2026")
        corrected = want == "Today" and passed != "Today"
        check(f"status {passed!r} -> {want}", f6[F["status"]] == want)
        check(f"status {passed!r} note line only when corrected",
              (line is not None) == corrected and
              (STATUS_FIX_MARK in f6[F["notes"]]) == corrected and
              f6[F["notes"]].startswith("kept"))
    f8 = {F["name"]: "X", F["status"]: "Approval", F["sentForApprovalBy"]: ["recAgent"]}
    check("Approval WITH a sender is a real card and stays",
          normalise_status(f8, "15 Sep 2026") is None and f8[F["status"]] == "Approval")
    f7 = {F["name"]: "X", F["status"]: {"name": "Open"}}
    check("a select object is read like a name",
          normalise_status(f7, "15 Sep 2026") and f7[F["status"]] == "Today"
          and "'Open'" in f7[F["notes"]])
    # The fold path validates the same way (it PATCHes with typecast on).
    patch = build_update({F["desc"]: "a", F["status"]: {"name": "Today"}},
                         {F["desc"]: "b", F["status"]: "Open"}, "2026-09-15")
    check("fold path never writes a non-board status", patch[F["status"]] == "Today")
    patch = build_update({F["desc"]: "a", F["status"]: {"name": "Today"}},
                         {F["desc"]: "b", F["status"]: "Approval"}, "2026-09-15")
    check("fold path never writes a sender-less Approval", patch[F["status"]] == "Today")
    # finding 20261104-agent-dispatch-1189: a fold that makes the row a card
    # carries the sender in the same write, or the gate hides it.
    patch = build_update({F["desc"]: "a", F["status"]: {"name": "Upcoming"}},
                         {F["desc"]: "b", F["status"]: "Approval",
                          F["sentForApprovalBy"]: ["recAgent"]}, "2026-11-05")
    check("a fold to Approval carries Sent For Approval By",
          patch[F["status"]] == "Approval"
          and patch.get(F["sentForApprovalBy"]) == ["recAgent"])
    patch = build_update({F["desc"]: "a", F["status"]: {"name": "Upcoming"},
                          F["sentForApprovalBy"]: ["recAgent"]},
                         {F["desc"]: "b", F["status"]: "Approval",
                          F["sentForApprovalBy"]: ["recAgent"]}, "2026-11-05")
    check("an unchanged sender is not rewritten",
          patch[F["status"]] == "Approval" and F["sentForApprovalBy"] not in patch)
    patch = build_update({F["desc"]: "a", F["status"]: {"name": "Approval"},
                          F["sentForApprovalBy"]: ["recOther"]},
                         {F["desc"]: "b", F["status"]: "Approval",
                          F["sentForApprovalBy"]: ["recAgent"]}, "2026-11-05")
    check("a task already at Approval keeps its own sender and status",
          F["status"] not in patch and F["sentForApprovalBy"] not in patch)
    # And the create itself goes out with typecast OFF, carrying the corrected
    # status: the whole point, so it is asserted on the request that leaves.
    sent = []
    g = globals()
    saved = (g["_request"], g["load_scan_cache"], g["write_track_record"])
    import io, contextlib

    def run_create(drop=(), heal=True, fields=None):
        """cmd_create against a stubbed Airtable that can DROP fields on create
        (what 25 Sep 2026 did) and optionally accept the repair PATCH."""
        sent.clear()
        stored = {}

        def req(m, p, body=None):
            sent.append((m, p, body))
            if m == "POST":
                stored.update({k: v for k, v in body["fields"].items()
                               if k not in drop})
                return {"id": "recNEW"}
            if m == "PATCH" and heal:
                stored.update(body["fields"])
            return {"id": "recNEW", "fields": dict(stored)}

        g["_request"] = req
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
            rc = cmd_create(fields or {F["name"]: "INBOUND: selftest",
                                       F["status"]: "Open", F["due"]: "2026-09-20"},
                            force=True)
        return rc, buf.getvalue(), [b for m, p, b in sent if m == "POST"], \
            [b for m, p, b in sent if m == "PATCH"]

    try:
        g["load_scan_cache"] = lambda: {}
        g["write_track_record"] = lambda tid, fields: None
        rc, text, posted, patched = run_create()
        check("create POSTs once with typecast off",
              rc == 0 and len(posted) == 1 and posted[0]["typecast"] is False)
        check("create POSTs the corrected status, never the passed one",
              posted and posted[0]["fields"][F["status"]] == "Today"
              and STATUS_FIX_MARK in posted[0]["fields"][F["notes"]])
        check("the caller is told the status was corrected",
              json.loads(text.strip().splitlines()[-1]).get("statusCorrected"))
        check("a create whose fields all stuck patches nothing", not patched)

        # ── a dropped field is repaired, and said so (finding …-613) ──────
        owner = {F["name"]: "INBOUND: selftest owner", F["status"]: "Today",
                 F["team"]: ["recHEt2VPYothaqTd"]}
        check("unwritten_fields names only what was asked for and is absent",
              unwritten_fields({"a": ["rec1"], "b": "x", "c": "", "d": False},
                               {"b": "x"}) == ["a"])
        rc, text, posted, patched = run_create(drop=(F["team"],), fields=dict(owner))
        out = json.loads(text.strip().splitlines()[-1])
        check("25 Sep back-test: a dropped Team Member is caught and re-PATCHed",
              rc == 0 and len(patched) == 1
              and patched[0]["fields"][F["team"]] == ["recHEt2VPYothaqTd"]
              and out.get("fieldsRepaired") == ["team"])
        rc, text, posted, patched = run_create(drop=(F["team"],), heal=False,
                                               fields=dict(owner))
        out = json.loads(text.strip().splitlines()[-1])
        check("a field that will not stick at all exits 4, never a clean create",
              rc == 4 and out.get("fieldsNotWritten") == ["team"]
              and out.get("taskId") == "recNEW")
    finally:
        g["_request"], g["load_scan_cache"], g["write_track_record"] = saved

    failed = [label for label, ok in checks if not ok]
    print(json.dumps({"checks": len(checks), "failed": failed}))
    return 1 if failed else 0


def main(argv):
    if not argv:
        print(__doc__)
        return 1
    cmd = argv[0]
    if cmd == "selftest":
        return selftest()
    if cmd == "check":
        if len(argv) < 3 or argv[1] != "--name":
            print("usage: check --name '<task name>'", file=sys.stderr)
            return 1
        return cmd_check(argv[2])
    if cmd == "create":
        fields, force, dry, parent, owner = None, False, False, None, None
        i = 1
        while i < len(argv):
            if argv[i] == "--fields-json":
                fields = json.loads(argv[i + 1]); i += 2
            elif argv[i] == "--parent":
                parent = argv[i + 1]; i += 2
            elif argv[i] == "--owner":
                owner = argv[i + 1]; i += 2
            elif argv[i] == "--force":
                force = True; i += 1
            elif argv[i] == "--dry-run":
                dry = True; i += 1
            else:
                print(f"unknown flag {argv[i]}", file=sys.stderr); return 1
        if fields is None:
            print("create needs --fields-json", file=sys.stderr)
            return 1
        return cmd_create(fields, force=force, dry_run=dry, parent=parent, owner=owner)
    print(f"unknown command {cmd}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
