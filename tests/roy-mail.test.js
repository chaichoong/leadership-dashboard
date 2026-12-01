// ROY'S EMAILED REPLIES REACH THE TASK EACH ONE ANSWERS (Kevin, 1 Dec 2026).
//
// From 6 Oct 2026 Roy answered his task emails from his own Gmail and nothing wrote his words onto the
// task. Measured 1 Dec: 28 replies since 29 Oct; a roof repair he called done on 6 and 10 Nov was chased
// on 11, 18 and 24 Nov. scripts/roy_mail.py says what a reply is; roy-assistant.py replies writes it.
//
// Drives the REAL code with a fake Gmail and a fake Airtable: nothing real is read, written or sent.
// Every name, address and message is invented.
//
// Back-tested by breaking each rule and watching its case fail:
//   * has_line() always False                 -> "a reply is added once" fails
//   * says_done() matching anywhere           -> the "not done" readings fail
//   * the fresh-days check removed            -> "an old done is written down, never acted on" fails
//   * REPLIES_OWN_LANES emptied               -> "a lane with its own robot is never closed here" fails
//   * the certificate check removed           -> "a certificate still owed keeps the task open" fails
//   * the scope check removed                 -> "a task that is no longer his is left alone" fails
//   * the Approval check removed              -> "a card in Kevin's queue is left until he answers" fails
//   * the blank-Notes stop removed            -> "a task that reads with blank Notes is left" fails
//   * task-manager's note reader not extended -> "his email resets the chasing clock" fails
//   * rent_new_tenant's reader not extended   -> "the rent check reads his emailed yes" fails
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = resolve(ROOT, 'scripts');

function py(code) {
  const state = mkdtempSync(join(tmpdir(), 'roy-mail-'));
  const script = `
import importlib.util, json, sys, argparse, io, contextlib, os
from datetime import datetime, timedelta, timezone
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
def _no_network(*a, **k): raise RuntimeError("network blocked in this test")
import urllib.request; urllib.request.urlopen = _no_network
def load(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(${JSON.stringify(SCRIPTS)}, file))
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m
import roy_mail
${code}
print("RESULT " + json.dumps(out, default=str))
`;
  const stdout = execFileSync('python3', ['-c', script], { encoding: 'utf8', env: { ...process.env, ROY_ASSISTANT_STATE_DIR: state } });
  return JSON.parse(stdout.split('\n').find((l) => l.startsWith('RESULT ')).slice(7));
}

const FAKE = `
ra = load("ra", "roy-assistant.py")
ad = ra.mod("ad"); AF = ad.AF
NOW = datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc)
ra.now_utc = lambda: NOW
def msg(mid, ref, words, days=0, frm=None, irt="<a@b>"):
    h = {"from": frm or "Roy <%s>" % ad.ROY_EMAIL, "to": "info@agilelets.co.uk", "subject": "Re: Assistant: a task is yours - X"}
    if irt: h["in-reply-to"] = irt
    return {"id": mid, "internalDate": str(int((NOW - timedelta(days=days)).timestamp() * 1000)), "headers": h,
            "body": words + "\\r\\n\\r\\nKind regards\\r\\n\\r\\nRoy\\r\\n\\r\\nOn Mon, 2 Nov 2026 at 14:03, <info@agilelets.co.uk> wrote:\\r\\n> TASK: X\\r\\n> Ref: " + ref}
def T(n): return "recTASK%010d" % n
def task(name, status="Today", notes="[1 Nov 2026 — agent-dispatch] Handed over", mine=True, desc=""):
    return {AF["name"]: name, AF["status"]: {"name": status}, AF["notes"]: notes, AF["description"]: desc,
            AF["teamMember"]: [ad.ROY_REC_ID] if mine else ["recSOMEONEELSE001"]}
def run(tasks, msgs, dry=False, days=14, owe=None):
    patched = []
    ra.list_replies = lambda d: (msgs, False)
    ra.airtable_all = lambda table, formula, fields=None: [{"id": i, "fields": dict(f)} for i, f in tasks.items() if i in formula]
    def patch(method, path, payload=None, params=None):
        tid = path.split("/")[1]; tasks[tid].update(payload["fields"]); patched.append([tid, payload["fields"]]); return {}
    ra.airtable = patch
    ad.task_fields_owe_certificate = lambda tid, f: (owe or {}).get(tid, "")
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = ra.cmd_replies(argparse.Namespace(dry_run=dry, days=days))
    return {"rc": rc, "out": json.loads(buf.getvalue()), "patched": patched}
def short(p): return [[t, f.get(AF["status"]), f[AF["notes"]].split("\\n\\n")[-1]] for t, f in p]
out = {}
`;

describe('roy-assistant.py replies', () => {
  const r = py(`${FAKE}
tasks = {T(1): task("MAINTENANCE: 9 Example Road - gutter"), T(2): task("MAINTENANCE: 9 Example Road - tap"),
         T(3): task("MAINTENANCE: 9 Example Road - door"), T(4): task("TENANT VIEWINGS: Exampletown people to call"),
         T(5): task("COMPLIANCE: gas record 9 Example Road"), T(6): task("MAINTENANCE: given to someone else", mine=False),
         T(7): task("MAINTENANCE: in the queue", status="Approval"), T(8): task("MAINTENANCE: blank", notes=""),
         T(9): task("MAINTENANCE: finished already", status="Completed")}
msgs = [msg("m1", T(1), "Job completed"), msg("m2", T(2), "Please go ahead with the plumber"), msg("m3", T(3), "Repaired. Job completed", days=10),
        msg("m4", T(4), "Done"), msg("m5", T(5), "All done, thanks"), msg("m6", T(6), "Job completed"), msg("m7", T(7), "Job completed"),
        msg("m8", T(8), "Job completed"), msg("m9", T(9), "Done"), msg("mX", T(1), "Job completed", frm="Someone <x@example.com>"),
        msg("mY", T(2), "Job completed", irt="")]
a = run(tasks, msgs, owe={T(5): "a certificate on it is not filed"})
out["patched"] = short(a["patched"]); out["res"] = a["out"]; out["rc"] = a["rc"]
b = run(tasks, msgs, owe={T(5): "a certificate on it is not filed"})
out["again"] = [x[0] for x in b["patched"]]
# Airtable is the record: with the state file lost, a reply already on the task is still added once.
ra.write_state({})
c = run(tasks, msgs, owe={T(5): "x"}); out["stateLost"] = [x[0] for x in c["patched"]]
# Kevin answers his card: the reply is added on the next tick, and the blank Notes once it reads.
tasks[T(7)][AF["status"]] = {"name": "Today"}; tasks[T(8)][AF["notes"]] = "[1 Nov 2026 — x] here"
d = run(tasks, msgs); out["later"] = short(d["patched"]); out["laterRc"] = d["rc"]
two = {T(1): task("MAINTENANCE: two replies")}
ra.write_state({})
e = run(two, [msg("a1", T(1), "On it tomorrow", days=2), msg("a2", T(1), "Job completed", days=1)])
out["two"] = two[T(1)][AF["notes"]].split("\\n\\n")[1:]; out["twoStatus"] = two[T(1)][AF["status"]]
ra.write_state({})
f = run({T(1): task("MAINTENANCE: dry")}, [msg("z1", T(1), "Job completed")], dry=True); out["dry"] = [f["patched"], f["out"]["noted"]]
out["private"] = run({T(1): task("INBOUND: a letter", desc="restraint order")}, [msg("p1", T(1), "Done")])["patched"]
`);
  const by = Object.fromEntries(r.patched.map(([t, s, n]) => [Number(t.slice(-3)), [s ?? null, n]]));
  it('his words land on the task with the date and the message id, and a fresh "done" closes it', () => {
    expect(by[1]).toEqual(['Completed', '[1 Dec 2026 10:00 Roy Lavin by email, m1] Job completed']);
    expect(by[2]).toEqual([null, '[1 Dec 2026 10:00 Roy Lavin by email, m2] Please go ahead with the plumber']);
  });
  it('an old done is written down, never acted on', () => {
    expect(by[3]).toEqual([null, '[21 Nov 2026 10:00 Roy Lavin by email, m3] Repaired. Job completed']);
  });
  it('a lane with its own robot is never closed here', () => {
    expect(by[4][0]).toBeNull();
    expect(by[4][1]).toMatch(/m4\] Done$/);
  });
  it('a certificate still owed keeps the task open, and says so', () => {
    expect(by[5][0]).toBeNull();
    expect(JSON.stringify(r.res.left)).toMatch(/certificate on it is not filed/);
  });
  it('a task that is no longer his is left alone', () => expect(by[6]).toBeUndefined());
  it("a card in Kevin's queue is left until he answers, then added", () => {
    expect(by[7]).toBeUndefined();
    expect(r.later.map((x) => Number(x[0].slice(-3))).sort()).toEqual([7, 8]);
  });
  it('a task that reads with blank Notes is left, and the run says so', () => {
    expect(by[8]).toBeUndefined();
    expect(r.rc).toBe(1);
    expect(r.res.errors.join()).toMatch(/blank Notes/);
    expect(r.laterRc).toBe(0);
  });
  it('a completed task keeps its status and still gets his words', () => expect(by[9]).toEqual([null, '[1 Dec 2026 10:00 Roy Lavin by email, m9] Done']));
  it('mail from anyone else, or not a reply to us, is never written', () => expect(r.res.noted).toHaveLength(6));
  it('a reply is added once, even when the state file is lost', () => {
    expect(r.again).toEqual([]);
    expect(r.stateLost).toEqual([]);
  });
  it('two replies on one task are both kept, oldest first', () => {
    expect(r.two).toEqual(['[29 Nov 2026 10:00 Roy Lavin by email, a1] On it tomorrow', '[30 Nov 2026 10:00 Roy Lavin by email, a2] Job completed']);
    expect(r.twoStatus).toBe('Completed');
  });
  it('a dry run writes nothing; a private matter is never written', () => {
    expect(r.dry[0]).toEqual([]);
    expect(r.dry[1][0].closes).toBe(true);
    expect(r.private).toEqual([]);
  });
});

describe('what "done" means', () => {
  const yes = ['Done', 'Job completed', 'Repaired. Job completed', 'These jobs have been completed', 'Job has been completed', 'Tasks completed',
    'Task completed', 'All done, thanks', 'completed.', 'The work is now finished', 'Done. Thanks'];
  const no = ['Not done', 'Job not completed yet', 'Will be done tomorrow', 'Done? What property is this for', 'Done but the tap still leaks',
    'Please get this done', 'No further action. I am discussing this with Sam', 'Is this done', 'Please proceed', 'Half done', 'Nearly finished',
    'Done - see attached. This was sent by email last Friday', 'What property is this for', 'I have done half of the work'];
  const r = py(`out = {k: roy_mail.says_done(k) for k in json.loads(${JSON.stringify(JSON.stringify([...yes, ...no]))})}`);
  it.each(yes)('"%s" is done', (w) => expect(r[w]).toBe(true));
  it.each(no)('"%s" is not', (w) => expect(r[w]).toBe(false));
});

describe('every reader of his words reads his email', () => {
  const r = py(`out = {}
line = roy_mail.line("abc123", datetime(2026, 11, 28, 9, 5, tzinfo=timezone.utc), "Yes, verified")
notes = "[1 Nov 2026 — agent-dispatch] Handed over to Roy Lavin (x)\\n\\n" + line
out["line"] = line
tm = load("tm", "task-manager.py"); out["tm"] = tm.roy_note_stamp(notes)
rn = load("rn", "rent_new_tenant.py"); out["rn"] = [w for _, w in rn.roy_lines(notes)]
tl = load("tl", "tenant-leads.py"); out["tl"] = [w for _, _, w in tl.roy_lines(notes)]
`);
  it('his email resets the chasing clock', () => expect(r.tm).toMatch(/^2026-11-28/));
  it('the rent check reads his emailed yes', () => expect(r.rn).toEqual(['Yes, verified']));
  it('the tenant chain reads it', () => expect(r.tl).toEqual(['Yes, verified']));
});

describe('the ten-minute job runs it', () => {
  it('roy-assistant-run.sh calls replies and fails loudly when it fails', () => {
    const sh = readFileSync(join(SCRIPTS, 'roy-assistant-run.sh'), 'utf8');
    expect(sh).toMatch(/"\$PY" replies > /);
    expect(sh).toMatch(/note_broken "REPLIES FAILED"/);
  });
});
