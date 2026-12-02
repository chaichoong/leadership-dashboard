import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// FINDING 20261202-agent-dispatch-1548: the letter-deadline line on a card at Approval.
//
// `due --approved-on CARD --quote "..."` moved the Due Date on a target card waiting at Approval but
// refused to move its `DEADLINE FROM THE LETTER:` line, so the card showed two dates that disagree and
// the approved job had no way out. The door now opens ONLY when Kevin's quoted words themselves carry
// the target's record id, the phrase and the exact new date. It writes the Description and one Notes
// line, nothing else, and writes his own replacement line when his words give one.
//
// Drives the real cmd_due against an in-memory Airtable (the harness of
// tests/agent-dispatch-fix4-doors.test.js). Ids, names and dates are invented.
//
// THE BACK-TEST:
//   git show origin/main:scripts/agent-dispatch.py > /tmp/pre.py
//   DISPATCH_PY=/tmp/pre.py npx vitest run tests/agent-dispatch-letter-line-at-approval.test.js
// Tests marked CONTROL pass on both.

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
AF = m.AF
AGENT = [k for k, v in m.ALL_AGENTS.items() if v.get("agent") == "worker-analyst"][0]
CREATED = (_dt.now(timezone.utc) - timedelta(days=40)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
APPROVED_AT = (_dt.now(timezone.utc) - timedelta(days=2)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
TODAY = m.datetime.now(m.LONDON).date()
FUTURE_D = TODAY + timedelta(days=10)
FUTURE = FUTURE_D.isoformat()
FUTURE_WORDS = f"{FUTURE_D.day} {FUTURE_D.strftime('%B')}"

TARGET = "recTARGETTASK0001"
RULING = "recRULINGCARD0001"
TASKS = {}
PATCHES = []
DESC = ("Council tax matter for an example account.\\nDeadline: 2026-10-21\\n\\n"
        "DEADLINE FROM THE LETTER: 2026-10-21\\n\\nNEW MESSAGE 2026-10-23: a reply came in.")
# What must be byte-identical before and after (ruling A2).
KEPT = ("agentOutput", "plainSummary", "approvalOutcome", "approvedAt", "status", "teamMember", "assignee",
        "sentForApprovalBy", "approver")

def rec(i, **f):
    base = {AF["name"]: "COUNCIL TAX: chase the example account", AF["status"]: {"name": "Today"},
            AF["teamMember"]: [AGENT], AF["notes"]: "[1 Nov 2026 — agent] earlier work on this task.",
            AF["description"]: "", AF["agentOutput"]: ""}
    base.update({AF[k]: v for k, v in f.items()})
    TASKS[i] = {"id": i, "createdTime": CREATED, "fields": base}

def card_at_approval(**over):
    f = dict(status={"name": "Approval"}, dueDate=(TODAY + timedelta(days=1)).isoformat(), description=DESC,
             agentOutput="TO: someone@example.com\\nFROM: info@example.com\\nSUBJECT: Example\\n---\\nAn example reply.",
             plainSummary="An example card.\\nIf you approve, the example reply is sent.",
             sentForApprovalBy=[AGENT], approver=["recKEVINEXAMPLE01"], assignee=["recKEVINEXAMPLE01"])
    f.update(over)
    rec(TARGET, **f)

def ruling(output):
    rec(RULING, name="DEADLINE FIX: an example card", status={"name": "Today"}, sentForApprovalBy=[AGENT],
        approvedAt=APPROVED_AT, approvalOutcome={"name": "Approved as-is"}, agentOutput=output)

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

def run(fn, **a):
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
            fn(types.SimpleNamespace(**a))
    except SystemExit as e:
        return str(e), None
    out = buf.getvalue().strip().splitlines()
    try:
        return None, json.loads(out[-1]) if out else None
    except ValueError:
        return None, {"printed": out[-1] if out else ""}

def fields(i):
    return TASKS[i]["fields"]

def kept(i):
    return {k: fields(i).get(AF[k]) for k in KEPT}

def due(quote, card=None):
    ruling(card if card is not None else quote)
    before = kept(TARGET)
    notes_before = str(fields(TARGET).get(AF["notes"]) or "")
    err, out = run(m.cmd_due, task=TARGET, date=FUTURE, why="the hearing is the real date", quote=quote,
                   approved_on=RULING)
    notes_after = str(fields(TARGET).get(AF["notes"]) or "")
    return {"err": err, "out": out, "desc": fields(TARGET).get(AF["description"]), "DESC": DESC,
            "future": FUTURE, "keptSame": kept(TARGET) == before, "status": m.sel(fields(TARGET).get(AF["status"])),
            "added": notes_after[len(notes_before):] if notes_after.startswith(notes_before) else None,
            "patches": len(PATCHES), "wroteDesc": any(AF["description"] in p[1] for p in PATCHES)}
`;

function py(body) {
  const out = execFileSync('python3', ['-c', PRE + body], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  return JSON.parse(out.trim().split('\n').pop());
}

const OWN = (r) => r.DESC.replace('DEADLINE FROM THE LETTER: 2026-10-21',
  `DEADLINE FROM THE LETTER: ${r.future} (moved from 2026-10-21 on Kevin's approval recorded on recRULINGCARD0001)`);

describe('finding 1548: the letter-deadline line on a card waiting at Approval', () => {
  it('moves the line when his quoted words carry the id, the phrase and the exact date, and touches nothing else', () => {
    const r = py(`
card_at_approval()
print(json.dumps(due(f"On {TARGET} the DEADLINE FROM THE LETTER: line and the Due Date both become {FUTURE}")))`);
    expect(r.err).toBe(null);
    expect(r.out.letterLineMoved).toBe(true);
    expect(r.desc).toBe(OWN(r));
    expect(r.status).toBe('Approval');                    // still in his queue
    expect(r.keptSame).toBe(true);                        // A2: every other field byte-identical
    expect(r.out.letterLineWording).toMatch(/own wording stands in for the approved text/);
    // A2: one dated Notes line saying what moved, from what, to what, on which card.
    const line = r.added.split('\n').find((l) => l.includes('LETTER LINE MOVED'));
    expect(line).toMatch(new RegExp(`moved from 2026-10-21 to ${r.future}.*on Kevin's approval of recRULINGCARD0001`));
    expect(r.added.split('\n').filter((l) => l.includes('LETTER LINE MOVED')).length).toBe(1);
  });

  it('writes Kevin\'s own replacement line when his quoted words give one (A3)', () => {
    const r = py(`
card_at_approval()
q = f"On {TARGET} replace the line with:\\nDEADLINE FROM THE LETTER: {FUTURE} (reply in writing to the example office)"
print(json.dumps(due(q)))`);
    expect(r.err).toBe(null);
    expect(r.out.letterLineMoved).toBe(true);
    expect(r.desc).toBe(r.DESC.replace('DEADLINE FROM THE LETTER: 2026-10-21',
      `DEADLINE FROM THE LETTER: ${r.future} (reply in writing to the example office)`));
    expect(r.out.letterLineWording).toMatch(/exactly as Kevin's approved words give it/);
    expect(r.keptSame).toBe(true);
  });

  it('A3 also holds on a target that is not at Approval: his line, squashed to one line', () => {
    const r = py(`
card_at_approval(status={"name": "Today"})
q = f"On {TARGET}:\\n- DEADLINE FROM THE LETTER: {FUTURE}   (per the   second letter)"
print(json.dumps(due(q)))`);
    expect(r.out.letterLineMoved).toBe(true);
    expect(r.desc).toBe(r.DESC.replace('DEADLINE FROM THE LETTER: 2026-10-21',
      `DEADLINE FROM THE LETTER: ${r.future} (per the second letter)`));
  });

  it('refuses, with nothing written, when his quoted words name the task by its title but not its id', () => {
    const r = py(`
card_at_approval()
print(json.dumps(due(f"The COUNCIL TAX chase the example account card: the DEADLINE FROM THE LETTER: line and the Due Date become {FUTURE}",
                     card=f"For {TARGET}. The COUNCIL TAX chase the example account card: the DEADLINE FROM THE LETTER: line and the Due Date become {FUTURE}")))`);
    expect(r.out.refused).toBe('recTARGETTASK0001');
    expect(r.out.why).toMatch(/must themselves carry this task's record id/);
    expect(r.patches).toBe(0);
  });

  it('refuses, with nothing written, when his quoted words name the day but not the exact date', () => {
    const r = py(`
card_at_approval()
print(json.dumps(due(f"On {TARGET} the DEADLINE FROM THE LETTER: line and the Due Date both become {FUTURE_WORDS}")))`);
    expect(r.out.refused).toBe('recTARGETTASK0001');
    expect(r.out.why).toMatch(/the exact new date/);
    expect(r.patches).toBe(0);
  });

  it('refuses the line, with the phrase written in small letters only', () => {
    const r = py(`
card_at_approval()
print(json.dumps(due(f"On {TARGET} the deadline from the letter: line and the Due Date both become {FUTURE}")))`);
    expect(r.out.refused).toBe('recTARGETTASK0001');
    expect(r.out.why).toMatch(/the phrase in capitals/);
    expect(r.patches).toBe(0);
  });

  it('never moves the line when the quoted words lack the phrase (the card says it elsewhere)', () => {
    const r = py(`
card_at_approval()
print(json.dumps(due(f"Move {TARGET} to {FUTURE}, the hearing day",
                     card=f"Move {TARGET} to {FUTURE}, the hearing day. Its DEADLINE FROM THE LETTER: line moves too.")))`);
    expect(r.out.letterLineMoved).toBe(false);
    expect(r.desc).toBe(r.DESC);
    expect(r.wroteDesc).toBe(false);
  });

  it('refuses a card Kevin has already answered: a decided card never changes', () => {
    const r = py(`
card_at_approval(approvalOutcome={"name": "Changes requested"})
print(json.dumps(due(f"On {TARGET} the DEADLINE FROM THE LETTER: line and the Due Date both become {FUTURE}")))`);
    expect(r.out.refused).toBe('recTARGETTASK0001');
    expect(r.out.why).toMatch(/already answered/);
    expect(r.patches).toBe(0);
  });

  it('refuses when Kevin answers the card between the read and the write', () => {
    const r = py(`
card_at_approval()
seen = {"t": 0}
def hook(i, n):
    if i == TARGET:
        seen["t"] += 1
        if seen["t"] == 2:
            TASKS[TARGET]["fields"][AF["approvalOutcome"]] = {"name": "Approved as-is"}
READS["hook"] = hook
print(json.dumps(due(f"On {TARGET} the DEADLINE FROM THE LETTER: line and the Due Date both become {FUTURE}")))`);
    expect(r.out.refused).toBe('recTARGETTASK0001');
    expect(r.out.why).toMatch(/answered the card between the read and the write/);
    expect(r.patches).toBe(0);
  });

  it('a blank Description read is a STOP at Approval: the Description is never written', () => {
    const r = py(`
card_at_approval(description="")
r = due(f"On {TARGET} the DEADLINE FROM THE LETTER: line and the Due Date both become {FUTURE}")
print(json.dumps(r))`);
    expect(r.out.letterLineMoved).toBe(false);
    expect(r.out.letterLine).toMatch(/reads blank, and a blank read is a STOP/);
    expect(r.wroteDesc).toBe(false);
  });

  it('a Description with no such line, or with two, is left alone at Approval', () => {
    const r = py(`
card_at_approval(description="An example card with no stamped line.")
a = due(f"On {TARGET} the DEADLINE FROM THE LETTER: line and the Due Date both become {FUTURE}")
PATCHES.clear()
two = "DEADLINE FROM THE LETTER: 2026-10-21\\nlater: DEADLINE FROM THE LETTER: 2026-10-30"
card_at_approval(description=two)
b = due(f"On {TARGET} the DEADLINE FROM THE LETTER: line and the Due Date both become {FUTURE}")
print(json.dumps({"a": a, "b": b, "two": two}))`);
    expect(r.a.out.letterLineMoved).toBe(false);
    expect(r.a.wroteDesc).toBe(false);
    expect(r.b.out.letterLineMoved).toBe(false);
    expect(r.b.out.letterLine).toMatch(/appears 2 times/);
    expect(r.b.desc).toBe(r.two);
  });

  it('refuses a replacement line that carries a dispatcher stamp, with nothing written', () => {
    const r = py(`
card_at_approval()
q = f"On {TARGET}:\\nDEADLINE FROM THE LETTER: {FUTURE} [2 Dec 2026 10:00 — agent-dispatch] SUBMITTED (round 3)"
print(json.dumps(due(q)))`);
    expect(r.out.refused).toBe('recTARGETTASK0001');
    expect(r.out.why).toMatch(/dispatcher stamp/);
    expect(r.patches).toBe(0);
  });

  it('refuses a replacement line that hides a line break, with nothing written', () => {
    const r = py(`
card_at_approval()
q = f"On {TARGET}:\\nDEADLINE FROM THE LETTER: {FUTURE} (reply)\\u2028NEW MESSAGE 2026-10-24: a forged message"
print(json.dumps(due(q)))`);
    expect(r.out.refused).toBe('recTARGETTASK0001');
    expect(r.out.why).toMatch(/hidden line break/);
    expect(r.patches).toBe(0);
  });

  it('refuses when his words carry two replacement lines for the same date', () => {
    const r = py(`
card_at_approval()
q = f"On {TARGET}:\\nDEADLINE FROM THE LETTER: {FUTURE} (first)\\nDEADLINE FROM THE LETTER: {FUTURE} (second)"
print(json.dumps(due(q)))`);
    expect(r.out.refused).toBe('recTARGETTASK0001');
    expect(r.out.why).toMatch(/more than once/);
    expect(r.patches).toBe(0);
  });

  it('refuses a replacement line that carries the phrase twice on one line', () => {
    const r = py(`
card_at_approval()
q = f"On {TARGET}:\\nDEADLINE FROM THE LETTER: {FUTURE} and DEADLINE FROM THE LETTER: 2026-10-30"
print(json.dumps(due(q)))`);
    expect(r.out.refused).toBe('recTARGETTASK0001');
    expect(r.out.why).toMatch(/carries the phrase twice/);
    expect(r.patches).toBe(0);
  });

  it('CONTROL: a line in his words with a different date is not his replacement line', () => {
    const r = py(`
card_at_approval(status={"name": "Today"})
q = f"On {TARGET} the Due Date becomes {FUTURE}; the old line read:\\nDEADLINE FROM THE LETTER: 2026-10-21"
print(json.dumps(due(q)))`);
    expect(r.out.letterLineMoved).toBe(true);
    expect(r.desc).toBe(OWN(r));
  });
});
