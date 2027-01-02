// A HARD DEADLINE TASK KEPT OPEN CARRIES ITS NEXT LOOK (approved build rec49fYcq1qg7jYZD, 1 Dec 2026).
//
// The daily check hard-deadline-passed-still-open read 20 tasks on 1 Dec 2026 and 11 of them were resting
// on purpose: `complete --keep-open --until DATE` stamped the date in Notes and nothing told the check.
// It now writes Deferred Until too. That field is also Kevin's knock-back, and every approval surface hides
// a card with a future one, so each write that makes a card clears it.
//
// The real cmd_complete, cmd_submit, cmd_escalate, handle_without_kevin, kevin_park and build_queue run.
// Airtable is an in-memory store standing behind `_request`, so the real patch_task and get_task run too.
// Names and ids are invented.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DISPATCH = resolve(ROOT, 'scripts/agent-dispatch.py');

const PRE = `
import importlib.util, json, os, io, contextlib, types, tempfile, urllib.request
from datetime import datetime as _dt, timedelta, timezone
def boom(*a, **k): raise RuntimeError("network call in a test")
urllib.request.urlopen = boom
spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
STATE = tempfile.mkdtemp()
m.STATE_DIR = STATE
m.INTENT_LEDGER = os.path.join(STATE, "carryout-intent.jsonl")
m.NOTES_ARCHIVE = STATE
m.HANDOVER_DIR = tempfile.mkdtemp()
m.BROWSER_LEDGER = "/nonexistent/od-test-browser-ledger.jsonl"
AF, HD, DU = m.AF, m.HARD_DEADLINE_FIELD, m.AF["deferredUntil"]
SHIFT = [timedelta(0)]
class Clock(_dt):
    @classmethod
    def now(cls, tz=None): return _dt.now(tz) + SHIFT[0]
m.datetime = Clock
AGENT = [k for k, v in m.ALL_AGENTS.items() if v.get("agent") == "worker-builder"][0]
TODAY = _dt.now(m.LONDON).date()
def day(n): return (TODAY + timedelta(days=n)).isoformat()
TASKS, PATCHES, FAIL = {}, [], {"read": False, "drop": False, "patched": False}
def rec(i, hd=True, due=day(-3), deferred=None, status="Today", approved=True, **extra):
    f = {AF["name"]: "Chase: Exampleton Council - licence 70012345", AF["status"]: status, AF["teamMember"]: [AGENT],
         AF["notes"]: "", AF["description"]: "Chase the council."}
    if approved:
        f.update({AF["approvalOutcome"]: {"name": "Approved as-is"}, AF["approvedAt"]: "2026-09-01T09:00:00.000Z",
                  AF["sentForApprovalBy"]: [AGENT]})
    if hd: f[HD] = True
    if due: f[AF["dueDate"]] = due
    if deferred: f[DU] = deferred
    f.update(extra)
    TASKS[i] = {"id": i, "createdTime": "2026-08-01T09:00:00.000Z", "fields": f}
def request(method, path, body=None, *a, **k):
    i = path.split("?")[0].rsplit("/", 1)[-1]
    assert i in TASKS, path
    if method == "PATCH":
        fields = dict(body["fields"])
        PATCHES.append({"id": i, "fields": dict(fields)})
        FAIL["patched"] = True
        if FAIL["drop"]: fields.pop(DU, None)
        for key, v in fields.items():
            if v is None: TASKS[i]["fields"].pop(key, None)
            else: TASKS[i]["fields"][key] = v
    elif FAIL["read"] and FAIL["patched"]:
        raise RuntimeError("Airtable GET 503")
    return json.loads(json.dumps(TASKS[i]))
m._request = request
m.fetch_role_roster = lambda: {}
m.finding_details = lambda: {}
m.task_fields_owe_certificate = lambda *a, **k: []
m.task_owes_cost = lambda *a, **k: []
def run(fn, **kw):
    buf, err = io.StringIO(), None
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
            fn(types.SimpleNamespace(**kw))
    except SystemExit as e:
        err = str(e)
    lines = [l for l in buf.getvalue().splitlines() if l.startswith("{")]
    return {"err": err, "out": json.loads(lines[-1]) if lines else None}
BASE = dict(no_certificate="", evidence="", not_signed="", diary_not_written="", cost_not_written="", not_bought="")
def keep(i, until=day(7), **kw): return run(m.cmd_complete, **{**BASE, "task": i, "keep_open": True, "note": "chased", "until": until, **kw})
def close(i): return run(m.cmd_complete, **{**BASE, "task": i, "keep_open": False, "note": "", "until": ""})
def ledger(i):
    try: return [json.loads(l)["event"] for l in open(m.INTENT_LEDGER) if json.loads(l)["task"] == i]
    except FileNotFoundError: return []
def tmp(text):
    fh = tempfile.NamedTemporaryFile("w", suffix=".md", delete=False); fh.write(text); fh.close(); return fh.name
m.history = lambda **kw: {"terms": ["ref EXAMPLE"], "searched": ["tasks", "Gmail"], "entries": [], "notes": []}
PLAIN = dict(plain_task="Choose what happens to the office lease.", plain_approve="The agent renews the lease for a year.")
def submit(i, extra=""):
    return run(m.cmd_submit, task=i, agent=AGENT, type="Drafting", tier1=False, **PLAIN, output_file=tmp(
        "The renewal is drafted and the terms are the same as last year." + extra
        + "\\n\\n**Carrying this out will involve:** the agent saves the signed renewal on the record."))
m.load_login_sites = lambda: {"portal.exampleton.test": {"label": "Exampleton portal", "login": True, "loginUrl": "https://portal.exampleton.test/login"}}
def escalate(i):
    return run(m.cmd_escalate, task=i, reason="Keep the lease or end it?", **PLAIN, brief_file=tmp(
        "WHAT THIS IS:\\nThe lease on the office runs out at the end of the year.\\n\\n"
        "WHAT HAS HAPPENED:\\nThe landlord wrote on 1 Sep 2026 offering a renewal on the same terms.\\n\\n"
        "OPTIONS:\\nA. Renew it for another year.\\nB. Let it end and hand the keys back.\\n\\n"
        "RECOMMENDED: A, because nothing else is lined up."))
def refused_rule_send(i):
    m.subprocess = types.SimpleNamespace(run=lambda *a, **k: types.SimpleNamespace(returncode=1, stdout="", stderr="refused by the rule"))
    level = {"level": "A", "category": "redirect reply", "carry": "send-rule", "rule": "redirect", "evidence": "property mail",
             "money": "log", "amount": 0}
    with contextlib.redirect_stdout(io.StringIO()):
        m.handle_without_kevin(types.SimpleNamespace(task=i, agent=AGENT, type="Correspondence", **PLAIN), "REDIRECT TO INFO@",
                               m.get_task(i), level, [])
    return {"err": None}
def last(i, key=DU):
    """The value the newest write put in a field, or 'ABSENT' when it did not name the field."""
    return [p for p in PATCHES if p["id"] == i][-1]["fields"].get(key, "ABSENT")
def live(i, key=DU): return TASKS[i]["fields"].get(key)
`;

function py(snippet) {
  const out = execFileSync('python3', ['-c', PRE + snippet], {
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, OD_HOLDS_FILE: resolve(ROOT, 'tests/does-not-exist-holds.json'), SIGNIN_SKIP_WALK: '1', AGENT_RUN_QUEUE: '' },
  });
  return JSON.parse(out.trim().split('\n').pop());
}

describe('complete --keep-open records the next look on a hard deadline that has passed', () => {
  it('writes Notes and Deferred Until in ONE patch, reads it back and prints it', () => {
    const r = py(`
rec("recPassedAaaaaaaa")
k = keep("recPassedAaaaaaaa")
print(json.dumps({"k": k, "n": len(PATCHES), "mark": m.CARRIED_OUT_MARK in PATCHES[0]["fields"][AF["notes"]],
                  "wrote": last("recPassedAaaaaaaa"), "status": last("recPassedAaaaaaaa", AF["status"]), "want": day(7)}))`);
    expect(r.k.err).toBeNull();
    expect(r.n).toBe(1);
    expect(r.mark).toBe(true);
    expect(r.wrote).toBe(r.want);
    expect(r.status).toBe('ABSENT');
    expect(r.k.out.deferredUntil).toBe(r.want);
  });

  it('writes when the due date is today or arrives before the next look', () => {
    // next_look_problem holds a still-future due date on or after --until, so today is the edge case.
    const r = py(`
rec("recDueTodayAaaaaa", due=day(0))
k = keep("recDueTodayAaaaaa")
print(json.dumps({"err": k["err"], "wrote": last("recDueTodayAaaaaa") == day(7)}))`);
    expect(r).toEqual({ err: null, wrote: true });
  });

  it('CONTROL: no tick, no due date, or a due date on the next look: the field is not named', () => {
    const r = py(`
rec("recNoTickAaaaaaaa", hd=False); rec("recNoDueAaaaaaaaa", due=""); rec("recAheadAaaaaaaaa", due=day(7))
ids = ["recNoTickAaaaaaaa", "recNoDueAaaaaaaaa", "recAheadAaaaaaaaa"]
ks = [keep(i) for i in ids]
print(json.dumps({"errs": [k["err"] for k in ks], "wrote": [last(i) for i in ids], "said": [k["out"]["deferredUntil"] for k in ks]}))`);
    expect(r).toEqual({ errs: [null, null, null], wrote: ['ABSENT', 'ABSENT', 'ABSENT'], said: [null, null, null] });
  });

  it('a later date already there stands; an earlier one is moved on', () => {
    const r = py(`
rec("recLongerAaaaaaaa", deferred=day(20)); rec("recShorterAaaaaaa", deferred=day(2))
a, b = keep("recLongerAaaaaaaa"), keep("recShorterAaaaaaa")
print(json.dumps({"errs": [a["err"], b["err"]], "longWrote": last("recLongerAaaaaaaa"), "longSaid": a["out"]["deferredUntil"] == day(20),
                  "longLive": live("recLongerAaaaaaaa") == day(20), "short": live("recShorterAaaaaaa") == day(7)}))`);
    expect(r).toEqual({ errs: [null, null], longWrote: 'ABSENT', longSaid: true, longLive: true, short: true });
  });

  it.each([['the date did not stick', 'drop'], ['the re-read failed', 'read']])(
    '%s: a non-zero exit naming the date, no success line, and the carry-out still in the ledger', (_w, how) => {
      const r = py(`
rec("recBadReadAaaaaaa")
FAIL["${how}"] = True
k = keep("recBadReadAaaaaaa")
print(json.dumps({"k": k, "ledger": ledger("recBadReadAaaaaaa"), "want": day(7)}))`);
      expect(r.k.err).toContain('carried out and recorded, but Deferred Until did not read back');
      expect(r.k.err).toContain(r.want);
      expect(r.k.out).toBeNull();
      expect(r.ledger).toEqual(['done']);
    });

  it('the rest still holds after the write, and still wakes on a real change', () => {
    const r = py(`
ids = ["recRestsAaaaaaaaa", "recWakesAaaaaaaaa"]
for i in ids:
    rec(i); assert keep(i)["err"] is None
m.query_tasks = lambda formula, **kw: [json.loads(json.dumps(t)) for t in TASKS.values()] if formula == m.QUEUE_FORMULA else []
# the date moving on its own is not a change to the matter; a reply is
TASKS["recRestsAaaaaaaaa"]["fields"][DU] = day(9)
TASKS["recWakesAaaaaaaaa"]["fields"][AF["description"]] += "\\n\\nNEW MESSAGE " + day(0) + ": final notice."
SHIFT[0] = timedelta(hours=1)
q = m.build_queue()
print(json.dumps({"idle": [t["id"] for t in q["idleHandbacks"]], "work": [t["id"] for t in q["worklist"] + q["reserve"]]}))`);
    expect(r).toEqual({ idle: ['recRestsAaaaaaaaa'], work: ['recWakesAaaaaaaaa'] });
  });
});

describe('the date never follows a task to a close or a card', () => {
  it('a plain close clears it, and does not name the field on a task without one', () => {
    const r = py(`
rec("recCloseDatedAaaa", deferred=day(5)); rec("recClosePlainAaaa")
e = [close("recCloseDatedAaaa")["err"], close("recClosePlainAaaa")["err"]]
print(json.dumps({"errs": e, "dated": last("recCloseDatedAaaa"), "plain": last("recClosePlainAaaa"),
                  "status": last("recCloseDatedAaaa", AF["status"])}))`);
    expect(r).toEqual({ errs: [null, null], dated: null, plain: 'ABSENT', status: 'Completed' });
  });

  it.each([['submit', 'submit'], ['escalate', 'escalate'], ['a refused rule send', 'refused_rule_send']])(
    '%s from Today clears it, so the card is in his queue; from Approval his own knock-back stays', (_n, fn) => {
      const r = py(`
rec("recFromTodayAaaaa", deferred=day(5), approved=False)
rec("recFromGateAaaaaa", deferred=day(5), approved=False, status="Approval")
rec("recNoDateAaaaaaaa", approved=False)
ids = ["recFromTodayAaaaa", "recFromGateAaaaaa", "recNoDateAaaaaaaa"]
errs = [${fn}(i)["err"] for i in ids]
print(json.dumps({"errs": errs, "wrote": [last(i) for i in ids], "status": [last(i, AF["status"]) for i in ids],
                  "live": [live(ids[0]), live(ids[1]) == day(5)]}))`);
      expect(r).toEqual({ errs: [null, null, null], wrote: [null, 'ABSENT', 'ABSENT'],
        status: ['Approval', 'Approval', 'Approval'], live: [null, true] });
    });

  it('a sign-in wait still sets tomorrow, over the clear', () => {
    const r = py(`
rec("recSigninAaaaaaaa", deferred=day(5), approved=False)
s = submit("recSigninAaaaaaaa", "\\n\\nSIGN-IN NEEDED: Exampleton portal (https://portal.exampleton.test/login)")
print(json.dumps({"err": s["err"], "tomorrow": last("recSigninAaaaaaaa") == m.tomorrow_london()}))`);
    expect(r).toEqual({ err: null, tomorrow: true });
  });

  it("kevin_park reads it as Kevin's only on a card at Approval", () => {
    const r = py(`
tf = {DU: day(5)}
print(json.dumps({"today": m.kevin_park({"status": "Today"}, TODAY, tf), "gate": m.kevin_park({"status": "Approval"}, TODAY, tf),
                  "want": day(5)}))`);
    expect(r.today).toBe('');
    expect(r.gate).toBe(`Kevin knocked it back to ${r.want}`);
  });
});

describe('the marker the live check looks for is the one the dispatcher writes', () => {
  it('the knock-back invariant quotes CARRIED_OUT_MARK word for word', () => {
    const src = readFileSync(resolve(ROOT, 'scripts/check-data-invariants.py'), 'utf8');
    const mark = py('print(json.dumps(m.CARRIED_OUT_MARK))');
    expect(src).toContain(`FIND('${mark}', {Notes}) > 0`);
  });
});
