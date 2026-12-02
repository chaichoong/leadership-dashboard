// Guards KEVIN'S RECENT NOTES (scripts/kevin_notes.py, called by `agent-dispatch.py queue`).
//
// WHY THIS EXISTS (2 Dec 2026)
// A matched briefing sheet per task was built first and removed: on corrections it had never seen it carried
// what Kevin had to repeat on 3 of 24, and an attack proved six faults, among them a tier-1 note copied onto an
// ordinary task and a note split at a date-like line. Its replacement matches nothing: each agent gets a file of
// every note Kevin wrote in the last 30 days on a card it raised. These tests hold the few rules that design
// still has: the tier-1 fence, the exact stamp split, what is left out, the agent fence, the window, the
// cache, the cap, the files beside the queue, and that nothing here can break the queue.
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

// cfg.records: [{id, name, by, team, fh: [[daysAgo, text], ...] | raw string, live}]
// cfg.worklist: [{id, agentId, tier1}]
// cfg.mode: 'ok' | 'raise' | 'exit' | 'norecords'
// cfg.runs: how many `queue` runs; cfg.ageCacheMinutes: before the last run, age the cache by this much.
function run(cfg) {
  const script = `
import importlib.util, json, io, os, sys, tempfile, contextlib, types
from datetime import datetime, timedelta, timezone
cfg = json.loads(${JSON.stringify(JSON.stringify(cfg))})
tmp = tempfile.mkdtemp()
os.environ["KEVIN_NOTES_CACHE"] = os.path.join(tmp, "cache", "notes-cache.json")
qpath = os.path.join(tmp, "run", "queue.json")
if not cfg.get("noQueuePath"):
    os.environ["AGENT_RUN_QUEUE"] = qpath
else:
    os.environ.pop("AGENT_RUN_QUEUE", None)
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
    recs.append({"id": r["id"], "fields": f})
calls = []
def fake_request(method, path, body=None):
    calls.append(path)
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
built = []
def fake_build_queue(args=None):
    built.append(1)
    return {"worklist": [dict(w, name="Invented task " + w["id"]) for w in cfg.get("worklist") or []], "counts": {}}
m.build_queue = fake_build_queue
result = {}
for i in range(cfg.get("runs", 1)):
    if i == cfg.get("runs", 1) - 1 and cfg.get("ageCacheMinutes"):
        p = os.environ["KEVIN_NOTES_CACHE"]
        c = json.load(open(p))
        c["readAt"] = (datetime.fromisoformat(c["readAt"]) - timedelta(minutes=cfg["ageCacheMinutes"])).isoformat()
        json.dump(c, open(p, "w"))
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        m.cmd_queue(types.SimpleNamespace())
    result = {"queue": json.loads(out.getvalue()), "err": err.getvalue()}
folder = os.path.join(tmp, "run", "kevin-notes")
files = {}
if os.path.isdir(folder):
    for n in sorted(os.listdir(folder)):
        files[n] = open(os.path.join(folder, n)).read()
result.update(calls=len(calls), files=files, built=len(built), folder=folder,
              queueOnDisk=os.path.exists(qpath) and json.load(open(qpath)) is not None)
print("---JSON---"); print(json.dumps(result))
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

describe("Kevin's recent notes: cache, cap and files", () => {
  const records = [{ id: 'recCACHECARD00001', name: 'Invented cache card', by: A, fh: [[1, 'Cached words.']] }];
  const worklist = [{ id: 'recWORKCACHE00001', agentId: A, tier1: false }];

  it('a second queue inside 60 minutes reuses the cached read', () => {
    const r = run({ records, worklist, runs: 2 });
    expect(r.calls).toBe(1);
    expect(r.err).toMatch(/cached, read /);
    expect(r.files['property-administration.md']).toMatch(/^Read \d{2} \w{3} \d{4} \d{2}:\d{2} \(London\)\.$/m);
  });

  it('a cache 61 minutes old is read again', () => {
    const r = run({ records, worklist, runs: 2, ageCacheMinutes: 61 });
    expect(r.calls).toBe(2);
    expect(r.err).toMatch(/fresh, read /);
  });

  it('a file over the cap keeps the newest notes and says how many older ones were left out', () => {
    const fh = [];
    for (let i = 0; i < 40; i++) fh.push([20 - i * 0.4, `Note number ${i} ` + 'invented words '.repeat(60)]);
    const r = run({ records: [{ id: 'recCAPCARD0000001', name: 'Invented cap card', by: A, fh }], worklist });
    const text = r.files['property-administration.md'];
    expect(text.length).toBeLessThanOrEqual(16000);
    expect(text).toContain('Note number 39 ');
    expect(text).not.toContain('Note number 0 ');
    expect(text).toMatch(/\d+ older note\(s\) left out for size/);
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
    expect((a.match(/^- /gm) || []).length).toBe(3);
    expect(item(r.queue, 'recWORKFILESA0001').kevinNotesCount).toBe(3);
    expect(item(r.queue, 'recWORKFILESA0002').kevinNotesFile).toBe(item(r.queue, 'recWORKFILESA0001').kevinNotesFile);
    expect(item(r.queue, 'recWORKFILESA0001').kevinNotesFile.startsWith(r.folder)).toBe(true);
    expect(a.indexOf('First invented note.')).toBeLessThan(a.indexOf('Third invented note.'));
    expect(a).toContain("These are Kevin's own words on your recent cards. Read them before you start.");
    expect(r.files['cash-flow-voids.md']).toMatch(/No notes from Kevin on your cards in the last 30 days \(read .+\)/);
    expect(item(r.queue, 'recWORKFILESB0001').kevinNotesCount).toBe(0);
    expect(r.queue.counts.kevinNotesRead).toBe(3);
    expect(r.queue.counts.kevinNotesFiles).toBe(2);
    expect(r.err).toMatch(/3 notes in the last 30 days from 2 tasks .*2 file\(s\) written/);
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
