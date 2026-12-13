import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// FINDING 20261211-phase-4-1658 (split off 20261210-agent-dispatch-1652).
//
// apply_letter_deadline stamps Due Date and Hard Deadline from the mail's `Deadline: YYYY-MM-DD`
// line AT CREATION and nothing stamps one afterwards, so a task created before a parser fix
// carries the day its mail arrived for ever. `hard-deadline-off` was the only hard-deadline
// command, agents may not PATCH a field by hand, and the daily
// stated-deadline-is-a-hard-deadline invariant failed on that row every morning.
//
// `hard-deadline-on` is the repair half of the same stamp. It needs no approval because it
// invents nothing: the date is the LETTER'S, read out of the task's own text by the very
// parser the create gate stamps with. These tests drive the real cmd_hard_deadline_on against
// an in-memory Airtable. Ids, names and dates are invented.
//
// THE BACK-TEST. Prove these fail on the code before this change without a stash:
//   git show origin/main:scripts/agent-dispatch.py > /tmp/pre.py
//   DISPATCH_PY=/tmp/pre.py npx vitest run tests/agent-dispatch-hard-deadline-on.test.js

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
m.NOTES_ARCHIVE = STATE
AF = m.AF
MARKER = "DEADLINE FROM THE LETTER: "
TARGET = "recDEADLINETASK01"
CREATED = (_dt.now(timezone.utc) - timedelta(days=3)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
TASKS = {}
PATCHES = []

def rec(**f):
    base = {AF["name"]: "INBOUND: the example account needs a few details checked",
            AF["status"]: {"name": "Today"},
            AF["notes"]: "[10 Dec 2026 - agent] earlier work on this task.",
            AF["description"]: "", AF["dueDate"]: "2026-12-10"}
    base.update({(m.HARD_DEADLINE_FIELD if k == "hardDeadline" else AF[k]): v for k, v in f.items()})
    TASKS[TARGET] = {"id": TARGET, "createdTime": CREATED, "fields": base}

def get_task(i):
    return json.loads(json.dumps(TASKS[i]))
m.get_task = get_task
def patch(i, f):
    PATCHES.append((i, dict(f)))
    TASKS[i]["fields"].update(f)
    return {"id": i}
m.patch_task = patch
m.query_tasks = lambda formula, **kw: []

def run(**a):
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
            rc = m.cmd_hard_deadline_on(types.SimpleNamespace(**a))
    except SystemExit as e:
        return str(e), None, None
    out = buf.getvalue().strip().splitlines()
    try:
        return None, json.loads(out[-1]) if out else None, rc
    except ValueError:
        return None, {"printed": out[-1] if out else ""}, rc

def fields():
    return TASKS[TARGET]["fields"]

def result():
    err, out, rc = run(task=TARGET)
    f = fields()
    return {"err": err, "out": out, "rc": rc, "patches": len(PATCHES),
            "due": f.get(AF["dueDate"]), "hard": bool(f.get(m.HARD_DEADLINE_FIELD)),
            "desc": str(f.get(AF["description"]) or ""), "notes": str(f.get(AF["notes"]) or "")}
`;

function py(body) {
  const out = execFileSync('python3', ['-c', PRE + body], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  return JSON.parse(out.trim().split('\n').pop());
}

describe('finding 20261211-phase-4-1658: a door that ticks Hard Deadline from the letter\'s own line', () => {
  it('stamps Due Date, Hard Deadline and the marker line from a date written with a trailing full stop', () => {
    const r = py(`
rec(description="Sender: the example bank\\nUrgency: high\\nDeadline: 2027-03-09.\\n\\nThey ask us to confirm a few details.")
print(json.dumps(result()))`);
    expect(r.err).toBe(null);
    expect(r.out.hardDeadlineOn).toBe('recDEADLINETASK01');
    expect(r.out.due).toBe('2027-03-09');
    expect(r.out.was).toBe('2026-12-10');
    expect(r.due).toBe('2027-03-09');
    expect(r.hard).toBe(true);
    // The same marker apply_letter_deadline writes, so the live
    // stamped-letter-deadline-is-the-due-date invariant can see it.
    expect(r.desc).toContain('DEADLINE FROM THE LETTER: 2027-03-09');
    expect(r.notes).toContain('Hard Deadline ticked and Due Date set to 2027-03-09 (was 2026-12-10)');
  });

  it('refuses a task whose own text states no Deadline line, and writes nothing', () => {
    const r = py(`
rec(description="Sender: the example bank\\nUrgency: high\\n\\nThey ask us to confirm a few details by March.")
print(json.dumps(result()))`);
    expect(r.out.refused).toBe('recDEADLINETASK01');
    expect(r.out.why).toContain('no single');
    expect(r.rc).toBe(2);
    expect(r.patches).toBe(0);
    expect(r.hard).toBe(false);
    expect(r.due).toBe('2026-12-10');
  });

  it('refuses two Deadline lines that disagree, because nothing says which the letter meant', () => {
    const r = py(`
rec(description="Deadline: 2027-03-09\\nDeadline: 2027-04-01\\n")
print(json.dumps(result()))`);
    expect(r.out.refused).toBe('recDEADLINETASK01');
    expect(r.rc).toBe(2);
    expect(r.patches).toBe(0);
  });

  it('refuses a task already stamped, so a letter date is never restamped over', () => {
    const r = py(`
rec(description="Deadline: 2027-03-09.\\n\\n" + MARKER + "2027-03-09", dueDate="2027-03-09")
print(json.dumps(result()))`);
    expect(r.out.refused).toBe('recDEADLINETASK01');
    expect(r.out.why).toContain('already carries');
    expect(r.rc).toBe(2);
    expect(r.patches).toBe(0);
  });

  it('refuses a Hard Deadline that is already ticked', () => {
    const r = py(`
rec(description="Deadline: 2027-03-09.", hardDeadline=True)
print(json.dumps(result()))`);
    expect(r.out.refused).toBe('recDEADLINETASK01');
    expect(r.out.why).toContain('already ticked');
    expect(r.rc).toBe(2);
    expect(r.patches).toBe(0);
  });

  it.each(['Completed', 'Cancelled'])('refuses a %s task', (status) => {
    const r = py(`
rec(description="Deadline: 2027-03-09.", status={"name": ${JSON.stringify(status)}})
print(json.dumps(result()))`);
    expect(r.out.refused).toBe('recDEADLINETASK01');
    expect(r.out.why).toContain(status);
    expect(r.rc).toBe(2);
    expect(r.patches).toBe(0);
  });

  it('leaves Status alone, so a card waiting in Kevin\'s queue keeps its place', () => {
    const r = py(`
rec(description="Deadline: 2027-03-09.", status={"name": "Approval"})
out = result()
out["wrote"] = sorted(PATCHES[0][1].keys()) if PATCHES else []
out["statusField"] = AF["status"]
print(json.dumps(out))`);
    expect(r.err).toBe(null);
    expect(r.out.hardDeadlineOn).toBe('recDEADLINETASK01');
    expect(r.wrote).not.toContain(r.statusField);
  });
});
