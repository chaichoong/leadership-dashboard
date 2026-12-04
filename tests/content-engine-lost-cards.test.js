// The card step after the engine lost its card memory (4 Dec 2026).
//
// On 2 Dec 2026 between 21:00 and 21:10 the live approvals.json lost every card it held (finding
// 20261203-phase-3-1559 traced a test writing fixtures into the live state; PR 1080 closed the leak, nothing rebuilt
// what was lost). Episode 2212's card had been sent back, so its record sat at Copies in Progress, pending() offered it
// as a day with no card, existing_task() found the card by name, and the plain submit landed on a card holding
// "Changes requested" with no receipt. The gate refused it, the SystemExit ended `approval.py run`, and the episodes
// after it (2229, 2230, 2231) got no card for two nights.
//
// Every case runs approval.py with CONTENT_ENGINE_DIR at a fresh temp folder, load_state and save_state on a dict in
// memory, and Airtable and subprocess stubbed: nothing here can reach the live state, the base or the dispatcher.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'scripts', 'content-engine');
const LIVE = path.join(os.homedir(), 'knowledge-os', 'logs', 'content-engine');

function run(body, disk = {}, failures = null) {
  const box = mkdtempSync(path.join(os.tmpdir(), 'ce-lost-cards-'));
  const code = `
import sys, json, io, os, contextlib
sys.path.insert(0, ${JSON.stringify(DIR)})
import approval
assert not approval._failures_path().startswith(${JSON.stringify(LIVE)}), approval._failures_path()
DISK = json.loads(${JSON.stringify(JSON.stringify(disk))})
approval.load_state = lambda: json.loads(json.dumps(DISK))
def _save(st):
    DISK.clear(); DISK.update(json.loads(json.dumps(st)))
approval.save_state = _save
FAILURES = json.loads(${JSON.stringify(JSON.stringify(failures))})
if FAILURES is not None:
    os.makedirs(os.path.dirname(approval._failures_path()), exist_ok=True)
    json.dump(FAILURES, open(approval._failures_path(), "w"))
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
RESULT.update({"disk": DISK, "failures": approval.load_failures(), "calls": CALLS, "out": OUT.getvalue()})
print(json.dumps(RESULT))
`;
  const out = execFileSync('python3', ['-c', code], {
    encoding: 'utf8', timeout: 60000, env: { ...process.env, CONTENT_ENGINE_DIR: box },
  }).trim().split('\n');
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
  return `approval.episode_card = lambda day, read=None: {"id": "recCARD2212", "name": "CONTENT: Publish Episode 2212 of Diary of a Runpreneur - TEST HEADLINE", "outcome": ${JSON.stringify(outcome)}, "feedback": "The Learnings section starts at 5:55 of the full episode."}`;
}

const RAISE = `
try:
    RESULT["got"] = approval.raise_card(2212)
except SystemExit as ex:
    RESULT["err"] = str(ex)`;

describe('a card Kevin already answered is taken back, never submitted again', () => {
  it('a sent-back card is recorded with his verdict, and nothing is submitted over it', () => {
    const blocked = { 2212: { qa_blocked: { at: '2026-12-03T03:08:53', failures: ['copy missing: no copy yet'] } } };
    const r = run(`${STUBS}\n${answered('Changes requested')}\n${RAISE}`, blocked);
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
    expect(e.qa_blocked).toBeUndefined();                // a day with a card is never also reported as blocked
  });

  it('a rejected card is taken back as rejected, the way sync() records it', () => {
    const r = run(`${STUBS}\n${answered('Rejected')}\n${RAISE}`);
    expect(r.got).toBe('adopted');
    expect(r.disk['2212'].verdict).toBe('rejected');
  });

  it('an APPROVED card on a record back at Copies in Progress is refused: the publisher is never handed it', () => {
    const r = run(`${STUBS}\n${answered('Approved as-is')}\n${RAISE}`);
    expect(r.err).toContain('already approved');
    expect(r.disk['2212']).toBeUndefined();
    expect(r.calls).toEqual([]);
  });

  it('an open card with no answer yet is submitted on THAT card, found by number, never a second one by headline', () => {
    const r = run(`${STUBS}
approval.episode_card = lambda day, read=None: {"id": "recOPEN2212", "name": "CONTENT: Publish Episode 2212 of Diary of a Runpreneur - OLD HEADLINE", "outcome": "", "feedback": ""}
def _no_name_match(name):
    raise AssertionError("the exact-name lookup must not run when the open card is known")
approval.existing_task = _no_name_match
${RAISE}`);
    expect(r.calls.some((c) => c.includes('submit') && c.includes('recOPEN2212'))).toBe(true);
  });

  it('no card at all goes the old way: the exact-name lookup, then a new card', () => {
    const r = run(`${STUBS}\napproval.episode_card = lambda day, read=None: None\n${RAISE}`);
    expect(r.calls.some((c) => c.includes('submit') && c.includes('recCARD2212'))).toBe(true);
  });
});

describe('episode_card reads the board safely', () => {
  const OUT = 'fldrHBSr6qoUfaKuZ';
  const FB = 'fldtI7SJI4gEohHD1';
  const ST = 'fldx4qCw17UfrKpaN';
  function read(pages, { control = true } = {}) {
    return run(`
PAGES = json.loads(${JSON.stringify(JSON.stringify(pages))})
SEEN = []
def fake(method, url, body=None):
    SEEN.append(url)
    if "maxRecords=1" in url: return {"records": [{"id": "recCTL"}]} if ${control ? 'True' : 'False'} else {"records": []}
    return PAGES[sum(1 for u in SEEN if "maxRecords=1" not in u) - 1]
try:
    RESULT["card"] = approval.episode_card(2212, read=fake)
except SystemExit as ex:
    RESULT["err"] = str(ex)
import urllib.parse
RESULT["seen"] = [urllib.parse.unquote(u) for u in SEEN]`);
  }
  const sentBack = (id) => ({ id, fields: { [OUT]: { name: 'Changes requested' }, [FB]: 'At 5:55', [ST]: 'Today' } });

  it('matches on the episode number with or without a headline, and leaves cancelled cards out', () => {
    const r = read([{ records: [sentBack('recA')] }]);
    expect(r.card).toEqual({ id: 'recA', name: 'CONTENT: Publish Episode 2212 of Diary of a Runpreneur', outcome: 'Changes requested', feedback: 'At 5:55' });
    const q = r.seen[1];
    expect(q).toContain('{Task Name}="CONTENT: Publish Episode 2212 of Diary of a Runpreneur"');
    expect(q).toContain('="CONTENT: Publish Episode 2212 of Diary of a Runpreneur - "');
    expect(q).toContain('{Status}!="Cancelled"');
  });

  it('follows every page of the read', () => {
    const r = read([{ records: [], offset: 'itrNEXT' }, { records: [sentBack('recB')] }]);
    expect(r.card.id).toBe('recB');
    expect(r.seen[2]).toContain('offset=itrNEXT');
  });

  it('two open cards for one episode are refused, never guessed between', () => {
    const r = read([{ records: [sentBack('recA'), { id: 'recB', fields: { [ST]: 'Today' } }] }]);
    expect(r.err).toContain('2 open cards');
    expect(r.card).toBeUndefined();
  });

  it('an open card with no answer comes back with an empty outcome, so it is submitted on, never adopted', () => {
    expect(read([{ records: [{ id: 'recA', fields: { [ST]: 'Today' } }] }]).card).toEqual(
      { id: 'recA', name: 'CONTENT: Publish Episode 2212 of Diary of a Runpreneur', outcome: '', feedback: '' });
  });

  it('a completed card is history: its old note never starts a redo', () => {
    const done = { id: 'recOLD', fields: { [OUT]: { name: 'Changes requested' }, [FB]: 'old note', [ST]: { name: 'Completed' } } };
    expect(read([{ records: [done] }]).card).toBeNull();
  });

  it('the open card wins over a completed one', () => {
    const done = { id: 'recOLD', fields: { [OUT]: { name: 'Changes requested' }, [FB]: 'old note', [ST]: 'Completed' } };
    expect(read([{ records: [done, sentBack('recA')] }]).card.id).toBe('recA');
  });

  it('a completed APPROVED card with the record back at Copies in Progress is refused: a resubmit would reopen it', () => {
    const done = { id: 'recPUB', fields: { [OUT]: { name: 'Approved as-is' }, [ST]: 'Completed' } };
    expect(read([{ records: [done] }]).err).toContain('completed and approved');
  });

  it('a reply with no records list is an error, never "no card"', () => {
    expect(read([{ error: 'INVALID_FILTER' }]).err).toContain('no records list');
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
    if day in (2213, 2227): raise SystemExit("approval: submit failed for recCARD%d: refused" % day)
    return "recNEW%d" % day
`;

  it('a failing day is recorded and the next day still gets its card', () => {
    const r = run(`${FAKE}
RESULT["failed"] = approval.run_pending(3, days=[2227, 2229, 2230], raise_one=one)`);
    expect(r.tried).toEqual([2227, 2229, 2230]);
    expect(r.failed).toEqual([2227]);
    expect(r.failures['2227'].why).toContain('refused');
    expect(r.disk['2227']).toBeUndefined();             // approvals.json holds cards and gate verdicts only
    expect(r.out).toContain('ERROR: episode 2227');
  });

  it('a card taken back uses no slot: the new episodes behind it are still raised', () => {
    const r = run(`${FAKE}
RESULT["failed"] = approval.run_pending(2, days=[2212, 2228, 2229, 2230, 2231], raise_one=one)`);
    expect(r.tried).toEqual([2212, 2228, 2229, 2230]);
    expect(r.failed).toEqual([]);
  });

  it('two days that fail every run never hold the slots: the next run raises the new days first', () => {
    // The reviewer's case: two refusals by design (an approved card on a record back at Copies in Progress) and the
    // hourly job's limit of 2. Sorted only by number, 2212 and 2213 took both slots on every run for ever.
    const r = run(`
def one(day, dry_run=False):
    RESULT.setdefault("tried", []).append(day)
    if day in (2212, 2213): raise SystemExit("episode %d: card is already approved" % day)
    return "recNEW%d" % day
RECS = [{"fields": {"Content Name": "Episode %d Full Episode" % d}} for d in (2212, 2213, 2229, 2230)]
approval.watch._airtable = lambda method, url, body=None: {"records": RECS}
approval.raise_card = one
approval.run_pending(2)
RESULT["first"] = RESULT.pop("tried")
approval.run_pending(2)
RESULT["second"] = RESULT.pop("tried")`);
    expect(r.first).toEqual([2212, 2213]);
    expect(r.second).toEqual([2229, 2230]);
  });

  it('a day that succeeds clears its old failure', () => {
    const r = run(`${FAKE}
approval.run_pending(2, days=[2229], raise_one=one)`, {}, { 2229: { at: '2026-12-03T03:10:00', since: '2026-12-03T03:10:00', why: 'old' } });
    expect(r.failures['2229']).toBeUndefined();
  });

  it('the report names a day whose card could not be raised, with how long for', () => {
    const r = run('approval.report()', {}, { 2227: { at: '2026-12-04T03:10:00', since: '2026-12-03T03:10:00', why: 'submit refused' } });
    expect(r.out).toContain('content cards NOT raised: 1 episode');
    expect(r.out).toContain('2227 (submit refused, since 2026-12-03T03:10)');
  });

  it('the run says it failed, and the night job runs to its end before going red', () => {
    const src = readFileSync(path.join(DIR, 'approval.py'), 'utf8');
    // nested, so a clean run neither prints "nothing ready" nor falls through to --day (review round 2)
    expect(src).toMatch(/if a\.pending:\n\s+if run_pending\(a\.limit, dry_run=a\.dry_run\): raise SystemExit\(1\)/);
    const sh = readFileSync(path.join(ROOT, 'scripts', 'content-engine-run.sh'), 'utf8');
    const step = sh.indexOf('approval.py run --pending');
    expect(sh.slice(step, sh.indexOf('\n', step))).toContain('|| CARDS_NOT_RAISED=1');
    expect(sh.lastIndexOf('CARDS_NOT_RAISED')).toBeGreaterThan(sh.indexOf('od_lane.py report'));
  });
});
