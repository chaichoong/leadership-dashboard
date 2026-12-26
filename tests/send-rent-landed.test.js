// THE RENT IS READ AGAIN AT THE SEND (Kevin, 16 Nov 2026; cash-flow-voids lesson of 30 Oct 2026: a chase
// reached a tenant for rent Kevin had already seen arrive). agent-dispatch.py refuses a RENT LATE card when
// the bank shows the cycle's rent at SUBMIT; Kevin approves later, and the rent often lands in between. The
// email door and the text door now read the bank again, through the same rent_landed_state the card used,
// and refuse to send a chase whose rent has landed. These drive the REAL send scripts with Airtable and the
// worker stubbed: every network door raises, no test can send anything, and every id, name and number is
// invented.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = path.join(root, 'scripts');

const HARNESS = `
import importlib.util, json, sys, os, io, contextlib, tempfile, argparse, socket, urllib.request, urllib.parse
from datetime import date, timedelta
def boom(*a, **k): raise RuntimeError("network call in a test")
urllib.request.urlopen = boom
socket.socket.connect = boom
socket.create_connection = boom
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
def load_mod(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(${JSON.stringify(SCRIPTS)}, file))
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m
SE = load_mod("se_rent", "send-" + "email.py")
ST = load_mod("st_rent", "send-" + "text.py")
AD = SE.dispatch_module()
import agent_email_format as aef
aef.TRIAL_ENDED["rec7aHLK1Q8fMLRXH"] = "2026-10-05T11:44:00Z"
aef.TRIAL_AGENTS.pop("rec7aHLK1Q8fMLRXH", None)
SCRATCH = tempfile.mkdtemp()
SE.SENT_LEDGER = os.path.join(SCRATCH, "sent-email.jsonl"); SE.STATE_DIR = SCRATCH
ST.STATE_DIR = SCRATCH; ST.LEDGER = os.path.join(SCRATCH, "sent-text.jsonl"); ST.SWITCH = os.path.join(SCRATCH, "on")
open(ST.SWITCH, "w").close()
ST.send_email_module = lambda: SE
SE.load_approved.__globals__["approval_evidence_problem"] = lambda f, created: ""
ST.approval_evidence_problem = lambda f, created: ""
AF = SE.AF
TENANCY = "recTenancyLandAaa"
OWED = (date.today() - timedelta(days=6)).isoformat()
NAME = "RENT LATE: Unit 9 - 1 Example Road, rent due (reminder)"
OUTPUT = ("TEXT TO: 07700 900123\\nTEXT: Hello Sam, your rent has not reached us yet. Please pay or reply. Roy, Agile Lets\\n"
          "TO: sam@example.com\\nFROM: info@agilelets.co.uk\\nSUBJECT: Your rent at 1 Example Road\\n---\\nHello Sam,\\n\\n"
          "Your rent has not reached us.\\n\\nKind regards\\nRoy Lavin\\nAgile Lets\\n\\n"
          "**Carrying this out will involve:** an email and a text to the tenant.")
def fields(name=NAME):
    return {AF["name"]: name, AF["agentOutput"]: OUTPUT, AF["taskType"]: {"name": "Correspondence"},
            AF["status"]: {"name": "Today"}, AF["approvalOutcome"]: {"name": "Approved as-is"},
            AF["approvedAt"]: "2026-11-10T13:00:00.000Z", AF["notes"]: "RENT CHECK KEY: %s:%s:1" % (TENANCY, OWED),
            AF["sentForApprovalBy"]: ["rec7aHLK1Q8fMLRXH"], AF["teamMember"]: ["rec7aHLK1Q8fMLRXH"],
            AF["tenants"] if "tenants" in AF else ST.AF["tenants"]: ["recTenantRentAaaa"], aef.TASK_TENANCIES: [TENANCY]}
BANK, READS, SENT = [], [], []
STATE = {"bankFails": False, "rent": 500.0, "tenancyFound": True}
def rows_for(url):
    q = urllib.parse.unquote(url)
    if AD.TENANCIES_TABLE in q and AD.RENT_FIELD in q:
        READS.append("rent")
        if not STATE["tenancyFound"]:
            return {"records": []}
        return {"records": [{"id": TENANCY, "fields": {AD.RENT_FIELD: STATE["rent"], AD.RENT_DUE_DAY_FIELD: int(OWED[8:10])}}]}
    if AD.TRANSACTIONS_TABLE in q:
        READS.append("bank")
        if STATE["bankFails"]:
            return {"error": {"type": "SERVER_ERROR"}}
        return {"records": [{"id": b["id"], "fields": {AD.TX_FIELDS["date"]: b["date"], AD.TX_FIELDS["amount"]: b["amount"],
                                                       AD.TX_FIELDS["name"]: "BANK CREDIT", AD.TX_TENANCY_FIELD: [TENANCY]}}
                            for b in BANK]}
    return None
def api(method, url, payload=None):
    r = rows_for(url)
    if r is not None: return r
    if url.endswith("/comments") or method == "PATCH": return {}
    raise RuntimeError("no fixture for " + method + " " + url[:80])
SE.api = api
SE.get_task = lambda tid: {"id": tid, "createdTime": "2026-11-09T12:00:00.000Z", "fields": CARD}
SE.worker_call = lambda url, payload=None: SENT.append(payload.get("to")) or {"id": "msg-1", "threadId": "t-1"}
CARD = fields()
def st_airtable(method, p, payload=None):
    if p.startswith(ST.TENANTS + "/"):
        return {"id": "recTenantRentAaaa", "fields": {ST.TENANT_PHONE: "+44 7700 900123"}}
    if method == "PATCH" or p.endswith("/comments"): return {}
    return {"id": "recRentCardAaaaa1", "createdTime": "2026-11-09T12:00:00.000Z", "fields": CARD}
ST.airtable = st_airtable
def run(which, dry=False):
    READS.clear(); SENT.clear()
    for f in (SE.SENT_LEDGER, ST.LEDGER):
        if os.path.exists(f): os.remove(f)
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
            if which == "email":
                SE.cmd_send(argparse.Namespace(task="recRentCardAaaaa1", dry_run=dry, rule=None))
            else:
                ST.cmd_send(argparse.Namespace(task="recRentCardAaaaa1", dry_run=dry))
        out = buf.getvalue().strip()
        return {"refused": None, "sent": list(SENT), "reads": list(READS), "out": json.loads(out[out.index("{"):]) if "{" in out else out}
    except SystemExit as e:
        return {"refused": str(e.code), "sent": list(SENT), "reads": list(READS), "out": buf.getvalue()}
`;

function py(body) {
  const out = execFileSync('python3', ['-c', HARNESS + body], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  return JSON.parse(out.trim().split('\n').pop());
}

describe('a late-rent message is refused at the send when the rent has landed since the card', () => {
  it('the email and the text both refuse, say what landed, and send nothing; with nothing landed both go', () => {
    const r = py(`
BANK[:] = [{"id": "recRentLineAaaaaa", "date": (date.today() - timedelta(days=1)).isoformat(), "amount": 500.0}]
landed = {"email": run("email"), "text": run("text")}
BANK[:] = []
clear = {"email": run("email"), "text": run("text")}
print(json.dumps({"landed": landed, "clear": clear}))`);
    for (const k of ['email', 'text']) {
      expect([k, r.landed[k].refused]).toEqual([k, expect.stringMatching(/the rent for the cycle due .* has arrived since the check ran: .*recRentLineAaaaaa/)]);
      expect(r.landed[k].refused).toMatch(/Nothing was sent/);
      expect(r.landed[k].refused).toMatch(/agent-dispatch\.py complete recRentCardAaaaa1 --evidence "rent arrived before the send/);
      expect([k, r.landed[k].sent]).toEqual([k, []]);
      expect([k, r.landed[k].reads]).toEqual([k, ['rent', 'bank']]);
      expect([k, r.clear[k].refused]).toEqual([k, null]);
      expect([k, r.clear[k].sent.length]).toEqual([k, 1]);
    }
  });

  it('a bank that cannot be read refuses as NOT CHECKED; part of the rent is still a chase; a dry run reports and sends nothing', () => {
    const r = py(`
STATE["bankFails"] = True
failed = run("email")
STATE["bankFails"] = False
BANK[:] = [{"id": "recPartLineAaaaaa", "date": (date.today() - timedelta(days=1)).isoformat(), "amount": 200.0}]
part = run("email")
BANK[:] = [{"id": "recRentLineAaaaaa", "date": (date.today() - timedelta(days=1)).isoformat(), "amount": 500.0}]
dry = run("email", dry=True)
print(json.dumps({"failed": [failed["refused"], failed["sent"]], "part": [part["refused"], len(part["sent"])],
                  "dry": [dry["refused"], dry["sent"], dry["out"].get("wouldSend"), dry["out"].get("rentLanded") or ""]}))`);
    expect(r.failed[0]).toMatch(/the bank could not be read again for this tenancy .*NOT CHECKED\. Nothing was sent/);
    expect(r.failed[1]).toEqual([]);
    expect(r.part).toEqual([null, 1]);
    expect(r.dry.slice(0, 3)).toEqual([null, [], false]);
    expect(r.dry[3]).toMatch(/has arrived since the check ran/);
  });

  it('a card the check cannot place is refused, never sent on a guess: no key line, no tenancy found, no rent on record', () => {
    const r = py(`
out = {}
CARD = dict(fields(), **{AF["notes"]: "no key line on this card"})
out["noKeyEmail"], out["noKeyText"] = run("email"), run("text")
CARD = fields()
STATE["tenancyFound"] = False
out["noTenancy"] = run("email")
STATE["tenancyFound"], STATE["rent"] = True, 0
out["noRent"], out["noRentText"] = run("email"), run("text")
print(json.dumps({k: [v["refused"], v["sent"], v["reads"]] for k, v in out.items()}))`);
    for (const k of ['noKeyEmail', 'noKeyText']) {
      expect([k, r[k][0]]).toEqual([k, expect.stringMatching(/a RENT LATE card with no RENT CHECK KEY line.*NOT CHECKED\. Nothing was sent/)]);
      expect([k, r[k][1], r[k][2]]).toEqual([k, [], []]);
    }
    expect(r.noTenancy[0]).toMatch(/the tenancy recTenancyLandAaa in its RENT CHECK KEY is not in the Tenancies table.*NOT CHECKED\. Nothing was sent/);
    expect(r.noTenancy.slice(1)).toEqual([[], ['rent']]);
    for (const k of ['noRent', 'noRentText']) {
      expect([k, r[k][0]]).toEqual([k, expect.stringMatching(/tenancy recTenancyLandAaa has no rent on its record.*NOT CHECKED\. Nothing was sent\. Put the rent on the tenancy record/)]);
      expect([k, r[k][1], r[k][2]]).toEqual([k, [], ['rent']]);
    }
  });

  // Finding 1355 (19 Nov 2026): a RENT ARREARS card, raised once the three chase stages were spent, could not
  // be texted at all, and the first fix (PR 981, closed) opened the text door with no bank re-check. Now it is
  // a rent chase card: its key is read like RENT LATE's, and a card with no key is refused with the line to add.
  it('a RENT ARREARS card is a rent chase: texted and emailed only on a fresh bank read, refused with no key', () => {
    const r = py(`
ARREARS = "RENT ARREARS: Unit 9 - 1 Example Road, rent unpaid after three chases"
# The key as agent-dispatch.py annotate writes it: a dated line in Notes, stage 4.
KEYED = "[19 Nov 2026 — agent] RENT CHECK KEY: %s:%s:4" % (TENANCY, OWED)
out = {}
CARD = dict(fields(ARREARS), **{AF["notes"]: KEYED})
BANK[:] = [{"id": "recRentLineAaaaaa", "date": (date.today() - timedelta(days=1)).isoformat(), "amount": 500.0}]
out["landedText"], out["landedEmail"] = run("text"), run("email")
BANK[:] = []
out["clearText"], out["clearEmail"] = run("text"), run("email")
CARD = dict(fields(ARREARS), **{AF["notes"]: "no key line on this card"})
out["noKeyText"], out["noKeyEmail"] = run("text"), run("email")
state = AD.rent_landed_state(ARREARS, "no key line", "")
print(json.dumps({"r": {k: [v["refused"], v["sent"], v["reads"]] for k, v in out.items()}, "state": state,
                  "lane": ARREARS.startswith(AD.RENT_LANE_PREFIXES)}))`);
    for (const k of ['landedText', 'landedEmail']) {
      expect([k, r.r[k][0]]).toEqual([k, expect.stringMatching(/£500\.00 has been paid to this tenancy since the rent due .* that this arrears card chases: .*recRentLineAaaaaa.*Nothing was sent/)]);
      expect([k, r.r[k][1], r.r[k][2]]).toEqual([k, [], ['rent', 'bank']]);
    }
    for (const k of ['clearText', 'clearEmail']) {
      expect([k, r.r[k][0], r.r[k][1].length, r.r[k][2]]).toEqual([k, null, 1, ['rent', 'bank']]);
    }
    for (const k of ['noKeyText', 'noKeyEmail']) {
      expect([k, r.r[k][0]]).toEqual([k, expect.stringMatching(/a RENT ARREARS card with no RENT CHECK KEY line.*NOT CHECKED\. Nothing was sent/)]);
      expect(r.r[k][0]).toMatch(/agent-dispatch\.py annotate recRentCardAaaaa1 --note "RENT CHECK KEY: <tenancy id>:<that rent's due date, YYYY-MM-DD>:4"/);
      expect([k, r.r[k][1], r.r[k][2]]).toEqual([k, [], []]);
    }
    expect(r.state).toEqual({ state: 'nokey' });
    // Its email is property mail like every rent lane card: from info@, signed Roy (Kevin's six rulings).
    expect(r.lane).toBe(true);
  });

  // The independent review of the first draft: an arrears card is sent long after the rent it chases fell due, so
  // the owed cycle's window had closed and a payment made yesterday went unseen; a hand-typed name ("Rent arrears:")
  // opened the text door through its key but skipped the bank; and a keyless card passed submit, only to be
  // refused at the send after Kevin approved it.
  it('an arrears key 50 days old still sees money paid yesterday; a hand-typed name with a key is read; submit refuses a keyless card', () => {
    const r = py(`
OLD = (date.today() - timedelta(days=50)).isoformat()
KEYED = "[19 Nov 2026 — agent] RENT CHECK KEY: %s:%s:4" % (TENANCY, OLD)
STATE["rent"] = 500.0
# The card was made yesterday: every rent due since OLD up to then is one it chases.
CREATED = [(date.today() - timedelta(days=1)).isoformat() + "T12:00:00.000Z"]
SE.get_task = lambda tid: {"id": tid, "createdTime": CREATED[0], "fields": CARD}
_st = ST.airtable
def _st2(method, p, payload=None):
    r = _st(method, p, payload)
    return dict(r, createdTime=CREATED[0]) if isinstance(r, dict) and r.get("id") == "recRentCardAaaaa1" else r
ST.airtable = _st2
out = {}
# 50 days back, two or three rents have fallen due since the keyed one: all of them are paid here.
BANK[:] = [{"id": "recLateLineAaaaaa", "date": (date.today() - timedelta(days=1)).isoformat(), "amount": 1500.0}]
CARD = dict(fields("RENT ARREARS: Unit 9 - 1 Example Road, unpaid after three chases"), **{AF["notes"]: KEYED})
out["oldText"], out["oldEmail"] = run("text"), run("email")
for i, nm in enumerate(["Rent arrears: Unit 9 - 1 Example Road", "RENT ARREARS - Unit 9 - 1 Example Road"]):
    CARD = dict(fields(nm), **{AF["notes"]: KEYED})
    out["typed%dText" % i], out["typed%dEmail" % i] = run("text"), run("email")
# Review round 2: this month's rent paid on time while the arrears stay unpaid is not the arrears paid.
BANK[:] = [{"id": "recThisMonthAaaaa", "date": (date.today() - timedelta(days=1)).isoformat(), "amount": 500.0}]
CARD = dict(fields("RENT ARREARS: Unit 9 - 1 Example Road, unpaid after three chases"), **{AF["notes"]: KEYED})
out["currentOnly"] = run("text")
# Review round 3: a rent that fell due AFTER the card was made is not one it chases. The key is one cycle before
# OWED (6 days ago), the card was made in between, and one rent has been paid: the arrears are paid.
d = int(OWED[8:10]); o = date.fromisoformat(OWED)
prev = (o.replace(day=1) - timedelta(days=1)); prev = prev.replace(day=min(d, prev.day))
CREATED[0] = (o - timedelta(days=3)).isoformat() + "T12:00:00.000Z"
BANK[:] = [{"id": "recArrearsPaidAaa", "date": (date.today() - timedelta(days=1)).isoformat(), "amount": 500.0}]
CARD = dict(fields("RENT ARREARS: Unit 9 - 1 Example Road"), **{AF["notes"]: "RENT CHECK KEY: %s:%s:4" % (TENANCY, prev.isoformat())})
out["laterRentText"], out["laterRentEmail"] = run("text"), run("email")
# Review round 4: the same card resubmitted after that rent fell due chases both, as submit weighed it then: one rent
# paid is not both paid, so it goes. Submit's own reading (as at today) agrees.
STAMP = "[%s 09:00 — agent-dispatch] SUBMITTED (round 2) as Correspondence" % (date.today() - timedelta(days=1)).strftime("%d %b %Y")
CARD = dict(CARD, **{AF["notes"]: CARD[AF["notes"]] + "\\n\\n" + STAMP})
out["resubmitted"] = run("text")
submitState = AD.rent_landed_state(CARD[AF["name"]], CARD[AF["notes"]], "", records=SE._rent_rows)["state"]
CREATED[0] = (date.today() - timedelta(days=1)).isoformat() + "T12:00:00.000Z"
BANK[:] = []
CARD = dict(fields("Rent arrears: Unit 9 - 1 Example Road"), **{AF["notes"]: KEYED})
out["typedClear"] = run("text")
AD.note_not_checked = lambda *a, **k: None
submit = AD.rent_paid_problem("RENT ARREARS: Unit 9 - 1 Example Road", "no key line", "")
print(json.dumps({"r": {k: [v["refused"], v["sent"], v["reads"]] for k, v in out.items()}, "submit": submit,
                  "submitState": submitState}))`);
    expect([r.r.resubmitted[0], r.r.resubmitted[1].length, r.submitState]).toEqual([null, 1, '']);
    for (const k of ['oldText', 'oldEmail', 'typed0Text', 'typed0Email', 'typed1Text', 'typed1Email']) {
      expect([k, r.r[k][0]]).toEqual([k, expect.stringMatching(/has been paid to this tenancy since the rent due .*recLateLineAaaaaa.*Nothing was sent/)]);
      expect([k, r.r[k][1], r.r[k][2]]).toEqual([k, [], ['rent', 'bank']]);
    }
    expect([r.r.typedClear[0], r.r.typedClear[1].length, r.r.typedClear[2]]).toEqual([null, 1, ['rent', 'bank']]);
    expect([r.r.currentOnly[0], r.r.currentOnly[1].length, r.r.currentOnly[2]]).toEqual([null, 1, ['rent', 'bank']]);
    for (const k of ['laterRentText', 'laterRentEmail']) {
      expect([k, r.r[k][0]]).toEqual([k, expect.stringMatching(/£500\.00 has been paid to this tenancy since the rent due .*recArrearsPaidAaa.*against £500\.00 of rent owed since then.*Nothing was sent/)]);
      expect([k, r.r[k][1]]).toEqual([k, []]);
    }
    expect(r.submit).toMatch(/a RENT ARREARS card with no RENT CHECK KEY line.*annotate <this task> --note "RENT CHECK KEY: <tenancy id>:<that rent's due date, YYYY-MM-DD>:4"/);
  });

  // Build 1424 (22 Dec 2026): a hand-typed key naming another tenancy had the bank read for the wrong house.
  it('a key naming a tenancy the card is not linked to is refused at submit and at both sends, and no bank is read', () => {
    const r = py(`
OTHER = "recTenancyElseBbb"
AD.note_not_checked = lambda *a, **k: None
AD.query_records, AD.fetch_bank_lines_real = (lambda *a, **k: SE._rent_rows(*a, **k)), AD.fetch_bank_lines
AD.fetch_bank_lines = lambda since, records=None: AD.fetch_bank_lines_real(since, records=records or SE._rent_rows)
BANK[:] = []
out = {}
def go(tag, nm, notes, linked):
    global CARD
    CARD = dict(fields(nm), **{AF["notes"]: notes, aef.TASK_TENANCIES: linked})
    e, t = run("email"), run("text")
    out[tag] = {"email": [e["refused"], e["sent"], e["reads"]], "text": [t["refused"], t["sent"], t["reads"]],
                "submit": AD.rent_paid_problem(nm, notes, "", linked)}
key = lambda t, n: "RENT CHECK KEY: %s:%s:%d" % (t, OWED, n)
ARREARS = "RENT ARREARS: Unit 9 - 1 Example Road"
go("arrears", ARREARS, key(TENANCY, 4), [OTHER])
go("late", NAME, key(TENANCY, 1), [OTHER])
go("match", ARREARS, key(TENANCY, 4), [TENANCY])
go("nolink", ARREARS, key(TENANCY, 4), [])
go("two", ARREARS, key(TENANCY, 4), [OTHER, TENANCY])
# The way out the refusal gives: the right key annotated under the wrong one.
go("mended", ARREARS, key(OTHER, 4) + "\\n\\n[22 Dec 2026 — agent] " + key(TENANCY, 4), [TENANCY])
print(json.dumps(out))`);
    for (const k of ['arrears', 'late']) {
      for (const door of ['email', 'text']) {
        expect([k, door, r[k][door][0]]).toEqual([k, door, expect.stringMatching(/its RENT CHECK KEY names recTenancyLandAaa but the card is linked to recTenancyElseBbb: NOT CHECKED\. Nothing was sent\./)]);
        expect([k, door, r[k][door][1], r[k][door][2]]).toEqual([k, door, [], []]);
      }
      expect(r[k].submit).toMatch(/its RENT CHECK KEY names recTenancyLandAaa but the card is linked to recTenancyElseBbb: NOT CHECKED\. Fix the key .*annotate.* or the Tenancies link, then submit again/);
    }
    for (const k of ['match', 'nolink', 'two', 'mended']) {
      expect([k, r[k].submit]).toEqual([k, '']);
      for (const door of ['email', 'text']) expect([k, door, r[k][door][0], r[k][door][1].length, r[k][door][2]]).toEqual([k, door, null, 1, ['rent', 'bank']]);
    }
  });

  it('only a rent chase card is read again: another rent lane card and an ordinary email touch no bank', () => {
    const r = py(`
BANK[:] = [{"id": "recRentLineAaaaaa", "date": (date.today() - timedelta(days=1)).isoformat(), "amount": 500.0}]
# A chase is known by its name or a key line of its OWN. The create gate copies an arrears card's dated key line into
# later tasks' history blocks; that copy must never make a reply a rent chase (review round 2 of finding 1355).
COPIED = ("TRACK RECORD: (searched tasks + Gmail for ref ...)\\n- 19 Nov 2026 — agent: RENT CHECK KEY: %s:%s:4 "
          "(https://airtable.com/appX/tblX/recArrearsCardAaa)" % (TENANCY, OWED))
CARD = dict(fields("INBOUND: reply from Sam about the boiler"), **{AF["notes"]: COPIED})
other = run("email")
text = run("text")
print(json.dumps({"other": [other["refused"], len(other["sent"]), other["reads"]],
                  "text": [text["refused"], len(text["sent"]), text["reads"]],
                  "state": AD.rent_landed_state("RENT ASK: Unit 9", "RENT CHECK KEY: %s:uc47:1:ask" % TENANCY, ""),
                  "copied": AD.rent_landed_state("INBOUND: reply", COPIED, "")}))`);
    expect(r.other).toEqual([null, 1, []]);
    // The text goes, and reads NO bank (findings 20261118-agent-dispatch-1344 and -1355): the card's own
    // approved output declares a text, which is what opens the text door, while the key line copied into
    // its history block makes it no rent chase, so there is no rent cycle to read again. Before 19 Nov 2026
    // this refused "not a rent lane's tenant card" and two texts Kevin had approved as-is never went.
    expect(r.text).toEqual([null, 1, []]);
    expect(r.state).toEqual({ state: '' });
    expect(r.copied).toEqual({ state: '' });
  });
});
