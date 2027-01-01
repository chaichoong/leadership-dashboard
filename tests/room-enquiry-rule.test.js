import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { readFileSync, readdirSync } from 'fs';
import { homedir } from 'os';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';

// ── THE ROOM ENQUIRY REPLY (Kevin, 1 Dec 2026, "Yes, approve it once"; approved build recOGFYwu0YZUiy3B) ──
//
// One fixed sentence goes from info@ with no card to each new person who asks about the room at 6 Chedburgh
// Place on OpenRent or Dssmove. Everything else on such a task is a card. These drive the real decision_level,
// cmd_submit, load_approved, decide and cmd_create with every network door shut. Names and addresses are invented.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = (n) => JSON.stringify(resolve(ROOT, 'scripts', n));
const BODY = 'Hi, thanks for your message about the room on Chedburgh Place. Please fill in our two-minute form and we '
  + 'will come back to you: www.agilelets.co.uk. Thanks, Roy, Agile Lets';

const PRE = `
import importlib.util, json, os, io, sys, contextlib, types, tempfile, socket, urllib.request
from datetime import datetime, timedelta, timezone
def boom(*a, **k): raise RuntimeError("network call in a test")
urllib.request.urlopen = boom
socket.socket.connect = boom
socket.create_connection = boom
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
    return mod
m = load("ad", ${script('agent-dispatch.py')})
import agent_email_format as fmt
AF = m.AF
BODY = ${JSON.stringify(BODY)}
RELAY = "fixture-thread-1@user.openrent.com"
SEARCHED = []
# The shape the real search prints (read live, 1 Jan 2027): no From and no Subject on a row.
DSS_HIT = {"q": "x", "count": 1, "shown": 1, "truncated": False, "messages": [
    {"id": "1", "internalDate": "1", "labelIds": [], "snippet": "Name: Alex", "threadId": "1", "when": "2026-12-01 09:00"}]}
def found(q): SEARCHED.append(q); return DSS_HIT
def search_with(fn): fmt.room_enquiry_search = fn
search_with(found)
DESC = "Advert: double room, 6 Chedburgh Place.\\nSam: Is this room still available please. Thank you"
def rec(name="INBOUND: room enquiry on OpenRent", desc=DESC, sender="Sam via OpenRent <" + RELAY + ">", notes=""):
    return {"id": "recTESTTESTTEST01", "createdTime": "2026-12-01T09:00:00.000Z",
            "fields": {AF["name"]: name, AF["description"]: desc, AF["notes"]: notes, AF["inboundTask"]: True,
                       AF["inboundSender"]: sender, AF["status"]: {"name": "Today"}}}
def email(to=RELAY, body=BODY, frm=fmt.PROPERTY_SENDER, subject="Re: Enquiry about your room", extra=""):
    return ("TO: %s\\nFROM: %s\\nSUBJECT: %s\\n%s---\\n%s\\n\\n**Carrying this out will involve:** the approved reply goes to this person."
            % (to, frm, subject, extra, body))
def lv(out, r=None, type_="Correspondence"):
    x = m.decision_level(out, type_, r or rec(), fetch=lambda i: {}, plans_fetch=lambda: [])
    return [x["level"], x["category"], x.get("carry", ""), x.get("rule", ""), x.get("why", "")]
DSS_DESC = "DSS Move: Details Requested\\nName: Alex\\nEmail: alex@example.com\\nProperty: 6 Chedburgh Place\\nMessage: Is it free?"
def content(r, words): r["fields"][AF["inboundContent"]] = words; return r
def dss(**k):
    return rec(**{"name": "INBOUND: room enquiry on Dssmove", "desc": DSS_DESC, "sender": "DSS Move <noreply@dssmove.co.uk>", **k})
`;

function py(snippet) {
  const out = execFileSync('python3', ['-c', PRE + snippet], {
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, OD_HOLDS_FILE: resolve(ROOT, 'tests/does-not-exist-holds.json'), SIGNIN_SKIP_WALK: '1',
           AGENT_RUN_QUEUE: '' },
  });
  return JSON.parse(out.trim().split('\n').pop());
}

// The ruling itself, when this machine holds the brain. Read while the tests are collected: no note, no test.
function ruling() {
  try {
    const cloud = join(homedir(), 'Library/CloudStorage');
    const drive = readdirSync(cloud).find((d) => d.startsWith('GoogleDrive-'));
    return readFileSync(join(cloud, drive, 'My Drive/00 AI Context/Decisions',
      '2026-12-01 Room adverts, what they say, the photo, and one approved reply to every enquirer.md'), 'utf8');
  } catch { return null; }
}
const NOTE = ruling();

describe('the approved sentence is one sentence, everywhere', () => {
  it('the send rule and the create gate hold the same words and the same task name, byte for byte', () => {
    const r = py(`
g = load("gate", ${script('create-agent-task.py')})
print(json.dumps([fmt.ROOM_ENQUIRY_BODY, g.ROOM_ENQUIRY_BODY, fmt.ROOM_ENQUIRY_PREFIX, g.ROOM_ENQUIRY_PREFIX]))`);
    expect(r).toEqual([BODY, BODY, 'INBOUND: room enquiry', 'INBOUND: room enquiry']);
  });

  it.skipIf(!NOTE)("equals the sentence in Kevin's 1 Dec 2026 ruling", () => {
    const body = py('print(json.dumps(fmt.ROOM_ENQUIRY_BODY))');
    expect(NOTE).toContain(`"${body}"`);
  });
});

describe('what goes with no card, and what stays a card', () => {
  it('OpenRent: the fixed reply to the relay address is sent by rule; anything off the shape is a card', () => {
    const r = py(`print(json.dumps({
  "ok": lv(email()),
  "word": lv(email(body=BODY.replace("two-minute", "short"))),
  "added": lv(email(body=BODY + " It is still free.")),
  "gmail": lv(email(frm=fmt.PERSONAL_SENDER)),
  "other": lv(email(to="someone@example.com")),
  "two": lv(email(to=RELAY + ", two@example.com")),
  "cc": lv(email(extra="CC: two@example.com\\n")),
  "subject": lv(email(subject="Your enquiry")),
  "twoPeople": lv(email(), rec(desc=DESC + "\\nReply to fixture-thread-2@user.openrent.com")),
  "noHouse": lv(email(), rec(desc="Is this room still available please")),
  "gateBlockOnly": lv(email(), rec(desc="Is this room still available please\\n\\nROOM REPLY: " + BODY)),
  "house13": lv(email(), rec(desc="Advert: room at 13 Chedburgh Place")),
  "street": lv(email(), rec(desc=DESC + "\\nAlso 9 Sample Street")),
  "unit": lv(email(), rec(desc="Advert: Unit 2, 6 Chedburgh Place")),
  "unitOnly": lv(email(), rec(desc="Advert: Unit 2 Chedburgh Place")),
  "reference": lv(email(), rec(desc="Advert 2345678 Chedburgh Place, 1 Dec 2026, Chedburgh Place, £550 Chedburgh Place")),
  "bed": lv(email(), rec(desc="Advert: 1 Bed Chedburgh Place, for 2 people in a place")),
  "inEmail": lv(email(), content(rec(desc="Advert ref 2345678"), "Your room at 6 Chedburgh Place has an enquiry")),
  "letters": lv(email(), rec(desc="Property Reference: DSS123, Chedburgh Place\\nCB9, Chedburgh Place")),
  "words": lv(email(), rec(desc=DESC + "\\nI am 10 minutes drive away. 1 double room close to town")),
  "footer": lv(email(), content(rec(), "Sam: is it free?\\n\\nSite Ltd, 9 Sample Street, London")),
  "streetLower": lv(email(), rec(desc=DESC + "\\nor 14 elmdon place")),
  "streetNoNumber": lv(email(), rec(desc=DESC + "\\nSam asks about the Elmdon Place room instead")),
  "streetInEmail": lv(email(), content(rec(), "Is the Elmdon Place room free?")),
  "later": lv(email(), rec(desc=DESC + "\\n\\nNEW MESSAGE 2 Dec 2026: Jo also asks")),
}))`);
    expect(r.ok.slice(0, 4)).toEqual(['A', 'room enquiry reply', 'send-rule', 'room-enquiry']);
    expect(r.unit[0]).toBe('A');
    for (const k of ['unitOnly', 'reference', 'bed', 'inEmail', 'letters', 'words', 'footer']) expect(r[k][0], `${k}: ${r[k][4]}`).toBe('A');
    const why = { word: /not the fixed/, added: /not the fixed/, gmail: /from info@/, other: /own relay address/,
      two: /one person/, cc: /CC/, subject: /Re:/, twoPeople: /more than one person/, noHouse: /does not name Chedburgh/,
      gateBlockOnly: /does not name Chedburgh/, house13: /another house/, street: /another house/,
      streetLower: /another house/, streetNoNumber: /another house/, streetInEmail: /another house/, later: /later message/ };
    for (const [k, rx] of Object.entries(why)) {
      expect(r[k][0], k).toBe('B');
      expect(r[k][1], k).toBe('room enquiry reply');
      expect(r[k][4], k).toMatch(rx);
    }
  });

  it('Dssmove: goes only to an address a real Dssmove email names; a failed or odd read is NOT CHECKED and a card', () => {
    const r = py(`
mail = email(to="alex@example.com")
ok = lv(mail, dss()); query = SEARCHED[-1]
def bad(q): raise RuntimeError("HTTP 503")
res = {"ok": ok, "query": query}
for k, fn in {"none": lambda q: {"messages": []}, "noKey": lambda q: {"error": "quota"}, "raises": bad,
              "notAList": lambda q: {"messages": "1"}}.items():
    search_with(fn); res[k] = lv(mail, dss())
search_with(found)
res["toSite"] = lv(email(to="noreply@dssmove.co.uk"), dss())
res["twoPeople"] = lv(mail, dss(desc=DSS_DESC + "\\nEmail: jo@example.com"))
res["notOnTask"] = lv(mail, dss(desc="6 Chedburgh Place. Alex asks"))
res["inEmail"] = lv(mail, content(dss(desc="6 Chedburgh Place"), "Name: Alex\\nEmail: alex@example.com\\nhttps://www.dssmove.co.uk/r?email=alex@example.com"))[0]
res["wrongPerson"] = lv(email(to="jo@example.com"), dss())
before = len(SEARCHED); lv(email(), rec()); lv(email(body="Hello"), dss()); res["needless"] = len(SEARCHED) - before
print(json.dumps(res))`);
    expect(r.ok.slice(0, 4)).toEqual(['A', 'room enquiry reply', 'send-rule', 'room-enquiry']);
    expect(r.query).toBe('from:dssmove.co.uk newer_than:7d "alex@example.com"');
    for (const k of ['none', 'noKey', 'raises', 'notAList']) {
      expect(r[k][0], k).toBe('B');
      expect(r[k][4], k).toMatch(/^NOT CHECKED/);
    }
    expect(r.toSite[4]).toMatch(/never to Dssmove/);
    expect(r.twoPeople[4]).toMatch(/more than one person/);
    expect(r.wrongPerson[4]).toMatch(/more than one person/);
    expect(r.notOnTask[4]).toMatch(/does not carry this person's address/);
    expect(r.inEmail).toBe('A');
    expect(r.needless).toBe(0);
  });

  it('one enquirer is never closed on another: a duplicate or already handled close is a card, other tasks still close', () => {
    const r = py(`
def close(words, name, status):
    other = rec(name=name); other["id"] = "recOLDERTASK00001"; other["createdTime"] = "2026-11-30T09:00:00.000Z"
    other["fields"][AF["status"]] = {"name": status}
    out = "CLOSE PROPOSAL: " + words + " recOLDERTASK00001\\n**Carrying this out will involve:** this task closes."
    x = m.decision_level(out, "Admin", rec(name=name), fetch=lambda i: other, plans_fetch=lambda: [])
    return [x["level"], x.get("why", "")]
res = {}
for k, name in {"room": "INBOUND: room enquiry on OpenRent", "other": "INBOUND: Fixture Gym asks us to renew"}.items():
    res[k] = [close("duplicate of", name, "Today"), close("already handled, see", name, "Completed")]
print(json.dumps(res))`);
    for (const c of r.room) { expect(c[0]).toBe('B'); expect(c[1]).toMatch(/own task/); }
    for (const c of r.other) expect(c[0], c[1]).toBe('A');
  });

  it('Gumtree, SpareRoom, any other site and any other kind of task stay cards', () => {
    const r = py(`
def site(n, s): return lv(email(to="someone@example.com"), rec(name="INBOUND: room enquiry on " + n, sender=s))
print(json.dumps({
  "gumtree": site("Gumtree", "gumtree@updates-mail.gumtree.com"),
  "spareroom": site("SpareRoom", "noreply@spareroom.co.uk"),
  "lookalike": site("OpenRent", "x@user.openrent.com.example.com"),
  "noSender": site("OpenRent", ""),
  "followUp": lv(email(), rec(name="INBOUND (follow-up): room enquiry on OpenRent")),
  "otherTask": lv(email(), rec(name="INBOUND: question from a tenant")),
}))`);
    for (const k of Object.keys(r)) expect(r[k][0], k).toBe('B');
    for (const k of ['gumtree', 'spareroom', 'lookalike']) expect(r[k][4], k).toMatch(/only OpenRent and Dssmove/);
    expect(r.noSender[4]).toMatch(/no single inbound sender/);
  });
});

describe('the real submit: the approved words pass the sign-off rule on this task only', () => {
  it('submits, stamps the rule, calls the send door once and closes; a refused send falls back to a card', () => {
    const r = py(`
m.STATE_DIR = tempfile.mkdtemp(); m.INTENT_LEDGER = os.path.join(m.STATE_DIR, "i.jsonl"); m.HANDOVER_DIR = tempfile.mkdtemp()
m.BROWSER_LEDGER = "/nonexistent/browser.jsonl"
m.require_role_agent_live = lambda *a, **k: None
m.ledger_append = lambda *a, **k: None
m.ledger_last_events = lambda: {}
m.finding_details = lambda: {}
m.fetch_properties = lambda refresh=False: []
m.fetch_certificates = lambda refresh=False: []
m.fetch_bank_lines = lambda since: []
m.query_records = lambda *a, **k: []
m.history = lambda **kw: {"terms": ["x"], "searched": ["tasks", "Gmail"], "entries": [], "notes": []}
HOLDER = [k for k, v in m.ALL_AGENTS.items() if v.get("agent") == "inbound-comms-response"][0]
CALLS = []
def go(out, r, code=0):
    task = json.loads(json.dumps(r)); task["fields"][AF["teamMember"]] = [HOLDER]; CALLS.clear()
    m.get_task = lambda i: json.loads(json.dumps(task))
    m.patch_task = lambda i, f: task["fields"].update(f) or {"id": i}
    def run(cmd, **k):
        CALLS.append([os.path.basename(c) for c in cmd[1:]])
        return types.SimpleNamespace(returncode=code, stdout="{}", stderr="REFUSED: fixture" if code else "")
    real, m.subprocess.run = m.subprocess.run, run
    fh = tempfile.NamedTemporaryFile("w", suffix=".md", delete=False); fh.write(out); fh.close()
    err = None
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            m.cmd_submit(types.SimpleNamespace(task=task["id"], agent=HOLDER, type="Correspondence", output_file=fh.name,
                tier1=False, attach=None, tenant_notice="", certificate_search="", plain_task="Someone asked about the room.",
                plain_approve="The reply goes to the person."))
    except SystemExit as e: err = str(e)
    finally: m.subprocess.run = real
    st = task["fields"][AF["status"]]
    return {"err": err, "status": st if isinstance(st, str) else st["name"], "calls": list(CALLS),
            "notes": task["fields"][AF["notes"]]}
RECORD = "TRACK RECORD: none found (searched tasks and Gmail)\\n"
print(json.dumps({"ok": go(RECORD + email(), rec()), "refused": go(RECORD + email(), rec(), code=1),
                  "elsewhere": go(RECORD + email(), rec(name="INBOUND: question from a tenant"))}))`);
    expect(r.ok.err).toBeNull();
    expect(r.ok.status).toBe('Completed');
    expect(r.ok.calls).toEqual([['send-email.py', 'send', 'recTESTTESTTEST01', '--rule', 'room-enquiry']]);
    expect(r.ok.notes).toContain('AUTO-SEND BY RULE: room-enquiry');
    expect(r.refused.status).toBe('Approval');
    expect(r.elsewhere.err).toMatch(/signed in the head of property's name|sign-off `Agile Lets`/);
    expect(r.elsewhere.calls).toEqual([]);
  });
});

describe('the send door reads the stored task again', () => {
  it('passes the real load_approved, and refuses a changed word, a missing stamp and a person already answered', () => {
    const r = py(`
s = load("se", ${script('send-email.py')})
s.SENT_LEDGER = os.path.join(tempfile.mkdtemp(), "sent.jsonl")
STAMP = "AUTO-SEND BY RULE: room-enquiry."
def door(out=None, notes=STAMP, r=None):
    t = r or rec(); t["fields"][s.AF["agentOutput"]] = out or email(); t["fields"][s.AF["notes"]] = notes
    t["fields"][s.AF["taskType"]] = {"name": "Correspondence"}
    s.get_task = lambda i: t
    try: x = s.load_approved("recTESTTESTTEST01", rule="room-enquiry"); return [x["to"], x["body"] == BODY]
    except SystemExit as e: return str(e)
def ledger(*rows):
    with open(s.SENT_LEDGER, "w") as fh: fh.write("\\n".join(json.dumps(x) for x in rows))
H = s.body_hash(BODY)
INTENT = {"task": "recOther", "ts": "2026-12-02T09:00:00Z", "event": "intent", "to": [RELAY.upper()], "bodyHash": H}
res = {"ok": door(), "word": door(email(body=BODY.replace("two-minute", "short"))), "noStamp": door(notes="")}
ledger(INTENT, {**INTENT, "event": "sent"}); res["again"] = door()
ledger(INTENT); res["died"] = door()
ledger(INTENT, {"task": "recOther", "event": "failed"}); res["failed"] = door()
ledger({**INTENT, "to": ["someone@example.com"]}, {"task": "recOther", "event": "sent", "kind": "notify", "to": [RELAY]}); res["others"] = door()
ledger({**INTENT, "event": "sent", "bodyHash": "other"}); res["otherWords"] = door()
ledger({**INTENT, "event": "sent"}, INTENT, {"task": "recOther", "event": "failed"}); res["sentThenFailed"] = door()
ledger(INTENT, {"task": "recOther", "event": "failed", "kind": "notify"}); res["otherKindFailed"] = door()
ledger({"task": "recOther", "ts": "2026-12-02T09:00:00Z", "event": "sent", "recipient": RELAY}); res["mailout"] = door()
ledger()
res["dss"] = door(email(to="alex@example.com"), r=dss())
search_with(lambda q: {"messages": []}); res["dssUnknown"] = door(email(to="alex@example.com"), r=dss())
print(json.dumps(res))`);
    const sent = [['fixture-thread-1@user.openrent.com'], true];
    expect(r.ok).toEqual(sent);
    expect(r.failed).toEqual(sent);
    expect(r.others).toEqual(sent);
    expect(r.dss).toEqual([['alex@example.com'], true]);
    expect(r.word).toMatch(/REFUSED.*not the fixed room enquiry reply/);
    expect(r.noStamp).toMatch(/no rule stamp/);
    for (const k of ['again', 'died', 'otherWords', 'sentThenFailed', 'otherKindFailed', 'mailout']) {
      expect(r[k], k).toMatch(/already emailed/);
    }
    expect(r.dssUnknown).toMatch(/NOT CHECKED/);
  });
});

describe('one task per person at the create gate', () => {
  const GATE = `
g = load("gate", ${script('create-agent-task.py')})
F = g.F
g.load_scan_cache = lambda: {}
g.write_track_record = lambda *a, **k: None
g.settle_owner = lambda fields, owner, stamp: (fields, None, [])
OPEN = [{"id": "recOpenRoomAaaaa1", "createdTime": "2026-12-01T09:00:00.000Z", "fields": {
    F["name"]: "INBOUND: room enquiry on OpenRent", F["status"]: {"name": "Today"}, F["inboundSender"]: RELAY}}]
POSTED = []
def req(method, path, body=None):
    if method == "POST" and not path.endswith("/comments"): POSTED.append(body["fields"]); return {"id": "recNewTaskAaaaaa1"}
    if method == "GET" and "filterByFormula" not in path and POSTED: return {"id": "x", "fields": POSTED[-1]}
    return {"records": OPEN if method == "GET" else []}
g._request = req
g.fetch_open_tasks = lambda *a, **k: OPEN
DONE = [{"id": "recDoneRoomAaaaa1", "fields": {**OPEN[0]["fields"], F["status"]: {"name": "Completed"},
         F["completion"]: datetime.now(timezone.utc).isoformat()}}]
g.fetch_recent_completed = lambda *a, **k: DONE
def create(name, sender):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
        rc = g.cmd_create({F["name"]: name, F["status"]: "Today", F["desc"]: DESC, F["inboundSender"]: sender})
    return {"rc": rc, "out": json.loads(buf.getvalue().strip().splitlines()[-1]), "desc": POSTED[-1][F["desc"]] if POSTED else ""}
`;

  it('two people on one site on one day make two tasks, and an answered one never absorbs or marks a new one', () => {
    const r = py(`${GATE}
N = "INBOUND: room enquiry on OpenRent"
second = create(N, "fixture-thread-2@user.openrent.com")
same = create(N, RELAY)
twin = g.completed_twin({F["name"]: N, F["inboundSender"]: RELAY}, DONE)
print(json.dumps({"second": second, "same": same, "twin": twin, "posted": len(POSTED)}))`);
    expect(r.second.out.action).toBe('created');
    expect(r.second.out.note).toBe('each room enquirer is their own task');
    expect(r.same.out.action).toBe('created');
    expect(r.same.out.seenBefore).toBeUndefined();
    expect(r.twin).toBeNull();
    expect(r.posted).toBe(2);
  });

  it('writes what to do by site: a rule send, or the text to paste for Gumtree; and the block never decides the house', () => {
    const r = py(`${GATE}
def d(site): return create("INBOUND: room enquiry on " + site, RELAY)["desc"]
res = {k: d(k) for k in ("OpenRent", "Dssmove", "Gumtree", "SpareRoom")}
res["passes"] = lv(email(), rec(desc=res["OpenRent"]))[0]
res["blockAlone"] = lv(email(), rec(desc=g.room_enquiry_block("INBOUND: room enquiry on OpenRent")))[4]
res["dssPasses"] = lv(email(to="alex@example.com"), dss(desc=DSS_DESC + "\\n\\n" + g.room_enquiry_block("INBOUND: room enquiry on Dssmove")))[0]
print(json.dumps(res))`);
    for (const k of ['OpenRent', 'Dssmove']) {
      expect(r[k]).toContain('submit a Correspondence email');
      expect(r[k]).toContain(`\n${BODY}\n`);
    }
    expect(r.Gumtree).toContain('Gumtree gives no reply address. Prepare this text for Kevin to paste into Gumtree');
    expect(r.Gumtree).toContain(BODY);
    expect(r.Gumtree).not.toContain('submit a Correspondence email');
    expect(r.SpareRoom).not.toContain('ROOM REPLY');
    expect(r.passes).toBe('A');
    expect(r.dssPasses).toBe('A');
    expect(r.blockAlone).toMatch(/does not name Chedburgh/);
  });
});
