#!/usr/bin/env python3
"""tenancy-record.py: the ONE door through which an agent changes a tenancy record.

WHY THIS EXISTS (9 Oct 2026, Kevin's /fix "the cash flow voids details are not updating")
The Accounts Receivable agent's file said "Never: ... writing to a tenancy or tenant record", and no
other agent owned the job. So every ruling Kevin gave at the approval gate that needed a record
changed went nowhere: 30 Burnbank Gardens stayed a cash flow void after "not a cash flow void, that
needs updating" (6 Oct), Duckworth Apartments 8 and 9 kept the 4th after he approved the 9th
(7 Oct), and a tenant's death (8 Oct) was on no record. Each time the agent filed a code fix, the
findings queue was over its cap, and the fix went to an overflow log nothing works.

Kevin ruled on 9 Oct 2026: the Accounts Receivable agent OWNS tenancy-record upkeep, through one gated
door, never a card per change (memory project_cfv_owns_tenancy_records_2026-10-09). This is it.

WHAT EVERY WRITE NEEDS
  * --task: an Airtable task about this tenancy. That task is the reason, and it is cited on the
    tenancy. A comment may name the tenancy anywhere on the task.
  * A FIELD change needs Kevin's approval OF THAT CHANGE (independent review, 9 Oct 2026: an
    approval of something else, or an id the agent typed onto a task, must never be enough):
    the card he approved AS-IS (Approval Outcome exactly "Approved as-is", with the marks only a
    real approval leaves, scripts/approval_evidence.py) carries the exact line
        RECORD CHANGE: <tenancy id> <Payment Status|Due Day|Set-off> = <value>
    (a set-off's value is "YYYY-MM-DD to YYYY-MM-DD"), or for a move-in and a rent change
        RECORD CHANGE: <agreement's Gmail id> Onboard = unit <rental unit> (<its Rental Unit name>), due <N>, <type>,
            <email>[, replace <tenancy> (<its Unit Reference>)]   (one line; each name read back from its record)
        RECORD CHANGE: <old tenancy id> Rent change = <agreement's Gmail id>
    and the command's own arguments must be exactly what that line says.
    The agent proposes the change on the card, in plain words too; his approval carries it out.
    Only "as-is": `agent-dispatch.py revise` rewrites the output after an "Approved with minor
    edits", so a line there may not be the line he read, and his edit may have changed it.
    A ruling he writes in a note ("it's not a cash flow void, that needs updating") becomes a
    one-tap card stating the exact change. Reading intent out of free text was tried and
    refused in review: "he is not paying" read as a yes to In Payment.
    LIMIT, as for approval_evidence: every field is written with the token the agents hold, so a
    deliberate forgery still passes. This stops the lazy and the accidental route.
  * A tenancy proven to be in the Tenancies table (a list read by RECORD_ID, never a GET by id,
    which ignores the table in the URL).

WHAT EVERY WRITE DOES
  Writes the one field, reads it back from the table, and fails loudly if the value did not land;
  leaves a dated comment on the tenancy saying what changed, from what, and which task asked; and
  appends one line to LEDGER. A write whose comment then fails is said (exit 1), never undone.

WHAT IT NEVER DOES
  Edit a rent (a rent change is a NEW tenancy: Kevin, 5 Oct 2026), or write any field not listed here.
  Payment Status takes only In Payment, CFV or CFV Actioned: a Void goes through move-out below, which runs
  the six-question gate (airtable-tenancy-ender skill) in code. It ends a tenancy, voids a unit, creates a
  tenancy or a tenant, or touches a tenant record ONLY in move-out, reinstate, onboard and rent-change below.
  The only Transactions field it writes is the Tenancy link, in link-payment (a blank link only) and rent-change.

THE MOVE-OUT DOOR (move-out; finding 20261118-agent-dispatch-1345)
  On 18 Nov 2026 Kevin approved a move-out as-is and there was no door for it: no command here, a rule
  forbidding a hand-rolled PATCH to a tenancy, tenant or unit, and the Cash Flow Voids page's Moved out
  button reaching only a tenancy listed on that page. move-out is the door for every other tenancy. It
  refuses unless the card Kevin approved AS-IS carries 'RECORD CHANGE: <tenancy> Move-out = <YYYY-MM-DD>'
  with the marks of a real approval, runs the airtable-tenancy-ender skill's SIX QUESTIONS IN CODE before
  it touches the unit (refusing with the question that failed, in particular another LIVE tenancy on the
  unit through EITHER of its links, or no unit linked at all), then writes in this declared order, reading
  each one back before the next: the tenancy End Date, its Payment Status cleared, the tenant Former and
  off the unit, the unit Void. A write or read-back that fails stops everything and says exactly what
  landed and what did not. The ledger keys it on the tenancy, so a re-run writes nothing twice.

THE REINSTATE DOOR (reinstate; finding 20261120-agent-dispatch-1388)
  The reverse of a move-out, for a tenant who turns out not to have gone. It undoes a MOVE-OUT ON RECORD and nothing
  else, reading what that move-out changed from what it wrote: the Cash Flow Voids page's own lines in its comment on
  the tenancy, or this door's ledger row for a move-out done here. Only that is put back: the unit Occupied if it voided
  it, each tenant it marked Former Active again and back on the unit if it took them off, the Payment Status it cleared,
  and the End Date removed LAST, so a run that stops part way leaves a tenancy that still reads ended and the same
  command finishes the job. A formal end, or a tenancy ended any other way, left no such record and is refused; so is a
  move-out that stopped and was pressed again (its record no longer says what it found). Both are Kevin's, on a card.
  It needs Kevin's approval NEWER than the move-out: a card he approved AS-IS (the marks of a real approval,
  scripts/approval_evidence.py) carrying exactly (the dry run prints it)
      RECORD CHANGE: <tenancy> Reinstate = unit <rental unit> (<its Rental Unit name>), <status>, move-out <YYYY-MM-DD> undone
  It is a DRY RUN unless --apply: every field it would change, by name, old and new, and whether the approval is there.
  Every read is strict: a reply with no records list, a read that fails, or a record that is not in its own table
  refuses with nothing written (rc.fetch_all would read those as zero rows, and zero rows is "nobody else lives there").
  KNOWN LIMIT: the Cash Flow Voids page's move-out comment is plain text, so anyone with access to the base can type
  one in that shape. The door therefore restores only a Payment Status that is one of the known choices (In Payment,
  CFV, CFV Actioned; anything else refuses), names every tenant id it will write on the card Kevin approves, and on a
  joint tenancy recorded by the page puts back only the tenants that card names.
  It refuses when the tenancy is not ended, links no unit (or two), another live tenancy sits on the unit through EITHER
  of its links, anyone else is on the unit, the tenant has a different current unit or another live tenancy, or a field
  no longer reads what the move-out left. A read-back after a write that differs stops the run (exit 1) and says what
  landed. It leaves rent chasing alone: the daily rent check judges the tenancy again on its next run.
  The unit's `Tenancies copy` link points at the dead legacy table (Kevin's rule, 31 Oct 2026): an id PROVED to be a row
  of that table is not a live tenancy; an id in neither table is a doubt and refuses. Tasks the move-out cancelled are
  listed, never reopened. A unit that was blank or a tenant who was Pending before the move-out comes back Occupied and
  Active: that is what a live tenancy reads.

THE MOVE-IN AND RENT-CHANGE DOORS (onboard, rent-change; Kevin's rulings of 2, 5 and 9 Oct 2026)
  Only on the `TENANCY RECORD:` task the rent check raised (scripts/rent_signed_check.py), approved by Kevin
  AS-IS with its RECORD CHANGE line, and only with the agreement's facts THE RENT CHECK read off the signed PDF
  (its cache, keyed by the task's own Gmail message id), which must equal the task's AGREEMENT lines: never a
  name, rent or start the agent typed. Both re-check that the agreement is still unrecorded before writing.
  onboard: a new tenant is onboarded once the AST is signed (9 Oct). A NEW tenant and a NEW tenancy at the
    agreement's rent and start, Payment Status CFV (2 Oct). Refuses a unit at another house, a tenant already on
    record (except the one its own earlier run created before its tenancy failed: the ledger keys it by the
    agreement), an agreement naming two people, and an occupied unit unless the Onboard line says `replace` that
    live tenancy: it is then taken off the unit and left live, and its tenant's Current Unit cleared.
  rent-change: a NEW tenancy from the agreement's start, keeping the old one's Payment Status; the old one ended
    the day before; its payments from the new start and its open tasks moved; the tenant and the unit untouched
    (5 Oct). A re-run refuses once a tenancy with that tenant, start and rent exists. An end that fails after the
    create is said (exit 1) and never creates again.
  Billing Year is set when the start's year is one of its choices, else left blank and said (no typecast).

USAGE
  tenancy-record.py show TENANCY                          the record and its comments (read only)
  tenancy-record.py comment TENANCY --task T --text "..." a dated comment (no approval needed)
  tenancy-record.py status TENANCY "In Payment" --task T  Payment Status (Unified)
  tenancy-record.py due-day TENANCY 9 --task T            Due Day of Month
  tenancy-record.py set-off TENANCY --from D --until D --task T
                                                          rent a letting agent keeps against our bill
                                                          counts as PAID for whole rent periods from D
                                                          (a due date) to D (the day before one)
  tenancy-record.py move-out TENANCY --end YYYY-MM-DD --task T --evidence "..."
                                                          the tenant has gone: ends the tenancy, clears its
                                                          payment status, makes the tenant Former and off the
                                                          unit, and voids the unit (six questions first)
  tenancy-record.py reinstate TENANCY --task T --evidence "..." [--apply]
                                                          the tenant has NOT gone: undoes the move-out on record
                                                          (a dry run unless --apply)
  tenancy-record.py nil-statement TENANCY --due D --task T --evidence "<sender, date, payout 0.00 line>"
                                                          a letting agent's statement shows no payout for the
                                                          rent due on D (Agent-Managed only; no approval, a
                                                          dated comment the rent check reads: finding 1354)
  tenancy-record.py link-payment TENANCY --transaction TX --task T --why "..."
                                                          a reconciled money-in bank line with no tenancy: links it
                                                          (no approval; the task names the tenancy)
  tenancy-record.py onboard --task T --unit RU --due-day N --type "Universal Credit" --email E [--replace TENANCY]
                                                          a NEW tenant from a signed agreement
  tenancy-record.py rent-change OLD --task T              a continuing tenant's new rent = a NEW tenancy
  add --dry-run to any other write to see the gate's answer and change nothing.
"""
import argparse
import importlib.util
import json
import os
import re
import sys
from datetime import date, datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from approval_evidence import APPROVED_AT, _ts, approval_evidence_problem  # noqa: E402

_spec = importlib.util.spec_from_file_location("rent_check_for_tenancy_record", os.path.join(HERE, "rent-check.py"))
rc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rc)

LEDGER = os.environ.get("TENANCY_RECORD_LEDGER") or os.path.expanduser(
    "~/knowledge-os/logs/tenancy-record/ledger.jsonl")

# Tenancies fields this door may write, by field id (js/config.js F.tenPayStatus, F.tenDueDay).
PAY_STATUS, DUE_DAY = rc.TY["payStatus"], rc.TY["dueDay"]
SET_OFF_FROM, SET_OFF_UNTIL = rc.TY["setOffFrom"], rc.TY["setOffUntil"]   # js/config.js F.tenSetOffFrom / Until
STATUSES = ("In Payment", "CFV", "CFV Actioned")
REF = "fldyNVvFn4x8GY14q"            # Tenancy Reference (js/config.js F.tenRef), for the message only
# Tasks fields (scripts/agent-dispatch.py AF; scripts/approval_evidence.py).
TK = dict(rc.TK, agentOutput="fldzswp8fx6PqpLQ5", approvalOutcome="fldrHBSr6qoUfaKuZ",
          approvalFeedback="fldtI7SJI4gEohHD1", feedbackHistory="fldOzsq68lhfprKJu")
REC_RE = re.compile(r"rec[A-Za-z0-9]{14}")
# The subject of a change is a tenancy, or for Onboard the agreement's Gmail message id (16 hex characters).
# A card writes the line as its own paragraph OR as a bullet in a list of changes, so the
# pattern takes an optional list marker ('- ', '* ', '• ', '1. ') and leading indent. Without it
# a DWP card of 3 Nov 2026 parsed as "no RECORD CHANGE line" and the approved
# Payment Status was never written (finding 20261104-agent-dispatch-1194). The marker is the ONLY
# thing allowed before 'RECORD CHANGE:': prose on the line still refuses, and a line in agent-written
# Your step text is cut off before this runs by approved_original().
CHANGE_BULLET = r"[ \t]*(?:[-*•–][ \t]+|\d+[.)][ \t]+)?"
CHANGE_RE = re.compile(rf"^{CHANGE_BULLET}RECORD CHANGE:\s*(?P<tenancy>rec[A-Za-z0-9]{{14}}|[0-9a-f]{{12,24}})\s+"
                       r"(?P<label>Payment Status|Due Day|Set-off|Move-out|Reinstate|Onboard|Rent change)\s*=\s*(?P<value>[^\n]+?)\s*$", re.M)
# Kept identical to scripts/agent-dispatch.py (tests/tenancy-record.test.js reads both). `block --kind KEVIN --steps`
# puts agent-written steps ON TOP of an approved card's Agent Output and keeps the approval (review round 3,
# 9 Oct 2026): only the original below the LAST divider is what Kevin approved.
YOUR_STEP_MARK = "YOUR STEP:"
YOUR_STEP_DIVIDER = "----- The agent's work, as you approved it -----"


class Refused(Exception):
    """The gate said no. Printed as {"refused": why}, exit 2: a result, never worked round."""


def _one(table, rec_id, fields=None):
    """The record, read through a list on its table, or None. A GET by id would find a record of
    another table too; a list filter on this table cannot."""
    params = {"filterByFormula": f"RECORD_ID()='{rec_id}'"}
    if fields:
        params["fields[]"] = fields
    rows = rc.fetch_all(table, params)
    return rows[0] if rows else None


def load_tenancy(tenancy_id):
    if not REC_RE.fullmatch(tenancy_id or ""):
        raise Refused(f"{tenancy_id!r} is not a record id")
    row = _one(rc.T_TENANCIES, tenancy_id)
    if not row:
        raise Refused(f"{tenancy_id} is not a tenancy (no row with that id in the Tenancies table)")
    return row


def load_task(task_id):
    if not REC_RE.fullmatch(task_id or ""):
        raise Refused(f"--task {task_id!r} is not a record id")
    row = _one(rc.T_TASKS, task_id)
    if not row:
        raise Refused(f"--task {task_id} is not a task (no row with that id in the Tasks table)")
    return row


def names_tenancy(task_fields, tenancy_id):
    """True when the task is about this tenancy, for a COMMENT: linked to it, or its id anywhere on the task."""
    if tenancy_id in (task_fields.get(TK["tenancies"]) or []):
        return True
    text = " ".join(str(task_fields.get(TK[k]) or "") for k in
                    ("name", "description", "notes", "agentOutput", "approvalFeedback", "feedbackHistory"))
    return tenancy_id in text


def approved_original(output):
    """The part of the Agent Output Kevin approved: below the last Your step divider when a YOUR STEP block sits on
    top (its steps are agent-written after his approval), and nothing at all for a block with no divider."""
    s = str(output or "")
    if not s.lstrip().startswith(YOUR_STEP_MARK):
        return s
    return s.rsplit(YOUR_STEP_DIVIDER, 1)[1] if YOUR_STEP_DIVIDER in s else ""


def change_problem(task, tenancy_id, label, value):
    """'' when Kevin approved THIS change to THIS tenancy on this task, as-is, else why not."""
    f = task.get("fields") or {}
    why = approval_problem(task)
    if why:
        return why
    outcome = rc.sel(f.get(TK["approvalOutcome"]))
    if outcome != "Approved as-is":
        return (f"task {task['id']} was {outcome}, not Approved as-is: after an edit the card may not say what he read, "
                "so put the change on a fresh card")
    for m in CHANGE_RE.finditer(approved_original(f.get(TK["agentOutput"]))):
        if m.group("tenancy") == tenancy_id and m.group("label") == label and m.group("value").strip() == str(value):
            return ""
    return (f"the card Kevin approved (task {task['id']}) has no line 'RECORD CHANGE: {tenancy_id} {label} = {value}': "
            "put the change on a card for him to approve (one tap)")


def approval_problem(task):
    """'' when Kevin approved this task for real, else why not."""
    f = task.get("fields") or {}
    outcome = rc.sel(f.get(TK["approvalOutcome"]))
    if not outcome.startswith("Approved"):
        return (f"Kevin has not approved task {task['id']} (Approval Outcome: {outcome or 'blank'}); "
                "a record change needs his approval on the task that asks for it")
    return approval_evidence_problem(f, task.get("createdTime"))


def gate(tenancy_id, task_id, change=None):
    """The tenancy and the task, or Refused. `change` is (label, value) for a field change."""
    tenancy, task = load_tenancy(tenancy_id), load_task(task_id)
    if change is None:
        if not names_tenancy(task.get("fields") or {}, tenancy_id):
            raise Refused(f"task {task_id} does not name tenancy {tenancy_id} (no Tenancies link and the id is "
                          "not written on it), so it cannot be the reason for a comment on that record")
        return tenancy, task
    why = change_problem(task, tenancy_id, *change)
    if why:
        raise Refused(why)
    return tenancy, task


def ended(tenancy):
    end = rc.parse_day((tenancy.get("fields") or {}).get(rc.TY["end"]))
    return end is not None and end < rc.today_london()


def stamp():
    return datetime.now(rc.LONDON).strftime("%d %b %Y %H:%M")


def task_label(task):
    return " ".join(str((task.get("fields") or {}).get(TK["name"]) or "").split())[:90]


def post_comment(tenancy_id, text):
    return rc.api("POST", f"{rc.T_TENANCIES}/{tenancy_id}/comments", {"text": text})


def ledger(row):
    os.makedirs(os.path.dirname(LEDGER), exist_ok=True)
    with open(LEDGER, "a") as fh:
        fh.write(json.dumps(dict(row, at=datetime.now(rc.LONDON).isoformat(timespec="seconds"))) + "\n")


def write_field(tenancy_id, field, value, label, task, why, dry_run):
    """Write one field, prove it landed, comment, log. Returns the result dict."""
    before = (load_tenancy(tenancy_id).get("fields") or {}).get(field)
    shown_before = rc.sel(before) if before not in (None, "") else "blank"
    if rc.sel(before) == str(value):
        return {"tenancy": tenancy_id, "field": label, "unchanged": str(value),
                "note": f"{label} already reads {value}; nothing written"}
    if dry_run:
        return {"tenancy": tenancy_id, "field": label, "from": shown_before, "to": str(value), "dryRun": True}
    # No typecast: a renamed choice must fail here, never be created quietly and read back as a pass.
    rc.api("PATCH", f"{rc.T_TENANCIES}/{tenancy_id}", {"fields": {field: value}})
    after = (load_tenancy(tenancy_id).get("fields") or {}).get(field)
    if rc.sel(after) != str(value):
        ledger({"kind": "unlanded", "tenancy": tenancy_id, "field": label, "to": str(value), "task": task["id"]})
        raise RuntimeError(f"{label} on {tenancy_id} reads {rc.sel(after)!r} after writing {value!r}: the write did not land")
    text = (f"{stamp()}: {label} changed from {shown_before} to {value} by the Accounts Receivable agent, on the "
            f"RECORD CHANGE line of the card Kevin approved, task {task['id']} ({task_label(task)}). Why: {why}")
    out = {"tenancy": tenancy_id, "field": label, "from": shown_before, "to": str(value), "task": task["id"]}
    ledger(dict(out, kind="write", why=why))
    try:
        post_comment(tenancy_id, text)
        out["commented"] = True
    except Exception as e:                                   # noqa: BLE001 — the write stands; said loudly
        out["commentProblem"] = f"the field was written but the tenancy comment failed: {str(e)[:200]}"
    return out


# ─── commands ────────────────────────────────────────────────────────
def cmd_show(a):
    t = load_tenancy(a.tenancy)
    comments = rc.api("GET", f"{rc.T_TENANCIES}/{a.tenancy}/comments", params={"pageSize": 100}).get("comments") or []
    f = t.get("fields") or {}
    return {"tenancy": a.tenancy, "reference": f.get(REF), "paymentStatus": rc.sel(f.get(PAY_STATUS)),
            "dueDay": rc.sel(f.get(DUE_DAY)), "rent": f.get(rc.TY["rent"]), "start": f.get(rc.TY["start"]),
            "end": f.get(rc.TY["end"]),
            "comments": [{"at": c.get("createdTime"), "text": c.get("text")} for c in comments]}


def cmd_comment(a):
    text = " ".join(str(a.text or "").split())
    if len(text) < 15:
        raise Refused("a comment needs the fact itself (at least a sentence), not a placeholder")
    if rc.NIL_MARK_RE.search(text):
        # Only nil-statement writes that marker, after its checks (finding 1354).
        raise Refused("a NIL STATEMENT line is written by `tenancy-record.py nil-statement`, never as a comment")
    _, task = gate(a.tenancy, a.task)
    body = f"{stamp()}: {text} (task {task['id']}: {task_label(task)})"
    if MOVE_OUT_DOOR_RE.match(body) or REINSTATED_RE.match(body):
        # reinstate reads those records to know what to put back, so only their doors write them (finding 1388).
        raise Refused("that wording is the record the move-out and reinstate doors write; say it in your own words")
    if a.dry_run:
        return {"tenancy": a.tenancy, "comment": body, "dryRun": True}
    c = post_comment(a.tenancy, body)
    ledger({"kind": "comment", "tenancy": a.tenancy, "task": task["id"], "comment": c.get("id")})
    return {"tenancy": a.tenancy, "commented": c.get("id")}


def cmd_status(a):
    if a.value not in STATUSES:
        raise Refused(f"Payment Status may only be set to {', '.join(STATUSES)} here; {a.value!r} is refused "
                      "(a Void goes through the six-question gate in the airtable-tenancy-ender skill)")
    tenancy, task = gate(a.tenancy, a.task, ("Payment Status", a.value))
    if ended(tenancy):
        raise Refused(f"tenancy {a.tenancy} has ended; its payment status is not changed")
    return write_field(a.tenancy, PAY_STATUS, a.value, "Payment Status", task, a.why, a.dry_run)


def whole_periods(start, until, due_day):
    """True when a set-off from `start` to `until` covers whole rent periods for this due day: From is a due date and
    Until the day before one."""
    after = until + timedelta(days=1)
    return rc.due_on(start.year, start.month, due_day) == start and rc.due_on(after.year, after.month, due_day) == after


def card_set_off(task, tenancy_id):
    """(from, until) of the Set-off line for this tenancy on the card Kevin approved, or None."""
    for m in CHANGE_RE.finditer(approved_original((task.get("fields") or {}).get(TK["agentOutput"]))):
        if m.group("tenancy") == tenancy_id and m.group("label") == "Set-off":
            parts = re.fullmatch(r"(\d{4}-\d{2}-\d{2})\s+to\s+(\d{4}-\d{2}-\d{2})", m.group("value").strip())
            if parts:
                return rc.parse_day(parts.group(1)), rc.parse_day(parts.group(2))
    return None


def cmd_due_day(a):
    if not (1 <= a.day <= 31):
        raise Refused(f"a due day is 1 to 31, not {a.day}")
    tenancy, task = gate(a.tenancy, a.task, ("Due Day", str(a.day)))
    if ended(tenancy):
        raise Refused(f"tenancy {a.tenancy} has ended; its due day is not changed")
    # A set-off still running must stay whole rent periods (finding 20261017-agent-dispatch-971, item 2): a new due
    # day that leaves it mid-period would read a whole month as paid in the rent check and a few days in the rent
    # statement. It goes through only when the same card re-records the set-off, lined up with the new day, and that
    # set-off passes the set-off command's own checks, carries on from the running one and has not ended; this command
    # then writes it too (review of PR #980), so the due day never lands without it. A window already over has been read
    # for the periods it ran and is left alone.
    f = tenancy.get("fields") or {}
    so_from, so_until = rc.parse_day(f.get(SET_OFF_FROM)), rc.parse_day(f.get(SET_OFF_UNTIL))
    again = None
    if (so_from and so_until and so_from <= so_until and so_until >= rc.today_london()
            and not whole_periods(so_from, so_until, a.day)):
        again = card_set_off(task, a.tenancy)
        if not again:
            why = "the card has no Set-off line for this tenancy"
        else:
            why = set_off_problem(tenancy, again[0], again[1], a.day)
            # The set-off command's own card check (its gate), before anything is written: a line it would not take
            # (two spaces, say) must refuse here, never after the due day has landed.
            if not why and again[0] and again[1]:
                why = change_problem(task, a.tenancy, "Set-off", f"{again[0].isoformat()} to {again[1].isoformat()}")
            if not why and not (again[0] <= so_until and again[1] >= so_from):
                why = f"the card's set-off ({again[0]} to {again[1]}) does not carry on from the running one"
            if not why and again[1] < rc.today_london():
                why = f"the card's set-off ended on {again[1]}"
        if why:
            raise Refused(f"tenancy {a.tenancy} has rent paid by set-off from {so_from} to {so_until}, which would no "
                          f"longer be whole rent periods with due day {a.day}: re-record the set-off first. Put a "
                          f"'RECORD CHANGE: {a.tenancy} Set-off = <a due date> to <the day before one>' line lined up "
                          f"with the {a.day}th on the same card as the Due Day line; this command writes both ({why})")
    out = write_field(a.tenancy, DUE_DAY, str(a.day), "Due Day of Month", task, a.why, a.dry_run)
    if again:
        if a.dry_run:
            out["setOff"] = {"field": "Rent Set-off", "to": f"{again[0]} to {again[1]}", "dryRun": True}
        else:
            # The set-off command itself, so every one of its checks runs again against the new due day.
            done = cmd_set_off(argparse.Namespace(tenancy=a.tenancy, start=again[0].isoformat(),
                                                  until=again[1].isoformat(), task=a.task, why=a.why, dry_run=False))
            out["setOff"] = done
            if done.get("commentProblem"):
                out["commentProblems"] = [done["commentProblem"]]
    return out


def set_off_problem(tenancy, start, until, due_day):
    """'' when a set-off from `start` to `until` passes the set-off command's checks for this due day, else why not."""
    if not start or not until:
        return "--from and --until are dates, YYYY-MM-DD"
    if until < start:
        return f"the set-off ends ({until}) before it starts ({start})"
    if (until - start).days > 3 * 366:
        return "a set-off longer than three years is not a set-off; ask Kevin"
    if ended(tenancy):
        return f"tenancy {tenancy['id']} has ended; no set-off is written"
    # Whole rent periods only (independent review, 9 Oct 2026): a window ending mid-period would read a whole month as
    # paid in the rent check and a few days in the rent statement. From is a due date; Until is the day before one.
    if not whole_periods(start, until, due_day):
        return (f"a set-off covers whole rent periods: --from must be a due date (the {due_day}th) and --until "
                "the day before one")
    return ""


def cmd_set_off(a):
    """Rent paid by set-off from one day to another, both inclusive. Kevin, 6 Oct 2026 (30 Burnbank Gardens): a
    letting agent keeping the rent against a bill we owe them means the rent is paid, "so it's not a cash flow
    void". The rent check, the Cash Flow Voids page and the rent statement count those days as paid."""
    start, until = rc.parse_day(a.start), rc.parse_day(a.until)
    tenancy = load_tenancy(a.tenancy)
    try:
        due_day = int(rc.sel((tenancy.get("fields") or {}).get(DUE_DAY)))
    except ValueError:
        raise Refused(f"tenancy {a.tenancy} has no due day, so a set-off cannot be lined up with its rent")
    why = set_off_problem(tenancy, start, until, due_day)
    if why:
        raise Refused(why)
    tenancy, task = gate(a.tenancy, a.task, ("Set-off", f"{start.isoformat()} to {until.isoformat()}"))
    f = tenancy.get("fields") or {}
    before = (f.get(SET_OFF_FROM) or "blank", f.get(SET_OFF_UNTIL) or "blank")
    want = (start.isoformat(), until.isoformat())
    if before == want:
        return {"tenancy": a.tenancy, "unchanged": f"{want[0]} to {want[1]}"}
    if a.dry_run:
        return {"tenancy": a.tenancy, "field": "Rent Set-off", "from": f"{before[0]} to {before[1]}",
                "to": f"{want[0]} to {want[1]}", "dryRun": True}
    rc.api("PATCH", f"{rc.T_TENANCIES}/{a.tenancy}", {"fields": {SET_OFF_FROM: want[0], SET_OFF_UNTIL: want[1]}})
    g = load_tenancy(a.tenancy).get("fields") or {}
    if (g.get(SET_OFF_FROM), g.get(SET_OFF_UNTIL)) != want:
        ledger({"kind": "unlanded", "tenancy": a.tenancy, "field": "Rent Set-off", "to": f"{want[0]} to {want[1]}",
                "task": task["id"]})
        raise RuntimeError(f"the set-off on {a.tenancy} reads {g.get(SET_OFF_FROM)!r} to {g.get(SET_OFF_UNTIL)!r} "
                           f"after writing {want[0]} to {want[1]}: the write did not land")
    out = {"tenancy": a.tenancy, "field": "Rent Set-off", "from": f"{before[0]} to {before[1]}",
           "to": f"{want[0]} to {want[1]}", "task": task["id"]}
    ledger(dict(out, kind="write", why=a.why))
    authority = f"the RECORD CHANGE line of the card Kevin approved, task {task['id']}"
    text = (f"{stamp()}: rent paid by set-off from {start.strftime('%-d %b %Y')} to {until.strftime('%-d %b %Y')} "
            f"(was {before[0]} to {before[1]}), counted as paid, by the Accounts Receivable agent on {authority} "
            f"({task_label(task)}). Why: {a.why}")
    try:
        post_comment(a.tenancy, text)
        out["commented"] = True
    except Exception as e:                                   # noqa: BLE001 — the write stands; said loudly
        out["commentProblem"] = f"the set-off was written but the tenancy comment failed: {str(e)[:200]}"
    return out


# A nil payout, as the letting agent's statement writes it: a payout phrase with 0.00, £0 or nil right after it
# ("payout 0.00", "Balance paid to landlord: £0.00", "Total remitted 0.00", "net payment nil"). The figure must follow
# the phrase within a few characters with no other figure between (review of the first draft: "payout £450.00, fees
# 0.00" passed when the two were searched apart). "Total payments to landlord £0.00" is how one agent's statement heads
# it (the first live record, 19 Nov 2026).
PAYOUT_PHRASE = (r"(?:pay\s?-?outs?|paid\s+out|paid\s+to\s+(?:the\s+)?(?:landlord|you)|due\s+to\s+(?:the\s+)?landlord|"
                 r"payments?\s+to\s+(?:the\s+)?(?:landlord|you)|"
                 r"landlord\s+payment|remitted|remittance|net\s+(?:payment|payable|amount|to\s+(?:the\s+)?landlord|to\s+you))")
NIL_FIGURE = r"(?:£\s?0(?:\.00)?(?![\d.])|(?<![\d.£])0\.00(?!\d)|\bnil\b)"
# Between the words and the figure: only separators and a few linking words, never another item's words (review round
# 2: "Remittance advice: nil deductions. Payout £450.00" passed on a gap of any 25 letters).
NIL_GAP = r"(?:[\s:=\-–]|\b(?:of|is|amount|total|gbp)\b)*"
NIL_PAYOUT_RE = re.compile(rf"(?i)\b{PAYOUT_PHRASE}\b{NIL_GAP}{NIL_FIGURE}")
# Money above zero ANYWHERE in the quote means the statement shows money moving, so it is not a nil statement as quoted
# (two review rounds of the wording fix, 19 Nov 2026: a list of payout wording is never complete, so "Transfer to
# landlord £454.40", "(£454.40)" and "Total payments to landlord £454.40, Outstanding payments to landlord £0.00" all
# passed a phrase check). Money is a £ figure or a figure with two decimals; a date, a reference or a Gmail id is not.
MONEY_RE = re.compile(r"(?i)(?:£|\bgbp)\s?\(?\s?(\d[\d,]*(?:\.\d+)?)|(?<![\w.£/:])(\d[\d,]*(?:\.\d+)?)\s?gbp\b|"
                      r"(?<![\d.£\w])(\d[\d,]*\.\d{2})(?![\d.])")
CLOCK_RE = re.compile(r"(?:[01]?\d|2[0-3])\.[0-5]\d")


def money_above_zero(text):
    """The first money figure above zero in the text, as written, or ''. A bare two-decimal figure is skipped when it is
    a percentage, a flat number (Apartment 3.04) or a clock time beside "at", "am" or "pm" (9.30am); 454.40 pm is
    never a time, so it is money per month (review rounds 3 and 4, 19 Nov 2026)."""
    t = text or ""
    for m in MONEY_RE.finditer(t):
        figure = m.group(1) or m.group(2) or m.group(3)
        if m.group(3):
            before, after = t[:m.start()].lower(), t[m.end():].lower()
            if re.match(r"\s?%", after) or re.search(r"\b(?:flat|apartment)\s$", before):
                continue
            if CLOCK_RE.fullmatch(figure) and (re.search(r"\bat\s$", before) or re.match(r"\s?(?:am|pm)\b", after)):
                continue
        try:
            if float(figure.replace(",", "")) > 0:
                return m.group(0).strip()
        except ValueError:
            return m.group(0).strip()                         # an unreadable figure is not a nil
    return ""


def nil_statement_problem(tenancy, tenants, due, evidence, today):
    """'' when a nil statement for `due` may be recorded on this tenancy, else why not."""
    f = tenancy.get("fields") or {}
    if not due:
        return "--due is a date, YYYY-MM-DD"
    if not rc.is_live(f, today) or ended(tenancy):
        return f"tenancy {tenancy['id']} has ended; nothing is recorded on it"
    if rc.tenant_type(f, tenants) != rc.AGENT_MANAGED:
        return (f"tenancy {tenancy['id']} is not Agent-Managed: only a letting agent's statement can show that no "
                "payout was due, and the rent check reads a nil statement on an agent-managed rent only")
    try:
        due_day = int(rc.sel(f.get(DUE_DAY)))
    except ValueError:
        due_day = 0
    if not 1 <= due_day <= 31:
        return f"tenancy {tenancy['id']} has no usable due day, so --due cannot be checked against its rent dates"
    if rc.due_on(due.year, due.month, due_day) != due:
        return f"{due.isoformat()} is not one of this tenancy's due dates (its rent falls due on the {due_day}th)"
    start = rc.parse_day(f.get(rc.TY["start"]))
    if start and due < start:
        return f"{due.isoformat()} is before the tenancy began ({start.isoformat()})"
    if due > today:
        return f"{due.isoformat()} is in the future: a statement can only say a payout was nil for a rent already due"
    text = " ".join(str(evidence or "").split())
    if rc.NIL_MARK_RE.search(text):
        return "--evidence is the statement's own words, not a NIL STATEMENT line"
    paid = money_above_zero(text)
    if paid:
        return (f"--evidence shows money above zero ({paid}): quote only the statement's nil lines (its payout and "
                "income), and record nothing if any money was paid to us for that rent")
    if len(text) < 20 or not NIL_PAYOUT_RE.search(text):
        return ("--evidence quotes the statement itself: who sent it, its date, and its payout line showing 0.00 or nil "
                "right after the payout words (for example \"StayCay statement for September, emailed 8 Oct 2026: "
                "payout 0.00\")")
    return ""


def cmd_nil_statement(a):
    """A letting agent's statement shows no payout for one rent due date (finding 1354, 19 Nov 2026). The rent check
    and the AGENT RENT LATE send then do not count that rent as owed (agent_email_format.nil_statement_dates). It needs
    no approval: like a comment, it records the agent's own written figure, quoted in the comment, on a task that names
    the tenancy, and it changes no field. One recorded in error is taken back with --withdraw (a dated withdrawal
    comment; the newest of the two wins), never by a hand comment, which cannot write the marker."""
    due = rc.parse_day(a.due)
    tenancy, task = gate(a.tenancy, a.task)
    held = rc.nil_statement_dates(rc.read_comments(a.tenancy))
    reason = " ".join(str(a.evidence).split())
    if a.withdraw:
        if not due:
            raise Refused("--due is a date, YYYY-MM-DD")
        if due not in held:
            return {"tenancy": a.tenancy, "unchanged": f"no nil statement for {due.isoformat()} is recorded"}
        if len(reason) < 15 or rc.NIL_MARK_RE.search(reason):
            raise Refused("--evidence says why the nil statement is withdrawn, in a sentence of your own words")
        body = (f"{stamp()}: {rc.NIL_STATEMENT_MARK}WITHDRAWN {due.isoformat()}: {rc.NIL_WITHDRAWN_SENTENCE}, so the "
                f"rent check counts that rent as owed again. Why: {reason} (task {task['id']}: {task_label(task)})")
        kind = "nil-statement-withdrawn"
    else:
        f = tenancy.get("fields") or {}
        tenants = {}
        for tid in f.get(rc.TY["tenants"]) or []:
            row = _one(rc.T_TENANTS, tid, [rc.TN["payType"]])
            if row:
                tenants[tid] = row.get("fields") or {}
        why = nil_statement_problem(tenancy, tenants, due, a.evidence, rc.today_london())
        if why:
            raise Refused(why)
        if due in held:
            return {"tenancy": a.tenancy, "unchanged": f"a nil statement for {due.isoformat()} is already recorded"}
        body = (f"{stamp()}: {rc.NIL_STATEMENT_MARK}{due.isoformat()}: {rc.NIL_STATEMENT_SENTENCE}, so the rent check "
                f"does not count it as owed. Evidence: {reason} (task {task['id']}: {task_label(task)})")
        kind = "nil-statement"
    if a.dry_run:
        return {"tenancy": a.tenancy, "comment": body, "dryRun": True}
    c = post_comment(a.tenancy, body)
    ledger({"kind": kind, "tenancy": a.tenancy, "due": due.isoformat(), "task": task["id"], "comment": c.get("id")})
    return {"tenancy": a.tenancy, ("withdrawn" if a.withdraw else "nilStatement"): due.isoformat(),
            "commented": c.get("id")}


def link_payment_problem(tenancy, line):
    """'' when this bank line can be this tenancy's rent, else why not. `line` is its fields, keyed by field id."""
    others = [x for x in (line.get(TX_TENANCY) or []) if x != tenancy["id"]]
    if others:
        return (f"it is already linked to another tenancy ({', '.join(others)}): a wrong link is Kevin's to change, "
                "so put it on a card")
    amount = line.get(TX_AMOUNT)
    if isinstance(amount, bool) or not isinstance(amount, (int, float)) or not amount > 0:
        return f"its amount reads {'blank' if amount is None else amount}: only money in can be rent"
    if line.get(TX_RECONCILED) is not True:
        return "it is not reconciled: that is the Bookkeeper's job, and the rent check ignores the line until it is done"
    if (line.get(TX_SPLIT_COUNT) or 0) > 1:
        return "it is a split parent: link the split part that is the rent"
    day = rc.parse_day(line.get(TX_DATE))
    if not day:
        return "its date is blank or unreadable"
    start = rc.parse_day((tenancy.get("fields") or {}).get(rc.TY["start"]))
    if start and day < start - timedelta(days=LINK_EARLY_DAYS):
        return (f"it is dated {day.isoformat()}, more than {LINK_EARLY_DAYS} days before the tenancy began "
                f"({start.isoformat()}), so it belongs to someone else")
    return ""


def cmd_link_payment(a):
    """Link a reconciled money-in bank line that has no tenancy to this one. On 3 Dec 2026 two rent payments were
    reconciled with no Tenancy link, so the rent check counted the rent unpaid, and no door wrote that link. It needs
    no approval: like a comment, it records what the bank already shows, on a task that names the tenancy. It fills a
    blank link only, never overwrites or appends."""
    tenancy, task = gate(a.tenancy, a.task)
    if not REC_RE.fullmatch(a.transaction or ""):
        raise Refused(f"--transaction {a.transaction!r} is not a record id")
    fields = [TX_TENANCY, TX_DATE, TX_AMOUNT, TX_RECONCILED, TX_NAME, TX_SPLIT_COUNT]
    line = _strict_one(rc.T_TX, a.transaction, fields, "bank line").get("fields") or {}
    why = link_payment_problem(tenancy, line)
    if why:
        raise Refused(f"bank line {a.transaction} is not linked to tenancy {a.tenancy}: {why}")
    if line.get(TX_TENANCY) == [a.tenancy]:
        return {"tenancy": a.tenancy, "transaction": a.transaction, "unchanged": "already linked to this tenancy"}
    day, amount = rc.parse_day(line[TX_DATE]), line[TX_AMOUNT]
    end = rc.parse_day((tenancy.get("fields") or {}).get(rc.TY["end"]))
    text = (f"{stamp()}: bank line {a.transaction} of {long_text(day)} for £{amount:,.2f} "
            f"({one_line(line.get(TX_NAME))[:80]}) linked to this tenancy"
            + (" (paid after the tenancy ended)" if end and day > end else "")
            + f" by the Accounts Receivable agent, so the rent check counts it, task {task['id']} ({task_label(task)}). "
              f"Why: {one_line(a.why)}")
    out = {"tenancy": a.tenancy, "transaction": a.transaction, "date": day.isoformat(), "amount": amount}
    if a.dry_run:
        return dict(out, **{"from": "blank", "to": a.tenancy, "dryRun": True})
    rc.api("PATCH", f"{rc.T_TX}/{a.transaction}", {"fields": {TX_TENANCY: [a.tenancy]}})
    try:
        back = (_strict_one(rc.T_TX, a.transaction, [TX_TENANCY], "bank line").get("fields") or {}).get(TX_TENANCY)
        reads = "" if back == [a.tenancy] else f"its Tenancy reads {back!r} after writing {a.tenancy}: the link did not land"
    except Refused as e:                                     # the write was sent, so "nothing is written" would be untrue
        reads = f"the link was sent but could not be read back ({e}): run the same command again to check it"
    if reads:
        ledger(dict(out, kind="unlanded", task=task["id"], problem=reads))
        raise RuntimeError(f"bank line {a.transaction}: {reads}")
    out.update(linked=True, task=task["id"])
    ledger(dict(out, kind="link-payment", why=a.why))
    try:
        post_comment(a.tenancy, text)
        out["commented"] = True
    except Exception as e:                                   # noqa: BLE001 — the write stands; said loudly
        out["commentProblem"] = f"the bank line was linked but the tenancy comment failed: {str(e)[:200]}"
    return out


# ─── move-in and rent change ─────────────────────────────────────────
T_UNITS = "tblM3mZCR5kiEdWMj"
UNIT_NAME = "fldr8sliyu8h2jw9t"         # Rental Units: Rental Unit (the primary field, "Unit 1 – 18 Example Road")
UNIT_REF = rc.TY["unitRef"]             # Tenancies: Unit Reference (lookup of that name)
TEN = {"name": "fldxBKW7QnujSDWqA", "status": "fldAXzP9SGIHiAhrv", "payType": "fldZbrk8Xw5Dcwxhi",
       "unit": "fldeLsZYqbKS77S2V", "email": "fldybEduFY3DWWTfT", "dueDay": "fldWjCUbAOQmTKfFP",
       "agreement": "fldCqe5vCXSPDbGev"}
TY_IN = {"customers": rc.TY["tenants"], "unit": "fld7cjLLEHKAx49OK", "frequency": "fld5O24mC8vOezjXK",
         "dueDay": DUE_DAY, "deposit": "fldVMMm4Cs1JaT6b9", "metrics": "fldtuYDCmzfO7EB8a",
         "fixedCost": "fldah9Aw21NniH2z7", "maintenance": "fldx64wdvjgI1xfi7", "cashflow": "fldoJHQv6KJCb8fNE",
         "tenantsCopy": "fld82PCRs75UeYfSA", "start": rc.TY["start"], "end": rc.TY["end"],
         "rent": rc.TY["rent"], "initialDue": "fldlZKHKwmEUl7YPm", "nextDue": "fldXwCxcyiBDD6qQN",
         "billingYear": "fldhnwX4fCmr0jU71", "payStatus": PAY_STATUS, "docLinks": "fldaJGnXuCOLTqAs1",
         "agreementUrl": "fldolJbKTPDSF9RwU"}
# The links a unit carries on each of its tenancies (the 5 Oct 2026 rent-change recipe): copied, never invented.
UNIT_LINKS = ("metrics", "fixedCost", "maintenance", "cashflow")
TX_TENANCY, TX_DATE = rc.TX["tenancy"], rc.TX["date"]
# What link-payment reads on a bank line. Kept here, not in rc.TX, whose values feed the rent check's own reads.
TX_AMOUNT = rc.TX["amount"]             # Transactions: Report Amount (js/config.js F.txReportAmount)
TX_RECONCILED = "fldxKX1IbIFcAOnn5"     # js/config.js F.txReconciled
TX_NAME = "fldsbuAJCTsXHug4C"           # *Name, the bank text (js/config.js F.txName)
TX_SPLIT_COUNT = "fld20FWX7yjM8P2Kz"    # js/config.js F.txSplitCount
LINK_EARLY_DAYS = 31                    # how far before a tenancy's start its first payment can land
PAY_TYPES = ("Universal Credit", "Working", "Agent-Managed")
EMAIL_RE = re.compile(r"[\w.+'-]+@[\w-]+(?:\.[\w-]+)+")
AGREEMENT_LINE_RE = re.compile(r"^(AGREEMENT (?:NAME|RENT|START|HOUSE)):[ \t]*(.*?)[ \t]*$", re.M)


def _rsc():
    import rent_signed_check
    return rent_signed_check


def agreement_of(task):
    """(Gmail id, agreement) for a TENANCY RECORD task the rent check raised: the agreement as the rent check read it
    (its cache, keyed by the task's own Gmail id), refused unless the task's AGREEMENT lines say exactly the same."""
    rsc = _rsc()
    f = task.get("fields") or {}
    desc = str(f.get(TK["description"]) or "")
    keys = set(re.findall(re.escape(rsc.KEY_MARK) + r"(\S+)", f"{f.get(TK['notes']) or ''}\n{desc}"))
    if not str(f.get(TK["name"]) or "").startswith(rsc.PREFIX) or len(keys) != 1:
        raise Refused(f"task {task['id']} is not a TENANCY RECORD task the rent check raised (its name and one "
                      f"'{rsc.KEY_MARK.strip()}' line)")
    mail = keys.pop()
    a = rsc.read_cache(rsc.CACHE).get(mail)
    if not a:
        raise Refused(f"the rent check has no reading of agreement {mail} (its cache {rsc.CACHE}); run the rent check")
    if a.get("rent") is None or not a.get("start") or not a.get("name") or not a.get("house"):
        raise Refused("the rent check could not read this agreement's rent, start date, tenant or house: it is Kevin's, "
                      "put it on a card with what the PDF says")
    if rsc.stale(a):
        raise Refused(f"the rent check's reading of agreement {mail} is from an older reader: run the rent check, "
                      "which reads it again")
    want = {"AGREEMENT NAME": str(a["name"]), "AGREEMENT RENT": f"{float(a['rent']):.2f}",
            "AGREEMENT START": str(a["start"]), "AGREEMENT HOUSE": str(a.get("house") or a.get("doc") or "")}
    said = {}
    for k, v in AGREEMENT_LINE_RE.findall(desc):
        said.setdefault(k, set()).add(v)
    for k, v in want.items():
        got = said.get(k) or set()
        if k == "AGREEMENT RENT":
            same = len(got) == 1 and _money(next(iter(got))) is not None and abs(_money(next(iter(got))) - float(a["rent"])) < 0.005
        else:
            same = got == {v}
        if not same:
            shown = " / ".join(sorted(got)) or "missing"
            raise Refused(f"task {task['id']}'s {k} line reads '{shown}' but the rent check read '{v}' off the agreement: "
                          "the task and the agreement disagree, so nothing is written (a fresh reading needs a fresh task)")
    return mail, a


def _money(text):
    try:
        return float(str(text).replace("£", "").replace(",", "").strip())
    except ValueError:
        return None


def first_due(start, due_day):
    """The first due date on or after the start."""
    d = rc.due_on(start.year, start.month, due_day)
    return d if d >= start else rc.next_due(d, due_day)


def next_due_from(start, due_day, today):
    """(the first due date, the next due date on or after today)."""
    due = nxt = first_due(start, due_day)
    while nxt < today:
        nxt = rc.next_due(nxt, due_day)
    return due, nxt


def read_records():
    """(tenancies in rent_signed_check.on_record's shape, {tenant id: (name, email)}): a fresh read of both tables.
    Zero rows from either is a broken read, never an empty business."""
    tys = []
    for t in rc.fetch_all(rc.T_TENANCIES, {"fields[]": [TY_IN["start"], TY_IN["rent"], TY_IN["customers"], UNIT_REF,
                                                        TY_IN["end"], TY_IN["unit"]]}):
        f = t.get("fields") or {}
        tys.append({"id": t["id"], "fields": {"start": f.get(TY_IN["start"]), "rent": f.get(TY_IN["rent"]),
                                              "tenants": f.get(TY_IN["customers"]) or [], "unit": f.get(UNIT_REF) or [],
                                              "unitIds": f.get(TY_IN["unit"]) or [], "end": f.get(TY_IN["end"])}})
    people = {}
    for t in rc.fetch_all(rc.T_TENANTS, {"fields[]": [TEN["name"], TEN["email"]]}):
        f = t.get("fields") or {}
        people[t["id"]] = (str(f.get(TEN["name"]) or ""), str(f.get(TEN["email"]) or ""))
    if not tys or not people:
        raise RuntimeError(f"control failed: read {len(tys)} tenancies and {len(people)} tenants; the read is broken")
    return tys, people


def still_unrecorded(mail, ag, tys, people, today):
    rec = _rsc().on_record(ag, tys, {k: v[0] for k, v in people.items()}, today)
    if rec:
        raise Refused(f"agreement {mail} is on record already: tenancy {rec[0]}"
                      + (" carries it as a renewal at the same rent" if rec[1] else " starts with it")
                      + "; nothing is created twice")


def live_on_unit(unit_id, tys, today):
    out = []
    for t in tys:
        f = t["fields"]
        end = rc.parse_day(f.get("end"))
        if unit_id in (f.get("unitIds") or []) and (end is None or end >= today):
            out.append(t["id"])
    return out


def copy_unit_links(unit_id):
    """The unit-level links from the newest tenancy on this unit, so a new tenancy reports where its unit does."""
    rows = [t for t in rc.fetch_all(rc.T_TENANCIES, {"fields[]": [TY_IN["unit"], TY_IN["start"]] + [TY_IN[k] for k in UNIT_LINKS]})
            if unit_id in ((t.get("fields") or {}).get(TY_IN["unit"]) or [])]
    rows.sort(key=lambda t: str((t.get("fields") or {}).get(TY_IN["start"]) or ""))
    f = (rows[-1].get("fields") or {}) if rows else {}
    return {TY_IN[k]: f[TY_IN[k]] for k in UNIT_LINKS if f.get(TY_IN[k])}


def billing_year(start):
    """({Billing Year: year} or {}, what to say). The year is written only when it is already a choice: no typecast,
    so a missing year is said, never created quietly (independent review, 9 Oct 2026)."""
    choices = rc.field_choices(rc.T_TENANCIES, TY_IN["billingYear"])
    if str(start.year) in choices:
        return {TY_IN["billingYear"]: str(start.year)}, ""
    return {}, (f"Billing Year left blank: {start.year} is not one of its choices ({', '.join(c for c in choices if c)}); "
                "set it once the choice exists")


def create(table, fields):
    return rc.api("POST", table, {"records": [{"fields": fields}]})["records"][0]["id"]


def comment_or_say(out, tenancy_id, text):
    try:
        post_comment(tenancy_id, text)
    except Exception as e:                                   # noqa: BLE001 — the write stands; said loudly
        out.setdefault("commentProblems", []).append(f"{tenancy_id}: {str(e)[:150]}")


def ledger_rows():
    """Every row of the ledger, in order. A torn line is skipped."""
    out = []
    try:
        with open(LEDGER) as fh:
            for ln in fh:
                try:
                    row = json.loads(ln) if ln.strip() else None
                except ValueError:
                    continue
                if isinstance(row, dict):
                    out.append(row)
    except FileNotFoundError:
        pass
    return out


def onboard_value(unit, unit_name, due_day, kind, email, replace=None, replace_name=None):
    """The value of the Onboard line these arguments must match, word for word. Each id carries its record's own name
    in brackets (independent review, 9 Oct 2026: an id alone tells Kevin nothing), read here from the records, so a
    line that names another room is not this line."""
    return (f"unit {unit} ({unit_name}), due {due_day}, {kind}, {email}"
            + (f", replace {replace} ({replace_name})" if replace else ""))


def cmd_onboard(a):
    rsc = _rsc()
    if a.type not in PAY_TYPES:
        raise Refused(f"--type is one of {', '.join(PAY_TYPES)}")
    if not (1 <= a.due_day <= 31):
        raise Refused(f"a due day is 1 to 31, not {a.due_day}")
    email = str(a.email or "").strip()
    if not EMAIL_RE.fullmatch(email):
        raise Refused(f"--email {email!r} is not an email address")
    if not REC_RE.fullmatch(a.unit or ""):
        raise Refused(f"--unit {a.unit!r} is not a record id")
    if a.replace and not REC_RE.fullmatch(a.replace):
        raise Refused(f"--replace {a.replace!r} is not a record id")
    task = load_task(a.task)
    mail, ag = agreement_of(task)
    unit = _one(T_UNITS, a.unit)
    if not unit:
        raise Refused(f"{a.unit} is not a rental unit")
    unit_name = " ".join(str((unit.get("fields") or {}).get(UNIT_NAME) or "").split())   # "Unit 1 – 18 Example Road"
    if not unit_name:
        raise Refused(f"rental unit {a.unit} has no name, so the line Kevin approves cannot say which room it is")
    tys, people = read_records()
    replace_name = None
    if a.replace:
        old = next((t for t in tys if t["id"] == a.replace), None)
        if not old:
            raise Refused(f"--replace {a.replace} is not a tenancy")
        refs = [" ".join(str(u).split()) for u in (old["fields"].get("unit") or [])]
        if refs != [unit_name] or a.unit not in (old["fields"].get("unitIds") or []):
            raise Refused(f"tenancy {a.replace}'s Unit Reference is '{', '.join(refs) or 'blank'}', not this unit "
                          f"'{unit_name}': it is not the tenancy on unit {a.unit}")
        replace_name = refs[0]
    line = onboard_value(a.unit, unit_name, a.due_day, a.type, email, a.replace, replace_name)
    why = change_problem(task, mail, "Onboard", line)
    if why:
        raise Refused(f"{why}. The line, exactly: RECORD CHANGE: {mail} Onboard = {line}")
    if ag.get("several"):
        raise Refused(f"the agreement names more than one person ({ag.get('name') or ', '.join(ag.get('signers') or [])}): "
                      "a joint tenancy or a guarantor is never onboarded as one person; it is Kevin's, on a card")
    start = date.fromisoformat(ag["start"])
    if not ag.get("house") or not rsc.same_house(ag["house"], unit_name):
        raise Refused(f"unit {a.unit} ({unit_name or 'no name'}) is not at {ag.get('house') or 'the agreement house'}")
    today = rc.today_london()
    rows = ledger_rows()
    done = [r for r in rows if r.get("kind") == "onboard" and r.get("mail") == mail]
    if done:
        raise Refused(f"agreement {mail} was onboarded already: tenant {done[-1].get('tenantId')}, tenancy "
                      f"{done[-1].get('tenancy')}")
    still_unrecorded(mail, ag, tys, people, today)
    # A tenant this door created for THIS agreement whose tenancy then failed is the same person: reused, never
    # refused as "already on record" and never created twice (independent review, 9 Oct 2026).
    made = [r.get("tenantId") for r in rows if r.get("kind") == "tenant-created" and r.get("mail") == mail]
    reuse = next((t for t in reversed(made) if t in people), None)
    for tid, (tname, temail) in people.items():
        if tid == reuse:
            continue
        if (temail and temail.lower() == email.lower()) or rsc.same_person(tname, ag["name"]):
            raise Refused(f"tenant {tid} ({tname}) is already on record: a returning tenant or a rent change is not "
                          "an onboarding (rent-change, or a card for Kevin)")
    others = live_on_unit(a.unit, tys, today)
    if others:
        if a.replace not in others or len(others) > 1:
            raise Refused(f"unit {a.unit} has live tenancy {', '.join(others)}: the Onboard line Kevin approves names it "
                          "with ', replace <that tenancy>'")
    elif a.replace:
        raise Refused(f"--replace {a.replace} is not a live tenancy on unit {a.unit}")
    name = " ".join(w[:1].upper() + w[1:] for w in ag["name"].split())
    due, nxt = next_due_from(start, a.due_day, today)
    year, year_note = billing_year(start)
    plan = {"tenant": name, "unit": a.unit, "unitName": unit_name, "start": ag["start"], "rent": ag["rent"],
            "dueDay": a.due_day, "status": "CFV", "replace": a.replace or None,
            "reuseTenant": reuse, **({"billingYear": year_note} if year_note else {})}
    if a.dry_run:
        return dict(plan, dryRun=True)
    out = dict(plan, task=task["id"], mail=mail)
    if reuse:
        tenant_id = reuse
    else:
        tf = {TEN["name"]: name, TEN["status"]: "Active", TEN["payType"]: a.type, TEN["unit"]: [a.unit],
              TEN["email"]: email, TEN["dueDay"]: str(a.due_day), TEN["agreement"]: True}
        tenant_id = create(rc.T_TENANTS, tf)
        ledger({"kind": "tenant-created", "mail": mail, "tenantId": tenant_id, "task": task["id"]})
    out["tenantId"] = tenant_id
    yf = dict({TY_IN["customers"]: [tenant_id], TY_IN["unit"]: [a.unit], TY_IN["start"]: ag["start"],
               TY_IN["frequency"]: "Monthly", TY_IN["rent"]: ag["rent"], TY_IN["dueDay"]: str(a.due_day),
               TY_IN["initialDue"]: due.isoformat(), TY_IN["nextDue"]: nxt.isoformat(), TY_IN["payStatus"]: "CFV",
               TY_IN["deposit"]: 0, TY_IN["agreementUrl"]: f"https://mail.google.com/mail/u/0/#all/{mail}",
               TY_IN["docLinks"]: f"AST signed {ag.get('signed')} (Adobe '{ag.get('subject')}'): £{ag['rent']:.2f} a month "
                                  f"from {start.strftime('%-d %B %Y')}. Onboarded by the Accounts Receivable agent from task {task['id']}."},
              **copy_unit_links(a.unit), **year)
    tenancy_id = create(rc.T_TENANCIES, yf)
    out["tenancy"] = tenancy_id
    back = load_tenancy(tenancy_id).get("fields") or {}
    if (back.get(TY_IN["start"]), float(back.get(TY_IN["rent"]) or 0), rc.sel(back.get(PAY_STATUS))) != (ag["start"], float(ag["rent"]), "CFV"):
        ledger(dict(out, kind="unlanded"))
        raise RuntimeError(f"the new tenancy {tenancy_id} does not read back as written: {back}")
    if a.replace:
        rc.api("PATCH", f"{rc.T_TENANCIES}/{a.replace}", {"fields": {TY_IN["unit"]: []}})
        old = load_tenancy(a.replace).get("fields") or {}
        for t in old.get(TY_IN["customers"]) or []:
            tt = _one(rc.T_TENANTS, t, [TEN["unit"]])
            if tt and a.unit in ((tt.get("fields") or {}).get(TEN["unit"]) or []):
                rc.api("PATCH", f"{rc.T_TENANTS}/{t}", {"fields": {TEN["unit"]: []}})
        comment_or_say(out, a.replace, f"{stamp()}: taken off unit {unit_name} and left live, unlinked, on the card Kevin "
                                       f"approved (task {task['id']}). {name}'s tenancy {tenancy_id} replaces it on the unit.")
    ledger(dict(out, kind="onboard"))
    comment_or_say(out, tenancy_id, f"{stamp()}: onboarded from the signed agreement ({ag.get('signed')}): £{ag['rent']:.2f} a "
                                    f"month from {start.strftime('%-d %b %Y')}, due on the {a.due_day}, starts as a cash flow "
                                    f"void. By the Accounts Receivable agent on the card Kevin approved, task {task['id']}. "
                                    f"Why: {a.why}")
    return out


def cmd_rent_change(a):
    rsc = _rsc()
    task = load_task(a.task)
    mail, ag = agreement_of(task)
    why = change_problem(task, a.tenancy, "Rent change", mail)
    if why:
        raise Refused(why)
    start = date.fromisoformat(ag["start"])
    old = load_tenancy(a.tenancy)
    f = old.get("fields") or {}
    today = rc.today_london()
    tys, people = read_records()
    # A re-run, or a rent change recorded another way since the task was raised, writes nothing twice.
    mine = set(f.get(TY_IN["customers"]) or [])
    for t in tys:
        g = t["fields"]
        if (t["id"] != a.tenancy and mine & set(g["tenants"]) and str(g.get("start") or "")[:10] == ag["start"]
                and abs(float(g.get("rent") or 0) - float(ag["rent"])) <= 0.01):
            left = "" if f.get(TY_IN["end"]) else f"; tenancy {a.tenancy} still has no end date, so end it on a card"
            raise Refused(f"tenancy {t['id']} already records this agreement (the same tenant, start and rent): nothing "
                          f"is created twice{left}")
    still_unrecorded(mail, ag, tys, people, today)
    if ended(old) or f.get(TY_IN["end"]):
        raise Refused(f"tenancy {a.tenancy} already has an end date; a rent change starts from a live tenancy")
    status = rc.sel(f.get(PAY_STATUS))
    if status not in STATUSES:
        raise Refused(f"tenancy {a.tenancy}'s Payment Status is '{status or 'blank'}', not one of {', '.join(STATUSES)}: "
                      "the new tenancy keeps the old one's, so this is Kevin's, on a card")
    old_start = rc.parse_day(f.get(TY_IN["start"]))
    if not old_start or start <= old_start:
        raise Refused(f"the agreement starts {start}, not after tenancy {a.tenancy} began ({old_start})")
    if abs(float(f.get(TY_IN["rent"]) or 0) - float(ag["rent"])) <= 0.01:
        raise Refused(f"tenancy {a.tenancy} already carries £{ag['rent']:.2f}: there is no rent change")
    names = [people.get(t, ("", ""))[0] for t in f.get(TY_IN["customers"]) or []]
    if not any(rsc.same_person(n, ag["name"]) for n in names):
        raise Refused(f"tenancy {a.tenancy}'s tenant ({', '.join(n for n in names if n) or 'none'}) is not {ag['name']}")
    units = f.get(UNIT_REF) or []
    units = units if isinstance(units, list) else [units]
    if not ag.get("house") or not any(rsc.same_house(ag["house"], u) for u in units):
        raise Refused(f"tenancy {a.tenancy} ({', '.join(str(u) for u in units) or 'no unit'}) is not at "
                      f"{ag.get('house') or 'the agreement house'}")
    try:
        due_day = int(rc.sel(f.get(TY_IN["dueDay"])))
    except ValueError:
        raise Refused(f"tenancy {a.tenancy} has no due day to carry over")
    due, nxt = next_due_from(start, due_day, today)
    year, year_note = billing_year(start)
    plan = {"from": a.tenancy, "start": ag["start"], "rent": ag["rent"], "status": status,
            "oldEnds": (start - timedelta(days=1)).isoformat(), **({"billingYear": year_note} if year_note else {})}
    if a.dry_run:
        return dict(plan, dryRun=True)
    keep = ("customers", "unit", "frequency", "dueDay", "deposit", "tenantsCopy") + UNIT_LINKS
    yf = {TY_IN[k]: f[TY_IN[k]] for k in keep if f.get(TY_IN[k]) not in (None, [], "")}
    for k in ("frequency", "dueDay"):
        if TY_IN[k] in yf:
            yf[TY_IN[k]] = rc.sel(yf[TY_IN[k]])
    yf.update({TY_IN["start"]: ag["start"], TY_IN["rent"]: ag["rent"], TY_IN["initialDue"]: due.isoformat(),
               TY_IN["nextDue"]: nxt.isoformat(), TY_IN["payStatus"]: status,
               TY_IN["agreementUrl"]: f"https://mail.google.com/mail/u/0/#all/{mail}",
               TY_IN["docLinks"]: f"New AST signed {ag.get('signed')}: £{ag['rent']:.2f} a month from {start.strftime('%-d %B %Y')}. "
                                  f"Replaces tenancy {a.tenancy}, ended the day before (rent change = new tenancy, Kevin 5 Oct 2026)."},
              **year)
    new_id = create(rc.T_TENANCIES, yf)
    out = dict(plan, tenancy=new_id, task=task["id"], mail=mail, movedPayments=[], movedTasks=[])
    back_new = load_tenancy(new_id).get("fields") or {}
    if (back_new.get(TY_IN["start"]), rc.sel(back_new.get(PAY_STATUS))) != (ag["start"], status):
        ledger(dict(out, kind="unlanded"))
        raise RuntimeError(f"the new tenancy {new_id} does not read back as written (start {back_new.get(TY_IN['start'])}, "
                           f"status {rc.sel(back_new.get(PAY_STATUS)) or 'blank'}); tenancy {a.tenancy} was NOT ended")
    # The old one ends the day before. If that fails the new tenancy stands and is never created again (a re-run
    # refuses): said loudly, with what is left to do.
    try:
        rc.api("PATCH", f"{rc.T_TENANCIES}/{a.tenancy}", {"fields": {TY_IN["end"]: plan["oldEnds"], PAY_STATUS: None}})
        back_old = load_tenancy(a.tenancy).get("fields") or {}
        if back_old.get(TY_IN["end"]) != plan["oldEnds"]:
            raise RuntimeError(f"it reads {back_old.get(TY_IN['end'])!r} after writing {plan['oldEnds']}")
    except Exception as e:                                   # noqa: BLE001 — said loudly, never retried here
        ledger(dict(out, kind="partial", problem=f"ending {a.tenancy} failed: {str(e)[:200]}"))
        raise RuntimeError(f"new tenancy {new_id} was created, but ending tenancy {a.tenancy} on {plan['oldEnds']} "
                           f"failed: {str(e)[:200]}. Nothing is created twice (a re-run refuses): end {a.tenancy} on "
                           f"{plan['oldEnds']} and move its payments and open tasks to {new_id}, on a card for Kevin")
    # The payments dated from the new start, and the open tasks, follow the tenancy (the 5 Oct 2026 recipe).
    try:
        for tx in rc.fetch_all(rc.T_TX, {"fields[]": [TX_TENANCY, TX_DATE],
                                         "filterByFormula": f"IS_AFTER({{**Date}}, '{(start - timedelta(days=1)).isoformat()}')"}):
            links = list((tx.get("fields") or {}).get(TX_TENANCY) or [])
            if a.tenancy in links:
                rc.api("PATCH", f"{rc.T_TX}/{tx['id']}", {"fields": {TX_TENANCY: [new_id if x == a.tenancy else x for x in links]}})
                out["movedPayments"].append(tx["id"])
        for t in rc.fetch_all(rc.T_TASKS, {"fields[]": [TK["tenancies"], TK["status"]],
                                           "filterByFormula": "AND({Status}!='Completed', {Status}!='Cancelled')"}):
            links = list((t.get("fields") or {}).get(TK["tenancies"]) or [])
            if a.tenancy in links:
                rc.api("PATCH", f"{rc.T_TASKS}/{t['id']}", {"fields": {TK["tenancies"]: [new_id if x == a.tenancy else x for x in links]}})
                out["movedTasks"].append(t["id"])
    except Exception as e:                                   # noqa: BLE001 — said loudly with what moved
        ledger(dict(out, kind="partial", problem=f"moving payments or tasks failed: {str(e)[:200]}"))
        raise RuntimeError(f"new tenancy {new_id} created and {a.tenancy} ended, but moving its payments and open tasks "
                           f"failed after {len(out['movedPayments'])} payment(s) and {len(out['movedTasks'])} task(s): "
                           f"{str(e)[:200]}")
    ledger(dict(out, kind="rent-change"))
    comment_or_say(out, a.tenancy, f"{stamp()}: ended {plan['oldEnds']}: the tenant signed a new agreement at £{ag['rent']:.2f} "
                                   f"from {start.strftime('%-d %b %Y')}; new tenancy {new_id}. Tenant and unit unchanged. "
                                   f"By the Accounts Receivable agent on the card Kevin approved, task {task['id']}.")
    comment_or_say(out, new_id, f"{stamp()}: created from the signed agreement ({ag.get('signed')}): £{ag['rent']:.2f} a month from "
                                f"{start.strftime('%-d %b %Y')}, Payment Status {status} as before. Replaces {a.tenancy}. Moved "
                                f"{len(out['movedPayments'])} payment(s) and {len(out['movedTasks'])} open task(s). Why: {a.why}")
    return out


# ─── move-out (finding 20261118-agent-dispatch-1345) ─────────────────
# Kevin approved a move-out on 18 Nov 2026 and there was no door: this file had no move-out command, the
# agent rules forbid ending a tenancy, voiding a unit or writing a tenant record by hand-rolled PATCH, and
# the Cash Flow Voids page's Moved out button only reaches a tenancy listed on that page. This is the door
# for every other tenancy. It runs the airtable-tenancy-ender skill's SIX-QUESTION SAFETY GATE in CODE, so
# it cannot be forgotten, and refuses with the question that failed.
UNIT_STATUS = "fldBvqysXBm9rIm0E"           # Rental Units: Unit Status (js/config.js F.unitStatus)
UNIT_TENANCIES = "fldxOnUDg49C2PNVW"        # Rental Units: Tenancies (F.unitTenancies)
UNIT_TENANCIES_COPY = "fldmpIYp1cN0eQgWt"   # Rental Units: Tenancies copy — the dead legacy link, read for Q3
UNIT_TENANTS_TEXT = "fldUs1pONuxxL6Mcm"     # Rental Units: Tenants Field — PLAIN TEXT, never evidence (Q4)
END_DATE = rc.TY["end"]
CUSTOMERS = rc.TY["tenants"]                # Tenancies: Customers (the link to Tenants)
TENANT_NAME, TENANT_STATUS, TENANT_UNIT = TEN["name"], TEN["status"], TEN["unit"]
FORMER = "Former"
VOID = "Void"
# Only an Occupied or blank unit is voided: Rent Ready and Not Ready already say nobody lives there
# (the Moved out button's rule, js/cfv.js moBuildPlan).
VOIDABLE_UNIT_STATUSES = ("", "Occupied")


def live_tenancy_ids_on(unit_row, tenancy_id):
    """Every tenancy id linked to this unit, other than the one being ended, from BOTH links. The ids only;
    whether each is live is read off the Tenancies table, never off the unit."""
    f = unit_row.get("fields") or {}
    ids = []
    for field in (UNIT_TENANCIES, UNIT_TENANCIES_COPY):
        for x in f.get(field) or []:
            if isinstance(x, str) and REC_RE.fullmatch(x) and x != tenancy_id and x not in ids:
                ids.append(x)
    return ids


def is_live(row, today):
    """A tenancy with no end date, or one still to come, is live (the skill's test, widened to a future end
    date: a let that ends next month is not a free room)."""
    end = rc.parse_day((row.get("fields") or {}).get(END_DATE))
    return end is None or end >= today


def tenancies_by_id(ids):
    """{id: row} for these tenancy ids, read through ONE paginated list on the Tenancies table (a GET by id
    would find a record of another table too). An id missing from the result is not in that table."""
    out = {}
    if not ids:
        return out
    formula = "OR(" + ",".join(f"RECORD_ID()='{i}'" for i in ids) + ")"
    for row in rc.fetch_all(rc.T_TENANCIES, {"filterByFormula": formula,
                                             "fields[]": [END_DATE, REF, CUSTOMERS]}):
        out[row["id"]] = row
    return out


def payments_after(tenancy_id, end):
    """The payments on THIS tenancy dated after the move-out date, read off each TRANSACTION's own Tenancy
    link (question 6: the tenancy record that displays a payment is not whose money it is)."""
    out = []
    for tx in rc.fetch_all(rc.T_TX, {"fields[]": [TX_TENANCY, TX_DATE],
                                     "filterByFormula": f"IS_AFTER({{**Date}}, '{end.isoformat()}')"}):
        if tenancy_id in ((tx.get("fields") or {}).get(TX_TENANCY) or []):
            out.append(tx["id"])
    return out


def move_outs_standing(tenancy_id, undone):
    """This door's move-outs of the tenancy that no later reinstatement undid, in order."""
    since = undone if undone else datetime.min.replace(tzinfo=timezone.utc)
    return [r for r in ledger_rows() if r.get("kind") == "move-out" and r.get("tenancy") == tenancy_id
            and (_ts(r.get("at")) or datetime.max.replace(tzinfo=timezone.utc)) > since]


def reinstate_started_at(tenancy_id):
    """When a reinstatement of this tenancy last STARTED (its ledger row), or None. A run that stopped part way has
    already put the unit back to Occupied, so the move-out is being undone from that moment (finding 1388 review)."""
    times = [_ts(r.get("at")) for r in ledger_rows() if r.get("kind") == "reinstate-start" and r.get("tenancy") == tenancy_id]
    if None in times:
        raise Refused(f"a reinstatement of tenancy {tenancy_id} has no readable start time, so what came last cannot be "
                      "told; nothing is written")
    return max(times, default=None)


def reinstated_at(tenancy_id, comments):
    """When the tenancy was last reinstated, or None. Its comment OR the ledger row says so: either can fail to be
    written, and one of them is enough."""
    times = [_ts(r.get("at")) for r in ledger_rows() if r.get("kind") == "reinstate" and r.get("tenancy") == tenancy_id]
    times += [_ts(c.get("createdTime")) for c in comments if REINSTATED_RE.match(str(c.get("text") or ""))]
    if None in times:
        raise Refused(f"a reinstatement of tenancy {tenancy_id} has no readable time, so what came last cannot be told; "
                      "nothing is written")
    return max(times, default=None)


def move_out_gate(tenancy, end, today):
    """The airtable-tenancy-ender skill's six questions, in code, before anything is written. Returns
    (what to write, what to say) or raises Refused naming the question that failed."""
    f = tenancy.get("fields") or {}
    tenancy_id = tenancy["id"]
    # Q5 first, for every record this touches: proved by a LIST on its own table (load_tenancy already did
    # this one), never a GET by id, which resolves across the whole base and returns 200 from a dead table.
    existing_end = rc.parse_day(f.get(END_DATE))
    if existing_end and existing_end != end:
        raise Refused(f"tenancy {tenancy_id} already ended on {existing_end}, not {end}: a second move-out date is "
                      "Kevin's, on a card")
    # Q1: WHOSE tenancy is it? The tenant comes from this tenancy's Customers LINK, never from a name match,
    # so two tenant records with one name cannot be confused. A linked tenant that does not read back from
    # the Tenants table is a doubt, not a skip: it fails toward marking the wrong person Former.
    tenant_ids = [t for t in (f.get(CUSTOMERS) or []) if isinstance(t, str) and REC_RE.fullmatch(t)]
    if not tenant_ids:
        raise Refused(f"question 1 (whose tenancy is it): tenancy {tenancy_id} links no tenant, so this door cannot "
                      "mark anyone Former; put the move-out on a card for Kevin")
    tenants = []
    for tid in tenant_ids:
        row = _one(rc.T_TENANTS, tid, [TENANT_NAME, TENANT_STATUS, TENANT_UNIT])
        if not row:
            raise Refused(f"question 1 (whose tenancy is it): tenant {tid} on tenancy {tenancy_id} is not in the "
                          "Tenants table (a list by RECORD_ID found nothing), so nothing is written")
        tenants.append(row)
    # Q2: does the tenancy actually link a rental unit? Never inferred from a document name, a tenancy
    # reference or the unit's Tenants Field.
    unit_ids = [u for u in (f.get(TY_IN["unit"]) or []) if isinstance(u, str) and REC_RE.fullmatch(u)]
    if not unit_ids:
        raise Refused(f"question 2 (is a rental unit linked): tenancy {tenancy_id} links no rental unit, so no unit "
                      "can be voided; the move-out is Kevin's, on a card")
    if len(unit_ids) > 1:
        raise Refused(f"question 2 (is a rental unit linked): tenancy {tenancy_id} links {len(unit_ids)} rental units "
                      f"({', '.join(unit_ids)}): which room is void is Kevin's, on a card")
    unit_id = unit_ids[0]
    unit = _one(T_UNITS, unit_id, [UNIT_NAME, UNIT_STATUS, UNIT_TENANCIES, UNIT_TENANCIES_COPY])
    if not unit:
        raise Refused(f"question 5 (is the record in the table you think): {unit_id} is not in the Rental Units table "
                      "(a list by RECORD_ID found nothing), so nothing is written")
    uf = unit.get("fields") or {}
    # Q4: the unit's Tenants Field is plain text, unmaintained, and was 17 months out of date on 18 Sep 2026.
    # It is never read: the fields[] above leaves it out, and this proves it did.
    if UNIT_TENANTS_TEXT in uf:
        raise Refused("question 4 (is the unit's Tenants Field being used as evidence): it was read, and it is plain "
                      "text that is not maintained; ownership lives in the link fields only")
    unit_name = " ".join(str(uf.get(UNIT_NAME) or "").split()) or unit_id
    unit_status = rc.sel(uf.get(UNIT_STATUS))
    # Q3: does that unit have another LIVE tenancy on it? BOTH links, and each candidate read off the
    # Tenancies table. An id on the unit that is not in that table is a doubt, never "gone".
    others = live_tenancy_ids_on(unit, tenancy_id)
    rows = tenancies_by_id(others)
    missing = [i for i in others if i not in rows]
    if missing:
        raise Refused(f"question 3 (another live tenancy on the unit): {unit_name} links tenancy "
                      f"{', '.join(missing)}, which is not in the Tenancies table, so whether the room is free "
                      "cannot be proved; nothing is written")
    live = [i for i in others if is_live(rows[i], today)]
    if live:
        shown = ", ".join(f"{i} ({(rows[i].get('fields') or {}).get(REF) or 'no reference'})" for i in live)
        raise Refused(f"question 3 (another live tenancy on the unit): {unit_name} still has live tenancy {shown} on "
                      "it, so it is NOT void; end that tenancy separately. Nothing is written")
    if unit_status not in VOIDABLE_UNIT_STATUSES:
        raise Refused(f"question 3 (another live tenancy on the unit): {unit_name} reads {unit_status!r}, not Occupied, "
                      "so this door does not change it; the move-out is Kevin's, on a card")
    # Q6: whose money is it? Read off each transaction's own Tenancy link. Said, never guessed from the
    # tenancy's rollups, and never a reason to keep the room let.
    after = payments_after(tenancy_id, end)
    plan = {"tenancy": tenancy_id, "end": end.isoformat(), "unit": unit_id, "unitName": unit_name,
            "unitStatus": unit_status or "blank",
            "tenants": [{"id": t["id"], "name": " ".join(str((t.get("fields") or {}).get(TENANT_NAME) or "").split()) or t["id"],
                         "status": rc.sel((t.get("fields") or {}).get(TENANT_STATUS)),
                         "unit": list((t.get("fields") or {}).get(TENANT_UNIT) or [])} for t in tenants],
            "gate": "the six questions in the airtable-tenancy-ender skill all pass"}
    if after:
        plan["paymentsAfterEnd"] = after
    return plan


def log_stop(row):
    """The ledger row for a run that stopped part way. What landed is said by the error either way, so a ledger that
    cannot be written must not take that error's place."""
    try:
        ledger(row)
    except OSError as e:
        print(f"WARN: the ledger row for this stop was not written ({e.__class__.__name__})", file=sys.stderr)


def _patch_and_read(table, rec_id, fields, want, what, done, out):
    """One write, read back from its own table before the next one runs. A read-back that disagrees stops the
    whole move-out and says exactly what landed and what did not."""
    try:
        rc.api("PATCH", f"{table}/{rec_id}", {"fields": fields})
        row = _one(table, rec_id, list(want))
        if not row:
            raise RuntimeError("the record did not read back")
    except Exception as e:                                   # noqa: BLE001 — said with what landed, never retried here
        log_stop(dict(out, kind="partial", done=done, stoppedAt=what, read=str(e)[:200]))
        raise RuntimeError(f"{what} did not land: {str(e)[:200]}. Landed before it: " + ("; ".join(done) if done else "nothing")
                           + f". NOT confirmed: {what}. Not done after it: see the declared order")
    got = {k: rc.sel((row.get("fields") or {}).get(k)) if not isinstance(v, list) else list((row.get("fields") or {}).get(k) or [])
           for k, v in want.items()}
    wanted = {k: (v if isinstance(v, list) else rc.sel(v)) for k, v in want.items()}
    if got != wanted:
        log_stop(dict(out, kind="partial", done=done, stoppedAt=what, read=got))
        raise RuntimeError(f"{what} did not land: it reads {got} after writing {wanted}. Landed before it: "
                           + ("; ".join(done) if done else "nothing")
                           + f". NOT confirmed: {what}. Not done after it: see the declared order")


def cmd_move_out(a):
    """End a tenancy Kevin approved as a move-out: the tenancy's End Date, its Payment Status cleared, the
    tenant Former and off the unit, the unit Void. In that order, each read back before the next."""
    end = rc.parse_day(a.end)
    if not end:
        raise Refused("--end is a date, YYYY-MM-DD")
    today = rc.today_london()
    if end > today:
        raise Refused(f"--end {end} is in the future: a move-out is recorded once it has happened")
    tenancy = load_tenancy(a.tenancy)
    start = rc.parse_day((tenancy.get("fields") or {}).get(TY_IN["start"]))
    if start and end < start:
        raise Refused(f"--end {end} is before tenancy {a.tenancy} began ({start})")
    # Kevin's approval OF THIS MOVE-OUT, on the card he approved as-is: the line names this tenancy and this
    # date, so a card approved for something else can never move a tenant out.
    tenancy, task = gate(a.tenancy, a.task, ("Move-out", end.isoformat()))
    # A reinstatement that finished OR only started undoes the move-out before it: the old approval never re-voids.
    undone = max([t for t in (reinstated_at(a.tenancy, rc.read_comments(a.tenancy)), reinstate_started_at(a.tenancy)) if t],
                 default=None)
    approved_at = _ts((task.get("fields") or {}).get(APPROVED_AT))
    if undone and (not approved_at or approved_at <= undone):
        # The approval of the move-out that was undone still stands on its card: it must never carry it out again.
        raise Refused(f"Kevin approved task {a.task} before tenancy {a.tenancy} was reinstated, so it is not an approval of "
                      "a move-out since: put the move-out on a fresh card")
    done_before = move_outs_standing(a.tenancy, undone)
    if done_before:
        raise Refused(f"tenancy {a.tenancy} was moved out already on {done_before[-1].get('end')} "
                      f"(task {done_before[-1].get('task')}): nothing is written twice")
    plan = move_out_gate(tenancy, end, today)
    if a.dry_run:
        return dict(plan, task=task["id"], dryRun=True)
    out = dict(plan, task=task["id"], written=[], unchanged=[])
    done = out["written"]

    def step(what, table, rec_id, fields, want, already):
        if already:
            out["unchanged"].append(what)
            return
        _patch_and_read(table, rec_id, fields, want, what, done, out)
        done.append(what)

    f = tenancy.get("fields") or {}
    # THE DECLARED ORDER. The tenancy first, so a stop part way leaves a tenancy that has ended rather than a
    # void room with a live tenancy on it.
    step(f"tenancy {a.tenancy} End Date {end}", rc.T_TENANCIES, a.tenancy, {END_DATE: end.isoformat()},
         {END_DATE: end.isoformat()}, rc.parse_day(f.get(END_DATE)) == end)
    step(f"tenancy {a.tenancy} Payment Status cleared", rc.T_TENANCIES, a.tenancy, {PAY_STATUS: None},
         {PAY_STATUS: ""}, not rc.sel(f.get(PAY_STATUS)))
    for t in plan["tenants"]:
        fields, want = {}, {}
        if t["status"] != FORMER:
            fields[TENANT_STATUS] = FORMER
            want[TENANT_STATUS] = FORMER
        if plan["unit"] in t["unit"]:
            fields[TENANT_UNIT] = [u for u in t["unit"] if u != plan["unit"]]
            want[TENANT_UNIT] = fields[TENANT_UNIT]
        step(f"tenant {t['id']} ({t['name']}) Former and off {plan['unitName']}", rc.T_TENANTS, t["id"],
             fields, want, not fields)
    step(f"unit {plan['unit']} ({plan['unitName']}) Void", T_UNITS, plan["unit"], {UNIT_STATUS: VOID},
         {UNIT_STATUS: VOID}, plan["unitStatus"] == VOID)
    ledger(dict(out, kind="move-out", why=a.evidence))
    text = (f"{stamp()}: moved out {end.strftime('%-d %b %Y')}. Tenancy ended and its payment status cleared "
            f"(was {rc.sel(f.get(PAY_STATUS)) or 'blank'}); "
            + "; ".join(f"{t['name']} marked Former and taken off {plan['unitName']}" for t in plan["tenants"])
            + f"; {plan['unitName']} set to Void. The six-question safety gate (airtable-tenancy-ender skill) "
              f"passed on every question. By the Accounts Receivable agent on the RECORD CHANGE line of the card "
              f"Kevin approved, task {task['id']} ({task_label(task)}). Evidence: {a.evidence}"
            + (f" Payments dated after the move-out: {', '.join(plan['paymentsAfterEnd'])} — check whether any is "
               "owed back." if plan.get("paymentsAfterEnd") else ""))
    comment_or_say(out, a.tenancy, text)
    return out

# ─── reinstate: the reverse of a move-out (finding 20261120-agent-dispatch-1388) ───
# In Nov 2026 a tenancy was ended as a move-out, Kevin ruled two days later that the tenant had not gone, and nothing
# could put it back: no command here, no undo on the Cash Flow Voids page, and the rules forbid a hand PATCH on a unit's
# Void state. The task sat on that wall for twelve days.
# Rental Units' `Tenancies copy` links to this table (read off the schema, 2 Dec 2026): "Tenancies (Accounts Statement)
# Legacy", dead (Kevin, 31 Oct 2026; airtable-tenancy-ender skill, "The button does this now").
T_TENANCIES_LEGACY = "tblCGmeUTyx1N7LNe"
LEGACY_START, LEGACY_END = "fldR2a1ih3MB9cuAc", "fldliClwlyIDdoraL"   # its Tenancy Start / End Date (schema, 2 Dec 2026)
START_DATE = rc.TY["start"]                 # Tenancies: Tenancy Start Date
UNIT_TENANTS = "fldQO09UAFRf07V7q"          # Rental Units: Tenants, the other side of the tenant's Current Unit
TENANT_TENANCIES = "fldWijr5nOIcKJMP4"      # Tenants: Tenancies (js/config.js F.tenantTenancies)
ACTIVE, OCCUPIED = "Active", "Occupied"
# Every field this door writes, by the name Kevin sees, read off the live schema on 2 Dec 2026 (meta/bases tables).
FIELD_NAMES = {END_DATE: "Tenancy End Date", PAY_STATUS: "Payment Status (Unified)",
               TENANT_STATUS: "Tenant Status", TENANT_UNIT: "Current Unit", UNIT_STATUS: "Unit Status"}
TABLE_NAMES = {rc.T_TENANCIES: "Tenancies", rc.T_TENANTS: "Tenants", T_UNITS: "Rental Units",
               rc.T_TX: "Transactions"}
# What the two move-out routes write on the tenancy (js/cfv.js moRun; cmd_move_out above). A browser writes "Sept".
_DAY = r"(\d{1,2} [A-Z][a-z]{2,8} \d{4})"
MOVE_OUT_PAGE_RE = re.compile(rf"^{_DAY}: moved out on {_DAY}, ended from the Cash Flow Voids page\.")
MOVE_OUT_DOOR_RE = re.compile(rf"^\d{{2}} [A-Z][a-z]{{2}} \d{{4}} \d{{2}}:\d{{2}}: moved out {_DAY}\. Tenancy ended and its payment "
                              r"status cleared \(was ([^)\n]*)\)")
REINSTATED_RE = re.compile(r"^\d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}: reinstated: the move-out of ")
PAGE_STATUS_RE = re.compile(r"^End date (\d{4}-\d{2}-\d{2}), payment status cleared \(was ([^)]*)\)\.$")
PAGE_TASK_RE = re.compile(r"^Task cancelled: .*\((rec[A-Za-z0-9]{14})\)\.$")


def _strict(table, params, what):
    """Every row of a paginated list on this table, or Refused. A reply with no `records` list is an error, never an
    empty table (CLAUDE.md "Airtable queries", finding 20261104-phase-2-1187): rc.fetch_all reads it as zero rows,
    and zero other tenancies on a unit is exactly the answer that would un-void a room someone lives in."""
    out, offset = [], None
    while True:
        p = dict(params or {}, returnFieldsByFieldId="true", pageSize=100)
        if p.get("fields[]") is None:
            p.pop("fields[]", None)
        if offset:
            p["offset"] = offset
        try:
            page = rc.api("GET", table, params=p)
        except (RuntimeError, OSError) as e:
            raise Refused(f"the read of {what} failed ({str(e)[:150]}), so nothing is written")
        except ValueError:                                   # a 200 whose body is not JSON (json.JSONDecodeError)
            raise Refused(f"the read of {what} came back as something that is not JSON, so nothing is written")
        if not isinstance(page, dict) or not isinstance(page.get("records"), list):
            raise Refused(f"the read of {what} came back with no records list, so it cannot be trusted; nothing is written")
        out += page["records"]
        offset = page.get("offset")
        if not offset:
            return out


def _strict_one(table, rec_id, fields, what):
    """The one record with this id, read through a list on ITS OWN table, or Refused (blank is a stop, never a skip)."""
    rows = [r for r in _strict(table, {"filterByFormula": f"RECORD_ID()='{rec_id}'", "fields[]": fields}, f"{what} {rec_id}")
            if isinstance(r, dict) and r.get("id") == rec_id]
    if len(rows) != 1:
        raise Refused(f"{what} {rec_id} is not in the {TABLE_NAMES.get(table, table)} table (a list by RECORD_ID found "
                      f"{len(rows)}), so nothing is written")
    return rows[0]


def _strict_ids(table, ids, fields, what):
    """{id: row} for these ids, one list on this table. An id missing from the answer is not in that table."""
    if not ids:
        return {}
    formula = "OR(" + ",".join(f"RECORD_ID()='{i}'" for i in ids) + ")"
    return {r["id"]: r for r in _strict(table, {"filterByFormula": formula, "fields[]": fields}, what)
            if isinstance(r, dict) and r.get("id") in ids}


def one_line(text):
    return " ".join(str(text or "").split())


def long_day(text):
    """'18 Nov 2026' (or '18 Sept 2026') as a date, or None."""
    parts = str(text or "").split()
    try:
        return datetime.strptime(f"{parts[0]} {parts[1][:3]} {parts[2]}", "%d %b %Y").date()
    except (IndexError, ValueError):
        return None


def long_text(d):
    return f"{d.day} {d:%b %Y}"


def last_move_out(tenancy_id, comments):
    """The newest move-out on record for this tenancy: {end, at, was, lines, row}. `lines` are the page's own lines, or
    `row` the ledger row of a move-out done here (its comment is prose; the row says what was written and to whom).
    Refuses when there is none, or when a reinstatement (its comment, or this door's ledger row) came after it."""
    moved = None
    undone = reinstated_at(tenancy_id, comments)
    for c in comments:
        text, at = str(c.get("text") or ""), _ts(c.get("createdTime"))
        page, door = MOVE_OUT_PAGE_RE.match(text), MOVE_OUT_DOOR_RE.match(text)
        if not (page or door):
            continue
        if at is None:
            raise Refused(f"a move-out comment on tenancy {tenancy_id} has no readable time, so which came last cannot "
                          "be told; nothing is written")
        if moved is None or at > moved["at"]:
            moved = {"at": at, "end": long_day(page.group(2) if page else door.group(1)), "row": None,
                     "lines": [one_line(ln) for ln in text.split("\n")] if page else [],
                     "was": door.group(2).strip() if door else ""}
            if page:
                said = [m for m in map(PAGE_STATUS_RE.match, moved["lines"]) if m]
                if len(said) == 1 and rc.parse_day(said[0].group(1)) == moved["end"]:
                    moved["was"] = said[0].group(2).strip()
    if not moved:
        raise Refused(f"tenancy {tenancy_id} has no move-out on record (no comment from the move-out door or the Cash Flow "
                      "Voids page's Moved out button): this door undoes a move-out, never a formal end. It is Kevin's, on "
                      "a card")
    if undone and undone > moved["at"]:
        raise Refused(f"the move-out of tenancy {tenancy_id} was undone already; nothing is undone twice")
    if not moved["lines"]:
        row = (move_outs_standing(tenancy_id, undone) or [None])[-1]
        if not row or rc.parse_day(row.get("end")) != moved["end"]:
            raise Refused(f"tenancy {tenancy_id} was moved out through this door, but the ledger has no row for it, so what "
                          "it changed cannot be read; this is Kevin's, on a card")
        moved["row"] = row
    return moved


def voided_by(moved, unit_id, unit_name):
    """True when the move-out on record set this unit to Void."""
    if moved["row"]:
        return any(str(w).startswith(f"unit {unit_id} (") for w in moved["row"].get("written") or [])
    return f"{unit_name}: {VOID}." in moved["lines"]


def tenant_undo(moved, tenant_id, name, unit_id):
    """(was marked Former, was taken off the unit) by the move-out on record, or None when it does not say."""
    if moved["row"]:
        was = next((t for t in moved["row"].get("tenants") or [] if t.get("id") == tenant_id), None)
        if not was:
            return None
        if not any(str(w).startswith(f"tenant {tenant_id} (") for w in moved["row"].get("written") or []):
            return False, False
        return was.get("status") != FORMER, unit_id in (was.get("unit") or [])
    # The page's own words for this tenant (js/cfv.js moRun), and one line of them only: two tenants of one name cannot be
    # told apart. "Former" there means the page marked them Former: it never lists a tenancy with a Former tenant on it.
    said = [ln[len(name) + 2:] for ln in moved["lines"] if ln.startswith(f"{name}: ")]
    return {f"{FORMER}, unlinked from the unit.": (True, True), f"{FORMER}.": (True, False),
            "no change needed.": (False, False)}.get(said[0] if len(said) == 1 else "")


def other_tenancies(ids, what, today, since):
    """Refuses when any of these tenancy ids is live, started after the move-out (`since`, its end date: the room was
    re-let in the gap, even if that let has ended), or cannot be placed. `what` names where they were found. An id
    proved to be a row of the dead legacy table is not a live tenancy, but one that started after the move-out still
    refuses; an id in neither table is a doubt."""
    rows = _strict_ids(rc.T_TENANCIES, ids, [END_DATE, REF, START_DATE], f"the tenancies linked to {what}")
    rest = [i for i in ids if i not in rows]
    old = _strict_ids(T_TENANCIES_LEGACY, rest, [LEGACY_START, LEGACY_END], f"the legacy tenancies linked to {what}")
    unknown = [i for i in rest if i not in old]
    if unknown:
        raise Refused(f"{what} links tenancy {', '.join(unknown)}, which is not in the Tenancies table or the legacy one, "
                      "so whether it is live cannot be proved; nothing is written")
    live = [i for i in ids if i in rows and is_live(rows[i], today)]
    if live:
        shown = ", ".join(f"{i} ({(rows[i].get('fields') or {}).get(REF) or 'no reference'})" for i in live)
        raise Refused(f"{what} has another live tenancy, {shown}: two live tenancies would clash, so this is Kevin's, on "
                      "a card. Nothing is written")
    later, doubt = [], []
    for i, row in list(rows.items()) + list(old.items()):
        g = row.get("fields") or {}
        legacy = i in old
        start = rc.parse_day(g.get(LEGACY_START if legacy else START_DATE))
        end = rc.parse_day(g.get(LEGACY_END if legacy else END_DATE))
        if start and start > since:
            later.append(i)
        elif not start and not legacy and (end is None or end >= since):
            doubt.append(i)
    if later:
        raise Refused(f"{what} has tenancy {', '.join(later)}, which started after the move-out on {since}: the room was "
                      "let again in the gap, so this is Kevin's, on a card. Nothing is written")
    if doubt:
        raise Refused(f"{what} has tenancy {', '.join(doubt)} with no start date that ran past the move-out on {since}, "
                      "so whether the room was let again cannot be proved; nothing is written")


def card_tenants(task, tenancy_id):
    """The tenant ids the card's Reinstate line for this tenancy names (", tenants <id> <id>"), or None when it has no
    such line. Two Reinstate lines for one tenancy that name different people refuse: which one he approved is unknown."""
    found = set()
    for m in CHANGE_RE.finditer(approved_original((task.get("fields") or {}).get(TK["agentOutput"]))):
        if m.group("tenancy") == tenancy_id and m.group("label") == "Reinstate":
            mm = re.search(r", tenants ((?:rec[A-Za-z0-9]{14})(?: rec[A-Za-z0-9]{14})*)$", m.group("value").strip())
            if mm:
                found.add(tuple(mm.group(1).split()))
    if len(found) > 1:
        raise Refused(f"task {task['id']} carries Reinstate lines for tenancy {tenancy_id} naming different tenants, so "
                      "which people Kevin approved cannot be told: put it on a fresh card")
    return list(found.pop()) if found else None


def rent_chase_next(tenancy_id, since):
    """One plain sentence on what the daily rent check will raise for this tenancy once it reads live again. READ ONLY:
    one strict list of the RENT LATE tasks whose Notes carry this tenancy's RENT CHECK KEY. A cancelled task's key still
    counts as raised (scripts/rent-check.py read_task_state reads every status), so the chase can resume part way."""
    formula = (f"AND(LEFT({{Task Name}}, {len(rc.TASK_PREFIX)})='{rc.TASK_PREFIX}', "
               f"FIND('{rc.KEY_MARK}{tenancy_id}:', {{Notes}}))")
    rows = _strict(rc.T_TASKS, {"filterByFormula": formula, "fields[]": [TK["name"], TK["status"], TK["notes"]]},
                   "the rent-late tasks for this tenancy")
    held = {}                                            # due date -> (stage, task id, status)
    key_re = re.compile(re.escape(rc.KEY_MARK + tenancy_id + ":") + r"(\d{4}-\d{2}-\d{2}):(\d)\s*$")
    for r in rows:
        f = r.get("fields") or {}
        for ln in str(f.get(TK["notes"]) or "").splitlines():
            m = key_re.match(ln.strip())
            due = rc.parse_day(m.group(1)) if m else None
            if due and due >= since:
                n = int(m.group(2))
                if n > held.get(due, (0,))[0]:
                    held[due] = (n, r.get("id"), rc.sel(f.get(TK["status"])) or "no status")
    if not held:
        return (f"No rent-late task holds a key for rent due on or after {since}: if that rent is still unpaid, the next "
                f"rent check raises the {rc.STAGES[1]} (stage 1).")
    due = max(held)
    n, task_id, status = held[due]
    if n >= max(rc.STAGES):
        return (f"If rent due {due} is still unpaid, the next rent check raises nothing more for it: task {task_id} "
                f"({status}) holds the {rc.STAGES[n]} (stage {n}), the last stage.")
    return (f"If rent due {due} is still unpaid, the next rent check raises the {rc.STAGES[n + 1]} (stage {n + 1}), "
            f"because task {task_id} ({status}) holds the {rc.STAGES[n]}.")


def reinstate_plan(tenancy, moved, today, named=None):
    """What to put back, or Refused naming what stops it. Reads only, and every read is strict. `named` is the tenant
    ids the card's Reinstate line names, or None."""
    f, tenancy_id = tenancy.get("fields") or {}, tenancy["id"]
    kevins = "this is Kevin's, on a card"
    end = rc.parse_day(f.get(END_DATE))
    if not end:
        raise Refused(f"tenancy {tenancy_id} has no end date, so it is not ended: there is nothing to reinstate")
    if end != moved["end"]:
        raise Refused(f"tenancy {tenancy_id} ends on {end}, but the move-out on record ended it on {moved['end']}: it was "
                      f"ended again some other way, so {kevins}")
    if moved["was"] not in STATUSES:
        raise Refused(f"the move-out on record does not say what the payment status was before it (it reads "
                      f"{moved['was'] or 'nothing'!r}, not one of {', '.join(STATUSES)}), so it cannot be put back; {kevins}")
    # A field may already read what it is being put back to ONLY when an earlier run of this door on this same move-out
    # started: otherwise somebody else has changed it, and their reason is not ours to write over.
    resuming = any(r.get("kind") == "reinstate-start" and r.get("tenancy") == tenancy_id
                   and (_ts(r.get("at")) or moved["at"]) > moved["at"] for r in ledger_rows())
    status = rc.sel(f.get(PAY_STATUS))
    if status and not (resuming and status == moved["was"]):
        raise Refused(f"tenancy {tenancy_id}'s Payment Status reads {status!r}: the move-out left it blank, so something "
                      f"else has written it since; {kevins}")
    unit_ids = [u for u in (f.get(TY_IN["unit"]) or []) if isinstance(u, str) and REC_RE.fullmatch(u)]
    if len(unit_ids) != 1:
        raise Refused(f"tenancy {tenancy_id} links {len(unit_ids)} rental units, not one: which room the tenant is in is "
                      "Kevin's, on a card")
    unit_id = unit_ids[0]
    unit = _strict_one(T_UNITS, unit_id, [UNIT_NAME, UNIT_STATUS, UNIT_TENANCIES, UNIT_TENANCIES_COPY, UNIT_TENANTS],
                       "rental unit")
    uf = unit.get("fields") or {}
    unit_name = one_line(uf.get(UNIT_NAME))
    if not unit_name:
        raise Refused(f"rental unit {unit_id} has no name, so the line Kevin approves cannot say which room it is")
    unit_status = rc.sel(uf.get(UNIT_STATUS))
    if not voided_by(moved, unit_id, unit_name):
        raise Refused(f"the move-out on record does not say it set {unit_name} to Void, so there is nothing of its own "
                      f"to undo there; {kevins}")
    if unit_status != VOID and not (resuming and unit_status == OCCUPIED):
        raise Refused(f"{unit_name} reads {unit_status or 'blank'!r}, not the Void the move-out left: someone has changed "
                      f"it since, so {kevins}")
    # BOTH of the unit's tenancy links (the airtable-tenancy-ender skill, question 3).
    other_tenancies(live_tenancy_ids_on(unit, tenancy_id), unit_name, today, end)
    tenant_ids = [t for t in (f.get(CUSTOMERS) or []) if isinstance(t, str) and REC_RE.fullmatch(t)]
    if not tenant_ids:
        raise Refused(f"tenancy {tenancy_id} links no tenant, so nobody can be put back on the unit")
    # Someone moving into the room may have no tenancy yet: the unit's own Tenants link says who is on it.
    for tid in uf.get(UNIT_TENANTS) or []:
        if tid in tenant_ids:
            continue
        row = _strict_one(rc.T_TENANTS, tid, [TENANT_NAME, TENANT_STATUS], "tenant on the unit")
        if rc.sel((row.get("fields") or {}).get(TENANT_STATUS)) != FORMER:
            raise Refused(f"another tenant ({tid}) is on {unit_name} and is not Former: the room has been given to "
                          f"someone else, so {kevins}. Nothing is written")
    changes = []
    if unit_status != OCCUPIED:
        changes.append({"table": "Rental Units", "record": unit_id, "field": FIELD_NAMES[UNIT_STATUS],
                        "from": unit_status, "to": OCCUPIED})
    # The page writes "Former, unlinked from the unit." for a joint tenant who was ALREADY Former and only lost the unit
    # (js/cfv.js moRun), so on a joint tenancy its wording cannot say who it marked Former. There, only the tenant ids
    # Kevin's card names are put back; the wording is never enough on its own (review of PR 1072).
    joint_page = not moved["row"] and len(tenant_ids) > 1
    if named is not None:
        stray = [t for t in named if t not in tenant_ids]
        if stray:
            raise Refused(f"the card names tenant {', '.join(stray)}, who is not on tenancy {tenancy_id}; {kevins}")
    tenants, left, names = [], [], []
    for tid in tenant_ids:
        row = _strict_one(rc.T_TENANTS, tid, [TENANT_NAME, TENANT_STATUS, TENANT_UNIT, TENANT_TENANCIES], "tenant")
        tf = row.get("fields") or {}
        name = one_line(tf.get(TENANT_NAME)) or tid
        if name in names:
            raise Refused(f"two tenants on tenancy {tenancy_id} are called {name}, so which of them the move-out changed "
                          f"cannot be told; {kevins}")
        names.append(name)
        undo = tenant_undo(moved, tid, name, unit_id)
        if undo is None:
            raise Refused(f"the move-out on record does not say it marked {name} Former, so what to put back for them "
                          f"cannot be told; {kevins}")
        former, off = undo
        if joint_page and named is not None and tid not in named:
            left.append(name)                                # not on Kevin's card: never inferred from the wording
            continue
        if not former and not off:
            if named is not None and tid in named:
                raise Refused(f"the card names tenant {tid} ({name}), but the move-out on record did not change them, so "
                              f"there is nothing of its own to put back; {kevins}")
            left.append(name)                                # the move-out did not touch them: neither does this
            continue
        now, current = rc.sel(tf.get(TENANT_STATUS)), list(tf.get(TENANT_UNIT) or [])
        if now != FORMER and not (resuming and now == ACTIVE):
            raise Refused(f"tenant {tid} ({name}) reads {now or 'blank'!r}, not the Former the move-out left; {kevins}")
        if current and not (resuming and current == [unit_id]):
            raise Refused(f"tenant {tid} ({name}) has a different current unit now ({', '.join(map(str, current))}) and the "
                          f"move-out left them on none, so putting them back would move them; {kevins}")
        other_tenancies([x for x in (tf.get(TENANT_TENANCIES) or []) if x != tenancy_id], f"tenant {tid} ({name})", today, end)
        fields = {}
        if former and now != ACTIVE:
            fields[TENANT_STATUS] = ACTIVE
            changes.append({"table": "Tenants", "record": tid, "field": FIELD_NAMES[TENANT_STATUS], "from": now,
                            "to": ACTIVE})
        if off and current != [unit_id]:
            fields[TENANT_UNIT] = [unit_id]
            changes.append({"table": "Tenants", "record": tid, "field": FIELD_NAMES[TENANT_UNIT], "from": current,
                            "to": [unit_id]})
        tenants.append({"id": tid, "name": name, "fields": fields,
                        "what": (f"{ACTIVE} and on {unit_name}" if former and off else ACTIVE if former else f"on {unit_name}")})
    if named is not None and sorted(named) != sorted(t["id"] for t in tenants):
        raise Refused(f"the card names tenants {' '.join(named)}, but this door would write "
                      f"{' '.join(t['id'] for t in tenants) or 'nobody'}: Kevin approves the people, so they must match; "
                      f"{kevins}")
    if not tenants:
        raise Refused(f"the move-out on record changed no tenant of tenancy {tenancy_id}, so nobody can be put back; {kevins}")
    if status != moved["was"]:
        changes.append({"table": "Tenancies", "record": tenancy_id, "field": FIELD_NAMES[PAY_STATUS],
                        "from": status, "to": moved["was"]})
    changes.append({"table": "Tenancies", "record": tenancy_id, "field": FIELD_NAMES[END_DATE],
                    "from": end.isoformat(), "to": ""})
    after = [tx["id"] for tx in _strict(rc.T_TX, {"fields[]": [TX_TENANCY, TX_DATE],
                                                  "filterByFormula": f"IS_AFTER({{**Date}}, '{end.isoformat()}')"},
                                        "the payments since the move-out")
             if tenancy_id in ((tx.get("fields") or {}).get(TX_TENANCY) or [])]
    return {"tenancy": tenancy_id, "moveOut": end.isoformat(), "unit": unit_id, "unitName": unit_name,
            "unitStatus": unit_status, "tenants": tenants, "tenantsLeftAlone": left, "status": moved["was"],
            "statusNow": status, "resuming": resuming, "changes": changes,
            "cancelledTasks": [m.group(1) for m in map(PAGE_TASK_RE.match, moved["lines"]) if m],
            "paymentsSince": after, "rentChaseNext": rent_chase_next(tenancy_id, end),
            **({"needsNames": (f"tenancy {tenancy_id} has {len(tenant_ids)} tenants and the move-out was recorded by the "
                               "Cash Flow Voids page, whose wording cannot say who it marked Former: the card must name "
                               "only the tenant ids who still live there")} if joint_page and named is None else {})}


def reinstate_value(plan):
    """The value of the Reinstate line, word for word: the unit with its own name, the status, the move-out undone, and
    every tenant id this door will write, so Kevin approves the people as well as the room."""
    return (f"unit {plan['unit']} ({plan['unitName']}), {plan['status']}, move-out {plan['moveOut']} undone, "
            f"tenants {' '.join(t['id'] for t in plan['tenants'])}")


def cmd_reinstate(a):
    """Undo a move-out that was wrong: the unit Occupied, the tenants Active and on it, the Payment Status back, the
    End Date removed. In that order, each read back before the next. A dry run unless --apply."""
    for what, rid in (("tenancy", a.tenancy), ("--task", a.task)):
        if not REC_RE.fullmatch(rid or ""):
            raise Refused(f"{what} {rid!r} is not a record id")
    today = rc.today_london()
    tenancy = _strict_one(rc.T_TENANCIES, a.tenancy, None, "tenancy")
    task = _strict_one(rc.T_TASKS, a.task, None, "task")
    try:
        comments = rc.read_comments(a.tenancy)
    except (RuntimeError, OSError) as e:
        raise Refused(f"the comments on tenancy {a.tenancy} could not be read ({str(e)[:150]}), so the move-out on record "
                      "cannot be found; nothing is written")
    moved = last_move_out(a.tenancy, comments)
    plan = reinstate_plan(tenancy, moved, today, card_tenants(task, a.tenancy))
    line = f"RECORD CHANGE: {a.tenancy} Reinstate = {reinstate_value(plan)}"
    why = change_problem(task, a.tenancy, "Reinstate", reinstate_value(plan))
    if not why:
        approved_at = _ts((task.get("fields") or {}).get(APPROVED_AT))
        if not approved_at or approved_at <= moved["at"]:
            why = (f"Kevin approved task {task['id']} before this move-out was recorded, so it was not an approval to "
                   "undo it: put the reinstatement on a fresh card")
    authority = f"the RECORD CHANGE line of the card Kevin approved, task {task['id']} ({task_label(task)})"
    if not a.apply:
        # The dry run answers every check and changes nothing. Without Kevin's approval it says what the card needs.
        return dict(plan, task=task["id"], dryRun=True, approved=not why, cardLine=line,
                    cardText=f"{line}\n{plan['rentChaseNext']}",
                    **({"approvalProblem": why} if why else {"authority": authority}))
    if why:
        raise Refused(f"{why}. The line, exactly: {line}")
    out = dict(plan, task=task["id"], authority=authority, written=[], unchanged=[])
    done = out["written"]
    try:
        ledger({"kind": "reinstate-start", "tenancy": a.tenancy, "moveOut": plan["moveOut"], "task": task["id"]})
    except OSError as e:
        raise RuntimeError(f"the ledger cannot be written ({e.__class__.__name__}), so nothing was changed")

    def step(what, table, rec_id, fields, already):
        if already:
            out["unchanged"].append(what)
            return
        _patch_and_read(table, rec_id, fields, {k: "" if v is None else v for k, v in fields.items()}, what, done, out)
        done.append(what)

    # THE DECLARED ORDER, the move-out's own in reverse. The End Date goes last: until it does, the tenancy still reads
    # ended, so a run that stopped part way is finished by running the same command again (`resuming` above).
    step(f"unit {plan['unit']} ({plan['unitName']}) {OCCUPIED}", T_UNITS, plan["unit"], {UNIT_STATUS: OCCUPIED},
         plan["unitStatus"] == OCCUPIED)
    for t in plan["tenants"]:
        step(f"tenant {t['id']} ({t['name']}) {t['what']}", rc.T_TENANTS, t["id"], t["fields"], not t["fields"])
    step(f"tenancy {a.tenancy} Payment Status {plan['status']}", rc.T_TENANCIES, a.tenancy, {PAY_STATUS: plan["status"]},
         plan["statusNow"] == plan["status"])
    step(f"tenancy {a.tenancy} End Date removed", rc.T_TENANCIES, a.tenancy, {END_DATE: None}, False)
    try:
        ledger(dict(out, kind="reinstate", why=a.evidence))
    except OSError as e:
        out["commentProblems"] = [f"the ledger row was not written ({e.__class__.__name__}); every change above landed"]
    comment_or_say(out, a.tenancy, (
        f"{stamp()}: reinstated: the move-out of {long_text(rc.parse_day(plan['moveOut']))} is undone, on {authority}. End date "
        f"removed (was {plan['moveOut']}); Payment Status back to {plan['status']}; "
        + "; ".join(f"{t['name']} {t['what']}" for t in plan["tenants"])
        + (f"; {', '.join(plan['tenantsLeftAlone'])} left alone (the move-out did not change them)"
           if plan["tenantsLeftAlone"] else "")
        + f"; {plan['unitName']} {OCCUPIED}. By the Accounts Receivable agent, task {task['id']}. Evidence: {a.evidence}"
        + (f" Tasks the move-out cancelled, left cancelled: {', '.join(plan['cancelledTasks'])}."
           if plan["cancelledTasks"] else "")
        + (f" Payments on this tenancy dated after the move-out: {', '.join(plan['paymentsSince'])}."
           if plan["paymentsSince"] else "")))
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("show")
    s.add_argument("tenancy")
    c = sub.add_parser("comment")
    c.add_argument("tenancy")
    c.add_argument("--task", required=True)
    c.add_argument("--text", required=True)
    c.add_argument("--dry-run", action="store_true")
    st = sub.add_parser("status")
    st.add_argument("tenancy")
    st.add_argument("value")
    st.add_argument("--task", required=True)
    st.add_argument("--why", required=True, help="Kevin's words, or the fact from the task, in one sentence")
    st.add_argument("--dry-run", action="store_true")
    dd = sub.add_parser("due-day")
    dd.add_argument("tenancy")
    dd.add_argument("day", type=int)
    dd.add_argument("--task", required=True)
    dd.add_argument("--why", required=True)
    dd.add_argument("--dry-run", action="store_true")
    so = sub.add_parser("set-off")
    so.add_argument("tenancy")
    so.add_argument("--from", dest="start", required=True)
    so.add_argument("--until", required=True)
    so.add_argument("--task", required=True)
    so.add_argument("--why", required=True)
    so.add_argument("--dry-run", action="store_true")
    mo = sub.add_parser("move-out")
    mo.add_argument("tenancy")
    mo.add_argument("--end", required=True, help="the move-out date, YYYY-MM-DD, as the approved card says")
    mo.add_argument("--task", required=True)
    mo.add_argument("--evidence", required=True, help="what proves the move-out, in a sentence")
    mo.add_argument("--dry-run", action="store_true")

    ri = sub.add_parser("reinstate")
    ri.add_argument("tenancy")
    ri.add_argument("--task", required=True)
    ri.add_argument("--evidence", required=True, help="what proves the tenant has not gone, in a sentence")
    ri.add_argument("--apply", action="store_true", help="write; without it this is a dry run")
    ns = sub.add_parser("nil-statement")
    ns.add_argument("tenancy")
    ns.add_argument("--due", required=True)
    ns.add_argument("--task", required=True)
    ns.add_argument("--evidence", required=True)
    ns.add_argument("--withdraw", action="store_true", help="take back a nil statement recorded in error")
    ns.add_argument("--dry-run", action="store_true")
    lp = sub.add_parser("link-payment")
    lp.add_argument("tenancy")
    lp.add_argument("--transaction", required=True, help="the bank line: a Transactions record id")
    lp.add_argument("--task", required=True)
    lp.add_argument("--why", required=True, help="what shows the payment is this tenancy's rent, in a sentence")
    lp.add_argument("--dry-run", action="store_true")
    ob = sub.add_parser("onboard")
    ob.add_argument("--task", required=True)
    ob.add_argument("--unit", required=True)
    ob.add_argument("--due-day", dest="due_day", type=int, required=True)
    ob.add_argument("--type", required=True)
    ob.add_argument("--email", required=True)
    ob.add_argument("--replace")
    ob.add_argument("--why", required=True)
    ob.add_argument("--dry-run", action="store_true")
    rcg = sub.add_parser("rent-change")
    rcg.add_argument("tenancy")
    rcg.add_argument("--task", required=True)
    rcg.add_argument("--why", required=True)
    rcg.add_argument("--dry-run", action="store_true")
    a = ap.parse_args(argv)

    def emit(obj, **kw):
        # A run against a local stub server says so in its JSON too (rent-check.py prints it on stderr): a stub's
        # success must never read as a real one.
        print(json.dumps(dict(obj, stubBase=True) if rc.STUB else obj, **kw))

    if getattr(a, "why", None) is not None and len(" ".join(a.why.split())) < 10:
        emit({"refused": "--why needs the reason in a sentence"})
        return 2
    if getattr(a, "evidence", None) is not None and len(" ".join(a.evidence.split())) < 15:
        emit({"refused": "--evidence needs what proves it, in a sentence"})
        return 2
    try:
        out = {"show": cmd_show, "comment": cmd_comment, "status": cmd_status, "due-day": cmd_due_day,
               "set-off": cmd_set_off, "move-out": cmd_move_out, "reinstate": cmd_reinstate, "nil-statement": cmd_nil_statement,
               "link-payment": cmd_link_payment, "onboard": cmd_onboard,
               "rent-change": cmd_rent_change}[a.cmd](a)
    except Refused as e:
        emit({"refused": str(e)})
        return 2
    except (RuntimeError, OSError) as e:                     # OSError: Airtable, or the ledger, could not be reached
        emit({"failed": str(e)[:1200]})
        return 1
    emit(out, indent=2)
    return 1 if out.get("commentProblem") or out.get("commentProblems") else 0

if __name__ == "__main__":
    sys.exit(main())
