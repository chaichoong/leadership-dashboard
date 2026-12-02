import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DISPATCH = resolve(ROOT, 'scripts/agent-dispatch.py');

// THE MATTER SHEET (2 Dec 2026). Kevin corrected 32 approval cards in a fortnight with some form of
// "use what we already hold": the fact sat in an earlier task, an earlier note of his, an email, a brain
// page or a record. The queue a run is handed now carries, for every worklist item, a sheet built by code:
// KEVIN SAID BEFORE (his full notes on other tasks of the same matter, house, managing agent or contact),
// THE MATTER SO FAR (tasks and emails, oldest first) and WHAT WE HOLD (the house row, brain pages named for
// the house, agent or people in the task, form facts).
//
// Everything here drives the real code: cmd_queue, cmd_matter_sheet and scripts/matter_sheet.py through
// the dispatcher. Airtable is a fake `_request` over an in-memory table (it ignores the formula, so the
// sheet's own Python filters are what is tested), Gmail is a fake history_gmail, the brain vault is a temp
// folder. Every name, address, id and date is invented.

const PRE = `
import importlib.util, json, os, io, sys, contextlib, types, tempfile, urllib.request, urllib.parse
def boom(*a, **k): raise RuntimeError("network call in a test")
urllib.request.urlopen = boom
spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
ms = m.matter_sheet
AF = m.AF
STATE = tempfile.mkdtemp(); m.STATE_DIR = STATE
VAULT = tempfile.mkdtemp()
for sub in ("Knowledge", "People", "Decisions"):
    os.makedirs(os.path.join(VAULT, sub))
def page(folder, name, text):
    with open(os.path.join(VAULT, folder, name), "w") as fh: fh.write(text)
os.environ[ms.VAULT_ENV] = VAULT
os.environ[ms.FORM_FACTS_ENV] = os.path.join(VAULT, "no-form-facts.json")
TASKS = {}
MODE = {"list": "ok"}
def task(i, name, created="2026-11-10T09:00:00.000Z", sender="", desc="", fh="", box="", notes="", props=(), status="Today",
         tenants=()):
    f = {AF["name"]: name, AF["status"]: {"name": status}, AF["description"]: desc, AF["feedbackHistory"]: fh,
         AF["approvalFeedback"]: box, AF["notes"]: notes, AF["inboundSender"]: sender}
    if props: f[ms.TASK_PROPERTIES] = list(props)
    if tenants: f[ms.TASK_TENANTS] = list(tenants)
    TASKS[i] = {"id": i, "createdTime": created, "fields": f}
def fake_request(method, path, body=None):
    assert method == "GET", method
    table, _, rest = path.lstrip("/").partition("?")
    if "/" in table:
        tid = table.split("/", 1)[1]
        return json.loads(json.dumps(TASKS[tid]))
    if MODE["list"] == "no-records":
        return {"error": {"type": "INVALID_FILTER_BY_FORMULA"}}
    return {"records": [json.loads(json.dumps(t)) for t in TASKS.values()]}
m._request = fake_request
BOOK = [{"id": "recHOUSE1", "name": "12 Example Road, Testtown, TT1 1AA", "short": "12 Example Road", "kind": "Single Let",
         "manager": "Sample Lettings", "managerEmail": "desk@sample-lettings.test", "bedrooms": 3, "postcode": "TT1 1AA",
         "holds": {"EICR": {"state": "in date", "renewalDate": "2029-01-01"}}, "issues": []},
        {"id": "recHOUSE2", "name": "4 Other Lane, Testtown", "short": "4 Other Lane", "kind": "HMO", "manager": "Us Ourselves",
         "managerEmail": "", "bedrooms": 5, "holds": {}, "issues": []},
        {"id": "recHOUSE3", "name": "6 Third Close, Testtown", "short": "6 Third Close", "kind": "Single Let", "manager": "Us Ourselves",
         "managerEmail": "", "bedrooms": 2, "holds": {}, "issues": []}]
m.compliance_book_pages = lambda refresh=False: json.loads(json.dumps(BOOK))
EMAILS = []
GMAIL_CALLS = []
def fake_gmail(terms, days, accounts=None, max_pages=3):
    GMAIL_CALLS.append(terms)
    return list(EMAILS), ""
m.history_gmail = fake_gmail
def sheet(tid, as_at=None):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        m.cmd_matter_sheet(types.SimpleNamespace(task=tid, as_at=as_at))
    return buf.getvalue()
def section(text, title):
    order = ["KEVIN SAID BEFORE", "THE MATTER SO FAR", "WHAT WE HOLD"]
    start = text.index("\\n" + title + "\\n")
    nxt = [text.index("\\n" + t + "\\n") for t in order[order.index(title) + 1:] if ("\\n" + t + "\\n") in text]
    return text[start:min(nxt) if nxt else len(text)]
def out(x): print(json.dumps(x))
# The task being worked, and a sibling on the same matter (same sender) carrying a long note of Kevin's.
task("recWORK", "INBOUND: Sample Lettings asks about access at 12 Example Road", sender="Desk <desk@sample-lettings.test>",
     props=["recHOUSE1"], created="2026-11-25T10:00:00.000Z")
LONG = ("The managing agent holds the key safe code, so contractors must ring them, never Roy.\\n"
        "Second line of the same note: always copy them in on any booking at this house.\\n"
        + "Third line, padded past the old 220 character cut so the test sees the whole note survive. " * 3).strip()
task("recSIB", "INBOUND: Sample Lettings key safe question", sender="desk@sample-lettings.test",
     created="2026-11-20T10:00:00.000Z",
     fh="[2026-11-21 09:00] " + LONG + "\\n\\n[2026-11-22 10:00] Knocked back to 2026-11-23 09:00\\n\\n"
        "[2026-11-22 11:00] Approved as-is\\n\\n[2026-11-23 08:00] REASSIGNED TO CEO by agent-dispatch: bounced\\n\\n"
        "[2026-11-24 12:00] Knocked back to 2026-11-30: waiting for the agent's reply about the code",
     notes="[20 Nov 2026 10:05 — agent-dispatch] SUBMITTED (round 1) as Correspondence with no new file\\n"
           "[21 Nov 2026 11:00 — send-email] SENT: email to desk@sample-lettings.test")
`;

function py(snippet, env = {}) {
  const res = execFileSync('python3', ['-c', PRE + snippet], {
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env },
  });
  return JSON.parse(res.trim().split('\n').pop());
}

describe('the matter sheet', () => {
  it("carries Kevin's whole multi-line note from a sibling task, and leaves out snoozes, bare verdicts and robot lines", () => {
    const r = py(`
s = sheet("recWORK")
k = section(s, "KEVIN SAID BEFORE")
out({"k": k, "order": [s.index("KEVIN SAID BEFORE"), s.index("THE MATTER SO FAR"), s.index("WHAT WE HOLD")]})
`);
    expect(r.order[0]).toBeLessThan(r.order[1]);
    expect(r.order[1]).toBeLessThan(r.order[2]);
    expect(r.k).toContain('The managing agent holds the key safe code, so contractors must ring them, never Roy.');
    expect(r.k).toContain('Second line of the same note: always copy them in on any booking at this house.');
    // The whole note, past the TRACK RECORD's old 220-character cut.
    expect(r.k).toContain('Third line, padded past the old 220 character cut so the test sees the whole note survive. Third line');
    expect(r.k).toContain('recSIB');
    expect(r.k).toContain('same matter');
    // A knock-back with his reason is his words; a bare one is a snooze and stays out.
    expect(r.k).toContain("waiting for the agent's reply about the code");
    expect(r.k).not.toMatch(/Knocked back to 2026-11-23 09:00/);
    expect(r.k).not.toMatch(/Approved as-is/);
    expect(r.k).not.toMatch(/REASSIGNED TO CEO/);
  });

  it('says why a note is there: a same-house note says "same house", and an address alone never joins the matter', () => {
    const r = py(`
task("recHOUSEMATE", "MAINTENANCE: boiler at 12 Example Road", created="2026-10-01T09:00:00.000Z",
     sender="plumber@pipes.test", fh="[2026-10-02 09:00] The boiler here is a combi, no tank in the loft.")
s = sheet("recWORK")
out({"k": section(s, "KEVIN SAID BEFORE"), "mt": section(s, "THE MATTER SO FAR")})
`);
    expect(r.k).toContain('The boiler here is a combi, no tank in the loft.');
    expect(r.k).toMatch(/recHOUSEMATE[^\n]*\(same house\)/);
    // The house's other job is not on the matter: the matter is the sender and the references.
    expect(r.mt).not.toContain('recHOUSEMATE');
    expect(r.mt).toContain('recSIB');
  });

  it('--as-at hides every note, stamp, task and email dated at or after that moment', () => {
    const r = py(`
EMAILS[:] = [{"date": "2026-11-21 10:00", "text": "Desk <desk@sample-lettings.test>: Re: key safe", "link": "https://mail.test/a"},
             {"date": "2026-11-28 10:00", "text": "Desk <desk@sample-lettings.test>: LATER reply", "link": "https://mail.test/b"}]
task("recLATER", "INBOUND: Sample Lettings LATER task", sender="desk@sample-lettings.test", created="2026-11-27T10:00:00.000Z",
     fh="[2026-11-27 12:00] A LATER note of Kevin's")
s = sheet("recWORK", as_at="2026-11-21T10:30:00Z")
full = sheet("recWORK")
out({"s": s, "full": full})
`);
    expect(r.full).toContain('LATER reply');
    expect(r.full).toContain('A LATER note');
    expect(r.full).toContain('recLATER');
    expect(r.s).toContain('The managing agent holds the key safe code');
    expect(r.s).toContain('Re: key safe');
    expect(r.s).not.toContain('LATER reply');
    expect(r.s).not.toContain('A LATER note');
    expect(r.s).not.toContain('recLATER');
    expect(r.s).not.toContain("waiting for the agent's reply about the code");   // stamped 24 Nov
    expect(r.s).not.toContain('SENT: email');                                    // 21 Nov 11:00 London
    expect(r.s).toMatch(/NOT CHECKED: built as at/);
  });

  it('matches a brain page by its whole file name: a short name inside a longer word never matches', () => {
    const r = py(`
page("Knowledge", "Sample Lettings.md", "Sample Lettings manages 12 Example Road.\\nNOT CHECKED (1 Dec 2026): the new fee is not confirmed.\\nChecked against live records: 1 Dec 2026.")
page("Knowledge", "EE.md", "The phone company page.")
page("People", "Ann Sample.md", "Ann is the tenant.")
page("People", "Ample.md", "A person page that must not match inside Sample.")
page("Knowledge", "12 Example Road.md", "The lockbox is by the back door.")
TASKS["recWORK"]["fields"][AF["description"]] = "Agency FEES rose. Ann Sample says the fleet sleeps. Annsample is one word."
s = sheet("recWORK")
h = section(s, "WHAT WE HOLD")
out({"h": h})
`);
    expect(r.h).toContain('Knowledge/Sample Lettings.md');
    expect(r.h).toContain('Knowledge/12 Example Road.md');
    expect(r.h).toContain('The lockbox is by the back door.');
    expect(r.h).toContain('People/Ann Sample.md');
    expect(r.h).not.toContain('EE.md');        // "FEES"
    expect(r.h).not.toContain('Ample.md');     // inside "Sample" and "Annsample"
    // The page's own flag is printed first, then its checked line.
    const flag = r.h.indexOf('FLAG ON THE PAGE: NOT CHECKED (1 Dec 2026)');
    expect(flag).toBeGreaterThan(-1);
    expect(r.h.indexOf('Checked against live records: 1 Dec 2026.')).toBeGreaterThan(flag);
  });

  it('an unreadable vault is said, and the queue still builds', () => {
    const r = py(`
os.environ[ms.VAULT_ENV] = "/nonexistent/od-test-vault"
q = {"worklist": [{"id": "recWORK"}], "counts": {"worklist": 1}}
m.build_queue = lambda args=None: q
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    m.cmd_queue(None)
got = json.loads(buf.getvalue())
out({"sheet": got["worklist"][0]["matterSheet"], "counts": got["counts"]})
`);
    expect(r.sheet).toMatch(/WHAT WE HOLD\n[^\n]*\nNOT CHECKED: the brain vault at \/nonexistent\/od-test-vault could not be read/);
    expect(r.sheet).toContain('KEVIN SAID BEFORE');
    expect(r.counts.matterSheetsBuilt).toBe(1);
  });

  it('a reply with no records key is a failed read, said in words, never "none found"', () => {
    const r = py(`
MODE["list"] = "no-records"
s = sheet("recWORK")
out({"k": section(s, "KEVIN SAID BEFORE"), "mt": section(s, "THE MATTER SO FAR")})
`);
    expect(r.k).toMatch(/NOT CHECKED: Kevin's notes on other tasks could not be read: .*no records key/);
    expect(r.mt).toMatch(/NOT CHECKED: the task board could not be searched for this matter: .*no records key/);
  });

  it('a queue past its time budget gives the rest a sheet that says NOT BUILT and names the command', () => {
    const r = py(`
task("recW2", "INBOUND: a second job", sender="other@else.test")
task("recW3", "INBOUND: a third job", sender="third@else.test")
import itertools
ticks = itertools.chain([0, 0], itertools.repeat(500))
real_ctx = ms.Context
ms.Context = lambda d, budget=None, clock=None: real_ctx(d, budget=100, clock=lambda: next(ticks))
q = {"worklist": [{"id": "recWORK"}, {"id": "recW2"}, {"id": "recW3"}], "counts": {"worklist": 3}}
line = ms.attach_to_queue(q, m._ThisModule())
out({"line": line, "sheets": [w["matterSheet"] for w in q["worklist"]], "counts": q["counts"], "summary": q["matterSheetSummary"]})
`);
    expect(r.sheets[0]).toContain('KEVIN SAID BEFORE');
    expect(r.sheets[1]).toContain('NOT BUILT: time budget');
    expect(r.sheets[1]).toContain('python3 scripts/agent-dispatch.py matter-sheet recW2');
    expect(r.sheets[2]).toContain('matter-sheet recW3');
    expect(r.counts.matterSheetsBuilt).toBe(1);
    expect(r.counts.matterSheetsNotBuilt).toBe(2);
    expect(r.summary).toBe('matter sheets: 1 built of 3 worklist items, 2 not built (time budget)');
  });

  it("the size cap cuts the matter and the brain pages first and keeps every note of Kevin's", () => {
    const r = py(`
ms.SHEET_MAX_CHARS = 6000
for n in range(6):
    page("Knowledge", f"12 Example Road part {n}.md", ("Long page text about the house. " * 80))
page("Knowledge", "Sample Lettings.md", "Agent page. " * 200)
for n in range(60):
    task(f"recOLD{n:02d}", f"INBOUND: Sample Lettings old item {n}", sender="desk@sample-lettings.test",
         created=f"2026-10-{1 + n % 28:02d}T09:00:00.000Z")
s = sheet("recWORK")
out({"s": s, "len": len(s), "k": section(s, "KEVIN SAID BEFORE"), "mt": section(s, "THE MATTER SO FAR"), "h": section(s, "WHAT WE HOLD")})
`);
    expect(r.len).toBeLessThanOrEqual(6000);
    expect(r.k).toContain('Third line, padded past the old 220 character cut so the test sees the whole note survive. Third line');
    expect(r.k).not.toMatch(/cut for size/);
    expect(r.mt).toMatch(/NOT CHECKED: cut for size: the \d+ oldest line\(s\) of the matter are left out/);
    expect(r.h).toMatch(/NOT CHECKED: cut for size: \d+ brain page\(s\) left out/);
  });

  it('writes each sheet beside the queue file, and the counts match the worklist', () => {
    const r = py(`
qdir = tempfile.mkdtemp()
qpath = os.path.join(qdir, "queue.json")
os.environ["AGENT_RUN_QUEUE"] = qpath
task("recW2", "INBOUND: a second job", sender="other@else.test")
q = {"worklist": [{"id": "recWORK"}, {"id": "recW2"}], "counts": {"worklist": 2}}
m.build_queue = lambda args=None: q
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    m.cmd_queue(None)
printed = json.loads(buf.getvalue())
saved = json.load(open(qpath))
files = sorted(os.listdir(os.path.join(qdir, "matter-sheets")))
same = all(open(os.path.join(qdir, "matter-sheets", w["id"] + ".md")).read() == w["matterSheet"] for w in saved["worklist"])
out({"files": files, "same": same, "counts": printed["counts"], "summary": printed["matterSheetSummary"],
     "gmail": len(GMAIL_CALLS), "leftovers": [f for f in os.listdir(os.path.join(qdir, "matter-sheets")) if f.endswith(".tmp")]})
`);
    expect(r.files).toEqual(['recW2.md', 'recWORK.md']);
    expect(r.same).toBe(true);
    expect(r.leftovers).toEqual([]);
    expect(r.counts.worklist).toBe(2);
    expect(r.counts.matterSheetsBuilt).toBe(2);
    expect(r.counts.matterSheetsNotBuilt).toBe(0);
    expect(r.summary).toBe('matter sheets: 2 built of 2 worklist items');
    expect(r.gmail).toBe(2);           // Gmail searched once per item
  });

  it('a task with nothing found still gets a sheet that says what was searched', () => {
    const r = py(`
task("recLONE", "Think about the spring plan", created="2026-11-01T09:00:00.000Z")
s = sheet("recLONE")
out({"s": s})
`);
    expect(r.s).toMatch(/KEVIN SAID BEFORE\nsearched: other tasks of this matter; no house \(none linked or named\); no managing agent that names a matter; no contact/);
    expect(r.s).toContain('- none found');
    expect(r.s).toMatch(/THE MATTER SO FAR\nsearched: tasks for nothing \(no sender, no reference\)/);
    expect(r.s).toContain('NOT CHECKED: Gmail was not searched: the task has no sender address and no reference');
    expect(r.s).toMatch(/WHAT WE HOLD\nsearched: the Properties row and compliance page, the brain vault's file names, the form facts file/);
    expect(r.s).toContain('- house: none placed');
  });
});
