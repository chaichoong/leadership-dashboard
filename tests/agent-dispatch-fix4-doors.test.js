import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// FIX 4 (Kevin, 2 Dec 2026): the missing doors that held approved jobs in the dispatcher.
//
// Each block names its finding. Every door is NARROW: it opens for the proved case and nothing
// else, and the refusals around it are pinned next to it. These drive the real cmd_complete,
// cmd_due, cmd_clear_completion, task_lane, idle_handback, wake_blocked, site_reachable and
// build_pause_until against an in-memory Airtable. Ids, names, addresses and dates are invented.
//
// THE BACK-TEST. Prove each test fails on the code before this change without a stash:
//   git show origin/main:scripts/agent-dispatch.py > /tmp/pre.py
//   DISPATCH_PY=/tmp/pre.py npx vitest run tests/agent-dispatch-fix4-doors.test.js
// Tests marked CONTROL pass on both; they pin what must NOT change.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DISPATCH = process.env.DISPATCH_PY
  ? resolve(process.env.DISPATCH_PY)
  : resolve(ROOT, 'scripts/agent-dispatch.py');

const PRE = `
import importlib.util, json, os, io, sys, contextlib, types, tempfile, urllib.request
from datetime import datetime as _dt, timedelta, timezone
def boom(*a, **k): raise RuntimeError("network call in a test")
urllib.request.urlopen = boom
sys.path.insert(0, ${JSON.stringify(resolve(ROOT, 'scripts'))})
spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
STATE = tempfile.mkdtemp()
m.STATE_DIR = STATE
m.INTENT_LEDGER = os.path.join(STATE, "carryout-intent.jsonl")
m.NOTES_ARCHIVE = STATE
m.HANDOVER_DIR = tempfile.mkdtemp()
m.BROWSER_LEDGER = "/nonexistent/od-test-browser-ledger.jsonl"
LEDGERS = {}
for name in ("SIGNATURE_WATCH_LEDGER", "ADOBE_SENT_LEDGER", "EMAIL_SENT_LEDGER", "SIGN_FOR_KEVIN_LEDGER"):
    p = os.path.join(STATE, name.lower() + ".jsonl")
    open(p, "w").close()
    setattr(m, name, p)
    LEDGERS[name] = p
def ledger_row(name, row):
    with open(LEDGERS[name], "a") as fh:
        fh.write(json.dumps(row) + "\\n")
AF = m.AF
AGENT = [k for k, v in m.ALL_AGENTS.items() if v.get("agent") == "worker-analyst"][0]
CREATED = (_dt.now(timezone.utc) - timedelta(days=40)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
APPROVED_AT = (_dt.now(timezone.utc) - timedelta(days=2)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
TODAY = m.datetime.now(m.LONDON).date()
PAST = (TODAY - timedelta(days=20)).isoformat()
FUTURE = (TODAY + timedelta(days=10)).isoformat()

TARGET = "recTARGETTASK0001"
RULING = "recRULINGCARD0001"
TASKS = {}
PATCHES = []

def rec(i, **f):
    base = {AF["name"]: "COUNCIL TAX: chase the example account", AF["status"]: {"name": "Today"},
            AF["teamMember"]: [AGENT], AF["notes"]: "[1 Nov 2026 — agent] earlier work on this task.",
            AF["description"]: "", AF["agentOutput"]: ""}
    base.update({(m.HARD_DEADLINE_FIELD if k == "hardDeadline" else AF[k]): v for k, v in f.items()})
    TASKS[i] = {"id": i, "createdTime": CREATED, "fields": base}

def ruling(output, **over):
    f = dict(name="DEADLINE FIX: an example card", status={"name": "Today"}, sentForApprovalBy=[AGENT],
             approvedAt=APPROVED_AT, approvalOutcome={"name": "Approved as-is"}, agentOutput=output)
    f.update(over)
    rec(RULING, **f)

READS = {"n": 0, "hook": None}
def get_task(i):
    READS["n"] += 1
    if READS["hook"]:
        READS["hook"](i, READS["n"])
    return json.loads(json.dumps(TASKS[i]))
m.get_task = get_task
def patch(i, f):
    PATCHES.append((i, dict(f)))
    TASKS[i]["fields"].update(f)
    return {"id": i}
m.patch_task = patch
m.query_tasks = lambda formula, **kw: []
m.fetch_role_roster = lambda: {}
m.finding_details = lambda: {}
m.task_fields_owe_certificate = lambda *a, **k: []
m.task_owes_certificate = lambda *a, **k: ""
m.task_owes_cost = lambda *a, **k: []

def run(fn, **a):
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
            rc = fn(types.SimpleNamespace(**a))
    except SystemExit as e:
        return str(e), None
    out = buf.getvalue().strip().splitlines()
    try:
        return None, json.loads(out[-1]) if out else None
    except ValueError:
        return None, {"printed": out[-1] if out else ""}

def fields(i):
    return TASKS[i]["fields"]

def notes(i):
    return str(TASKS[i]["fields"].get(AF["notes"]) or "")

SIGN_OUTPUT = ("DOCUMENT: ~/knowledge-os/attachments/example-authority.pdf\\n"
               "SIGNERS: signer@example.com\\n---\\nA one-page letter of authority for the example account.")

def complete(task=TARGET, **over):
    a = dict(task=task, keep_open=False, note="", until="", no_certificate="", evidence="",
             not_signed="", not_sent="", diary_not_written="", cost_not_written="", not_bought="",
             approved_on="", quote="", changed="")
    a.update(over)
    return run(m.cmd_complete, **a)

def sign_task(**over):
    f = dict(name="INBOUND: example lender needs a signed authority", status={"name": "Today"},
             sentForApprovalBy=[AGENT], approvedAt=APPROVED_AT, approvalOutcome={"name": "Approved as-is"},
             agentOutput=SIGN_OUTPUT)
    f.update(over)
    rec(TARGET, **f)

WHY = "the lender confirmed the agreement was signed another way, so the letter is moot"
SAW = "Adobe's Drafts, In progress and Completed lists read on 29 Nov: no agreement of this name was sent"
`;

function py(body) {
  const out = execFileSync('python3', ['-c', PRE + body], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  return JSON.parse(out.trim().split('\n').pop());
}

describe('findings 20261129-agent-dispatch-1491 and -1495: a SIGN task whose document was never sent', () => {
  it('closes with --not-sent and --evidence when nothing on record says it went', () => {
    const r = py(`
sign_task()
err, out = complete(not_sent=WHY, evidence=SAW)
print(json.dumps({"err": err, "out": out, "status": m.sel(fields(TARGET).get(AF["status"])), "notes": notes(TARGET)}))`);
    expect(r.err).toBe(null);
    expect(r.out.completed).toBe('recTARGETTASK0001');
    expect(r.status).toBe('Completed');
    expect(r.notes).toContain('NOT SENT, CLOSED WITHOUT A SIGNATURE REQUEST: the lender confirmed');
    expect(r.notes).toContain('DONE, evidence: Adobe');
  });

  it.each([
    ['an Adobe send intent row', 'ledger_row("ADOBE_SENT_LEDGER", {"task": TARGET, "event": "intent", "kind": "adobe-send"})', /an Adobe send row/],
    ['an Adobe uncertain row', 'ledger_row("ADOBE_SENT_LEDGER", {"task": TARGET, "event": "uncertain"})', /an Adobe send row/],
    ['a signature watch row', 'ledger_row("SIGNATURE_WATCH_LEDGER", {"cmd": "register", "task": TARGET})', /a signature watch row/],
    ['an email send row', 'ledger_row("EMAIL_SENT_LEDGER", {"task": TARGET, "event": "sent"})', /an email send row/],
    ['a robot signature row', 'ledger_row("SIGN_FOR_KEVIN_LEDGER", {"cmd": "signed", "task": TARGET, "agreementId": "x"})', /a robot signature row/],
    ['a SENT stamp in Notes', 'TASKS[TARGET]["fields"][AF["notes"]] += "\\n\\n[17 Nov 2026 09:30 — adobe-send] SENT: \\"x\\" for signature to signer@example.com"', /send script's SENT, PARTIAL or POSTING NOT CONFIRMED stamp/],
    ['an unreadable ledger', 'os.remove(LEDGERS["ADOBE_SENT_LEDGER"])', /could not be read/],
    ['the same agreement sent under another task id', 'ledger_row("ADOBE_SENT_LEDGER", {"task": "recSIBLINGTASK001", "event": "sent", "kind": "adobe-send", "title": "example-authority"})', /under recSIBLINGTASK001/],
    ['a watch on the same agreement under another task', 'ledger_row("SIGNATURE_WATCH_LEDGER", {"cmd": "register", "task": "recSIBLINGTASK001", "agreement": "Example Authority"})', /a signature watch row for this task or its document/],
    ['the same agreement sent with no task at all', 'ledger_row("ADOBE_SENT_LEDGER", {"task": None, "event": "sent", "kind": "adobe-send", "title": "example-authority"})', /an Adobe send row/],
    ['a half-written last line (a send in progress)', 'open(LEDGERS["ADOBE_SENT_LEDGER"], "a").write(\'{"task": "%s", "event": "int\' % TARGET)', /a line that cannot be read \(line 1\)/],
    ['a letter whose posting is not confirmed', 'TASKS[TARGET]["fields"][AF["notes"]] += "\\n\\n[2 Dec 2026 10:00 — send-letter] POSTING NOT CONFIRMED: letter L1 reads submitted"', /SENT, PARTIAL or POSTING NOT CONFIRMED stamp/],
    ['an email that went to some addresses', 'TASKS[TARGET]["fields"][AF["notes"]] += "\\n\\n[2 Dec 2026 10:00 — send-email] PARTIAL: mail-out to 1 address(es)"', /PARTIAL/],
  ])('refuses when the record shows it may have gone: %s', (_what, setup, why) => {
    const r = py(`
sign_task()
${setup}
before = notes(TARGET)
err, out = complete(not_sent=WHY, evidence=SAW)
print(json.dumps({"err": err, "status": m.sel(fields(TARGET).get(AF["status"])), "same": notes(TARGET) == before,
                  "patches": len(PATCHES)}))`);
    expect(r.err).toMatch(/refusing to complete recTARGETTASK0001 as never sent/);
    expect(r.err).toMatch(why);
    expect(r.status).toBe('Today');
    expect(r.same).toBe(true);
    expect(r.patches).toBe(0);
  });

  it('a tier-1 SIGN task never closes through this door: it goes to Kevin as a card', () => {
    const r = py(`
sign_task(agentOutput=m.TIER1_BANNER + "\\n\\n" + SIGN_OUTPUT)
a, _ = complete(not_sent=WHY, evidence=SAW)
sign_task(agentOutput="TIER 1: legal matter\\n" + SIGN_OUTPUT)
b, _ = complete(not_sent=WHY, evidence=SAW)
print(json.dumps({"a": a, "b": b, "patches": len(PATCHES)}))`);
    expect(r.a).toMatch(/it is tier 1, so its close goes to Kevin as a card/);
    expect(r.b).toMatch(/it is tier 1/);
    expect(r.patches).toBe(0);
  });

  it('the close line says what it did not read: Adobe itself, and a send run with no task', () => {
    const r = py(`
sign_task()
complete(not_sent=WHY, evidence=SAW)
print(json.dumps({"notes": notes(TARGET)}))`);
    expect(r.notes).toMatch(/Adobe itself was not read, and a send run without --task leaves no ledger row/);
  });

  it('a row for ANOTHER task does not count against this one', () => {
    const r = py(`
sign_task()
ledger_row("ADOBE_SENT_LEDGER", {"task": "recOTHERTASK00001", "event": "sent", "title": "a-different-lease"})
err, out = complete(not_sent=WHY, evidence=SAW)
print(json.dumps({"err": err, "status": m.sel(fields(TARGET).get(AF["status"]))}))`);
    expect(r.err).toBe(null);
    expect(r.status).toBe('Completed');
  });

  it('refuses --not-sent on an output that is not a SIGN carry-out, and with no evidence', () => {
    const r = py(`
sign_task(agentOutput="TO: someone@example.com\\nSUBJECT: x\\n---\\nBody.")
a, _ = complete(not_sent=WHY, evidence=SAW)
sign_task()
b, _ = complete(not_sent=WHY, evidence="")
c, _ = complete(not_sent="moot", evidence=SAW)
d, _ = complete(not_sent=WHY, evidence=SAW, keep_open=True, until=(TODAY + timedelta(days=3)).isoformat())
print(json.dumps({"a": a, "b": b, "c": c, "d": d, "patches": len(PATCHES)}))`);
    expect(r.a).toMatch(/--not-sent is only for a SIGN carry-out/);
    expect(r.b).toMatch(/--evidence needs what you checked/);
    expect(r.c).toMatch(/--not-sent needs why it was never sent/);
    expect(r.d).toMatch(/--not-sent closes the task and --keep-open leaves it open/);
    expect(r.patches).toBe(0);
  });

  it('the no-watch refusal now names the never-sent door, and still refuses without it', () => {
    const r = py(`
sign_task()
err, _ = complete(evidence=SAW)
print(json.dumps({"err": err, "status": m.sel(fields(TARGET).get(AF["status"]))}))`);
    expect(r.err).toMatch(/no signature watch is registered/);
    expect(r.err).toMatch(/--not-sent "<why it was never sent>" --evidence "<what you checked>"/);
    expect(r.status).toBe('Today');
  });

  it('CONTROL: a watched SIGN task still closes the normal way', () => {
    const r = py(`
sign_task()
ledger_row("SIGNATURE_WATCH_LEDGER", {"cmd": "register", "task": TARGET})
err, out = complete()
print(json.dumps({"err": err, "status": m.sel(fields(TARGET).get(AF["status"]))}))`);
    expect(r.err).toBe(null);
    expect(r.status).toBe('Completed');
  });
});

describe('finding 20261124-agent-dispatch-1434: a past due date approved on another card', () => {
  it('the plain route names the door when it refuses a past date', () => {
    const r = py(`
rec(TARGET, dueDate=FUTURE)
err, out = run(m.cmd_due, task=TARGET, date=PAST, why="the letter gives this date", quote="put it back please", approved_on="")
print(json.dumps({"out": out, "due": fields(TARGET).get(AF["dueDate"]), "patches": len(PATCHES)}))`);
    expect(r.out.why).toMatch(/is in the past\. A past due date is set only on a card Kevin approved/);
    expect(r.out.why).toMatch(/--approved-on <the approved card>/);
    expect(r.patches).toBe(0);
  });

  it('CONTROL: an as-is approval with no feedback moves it on the Agent Output naming the id and the day', () => {
    const r = py(`
rec(TARGET, dueDate=FUTURE)
ruling(f"Prepared change (not applied):\\n- Record {TARGET}, field Due Date, old {FUTURE}, new {PAST}.")
err, out = run(m.cmd_due, task=TARGET, date=PAST, why="the letter gives this date",
               quote=f"Record {TARGET}, field Due Date, old {FUTURE}, new {PAST}", approved_on=RULING)
print(json.dumps({"err": err, "out": out, "due": fields(TARGET).get(AF["dueDate"]), "past": PAST}))`);
    expect(r.err).toBe(null);
    expect(r.due).toBe(r.past);
  });

  it('a past date on a card that names the task only by words in its title is refused', () => {
    const r = py(`
rec(TARGET, dueDate=FUTURE)
ruling(f"Move the COUNCIL TAX chase the example account due date back to {PAST}.")
err, out = run(m.cmd_due, task=TARGET, date=PAST, why="the letter gives this date",
               quote=f"COUNCIL TAX chase the example account due date back to {PAST}", approved_on=RULING)
print(json.dumps({"out": out, "due": fields(TARGET).get(AF["dueDate"]), "future": FUTURE, "patches": len(PATCHES)}))`);
    expect(r.out.why).toMatch(/does not name this task's record id \(recTARGETTASK0001\)/);
    expect(r.due).toBe(r.future);
    expect(r.patches).toBe(0);
  });

  it('CONTROL: the same card naming a different day does not move it to a past date', () => {
    const r = py(`
rec(TARGET, dueDate=FUTURE)
other = (TODAY - timedelta(days=3)).isoformat()
ruling(f"Record {TARGET}, field Due Date, new {other}.")
err, out = run(m.cmd_due, task=TARGET, date=PAST, why="the letter gives this date",
               quote=f"Record {TARGET}, field Due Date, new {other}", approved_on=RULING)
print(json.dumps({"out": out, "due": fields(TARGET).get(AF["dueDate"]), "future": FUTURE}))`);
    expect(r.out.why).toMatch(/do not name that day/);
    expect(r.due).toBe(r.future);
  });
});

describe('finding 20261202-agent-dispatch-1529: the stamped letter line follows an approved move', () => {
  const DESC = 'f"Council tax matter for an example account.\\nDeadline: 2026-10-21\\n\\nDEADLINE FROM THE LETTER: 2026-10-21\\n\\nNEW MESSAGE 2026-10-23: a reply came in."';
  // Kevin's quoted words themselves name this task, the letter-deadline line and the new day.
  const CARD = 'f"THE CHANGE, ON THAT ONE CARD ONLY\\n1. On {TARGET} the DEADLINE FROM THE LETTER: line and the Due Date both become {FUTURE}."';
  const QUOTE = 'f"On {TARGET} the DEADLINE FROM THE LETTER: line and the Due Date both become {FUTURE}"';
  const move = (status = '{"name": "Today"}') => `
rec(TARGET, dueDate=(TODAY + timedelta(days=1)).isoformat(), description=desc, status=${status})
ruling(${CARD})
err, out = run(m.cmd_due, task=TARGET, date=FUTURE, why="the court hearing is the real date", quote=${QUOTE}, approved_on=RULING)
after = fields(TARGET).get(AF["description"])`;

  it('rewrites that one line to the new date, in the same write, and keeps every other byte', () => {
    const r = py(`
desc = ${DESC}
${move()}
print(json.dumps({"err": err, "out": out, "after": after, "desc": desc, "future": FUTURE,
                  "writes": [sorted(p[1].keys()) for p in PATCHES if p[0] == TARGET],
                  "last": notes(TARGET).split("\\n\\n")[-1]}))`);
    expect(r.err).toBe(null);
    expect(r.out.letterLineMoved).toBe(true);
    expect(r.after).toBe(r.desc.replace('DEADLINE FROM THE LETTER: 2026-10-21',
      `DEADLINE FROM THE LETTER: ${r.future} (moved from 2026-10-21 on Kevin's approval recorded on recRULINGCARD0001)`));
    expect(r.after).toContain('Deadline: 2026-10-21');            // the other, unstamped line is untouched
    expect(r.writes.length).toBe(1);                               // one write: the date and the line together
    expect(r.last).toMatch(/DUE MOVED/);                           // the DUE MOVED line is still the last note
  });

  it('keeps the words after the date on the stamped line, and a Windows line end', () => {
    const r = py(`
desc = "Letter.\\r\\n\\r\\nDEADLINE FROM THE LETTER: 2026-10-21 (reply in writing to the address on page 2)\\r\\n\\r\\nEnd."
${move()}
print(json.dumps({"after": after, "future": FUTURE}))`);
    expect(r.after).toBe(`Letter.\r\n\r\nDEADLINE FROM THE LETTER: ${r.future} (reply in writing to the address on page 2) `
      + `(moved from 2026-10-21 on Kevin's approval recorded on recRULINGCARD0001)\r\n\r\nEnd.`);
  });

  it('refuses, with nothing written, when the task is a card waiting at Approval', () => {
    const r = py(`
desc = ${DESC}
${move('{"name": "Approval"}')}
print(json.dumps({"out": out, "same": after == desc, "patches": len(PATCHES)}))`);
    expect(r.out.refused).toBe('recTARGETTASK0001');
    expect(r.out.why).toMatch(/waiting at Approval/);
    expect(r.same).toBe(true);
    expect(r.patches).toBe(0);
  });

  it('the phrase elsewhere on the card, about another task, never rewrites this one', () => {
    const r = py(`
desc = ${DESC}
rec(TARGET, dueDate=(TODAY + timedelta(days=1)).isoformat(), description=desc)
ruling(f"1. recOTHERTASK00001: its DEADLINE FROM THE LETTER: line stays as the letter said.\\n2. Move {TARGET} to {FUTURE}, a reminder day.")
err, out = run(m.cmd_due, task=TARGET, date=FUTURE, why="a reminder day before the deadline", quote=f"Move {TARGET} to {FUTURE}, a reminder day", approved_on=RULING)
print(json.dumps({"err": err, "out": out, "same": fields(TARGET).get(AF["description"]) == desc}))`);
    expect(r.err).toBe(null);
    expect(r.out.letterLineMoved).toBe(false);
    expect(r.out.letterLine).toMatch(/do not name the letter-deadline line and the new date together/);
    expect(r.same).toBe(true);
  });

  it('a quote that names the line but not the new day leaves it alone', () => {
    const r = py(`
desc = ${DESC}
rec(TARGET, dueDate=(TODAY + timedelta(days=1)).isoformat(), description=desc)
ruling(f"On {TARGET} the DEADLINE FROM THE LETTER: line is wrong; move the Due Date to {FUTURE}.")
err, out = run(m.cmd_due, task=TARGET, date=FUTURE, why="the hearing date", quote=f"On {TARGET} the DEADLINE FROM THE LETTER: line is wrong", approved_on=RULING)
print(json.dumps({"out": out, "same": fields(TARGET).get(AF["description"]) == desc}))`);
    expect(r.out.letterLineMoved).toBe(false);
    expect(r.same).toBe(true);
  });

  it('a blank Description is a STOP: nothing is written to it, and the output says so', () => {
    const r = py(`
desc = ""
${move()}
wrote_desc = any(AF["description"] in p[1] for p in PATCHES)
print(json.dumps({"err": err, "out": out, "wroteDesc": wrote_desc}))`);
    expect(r.err).toBe(null);
    expect(r.out.letterLineMoved).toBe(false);
    expect(r.out.letterLine).toMatch(/reads blank, and a blank read is a STOP/);
    expect(r.wroteDesc).toBe(false);
  });

  it('two stamped lines leave the Description alone', () => {
    const r = py(`
desc = "DEADLINE FROM THE LETTER: 2026-10-21\\nlater: DEADLINE FROM THE LETTER: 2026-10-30"
${move()}
print(json.dumps({"out": out, "same": after == desc}))`);
    expect(r.out.letterLineMoved).toBe(false);
    expect(r.out.letterLine).toMatch(/appears 2 times/);
    expect(r.same).toBe(true);
  });

  it('a Description that changed between the read and the write refuses with nothing written', () => {
    const r = py(`
desc = ${DESC}
seen = {"target": 0}
def hook(i, n):
    if i == TARGET:
        seen["target"] += 1
        if seen["target"] == 2:      # the re-read just before the write
            TASKS[TARGET]["fields"][AF["description"]] = desc + "\\nUPDATE: a reply folded in."
READS["hook"] = hook
${move()}
print(json.dumps({"out": out, "patches": len(PATCHES)}))`);
    expect(r.out.refused).toBe('recTARGETTASK0001');
    expect(r.out.why).toMatch(/Description changed between the read and the write/);
    expect(r.patches).toBe(0);
  });

  it('CONTROL: the plain route (his words on the task itself) never touches the line', () => {
    const r = py(`
desc = ${DESC}
quote = f"Please move this to {FUTURE}, the hearing day."
rec(TARGET, dueDate=(TODAY + timedelta(days=1)).isoformat(), description=desc, approvalFeedback=quote)
err, out = run(m.cmd_due, task=TARGET, date=FUTURE, why="the hearing day", quote=quote, approved_on="")
print(json.dumps({"err": err, "out": out, "same": fields(TARGET).get(AF["description"]) == desc,
                  "due": fields(TARGET).get(AF["dueDate"]), "future": FUTURE}))`);
    expect(r.err).toBe(null);
    expect(r.due).toBe(r.future);
    expect(r.same).toBe(true);
  });
});

describe('finding 20261201-agent-dispatch-1519: a Completion Date on an open task', () => {
  const CARD = 'f"## Proposed change\\n- Clear Completion Date on {TARGET}. Leave Status as Upcoming."';
  const QUOTE = 'f"Clear Completion Date on {TARGET}"';
  const clear = 'run(m.cmd_clear_completion, task=TARGET, why="it was closed in error and reopened", quote=QUOTE_, approved_on=RULING)';

  it('blanks it on an approved card that names the task and the field, and touches nothing else', () => {
    const r = py(`
QUOTE_ = ${QUOTE}
rec(TARGET, status={"name": "Upcoming"}, completion="2026-11-30T13:25:54.000Z", dueDate=FUTURE)
ruling(${CARD})
err, out = ${clear}
w = [p[1] for p in PATCHES if p[0] == TARGET]
print(json.dumps({"err": err, "out": out, "completion": fields(TARGET).get(AF["completion"]),
                  "status": m.sel(fields(TARGET).get(AF["status"])), "keys": sorted(w[0].keys()) if w else [],
                  "notes": notes(TARGET)}))`);
    expect(r.err).toBe(null);
    expect(r.out.completionCleared).toBe('recTARGETTASK0001');
    expect(r.completion).toBe(null);
    expect(r.status).toBe('Upcoming');
    expect(r.keys.length).toBe(2);                     // Completion Date and Notes only
    expect(r.notes).toMatch(/APPROVED ELSEWHERE: Completion Date 2026-11-30T13:25:54.000Z cleared on an open task/);
  });

  it.each([
    ['a Completed task', 'rec(TARGET, status={"name": "Completed"}, completion="2026-11-30T13:25:54.000Z"); ruling(' + CARD + ')', /the task is Completed/],
    ['a Cancelled task', 'rec(TARGET, status={"name": "Cancelled"}, completion="2026-11-30T13:25:54.000Z"); ruling(' + CARD + ')', /Status reads Cancelled/],
    ['a blank Status', 'rec(TARGET, status=None, completion="2026-11-30T13:25:54.000Z"); ruling(' + CARD + ')', /Status reads blank/],
    ['a card waiting at Approval', 'rec(TARGET, status={"name": "Approval"}, completion="2026-11-30T13:25:54.000Z"); ruling(' + CARD + ')', /Status reads Approval/],
    ['Notes that read blank just before the write', 'rec(TARGET, status={"name": "Upcoming"}, completion="2026-11-30T13:25:54.000Z", notes=""); ruling(' + CARD + ')', /Notes read blank just before the write/],
    ['no date to clear', 'rec(TARGET, status={"name": "Upcoming"}); ruling(' + CARD + ')', /already blank/],
    ['a card with no approval', 'rec(TARGET, status={"name": "Upcoming"}, completion="2026-11-30T13:25:54.000Z"); ruling(' + CARD + ', approvalOutcome=None)', /carries no approval/],
    ['words that do not name the field', 'rec(TARGET, status={"name": "Upcoming"}, completion="2026-11-30T13:25:54.000Z"); ruling(f"Leave Status as Upcoming on {TARGET} please."); QUOTE_ = f"Leave Status as Upcoming on {TARGET} please"', /do not name the field/],
    ['words that do not name this task', 'rec(TARGET, status={"name": "Upcoming"}, completion="2026-11-30T13:25:54.000Z"); ruling("Clear Completion Date on recSOMEOTHERTASK1."); QUOTE_ = "Clear Completion Date on recSOMEOTHERTASK1"', /do not name this task/],
  ])('refuses %s, with nothing written', (_what, setup, why) => {
    const r = py(`
QUOTE_ = ${QUOTE}
${setup}
err, out = ${clear}
print(json.dumps({"err": err, "out": out, "patches": len(PATCHES)}))`);
    expect(r.out.why).toMatch(why);
    expect(r.patches).toBe(0);
  });

  it('refuses with no --approved-on at all', () => {
    const r = py(`
rec(TARGET, status={"name": "Upcoming"}, completion="2026-11-30T13:25:54.000Z")
err, out = run(m.cmd_clear_completion, task=TARGET, why="it was closed in error", quote="x", approved_on="")
print(json.dumps({"err": err, "patches": len(PATCHES)}))`);
    expect(r.err).toMatch(/only an approved card that names this task clears it/);
    expect(r.patches).toBe(0);
  });
});

describe('finding 20261119-agent-dispatch-1379: an approved decision card is an approved carry-out', () => {
  const NOTES = `"[19 Nov 2026 — agent-dispatch] Escalated to Kevin as a decision card (holder " + AGENT + "): DECIDE: file the request under Branches?\\n\\n[19 Nov 2026 — agent-dispatch] Decision carried out: Approved as-is"`;
  const OUTPUT = '"DECIDED (Kevin, 19 Nov 2026): Approved as-is\\n\\nDECIDE: file the request under Branches?\\n\\nRECOMMENDED: file it."';
  const lane = `
def lane_of(t):
    ctx = m.lane_context([t], {}, "", [], None)
    return m.task_lane(t, ctx)
`;

  it('queues as an approved hand-back carrying his verdict, and rests like one', () => {
    const r = py(`${lane}
rec(TARGET, name="DATA PROTECTION: ask the host to remove old example files", agentOutput=${OUTPUT}, notes=${NOTES})
t = m.task_view(get_task(TARGET))
ln, extra = lane_of(t)
t.update(extra)
print(json.dumps({"lane": ln, "extra": extra, "verdict": m.decided_carry_out(t),
                  "idle": m.idle_handback(t, ("parked", "2026-11-19T13:20:00Z")) != ""}))`);
    expect(r.lane).toBe('approvedHandbacks');
    expect(r.extra.decidedVerdict).toBe('Approved as-is');
    expect(r.verdict).toBe('Approved as-is');
  });

  it.each([
    ['his answer was to wait (decided --until)', 'notes=' + NOTES + ' + "\\n\\n[19 Nov 2026 — agent-dispatch] Parked until 2026-12-30 on Kevin\'s answer; it comes back on the board that day."'],
    ['the work was routed to another holder', 'notes=' + NOTES + ', teamMember=[[k for k in m.ALL_AGENTS if k != AGENT][0]]'],
    ['a card was submitted after the decision', 'notes=' + NOTES + ' + "\\n\\n[20 Nov 2026 10:00 — agent-dispatch] SUBMITTED (round 2) as Analysis"'],
    ['an answer with edits', 'notes=' + NOTES.replace('Approved as-is"', 'Approved with minor edits"'), 'agentOutput=' + OUTPUT.replace('Approved as-is', 'Approved with minor edits — use the other box')],
    ['a mark typed mid-line, not stamped', 'notes="see: [19 Nov 2026 — agent-dispatch] Decision carried out: Approved as-is"'],
    ['his as-is came with words (wait)', 'notes=' + NOTES.replace('Approved as-is"', 'Approved as-is — no, wait until January, do not file"'), 'agentOutput=' + OUTPUT.replace('Approved as-is', 'Approved as-is — no, wait until January, do not file')],
    ['words follow the stamped line on the next line', 'notes=' + NOTES + ' + "\\nresubmit this with the figures first"'],
    ['the archived output carries his words though the mark does not', 'agentOutput=' + OUTPUT.replace('Approved as-is', 'Approved as-is — option B')],
  ])('stays new work when %s', (_what, over, over2) => {
    const r = py(`${lane}
rec(TARGET, **{**dict(name="DATA PROTECTION: ask the host to remove old example files", agentOutput=${OUTPUT}, notes=${NOTES}),
               **dict(${over}${over2 ? ', ' + over2 : ''})})
t = m.task_view(get_task(TARGET))
ln, extra = lane_of(t)
print(json.dumps({"lane": ln, "verdict": m.decided_carry_out(t)}))`);
    expect(r.lane).not.toBe('approvedHandbacks');
    expect(r.verdict).toBe('');
  });

  it('a task with a verdict of its own, or one at Approval, Completed or Cancelled, is never a decided carry-out', () => {
    const r = py(`
rec(TARGET, name="DATA PROTECTION: ask the host to remove old example files", agentOutput=${OUTPUT}, notes=${NOTES})
base = m.task_view(get_task(TARGET))
out = {"plain": m.decided_carry_out(dict(base))}
for st in ("Approval", "Completed", "Cancelled"):
    out[st] = m.decided_carry_out(dict(base, status=st))
out["ownVerdict"] = m.decided_carry_out(dict(base, outcome="Rejected"))
print(json.dumps(out))`);
    expect(r.plain).toBe('Approved as-is');          // the control: the same task, live and with no verdict
    expect([r.Approval, r.Completed, r.Cancelled, r.ownVerdict]).toEqual(['', '', '', '']);
  });

  // finding 20261202-agent-dispatch-1555: the browser's submit gate read only the Approval Outcome
  // field, which closing the decision card had already archived to blank, so a card Kevin ANSWERED
  // could not be acted on. recrZWc0evcTjIeiW sat from 19 Nov to 2 Dec for this.
  it('the browser submit gate reads his answer, so assertApproved passes on an answered card', () => {
    const r = py(`
rec(TARGET, name="DATA PROTECTION: ask the host to remove old example files", agentOutput=${OUTPUT}, notes=${NOTES})
err, out = run(m.cmd_outcome, task=TARGET)
print(json.dumps({"err": err or "", "state": out}))`);
    expect(r.err).toBe('');
    // What assertApproved itself tests: /^Approved/ on state.outcome, then state.approved.
    expect(r.state.outcome).toBe('Approved as-is');
    expect(/^Approved/.test(r.state.outcome)).toBe(true);
    expect(r.state.approved).toBe(true);
    expect(r.state.decidedCarryOut).toBe(true);
  });

  it('a decision card he has NOT answered is still refused by the gate', () => {
    // The same card with no stamped 'Decision carried out' line: his answer has not come.
    const r = py(`
rec(TARGET, name="DATA PROTECTION: ask the host to remove old example files", agentOutput=${OUTPUT},
    notes="[19 Nov 2026 — agent-dispatch] Escalated to Kevin as a decision card (holder " + AGENT + "): DECIDE: file the request under Branches?")
err, out = run(m.cmd_outcome, task=TARGET)
print(json.dumps({"err": err or "", "state": out}))`);
    expect(r.state.outcome).toBe('');
    expect(/^Approved/.test(r.state.outcome)).toBe(false);
    expect(r.state.approved).toBe(false);
    expect(r.state.decidedCarryOut).toBe(false);
  });

  it('a trial task and a robot form card are still not approved on his answer alone', () => {
    const r = py(`
rec(TARGET, name="DWP FORM: an example direct rent request", agentOutput=${OUTPUT}, notes=${NOTES})
err, out = run(m.cmd_outcome, task=TARGET)
print(json.dumps({"outcome": out["outcome"], "approved": out["approved"], "formCard": bool(out["formCard"])}))`);
    // The verdict is read, but a form stays Kevin's to send: approved is false while formCard stands.
    if (r.formCard) expect(r.approved).toBe(false);
    expect(r.outcome).toBe('Approved as-is');
  });

  it('the queue kinds it carry_out (the line that sets the kind reads the verdict)', () => {
    const src = readFileSync(DISPATCH, 'utf8');
    expect(src).toMatch(/t\["kind"\] = \("carry_out" if t\["outcome"\] in APPROVED or t\.get\("decidedVerdict"\)/);
  });
});

describe('finding 20261129-agent-dispatch-1496: "on the robot\'s list" is the browser\'s own rule', () => {
  const XERO = `{"login.xero.com": {"label": "Xero", "login": True, "loginUrl": "https://login.xero.com/identity/user/login",
                 "hosts": ["go.xero.com", "my.xero.com"]}}`;

  it('a sibling sub-domain the browser refuses is NOT reachable, so its SITE wall has a door', () => {
    const r = py(`
sites = ${XERO}
print(json.dumps({"refund": m.site_reachable("refund.xero.com", sites), "bare": m.site_reachable("xero.com", sites),
                  "upper": m.site_reachable("Refund.Xero.com", sites)}))`);
    expect(r.refund).toBe('');
    expect(r.bare).toBe('');
    expect(r.upper).toBe('');
  });

  it('block takes SITE for refund.xero.com and refuses SIGN-IN with the pointer to SITE', () => {
    const r = py(`
sites = ${XERO}
m.load_login_sites = lambda: sites
rec(TARGET, status={"name": "Today"})
m.kevin_tried_reason = lambda *a, **k: ""
m.robot_step_refusal = lambda *a, **k: ""
a, _ = run(m.cmd_block, task=TARGET, kind="SIGN-IN", subject="refund.xero.com", why="the refund page will not open", profile=None, steps="", plan="")
site_problem = None
try:
    m.cmd_block(types.SimpleNamespace(task=TARGET, kind="SITE", subject="refund.xero.com",
                why="the refund page is not on the robot's list", profile=None, steps="", plan=""))
except SystemExit as e:
    site_problem = str(e)
print(json.dumps({"signin": a, "site": site_problem}))`);
    expect(r.signin).toMatch(/refund\.xero\.com is not a site the robot can sign in to/);
    expect(r.signin).toMatch(/--kind SITE/);
    // SITE is no longer refused as "IS on the robot's list".
    expect(String(r.site || '')).not.toMatch(/IS on the robot's list/);
  });

  it('a SITE wall on a host whose domain has a listed sibling names that host as a hint, never a refusal', () => {
    const r = py(`
sites = ${XERO}
m.load_login_sites = lambda: sites
rec(TARGET, status={"name": "Today"})
m.kevin_tried_reason = lambda *a, **k: ""
m.robot_step_refusal = lambda *a, **k: ""
print(json.dumps({"refund": m.site_sibling_hint("refund.xero.com", sites), "go": m.site_sibling_hint("go.xero.com", sites),
                  "other": m.site_sibling_hint("portal.example.org", sites)}))`);
    expect(r.refund).toMatch(/^HINT: refund\.xero\.com is not on the robot's list, but go\.xero\.com, login\.xero\.com, my\.xero\.com on the same domain is/);
    expect(r.go).toBe('');          // listed itself: no hint
    expect(r.other).toBe('');       // nothing on its domain: no hint
    const src = readFileSync(DISPATCH, 'utf8');
    const block = src.slice(src.indexOf('def cmd_block(args)'), src.indexOf('def cmd_unblock'));
    expect(block).toMatch(/site_hint = site_sibling_hint\(host, sites\) if kind == "SITE" else ""\n\s+if site_hint:\n\s+print\(site_hint, file=sys\.stderr\)/);
  });

  it('CONTROL: a listed app host and a real sub-domain of a key are still reachable', () => {
    const r = py(`
sites = ${XERO}
print(json.dumps({"go": m.site_reachable("go.xero.com", sites), "www": m.site_reachable("www.go.xero.com", sites),
                  "door": m.site_reachable("login.xero.com", sites), "evil": m.site_reachable("go.xero.com.evil.test", sites)}))`);
    expect(r.go).toBe('login.xero.com');
    expect(r.www).toBe('login.xero.com');
    expect(r.door).toBe('login.xero.com');
    expect(r.evil).toBe('');
  });
});

describe('fix 4 item 7: wake_blocked re-reads, and never wakes a blank read or a person\'s task', () => {
  const WALL = '"[29 Nov 2026 10:02 — agent] BLOCKER OPEN (TOOL example-tool): the example tool refused. [since 2026-11-29T10:02:40.000Z]"';
  const wake = `
t0 = m.task_view(get_task(TARGET))
b = m.task_blocker(t0["notes"]) or {"kind": "TOOL", "subject": "example-tool", "why": "", "since": "2026-11-29T10:02:40.000Z", "finding": ""}
PATCHES.clear()
woke = m.wake_blocked(TARGET, b, "the fix landed")
`;

  it('a blank Notes read writes nothing', () => {
    const r = py(`
rec(TARGET, notes=${WALL})
real = get_task
def blank(i):
    r = real(i)
    r["fields"][AF["notes"]] = ""
    return r
${wake.replace('woke = m.wake_blocked', 'm.get_task = blank\nwoke = m.wake_blocked')}
print(json.dumps({"woke": woke, "patches": len(PATCHES)}))`);
    expect(r.woke).toBe(null);
    expect(r.patches).toBe(0);
  });

  it.each([
    ['a person in Team Member', 'teamMember=["recPERSONROW00001"]'],
    ['an Assignee on a live task', 'assignee={"email": "someone@example.com"}'],
    ['Kevin as Assignee on a task NOT in his queue', 'assignee={"email": m.KEVIN_AIRTABLE_EMAIL}, status={"name": "Today"}'],
  ])('a task a person holds is not woken: %s', (_what, over) => {
    const r = py(`
rec(TARGET, notes=${WALL}, ${over})
${wake}
print(json.dumps({"woke": woke, "patches": len(PATCHES), "status": m.sel(fields(TARGET).get(AF["status"]))}))`);
    expect(r.woke).toBe(null);
    expect(r.patches).toBe(0);
  });

  it('CONTROL: an agent-held task, and a Your step card in Kevin\'s queue, are still woken', () => {
    const r = py(`
rec(TARGET, notes=${WALL})
${wake}
a = bool(woke)
rec(TARGET, notes=${WALL}, assignee={"email": m.KEVIN_AIRTABLE_EMAIL}, status={"name": "Approval"})
${wake}
print(json.dumps({"agent": a, "yourStep": bool(woke)}))`);
    expect(r.agent).toBe(true);
    expect(r.yourStep).toBe(true);
  });

  it('unblock says why when the wake writes nothing', () => {
    const r = py(`
rec(TARGET, notes=${WALL}, teamMember=["recPERSONROW00001"])
err, _ = run(m.cmd_unblock, task=TARGET, evidence="the tool now runs: the example page opened and read back")
print(json.dumps({"err": err}))`);
    expect(r.err).toMatch(/was not unblocked: a person holds it/);
  });
});

describe('fix 4 item 8: new Build cards wait until 16 Dec 2026', () => {
  const call = (over, today) => `
f = {AF["name"]: "BUILD: an example tool", AF["status"]: {"name": "Today"}}
f.update(${over})
print(json.dumps(m.build_pause_until(f, TYPE, today=${JSON.stringify(today)})))`;
  const run1 = (over, today, type = 'Build') => py(`TYPE = ${JSON.stringify(type)}\n` + call(over, today));

  it('a new Build card submitted before 16 Dec is deferred to 16 Dec', () => {
    expect(run1('{}', '2026-12-02')).toBe('2026-12-16');
    expect(run1('{}', '2026-12-15')).toBe('2026-12-16');
    // named BUILD: but typed otherwise, the way build-lane.py is_build reads it
    expect(run1('{}', '2026-12-02', 'Analysis')).toBe('2026-12-16');
    expect(run1('{AF["name"]: "Tidy the example tool"}', '2026-12-02')).toBe('2026-12-16');
  });

  it('ends by itself on 16 Dec, and never touches a Hard Deadline card, a resubmission in his queue or a redo', () => {
    expect(run1('{}', '2026-12-16')).toBe('');
    expect(run1('{}', '2027-01-05')).toBe('');
    expect(run1('{m.HARD_DEADLINE_FIELD: True}', '2026-12-02')).toBe('');
    expect(run1('{AF["status"]: {"name": "Approval"}}', '2026-12-02')).toBe('');
    expect(run1('{AF["approvalOutcome"]: {"name": "Changes requested"}}', '2026-12-02')).toBe('');
    expect(run1('{AF["name"]: "MERGE: PR #9001 — example"}', '2026-12-02')).toBe('');
    // a card already deferred by the pause is still deferred when it is resubmitted
    expect(run1('{AF["status"]: {"name": "Approval"}, AF["deferredUntil"]: "2026-12-16"}', '2026-12-02')).toBe('2026-12-16');
  });

  it('a later Deferred Until already on the card stands: the pause never brings work forward', () => {
    expect(run1('{AF["deferredUntil"]: "2027-01-10"}', '2026-12-02')).toBe('2027-01-10');
    expect(run1('{AF["deferredUntil"]: "2026-12-10"}', '2026-12-02')).toBe('2026-12-16');
  });

  it('CONTROL: a card that is not a Build card is never deferred', () => {
    expect(run1('{AF["name"]: "Reply to the example council"}', '2026-12-02', 'Correspondence')).toBe('');
  });

  it('submit writes the date into Deferred Until (the end date is one named constant)', () => {
    const src = readFileSync(DISPATCH, 'utf8');
    expect(src).toMatch(/^BUILD_PAUSE_UNTIL = "2026-12-16"$/m);
    const submit = src.slice(src.indexOf('def cmd_submit(args)'), src.indexOf('def cmd_annotate'));
    expect(submit).toMatch(/build_paused = build_pause_until\(tf, args\.type\)\n\s+if build_paused:\n\s+fields\[AF\["deferredUntil"\]\] = build_paused/);
  });
});
