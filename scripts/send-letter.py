#!/usr/bin/env python3
"""Post an approved letter on Kevin's behalf — the gate for the Pingen API.

WHY THIS EXISTS (28 Aug 2026)
Pingen's API sends real paper to real addresses and costs about GBP 2.50 a
letter. It is gated only by an OAuth client secret, so anything holding that
secret can post anything to anyone. "Only send approved letters" is a rule in a
memory file, and a rule in prose is not a control.

This script is the CONTROL, and it is the same shape as send-email.py: the ONLY
source of a letter is the Agent Output of an APPROVED Correspondence task. No
address on the command line, no body on the command line, no --force.

THE ADDRESS CHECK IS THE POINT
Pingen has NO address parameter. Verified against the SDK type definitions:
CreateLetter takes file_original_name, file_url, file_url_signature,
address_position, auto_send, delivery_product, print_mode, print_spectrum, and
nothing else. The recipient address is READ OFF THE PDF, out of the envelope
window area.

That is how six HMRC letters were lost. Sent Sept/Oct 2025, charged at GBP 2.47
each, all returned "Not at this address" 24 days later. Two of them had a stray
"To:" line sitting at the top of the parsed address, picked up from the wrong
part of the page. Another letter in the same account recorded its recipient as
"Reference: 623 C 8402124449 Re: BriEain Holdings Limited" — a reference line
read as an address, with "Britain" mangled by the text extraction. Nothing
errored. The failure surfaced three weeks later, on a screen nobody was
watching.

So the flow is deliberately two-phase, using the fact that create and send are
separate API calls:

  prepare  uploads the PDF with auto_send=false, then reads back THE ADDRESS
           PINGEN ACTUALLY PARSED and compares it to the address the approved
           task declared. Nothing is posted. A mismatch is a hard refusal.
  send     re-runs that comparison against the live record and only then calls
           the send endpoint. Requires a live Approved verdict in Airtable,
           and that the file is the copy on Kevin's card, byte for byte or
           word for word (1 Dec 2026, see "The approved copy").

An agent cannot post a letter Kevin has not read, and neither an agent nor
Kevin can post one whose address Pingen has misread, because the second check
does not depend on anyone remembering to look.

AGENT OUTPUT FORMAT (a postal Correspondence task must use exactly this)

    POST:
    Corporation Tax
    HM Revenue and Customs
    BX9 1AX
    United Kingdom
    DOCUMENT: ~/knowledge-os/attachments/hmrc-corporation-tax.pdf
    DELIVERY: cheap
    ---
    Optional notes for Kevin. Never printed, never posted.

POST: is the intended recipient address, one line per line, exactly as it must
appear in the envelope window of the PDF. DOCUMENT: is the file to post and
must live under ~/knowledge-os/attachments. DELIVERY: is optional and defaults
to "cheap" (Royal Mail 2nd Class); "fast" is 1st Class. A letter task carries
POST: where an email task carries TO:, so the two formats cannot be confused
and send-email.py refuses a letter rather than emailing it.

AUTH
OAuth client credentials at ~/.config/od/pingen_client_id and
~/.config/od/pingen_client_secret, organisation at ~/.config/od/pingen_org_id.
Read from files, never printed and never passed as arguments (see the CLAUDE.md
rule on secrets in the process table).

USAGE
    python3 scripts/send-letter.py preview recXXXXXXXXXXXXXX
    python3 scripts/send-letter.py prepare recXXXXXXXXXXXXXX
    python3 scripts/send-letter.py send    recXXXXXXXXXXXXXX
    python3 scripts/send-letter.py health
    python3 scripts/send-letter.py selftest
"""

import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

# The letter format lives in ONE place, shared with agent-dispatch.py's submit
# validation and with send-email.py. Two copies of this parser is exactly the
# bug agent_email_format.py was written to end: the submit gate and the carry-out
# path disagreeing about what a valid Correspondence output is, so an approved
# action could not be carried out.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from approval_evidence import approval_evidence_problem  # noqa: E402
from letter_preflight import check_pdf, PreflightUnavailable  # noqa: E402
from adobe_audit import audit_problem  # noqa: E402
from agent_email_format import (  # noqa: E402
    EmailFormatError,
    parse_post_output,
    DELIVERY_PRODUCTS,
    trial_problem,
)

BASE_ID = "appnqjDpqDniH3IRl"
TASKS = "tblqB8b22hKBL4PF1"

# Mirrors AF in scripts/agent-dispatch.py and send-email.py.
AF = {
    "name":            "fldgFjGBw6bTKJFCD",
    "status":          "fldx4qCw17UfrKpaN",
    "approvalOutcome": "fldrHBSr6qoUfaKuZ",
    "agentOutput":     "fldzswp8fx6PqpLQ5",
    "taskType":        "fldZ2moDV2041Sobc",
    "notes":           "fldR7apBzSp3oxFxz",
    # Read by the trial refusal: whose task this is.
    "sentForApprovalBy": "fld30Yw8SWYVp049g",
    "teamMember":        "flduCtmQGpOA4eWaj",
    # Read by the approved-copy check: the PDF agent-dispatch.py submit put on
    # the card for Kevin to open, and when he approved it.
    "attachments":       "fldEbs9cscRr8elcw",
    "approvedAt":        "fldr4Mvf2RzKvhZhi",
    # Airtable's own clock on the attachments field ("Card File Last Changed",
    # a last-modified-time field watching fldEbs9cscRr8elcw, added 1 Dec 2026).
    # It moves on ANY change to the card's files, whoever made it and whatever
    # the notes say, so a swap that leaves no ATTACHED line is still caught.
    "cardFileChanged":   "fldbYuq5cIEfqOvP5",
}

APPROVED = ("Approved as-is", "Approved with minor edits")

PAT_PATH = os.path.expanduser("~/.config/od/airtable_pat")
PG_ID_PATH = os.path.expanduser("~/.config/od/pingen_client_id")
PG_SECRET_PATH = os.path.expanduser("~/.config/od/pingen_client_secret")
PG_ORG_PATH = os.path.expanduser("~/.config/od/pingen_org_id")

IDENTITY = "https://identity.pingen.com/auth/access-tokens"
API = "https://api.pingen.com"

STATE_DIR = os.path.expanduser("~/knowledge-os/logs/agent-dispatch")
SENT_LEDGER = os.path.join(STATE_DIR, "sent-letter.jsonl")

DOC_DIR = os.path.realpath(os.path.expanduser(
    os.environ.get("SEND_LETTER_DOC_DIR") or "~/knowledge-os/attachments"))
DOC_MAX_BYTES = 20 * 1024 * 1024

# "cheap" is Royal Mail 2nd Class and is the Pingen default. "registered" is
# accepted by the API but is NOT confirmed available for UK destinations — the
# UK delivery options page lists 1st and 2nd class only. `prepare` prints the
# price Pingen quotes, which is where an unavailable product shows up.
# Pingen grades every uploaded letter itself. Measured against the live API on
# 28 Aug 2026 by uploading the same address block at three heights:
#
#   57mm from the top  -> "action_required", address truncated to 3 of 4 lines
#   64mm from the top  -> "valid",           all 4 lines read correctly
#   71mm from the top  -> "action_required", all 4 lines read correctly
#
# The middle row is the point. At 71mm the address the script compares was
# PERFECT and Pingen still refused to treat the letter as sendable, so the
# address check on its own would have waved through a letter that cannot post.
# Both gates are needed: what Pingen READ must match, and what Pingen THINKS of
# the letter must be "valid".
#
# The 64mm figure is the address block's first baseline (y=660pt on A4, x=70pt
# ≈ 25mm from the left edge) and is the number to build PDF templates against.
PINGEN_OK_STATUS = "valid"

# WHAT PINGEN'S STATUS MEANS AFTER A SEND (finding 20261015-agent-dispatch-916)
# ----------------------------------------------------------------------------
# On 15 Oct 2026 letter 62f2f949 for task recW1SunBsFaWc9FA was written to the
# ledger as sent and stamped "SENT: ... posted via Pingen" on the task. Pingen
# was holding it at `awaiting_credits`: nothing was printed, nothing was posted,
# the account needed topping up, and no exit code, log line or alarm said so.
# The task read as done.
#
# Read off the real ledger (~/knowledge-os/logs/agent-dispatch/sent-letter.jsonl):
# the send PATCH returns `submitted` straight away with no price, and a letter
# that is really going turns into `processing` with a price within seconds. So
# `submitted` is transient and is NEVER proof of a post on its own.
PINGEN_SENDING = "submitted"          # transient: the API has taken it, nothing is printed yet
PINGEN_POSTED = ("processing", "sending", "sent", "printed", "delivered", "in_delivery")
PINGEN_NOT_POSTED = ("awaiting_credits",)   # measured: the account has no credit, so nothing prints


def line_kind(posted, blocked):
    """What the stamp said, for a warning that has to be true either way."""
    return "posted" if posted else ("not posted" if blocked else "posting not confirmed")


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def read_secret(path, what):
    if not os.path.exists(path):
        sys.exit(f"ERROR: no {what} at {path}")
    with open(path) as fh:
        return fh.read().strip()


# ─── Airtable ────────────────────────────────────────────────────────────

def airtable(method, url, payload=None):
    pat = read_secret(PAT_PATH, "Airtable PAT")
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", f"Bearer {pat}")
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        # Never echo request headers here: they carry the PAT.
        sys.exit(f"ERROR: Airtable {method} {e.code}: {e.read().decode()[:400]}")


def get_task(task_id):
    # returnFieldsByFieldId is NOT optional: AF is keyed by field ID. Without
    # it every lookup reads empty and the gate refuses for the wrong reason,
    # which looks like the gate working while it is in fact blind.
    return airtable("GET", f"https://api.airtable.com/v0/{BASE_ID}/{TASKS}/"
                           f"{task_id}?returnFieldsByFieldId=true")


def sel(v):
    return v.get("name", "") if isinstance(v, dict) else (v or "")


# ─── Pingen ──────────────────────────────────────────────────────────────

def pingen_token():
    """Client-credentials token. The secret goes in the POST body, never argv."""
    body = urllib.parse.urlencode({
        "grant_type": "client_credentials",
        "client_id": read_secret(PG_ID_PATH, "Pingen client id"),
        "client_secret": read_secret(PG_SECRET_PATH, "Pingen client secret"),
    }).encode()
    req = urllib.request.Request(IDENTITY, data=body, method="POST")
    req.add_header("Content-Type", "application/x-www-form-urlencoded")
    try:
        with urllib.request.urlopen(req) as r:
            return json.loads(r.read())["access_token"]
    except urllib.error.HTTPError as e:
        sys.exit(f"ERROR: Pingen auth {e.code}: {e.read().decode()[:300]}")


def pingen(method, path, token, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(API + path, data=data, method=method)
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("Accept", "application/vnd.api+json")
    if data:
        req.add_header("Content-Type", "application/vnd.api+json")
    try:
        with urllib.request.urlopen(req) as r:
            raw = r.read()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        sys.exit(f"ERROR: Pingen {method} {path} {e.code}: "
                 f"{e.read().decode()[:400]}")


def org_id():
    return read_secret(PG_ORG_PATH, "Pingen organisation id")


# ─── The format ──────────────────────────────────────────────────────────

def parse_letter_output(output):
    """Thin wrapper over the shared contract, so this path and the submit gate
    can never disagree about what a postal letter is."""
    return parse_post_output(output)


def normalise_address(value):
    """Comparable form of an address: upper case, punctuation and spacing gone.

    Deliberately NOT fuzzy. An extra line is a mismatch, because an extra line
    is exactly what went wrong: the parsed address on two of the lost HMRC
    letters carried a leading "To:" that nothing compared against anything.
    """
    if isinstance(value, str):
        lines = value.splitlines()
    else:
        lines = list(value or [])
    out = []
    for ln in lines:
        s = ln.upper()
        # "&" and "AND" are the same word in an address, and a PDF may carry
        # either. Fold them together BEFORE punctuation is stripped, or
        # "HM Revenue & Customs" reads as a mismatch against "HM Revenue and
        # Customs" and a perfectly good letter is refused. A gate that cries
        # wolf is the gate people learn to bypass.
        s = s.replace("&", " AND ")
        s = re.sub(r"[^A-Z0-9 ]", " ", s)
        s = re.sub(r"\s+", " ", s).strip()
        if s:
            out.append(s)
    return out


def address_mismatch(declared, parsed, label="PINGEN READ FROM THE PDF"):
    """Empty string when the two agree, otherwise a printable explanation."""
    a, b = normalise_address(declared), normalise_address(parsed)
    if a == b:
        return ""
    width = max([len(x) for x in a] + [len(x) for x in b] + [8])
    rows = ["         %-*s | %s" % (width, "DECLARED", label),
            "         %-*s-+-%s" % (width, "-" * width, "-" * 24)]
    for i in range(max(len(a), len(b))):
        left = a[i] if i < len(a) else ""
        right = b[i] if i < len(b) else ""
        flag = "  " if left == right else " <"
        rows.append("         %-*s | %s%s" % (width, left, right, flag))
    return "\n".join(rows)


# ─── Loading ─────────────────────────────────────────────────────────────

def load_document(path, task_id):
    real = os.path.realpath(os.path.expanduser(path))
    if not real.startswith(DOC_DIR + os.sep):
        sys.exit(f"REFUSED: task {task_id} DOCUMENT is outside the attachments "
                 f"directory ({DOC_DIR}). Letters are only ever posted from "
                 "there — put the PDF in it and reference that path.")
    if os.path.splitext(real)[1].lower() != ".pdf":
        sys.exit(f"REFUSED: task {task_id} DOCUMENT must be a PDF. Pingen "
                 "prints PDFs; anything else is a silent failure.")
    if not os.path.isfile(real):
        sys.exit(f"ERROR: task {task_id} DOCUMENT does not exist: "
                 f"{os.path.basename(real)}. It must exist at send time.")
    size = os.path.getsize(real)
    if size > DOC_MAX_BYTES:
        sys.exit(f"REFUSED: task {task_id} DOCUMENT is {size} bytes — over the "
                 f"{DOC_MAX_BYTES} cap.")
    # Kevin's rule (8 Sep 2026): a document that came back signed through
    # Adobe Sign goes out with the audit report at the back, from 9 Sep 2026.
    signed_on = signed_via_adobe(task_id, real)
    if signed_on is not False:
        problem = audit_problem(real, signed_on)
        if problem:
            sys.exit(f"REFUSED: task {task_id} — {problem}")
    return real, size


# The hand-off stamp names the file: "SIGNED COPY BACK: <agreement> came back
# signed. Signed PDF: <path>". Only THAT file is the signed one; a restraint
# order attached to the same task later is not (review, 8 Sep 2026).
SIGNED_STAMP_RE = re.compile(r"^\[(\d{1,2} \w{3} \d{4})(?: \d{2}:\d{2})?[^\]]*\]\s*SIGNED COPY BACK:[^\n]*?Signed PDF:\s*(\S+)", re.M)


def signed_via_adobe(task_id, real, notes=None):
    """False when the document was never signed through Adobe; otherwise the
    signing date (a 'dd Mon yyyy' string, or None when it cannot be told).
    Two signals: signature-watch names its downloads signed_<task>_…, and
    the hand-off stamps SIGNED COPY BACK on the task's Notes."""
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


def load_approved(task_id, require_approval=True):
    rec = get_task(task_id)
    f = rec.get("fields", {})
    name = f.get(AF["name"], "(Untitled)")
    # A trial task is never posted (2 Oct 2026): the same rule as send-email.py, at this door too.
    trial = trial_problem(list(f.get(AF["sentForApprovalBy"]) or []) + list(f.get(AF["teamMember"]) or []),
                          name, f.get(AF["notes"], ""))
    if trial:
        sys.exit(f"REFUSED: task {task_id} is a trial task and no letter is posted for it: {trial}.")
    outcome = sel(f.get(AF["approvalOutcome"]))
    status = sel(f.get(AF["status"]))
    ttype = sel(f.get(AF["taskType"]))
    output = f.get(AF["agentOutput"], "") or ""

    if require_approval and outcome not in APPROVED:
        sys.exit(
            f"REFUSED: task {task_id} ({name}) is not approved.\n"
            f"         Approval Outcome = {outcome or '(empty)'}, "
            f"Status = {status or '(empty)'}.\n"
            "         Nothing is posted until Kevin approves it in Airtable "
            "or Slack.")
    # AN APPROVAL STRING IS NOT AN APPROVAL (finding 20260925-agent-dispatch-616,
    # 25 Sep 2026). send-email.py and calendar-write.py have checked the marks
    # only a real approval leaves since 22-24 Sep; this script still trusted
    # the Approval Outcome text, so a letter on a task an agent had typed
    # "Approved" onto itself would have been printed and posted. Same shared
    # check, same refusal.
    evidence = approval_evidence_problem(f, rec.get("createdTime", ""))
    if require_approval and evidence:
        sys.exit(
            f"REFUSED: task {task_id} ({name}) reads {outcome!r}, but {evidence}.\n"
            "         Only an approval Kevin gives in an approval surface (the dashboard\n"
            "         queue, the Tasks drawer or Slack) posts a letter. A task raised\n"
            "         under an approved parent goes through the gate itself.")
    if require_approval and ttype != "Correspondence":
        sys.exit(f"REFUSED: task {task_id} is Task Type {ttype or '(empty)'}, "
                 "not Correspondence. This script only posts Correspondence.")

    try:
        parsed = parse_letter_output(output)
    except EmailFormatError as exc:
        sys.exit(f"ERROR: task {task_id} {exc}. "
                 "See the format in this script's docstring.")
    parsed.update({"taskName": name, "outcome": outcome, "approvalProblem": evidence,
                   "fields": f})
    return parsed


# ─── The approved copy (finding 1 Dec 2026, task recaEGcLRKO9V4qMB) ─────
#
# Kevin approved a two-page letter on 24 Nov 2026. Pingen refused its layout.
# On 26 Nov a one-page version was rebuilt UNDER THE SAME FILENAME and posted
# under the 24 Nov approval with no new card. Read back from the two make-letter
# specs: the body paragraphs were the same, but the date changed and the
# sender's name and return address were gone, on a letter that asks for paper
# copies "to the address at the top of this letter". Nothing compared the file
# being posted with the file Kevin was shown: the address check reads only the
# recipient, and DOCUMENT: is a path, not a document.
#
# WHAT COUNTS AS THE APPROVED COPY. agent-dispatch.py submit uploads the PDF to
# the card's Attachments field so Kevin can open it before he decides. Airtable
# keeps those bytes. The approved fingerprint is the sha256 of THAT copy, fetched
# from the card at send time, not a line of text anything can type.
#
# The file being posted passes when:
#   1. its sha256 equals the card copy's, or
#   2. both are text-only PDFs and their words are identical after Unicode and
#      whitespace normalisation (a layout fix, such as two pages to one, needs no
#      second approval). Words must match in order: a moved word is a change.
# Anything else is refused, and so is every case where it cannot be told: no
# copy on the card, two copies with the same name, a copy re-attached after the
# approval, a PDF with images (text cannot speak for a picture), too little text
# to compare, or no PDF reader. "Could not tell" never posts.
MIN_COMPARE_WORDS = 20
LONDON_TZ = "Europe/London"


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def letter_words(path):
    """(words, '') for a text-only PDF, or (None, why) when its words cannot
    stand for its content. Never raises."""
    try:
        from pypdf import PdfReader
    except Exception as exc:                                  # noqa: BLE001
        return None, f"no PDF reader is installed ({exc.__class__.__name__})"
    try:
        reader = PdfReader(path)
        parts = []
        for page in reader.pages:
            if len(page.images):
                return None, "it holds an image, and its text cannot speak for a picture"
            parts.append(page.extract_text() or "")
    except Exception as exc:                                  # noqa: BLE001
        return None, f"its text could not be read ({exc.__class__.__name__})"
    words = unicodedata.normalize("NFKC", " ".join(parts)).split()
    if len(words) < MIN_COMPARE_WORDS:
        return None, f"it carries only {len(words)} readable words, too few to compare"
    return words, ""


def download_attachment(url, dest):
    with urllib.request.urlopen(url, timeout=120) as r, open(dest, "wb") as fh:
        fh.write(r.read())


def _stamp_minute(day, hhmm):
    try:
        return datetime.strptime(f"{day} {hhmm or '23:59'}", "%d %b %Y %H:%M")
    except ValueError:
        return None


def reattached_after_approval(notes, basename, approved_at):
    """True when the card's copy of `basename` was (re)attached at or after the
    approval. agent-dispatch.py attach replaces a card's file without clearing
    the verdict, so the copy on the card is only the approved one if it was
    there first. Notes carry London minutes; equal minutes count as after."""
    try:
        from zoneinfo import ZoneInfo
        approved = datetime.strptime(approved_at[:19], "%Y-%m-%dT%H:%M:%S").replace(
            tzinfo=timezone.utc).astimezone(ZoneInfo(LONDON_TZ)).replace(
            tzinfo=None, second=0, microsecond=0)
    except Exception:                                         # noqa: BLE001
        return True
    rx = re.compile(r"^\[(\d{1,2} \w{3} \d{4})(?: (\d{2}:\d{2}))?[^\]]*\]\s*"
                    r"(?:ATTACHED|SUPERSEDED):\s*" + re.escape(basename) + r"\b", re.M)
    for m in rx.finditer(str(notes or "")):
        at = _stamp_minute(m.group(1), m.group(2))
        if at is None or at >= approved:
            return True
    return False


# The dashboard uploads Kevin's own files and THEN writes his approval, a moment
# apart, and the two clocks differ: Airtable stamps the file change in whole
# seconds, his browser stamps the approval in milliseconds. On a real card the
# file reads 21:43:30.000 and the approval 21:43:30.653. A file change this
# close after the approval is his own upload, not a swap: no agent acts within
# seconds of an approval (the hand-back poll runs every 30 minutes).
APPROVAL_UPLOAD_GRACE_S = 10


def _utc(stamp):
    """An Airtable ISO time as an aware datetime (milliseconds kept), or None."""
    text = str(stamp or "").strip()
    for fmt in ("%Y-%m-%dT%H:%M:%S.%fZ", "%Y-%m-%dT%H:%M:%SZ"):
        try:
            return datetime.strptime(text, fmt).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    return None


def card_files_changed_problem(fields, approved_at):
    """'' when Airtable says the card's files last changed BEFORE the approval.

    The notes check above trusts a line an agent wrote. This one trusts the
    table: a file swapped in the Airtable grid, by a script or by another
    agent's tool leaves no note, and still moves this time. A card that carries
    a file always has a time here (read 1 Dec 2026: 1,458 of 1,458), so a blank
    one means the field is gone or unreadable and is a refusal, never a pass.

    THE LIMIT, on purpose: the time covers every file on the card, and Airtable
    keeps no time per file. So a different file added to a letter card after
    the approval also refuses the letter. That is one more card for Kevin, and
    it is the honest answer, because nothing then proves which file changed.
    Of the 18 posted letters that carry a file, none had any file change after
    the approval."""
    changed_raw = fields.get(AF["cardFileChanged"])
    if not changed_raw:
        return ("Airtable does not say when the card's files last changed (the 'Card File "
                "Last Changed' field is blank or missing), so a swap after Kevin's approval "
                "cannot be ruled out")
    changed, approved = _utc(changed_raw), _utc(approved_at)
    if changed is None or approved is None:
        return ("the time the card's files last changed, or the approval time, could not be "
                "read, so a swap after Kevin's approval cannot be ruled out")
    if (changed - approved).total_seconds() > APPROVAL_UPLOAD_GRACE_S:
        return ("a file on the card was added or changed after Kevin's approval (Airtable's own "
                f"record: files {str(changed_raw)[:19]}Z, approval {str(approved_at)[:19]}Z), "
                "and Airtable does not say which file, so the copy on the card is not proven "
                "to be the one he read")
    return ""


def approved_copy_problem(task_id, real, fields, fetch=download_attachment):
    """('', how) when `real` is the letter Kevin approved, else (why, '')."""
    base = os.path.basename(real)
    approved_at = str(fields.get(AF["approvedAt"]) or "")
    if not approved_at:
        return "the card records no approval time, so the approved copy cannot be placed", ""
    copies = [a for a in (fields.get(AF["attachments"]) or []) if a.get("filename") == base]
    if not copies:
        return (f"the card carries no copy of {base}, so there is no approved fingerprint "
                "to check it against. Kevin approved a path, not a document he could open"), ""
    if len(copies) > 1:
        return f"the card carries {len(copies)} files named {base}, and which one he read cannot be told", ""
    if reattached_after_approval(fields.get(AF["notes"]), base, approved_at):
        return (f"{base} was attached to the card at or after Kevin's approval, so the copy on "
                "the card is not proven to be the one he read"), ""
    changed = card_files_changed_problem(fields, approved_at)
    if changed:
        return changed, ""
    with tempfile.TemporaryDirectory() as tmp:
        card = os.path.join(tmp, "approved.pdf")
        try:
            fetch(copies[0]["url"], card)
        except Exception as exc:                              # noqa: BLE001
            return f"the approved copy could not be fetched from the card ({exc.__class__.__name__})", ""
        want = copies[0].get("size")
        if want is not None and os.path.getsize(card) != want:
            return "the approved copy fetched from the card is not the size Airtable records", ""
        approved_sha = sha256_file(card)
        if sha256_file(real) == approved_sha:
            return "", f"sha256 {approved_sha[:12]} matches the copy on the card"
        got, why = letter_words(real)
        if got is None:
            return f"the file to post differs from the approved copy, and {why}", ""
        approved, why = letter_words(card)
        if approved is None:
            return f"the file to post differs from the approved copy, and the approved copy: {why}", ""
    if got != approved:
        return ("its words differ from the copy Kevin approved "
                f"({len(approved)} words approved, {len(got)} words in the file to post)"), ""
    return "", f"layout changed, words identical to the copy on the card ({len(got)} words)"


# ─── Ledger ──────────────────────────────────────────────────────────────

def ledger_rows(task_id):
    rows = []
    try:
        with open(SENT_LEDGER) as fh:
            for line in fh:
                if line.strip():
                    row = json.loads(line)
                    if row.get("task") == task_id:
                        rows.append(row)
    except FileNotFoundError:
        pass
    return rows


def ledger_append(row):
    os.makedirs(STATE_DIR, exist_ok=True)
    with open(SENT_LEDGER, "a") as fh:
        fh.write(json.dumps(row) + "\n")


def last_prepared(task_id):
    for row in reversed(ledger_rows(task_id)):
        if row.get("cmd") == "prepare" and row.get("letter"):
            return row
    return None


def already_sent(task_id):
    """The send that POSTED this task's letter, if there is one.

    A row whose own `posted` is False printed nothing (Pingen held it at
    awaiting_credits), so it must not block the retry — before 4 Nov 2026 it did,
    and letter 62f2f949 could never be sent at all. "A letter cannot be unposted"
    still holds for every row that posted, and for every older row, which has no
    `posted` key and is treated as a real post."""
    for row in ledger_rows(task_id):
        if row.get("cmd") == "send" and row.get("posted", True):
            return row
    return None


# ─── Upload ──────────────────────────────────────────────────────────────

def upload_pdf(real_path, token, body=None):
    slot = pingen("GET", "/file-upload", token)["data"]["attributes"]
    if body is None:
        with open(real_path, "rb") as fh:
            body = fh.read()
    req = urllib.request.Request(slot["url"], data=body, method="PUT")
    req.add_header("Content-Type", "application/pdf")
    try:
        urllib.request.urlopen(req)
    except urllib.error.HTTPError as e:
        sys.exit(f"ERROR: PDF upload {e.code}: {e.read().decode()[:300]}")
    return slot["url"], slot["url_signature"]


# ─── Commands ────────────────────────────────────────────────────────────

def cmd_health(args):
    token = pingen_token()
    org = org_id()
    d = pingen("GET", f"/organisations/{org}/letters?page[limit]=1", token)
    print(json.dumps({
        "auth": "ok",
        "organisation": org,
        "letters_visible": d.get("meta", {}).get("total"),
        "attachments_dir": DOC_DIR,
        "attachments_dir_exists": os.path.isdir(DOC_DIR),
    }, indent=2))


def cmd_preview(args):
    letter = load_approved(args.task, require_approval=False)
    real, size = load_document(letter["document"], args.task)
    print(json.dumps({
        "task": args.task,
        "taskName": letter["taskName"],
        "approvalOutcome": letter["outcome"] or "(not approved yet)",
        "approvalProblem": letter.get("approvalProblem") or None,
        "address": letter["address"],
        "document": os.path.basename(real),
        "documentBytes": size,
        "delivery": letter["delivery"],
        "notes": letter["body"],
    }, indent=2))
    print("\nPreview only. Nothing uploaded, nothing posted.")


def layout_preflight(real, declared):
    """The faults in `real` that Pingen would grade action_required, measured
    on this machine before anything is uploaded. Empty list = none found.

    WHY (2 Dec 2026, findings 20261106-agent-dispatch-1226 and
    20261124-agent-dispatch-1438): three approved letters were uploaded,
    graded action_required and stopped, and the agent then had to guess what
    to move. Every rule Pingen grades by is published and measurable, so this
    names the page, the line and the millimetres first. It only ever ADDS a
    refusal: a letter that passes here still has to read correctly and grade
    "valid" at Pingen below. A PDF that cannot be measured is refused, never
    waved through: "could not tell" never uploads."""
    try:
        result = check_pdf(real)
    except PreflightUnavailable as exc:
        return [f"NOT CHECKED: {exc}"]
    problems = list(result["problems"])
    found = result["address_lines"]
    mismatch = address_mismatch(declared, found, "FOUND IN THE PDF'S ADDRESS WINDOW")
    if mismatch:
        problems.append("the address window on page 1 does not hold the address the task "
                        "declared, so Pingen would read a different one:\n" + mismatch)
    for w in result["warnings"]:
        print(f"  layout note: {w}", file=sys.stderr)
    return problems


def cmd_prepare(args):
    letter = load_approved(args.task, require_approval=False)
    real, size = load_document(letter["document"], args.task)

    # Measure the layout BEFORE Pingen is called: a fault found here costs no
    # upload and says exactly what to move.
    problems = layout_preflight(real, letter["address"])
    if problems:
        print(f"LAYOUT PRE-FLIGHT FAILED for {os.path.basename(real)}. Nothing was uploaded "
              "and nothing was posted.\n")
        for p in problems:
            print("  - " + p.replace("\n", "\n    "))
        print("\n         Pingen's rules (help.pingen.com, Layout requirements): A4 portrait;\n"
              "         the address fully inside 22-107.5mm across, 60-85.5mm down on page 1,\n"
              "         with nothing else in 20-109.5mm across, 40-87.5mm down; nothing within\n"
              "         5mm of any edge or in the 15mm bottom-left corner of any page; fonts\n"
              "         embedded. A letter made with scripts/make-letter.js meets all of these.\n"
              "         Rebuild it, then run prepare again. If the words change, the letter\n"
              "         goes back to Kevin for approval before it can be sent.")
        sys.exit(2)

    token, org = pingen_token(), org_id()

    # Hash the exact bytes uploaded, so send can prove the letter Pingen holds
    # is the file it checks against Kevin's approved copy.
    with open(real, "rb") as fh:
        body = fh.read()
    uploaded_sha = hashlib.sha256(body).hexdigest()
    url, sig = upload_pdf(real, token, body)
    created = pingen("POST", f"/organisations/{org}/letters", token, {
        "data": {"type": "letters", "attributes": {
            "file_original_name": os.path.basename(real),
            "file_url": url,
            "file_url_signature": sig,
            "address_position": "left",
            "auto_send": False,
        }}})
    letter_id = created["data"]["id"]

    # Read the record back rather than trusting the create response: the
    # parsed address is what the printer will actually put on the envelope.
    # Pingen processes PDFs asynchronously; "validating" means it has not
    # finished yet. Poll until the status leaves "validating" (up to 30 s).
    import time as _time
    for _attempt in range(10):
        rec = pingen("GET", f"/organisations/{org}/letters/{letter_id}", token)
        attrs = rec["data"]["attributes"]
        if attrs.get("status") != "validating":
            break
        print(f"  Pingen still validating ({_attempt + 1}/10) — waiting 3 s...")
        _time.sleep(3)
    parsed = attrs.get("address") or ""
    mismatch = address_mismatch(letter["address"], parsed)

    ledger_append({"at": now_iso(), "cmd": "prepare", "task": args.task,
                   "letter": letter_id, "document": os.path.basename(real),
                   "bytes": size, "sha256": uploaded_sha, "declared": letter["address"],
                   "parsed": parsed, "matched": not mismatch,
                   "delivery": letter["delivery"]})

    print(f"Uploaded to Pingen as letter {letter_id}. NOT posted.")
    print(f"  document : {os.path.basename(real)} ({attrs.get('file_pages')} page(s))")
    print(f"  delivery : {letter['delivery']}")
    print(f"  price    : {attrs.get('price_currency') or '?'} "
          f"{attrs.get('price_value') or '?'}")
    print(f"  status   : {attrs.get('status')}")
    if mismatch:
        print("\nADDRESS MISMATCH — this letter will NOT be allowed to post:\n")
        print(mismatch)
        print("\n         Fix the address block in the PDF so it sits in the\n"
              "         envelope window (first baseline 64mm from the top,\n"
              "         25mm from the left), then run prepare again.")
        sys.exit(2)
    if attrs.get("status") != PINGEN_OK_STATUS:
        print(f"\nPINGEN REJECTED THE LAYOUT — status {attrs.get('status')!r}, "
              f"not {PINGEN_OK_STATUS!r}.")
        print("         The address text read correctly and the layout pre-flight\n"
              "         found none of Pingen's published faults, so Pingen has a\n"
              "         reason this machine cannot measure. Open the letter in\n"
              "         Pingen to read it; report it as a finding rather than\n"
              "         guessing a new position.")
        sys.exit(2)
    print("\nAddress check PASSED. Pingen read exactly the address the task "
          "declared, and grades the letter 'valid'.")


def cmd_send(args):
    prior = already_sent(args.task)
    if prior:
        sys.exit(f"REFUSED: task {args.task} was already posted at "
                 f"{prior.get('at')} as letter {prior.get('letter')}. "
                 "A letter cannot be unposted; refusing to post it twice.")

    prep = last_prepared(args.task)
    if not prep:
        sys.exit(f"REFUSED: task {args.task} has not been prepared. Run\n"
                 f"         python3 scripts/send-letter.py prepare {args.task}\n"
                 "         first, so the address Pingen read can be checked "
                 "before anything is printed.")

    letter = load_approved(args.task, require_approval=True)

    # THE LETTER POSTED IS THE LETTER APPROVED (see "The approved copy").
    # First: Pingen holds what prepare uploaded, so the file checked here must
    # be those same bytes. A prepare row from before this check has no hash.
    real, _size = load_document(letter["document"], args.task)
    disk_sha = sha256_file(real)
    if prep.get("sha256") != disk_sha:
        sys.exit(f"REFUSED: task {args.task} — the file on disk is not the one prepare uploaded "
                 f"to Pingen as letter {prep['letter']}"
                 + ("" if prep.get("sha256") else " (that prepare recorded no fingerprint)")
                 + f". Run\n         python3 scripts/send-letter.py prepare {args.task}\n"
                 "         again, so the letter Pingen holds is the one checked.")
    problem, how = approved_copy_problem(args.task, real, letter.get("fields") or {})
    if problem:
        sys.exit(f"REFUSED: task {args.task} ({letter['taskName']}) — this is not the letter "
                 f"Kevin approved: {problem}.\n"
                 "         Nothing is posted. Submit the changed letter for approval with the\n"
                 "         PDF attached (agent-dispatch.py submit ... --attach <file>), so Kevin\n"
                 "         sees the words that will go, then prepare and send again.")

    token, org = pingen_token(), org_id()
    letter_id = prep["letter"]

    # Re-read the live record. The prepare ledger row is a note about the past;
    # this is the state the printer will act on.
    rec = pingen("GET", f"/organisations/{org}/letters/{letter_id}", token)
    attrs = rec["data"]["attributes"]
    mismatch = address_mismatch(letter["address"], attrs.get("address") or "")
    if mismatch:
        print("REFUSED: the address Pingen read does not match the approved "
              "task.\n")
        print(mismatch)
        sys.exit(2)
    # Both gates again, against the LIVE record rather than the prepare ledger
    # row. A letter graded anything but "valid" cannot post even when the
    # address text is word-perfect — measured, see PINGEN_OK_STATUS.
    if attrs.get("status") != PINGEN_OK_STATUS:
        sys.exit(f"REFUSED: letter {letter_id} is at status "
                 f"{attrs.get('status')!r}, not {PINGEN_OK_STATUS!r}. Either it "
                 "has already been sent, or Pingen will not accept its layout. "
                 f"Run prepare again to see which.")

    pingen("PATCH", f"/organisations/{org}/letters/{letter_id}/send", token, {
        "data": {"id": letter_id, "type": "letters", "attributes": {
            "delivery_product": letter["delivery"],
            "print_mode": "simplex",
            "print_spectrum": "grayscale",
        }}})

    # DID IT ACTUALLY GO? (finding 20261015-agent-dispatch-916)
    #
    # The send PATCH returns `submitted` at once and prints nothing. Poll until the
    # status leaves that transient state (up to 30 s, the same shape as prepare's
    # validating poll), then judge the status Pingen settled on. Claiming a post off
    # the PATCH alone is how a letter sat at awaiting_credits reading as sent.
    import time as _time
    for _attempt in range(10):
        after = pingen("GET", f"/organisations/{org}/letters/{letter_id}", token)
        a2 = after["data"]["attributes"]
        if a2.get("status") != PINGEN_SENDING:
            break
        _time.sleep(3)
    status = a2.get("status")
    posted = status in PINGEN_POSTED
    blocked = status in PINGEN_NOT_POSTED
    price = f"{a2.get('price_currency')} {a2.get('price_value')}"
    ledger_append({"at": now_iso(), "cmd": "send", "task": args.task,
                   "letter": letter_id, "taskName": letter["taskName"],
                   "outcome": letter["outcome"], "address": letter["address"],
                   "delivery": letter["delivery"], "status": status,
                   "posted": posted, "price": price,
                   "document": os.path.basename(real), "sha256": disk_sha,
                   "approvedCopy": how})
    # The dated trail (Kevin, 8 Sep 2026): the post goes on the task, dated. It says
    # what happened, so a letter nobody printed never leaves a note saying posted.
    stamp = datetime.now().strftime("%d %b %Y %H:%M")
    if posted:
        line = (f"[{stamp} — send-letter] SENT: letter {letter_id} posted via Pingen to "
                f"{(letter['address'] or ['?'])[0]} ({letter['delivery']}, {price})")
    elif blocked:
        line = (f"[{stamp} — send-letter] NOT POSTED: letter {letter_id} is held by Pingen at "
                f"{status!r} — the account needs credit. Nothing has been printed or posted "
                f"({letter['delivery']}, {price}).")
    else:
        line = (f"[{stamp} — send-letter] POSTING NOT CONFIRMED: letter {letter_id} reads "
                f"{status!r} at Pingen, which is neither posted nor a known hold. Treat it as "
                f"NOT posted until checked ({letter['delivery']}, {price}).")
    try:
        live = get_task(args.task).get("fields", {}) or {}
        notes = (str(live.get(AF["notes"]) or "").rstrip() + "\n\n" + line).strip()[-90000:]
        airtable("PATCH", f"https://api.airtable.com/v0/{BASE_ID}/{TASKS}/{args.task}",
                 {"fields": {AF["notes"]: notes}})
    except (SystemExit, Exception) as e:                     # noqa: BLE001
        print(f"WARNING: the send stamp could not be written ({line_kind(posted, blocked)}): {e}",
              file=sys.stderr)
    if not posted:
        print(f"\nNOT POSTED. Letter {letter_id} is at status {status!r}.", file=sys.stderr)
        if blocked:
            print("         The Pingen account has no credit, so nothing was printed.\n"
                  "         Top the account up, then run this same send again: the\n"
                  "         ledger records this attempt as posted=false, so the retry\n"
                  "         is allowed.", file=sys.stderr)
        else:
            print("         This status is neither a post nor a known hold, so the\n"
                  "         letter is reported as NOT posted rather than guessed at.\n"
                  "         Check it in Pingen before sending again.", file=sys.stderr)
        print(f"  to     : {'; '.join(letter['address'])}", file=sys.stderr)
        print(f"  ledger : {SENT_LEDGER}", file=sys.stderr)
        sys.exit(1)
    print(f"Posted. Letter {letter_id} is now {status}.")
    print(f"  to     : {'; '.join(letter['address'])}")
    print(f"  cost   : {price}")
    print(f"  ledger : {SENT_LEDGER}")


def cmd_selftest(args):
    """Offline checks. Never touches Pingen, Airtable, or the network."""
    cases = []

    def check(name, fn):
        try:
            cases.append((name, bool(fn())))
        except Exception:
            cases.append((name, False))

    good = ("POST:\nCorporation Tax\nHM Revenue and Customs\nBX9 1AX\n"
            "United Kingdom\nDOCUMENT: ~/knowledge-os/attachments/a.pdf\n"
            "DELIVERY: fast\n---\nnotes here")
    check("parses a well-formed letter",
          lambda: parse_letter_output(good)["address"][0] == "Corporation Tax")
    check("reads DELIVERY",
          lambda: parse_letter_output(good)["delivery"] == "fast")
    check("defaults DELIVERY to cheap",
          lambda: parse_letter_output(good.replace("DELIVERY: fast\n", ""))
          ["delivery"] == "cheap")
    check("notes are not part of the address",
          lambda: "notes here" not in parse_letter_output(good)["address"])

    def refuses(text, why):
        try:
            parse_letter_output(text)
            return False
        except EmailFormatError:
            return True

    check("refuses an email TO: block",
          lambda: refuses(good.replace("POST:", "TO:"), "email"))
    check("refuses a missing DOCUMENT",
          lambda: refuses(good.replace(
              "DOCUMENT: ~/knowledge-os/attachments/a.pdf\n", ""), "no doc"))
    check("refuses a two-line address",
          lambda: refuses("POST:\nA\nB\nDOCUMENT: x.pdf", "too short"))
    check("refuses an unknown delivery product",
          lambda: refuses(good.replace("DELIVERY: fast", "DELIVERY: pigeon"),
                          "bad product"))
    check("refuses an address line after DOCUMENT",
          lambda: refuses(good.replace("DELIVERY: fast", "Stray Line"), "stray"))

    # The regression the whole script exists for.
    declared = ["Self Assessment", "HM Revenue and Customs", "BX9 1AS",
                "United Kingdom"]
    check("HMRC 'To:' defect is caught",
          lambda: bool(address_mismatch(
              declared, "To:\nSelf Assessment\nHM Revenue and Customs\n"
                        "BX9 1AS\nUnited Kingdom")))
    check("a clean address matches",
          lambda: not address_mismatch(
              declared, "Self Assessment\nHM Revenue and Customs\nBX9 1AS\n"
                        "United Kingdom"))
    check("case and spacing differences still match",
          lambda: not address_mismatch(
              declared, "SELF  ASSESSMENT\nHM Revenue & Customs\nBX9  1AS\n"
                        "United Kingdom"))
    check("a wrong postcode is caught",
          lambda: bool(address_mismatch(
              declared, "Self Assessment\nHM Revenue and Customs\nBX9 1AX\n"
                        "United Kingdom")))
    check("a reference line read as an address is caught",
          lambda: bool(address_mismatch(
              declared, "Reference: 623 C 8402124449 Re: BriEain Holdings "
                        "Limited")))

    for name, ok in cases:
        print(("PASS " if ok else "FAIL ") + name)
    failed = [n for n, ok in cases if not ok]
    if failed:
        sys.exit(f"selftest FAILED: {', '.join(failed)}")
    print(f"\n{len(cases)} checks passed.")


def main():
    p = argparse.ArgumentParser(
        description="Post an approved letter via Pingen.",
        epilog="There is no --force. The only source of a letter is an "
               "approved Correspondence task.")
    sub = p.add_subparsers(dest="cmd", required=True)
    for name, help_text in (
            ("preview", "parse and print an approved task, never uploads"),
            ("prepare", "upload without posting and check the parsed address"),
            ("send", "post a prepared, approved letter")):
        s = sub.add_parser(name, help=help_text)
        s.add_argument("task", help="Airtable task record id (recXXXXXXXXXXXXXX)")
    sub.add_parser("health", help="Pingen reachability and organisation check")
    sub.add_parser("selftest", help="offline parser checks, never posts")

    args = p.parse_args()
    if getattr(args, "task", None) and not re.fullmatch(r"rec[A-Za-z0-9]{14}",
                                                        args.task):
        sys.exit(f"ERROR: {args.task!r} is not an Airtable record id")
    {"preview": cmd_preview, "prepare": cmd_prepare, "send": cmd_send,
     "health": cmd_health, "selftest": cmd_selftest}[args.cmd](args)


if __name__ == "__main__":
    main()
