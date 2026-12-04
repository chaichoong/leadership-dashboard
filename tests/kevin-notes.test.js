// Guards KEVIN'S RECENT NOTES (scripts/kevin_notes.py, called by `agent-dispatch.py queue`).
//
// WHY THIS EXISTS (2 Dec 2026)
// A matched briefing sheet per task was built first and removed: on corrections it had never seen it carried
// what Kevin had to repeat on 3 of 24, and an attack proved six faults, among them a tier-1 note copied onto an
// ordinary task and a note split at a date-like line. Its replacement matches nothing: each agent gets a file of
// every note Kevin wrote in the last 30 days on a card it raised. These tests hold the few rules that design
// still has: the tier-1 fence (the card and his own words), the exact stamp split, what is left out, the agent
// fence, shared file ids, the window, the cap, the files beside the queue, and that nothing here can break the
// queue. There is no cache: a cached tier mark went stale.
//
// Every name and word below is invented.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DISPATCH = resolve(ROOT, 'scripts/agent-dispatch.py');

// Two real agent register rows (agent records, not people): the Compliance agent and the rent agent.
const A = 'recwWvBju2ycB63i4';   // property-administration
const B = 'rec7aHLK1Q8fMLRXH';   // cash-flow-voids

// cfg.records: [{id, name, by, team, description, notes, fh: [[daysAgo, text], ...] | raw string, live}]
// cfg.worklist: [{id, agentId, tier1}]
// cfg.mode: 'ok' | 'raise' | 'exit' | 'norecords'; cfg.counts: what the fake build_queue puts in counts
function run(cfg) {
  const script = `
import importlib.util, json, io, os, sys, tempfile, contextlib, types
from datetime import datetime, timedelta, timezone
from urllib.parse import unquote_plus
cfg = json.loads(${JSON.stringify(JSON.stringify(cfg))})
tmp = tempfile.mkdtemp()
qpath = os.path.join(tmp, "run", "queue.json")
os.environ["AGENT_RUN_QUEUE"] = qpath
spec = importlib.util.spec_from_file_location("d", ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
m.STATE_DIR = tmp
AF = m.AF
now = datetime.now(timezone.utc)
def fh_of(r):
    if isinstance(r.get("fh"), str):
        return r["fh"]
    parts = []
    for days, text in r.get("fh") or []:
        parts.append("[" + (now - timedelta(days=days)).strftime("%Y-%m-%d %H:%M") + "] " + text)
    return "\\n\\n".join(parts)
recs = []
for r in cfg.get("records") or []:
    f = {AF["name"]: r["name"], AF["feedbackHistory"]: fh_of(r)}
    if r.get("by"): f[AF["sentForApprovalBy"]] = [r["by"]]
    if r.get("team"): f[AF["teamMember"]] = [r["team"]]
    if r.get("live"): f[AF["approvalFeedback"]] = r["live"]
    if r.get("description"): f[AF["description"]] = r["description"]
    if r.get("notes"): f[AF["notes"]] = r["notes"]
    recs.append({"id": r["id"], "fields": f})
calls = []
def fake_request(method, path, body=None):
    calls.append(unquote_plus(path))
    mode = cfg.get("mode", "ok")
    if mode == "raise": raise RuntimeError("HTTP 503 from the invented test")
    if mode == "exit": raise SystemExit("ERROR: the invented read gave up")
    if mode == "norecords": return {"error": {"type": "INVALID_FILTER"}}
    page = int(path.split("offset=p")[1].split("&")[0]) if "offset=p" in path else 0
    chunk = recs[page * 2:page * 2 + 2]
    out = {"records": chunk}
    if page * 2 + 2 < len(recs): out["offset"] = "p" + str(page + 1)
    return out
m._request = fake_request
def fake_build_queue(args=None):
    return {"worklist": [dict(w, name="Invented task " + w["id"]) for w in cfg.get("worklist") or []],
            "counts": cfg.get("counts", {})}
m.build_queue = fake_build_queue
out, err = io.StringIO(), io.StringIO()
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    m.cmd_queue(types.SimpleNamespace())
result = {"queue": json.loads(out.getvalue()), "err": err.getvalue()}
folder = os.path.join(tmp, "run", "kevin-notes")
files = {}
if os.path.isdir(folder):
    for n in sorted(os.listdir(folder)):
        files[n] = open(os.path.join(folder, n)).read()
result.update(calls=calls, files=files, folder=folder, queueOnDisk=os.path.exists(qpath) and json.load(open(qpath)) is not None)
print("---JSON---"); print(json.dumps(result))
`;
  const out = execFileSync('python3', ['-c', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out.split('---JSON---')[1]);
}

// The dispatcher's own marks, called directly: _mark_task (main's lines) and task_tier1 (the notes' pure test).
function marks(cases) {
  const script = `
import importlib.util, json
spec = importlib.util.spec_from_file_location("d", ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
out = []
for name, notes in json.loads(${JSON.stringify(JSON.stringify(cases))}):
    t = {"name": name, "description": "", "notes": notes, "inboundTask": False, "inboundSender": ""}
    m._mark_task(t, {})
    out.append({"tier1": t["tier1"], "matchedPattern": t["matchedPattern"], "pure": m.task_tier1(name, "", notes)})
print("---JSON---"); print(json.dumps(out))
`;
  const out = execFileSync('python3', ['-c', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out.split('---JSON---')[1]);
}

const item = (q, id) => q.worklist.find(w => w.id === id);
const base = name => name.split('/').pop();

describe("Kevin's recent notes: the tier-1 fence", () => {
  const records = [
    { id: 'recTIERONECARD001', name: 'Statutory demand from the invented supplier', by: A,
      fh: [[2, 'Offer the lowest plan only, nothing else.']] },
    { id: 'recORDINARYCARD01', name: 'Order bin bags for the invented hall', by: A,
      fh: [[3, 'Use the supplier we already hold an account with.']] },
  ];

  it('an ordinary item never carries a note from a tier-1 card', () => {
    const r = run({ records, worklist: [{ id: 'recWORKORDINARY01', agentId: A, tier1: false }] });
    const w = item(r.queue, 'recWORKORDINARY01');
    expect(base(w.kevinNotesFile)).toBe('property-administration.md');
    const text = r.files['property-administration.md'];
    expect(text).toContain('Use the supplier we already hold an account with.');
    expect(text).not.toContain('Offer the lowest plan only');
    expect(w.kevinNotesCount).toBe(1);
    expect(r.files['property-administration.tier1.md']).toBeUndefined();
  });

  it('a tier-1 item is pointed at the tier-1 file, which carries the tier-1 note', () => {
    const r = run({ records, worklist: [{ id: 'recWORKTIERONE001', agentId: A, tier1: true }] });
    const w = item(r.queue, 'recWORKTIERONE001');
    expect(base(w.kevinNotesFile)).toBe('property-administration.tier1.md');
    const text = r.files['property-administration.tier1.md'];
    expect(text).toContain('Offer the lowest plan only, nothing else.');
    expect(text).toContain('Use the supplier we already hold an account with.');
    expect(w.kevinNotesCount).toBe(2);
  });
});

describe("Kevin's recent notes: a note's own words and the card's Notes are tested for tier 1", () => {
  const wl = t1 => [{ id: 'recWORKWORDS00001', agentId: A, tier1: t1 }];
  const cases = [
    ['his own words name a tier-1 matter', { id: 'recWORDSCARD00001', name: 'Order bin bags for the invented hall', by: A,
      fh: [[1, 'This is about the restraint order, hold it.']] }, 'about the restraint order'],
    ["the card's Notes field is tier 1", { id: 'recNOTESCARD00001', name: 'Order bin bags for the invented hall', by: A,
      notes: 'Linked to the restraint order.', fh: [[1, 'Use the usual invented supplier.']] }, 'usual invented supplier'],
    ['the card is creditor work (the creditor half of the test)', { id: 'recCREDCARD000001',
      name: 'Final notice from the invented water company', by: A, fh: [[1, 'Ask for the invented plan.']] }, 'invented plan'],
  ];
  for (const [why, rec, words] of cases) {
    it(`${why}: absent from the ordinary file, present in the tier-1 file`, () => {
      const plain = run({ records: [rec], worklist: wl(false) });
      expect(plain.files['property-administration.md']).not.toContain(words);
      expect(item(plain.queue, 'recWORKWORDS00001').kevinNotesCount).toBe(0);
      const t1 = run({ records: [rec], worklist: wl(true) });
      expect(t1.files['property-administration.tier1.md']).toContain(words);
      expect(t1.queue.counts.kevinNotesTier1).toBe(1);
    });
  }

  it("_mark_task keeps main's marks, and task_tier1 gives the same tier answer", () => {
    const [cred, pattern, plain] = marks([['Final notice from the invented water company', ''],
      ['Solicitor letter on the invented lease', ''], ['Order bin bags for the invented hall', '']]);
    expect(cred).toEqual({ tier1: true, matchedPattern: 'creditor lane', pure: true });
    expect(pattern).toEqual({ tier1: true, matchedPattern: 'solicitor', pure: true });
    expect(plain).toEqual({ tier1: false, matchedPattern: '', pure: false });
  });
});

describe("Kevin's recent notes: what a note is", () => {
  it('a note ends only at the next real stamp, so a date-like line inside his words never splits it', () => {
    const d = new Date(Date.now() - 2 * 86400000).toISOString().replace('T', ' ').slice(0, 16);
    const words = 'Pay it from the rent account, as agreed on the call.\n[2026-11-01 12:00] is when I first said this\n'
      + '2026-11-02 10:00 was the second time.';
    const r = run({
      records: [{ id: 'recSPLITCARD00001', name: 'Invented split card', by: A, fh: `[${d}] ${words}` }],
      worklist: [{ id: 'recWORKSPLIT00001', agentId: A, tier1: false }],
    });
    const text = r.files['property-administration.md'];
    expect(item(r.queue, 'recWORKSPLIT00001').kevinNotesCount).toBe(1);
    expect(text).toContain('    Pay it from the rent account, as agreed on the call.\n    [2026-11-01 12:00] is when I first said this\n'
      + '    2026-11-02 10:00 was the second time.');
  });

  it('leaves out snoozes, bare verdicts, step lines, robot lines, step marks and exact repeats, and keeps a snooze reason', () => {
    const r = run({
      records: [{
        id: 'recLEFTOUTCARD001', name: 'Invented left-out card', by: A,
        live: 'KEVIN STEP DONE [2026-11-30T10:00:00Z]: invented proof',
        fh: [
          [9, 'Knocked back to 2026-12-09'],
          [8, 'Knocked back to 2026-12-08 14:00'],
          [7, 'Knocked back to 2026-12-07: wait for the invented bank letter'],
          [6, 'Approved as-is'],
          [6, 'Rejected'],
          [5, 'Done, here is the proof: invented receipt'],
          [5, "I can't do this step: invented reason"],
          [4, 'REASSIGNED TO CEO: invented'],
          [3, 'Use the invented lease we hold.'],
          [2, 'Use the invented lease we hold.'],
        ],
      }],
      worklist: [{ id: 'recWORKLEFTOUT001', agentId: A, tier1: false }],
    });
    const text = r.files['property-administration.md'];
    for (const gone of ['Knocked back', 'Approved as-is', 'Rejected', 'invented receipt', 'invented reason',
      'REASSIGNED', 'KEVIN STEP', 'invented proof']) {
      expect(text).not.toContain(gone);
    }
    expect(text).toContain('wait for the invented bank letter');
    expect(text.split('Use the invented lease we hold.').length - 1).toBe(1);
    expect(item(r.queue, 'recWORKLEFTOUT001').kevinNotesCount).toBe(2);
  });

  it('a short live answer inside a longer archived note is kept; one equal to an archived note is not repeated', () => {
    const r = run({
      records: [
        { id: 'recLIVECARD000001', name: 'Invented live card', by: A, live: 'Yes',
          fh: [[2, 'Yes, use the invented lease we hold.']] },
        { id: 'recLIVECARD000002', name: 'Invented live card two', by: A, live: '  Send   it today. ',
          fh: [[3, 'Send it today.']] },
      ],
      worklist: [{ id: 'recWORKLIVE000001', agentId: A, tier1: false }],
    });
    const text = r.files['property-administration.md'];
    expect(text).toContain('now, in the Approval Feedback box, on recLIVECARD000001');
    expect(text).not.toContain('now, in the Approval Feedback box, on recLIVECARD000002');
    expect(item(r.queue, 'recWORKLIVE000001').kevinNotesCount).toBe(3);
  });

  it('reads stamps across Windows line ends', () => {
    const d1 = new Date(Date.now() - 2 * 86400000).toISOString().replace('T', ' ').slice(0, 16);
    const d2 = new Date(Date.now() - 1 * 86400000).toISOString().replace('T', ' ').slice(0, 16);
    const r = run({
      records: [{ id: 'recCRLFCARD000001', name: 'Invented CRLF card', by: A,
        fh: `[${d1}] First CRLF note.\r\n\r\n[${d2}] Second CRLF note.` }],
      worklist: [{ id: 'recWORKCRLF000001', agentId: A, tier1: false }],
    });
    expect(item(r.queue, 'recWORKCRLF000001').kevinNotesCount).toBe(2);
  });

  it("only the agent that raised the card gets its note (Sent For Approval By first, else Team Member)", () => {
    const r = run({
      records: [
        { id: 'recOTHERAGENTCARD', name: 'Invented card raised by the rent agent', by: B, team: A,
          fh: [[1, 'This is for the rent agent only.']] },
        { id: 'recTEAMONLYCARD01', name: 'Invented card with only a team member', team: A,
          fh: [[1, 'This one is for the compliance agent.']] },
      ],
      worklist: [{ id: 'recWORKAGENTA0001', agentId: A, tier1: false }, { id: 'recWORKAGENTB0001', agentId: B, tier1: false }],
    });
    expect(r.files['property-administration.md']).not.toContain('This is for the rent agent only.');
    expect(r.files['property-administration.md']).toContain('This one is for the compliance agent.');
    expect(r.files['cash-flow-voids.md']).toContain('This is for the rent agent only.');
    expect(r.files['cash-flow-voids.md']).not.toContain('compliance agent');
  });

  it('keeps a note from 29 days ago and drops one from 31 days ago', () => {
    const r = run({
      records: [{ id: 'recWINDOWCARD0001', name: 'Invented window card', by: A,
        fh: [[31, 'Thirty-one days old.'], [29, 'Twenty-nine days old.']] }],
      worklist: [{ id: 'recWORKWINDOW0001', agentId: A, tier1: false }],
    });
    const text = r.files['property-administration.md'];
    expect(text).toContain('Twenty-nine days old.');
    expect(text).not.toContain('Thirty-one days old.');
  });
});

describe("Kevin's recent notes never break the queue", () => {
  const worklist = [{ id: 'recWORKFAIL000001', agentId: A, tier1: false }];
  for (const [mode, why] of [['raise', 'a failed read'], ['exit', 'SystemExit inside the build'],
    ['norecords', 'a reply with no records key']]) {
    it(`${why} sets kevinNotesError, says failed, and the queue still builds whole`, () => {
      const r = run({ mode, records: [], worklist });
      expect(r.queue.kevinNotesError).toMatch(/NOT read/);
      expect(r.err).toMatch(/kevin notes: FAILED/);
      expect(r.queue.worklist).toEqual([{ id: 'recWORKFAIL000001', agentId: A, tier1: false, name: 'Invented task recWORKFAIL000001' }]);
      expect(r.queueOnDisk).toBe(true);
      expect(JSON.stringify(r.files)).not.toContain('No notes from Kevin');
    });
  }
});

describe("Kevin's recent notes: a failure after items were marked", () => {
  it('puts every item back as it was', () => {
    // counts as a list makes the build fail AFTER it has marked the items.
    const r = run({ counts: [], records: [{ id: 'recRESTORECARD001', name: 'Invented restore card', by: A,
      fh: [[1, 'Restore me.']] }], worklist: [{ id: 'recWORKRESTORE001', agentId: A, tier1: false }] });
    expect(r.queue.kevinNotesError).toMatch(/NOT read/);
    expect(r.queue.worklist).toEqual([{ id: 'recWORKRESTORE001', agentId: A, tier1: false, name: 'Invented task recWORKRESTORE001' }]);
  });
});

describe("Kevin's recent notes: cap, shared files and counts", () => {
  const worklist = [{ id: 'recWORKCAP0000001', agentId: A, tier1: false }];
  const lines = t => (t.match(/^- /gm) || []).length;

  it('many notes: the newest are kept, the count is what is in the file, and the footer counts exactly the rest', () => {
    const fh = [];
    for (let i = 0; i < 40; i++) fh.push([20 - i * 0.4, `Note number ${i} ` + 'invented words '.repeat(60)]);
    const r = run({ records: [{ id: 'recCAPCARD0000001', name: 'Invented cap card', by: A, fh }], worklist });
    const text = r.files['property-administration.md'];
    const w = item(r.queue, 'recWORKCAP0000001');
    expect(text.length).toBeLessThanOrEqual(16000);
    expect(text).toContain('Note number 39 ');
    expect(text).not.toContain('Note number 0 ');
    expect(w.kevinNotesCount).toBe(lines(text));
    expect(w.kevinNotesCount + w.kevinNotesLeftOut).toBe(40);
    expect(text).toContain(`(${w.kevinNotesLeftOut} note(s) left out for size`);
  });

  it('a note too long for the room left is skipped, not a stop: shorter older notes still go in', () => {
    const r = run({
      records: [{ id: 'recSKIPCARD000001', name: 'Invented skip card', by: A, fh: [
        [1, 'Newest short note.'], [2, 'Middle long note ' + 'x'.repeat(15800)], [3, 'Oldest short note.']] }],
      worklist,
    });
    const text = r.files['property-administration.md'];
    expect(text).toContain('Newest short note.');
    expect(text).not.toContain('Middle long note');
    expect(text).toContain('Oldest short note.');
    expect(item(r.queue, 'recWORKCAP0000001').kevinNotesCount).toBe(2);
    expect(item(r.queue, 'recWORKCAP0000001').kevinNotesLeftOut).toBe(1);
  });

  it('a newest note over the cap is still shown, cut, and says where the rest is', () => {
    const r = run({
      records: [{ id: 'recCUTCARD0000001', name: 'Invented cut card', by: A,
        fh: [[1, 'Start of the long note. ' + 'y'.repeat(17000)], [2, 'Older short note.']] }],
      worklist,
    });
    const text = r.files['property-administration.md'];
    expect(text.length).toBeLessThanOrEqual(16000);
    expect(text).toContain('Start of the long note.');
    expect(text).toMatch(/\(cut: this note is 170\d\d characters; read the task recCUTCARD0000001 for all of it\)/);
    expect(item(r.queue, 'recWORKCAP0000001').kevinNotesCount).toBe(1);
    expect(item(r.queue, 'recWORKCAP0000001').kevinNotesLeftOut).toBe(1);
  });

  it('two agent rows that share an agent file id share one file with both their notes', () => {
    const F1 = 'recCzAdg2rO8bha9A', F2 = 'recGvMnprGf1hr9Z1';   // two register rows, one file id (dept-finance)
    const r = run({
      records: [
        { id: 'recSHAREDCARD0001', name: 'Invented card one', by: F1, fh: [[1, 'Note on the first row.']] },
        { id: 'recSHAREDCARD0002', name: 'Invented card two', by: F2, fh: [[2, 'Note on the second row.']] },
      ],
      worklist: [{ id: 'recWORKSHARED0001', agentId: F1, tier1: false }, { id: 'recWORKSHARED0002', agentId: F2, tier1: false }],
    });
    expect(Object.keys(r.files)).toEqual(['dept-finance.md']);
    expect(r.files['dept-finance.md']).toContain('Note on the first row.');
    expect(r.files['dept-finance.md']).toContain('Note on the second row.');
    expect(item(r.queue, 'recWORKSHARED0001').kevinNotesCount).toBe(2);
    expect(item(r.queue, 'recWORKSHARED0002').kevinNotesCount).toBe(2);
  });

  it('writes one file per agent beside the queue, counts match, and an agent with none is told so', () => {
    const r = run({
      records: [
        { id: 'recFILESCARD00001', name: 'Invented files card', by: A, fh: [[1, 'First invented note.'], [2, 'Second invented note.']] },
        { id: 'recFILESCARD00002', name: 'Invented files card two', by: A, fh: [[3, 'Third invented note.']] },
      ],
      worklist: [{ id: 'recWORKFILESA0001', agentId: A, tier1: false }, { id: 'recWORKFILESA0002', agentId: A, tier1: false },
        { id: 'recWORKFILESB0001', agentId: B, tier1: false }],
    });
    expect(Object.keys(r.files).sort()).toEqual(['cash-flow-voids.md', 'property-administration.md']);
    const a = r.files['property-administration.md'];
    expect(lines(a)).toBe(3);
    expect(item(r.queue, 'recWORKFILESA0001').kevinNotesCount).toBe(3);
    expect(item(r.queue, 'recWORKFILESA0002').kevinNotesFile).toBe(item(r.queue, 'recWORKFILESA0001').kevinNotesFile);
    expect(item(r.queue, 'recWORKFILESA0001').kevinNotesFile.startsWith(r.folder)).toBe(true);
    expect(a.indexOf('First invented note.')).toBeLessThan(a.indexOf('Third invented note.'));
    expect(a).toContain("These are Kevin's own words on your recent cards. Read them before you start.");
    expect(a).toMatch(/^Read from Airtable \d{2} \w{3} \d{4} \d{2}:\d{2} \(London\)\.$/m);
    expect(r.files['cash-flow-voids.md']).toMatch(/No notes from Kevin on your cards in the last 30 days \(read .+\)/);
    expect(item(r.queue, 'recWORKFILESB0001').kevinNotesCount).toBe(0);
    expect(r.queue.counts.kevinNotesRead).toBe(3);
    expect(r.queue.counts.kevinNotesFiles).toBe(2);
    expect(r.err).toMatch(/3 notes \(0 tier 1\) in the last 30 days from 2 tasks .*2 file\(s\) written/);
  });

  it('follows page 2 of the read', () => {
    const r = run({
      records: [
        { id: 'recPAGECARD000001', name: 'Invented page card one', by: B, fh: [[1, 'Page one note.']] },
        { id: 'recPAGECARD000002', name: 'Invented page card two', by: B, fh: [[1, 'Page one again.']] },
        { id: 'recPAGECARD000003', name: 'Invented page card three', by: A, fh: [[1, 'Only on page two.']] },
      ],
      worklist,
    });
    expect(r.calls.length).toBe(2);
    expect(r.files['property-administration.md']).toContain('Only on page two.');
  });

  it('the read asks Airtable only for tasks modified in the last 30 days', () => {
    const r = run({ records: [], worklist });
    expect(r.calls[0]).toContain("IS_AFTER(LAST_MODIFIED_TIME(), DATEADD(NOW(), -30, 'days'))");
  });
});

describe("Kevin's notes are built by `queue` only", () => {
  it("build_queue (the board's, verify's and the lanes' offline source) never calls the notes build", () => {
    const src = readFileSync(DISPATCH, 'utf8');
    const body = (name) => {
      const start = src.indexOf(`\ndef ${name}(`);
      const rest = src.slice(start + 5);
      const next = rest.search(/\n(?:def|class) /);
      return src.slice(start, start + 5 + next);
    };
    expect(body('build_queue')).not.toMatch(/kevin_notes/);
    expect(body('cmd_queue')).toMatch(/kevin_notes\.attach_to_queue/);
    expect((src.match(/kevin_notes\.attach_to_queue/g) || []).length).toBe(1);
  });
});
