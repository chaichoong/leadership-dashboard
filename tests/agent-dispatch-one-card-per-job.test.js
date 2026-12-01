// ONE CARD PER JOB (Kevin, 1 Dec 2026: "No more 'shall I?' cards. The agent prepares the work first, and
// you approve it once").
//
// Measured 17 Nov to 1 Dec 2026, Kevin was asked twice for one job:
//   (j) within minutes of his approving a task, verify raised "DECIDE: A robot left this task with no card
//       ... Should its agent finish it now?" on that same task. The run had submitted its card; his approval
//       moved the task from Approval to Today; verify re-read the task, saw no card (action_landed reads the
//       live status) and escalated it.
//   (b) a run that read its queue BEFORE he approved submitted a second round of the same work minutes
//       after. Submit clears Approval Outcome and Approved At, so his approval was wiped and he was asked
//       again.
// The rules, clocks only, never words:
//   R1. A task Kevin gave a verdict on after the run read its queue is a hand-back owed to the hand-back
//       poll: never parked, never escalated, never given the no-card pass.
//   R2. The generic card is gone. Nothing landed and no door: sent back to its agent ONCE (must-land
//       ledger). Only a LATER run that also lands nothing makes Kevin's card, and that card carries what the
//       robots wrote and what they could not do.
//   R3. A submit by a run whose queue read is older than Kevin's approval is refused.
//
// These drive the real cmd_verify (and through it cmd_escalate) and the real cmd_submit, with only the
// Airtable reads and writes swapped for an in-memory board. Every name is invented.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DISPATCH = resolve(ROOT, 'scripts/agent-dispatch.py');
const AGENT = 'recJ8J8idWE8d97tH';      // AI Customer Service (RESPONSE_REC_ID)
const T = 'recONECARDJOB0001';
const NAME = 'INBOUND: council asks for the HMO licence renewal form at 9 Example Road';

// tasks: {id: {status, outcome, approvedAtH (hours from now), notes, teamMember}}
// actions: the run report's actions. readAtH: the run's queue read, hours from now.
// sentBack: the must-land ledger before this verify, {id: {atH, run}} ('same' = this run's own folder).
// owed: the worklist ids (default every task); race: another verify sends the task back between this
// verify's ledger read and its own write. A task's submittedH stamps a SUBMITTED line that many hours from now.
function verify({ tasks, actions, readAtH = -0.5, sentBack = null, ledgerText = null, runs = 1, prepared = null,
                  dryRun = false, owed = null, race = false }) {
  const cfg = { tasks, actions, readAtH, sentBack, ledgerText, runs, prepared, dryRun, owed, race };
  const script = `
import importlib.util, json, os, re, io, sys, types, tempfile, contextlib
from datetime import datetime, timedelta, timezone
spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
cfg = json.loads(${JSON.stringify(JSON.stringify(cfg))})
NOW = datetime.now(timezone.utc)
iso = lambda h: (NOW + timedelta(hours=h)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
tmp = tempfile.mkdtemp()
m.STATE_DIR = tmp
m.NO_CARD_RETRY_PAUSE = 0
rundir = os.path.join(tmp, 'run'); os.makedirs(rundir)
if cfg["sentBack"] is not None:
    open(os.path.join(tmp, 'must-land.json'), 'w').write(json.dumps({tid: {
        "at": e["atRaw"] if "atRaw" in e else iso(e["atH"]), "run": rundir if e["run"] == "same" else e["run"],
        "said": "first run: the council form needs the licence number, which is not on the task",
        "why": "it names no task by its id"} for tid, e in cfg["sentBack"].items()}))
if cfg["ledgerText"] is not None:
    open(os.path.join(tmp, 'must-land.json'), 'w').write(cfg["ledgerText"])
if cfg["prepared"]:
    open(os.path.join(rundir, ${JSON.stringify(T)} + '.md'), 'w').write(cfg["prepared"])
owed = cfg["owed"] if cfg["owed"] is not None else list(cfg["tasks"])
report = {"startedAt": iso(cfg["readAtH"]), "queueCounts": {"worklist": len(owed), "openTasksRead": 50},
          "actions": cfg["actions"], "parkedFlags": [], "skippedTier2": [], "ceoReview": {"reviewed": 1}}
open(os.path.join(rundir, 'report.json'), 'w').write(json.dumps(report))
open(os.path.join(rundir, 'queue.json'), 'w').write(json.dumps({"generatedAt": iso(cfg["readAtH"]),
    "worklist": [{"id": i, "kind": "new"} for i in owed]}))
AF = m.AF
store = {}
for tid, t in cfg["tasks"].items():
    store[tid] = {AF["name"]: t.get("name", ${JSON.stringify(NAME)}), AF["description"]: "",
                  AF["status"]: t.get("status", "Today"), AF["dueDate"]: NOW.date().isoformat(),
                  AF["notes"]: t.get("notes", "") + (("\\n\\n[" + (NOW + timedelta(hours=t["submittedH"])).astimezone(m.LONDON)
                      .strftime("%d %b %Y %H:%M") + " — agent-dispatch] SUBMITTED (round 1) as Admin with no new file")
                      if t.get("submittedH") is not None else ""), AF["teamMember"]: t.get("teamMember", [${JSON.stringify(AGENT)}]),
                  AF["inboundTask"]: True, AF["agentOutput"]: t.get("agentOutput", ""),
                  AF["approvalOutcome"]: t.get("outcome"), AF["approvalFeedback"]: "",
                  AF["approvedAt"]: iso(t["approvedAtH"]) if t.get("approvedAtH") is not None else None,
                  AF["feedbackHistory"]: "", AF["deferredUntil"]: None}
writes = []
def fake_get_task(tid):
    if tid not in store: raise RuntimeError('no such task')
    return {"id": tid, "fields": dict(store[tid])}
def fake_query_records(table, formula=None, fields=None, max_records=None):
    ids = re.findall(r"RECORD_ID\\(\\)='(rec[A-Za-z0-9]+)'", formula or "")
    return [{"id": i, "fields": dict(store[i])} for i in ids if i in store]
def fake_patch(tid, fields):
    writes.append({"task": tid, "fields": fields})
    store.setdefault(tid, {}).update(fields)
    return {}
m.get_task, m.query_records, m.patch_task = fake_get_task, fake_query_records, fake_patch
if cfg["race"]:
    # This verify reads the ledger empty; the other verify's entry is written before this one writes.
    real_load, reads = m.load_must_land, [0]
    def racing_load():
        reads[0] += 1
        if reads[0] == 1:
            open(os.path.join(tmp, 'must-land.json'), 'w').write(json.dumps({tid: {"at": iso(0), "run": "/the/other/run",
                "said": "", "why": ""} for tid in cfg["tasks"]}))
            return {}
        return real_load()
    m.load_must_land = racing_load
m.history = lambda **kw: {"terms": ["ref EXAMPLE"], "searched": ["tasks", "Gmail"], "notes": [], "entries": []}
m.ledger_last_events = lambda: {}
m.overdue_lessons = lambda: []
results = []
for _ in range(cfg["runs"]):
    out, err, code = io.StringIO(), io.StringIO(), 0
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            m.cmd_verify(types.SimpleNamespace(report=os.path.join(rundir, 'report.json'), dry_run=cfg["dryRun"]))
        except SystemExit as e:
            code = e.code or 0
    printed = [ln for ln in out.getvalue().splitlines() if ln.startswith('{')]
    results.append({"code": code, "out": json.loads(printed[-1]) if printed else {}, "err": err.getvalue()})
final = {tid: {"status": f.get(AF["status"]), "agentOutput": f.get(AF["agentOutput"]) or "",
               "notes": f.get(AF["notes"]) or ""} for tid, f in store.items()}
def load(name):
    try: return json.load(open(os.path.join(tmp, name)))
    except Exception: return None
print('@@@' + json.dumps({**results[-1], "writes": writes, "final": final, "mustLand": load('must-land.json'),
                         "pass": load(m.NO_CARD_PASS_LEDGER), "rundir": rundir}))
`;
  const raw = execFileSync('python3', ['-c', script], { encoding: 'utf8' });
  return JSON.parse(raw.slice(raw.indexOf('@@@') + 3));
}

const isAnyCard = (t) => t.status === 'Approval' && /^DECIDE:/.test(t.agentOutput);
const CARD = 'TO: licensing@exampleton-council.test\n---\nthe card the run submitted';
const NOTHING = { task: T, kind: 'annotate', ok: true, note: 'drafted the form; the licence number is not on the task' };

describe('R1: a verdict after the run read its queue is a hand-back, never a "shall I?" card (the j cases)', () => {
  it('the 26 Nov shape: the run submitted its card, Kevin approved it 10 minutes after the queue read, verify makes no card', () => {
    // The run read its queue 30 minutes ago and submitted; Kevin approved 20 minutes ago, so the task reads
    // Today with his verdict. The old verify read "nothing landed" and escalated it.
    const r = verify({
      tasks: { [T]: { status: 'Today', outcome: 'Approved as-is', approvedAtH: -0.33, agentOutput: CARD } },
      actions: [{ task: T, kind: 'new', ok: true }],
    });
    expect(r.code).toBe(0);
    expect(isAnyCard(r.final[T])).toBe(false);
    expect(r.writes).toEqual([]);
    expect(r.out.handBackOwed.map((h) => h.task)).toEqual([T]);
    expect(r.out.handBackOwed[0].why).toContain('hand-back owed to the hand-back poll');
    expect(r.mustLand).toBeNull();          // never sent back
    expect(r.pass).toBeNull();              // never given the pass
  });

  it('changes requested after the read is a hand-back too (a redo the poll owes), and never escalated', () => {
    const r = verify({
      tasks: { [T]: { status: 'Today', outcome: 'Changes requested', approvedAtH: -0.1, agentOutput: CARD } },
      actions: [{ task: T, kind: 'new', ok: true }],
    });
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.out.handBackOwed.map((h) => h.task)).toEqual([T]);
  });

  it('a hand-back wins even when the task was sent back once already: no card on his approval', () => {
    const r = verify({
      tasks: { [T]: { status: 'Today', outcome: 'Approved as-is', approvedAtH: -0.2, agentOutput: CARD } },
      actions: [{ task: T, kind: 'new', ok: true }],
      sentBack: { [T]: { atH: -26, run: '/an/earlier/run' } },
    });
    expect(isAnyCard(r.final[T])).toBe(false);
    expect(r.writes).toEqual([]);
  });

  it('CONTROL: a verdict from BEFORE the run read its queue is not a hand-back: nothing landed is still handled', () => {
    const r = verify({
      tasks: { [T]: { status: 'Today', outcome: 'Approved as-is', approvedAtH: -3, agentOutput: CARD } },
      actions: [{ task: T, kind: 'new', ok: true }],
      readAtH: -0.5,
    });
    expect(r.out.handBackOwed).toEqual([]);
    expect(r.out.sentBackToLand).toEqual([T]);
  });
});

describe('R2: nothing landed and no door goes back to its agent once; only a later run that lands nothing makes a card', () => {
  it('first time: no card; the task is sent back once, in the must-land ledger with its run, and a MUST LAND line in Notes', () => {
    const r = verify({ tasks: { [T]: {} }, actions: [NOTHING] });
    expect(r.code).toBe(0);
    expect(isAnyCard(r.final[T])).toBe(false);
    expect(r.final[T].status).toBe('Today');
    expect(Object.keys(r.mustLand)).toEqual([T]);
    expect(r.mustLand[T].run).toBe(r.rundir);
    expect(r.mustLand[T].said).toContain('the licence number is not on the task');
    expect(r.final[T].notes).toMatch(/— agent-dispatch\] MUST LAND \(once\): .*submit the prepared work as its card, record the wall that stops it with block, or complete it/);
    expect(r.out.sentBackToLand).toEqual([T]);
    expect(r.out.cardedNoDoor).toEqual([]);
    expect(r.err).not.toContain('Should its agent finish it now');
  });

  it('a second verify of the same run finds its own send-back and writes nothing more (it is not a second run)', () => {
    const r = verify({ tasks: { [T]: {} }, actions: [NOTHING], runs: 2 });
    expect(r.code).toBe(0);
    expect(isAnyCard(r.final[T])).toBe(false);
    expect(r.writes.length).toBe(1);        // the one MUST LAND line from the first verify
    expect(r.out.sentBackToLand).toEqual([T]);
  });

  it('a LATER run that lands nothing again: one card carrying what both robots wrote, the work it prepared and what they could not do', () => {
    const r = verify({
      tasks: { [T]: {} }, actions: [NOTHING],
      sentBack: { [T]: { atH: -20, run: '/an/earlier/run' } },
      prepared: 'TO: licensing@exampleton-council.test\nSUBJECT: HMO licence renewal\n---\nPlease find the renewal form.',
    });
    expect(r.code).toBe(0);
    const out = r.final[T].agentOutput;
    expect(isAnyCard(r.final[T])).toBe(true);
    expect(out).toMatch(/^DECIDE: Two robot runs left this task with nothing landed/);
    expect(out).not.toContain('Should its agent finish it now');
    expect(out).toContain('WHAT THE ROBOTS WROTE:');
    expect(out).toContain('first run: the council form needs the licence number');
    expect(out).toContain('the licence number is not on the task');
    expect(out).toContain('WHAT THEY COULD NOT DO: nothing on the board carries this task (it names no task by its id');
    expect(out).toContain('THE WORK IT PREPARED');
    expect(out).toContain('Please find the renewal form.');
    expect(r.out.cardedNoDoor).toEqual([{ task: T, card: 'decision' }]);
  });

  it('a must-land ledger that cannot be read: every task reads as sent back already, so it is a card, said loudly', () => {
    const r = verify({ tasks: { [T]: {} }, actions: [NOTHING], ledgerText: '{not json' });
    expect(isAnyCard(r.final[T])).toBe(true);
    expect(r.err).toContain('WARNING: the must-land ledger cannot be read');
    // and the sweep cannot judge any send-back, so the run fails loudly (an alarm, never silence)
    expect(r.code).toBe(1);
    expect(r.err).toContain('no send-back can be judged');
  });

  it('the self-check names what the control will do and writes nothing', () => {
    const first = verify({ tasks: { [T]: {} }, actions: [NOTHING], dryRun: true });
    expect(first.code).toBe(1);
    expect(first.err).toContain('send it back to its agent once with a must-land instruction');
    expect(first.writes).toEqual([]);
    expect(first.mustLand).toBeNull();
    const second = verify({ tasks: { [T]: {} }, actions: [NOTHING], dryRun: true,
      sentBack: { [T]: { atH: -20, run: '/an/earlier/run' } } });
    expect(second.err).toContain("put it in Kevin's queue as a card, because it was sent back once already");
    expect(second.writes).toEqual([]);
  });

  it('CONTROL: a task a person holds is never sent back or escalated, and a capacity failure is a pause, not a send-back', () => {
    const roy = verify({ tasks: { [T]: { teamMember: ['reclbdjfVev3bqNHS'] } }, actions: [NOTHING] });
    expect(roy.writes).toEqual([]);
    expect(roy.mustLand).toBeNull();
    const paused = verify({ tasks: { [T]: {} },
      actions: [{ task: T, kind: 'new', ok: false, error: "You've hit your weekly limit" }] });
    expect(paused.mustLand).toBeNull();
    expect(isAnyCard(paused.final[T])).toBe(false);
  });
});

// Review of PR 1051: a send-back has a clock, is cleared when the task lands, and a race is not a failure.
const OLD = { atH: -49, run: '/an/earlier/run' };
describe('a send-back has a clock: every verify sweeps the must-land ledger, whatever the run touched', () => {
  it('a 49-hour-old send-back on a task no run touched becomes the one card: the first run\'s words, and no second run', () => {
    const r = verify({ tasks: { [T]: {} }, actions: [], owed: [], sentBack: { [T]: OLD } });
    const out = r.final[T].agentOutput;
    expect(isAnyCard(r.final[T])).toBe(true);
    expect(out).toMatch(/^DECIDE: A robot left this task with nothing landed, and no run landed anything on it in the 48 hours/);
    expect(out).toContain('first run: the council form needs the licence number');
    expect(out).toContain('No second run happened');
    expect(r.out.cardedNoDoor).toEqual([{ task: T, card: 'decision', swept: true }]);
    expect(r.mustLand).toEqual({});           // cleared once carded
  });

  it('CONTROL: a 47-hour-old send-back is left alone: no card, the entry stays', () => {
    const r = verify({ tasks: { [T]: {} }, actions: [], owed: [], sentBack: { [T]: { atH: -47, run: '/an/earlier/run' } } });
    expect(isAnyCard(r.final[T])).toBe(false);
    expect(r.writes).toEqual([]);
    expect(Object.keys(r.mustLand)).toEqual([T]);
  });

  it('an entry whose time cannot be read is judged overdue: a card, never silence', () => {
    const r = verify({ tasks: { [T]: {} }, actions: [], owed: [], sentBack: { [T]: { atRaw: 'not a time', run: '/x' } } });
    expect(isAnyCard(r.final[T])).toBe(true);
    expect(r.final[T].agentOutput).toContain("its send-back's time could not be read");
    expect(r.mustLand).toEqual({});
  });

  it('a task a person holds, or a closed task, is never carded: its entry is cleared', () => {
    const roy = verify({ tasks: { [T]: { teamMember: ['reclbdjfVev3bqNHS'] } }, actions: [], owed: [], sentBack: { [T]: OLD } });
    expect(roy.writes).toEqual([]);
    expect(roy.mustLand).toEqual({});
    const done = verify({ tasks: { [T]: { status: 'Completed' } }, actions: [], owed: [], sentBack: { [T]: OLD } });
    expect(done.writes).toEqual([]);
    expect(done.mustLand).toEqual({});
  });
});

describe('a send-back is cleared when the task lands, by any route', () => {
  it('a task that landed (a card stamped after its send-back) has its entry cleared by the sweep, untouched by the run', () => {
    const r = verify({ tasks: { [T]: { submittedH: -10 } }, actions: [], owed: [], sentBack: { [T]: { atH: -20, run: '/x' } } });
    expect(r.writes).toEqual([]);
    expect(r.mustLand).toEqual({});
  });

  it('weeks later a single miss is a FIRST send-back, never a card saying two runs in a row landed nothing', () => {
    const r = verify({ tasks: { [T]: { submittedH: -400 } }, actions: [NOTHING],
      sentBack: { [T]: { atH: -500, run: '/a/run/weeks/ago' } } });
    expect(r.code).toBe(0);
    expect(isAnyCard(r.final[T])).toBe(false);
    expect(r.out.sentBackToLand).toEqual([T]);
    expect(r.mustLand[T].run).toBe(r.rundir);          // a new entry, for this run
    expect(r.final[T].notes).toContain('MUST LAND (once)');
  });

  it('CONTROL: with nothing landed since the send-back, a later miss is still the card', () => {
    const r = verify({ tasks: { [T]: { submittedH: -30 } }, actions: [NOTHING], sentBack: { [T]: { atH: -20, run: '/x' } } });
    expect(isAnyCard(r.final[T])).toBe(true);
  });
});

describe('two verifies racing on one task', () => {
  it('the other verify sent it back first: this one writes nothing more and does not fail the run', () => {
    const r = verify({ tasks: { [T]: {} }, actions: [NOTHING], race: true });
    expect(r.code).toBe(0);
    expect(r.err).toContain('was sent back by another verify at the same moment');
    expect(r.writes).toEqual([]);
    expect(r.out.sentBackToLand).toEqual([T]);
    expect(r.mustLand[T].run).toBe('/the/other/run');
  });
});

// R3: drives the real cmd_submit up to its first write.
function submit({ approvedAtH, outcome = 'Approved as-is', queueAtH, where = 'env' }) {
  const cfg = { approvedAtH, outcome, queueAtH, where };
  const script = `
import importlib.util, json, os, io, sys, types, tempfile, contextlib
from datetime import datetime, timedelta, timezone
spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
cfg = json.loads(${JSON.stringify(JSON.stringify(cfg))})
NOW = datetime.now(timezone.utc)
iso = lambda h: (NOW + timedelta(hours=h)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
tmp = tempfile.mkdtemp()
m.STATE_DIR = tmp
rundir = os.path.join(tmp, 'run'); os.makedirs(rundir)
q = json.dumps({"generatedAt": iso(cfg["queueAtH"]), "worklist": [{"id": ${JSON.stringify(T)}, "kind": "new"}]})
if cfg["where"] == "env":
    path = os.path.join(tmp, 'run-queue.json'); open(path, 'w').write(q); os.environ[m.RUN_QUEUE_ENV] = path
else:
    os.environ.pop(m.RUN_QUEUE_ENV, None); open(os.path.join(rundir, 'queue2.json'), 'w').write(q)
out_file = os.path.join(rundir, ${JSON.stringify(T)} + '.md')
open(out_file, 'w').write("TO: licensing@exampleton-council.test\\nSUBJECT: HMO licence renewal\\n---\\n"
    "Dear Licensing Team,\\n\\nPlease find the renewal form attached.\\n\\nSam Example\\n\\n"
    "TRACK RECORD: none found (searched tasks + Gmail for email licensing@exampleton-council.test)\\n\\n"
    "**Carrying this out will involve:** Sending this one email to the council's licensing team.")
AF = m.AF
fields = {AF["name"]: ${JSON.stringify(NAME)}, AF["status"]: "Today", AF["notes"]: "", AF["description"]: "",
          AF["teamMember"]: [${JSON.stringify(AGENT)}], AF["sentForApprovalBy"]: [${JSON.stringify(AGENT)}],
          AF["approvalOutcome"]: {"name": cfg["outcome"]}, AF["approvedAt"]: iso(cfg["approvedAtH"]),
          AF["agentOutput"]: "the round Kevin approved"}
writes = []
m.get_task = lambda i: {"id": i, "createdTime": iso(-48), "fields": dict(fields)}
def patch(i, f):
    writes.append(sorted(f))
    raise SystemExit("WROTE")
m.patch_task = patch
m.history = lambda **kw: {"terms": ["email x"], "searched": ["tasks", "Gmail"], "entries": [], "notes": []}
err = ""
try:
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        m.cmd_submit(types.SimpleNamespace(task=${JSON.stringify(T)}, agent=${JSON.stringify(AGENT)}, type="Correspondence",
                     output_file=out_file, tier1=False, attach=None,
                     plain_task="The council asked for the HMO licence renewal form.",
                     plain_approve="The robot emails the renewal form to the council."))
except SystemExit as e:
    err = str(e)
print('@@@' + json.dumps({"err": err, "writes": writes}))
`;
  const raw = execFileSync('python3', ['-c', script], { encoding: 'utf8', env: { ...process.env, SIGNIN_SKIP_WALK: '1' } });
  return JSON.parse(raw.slice(raw.indexOf('@@@') + 3));
}

describe('R3: a submit never answers an approval it did not see (the b cases)', () => {
  it('the 1 Dec shape: queue read at 09:24, Kevin approved at 09:38, the same run resubmits at 09:57: refused, nothing written', () => {
    const r = submit({ queueAtH: -0.55, approvedAtH: -0.3 });
    expect(r.err).toMatch(/^ERROR: refusing to submit recONECARDJOB0001: Kevin approved this task \(Approved as-is\) at .+, after this run read its queue at/);
    expect(r.err).toContain('carry out what he approved');
    expect(r.err).toContain('Never resubmit approved work');
    expect(r.writes).toEqual([]);
  });

  it('read from the run folder too, when the run has no AGENT_RUN_QUEUE (the 09:00 slot writes queue2.json beside its work)', () => {
    const r = submit({ queueAtH: -0.55, approvedAtH: -0.3, where: 'folder' });
    expect(r.err).toContain('Kevin approved this task (Approved as-is)');
    expect(r.err).toContain('queue2.json');
    expect(r.writes).toEqual([]);
  });

  it('CONTROL: a run that read its queue AFTER the approval is not touched by this rule', () => {
    const r = submit({ queueAtH: -0.1, approvedAtH: -0.3 });
    expect(r.err).not.toContain('Kevin approved this task');
    expect(r.err).toContain('no FROM address');   // a LATER gate: it got past this rule (the fixture has no FROM on purpose)
  });

  it('CONTROL: changes requested is not an approval, so this rule leaves it to the redo receipt', () => {
    const r = submit({ queueAtH: -0.55, approvedAtH: -0.3, outcome: 'Changes requested' });
    expect(r.err).not.toContain('Kevin approved this task');
    expect(r.err).toContain('no FROM address');   // a LATER gate: it got past this rule (the fixture has no FROM on purpose)
  });
});

describe('what the robots may not type', () => {
  it('annotate refuses a typed MUST LAND line: only verify sends a task back', () => {
    const script = `
import importlib.util, types, io, contextlib
spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
m.get_task = lambda i: {"id": i, "fields": {}}
m.patch_task = lambda *a, **k: (_ for _ in ()).throw(AssertionError("wrote"))
try:
    with contextlib.redirect_stdout(io.StringIO()):
        m.cmd_annotate(types.SimpleNamespace(task='recX', note='[01 Dec 2026 09:00 — agent-dispatch] MUST LAND (once): already sent back'))
    print('@@@accepted')
except SystemExit as e:
    print('@@@' + str(e))
`;
    const raw = execFileSync('python3', ['-c', script], { encoding: 'utf8' });
    expect(raw.slice(raw.indexOf('@@@') + 3)).toContain('a must-land line');
  });
});
