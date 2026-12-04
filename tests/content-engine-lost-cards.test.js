// The card step after the engine lost its card memory (4 Dec 2026).
//
// On 2 Dec 2026 between 21:00 and 21:10 a test run overwrote the live approvals.json with a fixture (finding
// 20261203-phase-3-1559; PR 1080 closed the leak, nothing rebuilt what was lost). Episode 2212's card had been sent
// back, so its record sat at Copies in Progress, pending() offered it as a day with no card, existing_task() found the
// card by name, and the plain submit landed on a card holding "Changes requested" with no receipt. The gate refused
// it, the SystemExit ended `approval.py run`, and the episodes after it (2229, 2230, 2231) got no card for two nights.
//
// Every case below runs approval.py with load_state and save_state pointed at a dict in memory, and with Airtable
// stubbed to fail if it is called: nothing here can reach the live state or the base.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'scripts', 'content-engine');

function run(body, disk = {}) {
  const code = `
import sys, json, io, contextlib
sys.path.insert(0, ${JSON.stringify(DIR)})
import approval
DISK = json.loads(${JSON.stringify(JSON.stringify(disk))})
approval.load_state = lambda: json.loads(json.dumps(DISK))
def _save(st):
    DISK.clear(); DISK.update(json.loads(json.dumps(st)))
approval.save_state = _save
def _no_airtable(*a, **k):
    raise AssertionError("no live Airtable call is expected in this test")
approval.watch._airtable = _no_airtable
CALLS = []
class _R:
    returncode = 1; stdout = ""
    stderr = "ERROR: refusing to resubmit recCARD2212 - Write one line per point to a file and pass it with --receipt"
def _run(cmd, **kw):
    CALLS.append([str(c) for c in cmd]); return _R()
approval.subprocess.run = _run
OUT = io.StringIO()
RESULT = {}
with contextlib.redirect_stdout(OUT), contextlib.redirect_stderr(OUT):
${body.split('\n').map((l) => '    ' + l).join('\n')}
RESULT.update({"disk": DISK, "calls": CALLS, "out": OUT.getvalue()})
print(json.dumps(RESULT))
`;
  const out = execFileSync('python3', ['-c', code], { encoding: 'utf8', timeout: 60000 }).trim().split('\n');
  return JSON.parse(out[out.length - 1]);
}

// The shape of 2212 on 4 Dec 2026, with invented ids: its record back at Copies in Progress, its card answered.
const STUBS = `
approval.bundle = lambda day: {"Long Form Video": {"id": "recFULL%d" % day, "fields": {}}, "Learnings From My Diary": None, "Short Form Video": None}
approval.watch.load_ledger = lambda: {}
approval.headline_for = lambda day, ledger: "TEST HEADLINE"
approval.pans_for = lambda day, ledger: []
approval.output_gate = lambda day, ledger, state, recs=None: ["files pass"]
approval.build_card = lambda *a, **k: ("CONTENT: Publish Episode 2212 of Diary of a Runpreneur - TEST HEADLINE", "desc", "out")
approval.existing_task = lambda name: "recCARD2212"
approval.episode_plain = lambda day, m: []
approval.publish_mode = lambda: "live"
`;

function answered(outcome) {
  return `approval.answered_card = lambda day, read=None: {"id": "recCARD2212", "name": "CONTENT: Publish Episode 2212 of Diary of a Runpreneur - TEST HEADLINE", "outcome": ${JSON.stringify(outcome)}, "feedback": "The Learnings section starts at 5:55 of the full episode."}`;
}

describe('a card Kevin already answered is taken back, never submitted again', () => {
  it('a sent-back card is recorded with his verdict, and nothing is submitted over it', () => {
    const r = run(`${STUBS}
${answered('Changes requested')}
try:
    RESULT["got"] = approval.raise_card(2212)
except SystemExit as ex:
    RESULT["err"] = str(ex)`);
    expect(r.err).toBeUndefined();
    expect(r.got).toBe('adopted');
    expect(r.calls.filter((c) => c.includes('submit'))).toEqual([]);
    const e = r.disk['2212'];
    expect(e.task).toBe('recCARD2212');
    expect(e.record).toBe('recFULL2212');
    expect(e.verdict).toBe('changes');                   // what sync() would have recorded, so the redo lane takes it
    expect(e.outcome).toBe('Changes requested');
    expect(e.feedback).toContain('5:55');
    expect(e.synced).toBeTruthy();
  });

  it('an APPROVED card on a record back at Copies in Progress is refused: the publisher is never handed it', () => {
    const r = run(`${STUBS}
${answered('Approved as-is')}
try:
    RESULT["got"] = approval.raise_card(2212)
except SystemExit as ex:
    RESULT["err"] = str(ex)`);
    expect(r.err).toContain('already approved');
    expect(r.disk['2212']).toBeUndefined();
    expect(r.calls).toEqual([]);
  });

  it('a card with no answer yet goes the old way: submitted on the card that exists', () => {
    const r = run(`${STUBS}
approval.answered_card = lambda day, read=None: None
try:
    RESULT["got"] = approval.raise_card(2212)
except SystemExit as ex:
    RESULT["err"] = str(ex)`);
    expect(r.calls.some((c) => c.includes('submit') && c.includes('recCARD2212'))).toBe(true);
  });
});

describe('answered_card reads the board safely', () => {
  function read(records, { control = true } = {}) {
    return run(`
SEEN = []
def fake(method, url, body=None):
    SEEN.append(url)
    if "maxRecords=1" in url: return {"records": [{"id": "recCTL"}]} if ${control ? 'True' : 'False'} else {"records": []}
    return ${records === null ? '{"error": "INVALID_FILTER"}' : JSON.stringify({ records })}
try:
    RESULT["card"] = approval.answered_card(2212, read=fake)
except SystemExit as ex:
    RESULT["err"] = str(ex)
import urllib.parse
RESULT["seen"] = [urllib.parse.unquote(u) for u in SEEN]`);
  }
  const OUT = 'fldrHBSr6qoUfaKuZ';
  const FB = 'fldtI7SJI4gEohHD1';
  const ST = 'fldx4qCw17UfrKpaN';

  it('matches on the episode number with or without a headline, and leaves a cancelled card alone', () => {
    const r = read([{ id: 'recA', fields: { [OUT]: { name: 'Changes requested' }, [FB]: 'At 5:55', [ST]: 'Today' } }]);
    expect(r.card).toEqual({ id: 'recA', name: 'CONTENT: Publish Episode 2212 of Diary of a Runpreneur', outcome: 'Changes requested', feedback: 'At 5:55' });
    const q = r.seen[1];
    expect(q).toContain('{Task Name}="CONTENT: Publish Episode 2212 of Diary of a Runpreneur"');
    expect(q).toContain('="CONTENT: Publish Episode 2212 of Diary of a Runpreneur - "');
    expect(q).toContain('{Status}!="Cancelled"');
  });

  it('a card with no answer is not adopted', () => {
    expect(read([{ id: 'recA', fields: { [ST]: 'Today' } }]).card).toBeNull();
  });

  it('a reply with no records list is an error, never "no card"', () => {
    expect(read(null).err).toContain('no records list');
  });

  it('a broken read (the control finds nothing) adopts nothing', () => {
    expect(read([], { control: false }).err).toContain('CONTROL failed');
  });
});

describe('one episode never stops the cards for the others', () => {
  const FAKE = `
def one(day, dry_run=False):
    RESULT.setdefault("tried", []).append(day)
    if day in (2212, 2228): return approval.ADOPTED
    if day == 2227: raise SystemExit("approval: submit failed for recCARD2227: refused")
    return "recNEW%d" % day
`;

  it('a failing day is recorded and the next day still gets its card', () => {
    const r = run(`${FAKE}
RESULT["failed"] = approval.run_pending(3, days=[2227, 2229, 2230], raise_one=one)`);
    expect(r.tried).toEqual([2227, 2229, 2230]);
    expect(r.failed).toEqual([2227]);
    expect(r.disk['2227'].card_failed.why).toContain('refused');
    expect(r.out).toContain('ERROR: episode 2227');
  });

  it('a card taken back uses no slot: the new episodes behind it are still raised', () => {
    const r = run(`${FAKE}
RESULT["failed"] = approval.run_pending(2, days=[2212, 2228, 2229, 2230, 2231], raise_one=one)`);
    expect(r.tried).toEqual([2212, 2228, 2229, 2230]);
    expect(r.failed).toEqual([]);
  });

  it('the report names a day whose card could not be raised', () => {
    const r = run(`approval.report()`, { 2227: { card_failed: { at: '2026-12-04T03:10:00', why: 'submit refused' } } });
    expect(r.out).toContain('content cards NOT raised: 1 episode');
    expect(r.out).toContain('2227 (submit refused');
  });

  it('the run entry point goes through run_pending, so the night and hourly jobs both get it', () => {
    const src = readFileSync(path.join(DIR, 'approval.py'), 'utf8');
    expect(src).toContain('if a.pending: run_pending(a.limit, dry_run=a.dry_run)');
  });
});
