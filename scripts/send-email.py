#!/usr/bin/env python3
"""Send an approved email on Kevin's behalf — the gate for the Gmail worker.

WHY THIS EXISTS
`POST /send-email` on the drive-upload worker is the TRANSPORT: it sends as
kevinbrittain@gmail.com via the Gmail API (see memory reference_gmail_send_worker).
It is gated only by a bearer key, so anything holding that key can send anything
to anyone. "Only call it for approved work" is a rule written in a memory file,
and a rule in prose is not a control.

This script is the CONTROL. It is how agents send email, and it refuses to send
unless Airtable shows Kevin approved the task in an approval surface (the
dashboard queue, the Tasks drawer or Slack), sending the approved words
verbatim. There is no --force, no --yes, and no way to pass a recipient or a
body on the command line. The ONLY source of the email is the Agent Output of an
approved Correspondence task. So:

  * an agent cannot send anything Kevin has not read;
  * if Kevin edits the copy in Airtable before approving, the edited copy is
    what goes out, because the field is read at send time, not at draft time;
  * a bug or a bad prompt cannot invent a recipient.

Approving IS sending, for a Correspondence task. That is the point.

AGENT OUTPUT FORMAT (a Correspondence task must use exactly this)

    TO: someone@example.com, other@example.com
    CC: optional@example.com
    FROM: optional-sender@example.com
    SUBJECT: The subject line
    ---
    The body of the email, as many lines as needed.

FROM is optional and names which of Kevin's connected accounts sends. Kevin's
ruling, 6 Aug 2026: the default is kevinbrittain@gmail.com unless the task
says otherwise. The worker refuses a FROM that has not been connected via its
one-time /auth/gmail consent, listing which senders are available.

That default is right for a letter Kevin writes as himself and WRONG for copy
that speaks as Operations Director. Since 12 Aug 2026 `send` REFUSES an email
whose subject or body names the business while no FROM was chosen, and names
the sender to use — see business_identity_mismatch below. `preview` and
`--dry-run` report the same problem without refusing, so it is fixable at draft
time rather than at carry-out time.

Everything above the `---` is headers, everything below is the body, sent as
plain text (so £ and en dashes survive). BCC is deliberately not supported: a
hidden recipient is not something Kevin can approve by reading.

AUTH
Bearer key at ~/.config/od/gmail_send_key — the one copy, never printed and
never passed as an argument (see the CLAUDE.md rule on secrets in the process
table). Airtable PAT at ~/.config/od/airtable_pat.

A 409 from the worker means the one-time Gmail consent has not been granted:
Kevin opens https://drive-upload.kevinbrittain.workers.dev/auth/gmail once and
clicks Allow. The refresh token stores itself in the worker's KV. No terminal
step, and nothing for him to copy or paste.

IDEMPOTENCY
Every send appends to ~/knowledge-os/logs/agent-dispatch/sent-email.jsonl.
A task already in there is refused. The intent row is written BEFORE the send,
so a crash between the worker accepting the message and the result landing can
never send Intus a second copy.

TO-EACH (25 Sep 2026): a card whose headers carry `TO-EACH:` instead of `TO:` sends
the same approved words to each address as a SEPARATE email (a mail-out: one card,
thirty contacts, none sees the others). The ledger is kept per address, so a run that
stops half way resumes without a second copy to anyone. See send_each() below.

Usage:
  python3 scripts/send-email.py send TASKID [--dry-run]
  python3 scripts/send-email.py preview TASKID     # parse only, never sends
  python3 scripts/send-email.py health             # worker + consent check
  python3 scripts/send-email.py resolve-intent TASKID  # a send that died mid-way
  python3 scripts/send-email.py self-note --key K --subject S  # to Kevin only, body on STDIN
  python3 scripts/send-email.py team-question TASKID [--dry-run]  # an approved card's one question, to the head of property
"""

import importlib.util
import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

# The Correspondence format lives in ONE place, shared with agent-dispatch.py's
# submit validation. Two copies of this parser is how a tier-1 banner came to be
# prepended by one script and rejected by the other.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from adobe_audit import audit_problem  # noqa: E402
from approval_evidence import approval_evidence_problem  # noqa: E402
from agent_email_format import (  # noqa: E402
    fold_for_compare,
    TRIAL_STAMP,
    FOLLOW_UP_HEADER,
    EmailFormatError,
    parse_output as parse_email_output,
    parse_text,
    SEPARATOR_LINE_RE,
    SPEND_STEP_RE,
    TASK_TENANCIES,
    TENANCIES_TABLE,
    RENT_ARREARS_STAGE,
    rent_chase_card,
    tenancies_to_note,
    tenancy_comment,
    BUSINESS_SENDER,
    BUSINESS_BRAND_RE,
    PROPERTY_SENDER,
    PERSONAL_SENDER,
    RULE_OWN_ADDRESSES,
    ALLOWED_SENDERS,
    room_enquiry_send_problem,
    rule_send_problem,
    trial_problem,
    ATTACH_EXTENSIONS as FMT_ATTACH_EXTENSIONS,
    ATTACH_MAX_BYTES as FMT_ATTACH_MAX_BYTES,
    ATTACH_MIME as FMT_ATTACH_MIME,
    attach_root_problem,
    attach_type_problem,
    CARRY_OUT_RE,
    TIER1_LEFT_RE,
    TRACK_RECORD_LINE_RE,
    placeholder_problem,
)
import unicodedata  # noqa: E402

BASE_ID = "appnqjDpqDniH3IRl"
TASKS = "tblqB8b22hKBL4PF1"

# Mirrors AF in scripts/agent-dispatch.py. tests/constant-drift.test.js fails
# if these ever disagree with js/config.js TASK_FIELDS.
AF = {
    "name":            "fldgFjGBw6bTKJFCD",
    "status":          "fldx4qCw17UfrKpaN",
    "approvalOutcome": "fldrHBSr6qoUfaKuZ",
    "agentOutput":     "fldzswp8fx6PqpLQ5",
    "taskType":        "fldZ2moDV2041Sobc",
    # Read by `notify`: Roy has no login, so the email carries the work
    # itself rather than a link he cannot follow.
    "description":     "fldRGhBQViKZKtkQ6",
    "notes":           "fldR7apBzSp3oxFxz",
    # Read only by a rule send (17 Sep 2026): a redirect goes to this address alone.
    "inboundSender":   "fldzf4xlbrQuktx0i",
    # Read only by the room enquiry rule (1 Jan 2027): the enquiry email's own words.
    "inboundContent":  "fldiSNijdCy5GXuzL",
    # The two marks only a real approval leaves (finding 20260922-agent-dispatch-572).
    "sentForApprovalBy": "fld30Yw8SWYVp049g",
    "approvedAt":        "fldr4Mvf2RzKvhZhi",
    # Read by the trial refusal: whose card this is.
    "teamMember":        "flduCtmQGpOA4eWaj",
    # Kevin's words with a minor-edits approval (PR 1073 review, M2): read by approved_card_problem.
    "approvalFeedback":  "fldtI7SJI4gEohHD1",
}

APPROVED = ("Approved as-is", "Approved with minor edits")

# ─── SENDER IDENTITY ─────────────────────────────────────────────────
#
# Finding 20260812-ceo-huddle-094. The worker's default sender is Kevin's
# PERSONAL address (his ruling, 6 Aug 2026), which is right for a letter he
# writes as himself and wrong for anything that speaks as the business.
#
# On 12 Aug ten "Warm lane: re-engage <name>" tasks sat at Status=Approval with
# a TO and a SUBJECT and no FROM. Their copy says "You booked a call with
# Operations Director" and links to operationsdirector.co.uk. Approving one
# would have sent a business re-engagement from a gmail.com address to the
# highest-intent audience Kevin owns, and yesterday's 09:00 brief told him to
# send exactly that. Nothing in the send path noticed.
#
# So: if the words speak as the business and no FROM was chosen, refuse and name
# the sender to use. A refusal costs one line in the draft. The alternative is
# an unrecallable email to a warm prospect from the wrong identity.
# BUSINESS_SENDER and BUSINESS_BRAND_RE are IMPORTED above, not defined here.
# Until 4 Sep 2026 this file carried its own byte-identical copy of both,
# which is the drift the sender rule exists to prevent — and the test meant
# to catch it was asserting the CONTENTS of ALLOWED_SENDERS in the other
# file instead, so it never looked here. It went stale the moment a fourth
# sender was added on 3 Sep and still missed this copy.


def business_identity_mismatch(subject, body, sender):
    """Reason string when business copy would go out from the personal default.

    Empty string means there is nothing to complain about: either the copy does
    not speak as the business, or the draft already chose a sender explicitly.
    Choosing the personal address ON PURPOSE is allowed — write it as a FROM.
    """
    if sender:
        return ""
    hit = BUSINESS_BRAND_RE.search("%s\n%s" % (subject or "", body or ""))
    if not hit:
        return ""
    return (
        "the copy speaks as the business (matched %r) but no FROM was set, so "
        "this would send from the worker default kevinbrittain@gmail.com.\n"
        "         Add 'FROM: %s' to the Agent Output, or set the personal\n"
        "         address explicitly if that really is the intent."
        % (hit.group(0), BUSINESS_SENDER)
    )

STATE_DIR = os.path.expanduser("~/knowledge-os/logs/agent-dispatch")
SENT_LEDGER = os.path.join(STATE_DIR, "sent-email.jsonl")

PAT_PATH = os.path.expanduser("~/.config/od/airtable_pat")
SEND_KEY_PATH = os.path.expanduser("~/.config/od/gmail_send_key")

WORKER = "https://drive-upload.kevinbrittain.workers.dev"
SEND_URL = f"{WORKER}/send-email"
HEALTH_URL = f"{WORKER}/send-email/test"
CONSENT_URL = f"{WORKER}/auth/gmail"


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def read_secret(path, what):
    if not os.path.exists(path):
        sys.exit(f"ERROR: no {what} at {path}")
    with open(path) as fh:
        return fh.read().strip()


def api(method, url, payload=None):
    pat = read_secret(PAT_PATH, "Airtable PAT")
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", f"Bearer {pat}")
    req.add_header("Content-Type", "application/json")
    try:
        # A timeout, so a hung Airtable call can never hold the send lock for ever (review, 5 Oct 2026).
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        # Never echo the request headers here: they carry the PAT.
        sys.exit(f"ERROR: Airtable {method} {e.code}: {e.read().decode()[:400]}")


def get_task(task_id):
    # returnFieldsByFieldId is NOT optional: AF is keyed by field ID, and
    # without it Airtable returns field NAMES. Every AF lookup then reads
    # empty, the approval check sees "(empty)" and refuses for the wrong
    # reason — a refusal that looks like the gate working while it is in
    # fact blind. See the known anti-pattern in CLAUDE.md.
    return api("GET", f"https://api.airtable.com/v0/{BASE_ID}/{TASKS}/"
                      f"{task_id}?returnFieldsByFieldId=true")


def sel(v):
    return v.get("name", "") if isinstance(v, dict) else (v or "")


def worker_call(url, payload=None):
    key = read_secret(SEND_KEY_PATH, "Gmail send key")
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data,
                                 method="POST" if payload else "GET")
    req.add_header("Authorization", f"Bearer {key}")
    # Cloudflare blocks the default Python-urllib agent with error 1010 before
    # the worker ever runs, which reads as a 403 and looks exactly like a bad
    # key. Send a real User-Agent or every call fails for the wrong reason.
    req.add_header("User-Agent", "od-agent-dispatch/1.0")
    if payload is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=45) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        detail = e.read().decode()[:400]
        if e.code == 409:
            sys.exit(
                "REFUSED: the worker has no Gmail consent yet.\n"
                f"         Kevin opens {CONSENT_URL} once and clicks Allow.\n"
                "         Nothing to copy or paste; the token stores itself."
            )
        if e.code == 403:
            if "1010" in detail:
                sys.exit("ERROR: Cloudflare blocked this client (error 1010) "
                         "before the worker ran. This is NOT a key problem.")
            sys.exit(f"ERROR: the worker rejected the key in {SEND_KEY_PATH}")
        sys.exit(f"ERROR: worker {e.code}: {detail}")
    except Exception as e:  # noqa: BLE001 — surface the real reason, loudly
        sys.exit(f"ERROR: worker call failed: {type(e).__name__}: {e}")


# THE LEDGER HOLDS TWO KINDS OF EMAIL (finding 20260923-agent-dispatch-573,
# 25 Sep 2026). `notify` (the "a task is now yours" note to a colleague) and
# `send` (the approved email to the outside world) write to the same file under
# the same task id, and already_sent() matched on the id alone. So once a task
# had been handed to Roy, its real email was refused for ever as "already sent":
# the Manchester council EICR reply (recKho3l7jJKk9T0t) and the Sefton EICR
# booking (recPFxDmGX5pbonD2) were stuck that way for weeks. Each row now says
# its kind; an old row without one is a notify when its subject is a notify
# subject, which is how every notify row before this change was written.
SENDER_DEFAULT = PERSONAL_SENDER   # the one definition, in agent_email_format.py


def ledger_kind(row):
    kind = row.get("kind")
    if kind:
        return kind
    subject = str(row.get("subject") or "")
    return "notify" if subject.startswith((TEAM_NOTIFY_SUBJECT, ROY_NOTE_PREFIX)) else "send"


def already_sent(task_id, kind="send"):
    """The ledger row that stops this task and kind being sent, or None.

    A `sent` row refuses FOR EVER, whatever follows it: two overlapping runs
    can leave `intent, intent, sent, failed`, and the `failed` belongs to the
    run that lost (second review, 25 Sep 2026). With no `sent`, the newest
    row decides: `intent` (a run died mid-send) and `uncertain` refuse until
    resolve-intent settles them from the Sent folder; `failed` (the worker
    refused before anything left) and `intent-cleared` free it. A missed
    email is recoverable; a second copy is not. A TO-EACH mail-out writes one
    row per address (it carries a `recipient`); those are judged address by
    address in send_each(), so a half-finished mail-out can resume."""
    last = sent = None
    try:
        with open(SENT_LEDGER) as fh:
            for line in fh:
                if not line.strip():
                    continue
                row = json.loads(line)
                if row.get("task") == task_id and not row.get("recipient") and ledger_kind(row) == kind:
                    last = row
                    if row.get("event") == "sent":
                        sent = row
    except FileNotFoundError:
        return None
    # A SECOND EMAIL ON ONE TASK (7 Oct 2026, finding 20261002-agent-dispatch-716): once a task may send
    # again under a new approval, an unfinished newest row (a second send that died mid-way) must win
    # over the earlier `sent`, or a retry could send that second email twice.
    if last and last.get("event") in ("intent", "uncertain"):
        return last
    if sent:
        return sent
    if last and last.get("event") in ("failed", "intent-cleared"):
        return None
    return last


def body_hash(body):
    """A fingerprint of the email body, so a second send can be told from a repeat of the first."""
    import hashlib
    return hashlib.sha256(" ".join(str(body or "").split()).encode("utf-8")).hexdigest()[:16]


def _ts(value):
    try:
        t = datetime.fromisoformat(str(value or "").replace("Z", "+00:00"))
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=timezone.utc)   # Airtable and the ledger write UTC


def second_send_problem(task_id, mail):
    """Why this task's approved email may not go now that one has already gone, or ''.

    ONE TASK, A SECOND EMAIL (Kevin, 7 Oct 2026, finding 20261002-agent-dispatch-716). The ledger
    refused any send on a task that had ever sent, so a task Kevin approved for a second round (a new
    contractor on the same certificate task) could never send, and its card came back to him after
    every approval. A second email goes when BOTH hold: Kevin approved after the last send, and it is
    not an email already sent on this task. "The same email" is the same subject (reply prefixes
    aside) to any of the same people (TO or CC, our own mailboxes aside), whatever the body: a minor edit to a card that already went never sends it again, and a
    real chase changes its subject (review, 8 Oct 2026). A row that cannot be compared (no subject,
    no event) counts as the same email: a missed email is recoverable, a second copy is not.

    1 Dec 2026: the subject rule refused approved replies in the thread, and the agents got past it by
    changing only the subject, so Kevin approved the same words twice. Now, after the approval check:
    (1) a body whose whole-body hash matches an earlier send to any of the same people is refused under
    any subject; (2) a card carrying "FOLLOW-UP TO: <time>" that names the newest earlier send to these
    people (UTC, to the minute) may go, same subject or not, and any other time is refused; (3) otherwise
    the subject rule above, whose refusal prints the exact line to put on the card. No other text is
    compared: a second email to the same people goes only when Kevin approved a card that told him the
    first one went."""
    rows = []
    try:
        with open(SENT_LEDGER) as fh:
            for line in fh:
                if not line.strip():
                    continue
                row = json.loads(line)
                if (row.get("task") == task_id and not row.get("recipient") and ledger_kind(row) == "send"
                        and row.get("event") in ("sent", None)):
                    rows.append(row)
    except FileNotFoundError:
        return ""
    return second_send_verdict(task_id, mail, rows)


def mailout_same_body_problem(task_id, mail):
    """THE ONE ADDED REFUSAL ON THE SINGLE PATH (PR 1073, attack round 2, R2): a single email whose body is
    the body a TO-EACH mail-out on this task already sent (or may have sent) to one of its TO or CC people,
    by that row's fingerprint. Mail-out rows decide NOTHING else on the single path: not "nothing has been
    approved since", not the subject rule, not which send a FOLLOW-UP TO line must name. Those stay exactly
    as origin/main has them, so an approved reply in a mail-out's thread is never refused for the mail-out.
    A row with no fingerprint is never read as a match (its body is unknown)."""
    wanted = {str(a).lower() for a in (mail.get("to") or []) + (mail.get("cc") or [])}
    whole = body_hash(mail.get("body"))
    by_addr = {}
    try:
        with open(SENT_LEDGER) as fh:
            for line in fh:
                if not line.strip():
                    continue
                row = json.loads(line)
                if (row.get("task") == task_id and row.get("recipient")
                        and str(row["recipient"]).lower() in wanted):
                    by_addr.setdefault(str(row["recipient"]).lower(), []).append(row)
    except FileNotFoundError:
        return ""
    # An "about to send" row counts only as an address's LAST row, as _sends_of reads it: an intent followed by
    # `failed` never left, so it never "already went" (attack round 3, F3).
    for rows in by_addr.values():
        for row in _sends_of(rows):
            if row.get("event") in SENDISH and row.get("bodyHash") == whole:
                return (f"this exact email already went at {row.get('ts')} to {row['recipient']} in this task's "
                        f"mail-out (subject \"{row.get('subject') or 'no subject recorded'}\"). If nothing new is "
                        "needed, record that it already went and close the card. If it must go again, the email "
                        "has to say in its own words what is different, on a card Kevin approves. Never change "
                        "the subject to get past this")
    return ""


def room_reply_already_sent(mail):
    """Why the room enquiry reply may not go to this person, or "": any email from any task already went, or may
    have gone, to this address (Kevin, 1 Dec 2026: each NEW person once; a later message is a card). A send that
    failed or was cleared never left, so it does not count, and it never undoes an earlier one that did."""
    to = {str(a).strip().lower() for a in mail.get("to") or []}
    went, open_intents = [], {}
    try:
        with open(SENT_LEDGER) as fh:
            for line in fh:
                if not line.strip():
                    continue
                row = json.loads(line)
                one = str(row.get("recipient") or "").strip().lower()
                if ledger_kind(row) != "send" and not one:
                    continue
                key, event = (row.get("task"), one), row.get("event")
                people = {str(a).strip().lower() for a in (row.get("to") or []) + (row.get("cc") or [])} | {one}
                if event in ("failed", "intent-cleared"):
                    open_intents.pop(key, None)
                elif event == "uncertain" and key in open_intents:
                    went.append(str(open_intents.pop(key)))
                elif to & people and event == "intent":
                    open_intents[key] = row.get("ts")
                elif to & people:
                    went.append(str(row.get("ts")))
    except FileNotFoundError:
        return ""
    went += [str(ts) for ts in open_intents.values()]
    return f"this person was already emailed at {max(went)}, and the fixed reply is for a first message only" if went else ""


def subject_key(value):
    """A subject compared as the second-send rule compares it: spaces folded, lower case, and any run
    of reply or forward prefixes taken off ("Re: Fwd: x" is still x, review round 2 of 716)."""
    text = " ".join(str(value or "").split()).lower()
    while True:
        stripped = re.sub(r"^(?:re|fw|fwd)\s*:\s*", "", text)
        if stripped == text:
            return text
        text = stripped


def second_send_verdict(task_id, mail, rows, card_problem=None):
    """The rule of second_send_problem above, applied to ledger `rows` the caller chose (each with ts,
    to, cc, subject, event and bodyHash). The single-recipient send passes its task rows; a TO-EACH
    mail-out passes its own per-address rows, one address at a time (send_each, finding 1530), so both
    paths run ONE rule and the mail-out can never be looser."""
    if not rows:
        return ""
    latest = max(rows, key=lambda r: str(r.get("ts") or ""))
    approved, last = _ts(mail.get("approvedAt")), _ts(latest.get("ts"))
    if approved is None or last is None or approved <= last:
        return (f"it was already sent at {latest.get('ts')} to {', '.join(latest.get('to') or [])}, and "
                "nothing has been approved since. Refusing to send it twice")
    subject = subject_key(mail.get("subject"))
    # Our own mailboxes and Roy are copied on many emails, so they never make two emails "the same".
    own = {a.lower() for a in set(RULE_OWN_ADDRESSES) | set(ALLOWED_SENDERS)}
    def people(to, cc):
        return {str(a).lower() for a in (to or []) + (cc or [])}
    mine_all = people(mail.get("to"), mail.get("cc"))

    def shared(r):
        theirs_all = people(r.get("to"), r.get("cc"))
        mine, theirs = mine_all - own, theirs_all - own
        if not mine or not theirs:
            mine, theirs = mine_all, theirs_all
        return bool(mine & theirs)
    to_them = [r for r in rows if shared(r)]
    # 1. THE EXACT EMAIL AGAIN (1 Dec 2026): the same body to any of the same people never goes twice,
    # whatever its subject and whatever the card says. The whole-body hash is the only text compared.
    whole = body_hash(mail.get("body"))
    newest = max(to_them, key=lambda r: str(r.get("ts") or "")) if to_them else None
    newest_minute = _minute_utc(newest.get("ts")) if newest else None
    for r in to_them:
        if r.get("event") is not None and r.get("bodyHash") and r["bodyHash"] == whole:
            return (f"this exact email already went at {r.get('ts')} to {', '.join(r.get('to') or [])} "
                    f"(subject \"{r.get('subject') or 'no subject recorded'}\"). If nothing new is needed, record "
                    "that it already went and close the card. If it must go again, the email has to say in its own "
                    "words what is different (one line, for example that the right attachment is now enclosed) and "
                    f"the card must carry this line, so Kevin approves it knowing: {FOLLOW_UP_HEADER}: {newest_minute}. "
                    "Never change the subject to get past this")
    # 2. A DECLARED FOLLOW-UP (1 Dec 2026): Kevin approved a card that named the newest send to these
    # people, so he knew the first one went. The time must be that send's, to the minute, in UTC.
    declared = mail.get("followUpTo")
    if declared is not None:
        named = _minute_utc(declared)
        if not newest:
            return (f"the card says {FOLLOW_UP_HEADER}: {declared}, but nothing has been sent on this task to "
                    "these people. Take the line off: it is not a follow-up")
        if named != newest_minute:
            return (f"the card says {FOLLOW_UP_HEADER}: {declared}, but the newest send on this task to these "
                    f"people went at {newest_minute} (UTC, {', '.join(newest.get('to') or [])}, "
                    f"\"{newest.get('subject') or 'no subject recorded'}\"). Kevin must approve a card that names "
                    "that send, so he knows it went")
        # The line counts only if it was on the card WHEN Kevin approved (1 Dec 2026): a card written after
        # Approved At is not the card he approved, whatever it says now. A mail-out passes its own check
        # (approved_card_problem), which also accepts his minor edit applied by `revise` (PR 1073 review).
        if card_problem is not None:
            problem = card_problem()
            return (f"the card says {FOLLOW_UP_HEADER}: {declared}, but {problem}" if problem else "")
        try:
            changed = card_changed_since_approval(task_id)
        except (RuntimeError, ValueError, SystemExit) as exc:
            return (f"the card says {FOLLOW_UP_HEADER}: {declared}, but it could not be proved the line was on the "
                    f"card when Kevin approved it ({exc}). Nothing was sent; try again later")
        if changed:
            return (f"the card says {FOLLOW_UP_HEADER}: {declared}, but the card text changed after Kevin approved "
                    "it, so he did not approve these words. The card must be submitted again for his approval")
        return ""
    # 3. Otherwise the subject rule, unchanged.
    for r in rows:
        # The same email is the same subject to ANY of the same people, on TO or CC on either side: a
        # minor edit that adds a CC, a second TO, or moves the first person to CC never sends them a
        # second copy (review rounds 2 and 3, 8 Oct 2026). A row that names no subject, or records no
        # event, cannot be compared, so it counts as the same email.
        theirs_all = people(r.get("to"), r.get("cc"))
        mine, theirs = mine_all - own, theirs_all - own
        if not mine or not theirs:
            # An email to our own mailboxes or Roy alone is compared on everyone (review round 4).
            mine, theirs = mine_all, theirs_all
        row_subject = subject_key(r.get("subject"))
        if mine & theirs and (not row_subject or row_subject == subject or r.get("event") is None):
            return (f"this email (to {', '.join(r.get('to') or [])}, \"{r.get('subject') or 'no subject recorded'}\") "
                    f"already went at {r.get('ts')}. Refusing to send it twice. If this is a further message in "
                    "the thread, the card must say so. Put this line on the card and submit it, so Kevin approves "
                    "it knowing the first one went: "
                    f"{FOLLOW_UP_HEADER}: {newest_minute or _minute_utc(r.get('ts')) or r.get('ts')}. "
                    "Never change the subject to get past this")
    return ""


def mailout_progress(task_id):
    """(done, retry, uncertain) addresses for one TO-EACH task, lower-cased.

    The LAST event recorded for an address decides:
      sent       -> done
      failed     -> retry: the worker refused before anything left (see send_each)
      uncertain  -> done, never retried, and reported: it may have gone
      intent     -> done, never retried, and reported: the run died mid-send
    A missed email is recoverable; a second copy is not.
    """
    state = {}
    try:
        with open(SENT_LEDGER) as fh:
            for line in fh:
                if not line.strip():
                    continue
                row = json.loads(line)
                addr = (row.get("recipient") or "").lower()
                if row.get("task") != task_id or not addr:
                    continue
                state[addr] = row.get("event")
    except FileNotFoundError:
        pass
    done = {a for a, ev in state.items() if ev in ("intent", "sent", "uncertain")}
    retry = {a for a, ev in state.items() if ev == "failed"}
    uncertain = {a for a, ev in state.items() if ev in ("intent", "uncertain")}
    return done, retry, uncertain


# ─── A SECOND EMAIL ON A MAIL-OUT (finding 20261202-agent-dispatch-1530, 2 Dec 2026) ─────────────
# A TO-EACH card went to three firms; days later Kevin approved a reminder card on the same task, with
# a new subject and new words. send_each judged each address only by "has it had an email from this
# task", so every firm read as done and the approved reminder could never go. The single-recipient
# send has had a second-email rule since 7 Oct 2026 (second_send_problem); the mail-out now runs THAT
# rule, address by address, and nothing looser:
#   * an address is a candidate for a second email only when Kevin approved after the newest send of
#     the whole mail-out (the rule's own first test, over every address's rows);
#   * each address is then judged by second_send_verdict on its own rows: the same body to it never
#     goes again, a FOLLOW-UP TO line must name its newest send to the minute, else the subject rule;
#   * stricter than the single path: a second email goes only from a card unchanged since Kevin
#     approved it, whichever rule lets it through, because a mail-out repeats the mistake N times;
#   * a refusal that is not "this address already had this email" stops the WHOLE run before anyone
#     is emailed: a card Kevin approved for all of them is never half carried out on a guess;
#   * "this address already had this email" (same subject or body, no FOLLOW-UP TO line) skips that
#     address, exactly as it was skipped before this change, so re-approving a half-finished mail-out
#     still resumes it.
# Each per-address row now carries `round` (the Approved At it was sent under) and `bodyHash`, so a
# run under one approval that stops half way resumes for the rest, and the same words never go to an
# address twice under a later approval.
#
# EVERY EARLIER SEND COUNTS (PR 1073 review, S1): an address's earlier sends are read from every send row
# of the task, a single email's (once per address on its TO and CC) as well as the mail-out's own.
#
# A ROW WITH NO BODY FINGERPRINT (PR 1073 review, M1). Rows written before this change carry no
# `bodyHash`, so the body of that earlier email cannot be compared with this one. That is said, never
# guessed either way: a second email to such an address goes only when Kevin approved after its newest
# send, the subject differs from EVERY earlier send to it (a FOLLOW-UP TO line does not excuse this),
# and the card is the one he approved (approved_card_problem). The row then records
# `bodyCompared: false`, and the run prints one plain line for the address. A missing subject counts as
# the same subject. Every row this code writes carries a fingerprint, so the gap closes after one round.
SENDISH = ("sent", "intent", "uncertain")
# For the no-fingerprint rule ONLY (attack round 2, R3): the body is unknown, so "a different subject" must be
# really different, not a full stop, a case change or a reply prefix in another language. subject_key and
# the single path are untouched.
STRICT_PREFIX_RE = re.compile(r"^(?:re|fw|fwd|aw|wg|sv|vs|tr|rv|antw)\s*(?:\[\d+\])?\s*:\s*", re.I)


def strict_subject_key(value):
    text = " ".join(str(value or "").split()).lower()
    while True:
        stripped = STRICT_PREFIX_RE.sub("", text, count=1)
        if stripped == text:
            break
        text = stripped
    return "".join(ch for ch in text if ch.isalnum())


def _task_send_rows(task_id):
    """Every row of this task's outside-email sends, one per address: a mail-out row as it is, and a single
    send's row once for each address on its TO and CC (marked `single`). A single send's failed or
    uncertain row names nobody, so it belongs to the addresses of the intent before it."""
    out, last_to = [], []
    try:
        with open(SENT_LEDGER) as fh:
            for line in fh:
                if not line.strip():
                    continue
                row = json.loads(line)
                if row.get("task") != task_id:
                    continue
                if row.get("recipient"):
                    out.append(row)
                    continue
                if ledger_kind(row) != "send":
                    continue
                to = [a for a in (row.get("to") or []) + (row.get("cc") or []) if a]
                if to:
                    last_to = to
                for addr in to or last_to:
                    out.append({**row, "recipient": addr, "single": True})
    except FileNotFoundError:
        pass
    return out


def _sends_of(rows):
    """The rows that are (or may be) a send. An intent followed by any row for its address says what
    became of it; only a LAST intent (a run that died mid-send) counts as a send itself. A row with no
    event (an old single send) counts, as second_send_problem counts it."""
    out = []
    for i, r in enumerate(rows):
        ev = r.get("event")
        if ev in ("sent", "uncertain", None) or (ev == "intent" and i == len(rows) - 1):
            out.append(r)
    return out


# ─── IS THIS THE CARD KEVIN APPROVED? (PR 1073 review, M2; round 2, R1) ────────────────────────────
# The two new doors (a mail-out's second email, team-question) carry out a card only when it is the
# card Kevin approved, or that card with HIS minor edit applied by `agent-dispatch.py revise`. This
# mirrors the minor-edits gate in agent-dispatch.py cmd_complete (Kevin's ruling, 26 Aug 2026): an
# "Approved with minor edits" with words of his and no EDITS APPLIED mark is refused, because carrying
# it out would send the version he asked to change. The stamp format is agent-dispatch.py cmd_revise's.
#
# A MARK IS NOT PROOF ON ITS OWN (attack round 2): an `annotate` note could carry a forged block
# (annotate now refuses one), cost-record.py note-applied writes the same mark while the card stays as
# it was, and a mark from an earlier round can sit in the approval's own minute. So the newest mark
# dated at or after the approval counts only when ALL hold:
#   * its quoted words are Kevin's CURRENT Approval Feedback, cut and spaced as cmd_revise writes them;
#   * the Agent Output really changed: after the approval, at or after the stamp and no later than
#     REVISE_SLACK after it (cmd_revise stamps the minute, then writes the card);
#   * the text it archives as "what Kevin approved" is not the card as it stands now.
# A note of his that needs no change to the wording is answered on the card: revise it with one added
# line saying what was checked. Nothing else counts as the edit.
EDITS_APPLIED_MARK = "EDITS APPLIED:"
EDITS_ARCHIVE_HEAD = "--- TEXT KEVIN APPROVED, BEFORE THE EDIT ---"
EDITS_BLOCK_RE = re.compile(r"^\[(?P<stamp>\d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2})[^\]\n]*\] "
                            + re.escape(EDITS_APPLIED_MARK) + r" ?(?P<note>[^\n]*)\n\n"
                            + re.escape(EDITS_ARCHIVE_HEAD) + r"\n", re.M)
NOTE_STAMP_START_RE = re.compile(r"\n\n\[\d{1,2} [A-Z][a-z]{2} \d{4}")
REVISE_NOTE_MAX = 300           # cmd_revise: ' '.join(feedback.split())[:300]
REVISE_ARCHIVE_MAX = 20000      # cmd_revise: original[:20000]
# cmd_revise stamps the minute BEFORE it writes the card, so the card's own change time falls a moment
# after the stamp's minute: this much slack, and no more, separates "the edit" from "a later change".
REVISE_SLACK = timedelta(minutes=2)


def revise_block(notes, approved_at):
    """The newest `revise` block dated at or after Kevin's approval: {stamped (aware UTC), note, archive},
    where `archive` is the Notes text from the archived original onward; or None."""
    from zoneinfo import ZoneInfo
    when = _ts(approved_at)
    if when is None:
        return None
    when = when.replace(second=0, microsecond=0)
    text, found = str(notes or ""), None
    for m in EDITS_BLOCK_RE.finditer(text):
        try:
            stamped = datetime.strptime(m.group("stamp"), "%d %b %Y %H:%M").replace(
                tzinfo=ZoneInfo("Europe/London")).astimezone(timezone.utc)
        except ValueError:
            continue
        if stamped >= when and (found is None or stamped >= found["stamped"]):
            found = {"stamped": stamped, "note": m.group("note").strip(), "archive": text[m.end():]}
    return found


def revise_applied_at(notes, approved_at):
    """The newest `revise` stamp dated at or after Kevin's approval, as an aware UTC time, or None."""
    block = revise_block(notes, approved_at)
    return block["stamped"] if block else None


def _archive_is(archive, output):
    """True when the archived "text Kevin approved" is `output` once both are folded (fold_for_compare: white
    space runs to one space, invisible characters out, case kept), so a revise that changed only a space or
    added a zero-width character is no edit (attack round 3). The archive runs to the next dated Notes line;
    every such line is tried as its end, so an original that itself holds one is still read whole."""
    cur = fold_for_compare(str(output or "").strip()[:REVISE_ARCHIVE_MAX])
    ends = [m.start() for m in NOTE_STAMP_START_RE.finditer(archive)] + [len(archive)]
    return any(fold_for_compare(archive[:end]) == cur for end in ends)


def card_changed_after(task_id, when):
    """True when the Agent Output was written after `when` (an aware time). The same two reads as
    card_changed_since_approval, each the other's control. Raises when Airtable cannot tell."""
    if not re.fullmatch(r"rec[A-Za-z0-9]{14}", task_id or ""):
        raise ValueError(f"not a record id: {task_id!r}")
    iso = when.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    test = f"IS_AFTER(LAST_MODIFIED_TIME({{Agent Output}}), DATETIME_PARSE('{iso}'))"
    after = _all_rows(TASKS, {"filterByFormula": f"AND(RECORD_ID()='{task_id}', {test})", "fields[]": [AF["name"]]})
    before = _all_rows(TASKS, {"filterByFormula": f"AND(RECORD_ID()='{task_id}', NOT({test}))", "fields[]": [AF["name"]]})
    if len(after) + len(before) != 1:
        raise RuntimeError(f"could not tell when {task_id}'s card text last changed "
                           f"({len(after)} + {len(before)} matches, expected exactly 1)")
    return bool(after)


def approved_card_problem(task_id, f):
    """'' when the Agent Output is the card Kevin approved, or that card with his minor edit applied by
    `revise` and untouched since; else why not, in words an agent can act on."""
    outcome = sel(f.get(AF["approvalOutcome"]))
    feedback = " ".join(str(f.get(AF["approvalFeedback"]) or "").split())
    edits = outcome == "Approved with minor edits" and bool(feedback)
    unproved = "it could not be proved the card is the one Kevin approved ({}). Nothing was sent; try again later"
    revise_cmd = f"python3 scripts/agent-dispatch.py revise {task_id} --output-file <file>"
    if edits:
        block = revise_block(f.get(AF["notes"]), f.get(AF["approvedAt"]))
        if block is None:
            return (f"Kevin approved it with words of his own (\"{feedback[:200]}\"). Read them, do what they ask, "
                    f"apply them to the card with: {revise_cmd}, then run this again. Nothing was sent")
        stamped = block["stamped"]
        try:
            since_approval = card_changed_since_approval(task_id)
            since_stamp = card_changed_after(task_id, stamped)
            after_slack = card_changed_after(task_id, stamped + REVISE_SLACK)
        except (RuntimeError, ValueError, SystemExit) as exc:
            return unproved.format(exc)
        if after_slack:
            return ("the card text changed again after Kevin's edit was applied with revise, so he did not approve "
                    "these words. The card must be submitted again for his approval")
        if not (since_approval and since_stamp) or _archive_is(block["archive"], f.get(AF["agentOutput"])):
            return (f"the {EDITS_APPLIED_MARK} mark is there but the card was never edited, so Kevin's words "
                    f"(\"{feedback[:200]}\") are not answered on it. If they need no change to the wording, revise "
                    f"the card with one added line saying what was checked, with: {revise_cmd}, then run this "
                    "again. Nothing was sent")
        # A real revise is trusted to carry Kevin's words, as the ordinary send trusts it: this door does not judge meaning.
        if block["note"] != feedback[:REVISE_NOTE_MAX]:
            return (f"the newest {EDITS_APPLIED_MARK} mark answers other words (\"{block['note'][:120]}\"), not "
                    f"Kevin's note on this approval (\"{feedback[:200]}\"). Apply his words with: {revise_cmd}, "
                    "then run this again. Nothing was sent")
        return ""
    try:
        changed = card_changed_since_approval(task_id)
    except (RuntimeError, ValueError, SystemExit) as exc:
        return unproved.format(exc)
    if changed:
        return ("the card text changed after Kevin approved it, so he did not approve these words. The card "
                "must be submitted again for his approval")
    return ""


def mailout_plan(task_id, mail):
    """Who gets an email from this TO-EACH card in this run. A dict:
      todo       addresses to send to now, in card order
      again      the subset of todo that already had an email from this task (a second email)
      skipped    addresses that already had THIS email, or had one and nothing was approved since
      sameEmail  {address: why} for the skipped addresses a new approval reached (said, never silent)
      refused    {address: why}: any entry stops the whole run before anyone is emailed
      problem    a refusal of the whole card, or ''
    """
    rnd = str(mail.get("approvedAt") or "")
    rows = _task_send_rows(task_id)
    in_round = (lambda r: bool(rnd) and r.get("round") == rnd)
    by_addr = {}
    for r in rows:
        by_addr.setdefault(str(r.get("recipient")).lower(), []).append(r)
    earlier = {a: _sends_of([r for r in rs if not in_round(r)]) for a, rs in by_addr.items()}
    as_rows = [{"ts": r.get("ts"), "to": [r.get("recipient")], "cc": [], "subject": r.get("subject"),
                "event": r.get("event"), "bodyHash": r.get("bodyHash")}
               for rs in earlier.values() for r in rs]
    latest = max((_ts(r.get("ts")) for r in as_rows if _ts(r.get("ts"))), default=None)
    approved = _ts(rnd)
    new_approval = bool(as_rows) and approved is not None and latest is not None and approved > latest
    declared = mail.get("followUpTo")
    plan = {"todo": [], "again": [], "skipped": [], "sameEmail": {}, "refused": {}, "problem": "",
            "bodyNotCompared": {}}
    if declared is not None and not as_rows:
        plan["problem"] = (f"the card says {FOLLOW_UP_HEADER}: {declared}, but nothing has been sent on this task "
                           "to these people. Take the line off: it is not a follow-up")
        return plan
    whole = body_hash(mail.get("body"))
    changed = {}

    def card_changed():
        # One answer per run: is this the card Kevin approved, or his card with his edit applied (M2)?
        if "v" not in changed:
            changed["v"] = approved_card_problem(task_id, mail.get("fields") or {})
        return changed["v"]

    for addr in mail.get("toEach") or []:
        a = addr.lower()
        mine = by_addr.get(a, [])
        this_round = [r for r in mine if in_round(r)]
        if this_round and this_round[-1].get("event") in SENDISH:
            plan["skipped"].append(addr)               # done in this round: never twice
            continue
        before = [r for r in as_rows if str(r["to"][0]).lower() == a]
        if not before:
            plan["todo"].append(addr)                  # never emailed by this task (or every try failed)
            continue
        if not new_approval:
            plan["skipped"].append(addr)               # already emailed, nothing approved since: as before
            continue
        one = {**mail, "to": [addr], "cc": []}
        why = second_send_verdict(task_id, one, as_rows, card_problem=card_changed)
        same = declared is None and any(
            not subject_key(r.get("subject")) or subject_key(r.get("subject")) == subject_key(mail.get("subject"))
            or r.get("event") is None or (r.get("bodyHash") and r["bodyHash"] == whole) for r in before)
        if why and same:
            plan["skipped"].append(addr)               # it already had this email: skipped, and said
            plan["sameEmail"][addr] = why
            continue
        if why:
            plan["refused"][addr] = why
            continue
        problem = card_changed()
        if problem:
            plan["refused"][addr] = problem
            continue
        if any(not r.get("bodyHash") for r in before):
            # M1: the earlier body is unknown. Only a different subject from every earlier send may go.
            mine_subject = strict_subject_key(mail.get("subject"))
            if any(not strict_subject_key(r.get("subject")) or strict_subject_key(r.get("subject")) == mine_subject
                   for r in before):
                plan["refused"][addr] = (
                    "an earlier send to it predates body fingerprints, so its body cannot be compared with this "
                    "one, and it had the same subject (or none recorded). It may be the same email: a second email "
                    "here needs a subject of its own, on a card Kevin approves")
                continue
            plan["bodyNotCompared"][addr] = (
                f"{addr}: the body could not be compared with the earlier send, because the earlier ledger row "
                "predates body fingerprints. It goes because Kevin approved this card after that send, its "
                "subject differs from every earlier one, and the card is the one he approved.")
        plan["todo"].append(addr)
        plan["again"].append(addr)
    return plan


def ledger_append(row):
    os.makedirs(STATE_DIR, exist_ok=True)
    with open(SENT_LEDGER, "a") as fh:
        fh.write(json.dumps(row) + "\n")


def parse_output(output, task_id):
    """Turn an approved Agent Output into headers plus body.

    Thin wrapper over the shared contract in scripts/agent_email_format.py, so
    the submit path and the send path can never disagree about what a valid
    Correspondence output is. A leading tier-1 banner is stripped there before
    header parsing: agent-dispatch.py prepends it, and it is a label for Kevin,
    not part of the email.

    Strict on purpose. A malformed block is a refusal, never a guess, because
    guessing here means guessing a recipient.
    """
    try:
        # The TEXT lines first (review, 4 Oct 2026): an edit after approval could move them below the
        # headers, and they would go out in the tenant's email with the number in it.
        parse_text(output)
        # A FOLLOW-UP TO line above the headers comes back as "followUpTo", never in the email (1 Dec 2026).
        return parse_email_output(output)
    except EmailFormatError as exc:
        sys.exit(f"ERROR: task {task_id} {exc} "
                 "See the format in this script's docstring.")


def card_changed_since_approval(task_id):
    """True when the Agent Output was written after Approved At: the card being sent is not the card
    Kevin approved. The same two reads as agent-dispatch.py approved_text_changed(), each the other's
    control (exactly one must match), done here with this script's own paginated reader because
    send-email.py does not import agent-dispatch.py. Raises when Airtable cannot tell."""
    if not re.fullmatch(r"rec[A-Za-z0-9]{14}", task_id or ""):
        raise ValueError(f"not a record id: {task_id!r}")
    test = "IS_AFTER(LAST_MODIFIED_TIME({Agent Output}), {Approved At})"
    after = _all_rows(TASKS, {"filterByFormula": f"AND(RECORD_ID()='{task_id}', {test})", "fields[]": [AF["name"]]})
    before = _all_rows(TASKS, {"filterByFormula": f"AND(RECORD_ID()='{task_id}', NOT({test}))", "fields[]": [AF["name"]]})
    if len(after) + len(before) != 1:
        raise RuntimeError(f"could not tell when {task_id}'s card text last changed "
                           f"({len(after)} + {len(before)} matches, expected exactly 1)")
    return bool(after)


def _minute_utc(value):
    """A time as 'YYYY-MM-DDTHH:MMZ' in UTC, or None. A time with no zone is read as UTC, as the ledger
    writes it."""
    t = _ts(str(value or "").strip().replace(" UTC", "Z").replace(" ", "T"))
    return t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%MZ") if t else None


# ─── A SPEND LINE INSIDE AN ALREADY-APPROVED EMAIL ───────────────────
# Finding 20261118-agent-dispatch-1363. agent_email_format refuses an email whose
# body carries a "SPEND:" line: the line declares OUR money for Kevin's approval
# card and the recipient must never read it. At SUBMIT that refusal is right — the
# draft is rewritten before Kevin ever reads it. On the SEND path it strands work
# he has already approved: a card approved BEFORE the rule existed can never be
# sent, because `revise` only repairs a minor-edits approval, so an as-is approval
# is stuck for ever (recdD2hamAFbRmIoE, 18 Nov 2026, still unsent).
#
# So the send path REPAIRS the body instead of refusing, by the narrowest door that
# cannot change what Kevin approved. Removing a line he never intended the recipient
# to read does not change the email he approved; it is the line's presence that is
# the mistake. The leak guard is NOT weakened:
#   * only when the task carries real approval evidence — no evidence, same refusal;
#   * only a line that STARTS with the marker and runs on into no second sentence,
#     so spend wording inside a sentence the recipient reads is refused exactly as
#     now, because cutting it would change what the recipient reads;
#   * whole raw lines are dropped and nothing is rewritten, so the rest of the body
#     is byte-identical (checked by length below, not assumed);
#   * the repaired output must parse cleanly and hold no SPEND line afterwards, or
#     the parser's own refusal stands.
# The declaration is not lost: it goes into the task's Notes as a dated line beside
# the SENT stamp, so the money the agent declared stays on the record.
SPEND_SENTENCE_RE = re.compile(r"[.!?][ \t]+\S")
SPEND_REFUSAL_MARK = "a SPEND line sits inside the email"


def strip_spend_declaration(output):
    """Return (output, removed): standalone SPEND lines taken out of the body.

    `removed` is the stripped declaration(s), for the audit trail. If the line
    cannot be taken out cleanly, the output comes back untouched and the
    parser's own refusal stands. Never cuts part of a line.
    """
    text = str(output or "")
    if not SPEND_STEP_RE.search(text):
        return text, ""
    try:
        parse_email_output(text)
        return text, ""                      # the parser does not object: change nothing
    except EmailFormatError as exc:
        if SPEND_REFUSAL_MARK not in str(exc):
            return text, ""                  # a different refusal: report it unchanged
    flat = text.replace("\r\n", "\n").replace("\r", "\n")
    sep = SEPARATOR_LINE_RE.search(flat)
    if sep:
        cut = sep.end()
    elif "---" in flat:
        cut = flat.find("---") + 3           # the same split parse_output falls back to
    else:
        return text, ""                      # no body: nothing this function may touch
    head, body = flat[:cut], flat[cut:]
    keep, removed, dropped = [], [], []
    drop_blank = False
    for line in body.splitlines(keepends=True):
        if drop_blank:
            drop_blank = False
            if not line.strip():
                dropped.append(line)         # the blank line the SPEND line left behind
                continue
        if not SPEND_STEP_RE.match(line):
            keep.append(line)
            continue
        if SPEND_SENTENCE_RE.search(SPEND_STEP_RE.sub("", line, count=1)):
            return text, ""                  # it runs on into the email: never cut a sentence
        removed.append(line.strip())
        dropped.append(line)
        drop_blank = (not keep) or (not keep[-1].strip())
    if not removed:
        return text, ""
    if sum(len(x) for x in keep) + sum(len(x) for x in dropped) != len(body):
        return text, ""                      # not an exact partition of the raw lines
    repaired = head + "".join(keep)
    try:
        parsed = parse_email_output(repaired)
    except EmailFormatError:
        return text, ""                      # the repair does not stand on its own
    if SPEND_STEP_RE.search(parsed["body"]):
        return text, ""
    return repaired, " | ".join(removed)


def spend_audit_line(mail, stamp):
    """The dated Notes record for a SPEND declaration kept out of an email body."""
    spend = (mail.get("spendRemoved") or "").strip()
    if not spend:
        return ""
    return (f"\n[{stamp} — send-email] SPEND DECLARATION KEPT OUT OF THE EMAIL "
            f"(it was declared for your approval card, never for the recipient): {spend}")


# ─── WAS IT REALLY APPROVED? ─────────────────────────────────────────
# Finding 20260922-agent-dispatch-572: the Approval Outcome string alone is not an approval. The
# check, its history and its limit live in scripts/approval_evidence.py, shared with
# calendar-write.py. AF["sentForApprovalBy"] and AF["approvedAt"] above name the same two fields.


def load_approved(task_id, require_approval=True, rule=None):
    rec = get_task(task_id)
    f = rec.get("fields", {})
    # A TRIAL AGENT'S CARD IS NEVER SENT (2 Oct 2026), approved or not, by rule or not. First,
    # because every send, preview and rule send reads the task through here.
    # An approval is dated against an ended trial (review, 4 Oct 2026); a rule send or a preview has none.
    trial = trial_problem(list(f.get(AF["sentForApprovalBy"]) or []) + list(f.get(AF["teamMember"]) or []),
                          f.get(AF["name"], ""), f.get(AF["notes"], ""),
                          (f.get(AF["approvedAt"]) or "") if require_approval and not rule else None)
    if trial:
        sys.exit(f"REFUSED: task {task_id} is a trial card and is never sent: {trial}.\n"
                 "         Kevin's verdict is the result. Close it with: agent-dispatch.py trial-settle")
    # A card the trial settled stays history after the trial ends (review, 4 Oct 2026): at the cut-over,
    # the cards Kevin approved during the trial must never become a queue of emails.
    if TRIAL_STAMP in str(f.get(AF["notes"], "") or ""):
        sys.exit(f"REFUSED: task {task_id} was settled on the trial ({TRIAL_STAMP}); it is history and is never sent.")
    if rule:
        # THE RULE SEND (Kevin, 17 Sep 2026). Not approved by Kevin, so the
        # email must pass the rule itself, re-checked HERE from the stored task
        # and its Notes stamps, never from what the caller claims.
        output = f.get(AF["agentOutput"], "") or ""
        if not output.strip():
            sys.exit(f"ERROR: task {task_id} has an empty Agent Output")
        parsed = parse_output(output, task_id)
        task = {"name": f.get(AF["name"], ""), "notes": f.get(AF["notes"], ""),
                "description": f.get(AF["description"], ""),
                "inboundSender": f.get(AF["inboundSender"], ""),
                "inboundContent": f.get(AF["inboundContent"], ""),
                "taskType": sel(f.get(AF["taskType"]))}
        if rule == "room-enquiry":
            problem = room_enquiry_send_problem(parsed, task) or room_reply_already_sent(parsed)
        else:
            problem = rule_send_problem(rule, parsed, task)
        if problem:
            sys.exit(f"REFUSED: task {task_id} does not qualify for the {rule!r} rule: "
                     f"{problem}. It needs Kevin's approval.")
        parsed.update({"taskName": f.get(AF["name"], "(Untitled)"),
                       "outcome": f"rule:{rule}", "fields": f, "createdTime": rec.get("createdTime", "")})
        return parsed
    name = f.get(AF["name"], "(Untitled)")
    outcome = sel(f.get(AF["approvalOutcome"]))
    status = sel(f.get(AF["status"]))
    ttype = sel(f.get(AF["taskType"]))
    output = f.get(AF["agentOutput"], "") or ""

    if require_approval and outcome not in APPROVED:
        sys.exit(
            f"REFUSED: task {task_id} ({name}) is not approved.\n"
            f"         Approval Outcome = {outcome or '(empty)'}, "
            f"Status = {status or '(empty)'}.\n"
            "         Nothing is sent until Kevin approves it in the dashboard queue "
            "or Slack."
        )
    evidence = approval_evidence_problem(f, rec.get("createdTime", ""))
    if require_approval and evidence:
        sys.exit(
            f"REFUSED: task {task_id} ({name}) reads {outcome!r}, but {evidence}.\n"
            "         Only an approval Kevin gives in an approval surface (the dashboard\n"
            "         queue, the Tasks drawer or Slack) sends. A task\n"
            "         raised under an approved parent goes through the gate itself\n"
            "         (agent-dispatch.py submit) or qualifies for a rule send (--rule)."
        )
    if require_approval and ttype != "Correspondence":
        sys.exit(f"REFUSED: task {task_id} is Task Type {ttype or '(empty)'}, "
                 "not Correspondence. This script only sends Correspondence.")
    if not output.strip():
        sys.exit(f"ERROR: task {task_id} has an empty Agent Output")

    # Kevin approved these words. A SPEND line he never meant the recipient to read
    # comes OUT of the body rather than stranding the card (1363). Only with real
    # approval evidence: without it the parser's refusal stands, as it did before.
    spend_removed = ""
    if not evidence:
        output, spend_removed = strip_spend_declaration(output)

    parsed = parse_output(output, task_id)
    parsed.update({"taskName": name, "outcome": outcome, "approvalProblem": evidence,
                   "approvedAt": f.get(AF["approvedAt"]) or "", "fields": f,
                   "spendRemoved": spend_removed, "createdTime": rec.get("createdTime", "")})
    return parsed


def cmd_health(args):
    print(json.dumps(worker_call(HEALTH_URL), indent=2))


def cmd_preview(args):
    mail = load_approved(args.task, require_approval=False)
    print(json.dumps({
        "task": args.task, "taskName": mail["taskName"],
        "approvalOutcome": mail["outcome"] or "(not yet approved)",
        "to": mail["to"], "cc": mail["cc"], "subject": mail["subject"],
        "toEach": mail.get("toEach") or None,
        "bodyChars": len(mail["body"]),
        # Surfaced here so it is fixable at draft time rather than discovered
        # by `send` after Kevin has already approved the words.
        "senderProblem": business_identity_mismatch(
            mail["subject"], mail["body"], mail["from"]) or None,
        # Said out loud here, not silently: the body below is the email, the
        # declaration goes to the Notes trail on the send (1363).
        "spendLineRemoved": mail.get("spendRemoved") or None,
    }, indent=2))
    print("\n--- body ---\n" + mail["body"])


# ─── Attachments (25 Aug 2026, Accounts Payable agent) ────────────
#
# ATTACH names one local file that goes out with the email. The guards live
# HERE, not in the format parser, because this is the process that reads the
# file from disk — and reading a file into an outbound email is exactly the
# move a prompt-injected header would try ("ATTACH: ~/.config/od/..."). So:
# the file must sit under ONE directory that exists for outbound attachments,
# resolved against symlinks; only document/image extensions; a hard size cap.
# Agents write their attachments (e.g. extracted PDF pages) into this
# directory at DRAFT time — run scratch dirs are cleaned between the draft
# and the carry-out, which can be days apart.
ATTACH_DIR = os.path.realpath(os.path.expanduser(
    os.environ.get("SEND_EMAIL_ATTACH_DIR")
    or "~/knowledge-os/attachments"))
# THE TASK'S OWN RUN FOLDER IS THE SECOND ROOT (findings
# 20261030-agent-dispatch-1143 and 20261113-agent-dispatch-1301). Twice, an
# approved email could not be sent because its ATTACH header named the file
# where the agent had built it — the dispatcher's own run folder — and changing
# the path would change the text Kevin approved. Re-approving a card to move a
# file is work for nothing.
#
# NARROWED in round 2 of PR 962 (18 Nov 2026). The first draft made the whole
# dispatcher STATE_DIR a root, which is not a run folder: it holds queue.json
# (tenant names, rent figures, email bodies), the run's own prep and report
# scripts, and every other task's scratch. The reviewer refused that, rightly.
# Only `<state dir>/<run>/<this task's id>/<file>` is sendable now, which is
# where both stuck files actually sat. The rule itself lives in
# agent_email_format.attach_root_problem, so SUBMIT runs the same one and an
# unsendable ATTACH is refused before Kevin decides, not days after.
RUN_ATTACH_DIR = os.path.realpath(os.path.expanduser(
    os.environ.get("AGENT_DISPATCH_DIR") or "~/knowledge-os/logs/agent-dispatch"))


def attach_roots():
    """The roots an ATTACH may sit under, read at CALL time, never bound at import.

    The selftest below reassigns the globals to throwaway directories; a tuple
    built at import would still hold the real ones and the guard would never be
    exercised (the same reason fixer-merge.py reads REPO at call time)."""
    return (ATTACH_DIR, RUN_ATTACH_DIR)


# .docx (finding 20261014-agent-dispatch-862): on 14 Oct 2026 an approved email
# attaching a fillable Word form Roy had to complete was refused, and sending it
# as a PDF would have changed what Kevin approved and left Roy unable to fill it.
# A macro-bearing .docm stays out, as does every other Office format nobody has
# needed. NOTE: workers/drive-upload/worker.js carries the same allowlist
# (ATTACH_MIME_ALLOWED) and must be deployed with `npx --yes wrangler deploy`
# for a .docx to reach Gmail; until it is, the worker refuses it loudly.
# The allowlist itself lives in agent_email_format, so submit and send share it.
ATTACH_EXTENSIONS = FMT_ATTACH_EXTENSIONS
ATTACH_MAX_BYTES = FMT_ATTACH_MAX_BYTES
ATTACH_MIME = FMT_ATTACH_MIME


# The hand-off stamp names the file: "SIGNED COPY BACK: <agreement> came back
# signed. Signed PDF: <path>". Only THAT file is the signed one; a restraint
# order attached to the same task later is not (review, 8 Sep 2026).
SIGNED_STAMP_RE = re.compile(r"^\[(\d{1,2} \w{3} \d{4})(?: \d{2}:\d{2})?[^\]]*\]\s*SIGNED COPY BACK:[^\n]*?Signed PDF:\s*(\S+)", re.M)


def signed_via_adobe(task_id, real, notes=None):
    """False when never signed through Adobe; else the signing date string
    ('dd Mon yyyy') or None when unknown. Mirrors send-letter.py."""
    if notes is None:
        try:
            notes = (get_task(task_id).get("fields", {}) or {}).get(AF["notes"]) or ""
        except SystemExit:
            notes = ""
    base = os.path.basename(real)
    for day, pdf in SIGNED_STAMP_RE.findall(str(notes or "")):
        if os.path.basename(pdf.strip()) == base:
            return day
    if base.startswith("signed_"):
        return None
    return False


def load_attachment(attach, task_id):
    """Path from the approved ATTACH header → worker payload dict, or refuse."""
    import base64
    real = os.path.realpath(os.path.expanduser(attach))
    # The SAME two functions submit runs (agent_email_format), so a card cannot
    # be approved with an attachment this would refuse. Round 2 of PR 962.
    root_problem = attach_root_problem(real, task_id, attach_roots())
    if root_problem:
        sys.exit(f"REFUSED: task {task_id} ATTACH {root_problem}.")
    name = os.path.basename(real)
    ext = os.path.splitext(name)[1].lower()
    type_problem = attach_type_problem(real)
    if type_problem:
        sys.exit(f"REFUSED: task {task_id} ATTACH {type_problem}.")
    if not os.path.isfile(real):
        sys.exit(f"ERROR: task {task_id} ATTACH file does not exist: {name}. "
                 "It must exist at send time — a run folder is cleaned between "
                 "runs, so anything that must survive the draft is written to "
                 "the attachments directory.")
    size = os.path.getsize(real)
    if size > ATTACH_MAX_BYTES:
        sys.exit(f"REFUSED: task {task_id} ATTACH is {size} bytes — over the "
                 f"{ATTACH_MAX_BYTES} cap.")
    # Kevin's rule (8 Sep 2026): a signed document goes out with Adobe's
    # audit report at the back, from 9 Sep 2026 (see scripts/adobe_audit.py).
    if ext == ".pdf":
        signed_on = signed_via_adobe(task_id, real)
        if signed_on is not False:
            problem = audit_problem(real, signed_on)
            if problem:
                sys.exit(f"REFUSED: task {task_id} — {problem}")
    with open(real, "rb") as fh:
        data = fh.read()
    return {"filename": name, "mimeType": ATTACH_MIME[ext],
            "dataB64": base64.b64encode(data).decode(), "bytes": size}


def send_lock(task_id, wait=True):
    """An exclusive lock for one task's send, held from the ledger check to
    the last ledger row. Two runs sending the same task at once could both
    pass the check and leave `intent, intent, uncertain, failed`, which frees
    a task one of them may have sent (third review, 25 Sep 2026). Per task, so
    unrelated sends never wait on each other."""
    import fcntl
    lock_dir = os.path.join(STATE_DIR, "send-locks")
    os.makedirs(lock_dir, exist_ok=True)
    fh = open(os.path.join(lock_dir, f"{task_id}.lock"), "a")
    try:
        fcntl.flock(fh, fcntl.LOCK_EX if wait else fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        fh.close()
        return None
    return fh


def cmd_send(args):
    lock = send_lock(args.task) if not getattr(args, "dry_run", False) else None
    # Two tasks for one person must not both pass the "already emailed" check, so room replies go one at a time.
    room = send_lock("room-enquiry") if lock and getattr(args, "rule", None) == "room-enquiry" else None
    try:
        return _cmd_send(args)
    finally:
        if room:
            room.close()
        if lock:
            lock.close()


def _cmd_send(args):
    prior = already_sent(args.task)
    if prior and prior.get("event") in ("intent", "uncertain"):
        # A run died between "about to send" and "sent": it may or may not
        # have gone. Never guessed: resolve-intent reads the Sent folder.
        sys.exit(f"REFUSED: task {args.task} has an unfinished send from {prior.get('ts')} "
                 f"to {', '.join(prior.get('to', []))}: it may or may not have gone.\n"
                 f"       Check the Sent folder first:\n"
                 f"         python3 scripts/send-email.py resolve-intent {args.task}\n"
                 "       It records `sent` if the email is there (never sent twice) or clears the\n"
                 "       row if it is not, and then this send can run.")
    # A dry run sends nothing, so requiring approval for it buys no safety and
    # costs the ability to prove the payload before the real send. The real
    # send below is still gated.
    rule = getattr(args, "rule", None)
    mail = load_approved(args.task, require_approval=not args.dry_run, rule=rule)
    # The bank is read again at the send, not only when the card was made (Kevin, 16 Nov 2026).
    rent_landed = rent_landed_refusal(args.task, mail.get("taskName"), mail.get("fields"), mail.get("createdTime"))
    if rent_landed and not args.dry_run:
        sys.exit(f"REFUSED: task {args.task} ({mail['taskName']}): {rent_landed}.")
    if prior:
        # Something already went on this task: only a new approval of a different email goes (716).
        again = second_send_problem(args.task, mail)
        if again:
            sys.exit(f"REFUSED: task {args.task}: {again}.")
    if not mail.get("toEach"):
        # The same words a mail-out on this task already sent to one of these people (PR 1073, R2).
        same = mailout_same_body_problem(args.task, mail)
        if same:
            sys.exit(f"REFUSED: task {args.task}: {same}.")
    sender_problem = business_identity_mismatch(
        mail["subject"], mail["body"], mail["from"])

    if mail.get("toEach"):
        return send_each(args, mail, sender_problem)

    # The attachment guards run for the dry run too: proving the payload is
    # the dry run's whole point, and a missing or out-of-bounds file is
    # exactly what it exists to catch before the real send.
    attachment = load_attachment(mail["attach"], args.task) if mail.get("attach") else None

    if args.dry_run:
        print(json.dumps({"dryRun": True, "task": args.task,
                          "approvalOutcome": mail["outcome"]
                          or "(not yet approved)",
                          "wouldSend": bool(mail["outcome"] in APPROVED)
                          and not mail.get("approvalProblem")
                          and not sender_problem and not rent_landed,
                          "approvalProblem": mail.get("approvalProblem") or None,
                          "rentLanded": rent_landed or None,
                          "from": mail["from"] or "(worker default: kevinbrittain@gmail.com)",
                          "senderProblem": sender_problem or None,
                          "to": mail["to"], "cc": mail["cc"],
                          "subject": mail["subject"],
                          "attachment": ({"filename": attachment["filename"],
                                          "bytes": attachment["bytes"]}
                                         if attachment else None),
                          "spendLineRemoved": mail.get("spendRemoved") or None,
                          "bodyChars": len(mail["body"])}, indent=2))
        return

    if sender_problem:
        sys.exit(f"REFUSED: task {args.task} ({mail['taskName']}) — "
                 f"{sender_problem}")

    payload = {"to": ", ".join(mail["to"]),
               "subject": mail["subject"],
               "text": mail["body"]}
    if mail["cc"]:
        payload["cc"] = ", ".join(mail["cc"])
    if mail["from"]:
        payload["from"] = mail["from"]
    if attachment:
        payload["attachment"] = {k: attachment[k]
                                 for k in ("filename", "mimeType", "dataB64")}

    # Intent first. If this process dies after the worker accepts the message
    # but before the sent row lands, the next run still sees the task in the
    # ledger and refuses, rather than sending a second copy.
    ledger_append({"task": args.task, "ts": now_iso(), "event": "intent", "kind": "send",
                   "from": mail["from"] or PERSONAL_SENDER,
                   "to": mail["to"], "cc": mail["cc"],
                   "subject": mail["subject"], "bodyHash": body_hash(mail["body"])})

    try:
        result = worker_call(SEND_URL, payload)
    except SystemExit as exc:
        # worker_call exits on any failure. Say which, in the ledger, as the
        # mail-out does: a refusal before anything left is `failed` and may be
        # retried; anything else is `uncertain` and never is. Without this row
        # the intent stood alone and the task could never be sent again
        # (rec9IufIUW7DpxHZy, 23 Sep 2026).
        error = str(exc)[:300]
        ledger_append({"task": args.task, "ts": now_iso(), "kind": "send",
                       "event": "failed" if NOT_SENT_RE.search(error) else "uncertain",
                       "error": error})
        raise

    ledger_append({"task": args.task, "ts": now_iso(), "event": "sent", "kind": "send",
                   "from": mail["from"] or "(default)",
                   "to": mail["to"], "cc": mail["cc"],
                   "subject": mail["subject"], "bodyHash": body_hash(mail["body"]), "taskName": mail["taskName"],
                   "messageId": result.get("id"),
                   "threadId": result.get("threadId")})
    # The dated trail (Kevin, 8 Sep 2026): a send that only lives in a local
    # ledger is invisible on the next card, and a payment-plan draft followed
    # a restraint-order letter nobody could see had gone. One stamped line.
    try:
        stamp = datetime.now().strftime("%d %b %Y %H:%M")
        att = f" with {attachment['filename']}" if attachment else ""
        line = (f"[{stamp} — send-email] SENT: email to {', '.join(mail['to'])} "
                f"\"{mail['subject']}\"{att} (message {result.get('id') or '?'})")
        line += spend_audit_line(mail, stamp)
        live = get_task(args.task).get("fields", {}) or {}
        notes = (str(live.get(AF["notes"]) or "").rstrip() + "\n\n" + line).strip()[-90000:]
        api("PATCH", f"https://api.airtable.com/v0/{BASE_ID}/{TASKS}/{args.task}",
            {"fields": {AF["notes"]: notes}})
    except (SystemExit, Exception) as e:                     # noqa: BLE001
        print(f"WARNING: sent, but the SENT stamp could not be written: {e}", file=sys.stderr)
    # A late agent-managed rent's email goes to the letting agent, never the tenant (Kevin, 5 Oct 2026): said so.
    whom = "the letting agent" if str(mail.get("taskName") or "").startswith("AGENT RENT LATE: ") else "the tenant"
    noted, problem = note_tenancies(args.task, f"emailed {whom} ({', '.join(mail['to'])}): \"{mail['subject']}\"",
                                    mail["to"])
    if problem:
        print(f"WARNING: sent, but {problem}", file=sys.stderr)
    print(json.dumps({"sent": args.task, "to": mail["to"], "cc": mail["cc"],
                      "subject": mail["subject"],
                      "messageId": result.get("id"), "tenancyNoted": noted, "tenancyNoteProblem": problem or None}))


TENANT_EMAIL_NAME = "Email Address"        # Tenants: Email Address (fldybEduFY3DWWTfT), by NAME in a formula
TENANT_TENANCIES = "fldWijr5nOIcKJMP4"      # Tenants: Tenancies link
TENANCY_STATUS = "fldlh5JAeYW2Ei2e6"        # Tenancies: Tenancy Status (Live, Ended, ...)


def _all_rows(table, params):
    """Every row of a filtered read, following offset (a first page alone has cost this estate a month of a wrong score)."""
    rows, offset = [], None
    while True:
        q = dict(params, pageSize=100, returnFieldsByFieldId="true", **({"offset": offset} if offset else {}))
        page = api("GET", f"https://api.airtable.com/v0/{BASE_ID}/{table}?" + urllib.parse.urlencode(q, doseq=True))
        rows += page.get("records") or []
        offset = page.get("offset")
        if not offset:
            return rows


# The tenancies a reply may belong to: those an open rent lane task is chasing (agent-dispatch.py RENT_REPLY_FORMULA).
OPEN_RENT_TASKS = ("AND(OR(" + ", ".join(f"LEFT({{Task Name}}, {len(p)})='{p}'" for p in
                                          ("RENT LATE: ", "RENT PLAN: ", "RENT CAP: ", "RENT DETAILS: ", "AGENT RENT LATE: "))
                   + "), OR(AND(NOT({Status}='Completed'), NOT({Status}='Cancelled')), "
                   "IS_AFTER(LAST_MODIFIED_TIME(), DATEADD(TODAY(), -14, 'days'))))")


def reply_tenancy(addresses):
    """(the one tenancy a reply to `addresses` belongs to, or None; why not). A tenant's reply card is routed to the
    rent agent with no Tenancies link. Its tenancy is a LIVE tenancy of a tenant with that Email Address that an open
    rent lane task is chasing, and it must be exactly one: an address several tenants share, or a tenant with several
    chased tenancies, notes nothing rather than putting "we emailed you" on tenancies nobody chased (review, 5 Oct 2026)."""
    emails = sorted({str(a).strip().lower() for a in addresses or [] if "@" in str(a)})
    usable = [e for e in emails if "'" not in e and "\\" not in e]
    if not usable:
        return None, "its address cannot be looked up"
    tenants = _all_rows("tblX4elTuu01gwBYh", {"filterByFormula": "OR(" + ",".join(
        f"LOWER({{{TENANT_EMAIL_NAME}}})='{e}'" for e in usable) + ")", "fields[]": [TENANT_TENANCIES]})
    theirs = {t for r in tenants for t in ((r.get("fields") or {}).get(TENANT_TENANCIES) or [])
              if re.fullmatch(r"rec[A-Za-z0-9]{14}", t)}
    if not theirs:
        return None, "its address matches no tenant with a tenancy"
    chased = {t for r in _all_rows(TASKS, {"filterByFormula": OPEN_RENT_TASKS, "fields[]": [TASK_TENANCIES]})
              for t in ((r.get("fields") or {}).get(TASK_TENANCIES) or [])}
    candidates = sorted(theirs & chased)
    live = [r["id"] for r in _all_rows(TENANCIES_TABLE, {"filterByFormula": "OR(" + ",".join(
        f"RECORD_ID()='{t}'" for t in candidates) + ")", "fields[]": [TENANCY_STATUS]})
            if str((r.get("fields") or {}).get(TENANCY_STATUS) or "") == "Live"] if candidates else []
    if len(live) != 1:
        return None, f"its address matches {len(live)} live tenancies with an open rent task, not one"
    return live[0], ""


def note_tenancies(task_id, what, recipients=()):
    """One dated comment on each tenancy a sent rent lane card names (Kevin, 5 Oct 2026: "ensure the tenancy record
    is updated with all the actions"). A card that names none (a reply to a tenant) is matched by the address it
    went to. ([tenancy ids noted], problem or ""); any other card notes nothing. Each id is listed as its comment
    posts, so a partial failure says exactly which were written."""
    noted = []
    try:
        f = get_task(task_id).get("fields", {}) or {}
        holders = list(f.get(AF["sentForApprovalBy"]) or []) + list(f.get(AF["teamMember"]) or [])
        ids = tenancies_to_note(f.get(AF["name"]), f.get(AF["notes"]), holders, f.get(TASK_TENANCIES),
                                f.get(AF["agentOutput"]))
        if ids is None:
            return [], ""
        if not ids:
            found, why = reply_tenancy(recipients)
            if not found:
                return [], f"the card names no tenancy and {why}, so no tenancy comment was written"
            ids = [found]
        when = datetime.now().strftime("%d %b %Y %H:%M")
        for t in ids:
            api("POST", f"https://api.airtable.com/v0/{BASE_ID}/{TENANCIES_TABLE}/{t}/comments",
                {"text": tenancy_comment(when, what, task_id)})
            noted.append(t)
        return noted, ""
    except (SystemExit, Exception) as e:                     # noqa: BLE001 — the email went; said, never undone
        return noted, f"the tenancy comment could not be written: {str(e)[:200]}"


# ─── A MAIL-OUT: ONE CARD, ONE SEPARATE EMAIL PER ADDRESS (25 Sep 2026) ─
#
# The tenant-finding chain tells thirty council and charity contacts when a room
# opens. As thirty cards that is thirty approvals for one decision, and Kevin's
# queue is where work already waits; as one TO line it shows every contact to
# every other. So the approved card carries TO-EACH and this sends the SAME
# approved words to each address on its own. The ledger is written per address,
# before each send, so a run that dies half way resumes where it stopped and no
# address is ever sent a second copy.
MAILOUT_PAUSE_SECONDS = 1.0

# A refusal that proves nothing left: no Gmail consent (409), a rejected key or a
# Cloudflare block (403), a malformed request or a rate limit (400/404/422/429), Gmail
# refusing the message or a failed token refresh (a worker 500 that says so), or no
# network at all. Anything else (a bare 500, a timeout, a reset) may have happened AFTER
# Gmail accepted the message, so that address is never sent again: it is UNCERTAIN.
NOT_SENT_RE = re.compile(
    r"no Gmail consent|rejected the key|error 1010|worker (400|404|422|429)\b|"
    # The worker answers 500 with these words when Gmail refused the message or the
    # token could not be refreshed: in both cases nothing left (review, 25 Sep 2026).
    r"worker 500: .*(Gmail send failed|token|refresh)|"
    r"nodename nor servname|Name or service not known|Connection refused|"
    r"Network is unreachable|Temporary failure in name resolution", re.I)


def send_each(args, mail, sender_problem):
    plan = mailout_plan(args.task, mail)
    todo = plan["todo"]
    # The whole card is refused when any address is (see mailout_plan): nothing is half carried out.
    blocked = plan["problem"] or "; ".join(f"{a}: {why}" for a, why in plan["refused"].items())
    # M1: one plain line per address whose earlier email cannot be compared by body, on the dry run and
    # the real run alike (stderr, so the JSON on stdout stays one document).
    if not blocked:
        for line in plan["bodyNotCompared"].values():
            print(f"BODY NOT COMPARED: {line}", file=sys.stderr)
    if args.dry_run:
        print(json.dumps({"dryRun": True, "task": args.task, "mailOut": True,
                          "approvalOutcome": mail["outcome"] or "(not yet approved)",
                          "wouldSend": bool(mail["outcome"] in APPROVED)
                          and not mail.get("approvalProblem") and not sender_problem
                          and not blocked and bool(todo),
                          "approvalProblem": mail.get("approvalProblem") or None,
                          "from": mail["from"] or "(worker default: kevinbrittain@gmail.com)",
                          "senderProblem": sender_problem or None,
                          "subject": mail["subject"], "addresses": len(mail["toEach"]),
                          "alreadySent": sorted(plan["skipped"]),
                          "wouldSendTo": todo,
                          # A second email to an address this task already emailed (finding 1530).
                          "followUpTo": mail.get("followUpTo"),
                          "secondEmailTo": plan["again"],
                          "notSentAgain": plan["sameEmail"] or None,
                          "bodyNotCompared": sorted(plan["bodyNotCompared"]) or None,
                          "refused": blocked or None,
                          "bodyChars": len(mail["body"])}, indent=2))
        return
    if sender_problem:
        sys.exit(f"REFUSED: task {args.task} ({mail['taskName']}) — {sender_problem}")
    if blocked:
        sys.exit(f"REFUSED: task {args.task} mail-out: {blocked}. Nothing was sent to anyone.")
    if not todo:
        if plan["sameEmail"]:
            first = next(iter(plan["sameEmail"].items()))
            sys.exit(f"REFUSED: task {args.task} mail-out: every address already had this email "
                     f"(for example {first[0]}: {first[1]}).")
        sys.exit(f"REFUSED: task {args.task} mail-out already went to all "
                 f"{len(mail['toEach'])} addresses. Refusing to send it twice.")
    # Every per-address row carries the approval it was sent under and the body's fingerprint, so a
    # later approval can tell this email from a new one (finding 1530).
    tag = {"bodyHash": body_hash(mail["body"])}
    if mail.get("approvedAt"):
        tag["round"] = str(mail["approvedAt"])
    sent, error = [], ""
    for i, addr in enumerate(todo):
        if i:
            time.sleep(MAILOUT_PAUSE_SECONDS)
        if addr in plan["bodyNotCompared"]:
            tag_a = {**tag, "bodyCompared": False}     # M1: said on the row, so the gap is on the record
        else:
            tag_a = tag
        ledger_append({"task": args.task, "recipient": addr, "ts": now_iso(),
                       "event": "intent", "subject": mail["subject"], **tag_a})
        payload = {"to": addr, "subject": mail["subject"], "text": mail["body"]}
        if mail["from"]:
            payload["from"] = mail["from"]
        try:
            result = worker_call(SEND_URL, payload)
        except SystemExit as exc:
            # worker_call exits on any failure. Stop the run either way: the next
            # address would meet the same worker.
            error = str(exc)[:300]
            event = "failed" if NOT_SENT_RE.search(error) else "uncertain"
            ledger_append({"task": args.task, "recipient": addr, "ts": now_iso(),
                           "event": event, "error": error, **tag_a})
            break
        ledger_append({"task": args.task, "recipient": addr, "ts": now_iso(),
                       "event": "sent", "from": mail["from"] or "(default)",
                       "subject": mail["subject"], "taskName": mail["taskName"], **tag_a,
                       # The thread lets the tenant chain match a STOP sent from a colleague's
                       # address back to the address we emailed (25 Sep 2026).
                       "messageId": result.get("id"), "threadId": result.get("threadId")})
        sent.append(addr)
    now_done, now_retry, now_unsure = mailout_progress(args.task)
    # An address the plan skipped already had an email from this task, possibly a single send that
    # mailout_progress (mail-out rows only) cannot see: it is done, never a retry (S1).
    had = {a.lower() for a in plan["skipped"]}
    now_done, now_retry = now_done | had, now_retry - had
    wanted = {a.lower() for a in mail["toEach"]}
    finished = (wanted <= now_done) and not (wanted & now_retry)
    unsure = sorted(wanted & now_unsure)
    try:
        stamp = datetime.now().strftime("%d %b %Y %H:%M")
        # SENT only when every address is done: the tenant chain settles a card (and the
        # monitor calls it sent) on this word alone, so a half-finished run must not use it.
        word = "SENT" if finished else "PARTIAL"
        line = (f"[{stamp} — send-email] {word}: mail-out \"{mail['subject']}\" to "
                f"{len(sent)} address(es) this run, each separately "
                f"({len(wanted & now_done - now_retry)} of {len(wanted)} done)"
                + (f". UNCERTAIN (may or may not have arrived, never resent): {', '.join(unsure)}" if unsure else "")
                + (f". A second email from this task to {len(plan['again'])} address(es) Kevin approved at "
                   f"{mail.get('approvedAt')}" + (f" ({FOLLOW_UP_HEADER}: {mail['followUpTo']})"
                                                  if mail.get("followUpTo") else "") if plan["again"] else "")
                + (f". Not sent again, already had this email: {', '.join(plan['sameEmail'])}"
                   if plan["sameEmail"] else "")
                + (f". Body not compared with the earlier send (its ledger row predates fingerprints): "
                   f"{', '.join(plan['bodyNotCompared'])}" if plan["bodyNotCompared"] else "")
                + (f". STOPPED: {error}" if error else "."))
        line += spend_audit_line(mail, stamp)
        live = get_task(args.task).get("fields", {}) or {}
        notes = (str(live.get(AF["notes"]) or "").rstrip() + "\n\n" + line).strip()[-90000:]
        api("PATCH", f"https://api.airtable.com/v0/{BASE_ID}/{TASKS}/{args.task}",
            {"fields": {AF["notes"]: notes}})
    except (SystemExit, Exception) as e:                     # noqa: BLE001
        print(f"WARNING: sent, but the SENT stamp could not be written: {e}", file=sys.stderr)
    print(json.dumps({"sent": args.task, "mailOut": True, "sentThisRun": sent,
                      "finished": finished, "uncertain": unsure or None,
                      "addresses": len(mail["toEach"]),
                      "subject": mail["subject"], "error": error or None}))
    if error or not finished:
        sys.exit(1)


# ─── TELLING A TEAM MEMBER THEY NOW OWN SOMETHING (28 Aug 2026) ─────
#
# `agent-dispatch.py handover` has reassigned tasks since 25 Aug 2026 and has
# NEVER told the new owner. 47 tasks were sitting linked to Roy Lavin the day
# this was found, and not one email had gone to him. A comment in the code said
# the handover "DMs the new owner"; nothing in the code did.
#
# It did not matter much while every handover was Kevin typing one by hand. It
# matters completely now the property lane routes automatically: work would
# leave Kevin's queue, land on a name, and be seen by nobody. That is worse
# than clogging his queue — he would believe it was handled.
#
# Kevin's requirement, 28 Aug 2026, in his own words: "as long as he's got the
# information by our email as well, that's the most important thing." Roy is
# not on Operations Director yet and email is all he has.
#
# WHY THIS IS NOT `send`. That path carries an approval gate because it puts
# words in front of a creditor, a council or a prospect. This one tells a
# colleague what he now owns. Different act, different guard:
#
#   * The recipient MUST be one of the known team addresses. Not an allowlist
#     of domains — the literal set of people, read from agent-dispatch.py so
#     there is ONE roster and adding a person cannot be done here by accident.
#   * TIER-1 CONTENT IS REFUSED outright, even to a team member. The private
#     legal matter does not travel because the recipient is trusted.
#   * It never invents a recipient from the task. `--to` is checked against the
#     roster and nothing else is read.
TEAM_NOTIFY_SUBJECT = "Operations Director: a task is now yours"


def team_roster():
    """The HUMANS dict from agent-dispatch.py — the ONE roster.

    Imported rather than copied: a second list of who may be emailed is how an
    address gets added in one file and trusted in the other.
    """
    ad = dispatch_module()
    return ad.HUMANS, ad.TIER1_PATTERNS, ad.tier_match


_DISPATCH = {}


def dispatch_module():
    """agent-dispatch.py, loaded once: the roster and the Roy-request rule live there."""
    if "ad" not in _DISPATCH:
        spec = importlib.util.spec_from_file_location(
            "ad", os.path.join(os.path.dirname(os.path.abspath(__file__)),
                               "agent-dispatch.py"))
        ad = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(ad)
        _DISPATCH["ad"] = ad
    return _DISPATCH["ad"]


def _rent_rows(table, formula=None, fields=None, max_records=None):
    """The send's own paginated read for the rent check, through this file's `api` door. A reply with no
    records list is an error, never an empty table (CLAUDE.md): it reads as NOT CHECKED and refuses."""
    rows, offset = [], None
    while True:
        q = [("pageSize", "100"), ("returnFieldsByFieldId", "true")] + ([("filterByFormula", formula)] if formula else [])
        q += [("fields[]", f) for f in (fields or [])] + ([("offset", offset)] if offset else [])
        page = api("GET", f"https://api.airtable.com/v0/{BASE_ID}/{table}?" + urllib.parse.urlencode(q))
        if not isinstance(page, dict) or not isinstance(page.get("records"), list):
            raise RuntimeError(f"the read of {table} returned no records list")
        rows += page["records"]
        offset = page.get("offset")
        if not offset:
            return rows


def _rent_comments(tenancy_id):
    """One tenancy's comments, through this file's `api` door, for the nil statements a letting agent's email is read
    against (finding 1354). A reply with no comments list is an error, never "no comments"."""
    out, offset = [], None
    while True:
        q = [("pageSize", "100")] + ([("offset", offset)] if offset else [])
        page = api("GET", f"https://api.airtable.com/v0/{BASE_ID}/{TENANCIES_TABLE}/{tenancy_id}/comments?"
                   + urllib.parse.urlencode(q))
        if not isinstance(page, dict) or not isinstance(page.get("comments"), list):
            raise RuntimeError(f"the comments read for {tenancy_id} returned no comments list")
        out += page["comments"]
        offset = page.get("offset")
        if not offset:
            return out


# THE RENT IS READ AGAIN AT THE SEND (Kevin, 16 Nov 2026; cash-flow-voids lesson of 30 Oct 2026: a chase
# reached a tenant for rent Kevin had already seen arrive). agent-dispatch.py refuses a RENT LATE card when
# the bank shows the cycle's rent at SUBMIT (rent_paid_problem, PR 950), but Kevin approves hours or days
# later and the rent often lands in between: it arrives the night before (Thursday night carries Friday to
# Sunday), and the feed lags the bank. So the send reads it again, through the SAME function the card used
# (agent-dispatch.py rent_landed_state), and a late-rent message whose rent has landed is never sent. A bank
# that cannot be read refuses too: a late-rent message goes only on a fresh read. send-text.py, the same
# card's text, calls this function. It cannot see money the feed has not brought in yet. Back-test, read
# only: of the 4 keyed RENT LATE cards sent in the 30 days to 16 Nov 2026, 1 would have been refused at
# the send, the 30 Oct card itself (its rent is dated the day of the 14:33 send; whether the feed held it
# by then cannot be told from the record).
def _units(units):
    return "; ".join(f"{u['unit']} ({u['tenancy']})" + (f": {u['shown']}" if u.get("shown") else "") for u in units)


def agent_rent_landed_refusal(task_id, f):
    """'' or why an AGENT RENT LATE email to a letting agent must not go now (Kevin, 16 Nov 2026): every unit it
    names is read again, through agent-dispatch.py agent_rent_landed_state, by the same rules as RENT LATE."""
    landed = dispatch_module().agent_rent_landed_state(f.get(AF["name"], ""), f.get(AF["notes"], ""),
                                                       f.get(AF["description"], ""), records=_rent_rows,
                                                       comments=_rent_comments)
    state = landed.get("state")
    if state == "landed":
        return (f"every unit on this card has been paid since the card was made: {_units(landed['paid'])}. Nothing was "
                "sent: the letting agent has paid, so the chase is not owed (Kevin, 16 Nov 2026). Close the task naming "
                f"the payments: python3 scripts/agent-dispatch.py complete {task_id} --evidence \"rent arrived before the "
                "send: <each unit and payment>\"")
    if state == "partial":
        return (f"{len(landed['paid'])} unit(s) on this card have been paid since the card was made: {_units(landed['paid'])}. "
                f"Still unpaid: {_units(landed['unpaid'])}. Nothing was sent: the email would chase rent the letting agent "
                "has already paid. Rewrite the email for the unpaid units only and submit the card again with one "
                "--rent-received \"<tenancy id>: <payment id>\" per paid unit (stamped on Notes, so the send then checks "
                "only the units still chased); Kevin approves the new wording")
    if state == "unchecked":
        return (f"the bank could not be read again for this card's units ({landed.get('detail', '')}), so whether the "
                "rent has landed since the card was made is NOT CHECKED. Nothing was sent. Run the send again; a "
                "late-rent message goes only on a fresh read")
    if state == "nokey":
        return ("it is an AGENT RENT LATE card with no RENT AGENT KEY line, so code cannot tell which units and rent "
                "cycle to read the bank for: NOT CHECKED. Nothing was sent. The rent check writes one line per unit on "
                "every AGENT RENT LATE task it raises; record a TOOL wall naming the missing key lines rather than send "
                "without them")
    if state == "notenancy":
        return (f"the tenancy {landed.get('tenancy', '')} in a RENT AGENT KEY line is not in the Tenancies table, so its "
                "rent cannot be read: NOT CHECKED. Nothing was sent. Find the tenancy the chase is about; record a TOOL "
                "wall if the key is wrong")
    if state == "norent":
        return (f"tenancy {landed.get('tenancy', '')} has no rent on its record, so code cannot judge its owed cycle: "
                "NOT CHECKED. Nothing was sent. Put the rent on the tenancy record, then run the send again")
    return ""


def rent_landed_refusal(task_id, task_name, fields=None, created=None):
    """'' or why a rent chase email or text (RENT LATE, RENT ARREARS), or an AGENT RENT LATE email, must not go
    now. `fields` is the task as the send already read it, `created` its createdTime; with none, they are read
    here. An arrears card is weighed against the rents owed by the day it was made (review round 3, finding 1355)."""
    name = str(task_name or "")
    if fields is None:
        rec = get_task(task_id)
        fields = rec.get("fields", {}) or {}
        created = created if created is not None else rec.get("createdTime", "")
    f = fields
    if name.startswith("AGENT RENT LATE: "):
        return agent_rent_landed_refusal(task_id, f)
    # By its name OR its key line (review of finding 1355): send-text.py texts a card that carries the key, so the
    # bank is read for every such card, whatever its hand-typed name says.
    if not rent_chase_card(name, f.get(AF["notes"], ""), f.get(AF["description"], "")):
        return ""
    # The day the card Kevin approved was made: its last SUBMITTED stamp (submit weighs the rents owed as at that
    # day, so the two readings agree: review round 4), else the task's creation day, else today.
    stamps = list(dispatch_module().REST_CARD_STAMP_RE.finditer(str(f.get(AF["notes"]) or "")))
    try:
        if stamps:
            made = datetime.strptime(stamps[-1].group("day"), "%d %b %Y").date()
        else:
            from zoneinfo import ZoneInfo
            if created is None:
                created = get_task(task_id).get("createdTime", "")
            made = datetime.fromisoformat(str(created).replace("Z", "+00:00")).astimezone(ZoneInfo("Europe/London")).date()
    except (ValueError, TypeError):
        made = None                                           # no readable day: weighed as at today
    landed = dispatch_module().rent_landed_state(f.get(AF["name"], ""), f.get(AF["notes"], ""),
                                                 f.get(AF["description"], ""), records=_rent_rows, made=made)
    if landed.get("state") == "landed":
        return (f"{landed['detail']}. Nothing was sent: the rent landed after the card was made, so the chase is "
                f"not owed (Kevin, 16 Nov 2026). Close the task naming the payment: python3 scripts/agent-dispatch.py "
                f"complete {task_id} --evidence \"rent arrived before the send: {landed.get('shown', '')[:140]}\"")
    if landed.get("state") == "unchecked":
        return (f"the bank could not be read again for this tenancy ({landed.get('detail', '')}), so whether the rent "
                "has landed since the card was made is NOT CHECKED. Nothing was sent. Run the send again; a late-rent "
                "message goes only on a fresh read")
    # Running is not working (review of PR 959): a card the check cannot place is refused, never sent on a guess.
    if landed.get("state") == "nokey" and name.startswith("RENT ARREARS: "):
        # Nobody's code raises a RENT ARREARS card, so its key is written by whoever made it (finding 1355).
        return ("it is a RENT ARREARS card with no RENT CHECK KEY line, so code cannot tell which tenancy and rent "
                "cycle to read the bank for: NOT CHECKED. Nothing was sent. Add the key for the oldest unpaid rent it "
                f"chases, then run the send again: python3 scripts/agent-dispatch.py annotate {task_id} --note "
                f"\"RENT CHECK KEY: <tenancy id>:<that rent's due date, YYYY-MM-DD>:{RENT_ARREARS_STAGE}\"")
    if landed.get("state") == "nokey":
        return ("it is a RENT LATE card with no RENT CHECK KEY line, so code cannot tell which tenancy and rent cycle "
                "to read the bank for: NOT CHECKED. Nothing was sent. The rent check writes that line on every RENT LATE "
                "task it raises; record a TOOL wall naming the missing key line rather than send without it")
    if landed.get("state") == "notenancy":
        return (f"the tenancy {landed.get('tenancy', '')} in its RENT CHECK KEY is not in the Tenancies table, so the "
                "rent cannot be read: NOT CHECKED. Nothing was sent. Find the tenancy the chase is about; record a TOOL "
                "wall if the key is wrong")
    if landed.get("state") == "norent":
        return (f"tenancy {landed.get('tenancy', '')} has no rent on its record, so code cannot tell whether what landed "
                "covers it: NOT CHECKED. Nothing was sent. Put the rent on the tenancy record, then run the send again")
    return ""


def notify_due_again(task_id, days, now=None):
    """True when a REMINDER notify may go: the newest notify that went for this task is DAYS old or
    more, and nothing since is a send that was cut off (intent or uncertain may have gone, so it
    never sends twice). The Operations Manager's clock (7 Oct 2026) nudges Roy once a week on a
    physical task he has held seven days with no movement; without this the first handover's
    notify refused every later one for ever."""
    newest = sent = None
    try:
        with open(SENT_LEDGER) as fh:
            for line in fh:
                if not line.strip():
                    continue
                row = json.loads(line)
                if row.get("task") == task_id and not row.get("recipient") and ledger_kind(row) == "notify":
                    newest = row
                    if row.get("event") == "sent":
                        sent = row
    except FileNotFoundError:
        return False
    if sent is None or (newest or {}).get("event") in ("intent", "uncertain"):
        return False
    try:
        went = datetime.fromisoformat(str(sent.get("ts") or "").replace("Z", "+00:00"))
    except ValueError:
        return False
    if went.tzinfo is None:
        went = went.replace(tzinfo=timezone.utc)
    return ((now or datetime.now(timezone.utc)) - went).total_seconds() >= float(days) * 86400


def cmd_notify(args):
    """Tell a TEAM MEMBER a task is now theirs, with the work in the email (no login needed).
    Roy's goes to his own roster address FROM info@ (his reply comes back to info@ for Inbox
    Triage), subject "Assistant: a task is yours - <task>", with a "Ref: <task id>" line; anyone
    else's goes to their own address. Once per task through the send ledger, unless
    --again-after-days allows a reminder (notify_due_again)."""
    humans, tier1_patterns, tier_match = team_roster()
    to = (args.to or "").strip().lower()
    who = humans.get(to)
    if not who:
        sys.exit(f"REFUSED: {args.to} is not a team member. This command mails "
                 f"colleagues about work, never third parties.\n"
                 f"       Allowed: {', '.join(sorted(humans))}")

    rec = get_task(args.task)
    f = rec.get("fields", {})
    name = f.get(AF["name"], "") or "(untitled task)"
    desc = (f.get(AF["description"], "") or "").strip()
    notes = (f.get(AF["notes"], "") or "").strip()
    output = (f.get(AF["agentOutput"], "") or "").strip()
    # A trial task's draft is for Kevin alone: this mail carries the Agent Output to a colleague.
    trial = trial_problem(list(f.get(AF["sentForApprovalBy"]) or []) + list(f.get(AF["teamMember"]) or []), name, notes)
    if trial:
        sys.exit(f"REFUSED: task {args.task} is a trial task and is not mailed to anyone: {trial}.")

    hit = tier_match(tier1_patterns, name, desc, notes)
    if hit:
        sys.exit(f"REFUSED: {args.task} matches tier-1 ({hit!r}). Kevin's "
                 "private legal and financial matter is never emailed onward, "
                 "not even to the team.")

    # ROY'S TASK EMAILS GO TO HIS OWN GMAIL, FROM info@ (7 Oct 2026). From 24 Sep
    # they went TO info@ as one of his assistant's notes, on the ruling that he
    # works in info@. Since 2 Oct he has no door into info@ (brain Decisions
    # 2026-10-06), and the evidence on 7 Oct: all 30 "Assistant: a task is
    # yours" notes since 24 Sep sat in info@ and Roy replied to none (a Gmail
    # search for his address and "Ref: rec" returns 0). So the note now goes to
    # his roster address, sent from info@: his reply comes back to info@, where
    # Inbox Triage works it. Subject, Ref line and ledger row are unchanged.
    # (Before 24 Sep his task emails went to his Gmail promising "reply and it
    # will be logged" with nothing reading the replies; the Ref line and
    # triage now close that gap.)
    roy_addr = next((e for e, h in humans.items() if h.get("name") == "Roy Lavin"), "")
    to_roy = bool(roy_addr) and to == roy_addr
    # The point of the email is that Roy can ACT without the app. So it carries
    # the work, not a link to it: he has no login to follow.
    parts = [f"{who['name']},", "",
             "This has been passed to you in Operations Director. "
             "You do not need to log in — everything is below.", "",
             f"TASK: {name}"]
    if desc:
        parts += ["", "WHAT IT IS", desc]
    if output:
        parts += ["", "WHAT WE FOUND", output]
    if args.reason:
        parts += ["", f"WHY IT IS YOURS: {args.reason}"]
    if to_roy:
        parts += ["", "Reply to this email with what you have done, or \"done\" when it "
                  "is finished. The agents read your reply, and Kevin approves anything "
                  "that goes out.", "",
                  f"Ref: {args.task}", "Kevin"]
        deliver = {"to": roy_addr, "from": ROY_INBOX,
                   "subject": f"{ROY_NOTE_PREFIX} a task is yours - {name}"[:150]}
    else:
        parts += ["", "Reply to this email with what you have done and it will be "
                  "logged against the task.", "", "Kevin"]
        deliver = {"to": to, "subject": f"{TEAM_NOTIFY_SUBJECT}: {name}"}
    body = "\n".join(parts)

    if args.dry_run:
        print(json.dumps({"dryRun": True, "to": to, "name": who["name"],
                          "deliveredTo": deliver["to"], "subject": deliver["subject"],
                          "bodyChars": len(body), "tier1": False}, indent=2))
        return

    # Same ledger as `send`, so one task cannot be notified twice by two runs.
    prior = already_sent(args.task, "notify")
    again = getattr(args, "again_after_days", None)
    if prior and prior.get("event") != "notify-superseded" \
            and not (again and notify_due_again(args.task, again)):
        # `event` says which: `sent` went; `intent` or `uncertain` is a send that was cut off and
        # may never have left, which the caller must be able to tell from "already emailed".
        went = prior.get("event") == "sent"
        print(json.dumps({"skipped": args.task, "event": prior.get("event"),
                          "why": ("already emailed at %s" if went else
                                  "an earlier send was cut off at %s and may not have gone; never sent twice")
                                 % prior.get("ts")}))
        return

    ledger_append({"task": args.task, "ts": now_iso(), "event": "intent", "kind": "notify",
                   "to": [deliver["to"]], "cc": [], "subject": deliver["subject"]})
    try:
        result = worker_call(SEND_URL, {**deliver, "text": body})
    except SystemExit as exc:
        # As `send` does (rec9IufIUW7DpxHZy, 23 Sep 2026): a refusal before anything left is
        # `failed` and the next call may try again; anything else is `uncertain` and never is.
        # Without this row the intent stood alone, every later call said "already emailed" and
        # the colleague was never told (independent review, 2 Oct 2026).
        error = str(exc)[:300]
        ledger_append({"task": args.task, "ts": now_iso(), "kind": "notify",
                       "event": "failed" if NOT_SENT_RE.search(error) else "uncertain",
                       "error": error})
        raise
    ledger_append({"task": args.task, "ts": now_iso(), "event": "sent", "kind": "notify",
                   "from": deliver.get("from", "(default)"), "to": [deliver["to"]], "cc": [],
                   "subject": deliver["subject"], "taskName": name,
                   "messageId": result.get("id")})
    print(json.dumps({"notified": args.task, "to": deliver["to"], "name": who["name"],
                      "messageId": result.get("id")}))


# ─── NOTES TO ROY ABOUT HIS OWN REQUESTS (Roy's assistant, 24 Sep 2026) ──
#
# Roy forwards a message from info@agilelets.co.uk to itself and
# scripts/roy-assistant.py tells him, by email to that same inbox, what became
# of it: got it, the answer, with Kevin, sent, not sent. Those words are built
# by roy-assistant.py, so this path takes a body — and is safe to, because it
# can only ever reach OUR OWN mailboxes:
#
#   * the recipient is info@agilelets.co.uk — nothing else, whatever is asked
#     (the "forward from info@" nudge to his own Gmail was retired on 6 Oct
#     2026: he cannot send as info@, and triage already works his Gmail mail);
#   * the task must be a Roy request (ROY: name + the roy-assistant stamp);
#   * tier-1 content never travels: a tier-1 request gets the fixed private
#     line and nothing from the task;
#   * one note per (task, kind), in its OWN ledger, because the sent ledger is
#     keyed by task alone and `send` would refuse the approved reply after it.
# The subject always opens ROY_NOTE_PREFIX, which is how roy-assistant.py
# knows its own mail in info@'s Sent folder and never takes it for a request.
ROY_INBOX = PROPERTY_SENDER
ROY_NOTE_PREFIX = "Assistant:"
ROY_NOTE_KINDS = ("got-it", "answer", "with-kevin", "sent", "not-sent", "closed",
                  "private")
ROY_NOTE_LEDGER = os.path.join(STATE_DIR, "roy-notes.jsonl")
ROY_PRIVATE_SUBJECT = ROY_NOTE_PREFIX + " with Kevin"
ROY_PRIVATE_BODY = ("Roy,\n\nKevin is dealing with this one himself. Nothing more is "
                    "needed from you.\n\nRoy's assistant")


def roy_note_sent(task_id, kind):
    try:
        with open(ROY_NOTE_LEDGER) as fh:
            for line in fh:
                row = json.loads(line) if line.strip() else {}
                if (row.get("event") == "sent" and row.get("task") == task_id
                        and row.get("kind") == kind):
                    return row
    except FileNotFoundError:
        return None
    return None


def send_roy_note(task_id, kind, subject, body, to=ROY_INBOX, dry_run=False):
    """Send one note to Roy about his own request. Returns a result dict; a
    refusal raises SystemExit with the reason, like every gate here."""
    _, tier1_patterns, tier_match = team_roster()
    to = (to or "").strip().lower()
    if to != ROY_INBOX:
        sys.exit(f"REFUSED: a note to Roy goes to {ROY_INBOX}, never {to or '(nobody)'}.")
    if kind not in ROY_NOTE_KINDS:
        sys.exit(f"REFUSED: unknown note kind {kind!r}")
    rec = get_task(task_id)
    f = rec.get("fields", {}) or {}
    name = f.get(AF["name"], "") or ""
    notes = f.get(AF["notes"], "") or ""
    if not dispatch_module().is_roy_request(name, notes):
        sys.exit(f"REFUSED: {task_id} is not a request Roy sent through info@.")
    hit = tier_match(tier1_patterns, name, f.get(AF["description"], "") or "", notes)
    if hit and kind != "private":
        sys.exit(f"REFUSED: {task_id} matches tier-1 ({hit!r}); only the fixed "
                 "private line may go to Roy.")
    if kind == "private":
        subject, body = ROY_PRIVATE_SUBJECT, ROY_PRIVATE_BODY
    subject = (subject or "").replace("\n", " ").strip()
    if not subject.startswith(ROY_NOTE_PREFIX):
        sys.exit(f"REFUSED: a note to Roy opens its subject with {ROY_NOTE_PREFIX!r}, so "
                 "roy-assistant.py never mistakes it for a new request.")
    if not (body or "").strip():
        sys.exit("REFUSED: empty note")
    key = task_id
    prior = roy_note_sent(key, kind)
    if prior:
        return {"skipped": key, "kind": kind, "why": f"already sent at {prior.get('ts')}"}
    if dry_run:
        return {"dryRun": True, "task": key, "kind": kind, "to": to, "subject": subject,
                "bodyChars": len(body)}
    os.makedirs(STATE_DIR, exist_ok=True)
    with open(ROY_NOTE_LEDGER, "a") as fh:
        fh.write(json.dumps({"task": key, "kind": kind, "ts": now_iso(),
                             "event": "intent", "to": to}) + "\n")
    result = worker_call(SEND_URL, {"to": to, "from": ROY_INBOX,
                                    "subject": subject, "text": body})
    with open(ROY_NOTE_LEDGER, "a") as fh:
        fh.write(json.dumps({"task": key, "kind": kind, "ts": now_iso(), "event": "sent",
                             "to": to, "messageId": result.get("id")}) + "\n")
    return {"noted": key, "kind": kind, "to": to, "messageId": result.get("id")}


def cmd_roy_note(args):
    body = sys.stdin.read()
    print(json.dumps(send_roy_note(args.task, args.kind, args.subject, body,
                                   to=args.to or ROY_INBOX, dry_run=args.dry_run)))


# ─── ONE APPROVED QUESTION TO THE HEAD OF PROPERTY (finding 20261202-agent-dispatch-1535) ──────
# Kevin approved a sourcing card whose plan was: the robot emails the head of property one question,
# then fills the basket. No door took it: `roy-note` reaches only info@ and only for a request he
# sent through info@ (he now writes from his own address, which arrives as SOURCING or INBOUND), `send`
# carries only a Correspondence card, and `notify` says a task is his, which this is not.
#
# `team-question TASKID` is that door and nothing wider:
#   * the recipient is the head of property's roster address (agent-dispatch.py ROY_EMAIL, the one
#     roster), sent from info@ so his reply comes back to the inbox triage reads. There is no --to,
#     no --subject and no body on STDIN: nothing an agent types can reach anyone else or add words;
#   * the words are ONE line of the approved card, written exactly as
#         The question the robot emails <his first name> ...: "<the question>"
#     above the closing line, and the closing line Kevin read first must say the robot emails him.
#     Only the quoted text goes, verbatim, with "Agile Lets" and a "Ref: <task id>" line under it;
#   * the same approval marks every send needs (approval_evidence), an approved outcome, and the card
#     Kevin approved, or that card with his minor edit applied by `revise` (approved_card_problem): a
#     minor-edits approval with words of his and no revise is refused;
#   * exactly one closing line, one question line (any line naming a question, in any case, counts), the
#     TRACK RECORD block never read for it, and no control or separator character in the question;
#   * never tier-1 by the dispatcher's own answer (task_tier1: the patterns and the creditor lane), never
#     the banner, never HMRC words, never a trial card; the refusal names the class, not the words;
#   * once per task, in the send ledger as kind "question": a send cut off mid-way is never retried.
QUESTION_KIND = "question"
QUESTION_LEAD = "The question the robot emails "
QUESTION_MAX = 1500
# Stricter than the dispatcher's tier-1 answer on this one door (PR 1073 review, M3): the HMRC matter is
# private too, and its words never reach the team through a question.
# HMRC however it is written (attack round 2, R4): H.M.R.C., HM Revenue, His or Her Majesty's Revenue, Revenue
# and Customs, Revenue & Customs, any case and spacing.
TEAM_QUESTION_REFUSE_RE = re.compile(
    r"\bH[\s.]*M[\s.]*R[\s.]*C\b"
    r"|\bH[\s.]*M[\s.]*Revenue\b"
    r"|\b(?:His|Her)\s+Majesty['’]?s?\s+Revenue\b"
    r"|\bRevenue\s*(?:and|&|\+)\s*Customs\b", re.I)


def team_question(task_id, dry_run=False):
    """The approved question on `task_id`, sent to the head of property, or SystemExit with the reason."""
    ad = dispatch_module()
    to = str(getattr(ad, "ROY_EMAIL", "") or "").strip().lower()
    who = (ad.HUMANS.get(to) or {}).get("name", "")
    first = who.split()[0] if who.split() else ""
    if not to or not first:
        sys.exit("REFUSED: the head of property is not on the team roster (agent-dispatch.py HUMANS), so "
                 "there is nobody this command may write to.")
    rec = get_task(task_id)
    f = rec.get("fields", {}) or {}
    name = f.get(AF["name"], "") or "(untitled task)"
    notes = f.get(AF["notes"], "") or ""
    output = str(f.get(AF["agentOutput"], "") or "").replace("\r\n", "\n").replace("\r", "\n")
    outcome = sel(f.get(AF["approvalOutcome"]))
    if outcome not in APPROVED:
        sys.exit(f"REFUSED: task {task_id} is not approved (Approval Outcome = {outcome or '(empty)'}). "
                 "Nothing goes until Kevin approves the card.")
    evidence = approval_evidence_problem(f, rec.get("createdTime", ""))
    if evidence:
        sys.exit(f"REFUSED: task {task_id} reads {outcome!r}, but {evidence}.")
    trial = trial_problem(list(f.get(AF["sentForApprovalBy"]) or []) + list(f.get(AF["teamMember"]) or []),
                          name, notes, f.get(AF["approvedAt"]) or "")
    if trial or TRIAL_STAMP in notes:
        sys.exit(f"REFUSED: task {task_id} is a trial card and is never sent: {trial or TRIAL_STAMP}.")
    # TIER 1, BY THE DISPATCHER'S OWN ANSWER (PR 1073 review, M3, S4): a tier-1 pattern or the creditor
    # lane (agent-dispatch.py task_tier1), the banner on the card, and on this door HMRC as well. The
    # refusal names the class of reason only, never the words that matched.
    _, tier1_patterns, tier_match = team_roster()
    desc = f.get(AF["description"], "") or ""
    if (ad.task_tier1(name, desc, notes) or tier_match(tier1_patterns, output)
            or ad.creditor_match(output) or TIER1_LEFT_RE.search(output)
            or TEAM_QUESTION_REFUSE_RE.search(" ".join((name, desc, notes, output)))):
        sys.exit(f"REFUSED: {task_id} is tier-1 work (the private legal and financial matter, a creditor or "
                 "HMRC). It is never emailed onward, not even to the team.")
    # The TRACK RECORD block (its heading and every line up to the next blank line) is history written for
    # Kevin, never the card's own ask, so a question quoted there is not looked at (PR 1073 review, S3).
    lines, kept, in_record = output.split("\n"), [], False
    for ln in lines:
        if TRACK_RECORD_LINE_RE.match(ln):
            in_record = True
            continue
        if in_record and not ln.strip():
            in_record = False
        if not in_record:
            kept.append(ln)
    card_text = "\n".join(kept)
    marks = list(CARRY_OUT_RE.finditer(card_text))
    if len(marks) != 1:
        sys.exit(f"REFUSED: task {task_id} has {len(marks)} 'Carrying this out will involve:' lines; a card has "
                 "exactly one, so what Kevin read first cannot be told.")
    above = card_text[:marks[0].start()]
    closing = card_text[marks[0].end():]
    line_re = re.compile(r"^" + re.escape(QUESTION_LEAD) + re.escape(first)
                         + r"\b[^\"“”\n:]*:[ \t]*[\"“]([^\"“”\n]+)[\"”][ \t]*$")
    # Every line naming a question to anyone, in any case and anywhere on the card, counts: one, or refused.
    leads = [ln for ln in card_text.split("\n") if QUESTION_LEAD.strip().lower() in ln.lower()]
    found = [m.group(1).strip() for m in (line_re.match(ln) for ln in above.split("\n")) if m]
    if len(found) == 1 and len(leads) != 1:
        found = found + ["(another line naming a question)"]
    if len(leads) != 1 or len(found) != 1:
        sys.exit(f"REFUSED: task {task_id} has {len(leads)} lines opening {QUESTION_LEAD!r} above the closing "
                 f"line and {len(found)} written exactly as '{QUESTION_LEAD}{first} ...: \"<the question>\"' "
                 "(one line, the question in double quotes and nothing after them). There must be exactly one, "
                 "on the card Kevin approved: no line to send." if not found else
                 f"REFUSED: task {task_id} has {len(found)} lines that each name a question; a card asks one, "
                 f"so the approved question cannot be told (found {len(leads)} lines opening {QUESTION_LEAD!r}).")
    question = found[0]
    if len(question) > QUESTION_MAX:
        sys.exit(f"REFUSED: the question on {task_id} is {len(question)} characters; the most is {QUESTION_MAX}.")
    if not re.search(r"\bemails?\s+" + re.escape(first) + r"\b", closing, re.I):
        sys.exit(f"REFUSED: the closing line of {task_id} ('Carrying this out will involve:') does not say the robot "
                 f"emails {first}, so Kevin did not approve this email when he read it.")
    # No control or separator character: a line or paragraph separator, a vertical tab or a form feed would
    # read as a new line in the email and smuggle words past the one-line rule (PR 1073 review, S2).
    # Cf too (attack round 2, R5): zero-width characters and direction overrides hide or reorder words.
    bad = next((ch for ch in question if unicodedata.category(ch) in ("Cc", "Cf", "Zl", "Zp")), None)
    if bad is not None:
        sys.exit(f"REFUSED: the question on {task_id} holds a control, format or separator character (U+{ord(bad):04X}); "
                 "a question is one plain line.")
    gap = placeholder_problem(question, "the question")
    if gap:
        sys.exit(f"REFUSED: {gap}")
    card = approved_card_problem(task_id, f)
    if card:
        sys.exit(f"REFUSED: task {task_id}: {card}.")
    subject = f"{ROY_NOTE_PREFIX} a question - {name}".replace("\n", " ")[:150]
    body = f"{question}\n\nAgile Lets\n\nRef: {task_id}"
    if dry_run:
        return {"dryRun": True, "task": task_id, "to": to, "from": PROPERTY_SENDER, "subject": subject,
                "question": question, "bodyChars": len(body)}
    prior = already_sent(task_id, QUESTION_KIND)
    if prior:
        sys.exit(f"REFUSED: the question on {task_id} was already "
                 + ("sent at %s" % prior.get("ts") if prior.get("event") == "sent" else
                    "being sent at %s and was cut off, so it may have gone: check the info@ Sent folder, never "
                    "send it twice" % prior.get("ts")) + ".")
    ledger_append({"task": task_id, "ts": now_iso(), "event": "intent", "kind": QUESTION_KIND,
                   "from": PROPERTY_SENDER, "to": [to], "cc": [], "subject": subject, "bodyHash": body_hash(body)})
    try:
        result = worker_call(SEND_URL, {"to": to, "from": PROPERTY_SENDER, "subject": subject, "text": body})
    except SystemExit as exc:
        error = str(exc)[:300]
        ledger_append({"task": task_id, "ts": now_iso(), "kind": QUESTION_KIND,
                       "event": "failed" if NOT_SENT_RE.search(error) else "uncertain", "error": error})
        raise
    ledger_append({"task": task_id, "ts": now_iso(), "event": "sent", "kind": QUESTION_KIND,
                   "from": PROPERTY_SENDER, "to": [to], "cc": [], "subject": subject, "bodyHash": body_hash(body),
                   "taskName": name, "messageId": result.get("id"), "threadId": result.get("threadId")})
    try:
        stamp = datetime.now().strftime("%d %b %Y %H:%M")
        live = get_task(task_id).get("fields", {}) or {}
        line = (f"[{stamp} — send-email] SENT: the approved question to the head of property ({to}) "
                f"\"{subject}\" (message {result.get('id') or '?'})")
        new_notes = (str(live.get(AF["notes"]) or "").rstrip() + "\n\n" + line).strip()[-90000:]
        api("PATCH", f"https://api.airtable.com/v0/{BASE_ID}/{TASKS}/{task_id}", {"fields": {AF["notes"]: new_notes}})
    except (SystemExit, Exception) as e:                     # noqa: BLE001 — the email went; said, never undone
        print(f"WARNING: sent, but the SENT stamp could not be written: {e}", file=sys.stderr)
    return {"sent": task_id, "kind": QUESTION_KIND, "to": to, "messageId": result.get("id")}


def cmd_team_question(args):
    # The task's send lock, as `send` holds it: two runs at once can never both pass the ledger check.
    lock = send_lock(args.task) if not args.dry_run else None
    try:
        print(json.dumps(team_question(args.task, dry_run=args.dry_run), indent=2))
    finally:
        if lock:
            lock.close()


# ---------------------------------------------------------------------------
# SELF-NOTE (Kevin, 28 Sep 2026): a personal job's report to Kevin himself.
#
# The UK gigs check (scripts/uk-gigs.py) emails Kevin new UK dates for the
# artists in his Apple Music library. That is no approved Correspondence task,
# so `send` cannot carry it, and it must not become a second road to the Gmail
# worker that could mail anyone. So this mode reaches one address, whatever is
# asked:
#   * the recipient is SELF_ADDRESS and nothing else; there is no --to;
#   * the subject opens with a registered prefix (SELF_NOTE_PREFIXES), so a new
#     job that wants to email Kevin is a reviewed code change, never a flag;
#   * one note per --key, in its OWN ledger. A send that died between intent
#     and sent is refused rather than risk a second copy; a send the worker
#     refused is marked failed and may be tried again.
SELF_ADDRESS = PERSONAL_SENDER     # the one definition, in agent_email_format.py
SELF_NOTE_PREFIXES = ("UK gigs:",)
SELF_NOTE_LEDGER = os.path.join(STATE_DIR, "self-notes.jsonl")


def self_note_state(key):
    """The last event for this key in the self-note ledger: sent, intent, failed or None."""
    last = None
    try:
        with open(SELF_NOTE_LEDGER) as fh:
            for line in fh:
                row = json.loads(line) if line.strip() else {}
                if row.get("key") == key:
                    last = row
    except FileNotFoundError:
        return None
    return last


def send_self_note(key, subject, body, dry_run=False):
    subject = (subject or "").replace("\n", " ").strip()
    if not subject.startswith(SELF_NOTE_PREFIXES):
        sys.exit(f"REFUSED: a self-note subject opens with one of {SELF_NOTE_PREFIXES}; "
                 "register a new job's prefix in SELF_NOTE_PREFIXES.")
    key = (key or "").strip()
    if not key:
        sys.exit("REFUSED: a self-note needs a --key, so a rerun cannot send it twice")
    if not (body or "").strip():
        sys.exit("REFUSED: empty note")
    prior = self_note_state(key)
    if prior and prior.get("event") == "sent":
        return {"skipped": key, "why": f"already sent at {prior.get('ts')}"}
    if prior and prior.get("event") == "intent":
        sys.exit(f"REFUSED: {key} was being sent at {prior.get('ts')} and never finished. "
                 f"Check {SELF_ADDRESS}'s inbox before sending it again.")
    if dry_run:
        return {"dryRun": True, "key": key, "to": SELF_ADDRESS, "subject": subject,
                "bodyChars": len(body)}
    os.makedirs(os.path.dirname(SELF_NOTE_LEDGER), exist_ok=True)

    def note(event, **extra):
        with open(SELF_NOTE_LEDGER, "a") as fh:
            fh.write(json.dumps({"key": key, "ts": now_iso(), "event": event,
                                 "to": SELF_ADDRESS, **extra}) + "\n")

    note("intent", subject=subject)
    try:
        result = worker_call(SEND_URL, {"to": SELF_ADDRESS, "from": SELF_ADDRESS,
                                        "subject": subject, "text": body})
    except SystemExit as e:
        # worker_call exits only once the worker has answered with a refusal or
        # could not be reached, so nothing went out: record it and let it retry.
        note("failed", why=str(e.code)[:300])
        raise
    note("sent", messageId=result.get("id"))
    return {"sent": key, "to": SELF_ADDRESS, "messageId": result.get("id")}


def cmd_self_note(args):
    body = sys.stdin.read()
    print(json.dumps(send_self_note(args.key, args.subject, body, dry_run=args.dry_run)))


def cmd_selftest(args):
    """Offline checks of the parser — the part a bug would turn into a wrong
    recipient. No network, no Airtable, safe anywhere."""
    cases = []

    def refuses(name, output):
        try:
            parse_output(output, "selftest")
        except SystemExit:
            cases.append((name, True))
        else:
            cases.append((name, False))

    good = parse_output(
        "TO: a@b.com, c@d.com\nCC: e@f.com\nSUBJECT: Hi £100\n---\nBody line.",
        "selftest")
    cases.append(("parses TO list", good["to"] == ["a@b.com", "c@d.com"]))
    cases.append(("parses CC", good["cc"] == ["e@f.com"]))
    cases.append(("keeps £ in subject", good["subject"] == "Hi £100"))
    cases.append(("body extracted", good["body"] == "Body line."))
    refuses("refuses missing ---", "TO: a@b.com\nSUBJECT: x\nbody")
    # Rule sends (17 Sep 2026): each condition that must keep an email on a card.
    from agent_email_format import REDIRECT_BODY, RULE_STAMP
    red_task = {"inboundSender": "Jane Cole <jane@example.com>",
                "notes": RULE_STAMP + ": redirect", "taskType": "Correspondence"}
    red = {"to": ["jane@example.com"], "cc": [], "from": "kevinbrittain@gmail.com",
           "subject": "Re: tap", "body": REDIRECT_BODY, "attach": None}
    cases.append(("rule: redirect qualifies", rule_send_problem("redirect", red, red_task) == ""))
    cases.append(("rule: redirect needs the submit stamp",
                  rule_send_problem("redirect", red, {**red_task, "notes": ""}) != ""))
    cases.append(("rule: redirect only to the inbound sender",
                  rule_send_problem("redirect", {**red, "to": ["other@example.com"]}, red_task) != ""))
    cases.append(("rule: redirect body is fixed",
                  rule_send_problem("redirect", {**red, "body": REDIRECT_BODY + " Also pay us."}, red_task) != ""))
    cases.append(("rule: redirect never from info@",
                  rule_send_problem("redirect", {**red, "from": "info@agilelets.co.uk"}, red_task) != ""))
    q_task = {"name": "COMPLIANCE: EICR renewal due 2026-10-14 - 5 Dalham Place",
              "notes": "COVERAGE CHECKED: CB9\n" + RULE_STAMP + ": quote-request",
              "taskType": "Correspondence"}
    q = {"to": ["jobs@spark.example"], "cc": [], "from": "info@agilelets.co.uk",
         "subject": "EICR quote request - 5 Dalham Place, CB9 0AL",
         "body": "Hello,\n\nCould you quote for an EICR at 5 Dalham Place?\n\nKind regards,\nAgile Lets",
         "attach": None}
    cases.append(("rule: quote request qualifies", rule_send_problem("quote-request", q, q_task) == ""))
    cases.append(("rule: quote needs the coverage check",
                  rule_send_problem("quote-request", q, {**q_task, "notes": RULE_STAMP + ": quote-request"}) != ""))
    cases.append(("rule: quote never with an attachment",
                  rule_send_problem("quote-request", {**q, "attach": "/tmp/x.pdf"}, q_task) != ""))
    cases.append(("rule: quote to at most three",
                  rule_send_problem("quote-request", {**q, "to": ["a@x.com", "b@x.com", "c@x.com", "d@x.com"]}, q_task) != ""))
    cases.append(("rule: quote commits to nothing",
                  rule_send_problem("quote-request", {**q, "body": q["body"] + "\nPlease book it in."}, q_task) != ""))
    cases.append(("rule: quote signed Agile Lets (Kevin, 26 Nov 2026)",
                  rule_send_problem("quote-request", {**q, "body": "Could you quote?\nKevin"}, q_task) != ""))
    cases.append(("rule: quote in the head of property's name refused (Kevin, 26 Nov 2026)",
                  rule_send_problem("quote-request", {**q, "body": q["body"].replace(
                      "Kind regards,\nAgile Lets", "Kind regards,\nRoy Lavin\nAgile Lets")}, q_task) != ""))
    cases.append(("rule: quote never to our own address",
                  rule_send_problem("quote-request", {**q, "to": ["kevin@runpreneur.org.uk"]}, q_task) != ""))
    from agent_email_format import ROOM_ENQUIRY_BODY, room_enquirer_verified
    relay = "fixture-thread-1@user.openrent.com"
    r_task = {"name": "INBOUND: room enquiry on OpenRent", "notes": RULE_STAMP + ": room-enquiry",
              "description": "Advert: room at 6 Chedburgh Place. Is it available?",
              "inboundSender": f"Sam <{relay}>", "taskType": "Correspondence"}
    r = {"to": [relay], "cc": [], "from": "info@agilelets.co.uk", "subject": "Re: Room enquiry",
         "body": ROOM_ENQUIRY_BODY, "attach": None}

    def room(mail=None, task=None):
        return room_enquiry_send_problem({**r, **(mail or {})}, {**r_task, **(task or {})},
                                         search=lambda q: {"messages": []})
    cases.append(("rule: room enquiry qualifies", room() == ""))
    cases.append(("rule: room enquiry body one word off refused",
                  room({"body": ROOM_ENQUIRY_BODY.replace("two-minute", "short")}) != ""))
    cases.append(("rule: room enquiry only from info@", room({"from": "kevinbrittain@gmail.com"}) != ""))
    cases.append(("rule: room enquiry needs the task name", room(task={"name": "INBOUND: a question about a room"}) != ""))
    cases.append(("rule: room enquiry to one person", room({"to": [relay, "two@example.com"]}) != ""))
    cases.append(("rule: room enquiry never to our own address",
                  room({"to": ["info@agilelets.co.uk"]}, {"inboundSender": "info@agilelets.co.uk"}) != ""))
    cases.append(("rule: room enquiry with a second enquirer refused",
                  room(task={"description": r_task["description"] + " And fixture-thread-2@user.openrent.com"})
                  == "more than one person on this task"))
    cases.append(("rule: room enquiry must name Chedburgh, the fixed reply itself not counted",
                  "does not name Chedburgh" in room(task={"description": "A room. " + ROOM_ENQUIRY_BODY})))

    def broken(q):
        raise RuntimeError("HTTP 503")
    dss = ({**r, "to": ["sam@example.com"]}, {**r_task, "name": "INBOUND: room enquiry on Dssmove",
                                              "description": r_task["description"] + " Email: sam@example.com",
                                              "inboundSender": "noreply@dssmove.co.uk"})
    cases.append(("rule: room enquiry with the mailbox check failing is NOT CHECKED",
                  room_enquiry_send_problem(*dss, search=broken).startswith("NOT CHECKED")
                  and room_enquirer_verified("sam@example.com", lambda q: {"error": "x"}) is False))
    cases.append(("rule: unknown rule refused", rule_send_problem("anything", q, q_task) != ""))
    refuses("refuses BCC", "TO: a@b.com\nBCC: x@y.com\nSUBJECT: x\n---\nb")
    refuses("refuses bad address", "TO: not-an-email\nSUBJECT: x\n---\nb")
    refuses("refuses no TO", "SUBJECT: x\n---\nb")
    refuses("refuses empty body", "TO: a@b.com\nSUBJECT: x\n---\n")
    withfrom = parse_output(
        "TO: a@b.com\nFROM: me@mine.com\nSUBJECT: x\n---\nb", "selftest")
    cases.append(("parses FROM", withfrom["from"] == "me@mine.com"))
    cases.append(("FROM defaults to None", good["from"] is None))
    refuses("refuses bad FROM", "TO: a@b.com\nFROM: nonsense\nSUBJECT: x\n---\nb")
    refuses("refuses two FROMs",
            "TO: a@b.com\nFROM: a@a.com, b@b.com\nSUBJECT: x\n---\nb")

    # A tier-1 task carries agent-dispatch.py's banner above the headers. Before
    # 11 Aug 2026 that banner was read as a header with an empty key, so every
    # tier-1 Correspondence task failed here AFTER Kevin had approved it.
    from agent_email_format import TIER1_BANNER
    plain = "TO: a@b.com\nSUBJECT: x\n---\nBody line."
    tier1 = parse_output(TIER1_BANNER + "\n\n" + plain, "selftest")
    cases.append(("tier-1 banner stripped", tier1 == parse_output(plain, "selftest")))
    cases.append(("banner not left in body", TIER1_BANNER not in tier1["body"]))

    # The mandatory closing line agent-dispatch.py requires on every submit is a
    # note to Kevin about the action, not a sentence in the letter. Until 19 Aug
    # 2026 it was not stripped, so the only route to sending five approved
    # creditor and Companies House emails would have posted
    # '**Carrying this out will involve:** sending the email above ...' to the
    # recipient (finding 20260819-agent-dispatch-237).
    from agent_email_format import CARRY_OUT_MARKER
    closed = parse_output(
        plain + "\n\n" + CARRY_OUT_MARKER
        + " sending the email above to Companies House from Kevin's Gmail.",
        "selftest")
    cases.append(("closing carry-out line stripped",
                  "arrying this out" not in closed["body"]))
    cases.append(("body otherwise unchanged by the strip",
                  closed["body"] == parse_output(plain, "selftest")["body"]))
    fenced = parse_output(
        plain + "\n\n---\n\n" + CARRY_OUT_MARKER + " sending it.", "selftest")
    cases.append(("rule fencing the note goes with it",
                  fenced["body"] == parse_output(plain, "selftest")["body"]))
    mid = parse_output(
        "TO: a@b.com\nSUBJECT: x\n---\nCarrying this out will involve: "
        + ("word " * 120) + "\n\nRegards", "selftest")
    cases.append(("a mid-body mention is left alone",
                  "arrying this out" in mid["body"]))
    refuses("refuses a body that is only the closing line",
            "TO: a@b.com\nSUBJECT: x\n---\n" + CARRY_OUT_MARKER + " sending it.")

    # Sender identity (finding 20260812-ceo-huddle-094). The warm-lane copy is
    # the real text that would have gone out from a personal gmail address.
    warm = ("Hi Jack,\n\nYou booked a call with Operations Director a while "
            "back. https://operationsdirector.co.uk/book")
    cases.append(("business copy with no FROM is refused",
                  bool(business_identity_mismatch("the call you booked", warm, None))))
    cases.append(("business copy WITH a FROM is allowed",
                  not business_identity_mismatch("the call you booked", warm,
                                                 BUSINESS_SENDER)))
    cases.append(("personal copy with no FROM is allowed",
                  not business_identity_mismatch(
                      "Re: 32 Elmdon Place",
                      "Thanks for your letter of 4 August. I confirm the "
                      "payment plan.", None)))
    cases.append(("the refusal names the sender to use",
                  BUSINESS_SENDER in business_identity_mismatch(
                      "x", warm, None)))

    # Attachments (25 Aug 2026). The parser accepts the header shape; the
    # file guards are what stop an injected "ATTACH: ~/.config/od/<secret>"
    # riding an approved email out — so those are exercised against real
    # files in a throwaway attachments dir, not asserted from source.
    withattach = parse_output(
        "TO: a@b.com\nSUBJECT: x\nATTACH: /tmp/x/file.pdf\n---\nb", "selftest")
    cases.append(("parses ATTACH", withattach["attach"] == "/tmp/x/file.pdf"))
    cases.append(("ATTACH defaults to None", good.get("attach") is None))
    refuses("refuses two ATTACH files",
            "TO: a@b.com\nSUBJECT: x\nATTACH: a.pdf, b.pdf\n---\nb")

    import tempfile
    # BOTH roots are reassigned, which is what attach_roots() reads at call time.
    # Round 2 of PR 962: the first draft reset only ATTACH_DIR, so every run-folder
    # case ran against the real ~/knowledge-os/logs/agent-dispatch and proved nothing.
    global ATTACH_DIR, RUN_ATTACH_DIR
    real_dir, real_run_dir = ATTACH_DIR, RUN_ATTACH_DIR
    with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as runtmp:
        ATTACH_DIR = os.path.realpath(tmp)
        RUN_ATTACH_DIR = os.path.realpath(runtmp)
        try:
            inside = os.path.join(ATTACH_DIR, "pages.pdf")
            with open(inside, "wb") as fh:
                fh.write(b"%PDF-1.4 test")
            loaded = load_attachment(inside, "selftest")
            cases.append(("loads a file from the attachments dir",
                          loaded["filename"] == "pages.pdf"
                          and loaded["mimeType"] == "application/pdf"
                          and loaded["bytes"] == 13))

            def guard_refuses(name, path):
                try:
                    load_attachment(path, "selftest")
                except SystemExit:
                    cases.append((name, True))
                else:
                    cases.append((name, False))

            guard_refuses("refuses a path outside the attachments dir",
                          os.path.expanduser("~/.config/od/airtable_pat"))
            # A symlink INSIDE the dir pointing outside must not smuggle the
            # target through the prefix check — realpath resolves it first.
            link = os.path.join(ATTACH_DIR, "sneaky.pdf")
            os.symlink("/etc/hosts", link)
            guard_refuses("refuses a symlink escaping the dir", link)
            bad_ext = os.path.join(ATTACH_DIR, "notes.txt")
            open(bad_ext, "w").write("x")
            guard_refuses("refuses a disallowed extension", bad_ext)
            guard_refuses("refuses a missing file",
                          os.path.join(ATTACH_DIR, "ghost.pdf"))
            big = os.path.join(ATTACH_DIR, "big.pdf")
            with open(big, "wb") as fh:
                fh.seek(ATTACH_MAX_BYTES)
                fh.write(b"x")
            guard_refuses("refuses an oversize file", big)

            # THE RUN FOLDER, AT ITS ONE SENDABLE DEPTH (round 2 of PR 962).
            # The task's own folder loads; the run's own files, another task's
            # folder and anything deeper do not.
            own = os.path.join(RUN_ATTACH_DIR, "20261118-070000", "recOWNTASK0000001")
            os.makedirs(own)
            mine = os.path.join(own, "title-register.pdf")
            with open(mine, "wb") as fh:
                fh.write(b"%PDF-1.4 run")
            cases.append(("loads this task's own file from its run folder",
                          load_attachment(mine, "recOWNTASK0000001")["filename"]
                          == "title-register.pdf"))
            guard_refuses("refuses another task's run folder", mine)
            run_level = os.path.join(RUN_ATTACH_DIR, "20261118-070000", "queue.pdf")
            with open(run_level, "wb") as fh:
                fh.write(b"%PDF-1.4 queue")
            guard_refuses("refuses a file at the run level, never a task's own", run_level)
            deeper = os.path.join(own, "scratch")
            os.makedirs(deeper)
            nested = os.path.join(deeper, "pages.pdf")
            with open(nested, "wb") as fh:
                fh.write(b"%PDF-1.4 deep")
            guard_refuses("refuses a file nested below the task folder", nested)
        finally:
            ATTACH_DIR = real_dir
            RUN_ATTACH_DIR = real_run_dir

    failed = [n for n, ok in cases if not ok]
    for n, ok in cases:
        print(("PASS " if ok else "FAIL ") + n)
    if failed:
        sys.exit(f"selftest FAILED: {', '.join(failed)}")
    print(f"selftest OK ({len(cases)} checks)")


# RESOLVE AN UNFINISHED SEND (25 Sep 2026; the Dave Dangelo decline,
# rec9IufIUW7DpxHZy, sat blocked two days on an intent row with nothing after
# it). The answer is in the SENDING mailbox's Sent folder, read through the same
# worker the triage search uses. Found: record `sent`, so it is never sent twice.
# Not found: record `intent-cleared`, and the send may run. A mailbox the worker
# cannot read, or a Sent folder that shows nothing at all in 30 days, is a blind
# read and resolves nothing.
def sent_folder_search(q, account):
    spec = importlib.util.spec_from_file_location(
        "inbound_triage", os.path.join(os.path.dirname(os.path.abspath(__file__)), "inbound-triage.py"))
    tri = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tri)
    msgs, _ = tri.worker_list(q=q, max_pages=1, account=account)
    return msgs


# A send-as alias has no mailbox of its own: its sent mail sits in the Sent
# folder of the account it belongs to (checked 25 Sep 2026: 6 messages from
# the alias in 60 days, in kevin@runpreneur.org.uk's Sent).
SENT_FOLDER_OF = {BUSINESS_SENDER: "kevin@runpreneur.org.uk"}


def cmd_resolve_intent(args):
    # A send in flight holds the lock, and its email is not in Sent yet:
    # clearing its intent now could free a send that is about to land
    # (fourth review, 25 Sep 2026). Refuse while it runs.
    lock = send_lock(args.task, wait=False)
    if lock is None:
        sys.exit(f"REFUSED: a send of {args.task} is running now. Try again when it has finished.")
    try:
        return _resolve_intent(args)
    finally:
        lock.close()


def _resolve_intent(args):
    state = already_sent(args.task)
    if not state or state.get("event") not in ("intent", "uncertain"):
        sys.exit(f"REFUSED: {args.task} has no unfinished send to resolve "
                 f"(newest send row: {(state or {}).get('event') or 'none'}).")
    # The recipient, mailbox and subject are on the INTENT row; an `uncertain`
    # row after it records only the error.
    last = state
    try:
        with open(SENT_LEDGER) as fh:
            for line in fh:
                row = json.loads(line) if line.strip() else {}
                if (row.get("task") == args.task and not row.get("recipient")
                        and ledger_kind(row) == "send" and row.get("event") == "intent"):
                    last = row
    except FileNotFoundError:
        pass
    to = [a for a in (last.get("to") or []) if a]
    if not to:
        sys.exit(f"REFUSED: the unfinished send on {args.task} names no recipient, so the "
                 "Sent folder cannot be checked. Kevin decides this one.")
    # WHICH MAILBOX: from the ledger row, written at send time since 25 Sep 2026.
    # An older row is read from the task, and a task that cannot be read is a
    # refusal, never a guess: searching the wrong Sent folder finds nothing and
    # would clear a send that went (second review, 25 Sep 2026).
    sender = (last.get("from") or "").strip().lower()
    if not sender or sender == "(default)":
        try:
            fields = (get_task(args.task).get("fields", {}) or {})
        except SystemExit as exc:
            sys.exit(f"REFUSED: could not read {args.task} to learn which mailbox sent it "
                     f"({str(exc)[:120]}). Nothing was changed.")
        # THE SAME BUG, THE SAME FIX (round 2 of finding 20261118-agent-dispatch-1363). load_approved
        # strips a standalone SPEND line before it parses; this path did not, so a stripped-SPEND card
        # refused HERE instead, and the refusal strands a send that may already have gone out. This
        # parse reads one thing, which mailbox sent it: nothing is composed and nothing is sent from
        # it, so the line comes out whatever the approval says, and a parse that still refuses keeps
        # its own refusal.
        raw = fields.get(AF["agentOutput"], "") or ""
        mail = parse_output(strip_spend_declaration(raw)[0], args.task)
        sender = (mail.get("from") or PERSONAL_SENDER).strip().lower()
    account = SENT_FOLDER_OF.get(sender, sender)
    try:
        since = (datetime.fromisoformat(str(last.get("ts")).replace("Z", "+00:00"))
                 - timedelta(days=1)).strftime("%Y/%m/%d")
    except ValueError:
        sys.exit(f"REFUSED: the unfinished send on {args.task} has no readable time.")
    control = sent_folder_search("in:sent newer_than:30d", account)
    if not control:
        sys.exit(f"REFUSED: {account}'s Sent folder shows nothing in 30 days, so this read is "
                 "blind. Nothing was changed.")
    # The subject as well as the recipient: a contractor who had several of our
    # emails that week must not make this one look sent (second review).
    subject = re.sub(r"^(?:(?:re|fwd?|fw)\s*:\s*)+", "", str(last.get("subject") or ""), flags=re.I)
    subject = re.sub(r'["()]', " ", subject).strip()
    if len(subject) > 80:
        # Whole words only: a subject cut mid-word matches nothing, and a miss
        # here would clear a send that went (third review: 44 of 153 real
        # subjects are longer than 80 characters).
        subject = subject[:80].rsplit(" ", 1)[0]
    query = f"in:sent to:{to[0]} after:{since}" + (f' subject:"{subject}"' if subject else "")
    hits = sent_folder_search(query, account)
    if hits:
        # The intent row's email goes onto the recovered `sent` row, so a later approval of the same card
        # is recognised as the email that already went (review of 716, 8 Oct 2026).
        ledger_append({"task": args.task, "ts": now_iso(), "event": "sent", "kind": "send",
                       "from": last.get("from"), "to": to,
                       **({"cc": last["cc"]} if "cc" in last else {}),
                       "subject": last.get("subject"), "bodyHash": last.get("bodyHash"),
                       "recovered": True, "messageId": hits[0].get("id"),
                       "note": f"found in {account} Sent by resolve-intent"})
        print(json.dumps({"resolved": args.task, "went": True, "account": account,
                          "found": len(hits), "to": to[0]}))
        return
    if subject and sent_folder_search(f"in:sent to:{to[0]} after:{since}", account):
        # Mail to them since then, none with this subject: the subject search
        # may simply have missed. Never clear on a maybe.
        sys.exit(f"REFUSED: {account} sent mail to {to[0]} since {since}, but none matched the "
                 f"subject {subject!r}. It may have gone under another subject, so nothing was "
                 "changed. Kevin decides this one.")
    ledger_append({"task": args.task, "ts": now_iso(), "event": "intent-cleared", "kind": "send",
                   "to": to, "why": f"nothing matching {query!r} in {account} Sent"})
    print(json.dumps({"resolved": args.task, "went": False, "account": account, "to": to[0],
                      "since": since, "controlSeen": len(control)}))


def main():
    p = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("send", help="send an approved Correspondence task")
    s.add_argument("task")
    s.add_argument("--rule", choices=("redirect", "quote-request", "room-enquiry"),
                   help="send with no card under Kevin's 17 Sep or 1 Dec 2026 rule; the task "
                        "is re-checked here and refused unless it qualifies")
    s.add_argument("--dry-run", action="store_true",
                   help="parse, validate and report, but do not send")
    s.set_defaults(func=cmd_send)

    n = sub.add_parser("notify",
                       help="tell a TEAM MEMBER a task is now theirs (never a third party)")
    n.add_argument("task")
    n.add_argument("--to", required=True, help="team email address")
    n.add_argument("--reason", default="", help="why it is theirs")
    n.add_argument("--again-after-days", type=float, default=None,
                   help="a reminder: send again once the last notify for this task went this many "
                        "days ago (never over a send that was cut off)")
    n.add_argument("--dry-run", action="store_true")
    n.set_defaults(func=cmd_notify)

    r = sub.add_parser("roy-note",
                       help="tell Roy, at info@, what became of his own request "
                            "(body on STDIN; never a third party)")
    r.add_argument("task")
    r.add_argument("--kind", required=True, choices=ROY_NOTE_KINDS)
    r.add_argument("--subject", default="")
    r.add_argument("--to", default="")
    r.add_argument("--dry-run", action="store_true")
    r.set_defaults(func=cmd_roy_note)

    tq = sub.add_parser("team-question",
                        help="email the head of property the ONE question on an approved card, verbatim, "
                             "from info@ (no recipient, subject or body can be given)")
    tq.add_argument("task")
    tq.add_argument("--dry-run", action="store_true")
    tq.set_defaults(func=cmd_team_question)

    sn = sub.add_parser("self-note",
                        help="a personal job's report to Kevin's own address only "
                             "(body on STDIN; no recipient can be given)")
    sn.add_argument("--key", required=True, help="one email per key, e.g. uk-gigs:2026-09-28")
    sn.add_argument("--subject", required=True)
    sn.add_argument("--dry-run", action="store_true")
    sn.set_defaults(func=cmd_self_note)

    v = sub.add_parser("preview", help="parse and print, never sends")
    v.add_argument("task")
    v.set_defaults(func=cmd_preview)

    t = sub.add_parser("selftest", help="offline parser checks, never sends")
    t.set_defaults(func=cmd_selftest)

    h = sub.add_parser("health", help="worker reachability and Gmail consent")
    h.set_defaults(func=cmd_health)

    ri = sub.add_parser("resolve-intent",
                        help="settle a send that died mid-way, from the sending mailbox's Sent folder")
    ri.add_argument("task")
    ri.set_defaults(func=cmd_resolve_intent)

    args = p.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
