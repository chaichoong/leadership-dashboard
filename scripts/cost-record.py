#!/usr/bin/env python3
"""cost-record.py: the gated door through which an agent changes or adds a fixed cost record.

WHY THIS EXISTS (9 Oct 2026, finding 20261007-agent-dispatch-789)
Kevin approved the Loom downgrade (Business + AI to Business, from 24 Oct 2026) on 7 Oct, and the
approved card said the robot would then update the Loom cost record. No command wrote the Costs
table, a direct Airtable write is refused to the robots, so the cost record stayed at the old price
and the task sat on a TOOL wall. This is the door, modelled on scripts/tenancy-record.py.

WIDENED (Kevin, 14 Oct 2026)
Every recurring cost goes in, with its end date when it has one, and a policy that has lapsed is
marked inactive, so the reports stay true. The door could only change Expected Cost. On 3 Oct a card
he approved promised a new insurance finance line whose last payment is 28 Jun 2027, and the row that
was added carries no End Date; the same day 7 costs past their End Date were still counted in Monthly
Costs. So: an End Date write, an Inactive write, a new cost, and a read-only list of counted costs
whose End Date has passed (which agent-dispatch.py turns into one task a day).

END DATE means the date of the LAST expected payment. The Airtable field is "Last Payment Date"; the
dashboard labels it End Date (js/config.js F.costEndDate). A new recurring cost always says its end:
a date, or "no end date".

WHAT A WRITE NEEDS
  * --task: an Airtable task Kevin approved, "Approved as-is" or "Approved with minor edits", with the
    marks only a real approval leaves (scripts/approval_evidence.py, through tenancy-record.py
    approval_problem). Minor edits (accepted 18 Nov 2026, finding 20261016-agent-dispatch-945: Kevin's
    note on that card was information, not an edit, and the cost was never written): with no note there
    was no edit, so the card counts as it stands. With a note, `agent-dispatch.py revise` must have
    applied it (the rule `complete` already holds), and a line counts only when it is in BOTH the text
    he approved (revise archives it in Notes) and the card as revised, so a line his edit changed, or
    one added after he read the card, is refused and goes on a fresh card.
  * The approved Agent Output (below the last Your step divider when a YOUR STEP block sits on top,
    tenancy-record.py approved_original) carries the exact line, each on its own line:
        RECORD CHANGE: <cost id> Expected Cost = <amount>
        RECORD CHANGE: <cost id> End Date = <YYYY-MM-DD>      (or "= none" to clear it: no end any more)
        RECORD CHANGE: <cost id> Payment Status = Inactive
        RECORD NEW COST: <name> | <amount> | <frequency> | due <day> | first <YYYY-MM-DD> | ends <YYYY-MM-DD>
        RECORD NEW COST: <name> | <amount> | <frequency> | due <day> | first <YYYY-MM-DD> | no end date
    where <day> is a day of the month (1 to 31) or, on a Weekly, Fortnightly or 4-Weekly cost, a WEEKDAY in words
    ("due Friday"): the due day written is then the day of the month of the FIRST PAYMENT, and the weekday is kept
    in words in the output, the ledger and the comment on the cost (due_spec). Backticks round a field or round the
    line are stripped. A due day no reading gives is never written as NOT FOUND: the line is refused, and `owed`
    says the line cannot be read rather than answering "nothing owed".
    and the command's own arguments must say the same thing.
  * A cost proven to be in the Costs table (a list read by RECORD_ID, never a GET by id, which
    ignores the table in the URL). Every linked id on a new cost is proven the same way in its table.

WHAT A WRITE DOES
  Writes the field (a Number or a date string, no typecast), reads it back from the table and fails
  loudly if it did not land, leaves a dated comment on the cost (what changed, from what, which task
  asked, why), and appends one line to LEDGER. A write whose comment then fails is said (exit 1),
  never undone. `inactive` sets both status fields (the LEGACY Payment Status every report filters on,
  CLAUDE.md, and Cost Status (New)) and refuses a cost with no End Date: an ended cost says when it
  ended. `new` creates one cost, In Payment, and refuses a name the table already holds; a re-run of
  the same approved create answers with the row it made.

WHAT IT NEVER DOES
  Write any other field: never a name, a due day, a frequency or an account on an existing cost, and
  never a status other than Inactive. Never deletes a cost. Moves no money.
  LIMIT, as for approval_evidence: every field is written with the token the agents hold, so a
  deliberate forgery still passes. This stops the lazy and the accidental route.

USAGE
  cost-record.py show COST                                      the record and its comments (read only)
  cost-record.py ended [--grace 5]                              counted costs past their End Date (read only)
  cost-record.py owed TASK                                      what the task's approved card still owes (read only)
  cost-record.py note-applied TASK --output-file F --why "..."  Kevin's minor-edits note was information: record
                                                                that no text changed, in the agent's own words
  cost-record.py payments --payee "lemonade" [--amount 37.58] [--days 120]
                                                                payments to a payee, oldest first (read only)
  cost-record.py expected COST 16.36 --task T --why "..."       Expected Cost, on an approved line. A MONTHLY figure
                                                                for every frequency (a 150 weekly cost is 650.00)
  cost-record.py end COST 2027-06-28 --task T --why "..."       End Date (or none), on an approved line
  cost-record.py inactive COST --task T --why "..."             Payment Status Inactive, on an approved line
  cost-record.py new --name "..." --expected 31.27 --frequency Monthly   (--expected is PER PAYMENT, as the card
      says it; a non-Monthly cost is stored as its monthly equivalent, see PER_PAYMENT_TO_MONTHLY)
      --due-day 28 --first-payment 2026-10-28
      (--end-date 2027-06-28 | --no-end-date) [--like COST] [--business REC] [--category REC]
      [--sub-category REC] [--property REC ...] --task T --why "..."
  property COST --property REC [--property REC ...] --task T --why "..."
      the houses an EXISTING cost belongs to, on a "RECORD CHANGE: recCOST Property = recA, recB" line
      --like copies Business, Category, Sub-Category and Property from the cost this one replaces;
      an explicit flag wins over it.
  add --dry-run to a write to see the gate's answer and change nothing.
"""
import argparse
import importlib.util
import json
import os
import re
import sys
from datetime import datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

# tenancy-record.py's approval gate, reused rather than copied (one rule for both doors).
_spec = importlib.util.spec_from_file_location("tenancy_record_for_cost_record", os.path.join(HERE, "tenancy-record.py"))
tr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tr)
rc = tr.rc
Refused = tr.Refused
from approval_evidence import APPROVED_AT  # noqa: E402  (Approved At, by field id)

LEDGER = os.environ.get("COST_RECORD_LEDGER") or os.path.expanduser("~/knowledge-os/logs/cost-record/ledger.jsonl")

# js/config.js TABLES.costs / properties / categories / subCategories / businesses and the F.cost* field ids named
# beside each constant. tests/cost-record.test.js fails if these drift from config.js.
T_COSTS = "tblx5kvhzNEI5TFlS"
T_PROPERTIES = "tbl6f0OkAmTC2jbuG"
T_CATEGORIES = "tbleWb8ioptnEwPR8"
T_SUBCATEGORIES = "tblOTdRcPf8AgRz25"
T_BUSINESSES = "tblpqkvWJJo8Uu25q"
COST_NAME = "fldS6FYfpkhu6tJG0"              # F.costName
COST_EXPECTED = "fld9JibXkMpTeMcxw"          # F.costExpected
COST_DUE_DAY = "fld7IsfiGvKpxEwSs"           # F.costDueDay: singleSelect "1".."31", written only on a new cost
COST_PAY_STATUS = "fldXZNI96v8HgjuSh"        # F.costPayStatus: the LEGACY Payment Status every report filters on
COST_INACTIVE = "fldQJPGLFMbwVelsW"          # F.costInactive: read only
COST_END = "fldhTpqQsVAnHpTCz"               # F.costEndDate: "Last Payment Date", the dashboard's End Date
COST_STATUS_NEW = "fldWl7mp9zTC2aaaQ"        # F.costStatusNew: Cost Status (New)
COST_FREQUENCY = "fldvozTHvs5VH3lNi"         # F.costFrequency
COST_SUBCAT = "fldRO90pSCj6ahVMC"            # F.costSubCategory
COST_CATEGORY = "fldv3szZSuR2fWBFt"          # F.costCategory
COST_BUSINESS = "fldrPjvdFPCKWqeyd"          # F.costBusiness
COST_PROPERTY = "fld7nikJBPz3BoZJG"          # F.costProperty
COST_LAST_RECON = "fldeMdOxYemcJwVRD"        # F.costLastReconDate: read only, the evidence of a payment
COST_DUE_DATE = "fldmAaI8NSpBUjYQi"          # Due Date: the first payment (the airtable-cost-creator skill writes it)

# The live select options, read from the Airtable schema on 14 Oct 2026. No typecast, so a value outside these is
# refused by Airtable rather than added as a new option.
FREQUENCIES = ("Daily", "Weekly", "Monthly", "4-Weekly", "Fortnightly", "Quarterly", "Annually")

# THE SPELLINGS PEOPLE WRITE (10 Dec 2026, finding 20261204-agent-dispatch-1576). A card Kevin
# approved read "| 18.00 | Annual |". "Annual" is not "Annually", so `owed` called the approved line
# itself unreadable and `new` refused the cost with nothing anyone could do but re-approve the card:
# the one word was the whole wall. Only unambiguous spellings are read, and ONLY on the way IN: every
# value WRITTEN is still one of FREQUENCIES, so Airtable still refuses anything outside its options.
# Deliberately NOT here: "biweekly", "bimonthly" and "semi-annual" each mean two different periods in
# ordinary English, and a frequency read wrong silently changes the monthly figure the cash flow
# forecast pays out (a Weekly 150 read as Monthly is 34.62 a week).
FREQUENCY_ALIASES = {
    "annual": "Annually", "annually": "Annually", "yearly": "Annually", "per year": "Annually",
    "a year": "Annually", "every year": "Annually", "pa": "Annually", "p.a.": "Annually",
    "month": "Monthly", "per month": "Monthly", "a month": "Monthly", "every month": "Monthly",
    "pm": "Monthly", "p.m.": "Monthly",
    "week": "Weekly", "per week": "Weekly", "a week": "Weekly", "every week": "Weekly",
    "quarter": "Quarterly", "per quarter": "Quarterly", "a quarter": "Quarterly",
    "every quarter": "Quarterly", "quarterly": "Quarterly",
    "day": "Daily", "per day": "Daily", "a day": "Daily", "every day": "Daily",
    "fortnight": "Fortnightly", "per fortnight": "Fortnightly", "a fortnight": "Fortnightly",
    "every fortnight": "Fortnightly", "every 2 weeks": "Fortnightly",
    "every two weeks": "Fortnightly", "2 weekly": "Fortnightly", "two weekly": "Fortnightly",
    "4 weekly": "4-Weekly", "four weekly": "4-Weekly", "every 4 weeks": "4-Weekly",
    "every four weeks": "4-Weekly",
}


def canonical_frequency(text):
    """One of FREQUENCIES for anything a person or an agent writes for it, else None.

    Read-only: nothing here widens what is WRITTEN. Decoration (`Annual`, **Annual**) is stripped by
    the callers; this also takes a hyphen or an underscore as a space so "4-weekly" and "4 weekly"
    are one spelling, and drops a trailing full stop."""
    t = squash(str(text or "")).strip("`*_ ").rstrip(".").strip()
    if not t:
        return None
    for f in FREQUENCIES:
        if f.casefold() == t.casefold():
            return f
    flat = re.sub(r"[\s_-]+", " ", t.casefold()).strip()
    hit = FREQUENCY_ALIASES.get(flat)
    if hit:
        return hit
    # "p.a." loses its stops to the rstrip above, so try the undotted form too.
    return FREQUENCY_ALIASES.get(flat.replace(".", ""))
# EXPECTED COST IS A MONTHLY FIGURE (2 Dec 2026, finding 20261201-agent-dispatch-1517). Every cost holds a
# MONTHLY-equivalent Expected Cost whatever its frequency; the cash flow forecast turns it back into the real
# payment. A RECORD NEW COST line carries the amount PER PAYMENT, as Kevin reads it ("150 | weekly" is 150 a week).
# `new` wrote that figure straight in, so a 150 weekly wage was stored as 150 a month and the forecast read 34.62 a
# week. The factors are the exact inverse of js/cashflow.js:
#   Weekly, Fortnightly, 4-Weekly, Daily: costPerOccurrence() pays monthly x 12/52, x 12/26, x 12/13, x 12/365,
#                                         so the monthly figure is per payment x 52/12, 26/12, 13/12, 365/12
#   Quarterly, Annually: the lump is monthly x 3 or x 12 (the cost-projection loop's monthsStep), so / 3 or / 12
#   Monthly: as it is.
# (numerator, denominator): monthly = per payment x numerator / denominator. tests/cost-record-monthly-equivalent
# .test.js reads costPerOccurrence back out of js/cashflow.js and fails if the two stop being inverses.
# HOW EXACT the round trip is, once the monthly figure is stored to the penny: Daily, Weekly, Fortnightly and
# 4-Weekly read back exact to the penny. Quarterly and Annually read back within pennies, because a third or a
# twelfth of the price does not always fit in whole pennies: 100 a quarter is stored as 33.33 and reads back
# 99.99; 935 a year is stored as 77.92 and reads back 935.04.
PER_PAYMENT_TO_MONTHLY = {"Monthly": (1, 1), "Weekly": (52, 12), "Fortnightly": (26, 12), "4-Weekly": (13, 12),
                          "Daily": (365, 12), "Quarterly": (1, 3), "Annually": (1, 12)}
PER_WORDS = {"Monthly": "a month", "Weekly": "a week", "Fortnightly": "a fortnight", "4-Weekly": "every 4 weeks",
             "Daily": "a day", "Quarterly": "a quarter", "Annually": "a year"}


def monthly_equivalent(per_payment, freq):
    """The Expected Cost (monthly) that the forecast turns back into `per_payment` for `freq`, to the penny."""
    num, den = PER_PAYMENT_TO_MONTHLY[freq]
    return (Decimal(str(per_payment)) * num / den).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def per_payment_of(monthly, freq):
    """The payment the forecast makes from a monthly Expected Cost (the forward direction), to the penny."""
    num, den = PER_PAYMENT_TO_MONTHLY[freq]
    return (Decimal(str(monthly)) * den / num).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def monthly_words(monthly, freq):
    """What a monthly Expected Cost means for a cost paid at `freq`: "£160.00 a month, which is £36.92 a week on
    this Weekly cost". `expected` and RECORD CHANGE ... Expected Cost stay MONTHLY; this says it per payment, so
    no one reads a weekly row's 160 as 160 a week. None for a Monthly cost or an unknown frequency."""
    if freq not in PER_PAYMENT_TO_MONTHLY or freq == "Monthly":
        return None
    return (f"{money(monthly)} a month, which is {money(per_payment_of(monthly, freq))} {PER_WORDS[freq]} on this "
            f"{freq} cost")


def stored_words(per_payment, stored, freq):
    """Both figures in plain words, for the dry run, the result, the ledger and the comment."""
    if freq == "Monthly":
        return f"{money(per_payment)} a month, stored as it is because Expected Cost holds a monthly figure"
    return (f"{money(per_payment)} {PER_WORDS[freq]}, stored as {money(stored)} a month, because Expected Cost holds "
            "a monthly figure")


# MIRRORS isCostActive in js/shared.js: what every report counts. Inactive ticked, or any other status, is out.
ACTIVE_STATUSES = ("In Payment", "Overdue")
# A last instalment can land a few days after its End Date (a weekend, a bank holiday), so a cost is only listed as
# ended once this many days have passed.
ENDED_GRACE_DAYS = 5

# One line each: [ \t] never crosses a line break, so a value can never be read off the next line (review, 14 Oct
# 2026: "End Date =" then "none" on its own line would otherwise clear a date).
CHANGE_RE = re.compile(r"^RECORD CHANGE:[ \t]*(?P<cost>rec[A-Za-z0-9]{14})[ \t]+"
                       r"(?P<label>Expected Cost|End Date|Payment Status|Property)[ \t]*=[ \t]*(?P<value>[^\n]+?)[ \t]*$", re.M)
# A card line arrives as Kevin's agents write it, and they write markdown: a backtick round the line, a bullet, a
# blockquote. Anchored hard to the start of the line, this matched NONE of those, and an unmatched line is invisible
# (19 Nov 2026, finding 20261119-agent-dispatch-1365: the approved Roy pay line was written in backticks, NEW_RE
# matched nothing, `owed` answered [] and a close would have passed with the cost unwritten). The decoration is
# allowed in and stripped; the words and the six fields are unchanged.
NEW_RE = re.compile(r"^[ \t>*\-_`]*RECORD NEW COST:[ \t]*(?P<body>[^\n]+?)[ \t`*_]*$", re.M)
# The backstop for the same failure: a line that MEANS to be a cost line (it names RECORD NEW COST and a colon) and
# that NEW_RE still cannot read is reported by `owed`, never dropped. Prose about a cost line has no colon. A line
# carrying a dated stamp ("29 Oct 2026") is a quote of another task in the track record, not a line on this card
# (the same rule PURCHASE_CLEARED_RE keeps), so it is left where it is.
NEW_INTENT_RE = re.compile(r"^(?![^\n]*\d{1,2} [A-Z][a-z]{2} \d{4})[^\n]*RECORD NEW COST[ \t]*:[^\n]*$", re.M | re.I)
# Up to £9,999,999.99, with or without thousands commas; a leading zero group ("0,500") is not an amount.
AMOUNT_RE = re.compile(r"^(?:£|GBP)?\s*((?:[1-9]\d{0,2},\d{3}|[1-9],\d{3},\d{3}|\d{1,7})(?:\.\d{1,2})?)$", re.I)
DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def amount(text):
    """A pounds amount as a Decimal to the penny, or None: '16.36', '£16.36', '£ 16.36' and 'GBP 16.36' read the
    same, and '£1,234.50' is 1234.50 (an annual premium is written with its comma)."""
    m = AMOUNT_RE.match(" ".join(str(text or "").split()))
    if not m:
        return None
    try:
        return Decimal(m.group(1).replace(",", "")).quantize(Decimal("0.01"))
    except InvalidOperation:
        return None


def day(text):
    """A YYYY-MM-DD string for a real calendar date, or None."""
    t = str(text or "").strip()
    return t if DAY_RE.match(t) and rc.parse_day(t) else None


def squash(text):
    return " ".join(str(text or "").split())


def name_key(text):
    """Two cost names are the same cost when they match ignoring case and spacing."""
    return squash(text).casefold()


def load_cost(cost_id):
    if not tr.REC_RE.fullmatch(cost_id or ""):
        raise Refused(f"{cost_id!r} is not a record id")
    row = tr._one(T_COSTS, cost_id)
    if not row:
        raise Refused(f"{cost_id} is not a cost (no row with that id in the Costs table)")
    return row


APPROVED_OUTCOMES = ("Approved as-is", "Approved with minor edits")
# What `agent-dispatch.py revise` writes into Notes when it applies Kevin's minor edit: its EDITS_APPLIED_MARK, his
# note on one line, then the text he approved under this heading. Kept identical to scripts/agent-dispatch.py
# (tests/payment-run-paid-off-list-945.test.js reads both).
EDITS_APPLIED_MARK = "EDITS APPLIED:"
EDITS_ARCHIVE_HEAD = "--- TEXT KEVIN APPROVED, BEFORE THE EDIT ---"
EDITS_BLOCK_RE = re.compile(r"^\[(?P<stamp>\d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2})[^\]\n]*\] "
                            + re.escape(EDITS_APPLIED_MARK) + r"[^\n]*\n\n" + re.escape(EDITS_ARCHIVE_HEAD) + r"\n",
                            re.M)
# The next dated Notes entry ends the archived text, so a line written into a later note never counts as read.
NOTE_ENTRY_RE = re.compile(r"\n\n\[\d{1,2} [A-Z][a-z]{2} \d{4}")


def text_before_edit(notes, approved_at):
    """The text Kevin approved, as `revise` archived it, from the FIRST edit applied at or after his approval (a
    second revise archives the first revision, not his text), or None when no edit was applied since he approved."""
    try:
        when = datetime.fromisoformat(str(approved_at or "").replace("Z", "+00:00"))
    except ValueError:
        return None
    if when.tzinfo is None:
        return None
    when = when.replace(second=0, microsecond=0)
    text = str(notes or "")
    for m in EDITS_BLOCK_RE.finditer(text):
        try:
            stamped = datetime.strptime(m.group("stamp"), "%d %b %Y %H:%M").replace(tzinfo=rc.LONDON)
        except ValueError:
            continue
        if stamped < when:
            continue
        body = text[m.end():]
        nxt = NOTE_ENTRY_RE.search(body)
        return body[:nxt.start()] if nxt else body
    return None


def approved_lines(task):
    """The approved card's text, or Refused: Kevin approved this task for real, and every line returned is one he
    read. See WHAT A WRITE NEEDS above for what "Approved with minor edits" takes."""
    f = task.get("fields") or {}
    why = tr.approval_problem(task)
    if why:
        raise Refused(why)
    outcome = rc.sel(f.get(tr.TK["approvalOutcome"]))
    if outcome not in APPROVED_OUTCOMES:
        raise Refused(f"task {task['id']} was {outcome}, not Approved as-is or Approved with minor edits")
    text = tr.approved_original(f.get(tr.TK["agentOutput"]))
    if outcome == "Approved as-is" or not squash(f.get(tr.TK["approvalFeedback"])):
        return text
    before = text_before_edit(f.get(tr.TK["notes"]), f.get(APPROVED_AT))
    if before is None:
        raise Refused(f"task {task['id']} was Approved with minor edits and his note has not been applied to the card: "
                      f"run agent-dispatch.py revise {task['id']} --output-file <file> first (complete asks the same), "
                      "then only the lines his edit left alone can be written. If his note changes nothing in the "
                      f"text (it is information), record that instead: cost-record.py note-applied {task['id']} "
                      "--output-file <the card's text, unchanged> --why \"<why no text changed, in words>\"")
    original = tr.approved_original(before)
    read = {squash(x) for x in original.splitlines() if squash(x)}
    # A RECORD CHANGE line his edit changed counts only when its new value is one his note names, on a line he
    # read for the same cost and field: "make it 15.99" made 16.36 into 15.99 (review of PR #982).
    amounts, dates = note_values(f.get(tr.TK["approvalFeedback"]))
    asked = {(m.group("cost"), m.group("label")) for m in CHANGE_RE.finditer(original)}
    keep = []
    for x in text.splitlines():
        m = CHANGE_RE.match(x)
        if squash(x) in read or (m and (m.group("cost"), m.group("label")) in asked and (
                (m.group("label") == "Expected Cost" and amount(m.group("value")) in amounts)
                or (m.group("label") == "End Date" and day(m.group("value")) in dates))):
            keep.append(x)
    return "\n".join(keep)


# The values a minor-edit note names: £ amounts and figures written with pence, and dates written 2026-10-24 or
# 24 Oct 2026. A bare number counts when it is written as money ("16 pounds"), follows "make it", "change it to",
# "set it to" or "should be", or sits in a note that names money at all ("the price is 16 now"): a note that says
# "make it 16" must never let 16.36 through (re-review of PR #982). Otherwise "due 28" or "2 houses" is no price.
NOTE_AMOUNT_RE = re.compile(r"(?:£|\bGBP\s*)\s?(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)"
                            r"|(?<![\d.,])(\d+\.\d{2})(?![\d.])", re.I)
NUMBER = r"(\d{1,7}(?:\.\d{1,2})?)(?![\d.])"
NOTE_BARE_AMOUNT_RES = (
    re.compile(r"(?<![\d.,])" + NUMBER + r"\s*(?:pounds?|quid|gbp)\b", re.I),
    re.compile(r"\b(?:make it|change it to|change to|set it to|set to|should be)\s+£?" + NUMBER, re.I),
)
NOTE_MONEY_WORD_RE = re.compile(r"£|\b(?:pounds?|quid|gbp|price|cost|costs|amount|fee|charge|premium|rent|"
                                r"per month|a month|monthly|per year|a year|annual)\b", re.I)
NOTE_ANY_NUMBER_RE = re.compile(r"(?<![\d.,/-])" + NUMBER + r"(?![\d/-])")
NOTE_ISO_RE = re.compile(r"\b(\d{4}-\d{2}-\d{2})\b")
NOTE_WORD_DATE_RE = re.compile(r"\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3})[a-z]*\.?,?\s+(\d{4})\b")
MONTHS = {m: i for i, m in enumerate(("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov",
                                      "dec"), 1)}


def note_values(text):
    """(amounts, dates) Kevin's note names, as Decimals to the penny and YYYY-MM-DD strings."""
    text = str(text or "")
    amounts = {amount(a or b) for a, b in NOTE_AMOUNT_RE.findall(text)}
    for rx in NOTE_BARE_AMOUNT_RES:
        amounts |= {amount(x) for x in rx.findall(text)}
    if NOTE_MONEY_WORD_RE.search(text):
        # Dates are taken out first, so a day or a year in "from 24 Oct 2026" is never read as a price.
        plain = NOTE_WORD_DATE_RE.sub(" ", NOTE_ISO_RE.sub(" ", text))
        amounts |= {amount(x) for x in NOTE_ANY_NUMBER_RE.findall(plain)}
    amounts -= {None}
    dates = {day(x) for x in NOTE_ISO_RE.findall(text)}
    for d, mon, y in NOTE_WORD_DATE_RE.findall(text):
        if mon.lower() in MONTHS:
            dates.add(day("%s-%02d-%02d" % (y, MONTHS[mon.lower()], int(d))))
    return amounts, dates - {None}


def note_value_problem(task, values):
    """'' unless Kevin approved with minor edits and his note names a value this write does not carry: a line he
    asked to change is never written unchanged (review of PR #982). `values` is {"amount": Decimal or None,
    "dates": [YYYY-MM-DD, ...]}: an amount the note does not name, when it names one, is refused, and so is a
    write none of whose dates the note names, when it names a date."""
    f = task.get("fields") or {}
    if rc.sel(f.get(tr.TK["approvalOutcome"])) != "Approved with minor edits":
        return ""
    note = squash(f.get(tr.TK["approvalFeedback"]))
    amounts, dates = note_values(note)
    if values.get("amount") is not None and amounts and values["amount"] not in amounts:
        return (f"Kevin approved task {task['id']} with the note \"{note[:120]}\", which names "
                f"{', '.join(money(a) for a in sorted(amounts))}, and this writes {money(values['amount'])}: his edit "
                "is applied first (agent-dispatch.py revise), then the value his note gives is written, or it goes on a "
                "fresh card")
    given = [d for d in values.get("dates") or [] if d]
    if given and dates and not set(given) & dates:
        return (f"Kevin approved task {task['id']} with the note \"{note[:120]}\", which names "
                f"{', '.join(sorted(dates))}, and this writes {', '.join(given)}: his edit is applied first "
                "(agent-dispatch.py revise), then the date his note gives is written, or it goes on a fresh card")
    return ""


def same_value(label, card_value, value):
    if label == "Property":
        # A SET of record ids, however the card separated them, because "the houses on this cost"
        # has no order. Anything that is not a record id on the line makes it no match, so a typo
        # refuses rather than quietly writing a shorter list (31 Oct 2026, finding
        # 20261031-agent-dispatch-1151).
        parts = [q for q in re.split(r"[,\s]+", squash(card_value)) if q]
        if not parts or any(not tr.REC_RE.fullmatch(q) for q in parts):
            return False
        return sorted(set(parts)) == sorted(set(value))
    if label == "Expected Cost":
        return amount(card_value) == value
    if label == "End Date":
        return (day(card_value) or ("none" if squash(card_value).casefold() == "none" else None)) == value
    return squash(card_value) == value


def change_problem(task, cost_id, label, value):
    """'' when Kevin approved THIS change to THIS cost on this task, else why not."""
    try:
        text = approved_lines(task)
    except Refused as e:
        return str(e)
    for m in CHANGE_RE.finditer(text):
        if m.group("cost") == cost_id and m.group("label") == label and same_value(label, m.group("value"), value):
            return note_value_problem(task, {"amount": value if label == "Expected Cost" else None,
                                             "dates": [value] if label == "End Date" else []})
    shown = ", ".join(value) if isinstance(value, list) else value
    return (f"the card Kevin approved (task {task['id']}) has no line 'RECORD CHANGE: {cost_id} {label} = {shown}'"
            f"{edited_hint(task)}: put the change on a card for him to approve (one tap)")


def edited_hint(task):
    """Said when a line is missing after a minor edit, so the robot knows why a line it can see did not count."""
    f = task.get("fields") or {}
    if rc.sel(f.get(tr.TK["approvalOutcome"])) == "Approved with minor edits" and squash(f.get(tr.TK["approvalFeedback"])):
        return (" that he read and his edit left alone (after a minor edit only a line in both the text he approved "
                "and the revised card counts)")
    return ""


# A WEEKLY COST DUE ON A WEEKDAY (19 Nov 2026, finding 20261119-agent-dispatch-1365)
WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
# Only a cost paid by the week has a weekday: "due Friday" on a Monthly cost is not a day of the month.
WEEKDAY_FREQUENCIES = ("Weekly", "Fortnightly", "4-Weekly")


def due_spec(field, first, freq):
    """(day of the month, weekday in words or None, problem) from a card's due field or --due-day.

    THE CONVENTION, explicit here and in the usage above (19 Nov 2026, finding
    20261119-agent-dispatch-1365, and Kevin's rule "a date the policy papers leave out is on the first payment"):
    Kevin approved Roy's pay as a weekly cost "due Friday". Airtable's Due Day is a 1-31 single select and holds no
    weekday, --due-day took 1-31 only, and so the approved line had no route at all. A weekly cost now records its
    due day as the DAY OF THE MONTH OF ITS FIRST PAYMENT, and the weekday is kept in words beside it (in the
    output, the ledger line and the dated comment on the cost) so nothing the card said is lost.

    The weekday must be the weekday the first payment falls on: they are two readings of one date, so a mismatch is
    one of them being wrong and is refused rather than written. With no first payment yet there is nothing to take
    the day from, and "NOT FOUND" is never written: that is refused too, and the first payment is read off the bank
    (`cost-record.py payments`)."""
    t = squash(field).strip("`*_ ")
    if re.fullmatch(r"\d{1,2}", t):
        n = int(t)
        if not 1 <= n <= 31:
            return None, None, f"the due day must be a day of the month, 1 to 31, not {t}"
        return n, None, ""
    name = next((w for w in WEEKDAYS if w.casefold() == t.casefold()), None)
    if not name:
        return None, None, (f"the due day must be a day of the month (1 to 31) or a weekday in words "
                            f"({', '.join(WEEKDAYS)}), not {t!r}")
    if freq not in WEEKDAY_FREQUENCIES:
        return None, None, (f"only a {', '.join(WEEKDAY_FREQUENCIES)} cost is due on a weekday; this one is {freq}, "
                            "so its due day is a day of the month (1 to 31)")
    if not first:
        return None, None, (f"a {freq} cost due {name} records the day of the month of its FIRST PAYMENT, and this "
                            "one has no first payment yet: read it off the bank (cost-record.py payments --payee "
                            "<who it is paid to>) and resubmit the line with that date. A date is never written as "
                            "NOT FOUND")
    d = rc.parse_day(first)
    if d is None:
        return None, None, f"the first payment ({first!r}) is not a real date written YYYY-MM-DD"
    if WEEKDAYS[d.weekday()] != name:
        return None, None, (f"the card says due {name} but its first payment {first} is a "
                            f"{WEEKDAYS[d.weekday()]}: one of the two is wrong, so put the corrected line on a card "
                            "for Kevin rather than writing a due day neither of them gives")
    return d.day, name, ""


def parse_new_line(body):
    """The six parts of a RECORD NEW COST line as a dict, or None when the line is not that shape.

    A field may be written in backticks or bold, as Kevin's agents write markdown (`due Friday`); the decoration is
    stripped and the value read. The due field is a day of the month or a weekday (see due_spec)."""
    parts = [squash(p).strip("`*_ ") for p in body.split("|")]
    if len(parts) != 6 or not parts[0]:
        return None
    freq = canonical_frequency(parts[2])
    due = re.fullmatch(r"due[ \t]+(.+)", parts[3], re.I)
    first = re.fullmatch(r"first[ \t]+(\S+)", parts[4], re.I)
    if parts[5].casefold() == "no end date":
        end = ""
    else:
        m = re.fullmatch(r"ends[ \t]+(\S+)", parts[5], re.I)
        end = day(m.group(1)) if m else None
    first_day = day(first.group(1)) if first else None
    if amount(parts[1]) is None or not freq or not due or not first_day or end is None:
        return None
    due_day, weekday, problem = due_spec(due.group(1), first_day, freq)
    if problem:
        return None
    return {"name": parts[0], "expected": amount(parts[1]), "frequency": freq, "dueDay": due_day,
            "dueWeekday": weekday, "first": first_day, "end": end}


def new_line(spec):
    """The card line that approves `spec`, written the way Kevin reads it."""
    end = f"ends {spec['end']}" if spec["end"] else "no end date"
    due = spec.get("dueWeekday") or spec["dueDay"]
    return (f"RECORD NEW COST: {spec['name']} | {spec['expected']} | {spec['frequency']} | due {due} | "
            f"first {spec['first']} | {end}")


def new_problem(task, spec):
    """'' when Kevin approved THIS new cost on this task, else why not."""
    try:
        text = approved_lines(task)
    except Refused as e:
        return str(e)
    for m in NEW_RE.finditer(text):
        card = parse_new_line(m.group("body"))
        if card and name_key(card["name"]) == name_key(spec["name"]) and all(
                card.get(k) == spec.get(k) for k in ("expected", "frequency", "dueDay", "dueWeekday", "first", "end")):
            return note_value_problem(task, {"amount": spec["expected"], "dates": [spec["first"], spec["end"]]})
    return (f"the card Kevin approved (task {task['id']}) has no line '{new_line(spec)}'{edited_hint(task)}: put the "
            "new cost on a card for him to approve (one tap)")


# WHAT A CARD STILL OWES THE COSTS TABLE (Kevin, 31 Oct 2026). Four new insurance policies bought in October never
# became a cost, so their payments reached reconciliation with nothing to match. Two cards were approved carrying
# "RECORD NEW COST: ... | due NOT FOUND | first NOT FOUND | ends NOT FOUND", a line this door cannot write; and on
# the Lemonade policy Kevin bought in the robot's window, no line was ever put on a card and the task closed. Of the
# 6 tasks closed after a cleared purchase step, 3 had no cost. agent-dispatch.py `complete` asks this before it
# closes a task: a line nothing has written, or a purchase with no line, keeps the task open until it is written or
# the agent says why on the record. The dates a policy's papers leave out are on its first payment (`payments`).
# A purchase step cleared because it was done. A step Kevin said he cannot take, or one a new submission
# superseded, clears the same wall and buys nothing (agent-dispatch.py KEVIN_CANT_NOTE and the "superseded:" note;
# tests/agent-dispatch-cost-owed.test.js holds the two texts together).
KEVIN_CANT_TEXT = "Kevin cannot take this step:"
PURCHASE_CLEARED_RE = re.compile(r"^\[[^\]\n]*\]\s*BLOCKER CLEARED\s*\(KEVIN purchase\):(?!\s*(?:superseded:|"
                                 + re.escape(KEVIN_CANT_TEXT) + r"))", re.M)


def owed_new_costs(task_id, output, notes, live_costs, ledger_rows):
    """What this task's approved card still owes the Costs table, one sentence each; [] when nothing.

    A RECORD NEW COST line is answered when a cost in payment has its name AND its amount (`live_costs` holds
    (name, Expected Cost) for ACTIVE costs only: a retired policy, or last year's still being paid at another
    price, is not this one, and `new` refuses its name), or this task's ledger shows the create (the row may have
    been renamed or ended since). A line that is not the six-part shape can never be written, so it
    is owed until a dated line replaces it on a fresh card. A cleared KEVIN purchase step on the task's OWN Notes
    line (the `[stamp — who]` form, never a track-record quote of another task) with no line at all is owed too."""
    # Airtable holds Expected Cost as a number, sometimes with a stray third decimal: compare it to the penny.
    live = {(name_key(n), amount(f"{float(e):.2f}") if isinstance(e, (int, float)) else amount(e))
            for n, e in live_costs if squash(n)}
    made = {name_key(x.get("name")) for x in ledger_rows if x.get("kind") == "create" and x.get("task") == task_id}
    owed, lines = [], 0
    text = tr.approved_original(output)
    # A LINE NOTHING COULD EVEN READ IS THE WORST CASE, so it is said first (19 Nov 2026, finding
    # 20261119-agent-dispatch-1365). An approved cost line NEW_RE cannot match used to be invisible here, and []
    # reads as "nothing owed", so `complete` would have closed the task with the cost unwritten. Kevin's rule is
    # that a task carrying a RECORD NEW COST line closes only once the cost is written or someone says why none is
    # owed; an unreadable line answers neither, so it is reported and the close is refused.
    read_lines = {squash(m.group(0)) for m in NEW_RE.finditer(text)}
    for m in NEW_INTENT_RE.finditer(text):
        line = squash(m.group(0))
        if line in read_lines:
            continue
        owed.append(f"'{line[:200]}' names a RECORD NEW COST but cannot be read as one, so nothing can say whether "
                    "the cost is written: the line is <name> | <amount> | <frequency> | due <1-31 or a weekday> | "
                    "first <YYYY-MM-DD> | ends <YYYY-MM-DD> (or 'no end date'), six fields separated by '|'. "
                    "Resubmit THIS task with the line in that shape for Kevin to approve. This task does not close "
                    "on an unread line")
    for m in NEW_RE.finditer(text):
        lines += 1
        body = squash(m.group("body"))
        parts = body.split("|")
        key, price = name_key(parts[0]), amount(parts[1]) if len(parts) > 1 else None
        freq = canonical_frequency(parts[2]) if len(parts) > 2 else None
        # The row holds the MONTHLY figure (monthly_equivalent), and for a cost that is not Monthly ONLY that
        # figure answers the line (2 Dec 2026, finding 20261201-agent-dispatch-1517). A Weekly 150 row is not
        # this line written: the forecast reads it as 34.62 a week. Such a row is reported with both figures,
        # and is checked BEFORE the ledger, because a create the ledger shows may be the very row that is wrong.
        monthly = monthly_equivalent(price, freq) if price is not None and freq else None
        per_payment_only = monthly is not None and monthly != price
        if price is not None and (key, monthly if per_payment_only else price) in live:
            continue
        if per_payment_only and (key, price) in live:
            owed.append(f"'{squash(parts[0])}' is in the Costs table at {money(price)}, which is the figure per "
                        f"payment. Expected Cost holds a monthly figure, so this {freq} cost must read "
                        f"{money(monthly)} a month ({money(price)} {PER_WORDS[freq]}); as it stands the forecast "
                        f"counts it as {money(price)} a month. Put 'RECORD CHANGE: <its record id> Expected Cost = "
                        f"{monthly}' on a card for Kevin and write it with cost-record.py expected")
            continue
        if key in made:
            continue
        if parse_new_line(body) is None:
            owed.append(f"'RECORD NEW COST: {body}' cannot be written: its amount, frequency, due day, first payment "
                        "or end is not a real value. Read the missing dates off the first payment in the bank "
                        "(cost-record.py payments --payee <who it is paid to>) and resubmit THIS task with the dated "
                        "line; until that payment lands, complete --keep-open --until <YYYY-MM-DD: the day "
                        "the payment is due, at most 14 days ahead>")
        else:
            owed.append(f"'RECORD NEW COST: {body}' was approved and is not in the Costs table: write it with "
                        f"cost-record.py new ... --task {task_id}")
    if not lines and PURCHASE_CLEARED_RE.search(str(notes or "")):
        owed.append("Kevin bought something on this task (his purchase step cleared) and no RECORD NEW COST line was "
                    "approved: put the new cost on a card for him (amount, due day, first payment and end from the "
                    "policy papers, or the first payment in the bank), or say why there is none")
    return owed


def is_active(fields):
    """MIRRORS isCostActive in js/shared.js: Inactive unticked and Payment Status In Payment or Overdue."""
    return not fields.get(COST_INACTIVE) and rc.sel(fields.get(COST_PAY_STATUS)) in ACTIVE_STATUSES


def ended_costs(rows, today, grace=ENDED_GRACE_DAYS):
    """The costs every report still counts whose End Date passed more than `grace` days before `today`.

    Listed for a person or an agent to judge, never dropped by rule: a payment after the End Date usually means the
    cost renewed and its End Date is stale (3 of the 7 found on 14 Oct 2026 were still being paid). A payment inside
    the grace is the last instalment landing late, not a renewal (4 of the 7 were paid a day after their End Date)."""
    out = []
    for r in rows:
        f = r.get("fields") or {}
        end = rc.parse_day(f.get(COST_END))
        if not is_active(f) or end is None or (today - end).days <= grace:
            continue
        last = rc.parse_day(f.get(COST_LAST_RECON))
        out.append({"cost": r["id"], "name": squash(f.get(COST_NAME)), "expectedCost": f.get(COST_EXPECTED),
                    "paymentStatus": rc.sel(f.get(COST_PAY_STATUS)), "endDate": end.isoformat(),
                    "lastPayment": last.isoformat() if last else None,
                    "paidAfterEnd": bool(last and (last - end).days > grace)})
    return sorted(out, key=lambda x: (x["endDate"], x["name"]))


def stamp():
    return datetime.now(rc.LONDON).strftime("%d %b %Y %H:%M")


def money(v):
    return "blank" if v in (None, "") else f"£{Decimal(str(v)).quantize(Decimal('0.01'))}"


def ledger(row):
    os.makedirs(os.path.dirname(LEDGER), exist_ok=True)
    with open(LEDGER, "a") as fh:
        fh.write(json.dumps(dict(row, at=datetime.now(rc.LONDON).isoformat(timespec="seconds"))) + "\n")


def comment(cost_id, text, out):
    """The dated comment on the cost. The write stands if it fails; the failure is said (exit 1)."""
    try:
        rc.api("POST", f"{T_COSTS}/{cost_id}/comments", {"text": text})
        out["commented"] = True
    except Exception as e:                                   # noqa: BLE001 — the write stands; said loudly
        out["commentProblem"] = f"the cost was written but its comment failed: {str(e)[:200]}"
    return out


def why_text(a):
    return " ".join(a.why.split())


# ─── commands ────────────────────────────────────────────────────────
def cmd_show(a):
    c = load_cost(a.cost)
    f = c.get("fields") or {}
    comments = rc.api("GET", f"{T_COSTS}/{a.cost}/comments", params={"pageSize": 100}).get("comments") or []
    return {"cost": a.cost, "name": f.get(COST_NAME), "expectedCost": f.get(COST_EXPECTED),
            "dueDay": rc.sel(f.get(COST_DUE_DAY)), "paymentStatus": rc.sel(f.get(COST_PAY_STATUS)),
            "inactive": bool(f.get(COST_INACTIVE)), "endDate": f.get(COST_END),
            "lastPayment": f.get(COST_LAST_RECON), "frequency": rc.sel(f.get(COST_FREQUENCY)),
            "businessIds": f.get(COST_BUSINESS) or [], "categoryIds": f.get(COST_CATEGORY) or [],
            "subCategoryIds": f.get(COST_SUBCAT) or [], "propertyIds": f.get(COST_PROPERTY) or [],
            "comments": [{"at": x.get("createdTime"), "text": x.get("text")} for x in comments]}


def cmd_ended(a):
    rows = rc.fetch_all(T_COSTS, {"fields[]": [COST_NAME, COST_EXPECTED, COST_PAY_STATUS, COST_INACTIVE, COST_END,
                                               COST_LAST_RECON]})
    active = sum(1 for r in rows if is_active(r.get("fields") or {}))
    if not active:
        # 91 were counted on 14 Oct 2026. Zero is a broken read or a renamed status, never an empty business.
        raise RuntimeError(f"control failed: {len(rows)} costs read and none counted as active; the read or the "
                           "active rule is broken, so nothing can be said about ended costs")
    found = ended_costs(rows, rc.today_london(), a.grace)
    return {"activeCosts": active, "graceDays": a.grace, "ended": found,
            "monthlyStillCounted": float(sum(Decimal(str(x["expectedCost"] or 0)) for x in found))}


def cmd_owed(a):
    task = tr.load_task(a.task)
    f = task.get("fields") or {}
    rows = rc.fetch_all(T_COSTS, {"fields[]": [COST_NAME, COST_EXPECTED, COST_PAY_STATUS, COST_INACTIVE]})
    live = [((r.get("fields") or {}).get(COST_NAME), (r.get("fields") or {}).get(COST_EXPECTED))
            for r in rows if is_active(r.get("fields") or {})]
    if not live:
        raise RuntimeError(f"control failed: {len(rows)} costs read and none in payment, so nothing can be said "
                           "about what this card owes the table")
    return {"task": task["id"], "owed": owed_new_costs(task["id"], f.get(tr.TK["agentOutput"]),
                                                      f.get(tr.TK["notes"]), live, read_ledger())}


# Transactions (js/config.js TABLES.transactions, F.txDescription / F.txVendor / F.txDate / F.txAmount / F.txCost).
T_TRANSACTIONS = "tbln0gzhCAorFc3zB"
TX_NAME, TX_VENDOR, TX_DATE = "fldsbuAJCTsXHug4C", "fld0Xr8sboQ0ekJQJ", "fldoyQ6Rr9cHp3bgQ"
TX_AMOUNT, TX_COSTS = "fldN01r1hp7UQjgtm", "fldGkpkVqSeiGvUGL"
TX_AUTH_DATE = "fldjEocfBnQSQ7tFr"   # **Auth Date: the day a card payment was taken, a day or two before it posts
PAYEE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 .&-]{1,40}$")
# A card line names the day it was taken: "CARD PAYMENT TO LEMONADE INSURANCE ON 29-10-2026" posted on the 30th.
TAKEN_ON_RE = re.compile(r"\bON (\d{2})-(\d{2})-(\d{4})\b")


def cmd_payments(a):
    """Read only: money paid out to a payee, oldest first. A policy's papers often leave out the instalment dates
    (RightSure's say "9 monthly instalments" and no day); the first payment in the bank is the date to use."""
    payee = squash(a.payee)
    if not PAYEE_RE.match(payee):
        raise Refused("--payee must be plain words from the bank line, like 'lemonade' or 'premium credit'")
    since = (rc.today_london() - timedelta(days=a.days)).isoformat()
    formula = (f"AND(IS_AFTER({{**Date}}, '{since}'), {{**GBP}} < 0, "
               f"FIND(LOWER('{payee}'), LOWER({{*Name}} & ' ' & {{*Vendor}} & '')))")
    want = amount(a.amount) if a.amount else None
    out = []
    for r in rc.fetch_all(T_TRANSACTIONS, {"filterByFormula": formula,
                                           "fields[]": [TX_NAME, TX_DATE, TX_AUTH_DATE, TX_AMOUNT, TX_COSTS]}):
        g = r.get("fields") or {}
        paid = abs(Decimal(str(g.get(TX_AMOUNT) or 0))).quantize(Decimal("0.01"))
        if want and abs(paid - want) > want * Decimal("0.10"):
            continue
        taken = TAKEN_ON_RE.search(str(g.get(TX_NAME) or ""))
        when = day(f"{taken.group(3)}-{taken.group(2)}-{taken.group(1)}") if taken else None
        out.append({"transaction": r["id"], "date": when or g.get(TX_AUTH_DATE) or g.get(TX_DATE),
                    "amount": float(paid),
                    "bankLine": squash(g.get(TX_NAME))[:120], "costIds": g.get(TX_COSTS) or []})
    out.sort(key=lambda x: x["date"] or "")
    return {"payee": payee, "since": since, "payments": out,
            "first": ({"date": out[0]["date"], "dueDay": int(out[0]["date"][8:10])} if out and out[0]["date"] else None)}


def cmd_expected(a):
    value = amount(a.value)
    if value is None or value <= 0:
        raise Refused(f"Expected Cost must be a pounds amount above zero, like 16.36, not {a.value!r}")
    cost, task = load_cost(a.cost), tr.load_task(a.task)
    why = change_problem(task, a.cost, "Expected Cost", value)
    if why:
        raise Refused(why)
    before = (cost.get("fields") or {}).get(COST_EXPECTED)
    out = {"cost": a.cost, "name": (cost.get("fields") or {}).get(COST_NAME), "field": "Expected Cost",
           "from": money(before), "to": money(value), "task": task["id"]}
    # The value is MONTHLY whatever the frequency; for a cost paid weekly, fortnightly, every 4 weeks, daily,
    # quarterly or yearly, say what it means per payment (2 Dec 2026, finding 20261201-agent-dispatch-1517).
    meaning = monthly_words(value, rc.sel((cost.get("fields") or {}).get(COST_FREQUENCY)))
    if meaning:
        out["means"] = meaning
    if before not in (None, "") and Decimal(str(before)).quantize(Decimal("0.01")) == value:
        return dict(out, unchanged=True, note=f"Expected Cost already reads {money(value)}; nothing written")
    if a.dry_run:
        return dict(out, dryRun=True)
    # A Number, never a string, and no typecast (CLAUDE.md: PATCH typecast lesson).
    rc.api("PATCH", f"{T_COSTS}/{a.cost}", {"fields": {COST_EXPECTED: float(value)}})
    after = (load_cost(a.cost).get("fields") or {}).get(COST_EXPECTED)
    if after in (None, "") or Decimal(str(after)).quantize(Decimal("0.01")) != value:
        ledger(dict(out, kind="unlanded"))
        raise RuntimeError(f"Expected Cost on {a.cost} reads {after!r} after writing {value}: the write did not land")
    ledger(dict(out, kind="write", why=a.why))
    return comment(a.cost, f"{stamp()}: Expected Cost changed from {money(before)} to "
                           f"{meaning or money(value)} by an agent, on "
                           f"the RECORD CHANGE line of the card Kevin approved, task {task['id']} "
                           f"({tr.task_label(task)}). Why: {why_text(a)}", out)


def cmd_end(a):
    # "none" clears the date: a contract that rolls on after its minimum term, or a cost Kevin keeps, would
    # otherwise sit on the daily ended-costs list for ever (review, 14 Oct 2026).
    value = "none" if squash(a.value).casefold() == "none" else day(a.value)
    if not value:
        raise Refused(f"End Date must be a real date written YYYY-MM-DD (the date of the last payment), or none, "
                      f"not {a.value!r}")
    cost, task = load_cost(a.cost), tr.load_task(a.task)
    why = change_problem(task, a.cost, "End Date", value)
    if why:
        raise Refused(why)
    before = (cost.get("fields") or {}).get(COST_END) or None
    out = {"cost": a.cost, "name": (cost.get("fields") or {}).get(COST_NAME), "field": "End Date",
           "from": before or "blank", "to": value, "task": task["id"]}
    if (before or "none") == value:
        return dict(out, unchanged=True, note=f"End Date already reads {value}; nothing written")
    if a.dry_run:
        return dict(out, dryRun=True)
    rc.api("PATCH", f"{T_COSTS}/{a.cost}", {"fields": {COST_END: None if value == "none" else value}})
    after = (load_cost(a.cost).get("fields") or {}).get(COST_END) or "none"
    if after != value:
        ledger(dict(out, kind="unlanded"))
        raise RuntimeError(f"End Date on {a.cost} reads {after!r} after writing {value}: the write did not land")
    ledger(dict(out, kind="write", why=a.why))
    return comment(a.cost, f"{stamp()}: End Date (the last payment) changed from {before or 'blank'} to "
                           f"{'blank (no end date)' if value == 'none' else value} by an "
                           f"agent, on the RECORD CHANGE line of the card Kevin approved, task {task['id']} "
                           f"({tr.task_label(task)}). Why: {why_text(a)}", out)


def cmd_inactive(a):
    cost, task = load_cost(a.cost), tr.load_task(a.task)
    why = change_problem(task, a.cost, "Payment Status", "Inactive")
    if why:
        raise Refused(why)
    f = cost.get("fields") or {}
    before = (rc.sel(f.get(COST_PAY_STATUS)) or "blank", rc.sel(f.get(COST_STATUS_NEW)) or "blank")
    out = {"cost": a.cost, "name": f.get(COST_NAME), "field": "Payment Status", "from": before[0], "to": "Inactive",
           "task": task["id"]}
    if before == ("Inactive", "Inactive"):
        return dict(out, unchanged=True, note="Payment Status already reads Inactive; nothing written")
    if not f.get(COST_END):
        raise Refused(f"{a.cost} has no End Date: an ended cost says when its last payment was. Put "
                      f"'RECORD CHANGE: {a.cost} End Date = YYYY-MM-DD' on the card and run `end` first")
    if a.dry_run:
        return dict(out, dryRun=True)
    rc.api("PATCH", f"{T_COSTS}/{a.cost}", {"fields": {COST_PAY_STATUS: "Inactive", COST_STATUS_NEW: "Inactive"}})
    g = load_cost(a.cost).get("fields") or {}
    after = (rc.sel(g.get(COST_PAY_STATUS)), rc.sel(g.get(COST_STATUS_NEW)))
    if after != ("Inactive", "Inactive"):
        ledger(dict(out, kind="unlanded"))
        raise RuntimeError(f"{a.cost} reads Payment Status {after[0]!r}, Cost Status (New) {after[1]!r} after writing "
                           "Inactive: the write did not land")
    ledger(dict(out, kind="write", why=a.why))
    return comment(a.cost, f"{stamp()}: marked Inactive (was {before[0]}; last payment {f.get(COST_END)}) by an "
                           f"agent, on the RECORD CHANGE line of the card Kevin approved, task {task['id']} "
                           f"({tr.task_label(task)}). Why: {why_text(a)}", out)


def cmd_property(a):
    """Set the houses a cost belongs to, on an approved RECORD CHANGE line.

    WHY (31 Oct 2026, finding 20261031-agent-dispatch-1151): `new --property` could set the link
    when a cost was created and nothing could change it afterwards, so the houses on the Close
    Brothers cost could not be written through the gated door at all, and a hand-rolled PATCH is
    forbidden. The card line is `RECORD CHANGE: recCOST Property = recA, recB`."""
    ids = list(dict.fromkeys(a.property or []))
    if not ids:
        raise Refused("--property names at least one property record (repeat the flag for several)")
    cost, task = load_cost(a.cost), tr.load_task(a.task)
    why = change_problem(task, a.cost, "Property", ids)
    if why:
        raise Refused(why)
    proven_links(T_PROPERTIES, ids, "property")
    f = cost.get("fields") or {}
    before = list(f.get(COST_PROPERTY) or [])
    out = {"cost": a.cost, "name": f.get(COST_NAME), "field": "Property",
           "from": before or "blank", "to": ids, "task": task["id"]}
    if sorted(before) == sorted(ids):
        return dict(out, unchanged=True, note="the Property link already reads those records; nothing written")
    if a.dry_run:
        return dict(out, dryRun=True)
    rc.api("PATCH", f"{T_COSTS}/{a.cost}", {"fields": {COST_PROPERTY: ids}})
    after = list((load_cost(a.cost).get("fields") or {}).get(COST_PROPERTY) or [])
    if sorted(after) != sorted(ids):
        ledger(dict(out, kind="unlanded"))
        raise RuntimeError(f"Property on {a.cost} reads {after!r} after writing {ids!r}: the write did not land")
    ledger(dict(out, kind="write", why=a.why))
    return comment(a.cost, f"{stamp()}: Property changed from {len(before)} to {len(ids)} linked record(s) "
                           f"({', '.join(ids)}) by an agent, on the RECORD CHANGE line of the card Kevin "
                           f"approved, task {task['id']} ({tr.task_label(task)}). Why: {why_text(a)}", out)


def proven_links(table, ids, label):
    """The ids, each proven to be a record of `table`, or Refused."""
    for rid in ids:
        if not tr.REC_RE.fullmatch(rid or "") or not tr._one(table, rid):
            raise Refused(f"--{label} {rid!r} is not a record in its table ({table})")
    return list(ids)


def cmd_new(a):
    expected = amount(a.expected)
    if expected is None or expected <= 0:
        raise Refused(f"--expected must be a pounds amount above zero, like 31.27, not {a.expected!r}")
    freq = canonical_frequency(a.frequency)
    if not freq:
        raise Refused(f"--frequency must be one of {', '.join(FREQUENCIES)}, not {a.frequency!r}")
    first = day(a.first_payment)
    if not first:
        raise Refused(f"--first-payment must be a real date written YYYY-MM-DD, not {a.first_payment!r}")
    # 1-31, or a weekday in words for a weekly cost (due_spec: the day written is then the first payment's day of
    # the month, and the weekday is kept in words).
    due_day, due_weekday, due_problem = due_spec(a.due_day, first, freq)
    if due_problem:
        raise Refused(f"--due-day: {due_problem}")
    if a.no_end_date == bool(a.end_date):
        raise Refused("say how the cost ends: --end-date YYYY-MM-DD (the last payment) or --no-end-date, one of them")
    end = "" if a.no_end_date else day(a.end_date)
    if end is None:
        raise Refused(f"--end-date must be a real date written YYYY-MM-DD, not {a.end_date!r}")
    if end and end < first:
        raise Refused(f"the last payment ({end}) is before the first ({first})")
    name = squash(a.name)
    if not name or "|" in name:
        raise Refused("--name must be the cost's name, without a '|'")
    spec = {"name": name, "expected": expected, "frequency": freq, "dueDay": due_day, "dueWeekday": due_weekday,
            "first": first, "end": end}
    task = tr.load_task(a.task)
    why = new_problem(task, spec)
    if why:
        raise Refused(why)
    like = (load_cost(a.like).get("fields") or {}) if a.like else {}
    links = {
        COST_BUSINESS: proven_links(T_BUSINESSES, [a.business] if a.business else like.get(COST_BUSINESS) or [],
                                    "business"),
        COST_CATEGORY: proven_links(T_CATEGORIES, [a.category] if a.category else like.get(COST_CATEGORY) or [],
                                    "category"),
        COST_SUBCAT: proven_links(T_SUBCATEGORIES,
                                  [a.sub_category] if a.sub_category else like.get(COST_SUBCAT) or [], "sub-category"),
        COST_PROPERTY: proven_links(T_PROPERTIES, a.property or like.get(COST_PROPERTY) or [], "property"),
    }
    missing = [n for n, k in (("business", COST_BUSINESS), ("category", COST_CATEGORY),
                              ("sub-category", COST_SUBCAT)) if not links[k]]
    if missing:
        raise Refused(f"a new cost needs its {', '.join(missing)} (every report groups by them): pass the flag, or "
                      "--like the cost this one replaces")
    stored = monthly_equivalent(expected, freq)
    out = {"name": name, "amountPerPayment": money(expected), "expectedCost": money(stored),
           "storedAs": stored_words(expected, stored, freq), "frequency": freq, "dueDay": due_day,
           "dueWeekday": due_weekday,
           "firstPayment": first, "endDate": end or "no end date", "task": task["id"],
           "links": {"business": links[COST_BUSINESS], "category": links[COST_CATEGORY],
                     "subCategory": links[COST_SUBCAT], "property": links[COST_PROPERTY]}}
    # A re-run of a create that landed answers with the row it made, even if that row was renamed since: the
    # ledger is read before the names (review, 14 Oct 2026).
    rows = rc.fetch_all(T_COSTS, {"fields[]": [COST_NAME]})
    ids = {r["id"] for r in rows}
    made = [x for x in read_ledger() if x.get("kind") == "create" and x.get("task") == task["id"]
            and name_key(x.get("name")) == name_key(name) and x.get("cost") in ids]
    if made:
        spec_keys = ("expectedCost", "frequency", "dueDay", "dueWeekday", "firstPayment", "endDate")
        # A row made before 2 Dec 2026 recorded the per-payment figure as expectedCost; it is the same card.
        prev = dict(made[-1], expectedCost=made[-1].get("amountPerPayment") or made[-1].get("expectedCost"))
        if all(prev.get(k) == dict(out, expectedCost=out["amountPerPayment"]).get(k) for k in spec_keys):
            return dict(out, cost=made[-1]["cost"], unchanged=True,
                        note=f"this card's cost already exists as {made[-1]['cost']}")
        # A second approval on the same task for different terms is a change to the row already made, never a
        # silent "unchanged" (review round 2, 14 Oct 2026).
        raise Refused(f"this task already created {made[-1]['cost']} as "
                      f"{', '.join(str(made[-1].get(k)) for k in spec_keys)}: a different amount, day or end is a "
                      f"RECORD CHANGE line for {made[-1]['cost']}, not a second create")
    same = [r for r in rows if name_key((r.get("fields") or {}).get(COST_NAME)) == name_key(name)]
    if same:
        raise Refused(f"a cost named {name!r} already exists ({', '.join(r['id'] for r in same)}): change that "
                      "record instead, or give the new one its own name (a policy number tells two apart)")
    if a.dry_run:
        return dict(out, dryRun=True)
    fields = {COST_NAME: name, COST_EXPECTED: float(stored), COST_FREQUENCY: freq, COST_DUE_DAY: str(due_day),
              COST_DUE_DATE: first, COST_PAY_STATUS: "In Payment", COST_STATUS_NEW: "In Payment",
              **{k: v for k, v in links.items() if v}}
    if end:
        fields[COST_END] = end
    made = rc.api("POST", T_COSTS, {"fields": fields})
    cost_id = made.get("id") or ""
    if not tr.REC_RE.fullmatch(cost_id):
        ledger(dict(out, kind="unlanded"))
        raise RuntimeError(f"the create returned no record id ({str(made)[:200]}): the cost may not exist")
    out["cost"] = cost_id
    g = (tr._one(T_COSTS, cost_id) or {}).get("fields") or {}
    read = (squash(g.get(COST_NAME)), amount(g.get(COST_EXPECTED)), rc.sel(g.get(COST_FREQUENCY)),
            rc.sel(g.get(COST_DUE_DAY)), g.get(COST_END) or "", rc.sel(g.get(COST_PAY_STATUS)))
    if read != (name, stored, freq, str(due_day), end, "In Payment"):
        ledger(dict(out, kind="unlanded"))
        raise RuntimeError(f"{cost_id} reads {read!r} after the create: the write did not land as approved")
    ledger(dict(out, kind="create", why=a.why))
    due_said = f"due {due_day}" + (f" (every {due_weekday}, the weekday the card named)" if due_weekday else "")
    out["readBack"] = f"Expected Cost reads {money(read[1])} a month"
    what = f"{money(expected)} {freq}" if freq == "Monthly" else f"{stored_words(expected, stored, freq)}; {freq}"
    return comment(cost_id, f"{stamp()}: created by an agent ({what}, {due_said}, first payment "
                            f"{first}, last payment {end or 'none set: no end date'}), on the RECORD NEW COST line of "
                            f"the card Kevin approved, task {task['id']} ({tr.task_label(task)}). Why: {why_text(a)}",
                   out)


# ─── AN INFORMATIONAL MINOR-EDIT NOTE (19 Nov 2026, finding 20261119-agent-dispatch-1365) ──────────
# Kevin approved Roy's pay cost line "with minor edits" and his note was INFORMATION ("Roy now emails
# info@"): it changed nothing in the text. `new` and `complete` both demand that `agent-dispatch.py revise`
# has applied the note, and `revise` refuses a text identical to the one he approved, so the approved line
# could not be written by any route and the task sat there. This is the route, and it is deliberately narrow:
# the agent says IN WORDS why no text changed, those words are stored on the task beside Kevin's note, and
# the texts must actually be identical. A real edit still goes through `revise`.
NO_TEXT_CHANGE_MARK = "no text change needed."


def cmd_note_applied(a):
    """Record that Kevin's minor-edits note needed no change to the text, with the reason in the agent's words.

    Writes the same EDITS APPLIED block to the task's Notes that `agent-dispatch.py revise` writes (so this door
    and `complete` both read it), with the text Kevin approved archived unchanged beneath it. REFUSES when the
    submitted text differs from the card by so much as a line: that is a real edit and `revise` applies it."""
    task = tr.load_task(a.task)
    f = task.get("fields") or {}
    problem = tr.approval_problem(task)
    if problem:
        raise Refused(problem)
    outcome = rc.sel(f.get(tr.TK["approvalOutcome"]))
    if outcome != "Approved with minor edits":
        raise Refused(f"task {task['id']} was {outcome or 'not approved'}, not Approved with minor edits: there is no "
                      "note to record. An Approved as-is card is carried out as it stands")
    note = squash(f.get(tr.TK["approvalFeedback"]))
    if not note:
        raise Refused(f"task {task['id']} carries no note, so there was no edit and the card already counts as it "
                      "stands: nothing to record")
    try:
        with open(a.output_file) as fh:
            submitted = fh.read().strip()
    except OSError as e:
        raise Refused(f"--output-file could not be read: {e}")
    if not submitted:
        raise Refused("--output-file is empty: it holds the card's text exactly as it stands, which is what makes "
                      "this an informational note")
    current = str(f.get(tr.TK["agentOutput"]) or "").strip()
    if not current:
        raise Refused(f"task {task['id']} has no Agent Output to compare: nothing on it was approved")
    if [squash(x) for x in submitted.splitlines() if squash(x)] != [squash(x) for x in current.splitlines()
                                                                   if squash(x)]:
        raise Refused(f"the text in --output-file is not the text on task {task['id']}: his note changed something, "
                      f"so it is a real edit. Apply it with agent-dispatch.py revise {task['id']} --output-file "
                      "<file>. This route records only that NOTHING in the text changed")
    if text_before_edit(f.get(tr.TK["notes"]), f.get(APPROVED_AT)) is not None:
        return {"task": task["id"], "unchanged": True,
                "note": "his note is already recorded as applied on this task; nothing written"}
    reason = why_text(a)
    out = {"task": task["id"], "kevinsNote": note[:300], "reason": reason, "textChanged": False}
    if a.dry_run:
        return dict(out, dryRun=True)
    block = (f"[{stamp()} — agent] {EDITS_APPLIED_MARK} {NO_TEXT_CHANGE_MARK} {reason[:300]} Kevin's note, "
             f"which is information and not an edit: {note[:300]}\n\n{EDITS_ARCHIVE_HEAD}\n{current[:20000]}")
    existing = str(f.get(tr.TK["notes"]) or "").rstrip()
    rc.api("PATCH", f"{rc.T_TASKS}/{task['id']}",
           {"fields": {tr.TK["notes"]: (existing + "\n\n" + block).strip()[-90000:]}})
    fresh = (tr.load_task(a.task).get("fields") or {})
    if text_before_edit(fresh.get(tr.TK["notes"]), fresh.get(APPROVED_AT)) is None:
        ledger(dict(out, kind="unlanded"))
        raise RuntimeError(f"the note on {task['id']} does not read as applied after writing it: the write did not "
                           "land, so the approved line still cannot be written")
    ledger(dict(out, kind="note-applied", why=reason))
    return dict(out, recorded=True)


def read_ledger():
    try:
        with open(LEDGER) as fh:
            return [json.loads(ln) for ln in fh if ln.strip()]
    except (OSError, ValueError):
        return []


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("show")
    s.add_argument("cost")
    n = sub.add_parser("ended")
    n.add_argument("--grace", type=int, default=ENDED_GRACE_DAYS)
    o = sub.add_parser("owed")
    o.add_argument("task")
    na = sub.add_parser("note-applied")
    na.add_argument("task")
    na.add_argument("--output-file", required=True, help="the card's text as it stands, which must be identical to it")
    na.add_argument("--why", required=True, help="why his note needed no change to the text, in a sentence")
    na.add_argument("--dry-run", action="store_true")
    p = sub.add_parser("payments")
    p.add_argument("--payee", required=True)
    p.add_argument("--amount")
    p.add_argument("--days", type=int, default=120)

    def write(name, *positional):
        p = sub.add_parser(name)
        for arg in positional:
            p.add_argument(arg)
        p.add_argument("--task", required=True)
        p.add_argument("--why", required=True, help="Kevin's words, or the fact from the task, in one sentence")
        p.add_argument("--dry-run", action="store_true")
        return p

    ex = write("expected", "cost", "value")
    ex.description = ("Expected Cost is a MONTHLY figure for every frequency (a 150 weekly cost is 650.00): the "
                      "RECORD CHANGE line and VALUE are that monthly figure, written as it is")
    write("end", "cost", "value")
    write("inactive", "cost")
    pr = write("property", "cost")
    pr.add_argument("--property", action="append", required=True)
    w = write("new")
    w.add_argument("--name", required=True)
    w.add_argument("--expected", required=True, help="the amount PER PAYMENT, as the card says it; a non-Monthly "
                                                     "cost is stored as its monthly equivalent")
    w.add_argument("--frequency", required=True)
    w.add_argument("--due-day", required=True, help="a day of the month (1 to 31), or a weekday in words for a "
                                                   "Weekly, Fortnightly or 4-Weekly cost")
    w.add_argument("--first-payment", required=True)
    w.add_argument("--end-date")
    w.add_argument("--no-end-date", action="store_true")
    w.add_argument("--like")
    w.add_argument("--business")
    w.add_argument("--category")
    w.add_argument("--sub-category")
    w.add_argument("--property", action="append")
    a = ap.parse_args(argv)
    if getattr(a, "why", None) is not None and len(" ".join(a.why.split())) < 10:
        print(json.dumps({"refused": "--why needs the reason in a sentence"}))
        return 2
    try:
        out = {"show": cmd_show, "ended": cmd_ended, "owed": cmd_owed, "payments": cmd_payments,
               "expected": cmd_expected, "end": cmd_end, "inactive": cmd_inactive, "new": cmd_new,
               "property": cmd_property, "note-applied": cmd_note_applied}[a.cmd](a)
    except Refused as e:
        print(json.dumps({"refused": str(e)}))
        return 2
    except RuntimeError as e:
        print(json.dumps({"failed": str(e)[:400]}))
        return 1
    print(json.dumps(out, indent=2, default=str))
    return 1 if out.get("commentProblem") else 0


if __name__ == "__main__":
    sys.exit(main())
