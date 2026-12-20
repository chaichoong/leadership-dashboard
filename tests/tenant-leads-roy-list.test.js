// Roy's daily list of room enquiries (Kevin, 20 Nov 2026, approved build recCigVR9IC5dh1Sh):
// scripts/tenant-leads.py roy_list / do_roy_list / record.
//
// These drive the REAL functions with fixture records shaped as Airtable returns them
// (returnFieldsByFieldId, selects as strings). No test reaches a real sender or Airtable:
// the Writer's send, seen-file and lead writes are replaced, and the module's api() raises.
//
// Back-tested 13 Dec 2026 against origin/main: roy_list, record and the roy-list step do not exist
// there, and fetch_all read `d.get("records", [])`, so every case below fails on main.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = path.join(root, 'scripts');

const HARNESS = `
import importlib.util, json, sys, os, re, argparse, tempfile
from datetime import date, timedelta
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
spec = importlib.util.spec_from_file_location("tl", os.path.join(${JSON.stringify(SCRIPTS)}, "tenant-leads.py"))
tl = importlib.util.module_from_spec(spec); spec.loader.exec_module(tl)
L = tl.L
DAY = date(2026, 12, 13)
def _no_api(*a, **k): raise AssertionError("a test reached Airtable")
tl.api = _no_api
tmp = tempfile.mkdtemp()
tl.ROY_LIST_SEEN = os.path.join(tmp, "seen.json")
def lead(rid, name, stage="New", created="2026-12-01T09:00:00.000Z", **f):
    fields = {L["name"]: name, L["stage"]: stage}
    for k, v in f.items():
        fields[L[k]] = v
    return {"id": rid, "createdTime": created, "fields": fields}
class FakeWriter(tl.Writer):
    def __init__(self, fail_send=False):
        super().__init__(False)
        self.sent, self.fail_send, self.created, self.updated = [], fail_send, [], []
    def roy_list(self, key, subject, body):
        if self.fail_send:
            raise RuntimeError("worker down")
        self.sent.append({"key": key, "subject": subject, "body": body})
    def create_lead(self, fields):
        self.created.append(fields); return "recNEW"
    def update_lead(self, rid, fields, notes_seen):
        self.updated.append({"id": rid, "fields": fields})
    def patch_leads(self, rows):
        self.plan.append({"patch": rows})
def base_data(leads, tenants=None):
    return {"leads": leads, "tenants": tenants or [], "units": [], "tenancies": [], "props": [], "levers": [],
            "tasks": [], "moves": [], "refs": [], "optouts": [], "docs": [], "linkLive": False}
def step_failures(failures):
    # The fixture has no let unit, so the openings read always fails here: that also proves the list
    # still goes on a day the openings read failed.
    return [x for x in failures if not x.startswith("openings:")]
def seen_file():
    try:
        return json.load(open(tl.ROY_LIST_SEEN))
    except FileNotFoundError:
        return None
def args(**k):
    base = dict(name=None, phone=None, email=None, dob=None, uc=None, uc_day=None, heard=None,
                referred_by=None, note=None, task=None, lead=None, new=False, stage=None, dry_run=False)
    base.update(k); return argparse.Namespace(**base)
`;

function py(body) {
    const out = execFileSync('python3', ['-c', HARNESS + body], { encoding: 'utf8' });
    return JSON.parse(out.trim().split('\n').pop());
}

describe("Roy's daily enquiry list", () => {
    it('a normal day: new first, the seven details, blanks say not given, the wrong people never appear', () => {
        const r = py(`
leads = [
    lead("recNEW1", "Ann New", created="2026-12-12T09:00:00.000Z", dob="1990-01-19", uc="Yes", ucDay=4,
         phone="07111111111", email="ann@example.com", heard="Referrer", referredName="Probation West Suffolk"),
    lead("recOLD1", "Bob Old", stage="With Roy", created="2026-11-20T09:00:00.000Z"),
    lead("recPAST", "Past Person", stage="New", legacyRef="R12"),
    lead("recNOTS", "Not Suitable", stage="Not suitable"),
    lead("recWAIT", "Young One", stage="Waiting to turn 35"),
]
subject, body, new, waiting = tl.roy_list(leads, {"listed": ["recOLD1"]}, DAY)
print(json.dumps({"subject": subject, "body": body, "new": new, "waiting": waiting}))
`);
        expect(r.subject).toBe('Room enquiries: 13 Dec 2026 (1 new, 1 waiting)');
        expect(r.new).toEqual(['recNEW1']);
        expect(r.waiting).toEqual(['recOLD1']);
        const [newPart, waitPart] = r.body.split('STILL WAITING');
        expect(newPart).toContain("NEW SINCE YESTERDAY'S LIST");
        expect(newPart).toContain('1. Ann New');
        expect(newPart).toContain('- 35 or over: yes (36)');
        expect(newPart).toContain('- Universal Credit claim: yes');
        expect(newPart).toContain('- Mobile: 07111111111');
        expect(newPart).toContain('- Date of birth: 19 January 1990');
        expect(newPart).toContain('- Email: ann@example.com');
        expect(newPart).toContain('- UC payment day: the 4th');
        expect(newPart).toContain('- Came from: Referrer, Probation West Suffolk, recorded 12 Dec 2026');
        expect(waitPart).toContain('1. Bob Old');
        expect(waitPart).toContain('- 35 or over: not given');
        expect(waitPart).toContain('- UC payment day: not given');
        for (const who of ['Past Person', 'Not Suitable', 'Young One']) expect(r.body).not.toContain(who);
        expect(r.body).toMatch(/^Hi Roy,/);
        expect(r.body).toContain('Agile Lets (sent automatically every morning)');
    });

    it('never carries Notes or Screening Notes', () => {
        const r = py(`
leads = [lead("recA", "Ann", notes="PRIVATE NOTE", screening="PRIVATE SCREEN")]
s, body, n, w = tl.roy_list(leads, {"listed": []}, DAY)
print(json.dumps({"body": body}))
`);
        expect(r.body).not.toContain('PRIVATE');
    });

    it('nobody new, and nobody at all: the empty lines show and the email still goes', () => {
        const r = py(`
w = FakeWriter()
json.dump({"listed": ["recA", "recB"], "lastSent": "2026-12-12"}, open(tl.ROY_LIST_SEEN, "w"))
opens, notes, failures = tl.run(base_data([lead("recA", "Ann"), lead("recB", "Bob", stage="Qualified")]), DAY, w, only="roy-list")
failures = step_failures(failures)
w2 = FakeWriter()
o2, n2, f2 = tl.run(base_data([]), DAY, w2, only="roy-list")
print(json.dumps({"sent": w.sent, "failures": failures, "sent2": w2.sent, "f2": f2}))
`);
        expect(r.failures).toEqual([]);
        expect(r.sent[0].subject).toBe('Room enquiries: 13 Dec 2026 (0 new, 2 waiting)');
        expect(r.sent[0].body).toContain("Nobody new since yesterday's list.");
        expect(r.sent[0].key).toBe('roy-list:2026-12-13');
        expect(r.sent2).toHaveLength(1);
        expect(r.sent2[0].body).toContain("Nobody new since yesterday's list.");
        expect(r.sent2[0].body).toContain('Nobody else is waiting.');
    });

    it('the first run calls nobody new and writes the seen file after the send', () => {
        const r = py(`
w = FakeWriter()
before = seen_file()
o, notes, failures = tl.run(base_data([lead("recA", "Ann"), lead("recB", "Bob")]), DAY, w, only="roy-list")
print(json.dumps({"before": before, "sent": w.sent, "after": seen_file(), "notes": notes}))
`);
        expect(r.before).toBe(null);
        expect(r.sent[0].subject).toBe('Room enquiries: 13 Dec 2026 (0 new, 2 waiting)');
        expect(r.sent[0].body).toContain('This is the first daily list.');
        expect(r.after.listed).toEqual(['recA', 'recB']);
        expect(r.after.lastSent).toBe('2026-12-13');
        expect(r.notes[0]).toBe('roy-list: list sent to Roy: 0 new, 2 waiting');
    });

    it('an unreadable seen file fails the step, sends nothing and leaves the file', () => {
        const r = py(`
open(tl.ROY_LIST_SEEN, "w").write("{not json")
w = FakeWriter()
o, notes, failures = tl.run(base_data([lead("recA", "Ann")]), DAY, w, only="roy-list")
print(json.dumps({"sent": w.sent, "failures": step_failures(failures), "file": open(tl.ROY_LIST_SEEN).read()}))
`);
        expect(r.sent).toEqual([]);
        expect(r.failures[0]).toMatch(/roy-list: Roy's list seen-file is unreadable/);
        expect(r.file).toBe('{not json');
    });

    it('a send that raises leaves the seen file unchanged', () => {
        const r = py(`
json.dump({"listed": ["recA"], "lastSent": "2026-12-12"}, open(tl.ROY_LIST_SEEN, "w"))
w = FakeWriter(fail_send=True)
o, notes, failures = tl.run(base_data([lead("recA", "Ann"), lead("recB", "Bob")]), DAY, w, only="roy-list")
print(json.dumps({"failures": step_failures(failures), "after": seen_file()}))
`);
        expect(r.failures[0]).toMatch(/worker down/);
        expect(r.after).toEqual({ listed: ['recA'], lastSent: '2026-12-12' });
    });

    it('a broken read stops before any list: under 100 leads, or a reply with no records key', () => {
        const r = py(`
out = {}
tl.fetch_all = lambda table, params=None: [lead("rec%d" % i, "P") for i in range(5 if table == tl.T_LEADS else 30)]
called = []
real = tl.roy_list
tl.roy_list = lambda *a: called.append(1) or real(*a)
try:
    tl.load(DAY); out["load"] = "no raise"
except RuntimeError as e:
    out["load"] = str(e)
spec2 = importlib.util.spec_from_file_location("tl2", os.path.join(${JSON.stringify(SCRIPTS)}, "tenant-leads.py"))
tl2 = importlib.util.module_from_spec(spec2); spec2.loader.exec_module(tl2)
tl2.api = lambda *a, **k: {"error": {"type": "INVALID_PERMISSIONS"}}
try:
    tl2.fetch_all("tblX"); out["fetch"] = "no raise"
except RuntimeError as e:
    out["fetch"] = str(e)
out["called"] = len(called)
print(json.dumps(out))
`);
        expect(r.load).toMatch(/control failed: leads read returned 5 rows/);
        expect(r.fetch).toMatch(/returned no records list/);
        expect(r.called).toBe(0);
    });

    it('record never PATCHes a lead when the read-back is an error reply (sent back on PR #1112)', () => {
        const r = py(`
calls = []
def fake_api(method, table, body=None, params=None):
    calls.append(method)
    if method == "GET":
        return {"error": {"type": "INVALID_PERMISSIONS"}}
    return {"records": [{"id": "recX"}]}
tl.api = fake_api
out = {}
try:
    tl.Writer(False).update_lead("recLEAD0000000001", {L["phone"]: "07000000000"}, "")
    out["raised"] = ""
except RuntimeError as e:
    out["raised"] = str(e)
out["calls"] = calls
print(json.dumps(out))
`);
        expect(r.raised).toMatch(/read-back returned no fields/);
        expect(r.calls).toEqual(['GET']);
    });

    it('screening never touches an Email enquiry; convert moves one who became a tenant', () => {
        const r = py(`
ee = lead("recE", "Email Person", stage=tl.EMAIL_ENQUIRY, phone="07222222222", created="2026-12-01T09:00:00.000Z")
tenant = {"id": "recT", "createdTime": "2026-12-10T09:00:00.000Z",
          "fields": {tl.TN["status"]: "Active", tl.TN["phone"]: "07222222222", tl.TN["name"]: "Email Person"}}
w = FakeWriter()
o, n, f = tl.run(base_data([ee]), DAY, w, only="screen")
screened = [p for p in w.plan if isinstance(p, dict)]
w2 = FakeWriter()
o2, n2, f2 = tl.run(base_data([ee], [tenant]), DAY, w2, only="convert")
conv = [p for p in w2.plan if isinstance(p, dict)]
print(json.dumps({"screened": screened, "sf": step_failures(f), "conv": conv, "cf": step_failures(f2)}))
`);
        expect(r.sf).toEqual([]);
        expect(r.screened.flatMap((p) => p.patch)).toEqual([]);
        expect(r.cf).toEqual([]);
        const rows = r.conv.flatMap((p) => p.patch);
        expect(rows).toHaveLength(1);
        expect(rows[0].id).toBe('recE');
        expect(Object.values(rows[0].fields)).toContain('Became tenant');
    });
});

describe('tenant-leads.py record', () => {
    it('creates an Email enquiry with consent unticked and Turns 35 On set', () => {
        const r = py(`
w = FakeWriter()
res, code = tl.record(args(name="Cara New", phone="07333333333", dob="1985-03-02", uc="Yes", uc_day=9,
                           referred_by="Jo, Probation", note="Probation referral", task="recTASK"), [], w, DAY)
print(json.dumps({"res": res, "code": code, "created": w.created}))
`);
        expect(r.code).toBe(0);
        expect(r.res.action).toBe('created');
        const f = r.created[0];
        expect(f.fldRpqg93nUnBZLZy).toBe('Email enquiry');
        expect(f.fldgPJTwp4f1vc3b3).toBe(false);
        expect(f.fldem8X4u7sUEYxHg).toBe('2020-03-02');
        expect(f.fldjPyZN3Wq5NaagM).toBe('Referrer');
        expect(f.fldNrcTc2a6VoiK9J).toBe(9);
        expect(f.fld4jJYvUceieZfi3).toBe('[13 Dec 2026 — record] Probation referral (task recTASK)');
    });

    it('a phone match fills blanks only and keeps a differing value', () => {
        const r = py(`
have = lead("recH", "Dan Have", phone="07444444444", email="dan@old.example", notes="older line")
w = FakeWriter()
res, code = tl.record(args(name="Dan Have", phone="07444 444444", email="dan@new.example", uc="Applying"),
                      [have] + [lead("rec%d" % i, "X%d" % i) for i in range(3)], w, DAY)
print(json.dumps({"res": res, "code": code, "updated": w.updated}))
`);
        expect(r.code).toBe(0);
        expect(r.res.action).toBe('updated');
        expect(r.res.lead).toBe('recH');
        const f = r.updated[0].fields;
        expect(f.fldbogVkalbOYL3Bc).toBe('Applying');
        expect(f.fldKwSkfjnLNfUppM).toBeUndefined();
        expect(r.res.kept.join(' ')).toMatch(/email: kept 'dan@old.example', given 'dan@new.example'/);
        expect(f.fld4jJYvUceieZfi3).toMatch(/^older line\n\[13 Dec 2026 — record\]/);
    });

    it('refuses a name-only match, two matching leads, and a stage outside the five', () => {
        const r = py(`
a = lead("recA", "Eve Same", phone="07555555555")
b = lead("recB", "Other", email="eve@example.com")
w = FakeWriter()
name_only = tl.record(args(name="Eve  same"), [a], w, DAY)
two = tl.record(args(name="Eve", phone="07555555555", email="eve@example.com"), [a, b], w, DAY)
stage = tl.record(args(lead="recA", stage="Qualified"), [a], w, DAY)
ok = tl.record(args(lead="recA", stage="Not looking"), [a], w, DAY)
print(json.dumps({"name_only": name_only, "two": two, "stage": stage, "ok": ok, "created": w.created}))
`);
        expect(r.name_only[1]).toBe(2);
        expect(r.name_only[0].why).toBe('possible same person as recA: rerun with --lead recA or --new');
        expect(r.two[1]).toBe(2);
        expect(r.two[0].why).toMatch(/two different leads match: recA and recB/);
        expect(r.stage[1]).toBe(2);
        expect(r.stage[0].why).toMatch(/--stage may only be one of/);
        expect(r.ok[0].action).toBe('updated');
        expect(r.created).toEqual([]);
    });
});
