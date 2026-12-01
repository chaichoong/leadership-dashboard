#!/usr/bin/env python3
"""Roy's replies to his task emails, read in ONE place.

WHY (Kevin, 1 Dec 2026)
Every task handed to Roy is emailed to info@ ("Assistant: a task is yours - ...", `send-email.py
notify`, with `Ref: rec...`). Since 6 Oct 2026 Roy answers from his own Gmail, and from that day
nothing wrote his words onto the task: the one writer (roy-assistant.py task-update) needs an
info@-to-info@ request, and that door is paused. Measured 1 Dec 2026: 28 replies since 29 Oct; his
answer on the tenant referral list sat unread for four weeks while the chain reported him silent, and
a roof repair he called done on 6 and 10 Nov was chased on 11, 18 and 24 Nov.

WHAT
Two readers share this file, so they can never disagree about what a reply is:
  * roy-assistant.py replies   every task he holds, every ten minutes;
  * tenant-leads.py (roy step) the tenant chain's own tasks, before it reads them.
Each reply becomes one dated line on its task, carrying the Gmail message id, so whoever comes second
sees it is there:
    [3 Nov 2026 20:49 Roy Lavin by email, 1a1a32ce22827390] his words
Read by tenant-leads.py ROY_LINE_RE, rent_new_tenant.py _ROY_HEAD and task-manager.py
ROY_ASSISTANT_NOTE_RE (tests/roy-mail.test.js drives all three).

WHAT COUNTS AS A REPLY
From Roy's address, answering one of our emails (In-Reply-To), and quoting our own "Ref: rec..." line.
His words are what he typed, above the quoted email and his signature.
"""
import re
from datetime import datetime
from zoneinfo import ZoneInfo

LONDON = ZoneInfo("Europe/London")
WORDS_MAX = 600
REF_RE = re.compile(r"\bRef:\s*(rec[A-Za-z0-9]{14})\b")
ADDR_RE = re.compile(r"[^<>\s@,;]+@[^<>\s@,;]+\.[^<>\s@,;]+")
# Where his words end: the quoted email (Gmail wraps "On ... wrote:" over two lines) or his signature.
WORDS_END_RE = re.compile(r"^\s*(?:>|On [^\n]{5,160}(?:\n[^\n]{0,120})?wrote:|-{2,}\s*Original Message|From: "
                          r"|(?:kind|best|many|warm)\s+regards\b|regards\s*,?\s*$|Sent from my )", re.I | re.M)
# A reply that says the job is finished, and nothing else that could change it. "Job completed", "Repaired.
# Job completed", "These jobs have been completed", "Done". Never a question, a "not", a "but" or a promise.
DONE_RE = re.compile(r"^\W*(?:(?:repaired|fixed|sorted|done|completed?|finished|yes|all|ok)\W+)*"
                     r"(?:(?:the|this|that|these|those|all)\s+)?(?:(?:jobs?|tasks?|works?|repairs?)\s+)?"
                     r"(?:(?:is|are|has|have|was|were)\s+)?(?:been\s+)?(?:all\s+|now\s+)?"
                     r"(?:done|completed?|finished|repaired|fixed)\W*(?:(?:thanks|thank you|cheers)\W*)?$", re.I)


def parse(msgs, roy_email):
    """[(task id, message id, when, words)] oldest first, for the messages that are Roy's replies."""
    out = []
    for m in sorted(msgs, key=lambda x: int(x.get("internalDate") or 0)):
        h = {k.lower(): str(v or "") for k, v in (m.get("headers") or {}).items()}
        body = str(m.get("body") or "").replace("\r\n", "\n")
        ref = REF_RE.search(body)
        if (ADDR_RE.findall(h.get("from", "").lower()) != [roy_email.lower()] or not h.get("in-reply-to")
                or not ref or not m.get("id")):
            continue
        cut = WORDS_END_RE.search(body)
        # A "[" at a line start would open a new stamped line on the task, so it never starts one of his.
        words = re.sub(r"\s*\n\s*\[|^\[", " (", (body[:cut.start()] if cut else body).strip())[:WORDS_MAX]
        if words:
            when = datetime.fromtimestamp(int(m.get("internalDate") or 0) / 1000, tz=LONDON)
            out.append((ref.group(1), str(m["id"]), when, words))
    return out


def line(mid, when, words):
    """The one dated line a reply becomes on its task."""
    return f"[{when.day} {when:%b %Y %H:%M} Roy Lavin by email, {mid}] {words}"


def has_line(notes, mid):
    return f"Roy Lavin by email, {mid}]" in str(notes or "")


def says_done(words):
    """True when the whole reply says the job is finished and nothing else."""
    return bool(DONE_RE.match(re.sub(r"\s+", " ", str(words or "").replace("’", "'")).strip()))
