// The tenant-finding chain (Kevin, 25 Sep 2026): scripts/tenant-leads.py.
//
// These drive the REAL rules with fixture records shaped exactly as Airtable returns them
// (returnFieldsByFieldId, selects as strings, links as id arrays). Every card the chain drafts is
// pushed through the REAL submit gates in agent-dispatch.py and agent_email_format.py, and the
// in-process calls the Writer makes are checked against the attributes the real commands read,
// so a card or a handover that would be refused fails here first, not on the morning run.
//
// Back-tested (25 Sep 2026) by breaking the rule under test and watching its case fail:
//   * NOTICE_WINDOW_DAYS = 999            -> "a tenancy ending in 90 days is not an opening" fails
//   * dropping the age check in screen()   -> "a 30-year-old waits for their 35th birthday" fails
//   * due_again() always due               -> "a second run the same day raises nothing new" fails
//   * monitor() without the SENT check     -> "an approved card with no SENT stamp is a failure" fails
//   * keepwarm_leads() without is_legacy() -> "a past applicant is never on an email list" fails
//   * bonus_row() stamping Run Date again   -> "never stamps Run Date" fails
// Back-tested (30 Sep 2026, Roy says which tenants get the referral email; a room Kevin gave to Roy):
//   * referral_recipients() ignoring Roy     -> "the card goes to his yes only" fails
//   * do_referrals() not waiting for Roy     -> "the card waits for his answer" fails
//   * do_rooms() ignoring given_away()       -> "a house Kevin gave to Roy gets no fresh AI task" fails
//   * ask_reading() not stripping refusals   -> reads "Don't ask Alan..." and "Alan isn't happy" fail
//   * ask_reading() without ASK_UNSURE       -> reads "Alan might be happy to help" fails
// Back-tested (30 Sep 2026, past applicants emailed; adverts ours):
//   * pastmail_pool() without the DOB check  -> "emails only past applicants aged 35+ by date of birth" fails
//   * ... without `e in emailed`             -> "nobody is emailed twice" fails
//   * ... without `e in held` / `e in ours`  -> "never an opt-out or a tenant" fails
//   * monitor() not naming a gone advert     -> "gone or unknown is amber and named" fails
// Back-tested (1 Dec 2026, Roy's email replies; the exact rent; false alarms):
//   * roy_mail.parse() without In-Reply-To         -> "only a reply from Roy to our own email counts" fails
//   * roy_mail.parse() without the signature cut    -> "his words stop at the quote or his signature" fails
//   * do_roy() not skipping a message id it has  -> "a reply is added to its task once" fails
//   * roy_ask_verdicts() without ASK_WRAP        -> "the wrapped reply" fails
//   * roy_ask_verdicts() without ASK_SEND_ALL    -> "the wrapped reply" fails
//   * ASK_LATER never matching                   -> "I'll email you about all of them later" fails
//   * room_rent() ignoring RENT_VALID_TO         -> "past the rate's last day nothing goes out" fails
//   * approved_as_email() always True            -> "an approved 'send nothing' is not an unsent email" fails
//   * referral_gate() without `settled`          -> "his yeses never wait for a newcomer" fails
//   * do_replies() without Roy's own address     -> "Roy's own mail is never an opt-out" fails
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = path.join(root, 'scripts');

const HARNESS = `
import importlib.util, json, sys, os, re
from datetime import date, timedelta
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
def load_mod(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(${JSON.stringify(SCRIPTS)}, file))
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m
tl = load_mod("tl", "tenant-leads.py")
# No test may reach a real sender or Roy's real mobile (2 Dec 2026: a deliberately broken copy of the
# dry-run guard, run as a back-test, loaded the real send-email.py and emailed ClickSend to a test number).
class _NoSend:
    SEND_URL = "blocked-in-tests"; NOT_SENT_RE = re.compile(r"(?!x)x")
    def worker_call(self, *a, **k): raise AssertionError("a test reached the real email sender")
tl._MODS["se"] = _NoSend()
tl.ROY_MOBILE_FILE, tl.TEXT_SWITCH = "/nonexistent/roy-mobile", "/nonexistent/text-sending-on"
tl.ROY_TEXTED = os.path.join(__import__("tempfile").mkdtemp(), "roy-texted.json")
L, R, U, TY, TN, P, G, TK, O = tl.L, tl.R, tl.U, tl.TY, tl.TN, tl.P, tl.G, tl.TK, tl.O
DAY = date(2026, 9, 25)
def iso(d): return d.isoformat()
def rec(i, f, created="2026-09-01T10:00:00.000Z"): return {"id": i, "createdTime": created, "fields": f}

def world():
    return {
      "props": [rec("recP1", {P["name"]: "5 Dalham Place", P["area"]: "Haverhill", P["strategy"]: "UC HMO", P["agent"]: "Property Portfolio"}),
                rec("recP2", {P["name"]: "18 Siddows Avenue", P["area"]: "Clitheroe", P["strategy"]: "Single let", P["agent"]: "Property Portfolio"}),
                rec("recP3", {P["name"]: "9 Agent Road", P["area"]: "Haverhill", P["agent"]: "Roc Immo"}),
                rec("recP4", {P["name"]: "18 Northfield Park", P["area"]: "Soham", P["strategy"]: "UC HMO", P["agent"]: "Property Portfolio"})],
      "units": [rec("recU1", {U["name"]: "Room 1", U["status"]: "Occupied", U["property"]: ["recP1"]}),
                rec("recU2", {U["name"]: "Unit 1", U["status"]: "Void", U["property"]: ["recP2"]}),
                rec("recU3", {U["name"]: "Room 3", U["status"]: "Void", U["property"]: ["recP1"]}),
                rec("recU4", {U["name"]: "Agent room", U["status"]: "Void", U["property"]: ["recP3"]}),
                rec("recU5", {U["name"]: "Room 5", U["status"]: "Not Ready", U["growth"]: "Leave as is", U["property"]: ["recP1"]}),
                rec("recU6", {U["name"]: "Soham room", U["status"]: "Occupied", U["property"]: ["recP4"]})],
      "tenancies": [rec("recT1", {TY["end"]: iso(DAY + timedelta(days=10)), TY["unit"]: ["recU1"]}),
                    rec("recT2", {TY["end"]: iso(DAY + timedelta(days=90)), TY["unit"]: ["recU1"]}),
                    rec("recT3", {TY["unit"]: ["recU1"], TY["firstPayment"]: ["2026-09-20"]})],
      "levers": [rec("recG1", {G["title"]: "5 Dalham Place: 2 more rooms let to over-35 UC tenants", G["lever"]: "Room release", G["status"]: "Adopted", G["property"]: ["recP1"]}),
                 rec("recG2", {G["title"]: "5 Dalham Place: 1 more room", G["lever"]: "Room release", G["status"]: "Dropped", G["property"]: ["recP1"]}),
                 rec("recG3", {G["title"]: "Take back", G["lever"]: "Take-back", G["status"]: "Adopted", G["property"]: ["recP1"]})],
      "tenants": [rec("recN1", {TN["name"]: "Alan Tenant", TN["status"]: "Active", TN["rentType"]: "Universal Credit", TN["dob"]: "1970-01-01", TN["email"]: "alan@example.com", TN["unit"]: ["recU1"]}),
                  rec("recN2", {TN["name"]: "Young Tenant", TN["status"]: "Active", TN["rentType"]: "Universal Credit", TN["dob"]: "2000-01-01", TN["email"]: "young@example.com", TN["unit"]: ["recU1"]}),
                  rec("recN3", {TN["name"]: "New Person", TN["status"]: "Active", TN["phone"]: "07111 222333", TN["tenancies"]: ["recT3"]}, created="2026-09-20T10:00:00.000Z"),
                  rec("recN4", {TN["name"]: "Stopped Tenant", TN["status"]: "Active", TN["rentType"]: "Universal Credit", TN["dob"]: "1960-01-01", TN["email"]: "stopped@example.com", TN["unit"]: ["recU1"]})],
      "refs": [rec("recR1", {R["org"]: "West Suffolk housing options", R["area"]: "West Suffolk", R["email"]: "housing@westsuffolk.gov.uk", R["status"]: "Active", R["confidence"]: "High"}),
               rec("recR2", {R["org"]: "Jimmy's", R["area"]: "Cambridge", R["email"]: "moveon@jimmys.org.uk", R["status"]: "Active"}),
               rec("recR3", {R["org"]: "Opted out org", R["area"]: "Haverhill", R["email"]: "no@x.org", R["status"]: "Opted out"}),
               rec("recR4", {R["org"]: "Far away", R["area"]: "Hull", R["email"]: "hull@x.org", R["status"]: "Active"}),
               rec("recR5", {R["org"]: "Soham only", R["area"]: "Soham", R["email"]: "soham@x.org", R["status"]: "Active"})],
      "optouts": [rec("recO1", {O["email"]: "stopped@example.com"})],
      "leads": [], "tasks": [], "linkLive": True,
    }

def lead(i, **kw):
    f = {L["name"]: kw.get("name", "Test Person"), L["consent"]: kw.get("consent", True), L["uc"]: kw.get("uc", "Yes"),
         L["single"]: kw.get("single", "Yes"), L["areas"]: kw.get("areas", ["Haverhill"])}
    if kw.get("dob", "1980-01-01"): f[L["dob"]] = kw.get("dob", "1980-01-01")
    for k in ("stage", "phone", "email", "legacyRef", "referredTenant", "tenant", "bonus", "lastContacted", "referredName", "royTask", "heardFrom", "cap"):
        if k in kw: f[L[k]] = kw[k]
    return rec(i, f, created=kw.get("created", "2026-09-24T10:00:00.000Z"))

class FakeWriter(tl.Writer):
    def __init__(self):
        super().__init__(True); self.cards, self.roy, self.added, self.patches, self.bonuses, self.optouts = [], [], [], [], [], []
    def patch(self, table, rows, what): self.patches += [dict(r, table=table) for r in rows]
    def raise_card(self, card): self.cards.append(card); return "recCARD%d" % len(self.cards)
    def to_roy(self, task): self.roy.append(task); return "recROY%d" % len(self.roy)
    def add_to_roy_task(self, task, extra, day): self.added.append((task["id"], extra)); return task["id"]
    def bonus_row(self, *a): self.bonuses.append(a[1:3])
    def opt_out(self, email, who, how, day, decision="Opted out"): self.optouts.append((email, who) if decision == "Opted out" else (email, who, decision))
    def set_decision(self, email, decision, data): self.optouts.append((email, "decision", decision))
    def seen_replies(self): return set(getattr(self, "seen", set()))
    def mark_replies_seen(self, ids): self.seen = set(ids)
    def roy_state(self): return getattr(self, "rs", {"read": {}, "unclear": {}})
    def save_roy_state(self, state): self.rs = state
    def roy_texted(self): return getattr(self, "tx", {})
    def text_roy(self, lead, body, task_id, day):
        self.texts = getattr(self, "texts", []) + [(lead["id"], body, task_id)]
        self.tx = dict(self.roy_texted(), **{lead["id"]: {"event": "sent"}}); return "sent"

def task(name, status="Approval", created="2026-09-25T08:00:00.000Z", **f):
    fields = {TK["name"]: name, TK["status"]: status}
    for k, v in f.items(): fields[TK[k]] = v
    return rec("recTASK" + str(abs(hash(name)) % 100000), fields, created=created)

def stages(fw): return {p["id"]: p["fields"].get(L["stage"]) for p in fw.patches if L["stage"] in p["fields"]}

scenario = json.loads(sys.stdin.read())
out = {}
exec(scenario["code"])
print("RESULT " + json.dumps(out, default=str))
`;

function py(code) {
  const stdout = execFileSync('python3', ['-c', HARNESS], { input: JSON.stringify({ code }), encoding: 'utf8' });
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
  return JSON.parse(line.slice(7));
}

describe('what is ours, and the openings', () => {
  const r = py(`
w = world()
o = tl.openings(w, DAY)
out["keys"] = [x["key"] for x in o]
out["rooms"] = {x["key"]: x["rooms"] for x in o}
out["scope"] = sorted(tl.scope(w))
out["towns"] = sorted(tl.let_towns(w))
w2 = world(); w2["props"] = [p for p in w2["props"] if p["fields"].get(P["agent"]) != "Property Portfolio"]
try:
    tl.scope(w2); out["control"] = False
except RuntimeError as e:
    out["control"] = "control failed" in str(e)
`);
  it('the property strategy decides (the unit fields are blank), and an agent-run property is never ours', () => {
    expect(r.scope).toEqual(['recU1', 'recU3', 'recU5', 'recU6']);
    expect(r.keys).not.toContain('unit:recU4');
  });
  it('counts a UC void, a room being readied, a notice inside 60 days and an adopted room move', () => {
    expect(r.keys.sort()).toEqual(['lever:recG1', 'tenancy:recT1', 'unit:recU3', 'unit:recU5']);
    expect(r.rooms['lever:recG1']).toBe(2);
  });
  it('leaves out a single-let void (the family let), a dropped move and a take-back not in progress', () => {
    expect(r.keys).not.toContain('unit:recU2');
    expect(r.keys).not.toContain('lever:recG2');
    expect(r.keys).not.toContain('lever:recG3');
  });
  it('a tenancy ending in 90 days is not an opening yet', () => {
    expect(r.keys).not.toContain('tenancy:recT2');
  });
  it('every town we let UC rooms in counts, openings or not', () => {
    expect(r.towns).toEqual(['Haverhill', 'Soham']);
  });
  it('no self-managed UC unit at all fails loudly instead of reporting no openings', () => {
    expect(r.control).toBe(true);
  });
});

describe('screening', () => {
  const r = py(`
lt = {"Haverhill", "Soham"}
cases = {
  "fits": lead("a")["fields"], "thirty": lead("b", dob="1996-06-01")["fields"],
  "noUC": lead("c", uc="No")["fields"], "couple": lead("d", single="No")["fields"],
  "elsewhere": lead("e", areas=["Other"])["fields"], "cambridge": lead("f", areas=["Cambridge"])["fields"],
  "noConsent": lead("g", consent=False)["fields"], "noDob": lead("h", dob=None)["fields"],
  "applying": lead("i", uc="Applying")["fields"], "soham": lead("j", areas=["Soham"])["fields"],
}
out = {k: list(tl.screen(v, DAY, lt)[:2]) for k, v in cases.items()}
out["thirtyTurns"] = tl.screen(cases["thirty"], DAY, lt)[2].get(L["turns35"])
w = world()
w["tenants"].append(rec("recN9", {TN["name"]: "Alan Tenant", TN["status"]: "Former"}))
out["nameOne"] = tl.match_tenant_by_name(w, "my friend alan tenant from Dalham")
w["tenants"].append(rec("recN8", {TN["name"]: "Alan Tenant", TN["status"]: "Active"}))
out["nameTwo"] = tl.match_tenant_by_name(w, "Alan Tenant")
`);
  it('35+, on UC, alone, a town we let in = Qualified, including Soham on a day with no Soham opening', () => {
    expect(r.fits[0]).toBe('Qualified');
    expect(r.cambridge[0]).toBe('Qualified');
    expect(r.soham[0]).toBe('Qualified');
    expect(r.applying[1]).toMatch(/check at the viewing/);
  });
  it('a 30-year-old waits for their 35th birthday, with the date stored', () => {
    expect(r.thirty[0]).toBe('Waiting to turn 35');
    expect(r.thirtyTurns).toBe('2031-06-01');
  });
  it.each([['noUC', /Universal Credit/], ['couple', /own/], ['elsewhere', /no rooms there/], ['noConsent', /consent/]])(
    '%s is Not suitable with the reason', (k, why) => {
      expect(r[k][0]).toBe('Not suitable');
      expect(r[k][1]).toMatch(why);
    });
  it('no date of birth stays New with a note to ask', () => {
    expect(r.noDob).toEqual(['New', 'no date of birth: ask at the first call']);
  });
  it('a referrer name links only when exactly one ACTIVE tenant matches', () => {
    expect(r.nameOne).toBe('recN1');
    expect(r.nameTwo).toBeNull();
  });
});

describe('cards pass the real submit gates, and the Writer feeds the real commands', () => {
  const r = py(`
import inspect
ad = load_mod("ad", "agent-dispatch.py")
from agent_email_format import validate_submission_any
w = world(); o = tl.openings(w, DAY); towns = tl.by_town(o)
w["tenants"][0]["fields"][TN["referralAsk"]] = "Ask"      # Roy said to ask Alan (Kevin, 30 Sep 2026)
w["leads"] = [lead("recL1", stage="Qualified", email="p@example.com", lastContacted="2026-07-01"),
              lead("recL2", stage="Qualified", email="legacy@example.com", lastContacted="2026-07-01", legacyRef="tenant-app:2019-01-01 10:00:00")]
cards = [tl.mailout_cards(w, towns, DAY)[0], tl.mailout_cards(w, {}, DAY)[0],
         tl.referral_card(w, "Haverhill", towns["Haverhill"], DAY), tl.keepwarm_card(w, DAY)]
res = []
for c in cards:
    parsed = validate_submission_any(c["output"])
    res.append({"kind": c["kind"], "toEach": parsed["toEach"], "from": parsed["from"], "name": c["name"],
                "gates": [ad.carry_out_problem(c["output"]), ad.track_record_problem(c["output"], True),
                          ad.plain_summary_problem(c["plainTask"], c["plainApprove"]),
                          ad.handback_problem(c["output"], "Correspondence") or "",
                          ad.tier_match(ad.TIER1_PATTERNS, c["name"], c["description"], c["output"]) or ""],
                "body": parsed["body"]})
out["cards"] = res
# the in-process calls: every args.X the real command reads is on the Namespace the Writer builds
src = open(os.path.join(${JSON.stringify(SCRIPTS)}, "tenant-leads.py")).read()
def ns_fields(call):
    m = re.search(re.escape(call) + r",\\s*argparse\\.Namespace\\((.*?)\\)\\)", src, re.S)
    return set(re.findall(r"(\\w+)=", m.group(1)))
def reads(fn):
    s = inspect.getsource(fn)
    return set(re.findall(r"args\\.(\\w+)", s)) - {"get"}
out["missingSubmit"] = sorted(reads(ad.cmd_submit) - ns_fields("ad.cmd_submit"))
out["missingHandover"] = sorted(reads(ad.cmd_handover) - ns_fields("ad.cmd_handover"))
out["royInRoster"] = ad.ROY_EMAIL in ad.HUMANS
out["propertyIsRoleAgent"] = ad.PROPERTY_REC_ID in ad.ROLE_AGENTS
# the duplicate gate's keys: no two kinds of chain task can fold into each other
ct = load_mod("ct", "create-agent-task.py")
names = [tl.PREFIXES[k] + "Haverhill rooms 25 Sep 2026" for k in tl.PREFIXES] + [tl.PREFIXES["mailout"] + "Soham rooms 25 Sep 2026"]
out["keys"] = [ct.dupe_task_key(n) for n in names]
`);
  it('every card clears carry-out, track record, plain summary, hand-back and tier-1 checks', () => {
    for (const c of r.cards) expect(c.gates, c.kind).toEqual(['', '', '', '', '']);
  });
  it('the mail-out goes to active referrers near Haverhill only (never a Cambridge one), from info@, street not door', () => {
    const m = r.cards[0];
    expect(m.from).toBe('info@agilelets.co.uk');
    // Kevin, 25 Sep 2026: Haverhill and West Suffolk contacts only, not "people who are miles away".
    expect(m.toEach.sort()).toEqual(['housing@westsuffolk.gov.uk']);
    expect(m.body).toMatch(/Dalham Place/);
    expect(m.body).not.toMatch(/\b5 Dalham/);
    expect(m.body).toMatch(/https:\/\/www\.agilelets\.co\.uk\/r\b/);
    expect(m.body).not.toMatch(/airtable\.com/);
    expect(m.body).toMatch(/reply STOP/);
  });
  it('the referral email reaches UC tenants aged 35+ only, and never an address that opted out', () => {
    const t = r.cards[2];
    expect(t.toEach).toEqual(['alan@example.com']);
    expect(t.body).toMatch(/£50 once their first month's rent has been paid/);
  });
  it('a past applicant is never on an email list, even marked Qualified', () => {
    expect(r.cards[3].toEach).toEqual(['p@example.com']);
  });
  it('the Writer hands submit and handover every argument they read', () => {
    expect(r.missingSubmit).toEqual([]);
    expect(r.missingHandover).toEqual([]);
    expect(r.royInRoster).toBe(true);
    expect(r.propertyIsRoleAgent).toBe(true);
  });
  it('each kind of chain task, and each town, has its own duplicate key', () => {
    expect(new Set(r.keys).size).toBe(r.keys.length);
  });
});

describe('advert copy', () => {
  const r = py(`
import tempfile
w = world(); o = tl.openings(w, DAY)
hv = tl.by_town(o)["Haverhill"]
def copy(rooms=None):
    d = tl.adverts_task("Haverhill", rooms or hv, DAY)["description"]
    return d, {b.split(" ")[0].strip(":"): b for b in d.split("\\n\\n") if "\\nText: " in b}
tl.ADVERT_TEMPLATES = "/nonexistent/none.json"
out["all"], out["plain"] = copy()
prop = next(x["property"] for x in tl.ready_rooms(hv))
one = [x for x in hv if x["property"] == prop]
def save(d):
    f = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False); json.dump(d, f); f.close(); tl.ADVERT_TEMPLATES = f.name
T = {"title": "Double room, saved title", "gumtree_title": "Gumtree saved title", "photo": "PHOTO LINE.",
     "text": ["A double room{age}.", "The rent is £{rent} a month.{box}", "{photo}", "{apply}"]}
save({prop: T}); out["saved"] = copy(one)[1]
two = one + [dict(next(x for x in tl.ready_rooms(one)), property="9 Second Street", key="unit:second")]
out["twoHouses"] = len({x["property"] for x in tl.ready_rooms(two)})
out["mixed"] = copy(two)[1]["OpenRent"]
save({prop: dict(T, text=["A double room, cheap."])}); out["noRent"] = copy(one)[1]["OpenRent"]
save({"Another House": T}); out["otherHouse"] = copy(one)[1]["OpenRent"]
with open(tl.ADVERT_TEMPLATES, "w") as fh: fh.write("not json")
out["broken"] = copy(one)[1]["OpenRent"]
tl.ADVERT_TEMPLATES = "/nonexistent/none.json"
tl.ROOM_RENTS = {"Haverhill": "750.00"}
out["whole"] = copy()[1]["DSS"]
`);
  const text = (b) => b.split('Text: ')[1];
  it('the Facebook version carries no age preference (Meta Commerce Policy), template or not', () => {
    for (const set of [r.plain, r.saved]) expect(set.Facebook).not.toMatch(/35/);
  });
  it('other sites say 35+ positively, and nothing says "no children" (Renters\' Rights Act s.33)', () => {
    expect(r.plain.OpenRent).toMatch(/aged 35/);
    expect(text(r.saved.OpenRent)).toMatch(/^A double room aged 35 or over\./);
    expect(r.all).not.toMatch(/children/i);
    expect(r.all).toMatch(/https:\/\/www\.agilelets\.co\.uk/);
    expect(r.all).not.toMatch(/airtable\.com/);
  });
  it('SpareRoom is out: it closed our account on 1 Dec 2026', () => {
    expect(Object.keys(r.plain).sort()).toEqual(['DSS', 'Facebook', 'Find', 'Gumtree', 'OpenRent']);
    expect(r.all).not.toMatch(/SpareRoom/);
  });
  it('every advert says the room suits a Universal Credit tenant, never that it is only for one, and never quotes the housing rate', () => {
    for (const b of Object.values(r.plain)) {
      expect(text(b)).toMatch(/suitable for a Universal Credit tenant/);
      expect(text(b)).not.toMatch(/on Universal Credit|housing rate|only for/);
    }
  });
  it('OpenRent, Gumtree and DSS Move carry no link, so people message and Roy answers with the form', () => {
    for (const set of [r.plain, r.saved]) for (const site of ['OpenRent', 'Gumtree', 'DSS']) {
      expect(text(set[site])).not.toMatch(/https?:|07\d{3}/);
      expect(text(set[site])).toMatch(/send a message.*Roy from Agile Lets replies with a two-minute form/);
    }
  });
  it("a whole-pound price box is never below the exact rent (Renters' Rights Act s.56)", () => {
    expect(r.plain.DSS).toMatch(/put £898,/);
    expect(text(r.plain.DSS)).toMatch(/The rent is £897\.52 a month\. DSS Move shows whole pounds only, so the price says £898\./);
    expect(text(r.saved.DSS)).toMatch(/The rent is £897\.52 a month\. \(DSS Move shows whole pounds only, so the price says £898\.\)/);
    expect(r.whole).toMatch(/put £750,/);
  });
  it("one house's saved template fills every site, its photo line everywhere but DSS Move (Kevin, 1 Dec 2026)", () => {
    expect(r.saved.OpenRent).toMatch(/Title: Double room, saved title/);
    expect(r.saved.Gumtree).toMatch(/Title: Gumtree saved title/);
    for (const site of ['OpenRent', 'Gumtree', 'Facebook', 'Find']) expect(text(r.saved[site])).toMatch(/PHOTO LINE\./);
    expect(text(r.saved.DSS)).not.toMatch(/PHOTO LINE/);
    expect(JSON.stringify(r.saved)).not.toMatch(/\{(age|rent|box|photo|apply)\}/);
  });
  it('a template is used for its own house only, and one that states no rent or will not open is refused', () => {
    expect(r.twoHouses).toBeGreaterThan(1);
    for (const b of [r.mixed, r.noRent, r.otherHouse, r.broken]) {
      expect(b).toMatch(/Title: Room suitable for a Universal Credit tenant/);
      expect(b).toMatch(/£897\.52 a month/);
    }
  });
});

describe('the daily run', () => {
  const r = py(`
w = world()
w["leads"] = [lead("recL1"), lead("recL2", dob="1999-01-01"),
              lead("recL3", stage="Past applicant", phone="07000000001", email="old@example.com", legacyRef="tenant-app:2019-05-01 10:00:00"),
              lead("recL4", stage="Waiting to turn 35", dob="1991-09-20", consent=False, legacyRef="tenant-app:2018-01-01 10:00:00"),
              lead("recL5", stage="With Roy", phone="07111222333", referredTenant=["recN1"], created="2026-09-10T10:00:00.000Z"),
              lead("recL6", stage="Waiting to turn 35", dob="1991-09-21", legacyRef="tenant-app:2018-02-01 10:00:00", consent=True),
              lead("recL7", areas=["Cambridge"])]
w["leads"][3]["fields"][L["turns35"]] = "2026-09-20"
w["leads"][5]["fields"][L["turns35"]] = "2026-09-21"
fw = FakeWriter()
opens, notes, fails = tl.run(w, DAY, fw, replies=lambda: [])
out["cards"] = [c["kind"] for c in fw.cards]
out["roy"] = [t["kind"] for t in fw.roy]
v = fw.roy[[t["kind"] for t in fw.roy].index("viewings")]
out["viewingLeads"] = v["leadIds"]
out["stages"] = stages(fw)
out["bonuses"] = fw.bonuses
out["fails"] = fails
# the same day again, after a reload: the first run's writes are on the leads and its tasks on the board
byid = {l["id"]: l for l in w["leads"]}
for p in fw.patches:
    if p["id"] in byid: byid[p["id"]]["fields"].update(p["fields"])
for c in fw.cards: w["tasks"].append(task(c["name"], notes="TENANT CHAIN IDS: " + ",".join(c.get("ids") or [])))
for t in fw.roy: w["tasks"].append(task(t["name"], status="Today"))
fw2 = FakeWriter()
tl.run(w, DAY, fw2, replies=lambda: [])
out["second"] = {"cards": [c["kind"] for c in fw2.cards], "roy": [t["kind"] for t in fw2.roy]}
# a new qualified sign-up the next day, while Roy still holds yesterday's list: a new list of just them
w["leads"].append(lead("recL8", created="2026-09-26T09:00:00.000Z"))
fw3 = FakeWriter()
tl.run(w, DAY + timedelta(days=1), fw3, replies=lambda: [])
out["third"] = {"roy": [t["kind"] for t in fw3.roy], "leads": [t.get("leadIds") for t in fw3.roy], "stages": stages(fw3)}
`);
  it('raises the mail-out and past-applicant cards, asks Roy which tenants to email, and gives Roy viewings only', () => {
    // No referral card on day one: Roy says which tenants to email first (Kevin, 30 Sep 2026).
    // Adverts are ours now, and past applicants are emailed, not phoned by Roy (Kevin, 30 Sep 2026).
    expect(r.cards.sort()).toEqual(['mailout', 'pastmail']);
    expect(r.roy.sort()).toEqual(['refcheck', 'viewings']);
    expect(r.fails).toEqual([]);
  });
  it('screens new sign-ups to Qualified and sends them to Roy; past applicants are no longer on his list', () => {
    expect(r.stages.recL1).toBe('With Roy');
    // Cambridge is no longer "near Haverhill" (Kevin, 25 Sep 2026): qualified, but not on a Haverhill list.
    expect(r.stages.recL7).toBe('Qualified');
    expect(r.stages.recL2).toBe('Waiting to turn 35');
    expect(r.viewingLeads).toEqual(['recL1']);
  });
  it('a past applicant who turns 35 stays a past applicant (emailed once, never the keep-warm list), even with a consent tick', () => {
    expect(r.stages.recL4).toBe('Past applicant');
    expect(r.stages.recL6).toBe('Past applicant');
  });
  it('a lead whose phone matches a new tenant becomes a tenant and, referred by a tenant, its bonus is listed', () => {
    expect(r.stages.recL5).toBe('Became tenant');
    expect(r.bonuses).toEqual([['Alan Tenant', 'New Person']]);
  });
  it('a second run the same day raises nothing new', () => {
    expect(r.second).toEqual({ cards: [], roy: [] });
  });
  it('a new sign-up the next day goes to Roy on a new list of just that person', () => {
    expect(r.third.roy).toEqual(['viewings']);
    expect(r.third.leads).toEqual([['recL8']]);
    expect(r.third.stages.recL8).toBe('With Roy');
  });
});

describe('replies', () => {
  // Messages in the SHAPE the Gmail worker returns (/gmail/list): from and subject sit under headers.
  const r = py(`
w = world()
w["leads"] = [lead("recL1", stage="With Roy", email="lead@example.com"),
              lead("recL2", stage="With Roy", email="yes@example.com"),
              lead("recL3", stage="Qualified", email="stopper@example.com"),
              lead("recL4", stage="Became tenant", email="tenant@example.com", referredTenant=["recN1"])]
def msg(i, frm, subject, body, **h):
    return {"id": i, "threadId": "t" + i, "headers": dict({"from": frm, "subject": subject, "date": "Thu, 24 Sep 2026"}, **h), "body": body}
msgs = [
  msg("m1", "Housing <housing@westsuffolk.gov.uk>", "Re: Rooms in Haverhill for single adults", "Please STOP emailing us.\\n\\nOn Tue, Roy wrote:\\n> Hello"),
  msg("m2", "lead@example.com", "Re: Are you still looking for a room?", "No\\n\\n> You registered"),
  msg("m3", "yes@example.com", "Re: Are you still looking for a room?", "Yes please!"),
  msg("m4", "stopper@example.com", "Re: Are you still looking for a room?", "unsubscribe"),
  msg("m5", "tenant@example.com", "Re: £50 for you when a friend moves in", "Stop"),
  msg("m6", "ooo@council.gov.uk", "Automatic reply: Rooms in Haverhill", "Stop", **{"auto-submitted": "auto-replied"}),
]
fw = FakeWriter()
tl.run(w, DAY, fw, only="replies", replies=lambda: msgs)
out["optouts"] = sorted(fw.optouts)
out["stages"] = stages(fw)
out["heard"] = {p["id"]: p["fields"].get(L["heardFrom"]) for p in fw.patches if L["heardFrom"] in p["fields"]}
out["refStatus"] = [p["fields"].get(R["status"]) for p in fw.patches if p["table"] == tl.T_REFS]
out["seen"] = sorted(fw.seen)
# the same messages the next day: already handled, nothing acts again (a manual correction stands)
fw2 = FakeWriter(); fw2.seen = fw.seen
tl.run(w, DAY, fw2, only="replies", replies=lambda: msgs)
out["again"] = [len(fw2.optouts), len(fw2.patches)]
maybe = ["Haverhill One Stop Shop\\nThe Council", "is there a bus stop near Dalham Place?", "Please don't stop sending these",
         "Can you refer to the Stop Smoking service?"]
out["maybe"] = [tl.classify_reply("Re: Rooms in Haverhill", b) for b in maybe]
out["none"] = [tl.classify_reply("Re: Are you still looking for a room?", b) for b in
               ["No luck so far, please keep me on the list", "No, not found anywhere yet. Still looking!"]]
stops = ["Please remove us from your mailing list.", "Please remove me from your list, thank you", "Remove me from this list",
         "Unsubscribe me please", "Please stop emailing us, thanks", "Please stop sending these emails.",
         "Hi Roy,\\n\\nPlease take us off your list."]
out["stops"] = [tl.classify_reply("Re: Rooms in Haverhill", b) for b in stops]
out["greetings"] = [tl.classify_reply("Re: Rooms in Haverhill", b) for b in
                    ["Hi, please stop", "Hello - STOP", "Hi, please remove us from your list", "Hello please unsubscribe us", "Hi Roy stop emailing me"]]
out["yeses"] = [tl.classify_reply("Re: Are you still looking for a room?", b) for b in ["Yes still looking", "Yes, still looking thanks", "Yes I found somewhere"]]
fw3 = FakeWriter()
tl.run(w, DAY, fw3, only="replies", replies=lambda: [msg("m9", "sig@council.gov.uk", "Re: Rooms in Haverhill", "Thanks\\n\\nHaverhill One Stop Shop")])
out["flaggedOptouts"] = fw3.optouts
w["optouts"].append({"id": "recOchk", "fields": {O["email"]: "sig@council.gov.uk", O["decision"]: "Check needed"}})
fw4 = FakeWriter()
tl.run(w, DAY, fw4, only="replies", replies=lambda: [msg("m10", "sig@council.gov.uk", "Re: Rooms in Haverhill", "Unsubscribe")])
out["checkThenStop"] = fw4.optouts
# both in one run, newest first as Gmail lists them: the STOP (newer) must win
w9 = world()
fw9 = FakeWriter()
both = [dict(msg("s1", "x@y.org", "Re: Rooms in Haverhill", "Please stop"), internalDate=2000),
        dict(msg("c1", "x@y.org", "Re: Rooms in Haverhill", "Thanks. See you at the One Stop Shop"), internalDate=1000)]
tl.run(w9, DAY, fw9, only="replies", replies=lambda: both)
out["bothInOneRun"] = fw9.optouts
out["quoted"] = tl.classify_reply("Re: Rooms", "Thanks, will pass it on.\\n\\nOn Mon Roy wrote:\\n> reply STOP to be removed")
`);
  it('STOP opts the sender out for good, whoever they are, from the header sender', () => {
    expect(r.optouts).toEqual([['housing@westsuffolk.gov.uk', 'Referrer'], ['stopper@example.com', 'Lead'], ['tenant@example.com', 'Lead']]);
    expect(r.refStatus).toEqual(['Opted out']);
    expect(r.stages.recL3).toBe('Opted out');
  });
  it('a tenant who opts out keeps Became tenant, so the referral bonus stands', () => {
    expect(r.stages.recL4).toBeUndefined();
  });
  it('NO alone marks the lead Not looking; YES keeps them on the list', () => {
    expect(r.stages.recL1).toBe('Not looking');
    expect(r.heard.recL2).toBe('2026-09-25');
    expect(r.stages.recL2).toBeUndefined();
  });
  it('an auto-reply is never an opt-out', () => {
    expect(r.optouts.map((o) => o[0])).not.toContain('ooo@council.gov.uk');
  });
  it('signatures and questions that mention stop are flagged for a person, never acted on', () => {
    expect(r.maybe).toEqual(['check', 'check', 'check', 'check']);
    expect(r.flaggedOptouts).toEqual([['sig@council.gov.uk', 'Other', 'Check needed']]);
    expect(r.none).toEqual([null, null]);
    expect(r.quoted).toBeNull();
  });
  it('ordinary ways of asking to stop are honoured, including after a greeting', () => {
    expect(r.stops).toEqual(['stop', 'stop', 'stop', 'stop', 'stop', 'stop', 'stop']);
  });
  it('a clear STOP from a sender waiting on a check turns the check into an opt-out', () => {
    expect(r.checkThenStop).toEqual([['sig@council.gov.uk', 'decision', 'Opted out']]);
  });
  it('an unclear reply then a clear STOP in the same run ends Opted out', () => {
    expect(r.bothInOneRun).toEqual([['x@y.org', 'Other', 'Check needed'], ['x@y.org', 'decision', 'Opted out']]);
  });
  it('a one-line opt-out that starts with a greeting is honoured', () => {
    expect(r.greetings).toEqual(['stop', 'stop', 'stop', 'stop', 'stop']);
  });
  it('a yes with a few more words still counts, and "yes I found somewhere" does not', () => {
    expect(r.yeses).toEqual(['yes', 'yes', null]);
  });
  it('each message is acted on once, so a daily re-read cannot undo a correction', () => {
    expect(r.seen).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
    expect(r.again).toEqual([0, 0]);
  });
});

describe('the Writer against the real command outputs', () => {
  const r = py(`
import types
calls = []
def cmd_handover(args):
    calls.append(("handover", args.task, args.to))
    print(json.dumps({"handedOver": args.task, "to": args.to, "name": "Roy Lavin", "reason": args.reason, "emailed": True, "NOT EMAILED": None}))
def cmd_submit(args):
    calls.append(("submit", args.task)); sys.exit("ERROR: refusing to submit recNEW1 - test refusal")
ad = types.SimpleNamespace(cmd_handover=cmd_handover, cmd_submit=cmd_submit, ROY_EMAIL="roy@example.com", PROPERTY_REC_ID="recPA")
tl._MODS.update({"ad": ad})
patched = []
def fake_api(method, path, payload=None, params=None):
    patched.append((method, path, payload))
    return {"records": [{"id": "recNEW1"}]} if method == "POST" else {}
tl.api = fake_api
w = tl.Writer(False)
out["handover"] = w.to_roy({"name": "TENANT ADVERTS: Haverhill advert copy", "description": "x", "kind": "adverts", "town": "Haverhill"})
def not_emailed(args):
    print(json.dumps({"handedOver": args.task, "emailed": False, "NOT EMAILED": "worker down"}))
ad.cmd_handover = not_emailed
try:
    w.to_roy({"name": "TENANT ADVERTS: x", "description": "x", "kind": "adverts", "town": "Haverhill"}); out["loud"] = False
except RuntimeError as e:
    out["loud"] = "NOT emailed" in str(e)
try:
    w.raise_card({"name": "TENANT MAILOUT: x", "description": "x", "output": "x", "ids": [], "kind": "mailout", "town": "Haverhill", "plainTask": "a", "plainApprove": "b"})
    out["refused"] = False
except RuntimeError:
    out["refused"] = True
out["cancelled"] = any(p[0] == "PATCH" and p[2]["records"][0]["fields"].get(tl.TK["status"]) == "Cancelled" for p in patched)
posts = [p for p in patched if p[0] == "POST" and p[1] == tl.T_TASKS]
out["direct"] = bool(posts) and all("Notes" not in json.dumps(p[2]) or "TRACK RECORD" not in json.dumps(p[2]) for p in posts)
out["noCreateGate"] = "ct" not in tl._MODS
`);
  it('a normal handover (its NOT EMAILED key is null) is a success', () => {
    expect(r.handover).toBe('recNEW1');
  });
  it('a handover that did not email Roy is a loud failure', () => {
    expect(r.loud).toBe(true);
  });
  it('a card the submit gate refuses is cancelled, so it cannot block the next mail-out', () => {
    expect(r.refused).toBe(true);
    expect(r.cancelled).toBe(true);
  });
  it('chain tasks are created directly: no inbox-task word matcher, no track-record search in their notes', () => {
    expect(r.direct).toBe(true);
    expect(r.noCreateGate).toBe(true);
  });
});

describe('the referral bonus row', () => {
  // Run Date is the Friday scan's proof of life: js/invoices.js lastPaymentRunDate() takes the newest
  // one on any row. The field id is read from js/config.js, the page's own source, not copied here.
  const runDateId = (readFileSync(path.join(root, 'js', 'config.js'), 'utf8').match(/runDate:\s*'(fld\w+)'/) || [])[1];
  const r = py(`
posted = []
def fake_api(method, path, payload=None, params=None):
    if method == "POST":
        posted.append((path, payload))
    return {"records": []}
tl.api = fake_api
tl.Writer(False).bonus_row({"id": "recLEAD1"}, "Alan Tenant", "New Person", DAY, DAY)
out["posts"] = [(p, [r["fields"] for r in body["records"]]) for p, body in posted]
out["invoices"] = tl.T_INVOICES
`);
  const fields = r.posts.length === 1 ? r.posts[0][1][0] : {};
  it('writes one unpaid £50 row to the Payment Run for the referrer', () => {
    expect(r.posts.length).toBe(1);
    expect(r.posts[0][0]).toBe(r.invoices);
    expect(Object.values(fields)).toEqual(expect.arrayContaining(['Alan Tenant', 50, 'Unpaid', 'Tenant referral']));
  });
  it('never stamps Run Date, so a weekday bonus cannot make a dead Friday scan read as current', () => {
    expect(runDateId).toMatch(/^fld/);
    expect(Object.keys(fields).length).toBeGreaterThan(0);
    expect(Object.keys(fields)).not.toContain(runDateId);
    expect(Object.keys(fields)).not.toContain('Run Date');
  });
});

describe('who gets the next mail-out', () => {
  const r = py(`
w = world()
w["tasks"] = [task("TENANT MAILOUT: Soham rooms 24 Sep 2026", status="Approval", created="2026-09-24T08:00:00.000Z", notes="TENANT CHAIN IDS: recR2")]
w["refs"][0]["fields"][R["lastEmailed"]] = "2026-09-20"
fw = FakeWriter()
tl.run(w, DAY, fw, only="mail-out", replies=lambda: [])
out["to"] = [c["emails"] for c in fw.cards]
w2 = world()
w2["levers"].append(rec("recG9", {G["title"]: "Take back", G["lever"]: "Take-back", G["status"]: "In progress", G["property"]: ["recP9"]}))
w2["props"].append(rec("recP9", {P["name"]: "7 Test Lane", P["area"]: "Hull", P["agent"]: "Head Lease Ltd"}))
w2["leads"] = [lead("recH1", areas=["Hull"])]
fw2 = FakeWriter()
tl.run(w2, DAY, fw2, only="screen", replies=lambda: [])
out["hull"] = stages(fw2).get("recH1")
w3 = world()
w3["units"][5]["fields"][U["status"]] = "Void"
c3 = tl.mailout_cards(w3, tl.by_town(tl.openings(w3, DAY)), DAY)
out["twoTowns"] = [c["towns"] for c in c3]
out["twoTownsTo"] = [sorted(c["emails"]) for c in c3]
out["twoTownsBody"] = c3[0]["output"]
w4 = world()
w4["tasks"] = [task("TENANT REFERRAL: Haverhill friends 25 Sep 2026", status="Cancelled", notes="TENANT CHAIN REFUSED: the submit gate refused this card")]
out["afterRefusal"] = tl.due_again(tl.chain_tasks(w4, "referral", "Haverhill"), 28, DAY)[0]
w6 = world()
w6["tasks"] = [task("TENANT MAILOUT: Haverhill rooms 24 Sep 2026", status="Completed", created="2026-09-24T08:00:00.000Z",
                    outcome="Rejected", notes="TENANT CHAIN IDS: recR1,recR2")]
o6 = tl.by_town(tl.openings(w6, DAY))
out["rejectedNextDay"] = len(tl.mailout_cards(w6, o6, DAY))
out["rejected15Days"] = len(tl.mailout_cards(w6, o6, DAY + timedelta(days=15)))
w7 = world(); w7["optouts"].append(rec("recO2", {O["email"]: "housing@westsuffolk.gov.uk", O["decision"]: "Check needed"}))
w7["refs"].append(rec("recR6", {R["org"]: "Another West Suffolk team", R["area"]: "West Suffolk", R["email"]: "team@westsuffolk.org", R["status"]: "Active"}))
out["flaggedHeld"] = [c["emails"] for c in tl.mailout_cards(w7, tl.by_town(tl.openings(w7, DAY)), DAY)]
w7["optouts"][-1]["fields"][O["decision"]] = "Not an opt-out"
out["clearedBack"] = sorted(tl.mailout_cards(w7, tl.by_town(tl.openings(w7, DAY)), DAY)[0]["emails"])
w8 = world()
w8["tasks"] = [task("TENANT MAILOUT: Haverhill rooms 20 Sep 2026", status="Completed", created="2026-09-20T08:00:00.000Z",
                    outcome="Rejected", notes="TENANT CHAIN IDS: recR1,recR2")]
m8 = {x["key"]: (x["state"], x["note"]) for x in tl.monitor(w8, DAY, tl.openings(w8, DAY), [])["steps"]}
out["rejectedMonitor"] = m8["mailout"]
w10 = world(); w10["leads"] = [lead("recQ1", stage="Qualified", email="held@example.com"), lead("recQ2", stage="Qualified")]
w10["optouts"].append(rec("recO3", {O["email"]: "held@example.com", O["decision"]: "Check needed"}))
fw10 = FakeWriter()
tl.run(w10, DAY, fw10, only="viewings", replies=lambda: [])
out["heldNotCalled"] = [t["leadIds"] for t in fw10.roy]
w5 = world(); w5["props"] = [p for p in w5["props"] if p["fields"].get(P["agent"]) != "Property Portfolio"]
w5["leads"] = [lead("recS1", areas=["Soham"])]
fw5 = FakeWriter()
_, n5, f5 = tl.run(w5, DAY, fw5, replies=lambda: [])
out["scopeFail"] = {"screened": stages(fw5).get("recS1"), "failed": any(x.startswith("openings:") for x in f5),
                    "note": any("skipped" in x for x in n5)}
`);
  it('a referrer on a waiting card, or emailed in the last 14 days, is not emailed again', () => {
    expect(r.to).toEqual([]);
  });
  it('with Haverhill and Soham both open, every referrer is told once, about every open town near them', () => {
    expect(r.twoTowns).toEqual([['Haverhill', 'Soham'], ['Soham']]);
    // A Cambridge contact is near Soham but not Haverhill (Kevin, 25 Sep 2026), so it hears only of Soham.
    expect(r.twoTownsTo).toEqual([['housing@westsuffolk.gov.uk'], ['moveon@jimmys.org.uk', 'soham@x.org']]);
    expect(r.twoTownsBody).toMatch(/- Haverhill: .*\n- Soham: /);
  });
  it('when the property read fails, sign-ups are left unscreened (not rejected) and the failure is recorded', () => {
    expect(r.scopeFail).toEqual({ screened: null, failed: true, note: true });
  });
  it('a mail-out Kevin rejects holds its referrers for 14 days, not until the next morning', () => {
    expect(r.rejectedNextDay).toBe(0);
    expect(r.rejected15Days).toBe(1);
  });
  it('a sender waiting on an opt-out check is held off until a person decides, and back once cleared', () => {
    expect(r.flaggedHeld).toEqual([['team@westsuffolk.org']]);
    expect(r.clearedBack).toEqual(['housing@westsuffolk.gov.uk', 'team@westsuffolk.org']);
  });
  it('a rejected, unsent mail-out does not count as telling anyone', () => {
    expect(r.rejectedMonitor[0]).toBe('fail');
    expect(r.rejectedMonitor[1]).toMatch(/closed without sending/);
  });
  it('a lead held by an opt-out check is not put on Roy\'s call list', () => {
    expect(r.heldNotCalled[0]).not.toContain('recQ1');
    expect(r.heldNotCalled[0]).toContain('recQ2');
  });
  it('a card the gate refused does not hold the next attempt back', () => {
    expect(r.afterRefusal).toBe(true);
  });
  it('a sign-up for a take-back town with a room in progress is not turned away', () => {
    expect(r.hull).toBe('Qualified');
  });
});

describe("Roy's replies, colleagues' STOPs and people who sign up again", () => {
  const r = py(`
w = world()
vt = task("TENANT VIEWINGS: Haverhill people to call 25 Sep 2026", status="Today",
          notes="[25 Sep 2026 14:02 Roy Lavin via his assistant, recREQ1] Booked John Smith for Tuesday. Jane no answer, Dave Brown not interested\\nMary Past is interested")
w["tasks"] = [vt]
w["leads"] = [lead("recJ", name="John Smith", stage="With Roy", royTask=[vt["id"]]),
              lead("recJa", name="Jane Doe", stage="With Roy", royTask=[vt["id"]]),
              lead("recD", name="Dave Brown", stage="With Roy", royTask=[vt["id"]]),
              lead("recM", name="Mary Past", stage="Past applicant", legacyRef="tenant-app:2019-01-01 10:00:00", royTask=[vt["id"]])]
fw = FakeWriter()
tl.run(w, DAY, fw, only="roy", replies=lambda: [])
got = {p["id"]: p["fields"] for p in fw.patches}
out["roy"] = {k: (v.get(L["stage"]), v.get(L["screening"])) for k, v in got.items()}
# Kevin corrects John by hand; the next run must not re-apply the old line over it.
[l for l in w["leads"] if l["id"] == "recJ"][0]["fields"][L["stage"]] = "With Roy"
fw_again = FakeWriter(); fw_again.rs = fw.rs
tl.run(w, DAY + tl.timedelta(days=1), fw_again, only="roy", replies=lambda: [])
out["again"] = fw_again.patches
# A NEW line from Roy is still read.
vt["fields"][TK["notes"]] += "\\n\\n[26 Sep 2026 09:10 Roy Lavin via his assistant, recREQ2] John Smith viewing on Friday at 2pm"
fw_new = FakeWriter(); fw_new.rs = fw_again.rs
tl.run(w, DAY + tl.timedelta(days=1), fw_new, only="roy", replies=lambda: [])
out["newLine"] = stages(fw_new)

def says(words, names):
    t = task("TENANT VIEWINGS: Soham x " + words[:20], status="Today",
             notes="[25 Sep 2026 15:00 Roy Lavin via his assistant, recREQ9] " + words)
    wx = world(); wx["tasks"] = [t]
    wx["leads"] = [lead("rec%d" % i, name=n, stage="With Roy", royTask=[t["id"]]) for i, n in enumerate(names)]
    f = FakeWriter(); tl.run(wx, DAY, f, only="roy", replies=lambda: [])
    st = stages(f)
    return [st.get("rec%d" % i) for i in range(len(names))], f.rs["unclear"]
out["twoInOne"] = says("John Smith booked and Jane Doe no answer", ["John Smith", "Jane Doe"])[0]
out["shared"] = says("Booked John Smith and Dave Brown for Tuesday", ["John Smith", "Dave Brown"])[0]
out["mixed"] = says("Dave Brown not interested and wants the room", ["Dave Brown"])[0]
out["negated"] = says("Dave Brown isn't interested. Jane Doe cancelled the viewing on Tuesday", ["Dave Brown", "Jane Doe"])[0]
out["bareViewing"] = says("John Smith viewing", ["John Smith"])
out["willCome"] = says("Will come round and look at the boiler, booked the plumber", ["Will Jones"])
out["surname"] = says("Lee booked for Monday", ["Lee Grant", "Mary Lee"])
out["lowercase"] = says("john booked for monday", ["John Smith"])
out["andJoin"] = says("Booked Mary and John Smith", ["John Smith", "Mary Smith", "Mary Jones"])[0]

w2 = world(); w2["tasks"] = [task("TENANT VIEWINGS: Haverhill x", status="Today", notes="[25 Sep 2026 14:02 Roy Lavin via his assistant, recREQ1] all done, thanks")]
w2["leads"] = [lead("recZ", name="Zed Person", stage="With Roy", royTask=[w2["tasks"][0]["id"]])]
fw2 = FakeWriter()
tl.run(w2, DAY, fw2, only="roy", replies=lambda: [])
out["unclear"] = [v["task"] for v in fw2.rs["unclear"].values()]
m2 = tl.monitor(w2, DAY, [], [])
out["unclearMonitor"] = next(s for s in m2["steps"] if s["key"] == "roy")
w2["royState"] = fw2.rs
m2b = tl.monitor(w2, DAY, [], [])
out["unclearMonitorState"] = next(s for s in m2b["steps"] if s["key"] == "roy")
out["unclearLater"] = next(s for s in tl.monitor(w2, DAY + tl.timedelta(days=8), [], [])["steps"] if s["key"] == "roy")["state"]
w5 = world(); w5["tasks"] = [task("TENANT VIEWINGS: Haverhill quiet", status="Today", created="2026-09-10T08:00:00.000Z")]
out["quiet"] = next(s for s in tl.monitor(w5, DAY, [], [])["steps"] if s["key"] == "roy")

w3 = world(); w3["sentThreads"] = {"t9": "housing@westsuffolk.gov.uk"}
fw3 = FakeWriter()
tl.run(w3, DAY, fw3, only="replies", replies=lambda: [{"id": "q1", "threadId": "t9",
    "headers": {"from": "Jane Smith <jane.smith@westsuffolk.gov.uk>", "subject": "RE: Rooms in Haverhill"}, "body": "Please stop"}])
out["colleague"] = sorted(fw3.optouts)
out["colleagueRefs"] = [p for p in fw3.patches if p.get("table") == tl.T_REFS]

def resign(old_kw, new_kw):
    w4 = world()
    w4["leads"] = [lead("recOld", stage="Past applicant", legacyRef="tenant-app:2018-01-01 10:00:00", **old_kw),
                   lead("recNew", **new_kw)]
    f4 = FakeWriter(); tl.run(w4, DAY, f4, only="screen", replies=lambda: [])
    return stages(f4)
out["reregistered"] = resign(dict(name="Pat Old", phone="07123456789"), dict(name="Pat Old", phone="07123 456789"))
out["phoneOnly"] = resign(dict(name="Pat Old", phone="07123456789"), dict(name="Sam New", phone="07123 456789"))
out["noConsent"] = resign(dict(name="Pat Old", phone="07123456789"), dict(name="Pat Old", phone="07123 456789", consent=False))
`);
  it("Roy's words move each named person: booked, not interested, and a first name alone when it is unique", () => {
    expect(r.roy.recJ[0]).toBe('Viewing booked');
    expect(r.roy.recD[0]).toBe('Not looking');
    expect(r.roy.recJa[0]).toBeNull();
    expect(r.roy.recJa[1]).toMatch(/no answer/);
  });
  it('a past applicant Roy says is interested stays phone-only, with a note to get them on the form', () => {
    expect(r.roy.recM[0]).toBeNull();
    expect(r.roy.recM[1]).toMatch(/fill in the form/);
  });
  it("each of Roy's lines is read once: a hand correction is never undone, and a new line still counts", () => {
    expect(r.again).toEqual([]);
    expect(r.newLine).toEqual({ recJ: 'Viewing booked' });
  });
  it('one sentence about two people gives each their own words, and shared words to both', () => {
    expect(r.twoInOne).toEqual(['Viewing booked', null]);
    expect(r.shared).toEqual(['Viewing booked', 'Viewing booked']);
  });
  it('a negation or a mixed message moves nobody', () => {
    expect(r.mixed).toEqual([null]);
    expect(r.negated).toEqual(['Not looking', null]);
    expect(r.bareViewing[0]).toEqual([null]);
    expect(Object.keys(r.bareViewing[1])).toHaveLength(1);
  });
  it("a first name alone never matches an everyday word, someone else's surname, or lower case", () => {
    expect(r.willCome[0]).toEqual([null]);
    expect(r.surname[0]).toEqual([null, null]);
    expect(r.lowercase[0]).toEqual([null]);
    // "Mary ... Smith" across two people is not Mary Smith, and two Marys make "Mary" alone nobody.
    expect(r.andJoin).toEqual(['Viewing booked', null, null]);
  });
  it("a reply from Roy that moves nobody shows on the monitor for a week, and a silent list warns", () => {
    expect(r.unclear).toEqual(['TENANT VIEWINGS: Haverhill x']);
    expect(r.unclearMonitorState.state).toBe('warn');
    expect(r.unclearMonitorState.note).toMatch(/moved nobody/);
    expect(r.unclearMonitorState.last).toBe('2026-09-25');
    expect(r.unclearLater).toBe('ok');
    expect(r.quiet.state).toBe('warn');
    expect(r.quiet.note).toMatch(/no word from Roy on 1 list/);
  });
  it("a colleague's STOP in our thread puts the team inbox on Check needed, never a straight opt-out", () => {
    expect(r.colleague).toEqual([['housing@westsuffolk.gov.uk', 'Referrer', 'Check needed'], ['jane.smith@westsuffolk.gov.uk', 'Other']]);
    expect(r.colleagueRefs).toEqual([]);
  });
  it('a past applicant who signs up again WITH consent has the old row retired; a shared phone alone does not', () => {
    expect(r.reregistered.recOld).toBe('Archived');
    expect(r.reregistered.recNew).toBe('Qualified');
    expect(r.phoneOnly.recOld).toBeUndefined();
    expect(r.noConsent.recOld).toBeUndefined();
  });
});

describe("Kevin's card review, 25 Sep 2026: short link, Haverhill only, the benefit cap", () => {
  const r = py(`
# A dead short link holds every email and advert, and the monitor says so in red.
w = world(); w["linkLive"] = False; w["leads"] = [lead("recH1")]
fw = FakeWriter(); opens, notes, fails = tl.run(w, DAY, fw, replies=lambda: [])
out["held"] = {"cards": [c["kind"] for c in fw.cards], "roy": sorted(t["kind"] for t in fw.roy),
               "notes": [n for n in notes if "held:" in n]}
out["linkStep"] = next(x for x in tl.monitor(w, DAY, opens, [])["steps"] if x["key"] == "link")
out["links"] = [tl.form_link(c) for c in ("Referrer", "Tenant referral", "SpareRoom", "Other")]
# A card withdrawn for a change that needs code holds nobody: the corrected card goes straight away.
w2 = world()
w2["tasks"] = [task("TENANT MAILOUT: Haverhill rooms 25 Sep 2026", status="Cancelled",
                    notes="TENANT CHAIN IDS: recR1\\n\\n[25 Sep 2026 — tenant-leads] TENANT CHAIN SUPERSEDED: Kevin asked for changes")]
out["afterSupersede"] = [c["emails"] for c in tl.mailout_cards(w2, tl.by_town(tl.openings(w2, DAY)), DAY)]
# The form no longer asks which towns: a sign-up with none is for Haverhill.
w3 = world(); w3["leads"] = [lead("recB1", areas=[], cap="None of these"), lead("recB2", areas=[], cap="PIP or DLA"),
                             lead("recB3", areas=[])]
fw3 = FakeWriter(); tl.run(w3, DAY, fw3, only="screen", replies=lambda: [])
got = {p["id"]: p["fields"] for p in fw3.patches}
out["noTown"] = {k: (v.get(L["stage"]), v.get(L["screening"])) for k, v in got.items()}
fw4 = FakeWriter()
for l in w3["leads"]: l["fields"].update(got.get(l["id"], {}))
tl.run(w3, DAY, fw4, only="viewings", replies=lambda: [])
v = next(t for t in fw4.roy if t["kind"] == "viewings")
out["order"] = v["leadIds"]
out["royText"] = v["description"]
`);
  it('a short link that does not open the form holds every email and advert, and the monitor is red', () => {
    expect(r.held.cards).toEqual([]);
    expect(r.held.roy).toEqual(['viewings']);
    expect(r.held.notes.length).toBeGreaterThan(0);
    expect(r.linkStep.state).toBe('fail');
    expect(r.links).toEqual(['https://www.agilelets.co.uk/r', 'https://www.agilelets.co.uk/t',
      'https://www.agilelets.co.uk/s', 'https://www.agilelets.co.uk']);
  });
  it('a card withdrawn because the change needs code holds nobody', () => {
    expect(r.afterSupersede).toEqual([['housing@westsuffolk.gov.uk']]);
  });
  it('a sign-up with no town is for Haverhill', () => {
    expect(Object.values(r.noTown).map(x => x[0])).toEqual(['Qualified', 'Qualified', 'Qualified']);
  });
  it('the benefit cap answer is on the screening note and Roy calls the exempt first', () => {
    expect(r.noTown.recB1[1]).toMatch(/benefit cap: applies, so the rent may be short/);
    expect(r.noTown.recB2[1]).toMatch(/benefit cap: exempt \(PIP or DLA\)/);
    expect(r.noTown.recB3[1]).toMatch(/benefit cap: not known, ask at the first call/);
    expect(r.order).toEqual(['recB2', 'recB3', 'recB1']);
    expect(r.royText).toMatch(/benefit cap: exempt \(PIP or DLA\)/);
  });
});

describe("move-ins on Kevin's model: secure the room, then the works, then move in (25 Sep 2026)", () => {
  const r = py(`
BOOK = {"recP1": {"id": "recP1", "required": ["Landlord Insurance", "EICR", "EPC", "GSC"],
                  "holds": {"GSC": {"state": "expired", "renewalDate": "2026-09-08"},
                            "EICR": {"state": "due", "renewalDate": "2026-10-14"},
                            "EPC": {"state": "in date", "renewalDate": "2030-01-01"},
                            "Landlord Insurance": {"state": "in date", "renewalDate": "2027-03-02"}}}}
def roy_world(words):
    w = world(); w["book"] = BOOK
    vt = task("TENANT VIEWINGS: Haverhill people to call 25 Sep 2026", status="Today",
              notes="[25 Sep 2026 14:02 Roy Lavin via his assistant, recREQ1] " + words)
    w["tasks"] = [vt]
    w["leads"] = [lead("recS", name="Sam Secure", stage="Viewing booked", email="sam@example.com", royTask=[vt["id"]]),
                  lead("recP", name="Pat Past", stage="Past applicant", phone="07000111222", email="pat@example.com",
                       legacyRef="tenant-app:2019-01-01 10:00:00", royTask=[vt["id"]])]
    return w
w = roy_world("Sam Secure wants the room. Pat Past is taking it")
fw = FakeWriter(); tl.run(w, DAY, fw, only="roy", replies=lambda: [])
out["secured"] = stages(fw)
out["wantsA"] = tl.roy_outcome("wants a room in Haverhill")
out["doesNot"] = tl.roy_outcome("doesn't want the room")

# The move-in step: one task for Roy each, one documents card for the person who can be emailed.
fw2 = FakeWriter(); tl.run(w, DAY, fw2, only="move-in", replies=lambda: [])
out["roy"] = [(t["name"], t.get("notes"), t["kind"]) for t in fw2.roy]
out["royDesc"] = {t["notes"]: t["description"] for t in fw2.roy}
out["cards"] = [(c["kind"], c["ids"], c["emails"], c["output"].split("\\n---")[0].splitlines()[-2:]) for c in fw2.cards]
# Run again with those tasks on the board: nothing new.
w["tasks"] += [task(t["name"], status="Today", notes=t["notes"]) for t in fw2.roy]
w["tasks"] += [task(c["name"], status="Approval", notes="TENANT CHAIN IDS: " + ",".join(c["ids"])) for c in fw2.cards]
fw3 = FakeWriter(); tl.run(w, DAY, fw3, only="move-in", replies=lambda: [])
out["again"] = (fw3.roy, fw3.cards)
# An opted-out address gets Roy's task but never the documents email.
w4 = roy_world("x"); w4["leads"][0]["fields"][L["stage"]] = "Securing room"; w4["leads"][0]["fields"][L["email"]] = "stopped@example.com"
fw4 = FakeWriter(); tl.run(w4, DAY, fw4, only="move-in", replies=lambda: [])
out["optedOut"] = (len(fw4.roy), len(fw4.cards))

# Room blockers from the compliance book, and the house's needs growing with its people.
rb = tl.room_blockers(w, tl.openings(w, DAY))
out["rb"] = {k: {x: v[x] for x in ("people", "blockers", "short", "renewals", "works")} for k, v in rb.items()}
wn = world(); wn["book"] = None
out["noBook"] = tl.room_blockers(wn, tl.openings(wn, DAY))["recP1"]["blockers"]
wp = world(); wp["book"] = {}
out["noPage"] = tl.room_blockers(wp, tl.openings(wp, DAY))["recP1"]["blockers"]

# The monitor: amber for blockers, red once someone has waited 14 days on a house that is not legal,
# red when a person securing a room has no move-in task.
out["unowned"] = next(x for x in tl.monitor(w, DAY, tl.openings(w, DAY), [])["steps"] if x["key"] == "rooms")
# The rooms step hands the house to AI Compliance once; a second run adds nothing.
fwr = FakeWriter(); made = []
fwr.create_task = lambda name, desc, notes="": made.append((name, desc, notes)) or "recROOMS"
tl.run(w, DAY, fwr, only="rooms", replies=lambda: [])
out["roomsMade"] = [(n.split(":")[0] + ":" + n.split(":")[1], notes) for n, d, notes in made]
out["roomsDesc"] = made[0][1] if made else ""
w["tasks"] += [task(n, status="Today", notes=notes) for n, d, notes in made]
fwr2 = FakeWriter(); made2 = []
fwr2.create_task = lambda name, desc, notes="": made2.append(name) or "recROOMS2"
tl.run(w, DAY, fwr2, only="rooms", replies=lambda: [])
out["roomsAgain"] = made2
m = tl.monitor(w, DAY, tl.openings(w, DAY), [])
out["rooms"] = next(x for x in m["steps"] if x["key"] == "rooms")
out["movein"] = next(x for x in m["steps"] if x["key"] == "movein")
w5 = roy_world("x"); w5["leads"][0]["fields"][L["stage"]] = "Securing room"; w5["leads"][0]["fields"][L["heardFrom"]] = "2026-09-01"
m5 = tl.monitor(w5, DAY, tl.openings(w5, DAY), [])
out["stuck"] = next(x for x in m5["steps"] if x["key"] == "rooms")["state"]
out["noTask"] = next(x for x in m5["steps"] if x["key"] == "movein")
out["brief"] = m5["briefLine"]
out["funnel"] = m["funnel"]
out["briefOk"] = m["briefLine"]

# The documents reply is noted on the person, and the monitor counts it.
fw6 = FakeWriter()
tl.run(w, DAY, fw6, only="replies", replies=lambda: [{"id": "d1", "headers": {"from": "Sam <sam@example.com>",
       "subject": "RE: Your room with Agile Lets: what we need to hold it"}, "body": "Here is my statement"}])
out["docsBack"] = [p["fields"].get(L["notes"]) for p in fw6.patches if p["id"] == "recS"]
m6 = tl.monitor(w, DAY, tl.openings(w, DAY), [])
out["movein6"] = next(x for x in m6["steps"] if x["key"] == "movein")["note"]

# A sent documents card settles as contact with that person.
w7 = world(); w7["tasks"] = [task("TENANT DOCS: Sam for a room in Haverhill 25 Sep 2026", status="Completed",
    notes="TENANT CHAIN IDS: recS\\n\\n[25 Sep 2026 10:00 — send-email] SENT: mail-out to 1 of 1")]
fw7 = FakeWriter(); tl.run(w7, DAY, fw7, only="settle", replies=lambda: [])
out["settled"] = [(p["id"], p["fields"].get(L["lastContacted"])) for p in fw7.patches if p.get("table") == tl.T_LEADS]

# Kevin rejected the AI's task for the house, "Roy is dealing with this directly." (30 Sep 2026): no fresh
# AI task once the 14 days are up, and the monitor names who has it instead of "nobody".
for t in w["tasks"]:
    if t["fields"][TK["name"]].startswith(tl.PREFIXES["rooms"]):
        t["fields"].update({TK["status"]: "Completed", TK["outcome"]: "Rejected", TK["feedback"]: "Roy is dealing with this directly."})
        t["createdTime"] = "2026-09-01T08:00:00.000Z"
fwg = FakeWriter(); madeg = []
fwg.create_task = lambda name, desc, notes="": madeg.append(name) or "recGIVEN"
tl.run(w, DAY, fwg, only="rooms", replies=lambda: [])
out["givenAway"] = madeg
out["roomsGiven"] = next(x for x in tl.monitor(w, DAY, tl.openings(w, DAY), [])["steps"] if x["key"] == "rooms")
# Control: the same old task closed any other way (not rejected) does get a fresh one.
for t in w["tasks"]:
    if t["fields"][TK["name"]].startswith(tl.PREFIXES["rooms"]):
        t["fields"].update({TK["outcome"]: "Approved as-is", TK["feedback"]: ""})
fwc = FakeWriter(); madec = []
fwc.create_task = lambda name, desc, notes="": madec.append(name) or "recCTRL"
tl.run(w, DAY, fwc, only="rooms", replies=lambda: [])
out["notGiven"] = len(madec)
`);
  it("Roy's 'wants the room' or 'taking it' moves a person to Securing room; 'wants a room' does not", () => {
    expect(r.secured).toEqual({ recS: 'Securing room', recP: 'Securing room' });
    expect(r.wantsA).toBe('Interested');
    expect(r.doesNot).toBe('Not looking');
  });
  it('each person securing a room gets one move-in task for Roy; only a consented form sign-up gets the documents email', () => {
    expect(r.roy).toHaveLength(2);
    expect(r.roy.map(x => x[1]).sort()).toEqual(['TENANT CHAIN IDS: recP', 'TENANT CHAIN IDS: recS']);
    expect(r.royDesc['TENANT CHAIN IDS: recS']).toMatch(/Right to rent/);
    expect(r.royDesc['TENANT CHAIN IDS: recS']).toMatch(/Agile Lets signs first/);
    expect(r.royDesc['TENANT CHAIN IDS: recS']).toMatch(/gas safety certificate expired/);
    expect(r.royDesc['TENANT CHAIN IDS: recP']).toMatch(/phone only/);
    expect(r.cards).toHaveLength(1);
    expect(r.cards[0][0]).toBe('docs');
    expect(r.cards[0][1]).toEqual(['recS']);
    expect(r.cards[0][3]).toEqual(['FROM: info@agilelets.co.uk', 'SUBJECT: Your room with Agile Lets: what we need to hold it']);
  });
  it('a second run raises nothing new, and an opted-out address never gets the documents email', () => {
    expect(r.again).toEqual([[], []]);
    expect(r.optedOut).toEqual([1, 0]);
  });
  it("a house's needs grow with its people: 7 people need a fire alarm certificate and an HMO licence", () => {
    const d = r.rb.recP1;
    expect(d.people).toBe(7);
    expect(d.blockers).toEqual(['gas safety certificate expired 8 Sep 2026',
      'no fire alarm certificate on file (needed with 7 people)', 'no HMO licence on file (needed with 7 people)']);
    expect(d.short).toEqual(['works', 'gas cert', 'fire alarm cert', 'HMO licence']);
    expect(d.renewals).toEqual(['electrical certificate (EICR) renews 14 Oct 2026']);
    expect(d.works.join(' ')).toMatch(/room works not done yet/);
  });
  it('an unreadable compliance book, or a house with no page, is a blocker, never a clean bill', () => {
    expect(r.noBook[0]).toMatch(/could not be read/);
    expect(r.noPage[0]).toMatch(/no page in the compliance book/);
  });
  it('a house that is not legal goes to AI Compliance once, and is red while nobody holds it', () => {
    expect(r.unowned.state).toBe('fail');
    expect(r.unowned.note).toMatch(/^Nobody is working on 5 Dalham Place/);
    expect(r.roomsMade).toEqual([['TENANT ROOMS: 5 Dalham Place', 'TENANT CHAIN IDS: recP1']]);
    expect(r.roomsDesc).toMatch(/gas safety certificate expired 8 Sep 2026/);
    expect(r.roomsDesc).toMatch(/Search every record first/);
    expect(r.roomsAgain).toEqual([]);
    expect(r.rooms.note).toMatch(/AI Compliance holds a task for 5 Dalham Place/);
  });
  it('the monitor: amber while a house is not legal, red once someone has waited 14 days on it or has no move-in task', () => {
    expect(r.rooms.state).toBe('warn');
    expect(r.rooms.note).toMatch(/^Before anyone new moves in: 5 Dalham Place: gas safety certificate expired/);
    expect(r.stuck).toBe('fail');
    expect(r.noTask.state).toBe('fail');
    expect(r.noTask.note).toMatch(/no move-in task for Roy/);
    expect(r.brief).toMatch(/^NOT WORKING: /);
  });
  it('the brief line carries the results and what stops anyone moving in', () => {
    // A past applicant securing a room is not a new sign-up.
    expect(r.funnel).toEqual({ days: 30, told: 0, signedUp: 1, qualified: 0, viewings: 0, securing: 2, movedIn: 0 });
    expect(r.briefOk).toMatch(/Now: 0 qualified, 0 viewing\(s\) booked, 2 securing a room, 0 moved in so far\./);
    expect(r.briefOk).toMatch(/Before anyone moves in: 5 Dalham Place: works, gas cert, fire alarm cert, HMO licence\.$/);
  });
  it('a reply to the documents email is noted on the person and counted', () => {
    expect(r.docsBack[0]).toMatch(/^DOCS REPLIED 25 Sep 2026$/);
    expect(r.movein6).toMatch(/documents back from 1/);
  });
  it('a sent documents email counts as contact with that person', () => {
    expect(r.settled).toEqual([['recS', '2026-09-25']]);
  });
  it("a house Kevin gave to Roy gets no fresh AI task, and the monitor names Roy instead of 'nobody'", () => {
    expect(r.givenAway).toEqual([]);
    expect(r.roomsGiven.state).toBe('warn');
    expect(r.roomsGiven.note).not.toMatch(/Nobody is working/);
    expect(r.roomsGiven.note).toMatch(/Not the AI's: 5 Dalham Place \(Kevin: Roy is dealing with this directly\)/);
    expect(r.notGiven).toBe(1);
  });
});

describe("past applicants are emailed once, 35+ by date of birth (Kevin, 30 Sep 2026)", () => {
  const r = py(`
ad = load_mod("ad", "agent-dispatch.py")
from agent_email_format import validate_submission_any
def old(i, **kw):
    kw.setdefault("stage", "Past applicant"); kw.setdefault("legacyRef", "tenant-app:2019-01-01 10:00:00")
    return lead(i, **kw)
w = world()
w["leads"] = [old("pA", email="a@example.com", dob="1970-01-01", uc="Yes", legacyRef="tenant-app:2019-06-01 10:00:00"),
              old("pB", email="b@example.com", dob="1995-01-01"),            # stage says past applicant, DOB says 31
              old("pC", email="c@example.com", dob=None),                    # no date of birth
              old("pD", email="optout@example.com", dob="1970-01-01"),       # opted out (and not a tenant)
              old("pE", email="alan@example.com", dob="1970-01-01"),         # now our tenant
              old("pF", email="f@example.com", dob="1970-01-01", stage="Waiting to turn 35"),
              old("pG", email="g@example.com", dob="1975-01-01", uc="No", legacyRef="tenant-app:2021-03-01 10:00:00"),
              old("pH", email="A@example.com", dob="1972-01-01", legacyRef="tenant-app:2018-01-01 10:00:00"),  # same address as pA
              lead("pI", email="i@example.com", stage="Qualified"),         # a form sign-up, not a past applicant
              old("pJ", email="j@example.com", dob="1970-01-01", areas=["Cambridge"])]
w["optouts"].append(rec("recO9", {O["email"]: "optout@example.com"}))
fw = FakeWriter(); tl.run(w, DAY, fw, only="past-mail", replies=lambda: [])
c = fw.cards[0]
parsed = validate_submission_any(c["output"])
out["card"] = {"kind": c["kind"], "name": c["name"], "ids": c["ids"], "to": parsed["toEach"], "from": parsed["from"],
               "subject": [l for l in c["output"].splitlines() if l.startswith("SUBJECT:")][0], "body": parsed["body"],
               "gates": [ad.carry_out_problem(c["output"]), ad.track_record_problem(c["output"], True),
                         ad.plain_summary_problem(c["plainTask"], c["plainApprove"]),
                         ad.handback_problem(c["output"], "Correspondence") or "",
                         ad.tier_match(ad.TIER1_PATTERNS, c["name"], c["description"], c["output"]) or ""]}
w["tasks"] = [task(c["name"], status="Approval", notes="TENANT CHAIN IDS: " + ",".join(c["ids"]))]
fw2 = FakeWriter(); tl.run(w, DAY, fw2, only="past-mail", replies=lambda: [])
out["again"] = len(fw2.cards)
# Sent and settled: each person is contacted once, and a week later nobody is emailed twice.
w["tasks"][0]["fields"][TK["status"]] = "Completed"
w["tasks"][0]["fields"][TK["notes"]] += "\\n\\n[25 Sep 2026 10:00 — send-email] SENT: mail-out to 2 of 2"
fw3 = FakeWriter(); tl.run(w, DAY, fw3, only="settle", replies=lambda: [])
out["settled"] = sorted([p["id"], p["fields"].get(L["lastContacted"])] for p in fw3.patches if p.get("table") == tl.T_LEADS)
fw4 = FakeWriter(); tl.run(w, DAY + timedelta(days=8), fw4, only="past-mail", replies=lambda: [])
out["weekLater"] = len(fw4.cards)
out["monitor"] = next(x for x in tl.monitor(w, DAY, tl.openings(w, DAY), [])["steps"] if x["key"] == "pastmail")
# Their replies: STOP opts them out; NO marks them not looking.
subj = "RE: Rooms in Haverhill: are you still looking?"
fw5 = FakeWriter(); tl.run(w, DAY, fw5, only="replies", replies=lambda: [
    {"id": "m1", "headers": {"from": "A <a@example.com>", "subject": subj}, "body": "STOP"},
    {"id": "m2", "headers": {"from": "G <g@example.com>", "subject": subj}, "body": "No thanks"}])
out["replies"] = sorted([p["id"], p["fields"].get(L["stage"])] for p in fw5.patches if L["stage"] in p["fields"])
out["optouts"] = fw5.optouts
`);
  it('emails only past applicants aged 35+ by date of birth, once per address, UC first, never an opt-out or a tenant', () => {
    expect(r.card.kind).toBe('pastmail');
    expect(r.card.name).toBe('TENANT PAST APPLICANTS: Haverhill 25 Sep 2026');
    expect(r.card.to).toEqual(['a@example.com', 'g@example.com']);
    expect(r.card.ids).toEqual(['pA', 'pG']);
  });
  it('the email is from info@, links the form, offers STOP, and clears every submit gate', () => {
    expect(r.card.from).toBe('info@agilelets.co.uk');
    expect(r.card.subject).toBe('SUBJECT: Rooms in Haverhill: are you still looking?');
    expect(r.card.body).toMatch(/You applied to Agile Lets for a room a few years ago/);
    expect(r.card.body).toMatch(/https:\/\/www\.agilelets\.co\.uk/);
    expect(r.card.body).toMatch(/reply STOP and we will take you off our list/);
    expect(r.card.body).not.toMatch(/airtable\.com/);
    expect(r.card.gates).toEqual(['', '', '', '', '']);
  });
  it('one card at a time, and nobody is emailed twice', () => {
    expect(r.again).toBe(0);
    expect(r.settled).toEqual([['pA', '2026-09-25'], ['pG', '2026-09-25']]);
    expect(r.weekLater).toBe(0);
    expect(r.monitor.note).toMatch(/^2 emailed so far, 0 still to email/);
  });
  it('a STOP opts them out and a NO marks them not looking', () => {
    // pH shares pA's address, so pA's STOP covers both rows.
    expect(r.replies).toEqual([['pA', 'Opted out'], ['pG', 'Not looking'], ['pH', 'Opted out']]);
    expect(r.optouts.map(x => x[0])).toEqual(['a@example.com']);
  });
});

describe("Roy is texted about each applicant, as well as emailed (Kevin, 2 Dec 2026)", () => {
  const r = py(`
import tempfile, os as _os
w = world()
w["leads"] = [lead("recA1", stage="Qualified", name="Sam Example", phone="07700 900123", dob="1971-03-24"),
              lead("recW1", stage="With Roy", name="Pat Waiting", royTask=["recOPEN"]),
              lead("recW2", stage="With Roy", name="Lee Closed", royTask=["recDONE"]),
              lead("recW3", stage="With Roy", name="Kim Unsure", royTask=["recOPEN"]),
              lead("recW4", stage="With Roy", name="Jo Failed", royTask=["recOPEN"])]
w["leads"][0]["fields"][L["moveBy"]] = "2027-01-11"
w["tasks"] = [task("TENANT VIEWINGS: Haverhill people to call 2 Oct 2026", status="Today", created="2026-10-02T08:00:00.000Z"),
              task("TENANT VIEWINGS: Haverhill people to call 1 Oct 2026", status="Completed", created="2026-10-01T08:00:00.000Z")]
w["tasks"][0]["id"], w["tasks"][1]["id"] = "recOPEN", "recDONE"
fw = FakeWriter(); fw.tx = {"recW3": {"event": "uncertain"}, "recW4": {"event": "failed"}}
_, notes, fails = tl.run(w, DAY, fw, only="viewings", replies=lambda: [])
out["texted"] = sorted(x[0] for x in fw.texts)
out["body"] = next(b for i, b, _ in fw.texts if i == "recA1")
out["newTask"] = next(t for i, _, t in fw.texts if i == "recA1")
out["notes"] = notes; out["fails"] = fails
for p_ in fw.patches: next(l for l in w["leads"] if l["id"] == p_["id"])["fields"].update(p_["fields"])
w["tasks"].append(task("TENANT VIEWINGS: Haverhill people to call 25 Sep 2026", status="Today", created="2026-09-25T09:00:00.000Z"))
w["tasks"][-1]["id"] = out["newTask"]
before = len(fw.texts); tl.run(w, DAY + timedelta(days=1), fw, only="viewings", replies=lambda: [])
out["again"] = len(fw.texts) - before
long = dict(w["leads"][0], fields=dict(w["leads"][0]["fields"], **{L["name"]: "A" * 80, L["phone"]: "0" * 60, L["areas"]: ["B" * 300]}))
out["longChars"] = len(tl.roy_text_body(long, DAY))
d = tempfile.mkdtemp()
tl.ROY_MOBILE_FILE, tl.TEXT_SWITCH, tl.ROY_TEXTED = _os.path.join(d, "m"), _os.path.join(d, "s"), _os.path.join(d, "t.json")
real = tl.Writer(True)
out["noFile"] = real.text_roy(w["leads"][0], "x", None, DAY)
open(tl.ROY_MOBILE_FILE, "w").write("07700 900999\\n")
out["switchOff"] = real.text_roy(w["leads"][0], "x", None, DAY)
open(tl.TEXT_SWITCH, "w").write("on")
out["dry"] = real.text_roy(w["leads"][0], "x", None, DAY)
out["dryLedger"] = _os.path.exists(tl.ROY_TEXTED)
class SE:
    SEND_URL = "u"; NOT_SENT_RE = re.compile("REFUSED")
    def __init__(s): s.calls = []
    def worker_call(s, url, payload):
        s.calls.append((json.load(open(tl.ROY_TEXTED))["recA1"]["event"], payload)); return {"id": "m1"}
se = SE(); tl._MODS["se"] = se
live = tl.Writer(False)
out["live"] = live.text_roy(w["leads"][0], "BODY", None, DAY)
out["ledgerAtSend"], out["payload"] = se.calls[0]
out["ledgerAfter"] = json.load(open(tl.ROY_TEXTED))["recA1"]["event"]
class Boom(SE):
    def worker_call(s, url, payload): raise SystemExit("worker error: connection reset")
tl._MODS["se"] = Boom()
try: live.text_roy(w["leads"][1], "BODY", None, DAY); out["boom"] = "no raise"
except RuntimeError as e: out["boom"] = str(e)[:60]
out["boomLedger"] = json.load(open(tl.ROY_TEXTED))["recW1"]["event"]
`);
  it('texts a new applicant and anyone already waiting on an open list, once each', () => {
    expect(r.fails).toEqual([]);
    expect(r.texted).toEqual(['recA1', 'recW1', 'recW4']);
    expect(r.again).toBe(0);
    expect(r.notes.join(' ')).toMatch(/Roy texted about Sam, Pat, Jo/);
  });
  it('never texts about a closed list, or again when a send may already have gone', () => {
    expect(r.texted).not.toContain('recW2');
    expect(r.texted).not.toContain('recW3');
  });
  it('the text says who, how old, the move date and the number, in one text', () => {
    expect(r.body).toBe('New room applicant for Haverhill: Sam Example, aged 55, on Universal Credit, wants to move by '
      + '11 Jan 2027. Mobile 07700 900123. Please call to book a viewing. The details are on your viewings email from info@. Agile Lets');
    expect(r.longChars).toBeLessThanOrEqual(300);
  });
  it('sends nothing without his mobile on file or with the text switch off, and nothing on a dry run', () => {
    expect([r.noFile, r.switchOff, r.dry]).toEqual(['off', 'off', 'dry']);
    expect(r.dryLedger).toBe(false);
  });
  it('a real send writes the ledger before it goes, from info@ to ClickSend, and an unknown outcome is never retried', () => {
    expect(r.live).toBe('sent');
    expect(r.ledgerAtSend).toBe('intent');
    expect(r.payload).toEqual({ to: '447700900999@sms.clicksend.com', from: 'info@agilelets.co.uk', subject: 'Agile Lets', text: 'BODY' });
    expect(r.ledgerAfter).toBe('sent');
    expect(r.boom).toMatch(/uncertain/);
    expect(r.boomLedger).toBe('uncertain');
  });
});

describe('adverts are ours and checked every run (Kevin, 30 Sep 2026)', () => {
  const r = py(`
w = world(); o = tl.openings(w, DAY)
out["none"] = next(x for x in tl.monitor(w, DAY, o, [])["steps"] if x["key"] == "adverts")
w["tasks"] = [task("TENANT ADVERTS: Haverhill posted 25 Sep 2026", status="Completed",
                   notes="ADVERT LIVE: SpareRoom https://www.spareroom.co.uk/1\\nADVERT LIVE: OpenRent https://www.openrent.co.uk/2")]
w["advertChecks"] = {"https://www.spareroom.co.uk/1": True, "https://www.openrent.co.uk/2": True}
out["live"] = next(x for x in tl.monitor(w, DAY, o, [])["steps"] if x["key"] == "adverts")
w["advertChecks"] = {"https://www.spareroom.co.uk/1": False, "https://www.openrent.co.uk/2": None}
out["gone"] = next(x for x in tl.monitor(w, DAY, o, [])["steps"] if x["key"] == "adverts")
fw = FakeWriter(); tl.run(w, DAY, fw, replies=lambda: [])
out["royKinds"] = [t["kind"] for t in fw.roy]
SR, OR_ = "https://www.spareroom.co.uk/1", "https://www.openrent.co.uk/2"
def ads(notes, checks):
    w["tasks"] = [task("TENANT ADVERTS: Haverhill posted 1 Sep 2026", status="Upcoming", notes=notes)]
    w["advertChecks"] = checks
    return next(x for x in tl.monitor(w, DAY, o, [])["steps"] if x["key"] == "adverts")
d = lambda n: (DAY + timedelta(days=n)).isoformat()
line = lambda until: f"ADVERT LIVE: SpareRoom {SR} FROM {d(-3)} UNTIL {until}"
out["far"] = ads(line(d(5)), {SR: True})
out["soon"] = ads(line(d(4)), {SR: True})
out["ended"] = ads(line(d(-1)) + f"\\nADVERT LIVE: OpenRent {OR_}", {SR: None, OR_: True})
out["renewed"] = ads(line(d(1)) + "\\n" + line(d(29)), {SR: True})
out["allGone"] = ads(line(d(-1)), {SR: True})
out["bothDown"] = ads(line(d(5)) + f"\\nADVERT LIVE: OpenRent {OR_}", {SR: False, OR_: False})
out["dssMove"] = tl.ADVERT_RE.findall("ADVERT LIVE: DSS Move https://www.dssmove.co.uk/property/1")
out["days"] = [tl.fmt_day(DAY + timedelta(days=n)) for n in (4, -1, -3)]
out["pages"] = [tl.advert_text_up(x) for x in (
    "Double room Haverhill Available",
    "Room to Rent in Haverhill The advertiser is not currently accepting applications",
    "Haverhill Let Agreed - This property is no longer available for rent",
    "Your property is no longer available on OpenRent 13 Fennick Way, Haverhill",
    "Room in Ely")]
`);
  it('rooms open and no advert recorded is red', () => {
    expect(r.none.state).toBe('fail');
    expect(r.none.note).toMatch(/No advert recorded as live while rooms need tenants/);
  });
  it('each recorded advert is checked: live is green, gone or unknown is amber and named', () => {
    expect(r.live.state).toBe('ok');
    expect(r.live.note).toBe('Live since 25 Sep 2026: SpareRoom, OpenRent');
    expect(r.gone.state).toBe('warn');
    expect(r.gone.note).toBe('Gone: SpareRoom (https://www.spareroom.co.uk/1); Could not check: OpenRent');
  });
  it('a page that says it was taken down is gone, although it opens and names the town (1 Dec 2026)', () => {
    expect(r.pages).toEqual([true, false, false, false, false]);
  });
  it("an advert with a last day is asked for before it ends, and is gone after it, whatever its page says", () => {
    expect(r.far.state).toBe('ok');
    expect(r.far.note).toBe(`Live since ${r.days[2]}: SpareRoom`);
    expect(r.soon.state).toBe('warn');
    expect(r.soon.note).toBe(`Renew free: SpareRoom by ${r.days[0]}`);
    expect(r.ended.state).toBe('warn');
    expect(r.ended.note).toBe(`Gone: SpareRoom (https://www.spareroom.co.uk/1, ended ${r.days[1]})`);
    expect(r.renewed.state).toBe('ok');
  });
  it('rooms free and every advert gone is red, the same as none posted', () => {
    expect(r.allGone.state).toBe('fail');
    expect(r.allGone.note).toMatch(/^No advert is live while rooms need tenants; Gone: SpareRoom/);
    expect(r.bothDown.state).toBe('fail');
  });
  it('a site name of two words is read', () => {
    expect(r.dssMove).toEqual([['DSS Move', 'https://www.dssmove.co.uk/property/1', '', '']]);
  });
  it('Roy is never handed adverts', () => {
    expect(r.royKinds).not.toContain('adverts');
  });
});

describe("Roy's replies by email reach the chain (broken 6 Oct to 1 Dec 2026)", () => {
  const r = py(`
ROY = load_mod("ad", "agent-dispatch.py").ROY_EMAIL
def w9():
    w = world()
    for i, n, e in (("recN1", "Alan Tenant", "alan@example.com"), ("recN5", "Peter Brown", "peter@example.com"),
                    ("recN6", "Walter Fenwick", "walter@example.com")):
        w["tenants"] = [t for t in w["tenants"] if t["id"] != i]
        w["tenants"].append(rec(i, {TN["name"]: n, TN["status"]: "Active", TN["rentType"]: "Universal Credit",
                                    TN["dob"]: "1965-01-01", TN["email"]: e, TN["unit"]: ["recU1"]}))
    t = task("TENANT REFERRAL CHECK: Haverhill tenants to ask 25 Sep 2026", status="Today", created="2026-09-20T08:00:00.000Z",
             notes="TENANT CHAIN IDS: recN1,recN5,recN6")
    t["id"] = "recREFCHECK000001"
    w["tasks"] = [t]
    return w
# Shaped on a real reply: one sentence wrapped over two lines, a signature, then our own email quoted.
REPLY = ("Please send out this message to all tenants\\r\\napart from Peter Brown \\r\\n\\r\\nKind regards\\r\\n\\r\\nRoy Lavin\\r\\n07000 000000\\r\\n\\r\\n"
         "On Mon, 2 Nov 2026 at 14:03, <info@agilelets.co.uk> wrote:\\r\\n\\r\\n> 1. Alan Tenant\\r\\n> 2. Peter Brown\\r\\n> Reply yes or no\\r\\n"
         "> Ref: recREFCHECK000001\\r\\n")
def msg(mid="m1", body=REPLY, frm=None, irt="<x@y>", ref=True):
    h = {"from": frm or ("Roy Lavin <%s>" % ROY), "to": "info@agilelets.co.uk", "subject": "Re: Assistant: a task is yours - TENANT"}
    if irt: h["in-reply-to"] = irt
    return {"id": mid, "internalDate": "1790412540000", "headers": h, "body": body}
w = w9(); fw = FakeWriter()
tl.run(w, DAY + timedelta(days=1), fw, only="roy", replies=lambda: [], roy_inbox=lambda: [msg()])
out["said"] = sorted([p["id"], p["fields"].get(TN["referralAsk"])] for p in fw.patches if p["table"] == tl.T_TENANTS)
notes = [p["fields"][TK["notes"]] for p in fw.patches if p["table"] == tl.T_TASKS]
out["line"] = notes[0].split("\\n\\n")[1] if notes else ""
out["closed"] = [p["fields"].get(TK["status"]) for p in fw.patches if p["table"] == tl.T_TASKS if TK["status"] in p["fields"]]
fw2 = FakeWriter(); fw2.rs = fw.rs
tl.run(w, DAY + timedelta(days=2), fw2, only="roy", replies=lambda: [], roy_inbox=lambda: [msg()])
out["again"] = fw2.patches
def tries(m):
    wx = w9(); fx = FakeWriter(); tl.run(wx, DAY, fx, only="roy", replies=lambda: [], roy_inbox=lambda: [m]); return len(fx.patches)
out["refused"] = [tries(msg(frm="Someone <roy@example.com>")), tries(msg(irt="")), tries(msg(body="All yes\\n")),
                  tries(msg(body=REPLY.replace("recREFCHECK000001", "recNOTOURS0000001")))]
out["words"] = [x[3] for x in tl.roy_mail.parse([msg(), msg("m2", "Alan yes\\n\\nOn Mon, 2 Nov 2026 at 14:03, Agile Lets <info@agilelets.co.uk>\\nwrote:\\n> Ref: recREFCHECK000001")], ROY)]
# Blank Notes are a stop, never a rebuild.
wb = w9(); wb["tasks"][0]["fields"][TK["notes"]] = ""; fb = FakeWriter()
out["blank"] = [tl.run(wb, DAY, fb, only="roy", replies=lambda: [], roy_inbox=lambda: [msg()])[2], fb.patches]
# A viewings list answered the same way moves the person on it.
wv = world(); tv = task("TENANT VIEWINGS: Haverhill people to call 20 Sep 2026", status="Today", notes="handed over"); tv["id"] = "recVIEWINGS000001"
wv["tasks"] = [tv]; wv["leads"] = [lead("recL1", name="Sam Booker", stage="With Roy", royTask=["recVIEWINGS000001"])]
fv = FakeWriter(); tl.run(wv, DAY, fv, only="roy", replies=lambda: [], roy_inbox=lambda: [msg("m9", "Booked Sam for Tuesday\\n\\n> Ref: recVIEWINGS000001")])
out["viewing"] = stages(fv)
people = [{"id": "a", "fields": {L["name"]: "Alan Tenant"}}, {"id": "p", "fields": {L["name"]: "Peter Brown"}}]
said = ["Please send out this message to all tenants\\napart from Peter Brown", "Email all of them except Alan", "I'll email you about all of them later",
        "I'll send you Alan's answer tomorrow", "Don't send it to any, not happy", "Alan yes\\npeter no"]
out["reads"] = {k: tl.roy_ask_verdicts(k, people) for k in said}
# Roy's own mail is never an opt-out.
fo = FakeWriter(); tl.run(world(), DAY, fo, only="replies", replies=lambda: [
    {"id": "o1", "headers": {"from": "Roy <%s>" % ROY, "subject": "Re: 22 Any Street"}, "body": "Please can you stop the letters to this address"}])
out["royOptout"] = fo.optouts
fo2 = FakeWriter(); tl.run(world(), DAY, fo2, only="replies", replies=lambda: [
    {"id": "o2", "headers": {"from": "X <x@example.com>", "subject": "Re: Rooms in Haverhill"}, "body": "Please can you stop the letters to this address"}])
out["otherOptout"] = len(fo2.optouts)
`);
  it('the wrapped reply: everyone is a yes but the one he named, and his list closes', () => {
    expect(r.said).toEqual([['recN1', 'Ask'], ['recN5', 'Do not ask'], ['recN6', 'Ask']]);
    expect(r.closed).toEqual(['Completed']);
  });
  it('his words stop at the quote or his signature, and land on the task with the message id', () => {
    expect(r.line).toBe('[26 Sep 2026 09:49 Roy Lavin by email, m1] Please send out this message to all tenants\napart from Peter Brown');
    expect(r.words).toEqual(['Please send out this message to all tenants\napart from Peter Brown', 'Alan yes']);
  });
  it('a reply is added to its task once', () => {
    expect(r.again).toEqual([]);
  });
  it('only a reply from Roy to our own email counts: not another sender, no reply header, no Ref, another task', () => {
    expect(r.refused).toEqual([0, 0, 0, 0]);
  });
  it('a task that reads with blank Notes is reported and left alone', () => {
    expect(r.blank[0].join()).toMatch(/blank Notes/);
    expect(r.blank[1].filter((p) => p.table === 'tblqB8b22hKBL4PF1')).toEqual([]);
  });
  it('his reply to a viewings list moves the person', () => {
    expect(r.viewing).toEqual({ recL1: 'Viewing booked' });
  });
  it.each([
    ['Please send out this message to all tenants\napart from Peter Brown', { a: 'Ask', p: 'Do not ask' }],
    ['Email all of them except Alan', { a: 'Do not ask', p: 'Ask' }],
    ["I'll email you about all of them later", {}],
    ["Don't send it to any, not happy", {}],
  ])('reads "%s"', (said, want) => {
    expect(r.reads[said]).toEqual(want);
  });
  it('a promise to answer later is never a yes', () => {
    expect(Object.values(r.reads["I'll send you Alan's answer tomorrow"])).not.toContain('Ask');
  });
  it("Roy's own mail is never an opt-out; anyone else's same words are still checked", () => {
    expect(r.royOptout).toEqual([]);
    expect(r.otherOptout).toBe(1);
  });
});

describe('every written advert or offer states one exact rent (Renters\' Rights Act 2025 s.56)', () => {
  const r = py(`
w = world(); o = tl.openings(w, DAY); towns = tl.by_town(o)
w["tenants"][0]["fields"][TN["referralAsk"]] = "Ask"
w["leads"] = [lead("pA", email="a@example.com", dob="1970-01-01", stage="Past applicant", legacyRef="tenant-app:2019-06-01 10:00:00"),
              lead("recS", name="Sam Booker", email="sam@example.com", stage="Securing room")]
def mail(c): return c["output"].split("\\n---\\n", 1)[1].split("**Carrying", 1)[0]
late = tl.RENT_VALID_TO + timedelta(days=1)
def cards(day):
    return {"mailout": [mail(c) for c in tl.mailout_cards(w, towns, day)], "quiet": [mail(c) for c in tl.mailout_cards(w, {}, day)],
            "referral": [mail(c) for c in [tl.referral_card(w, "Haverhill", towns["Haverhill"], day)] if c],
            "pastmail": [mail(c) for c in [tl.pastmail_card(w, "Haverhill", towns["Haverhill"], day)] if c],
            "docs": [mail(c) for c in [tl.docs_card(w, w["leads"][1], "Haverhill", day)] if c],
            "adverts": [t["description"] for t in [tl.adverts_task("Haverhill", towns["Haverhill"], day)] if t]}
out["now"], out["late"] = cards(DAY), cards(late)
out["rentStep"] = [next(x for x in tl.monitor(w, d, o, [])["steps"] if x["key"] == "rent") for d in (DAY, late)]
out["rents"], out["until"] = tl.ROOM_RENTS, iso(tl.RENT_VALID_TO)
fl = FakeWriter(); tl.run(w, late, fl, replies=lambda: []); out["lateRun"] = [[c["kind"] for c in fl.cards], "adverts" in [t["kind"] for t in fl.roy]]
w["book"] = {"recP1": {"id": "recP1", "required": [], "holds": {"GSC": {"state": "expired", "renewalDate": "2025-10-03"}, "EICR": {"state": "in date"}, "EPC": {"state": "due"}}}}
out["block"] = tl.listing_blockers(w, o)
out["dss"] = [b for b in tl.adverts_task("Haverhill", towns["Haverhill"], DAY, tl.listing_blockers(w, o))["description"].split("\\n\\n") if b.startswith("DSS Move")][0]
w["book"]["recP1"]["holds"]["GSC"] = {"state": "in date"}
out["clear"] = tl.listing_blockers(w, o)
m = lambda notes: next(x for x in tl.monitor(dict(world(), tasks=[task("TENANT MAILOUT: Haverhill rooms 20 Sep 2026", status="Completed", created="2026-09-20T08:00:00.000Z",
      outcome="Approved as-is", approvedAt="2026-09-21T09:00:00.000Z", notes=notes)]), DAY, o, [])["steps"] if x["key"] == "sent")
out["nothing"] = m("TENANT CHAIN IDS: recR1\\n\\n[20 Sep 2026 08:11 — agent-dispatch] SUBMITTED (round 1) as Correspondence with no new file\\n\\n[21 Sep 2026 08:00 — agent-dispatch] SUBMITTED (round 2) as Admin with no new file")
out["unsent"] = m("TENANT CHAIN IDS: recR1\\n\\n[20 Sep 2026 08:11 — agent-dispatch] SUBMITTED (round 1) as Correspondence with no new file")
`);
  it.each(['mailout', 'quiet', 'referral', 'pastmail', 'docs', 'adverts'])('%s states £897.52 a month', (kind) => {
    expect(r.now[kind].length, kind).toBeGreaterThan(0);
    for (const body of r.now[kind]) expect(body).toMatch(/£897\.52 a month/);
  });
  it('every site in the advert copy states it, and no advert says only that the rent matches a rate', () => {
    const copies = r.now.adverts[0].split('\n\n').filter((b) => /\nText: /.test(b));
    expect(copies.length).toBe(5);
    for (const c of copies) expect(c).toMatch(/The rent is £897\.52 a month/);
    expect(JSON.stringify(r.now)).not.toMatch(/rent matches/);
  });
  it("past the rate's last day nothing goes out, and the monitor says why", () => {
    expect(r.late).toEqual({ mailout: [], quiet: [], referral: [], pastmail: [], docs: [], adverts: [] });
    expect(r.lateRun[0]).not.toEqual(expect.arrayContaining(['mailout']));
    expect(r.rentStep[0].state).toBe('ok');
    expect(r.rentStep[1].state).toBe('fail');
    expect(r.rentStep[1].note).toMatch(/No exact rent on file for Haverhill/);
  });
  it('the figure is the Growth Plan one-bedroom rate for the same area, to the same date (drift test)', () => {
    const src = readFileSync(path.join(root, 'js/growth-plan-model.js'), 'utf8');
    const week = Number(src.match(/'Cambridge':\s*\{[^}]*\bb1:\s*([\d.]+)/)[1]);
    expect(Object.values(r.rents)).toEqual([(Math.round((week * 52 / 12) * 100) / 100).toFixed(2), (Math.round((week * 52 / 12) * 100) / 100).toFixed(2)]);
    expect(src).toContain(`LHA_VALID_TO = '${r.until}'`);
    expect(src).toMatch(/CB9: 'Cambridge', CB7: 'Cambridge'/);
  });
  it('DSS Move copy has no link or number, and says NOT YET for a house without its certificates', () => {
    expect(r.block).toEqual({ '5 Dalham Place': ['gas cert'] });
    expect(r.dss).toMatch(/NOT YET: needs 5 Dalham Place: gas cert/);
    expect(r.dss.split('Text: ')[1]).not.toMatch(/https?:|07\d{3}/);
    expect(r.clear).toEqual({});
  });
  it("an approved 'send nothing' is not an unsent email; an approved email that never went still is", () => {
    expect(r.nothing.state).not.toBe('fail');
    expect(r.unsent.state).toBe('fail');
  });
});

describe("Roy says which tenants get the referral email (Kevin, 30 Sep 2026)", () => {
  const r = py(`
def world2():
    w = world()
    w["tenants"].append(rec("recN5", {TN["name"]: "Peter Brown", TN["status"]: "Active", TN["rentType"]: "Universal Credit",
                                       TN["dob"]: "1965-01-01", TN["email"]: "peter@example.com", TN["unit"]: ["recU1"]}))
    return w
w = world2()
fw = FakeWriter(); tl.run(w, DAY, fw, only="referral", replies=lambda: [])
out["first"] = {"cards": [c["kind"] for c in fw.cards], "roy": [(t["kind"], t["notes"], t["reason"]) for t in fw.roy],
                "desc": fw.roy[0]["description"] if fw.roy else "", "name": fw.roy[0]["name"] if fw.roy else ""}
chk = task(fw.roy[0]["name"], status="Today", notes=fw.roy[0]["notes"])
w["tasks"] = [chk]
fw2 = FakeWriter(); tl.run(w, DAY + timedelta(days=1), fw2, only="referral", replies=lambda: [])
out["waiting"] = [len(fw2.cards), len(fw2.roy)]
out["quiet"] = next(x for x in tl.monitor(w, DAY + timedelta(days=5), tl.openings(w, DAY), [])["steps"] if x["key"] == "referral")
# Roy answers on his list: the tenants are set, the list closes, and the card goes to his yes only.
chk["fields"][TK["notes"]] += "\\n\\n[26 Sep 2026 10:00 Roy Lavin via his assistant, recREQ5] Alan yes, Peter no"
fw3 = FakeWriter(); tl.run(w, DAY + timedelta(days=1), fw3, only="roy", replies=lambda: [])
out["said"] = sorted([p["id"], p["fields"].get(TN["referralAsk"])] for p in fw3.patches if p["table"] == tl.T_TENANTS)
out["closed"] = [[p["fields"].get(TK["status"]), p["fields"].get(TK["notes"], "").splitlines()[-1]] for p in fw3.patches if p["table"] == tl.T_TASKS]
fw4 = FakeWriter(); tl.run(w, DAY + timedelta(days=1), fw4, only="referral", replies=lambda: [])
out["card"] = [[c["kind"], sorted(c["emails"]), c["description"]] for c in fw4.cards]
out["after"] = next(x for x in tl.monitor(w, DAY + timedelta(days=1), tl.openings(w, DAY), [])["steps"] if x["key"] == "referral")["note"]
# The same line read again (a reload) changes nothing: each line is read once.
fw5 = FakeWriter(); fw5.rs = fw3.rs; tl.run(w, DAY + timedelta(days=2), fw5, only="roy", replies=lambda: [])
out["reread"] = [p for p in fw5.patches if p["table"] == tl.T_TENANTS]
# An unclear answer moves nobody and shows on the monitor for a person to read.
w6 = world2(); c6 = task(out["first"]["name"], status="Today", notes=fw.roy[0]["notes"]
                         + "\\n\\n[26 Sep 2026 10:00 Roy Lavin via his assistant, recREQ6] Not sure about Alan, will check")
w6["tasks"] = [c6]
fw6 = FakeWriter(); tl.run(w6, DAY + timedelta(days=1), fw6, only="roy", replies=lambda: [])
w6["royState"] = fw6.rs
out["unclearPatches"] = [p for p in fw6.patches if p["table"] in (tl.T_TENANTS, tl.T_TASKS)]
out["unclearRoy"] = next(x for x in tl.monitor(w6, DAY + timedelta(days=1), tl.openings(w6, DAY), [])["steps"] if x["key"] == "roy")
# Roy silent past the wait: the card goes to whoever he said yes to so far (nobody here), and the
# monitor says he has not answered, never "none sent" as if the chain had stalled.
w7 = world2(); w7["tasks"] = [task(out["first"]["name"], status="Today", notes=fw.roy[0]["notes"])]
fw7 = FakeWriter(); tl.run(w7, DAY + timedelta(days=8), fw7, only="referral", replies=lambda: [])
out["silent"] = [len(fw7.cards), len(fw7.roy)]
out["silentMon"] = next(x for x in tl.monitor(w7, DAY + timedelta(days=8), tl.openings(w7, DAY), [])["steps"] if x["key"] == "referral")
# One tenant already a yes, a new one never asked: Roy is asked about the new one and the card waits for him.
w8 = world2(); w8["tenants"][0]["fields"][TN["referralAsk"]] = "Ask"
fw8 = FakeWriter(); tl.run(w8, DAY, fw8, only="referral", replies=lambda: [])
out["mixed"] = [len(fw8.cards), [t["notes"] for t in fw8.roy]]
# Roy has answered a whole list (it is closed) and said yes to Alan: Alan's email goes today, and the new
# tenant goes on a list of their own (1 Dec 2026).
w8["tasks"] = [task("TENANT REFERRAL CHECK: Haverhill tenants to ask 1 Sep 2026", status="Completed", created="2026-09-01T08:00:00.000Z", notes="TENANT CHAIN IDS: recN1")]
fw8b = FakeWriter(); tl.run(w8, DAY, fw8b, only="referral", replies=lambda: [])
out["settled"] = [[c["emails"] for c in fw8b.cards], [t["notes"] for t in fw8b.roy]]

people = [{"id": "a", "fields": {L["name"]: "Alan Tenant"}}, {"id": "p", "fields": {L["name"]: "Peter Brown"}},
          {"id": "w", "fields": {L["name"]: "Walter Fenwick"}}]
said = ["Alan yes, Peter no", "Yes Alan, no Peter", "Alan yes Peter no", "All yes except Peter",
        "All fine apart from Peter, don't ask him", "Don't ask Alan. Peter is happy to help", "Not sure about Alan",
        "Alan isn't happy with us", "Peter no problem", "Thanks, will get back to you", "Alan yes.\\nAlan no",
        "Walter - no, he's in arrears", "Alan and Peter yes, Walter no", "Alan might be happy to help"]
out["reads"] = {k: tl.roy_ask_verdicts(k, people) for k in said}
`);
  it('asks Roy first, naming each tenant and where they live, and raises no email card', () => {
    expect(r.first.cards).toEqual([]);
    expect(r.first.roy).toHaveLength(1);
    const [kind, notes, reason] = r.first.roy[0];
    expect(kind).toBe('refcheck');
    expect(notes).toBe('TENANT CHAIN IDS: recN1,recN5');
    expect(reason).toMatch(/Kevin, 30 Sep 2026/);
    expect(r.first.name).toBe('TENANT REFERRAL CHECK: Haverhill tenants to ask 25 Sep 2026');
    expect(r.first.desc).toMatch(/1\. Alan Tenant, Room 1, 5 Dalham Place/);
    expect(r.first.desc).toMatch(/2\. Peter Brown, Room 1, 5 Dalham Place/);
    // Under 35, not on UC, or opted out: never on Roy's list.
    expect(r.first.desc).not.toMatch(/Young Tenant|New Person|Stopped Tenant/);
    expect(r.first.desc).toMatch(/how happy they are with us/);
  });
  it('waits while Roy has the list, and says so when he has been quiet 3 days', () => {
    expect(r.waiting).toEqual([0, 0]);
    expect(r.quiet.state).toBe('warn');
    expect(r.quiet.note).toMatch(/Roy has not said which tenants to email \(asked 25 Sep 2026\)/);
    expect(r.quiet.note).not.toMatch(/none in/);
  });
  it("Roy's answer sets each tenant, closes his list, and the card goes to his yes only", () => {
    expect(r.said).toEqual([['recN1', 'Ask'], ['recN5', 'Do not ask']]);
    expect(r.closed).toEqual([['Completed', '[26 Sep 2026 — tenant-leads] Roy has answered for all 2: 1 to ask, 1 to leave alone.']]);
    expect(r.card).toHaveLength(1);
    expect(r.card[0][0]).toBe('referral');
    expect(r.card[0][1]).toEqual(['alan@example.com']);
    expect(r.card[0][2]).toMatch(/Roy said to ask: Alan Tenant\.$/);
    expect(r.after).toMatch(/Haverhill: Roy says ask 1, leave 1 alone, 0 not answered/);
    expect(r.reread).toEqual([]);
  });
  it('an unclear answer moves nobody, keeps the list open, and shows on the monitor', () => {
    expect(r.unclearPatches).toEqual([]);
    expect(r.unclearRoy.state).toBe('warn');
    expect(r.unclearRoy.note).toMatch(/moved nobody .*TENANT REFERRAL CHECK/);
  });
  it('a tenant never asked goes on a new list for Roy, and the card waits for his answer', () => {
    expect(r.mixed).toEqual([0, ['TENANT CHAIN IDS: recN5']]);
  });
  it('once he has answered a whole list, his yeses never wait for a newcomer he has not been asked about', () => {
    expect(r.settled).toEqual([[['alan@example.com']], ['TENANT CHAIN IDS: recN5']]);
  });
  it('Roy silent past a week: no card while he has said yes to nobody, and the monitor names the silence', () => {
    expect(r.silent).toEqual([0, 0]);
    expect(r.silentMon.state).toBe('warn');
    expect(r.silentMon.note).toMatch(/Roy has not said which tenants to email/);
  });
  it.each([
    ['Alan yes, Peter no', { a: 'Ask', p: 'Do not ask' }],
    ['Yes Alan, no Peter', { a: 'Ask', p: 'Do not ask' }],
    ['Alan yes Peter no', { a: 'Ask', p: 'Do not ask' }],
    ['All yes except Peter', { a: 'Ask', p: 'Do not ask', w: 'Ask' }],
    ["All fine apart from Peter, don't ask him", { a: 'Ask', p: 'Do not ask', w: 'Ask' }],
    ["Don't ask Alan. Peter is happy to help", { a: 'Do not ask', p: 'Ask' }],
    ['Not sure about Alan', { a: 'unclear' }],
    ["Alan isn't happy with us", { a: 'Do not ask' }],
    ['Peter no problem', { p: 'Ask' }],
    ['Thanks, will get back to you', {}],
    ['Alan yes.\nAlan no', { a: 'unclear' }],
    ["Walter - no, he's in arrears", { w: 'Do not ask' }],
    ['Alan and Peter yes, Walter no', { a: 'Ask', p: 'Ask', w: 'Do not ask' }],
    ['Alan might be happy to help', { a: 'unclear' }],
  ])('reads "%s"', (said, want) => {
    expect(r.reads[said]).toEqual(want);
  });
});

describe('the second form: documents from a person securing a room (Kevin, 25 Sep 2026)', () => {
  const r = py(`
w = world()
w["leads"] = [lead("recS", name="Sam Secure", stage="Securing room", email="sam@example.com")]
fw = FakeWriter(); tl.run(w, DAY, fw, only="move-in", replies=lambda: [])
out["docsBody"] = [c["output"] for c in fw.cards if c["kind"] == "docs"][0]
wd = world(); wd["linkLive"] = False; wd["leads"] = [lead("recS", name="Sam Secure", stage="Securing room", email="sam@example.com")]
fwd = FakeWriter(); tl.run(wd, DAY, fwd, only="move-in", replies=lambda: [])
out["deadLink"] = ([c["kind"] for c in fwd.cards], [t["kind"] for t in fwd.roy])
# A submission with Sam's id: linked, stamped and handed to Compliance once.
w["docs"] = [rec("recDOC1", {tl.D["name"]: "Sam Secure", tl.D["leadId"]: "recS", tl.D["refName"]: "Pat Landlord",
                             tl.D["refContact"]: "07000 000000", tl.D["refIs"]: "Previous landlord"}),
             rec("recDOC2", {tl.D["name"]: "Nobody", tl.D["leadId"]: "recNOPE"})]
fw2 = FakeWriter(); made = []
fw2.create_task = lambda name, desc, notes="": made.append((name, desc, notes)) or "recCHECK"
tl.run(w, DAY, fw2, only="docs-in", replies=lambda: [])
out["docRows"] = {p["id"]: p["fields"] for p in fw2.patches if p.get("table") == tl.T_DOCS}
out["leadNotes"] = [p["fields"].get(L["notes"]) for p in fw2.patches if p["id"] == "recS"]
out["check"] = [(n, notes) for n, d, notes in made]
out["checkDesc"] = made[0][1] if made else ""
for d in w["docs"]: d["fields"].update(out["docRows"].get(d["id"], {}))
fw3 = FakeWriter(); made3 = []
fw3.create_task = lambda name, desc, notes="": made3.append(name) or "x"
tl.run(w, DAY, fw3, only="docs-in", replies=lambda: [])
out["again"] = made3
w["tasks"] += [task(t["name"], status="Today", notes=t["notes"]) for t in fw.roy]
w["tasks"] += [task(c["name"], status="Approval", notes="TENANT CHAIN IDS: " + ",".join(c["ids"])) for c in fw.cards]
m = tl.monitor(w, DAY, tl.openings(w, DAY), [])
out["movein"] = next(x for x in m["steps"] if x["key"] == "movein")
`);
  it('the documents email links to the second form with the person\'s id, and goes even while the short link is dead', () => {
    // The second form's link carries the person's id, so it stays an Airtable link (Kevin accepted it).
    expect(r.docsBody).toMatch(/https:\/\/airtable\.com\/appnqjDpqDniH3IRl\/shrNbmUzIT32hKHje\?prefill_Lead\+ID=recS&hide_Lead\+ID=true/);
    expect(r.docsBody).toMatch(/reply to this email with them instead/);
    // It carries no short link, so a dead short link does not hold it.
    expect(r.deadLink).toEqual([['docs'], ['movein']]);
  });
  it('a submission is linked to its person, stamped, and its check handed to Compliance once', () => {
    expect(Object.values(r.docRows.recDOC1)).toContain('Linked');
    expect(Object.values(r.docRows.recDOC2)).toEqual(['No match']);
    expect(r.leadNotes[0]).toMatch(/DOCS REPLIED 25 Sep 2026 \(form\)/);
    expect(r.check).toEqual([['TENANT DOCS CHECK: Sam Secure 25 Sep 2026', 'TENANT CHAIN IDS: recS,recDOC1']]);
    expect(r.checkDesc).toMatch(/Pat Landlord \(07000 000000, their previous landlord\)/);
    expect(r.checkDesc).toMatch(/never either of those here/);
    expect(r.again).toEqual([]);
  });
  it('the monitor counts the documents back and shows a form that matched nobody', () => {
    expect(r.movein.note).toMatch(/documents back from 1/);
    expect(r.movein.note).toMatch(/1 document form\(s\) matched nobody/);
  });
});

describe('the monitor reports what did NOT happen', () => {
  const r = py(`
w = world()
o = tl.openings(w, DAY)
m1 = tl.monitor(w, DAY, o, [])
w["tasks"] = [task("TENANT MAILOUT: Haverhill rooms 20 Sep 2026", status="Completed", created="2026-09-20T08:00:00.000Z",
                   outcome="Approved as-is", approvedAt="2026-09-21T09:00:00.000Z", notes="")]
w["leads"] = [lead("recNEW", stage="New", dob=None, created="2026-09-20T08:00:00.000Z")]
m2 = tl.monitor(w, DAY, o, [])
w["tasks"][0]["fields"][TK["notes"]] = "[21 Sep 2026 09:05 — send-email] PARTIAL: mail-out \\"x\\" to 1 address(es)"
m3 = tl.monitor(w, DAY, o, [])
w["tasks"][0]["fields"][TK["notes"]] += "\\n[22 Sep 2026 09:05 — send-email] SENT: mail-out \\"x\\" to 1 address(es)"
m4 = tl.monitor(w, DAY, o, [])
s = lambda m: {x["key"]: x["state"] for x in m["steps"]}
wv = world()
wv["tasks"] = [task("TENANT VIEWINGS: Haverhill people to call 25 Sep 2026", status="Today")]
vid = wv["tasks"][0]["id"]
wv["leads"] = [lead("recP1x", stage="Past applicant", legacyRef="tenant-app:2019-01-01 10:00:00", royTask=[vid]),
               lead("recW1", stage="With Roy")]
viewNote = [x["note"] for x in tl.monitor(wv, DAY, o, [])["steps"] if x["key"] == "viewings"][0]
big = dict(m1, run=["x" * 1000] * 200)
out = {"none": s(m1), "unsent": s(m2), "partial": s(m3), "sent": s(m4), "worst1": m1["worst"], "viewNote": viewNote,
       "payloadParses": bool(json.loads(tl.payload_json(big, limit=5000)))}
`);
  it('open rooms and no mail-out or adverts is a failure; no sign-ups before the first mail-out is not', () => {
    expect(r.none.mailout).toBe('fail');
    expect(r.none.adverts).toBe('fail');
    expect(r.none.leads).toBe('idle');
    expect(r.worst1).toBe('fail');
  });
  it('an approved card with no SENT stamp a day later is a failure, and so is a PARTIAL one', () => {
    expect(r.unsent.sent).toBe('fail');
    expect(r.partial.sent).toBe('fail');
    expect(r.sent.sent).toBe('ok');
  });
  it('a sign-up with no date of birth is flagged to watch, not a broken chain', () => {
    expect(r.unsent.screening).toBe('warn');
  });
  it("the viewings note counts past applicants on Roy's open list, not only sign-ups", () => {
    expect(r.viewNote).toBe('Roy has 1 sign-up(s) and 1 past applicant(s) to call');
  });
  it('an oversized report is trimmed and still parses', () => {
    expect(r.payloadParses).toBe(true);
  });
});

describe('the silent-zero control', () => {
  it('refuses to run on an empty read', () => {
    // 29 Sep 2026: the control used to run AFTER the live link check and the
    // compliance-book read, so this test made real network calls, took about
    // 5.4 s and timed out under load. The control now runs straight after the
    // reads. Back-test: on the old load() linkCalled is true.
    const r = py(`
tl.fetch_all = lambda table, params=None: []
called = []
tl.link_works = lambda *a, **k: called.append("link") or True
try:
    tl.load(DAY); out["raised"] = False
except RuntimeError as e:
    out["raised"] = True; out["msg"] = str(e)
out["linkCalled"] = bool(called)
`);
    expect(r.raised).toBe(true);
    expect(r.msg).toMatch(/control failed/);
    expect(r.linkCalled).toBe(false);
  });
});
