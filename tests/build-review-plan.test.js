import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = resolve(ROOT, 'scripts/fixer-review.py');

// AN APPROVED BUILD IS JUDGED ON ITS PLAN (2 Dec 2026, fix 4). The build slot is told to build exactly
// the plan Kevin approved, and the second reviewer then sent builds back for "the same bug is
// elsewhere" in places the plan never named. With two rounds a PR, ever, that threw away working
// builds: one with a fully green gate, one green on round 2. These tests drive the real review() with
// the merge tree, the back-test and the reviewer's answer stubbed, against a temp findings ledger and
// a temp review state. A build is shown its plan; a place the plan asked for still sends it back, a
// place outside it is filed as its own finding; three rounds, then out through the lane's hand-back
// door; a build tag whose approval does not read true is judged the strict way. A fault PR keeps all of it.
const PR = 4242;
const BASE = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
const PROVES = 'tests/a-thing.test.js > the box opens in front';
const FID = '20261201-build-lane-9001';
const TASK = 'recBuildAaaaaaaaa';
const PLAN = 'PLAN: make the box open in front, in scripts/a-thing.applescript only.';

// plans: 'ok' (the approval reads true and the plan is this), 'none' (it cannot be read: strict), or
// 'real' (fixer-review's own build_plans, with the build lane's task read stubbed by TASKREC).
function review({ build = true, answer, priorRounds = 0, plans = 'ok', extra = [], taskRec = null }) {
  const dir = mkdtempSync(join(tmpdir(), 'build-review-'));
  const ledger = join(dir, 'findings.jsonl');
  const add = { op: 'add', id: FID, ts: '2026-12-01T08:00:00Z', routine: 'build-lane',
    severity: 'high', title: `Approved build (${TASK}): a box`, where: `the plan Kevin approved on task ${TASK}`,
    touches_code: true };
  if (build) add.build_task = TASK;
  writeFileSync(ledger, [add,
    { op: 'close', id: add.id, ts: '2026-12-01T09:00:00Z', outcome: 'pending', pr: String(PR), note: 'built' },
    ...extra].map(r => JSON.stringify(r)).join('\n') + '\n');
  const prior = [];
  for (let i = 0; i < priorRounds; i++) {
    prior.push({ pr: PR, head: 'd'.repeat(40), base: BASE, pass: false, counted: true, refusedBy: 'reviewer',
      findings: [add.id], round: i + 1 });
  }
  writeFileSync(join(dir, 'reviews.json'), JSON.stringify({ records: prior }));
  const out = execFileSync('python3', ['-c', `
import importlib.util, json, sys
sys.path.insert(0, ${JSON.stringify(resolve(ROOT, 'scripts'))})
spec = importlib.util.spec_from_file_location("fr", ${JSON.stringify(SCRIPT)})
fr = importlib.util.module_from_spec(spec); spec.loader.exec_module(fr)
ANSWER = json.loads(${JSON.stringify(JSON.stringify(answer))})
SEEN = {}
fr.tree_head = lambda tree, base: ${JSON.stringify(HEAD)}
fr.findings_left = lambda pr, expected: []
fr.back_test = lambda pr, base, tree=None: {"pr": pr, "base": base, "head": ${JSON.stringify(HEAD)}, "ran": True, "error": None, "refuse": False,
    "files": [], "checkFiles": [], "proven": [{"test": ${JSON.stringify(PROVES)}, "name": "the box opens in front"},
               {"test": "tests/a-thing.test.js > the row parses", "name": "the row parses"}]}
fr.gh_pr = lambda pr: ("body", ${JSON.stringify(HEAD)})
fr.tree_diff = lambda tree, base: ""
fr.backtest_table = lambda bt: "(back-test table)"
fr.changed_files = lambda tree, base: []
fr.restore_instructions = lambda tree, base, changes: []
def launch(prompt, stdin, cwd):
    SEEN["prompt"], SEEN["stdin"] = prompt, stdin
    return True, json.dumps(dict(ANSWER, head=${JSON.stringify(HEAD)}))
fr.launch = launch
MODE = ${JSON.stringify(plans)}
if MODE == "ok":
    fr.build_plans = lambda builds: ({f: ${JSON.stringify(PLAN)} for f in builds}, None)
elif MODE == "none":
    fr.build_plans = lambda builds: (None, "the approved plan of task ${TASK} could not be read (HTTP 503)")
else:
    TASKREC = json.loads(${JSON.stringify(JSON.stringify(taskRec))})
    real_load = fr._load
    def load(name, filename):
        mod = real_load(name, filename)
        if name == "build_lane":
            m = mod.ad()
            def read(i):
                if TASKREC is None or i != TASKREC["id"]:
                    raise RuntimeError("Airtable GET -> HTTP 404")
                f = {m.AF["name"]: TASKREC["name"], m.AF["status"]: "Today", m.AF["approvalOutcome"]: TASKREC["outcome"],
                     m.AF["approvedAt"]: "2026-11-30T10:00:00.000Z", m.AF["notes"]: "",
                     m.AF["agentOutput"]: ${JSON.stringify(PLAN)}, m.AF["taskType"]: "Build",
                     m.AF["sentForApprovalBy"]: ["recAgentAaaaaaaaa"]}
                return {"id": i, "createdTime": "2026-11-01T09:00:00.000Z", "fields": f}
            mod.read_task = read
        return mod
    fr._load = load
r = fr.review(${PR}, ${JSON.stringify(BASE)}, tree="/nonexistent-tree")
led = [json.loads(l) for l in open(${JSON.stringify(ledger)}) if l.strip()]
print(json.dumps({"r": {k: r.get(k) for k in ("pass", "refusedBy", "why", "round", "build", "buildStrict", "outOfPlanFiled", "sendBack")},
                  "passed": fr.passed(${PR}, ${JSON.stringify(HEAD)}),
                  "prompt": SEEN.get("prompt", ""), "stdin": SEEN.get("stdin", ""),
                  "added": [x for x in led if x.get("op") == "add" and x.get("routine") == "build-review"],
                  "recurs": [x for x in led if x.get("op") == "recur"]}))
`], { encoding: 'utf8', env: { ...process.env, FINDINGS_FILE: ledger, FINDINGS_OVERFLOW_FILE: join(dir, 'ofl.jsonl'),
    FINDINGS_AGENTS_CACHE: join(dir, 'agents.json'), FIXER_REVIEW_DIR: dir } });
  return JSON.parse(out.trim().split('\n').pop());
}

// A build's answer carries in_plan; a fault fix's does not (the old schema).
const finding = (over = {}, { build = true } = {}) => {
  const f = { id: FID, test_fails_without_fix: 'yes', tests: [PROVES], cause: 'pass',
    elsewhere: 'fail', why: 'The fix is right; three more dialogs share the bug.',
    where_else: ['scripts/a-thing.applescript:10', 'scripts/a-thing.applescript:20'], ...over };
  if (build && !('in_plan' in f)) f.in_plan = [];
  if (!build) delete f.in_plan;
  return { findings: [f], verdict: 'send-back' };
};

describe('second reviewer: an approved build is judged on the plan Kevin approved', () => {
  it('"the same bug is elsewhere" outside the plan files the places as a new finding and the build passes', () => {
    const r = review({ answer: finding() });
    expect(r.r.pass).toBe(true);
    expect(r.r.refusedBy).toBeNull();
    expect(r.r.build).toBe(true);
    expect(r.passed).toBe(true);
    expect(r.added).toHaveLength(1);
    expect(r.added[0].where).toBe('scripts/a-thing.applescript:10, scripts/a-thing.applescript:20');
    expect(r.added[0].title).toMatch(/Same bug outside approved build 20261201-build-lane-9001 \(PR #4242\)/);
    expect(r.r.outOfPlanFiled).toEqual([r.added[0].id]);
  });

  it('the reviewer is shown the approved plan and asked to split in_plan from where_else', () => {
    const r = review({ answer: finding() });
    expect(r.stdin).toMatch(/=== THE PLAN KEVIN APPROVED, per build finding/);
    expect(r.stdin).toContain(`--- plan for ${FID} ---\n${PLAN}`);
    expect(r.prompt).toMatch(/THIS PR IS AN APPROVED BUILD/);
    expect(r.prompt).toMatch(/"in_plan": \["file:line"\]/);
  });

  it('a place the plan asked for that still has the bug is a send-back, and nothing is filed', () => {
    const r = review({ answer: finding({ where_else: [], in_plan: ['scripts/a-thing.applescript:30'] }) });
    expect(r.r.pass).toBe(false);
    expect(r.r.refusedBy).toBe('reviewer');
    expect(r.r.sendBack[0].why).toMatch(/the plan asked for this and the same bug is still there: scripts\/a-thing.applescript:30/);
    expect(r.added).toHaveLength(0);
    expect(r.passed).toBe(false);
  });

  it('a build whose plan cannot be read is judged the strict way: elsewhere sends it back, two rounds', () => {
    const r = review({ answer: finding({}, { build: false }), plans: 'none' });
    expect(r.r.build).toBe(false);
    expect(r.r.buildStrict).toMatch(/could not be read/);
    expect(r.r.pass).toBe(false);
    expect(r.r.sendBack[0].why).toMatch(/the same bug is elsewhere: scripts\/a-thing.applescript:10/);
    expect(r.stdin).not.toMatch(/THE PLAN KEVIN APPROVED/);
    expect(r.added).toHaveLength(0);
    const used = review({ answer: finding({}, { build: false }), plans: 'none', priorRounds: 2 });
    expect(used.r.refusedBy).toBe('rounds');
  });

  it('a forged build tag (a task that does not exist, or one Kevin did not approve) earns the strict rule', () => {
    const gone = review({ answer: finding({}, { build: false }), plans: 'real', taskRec: null });
    expect(gone.r.build).toBe(false);
    expect(gone.r.buildStrict).toMatch(/could not be read .*HTTP 404/);
    expect(gone.r.pass).toBe(false);
    const unapproved = review({ answer: finding({}, { build: false }), plans: 'real',
      taskRec: { id: TASK, name: 'BUILD: a box', outcome: '' } });
    expect(unapproved.r.build).toBe(false);
    expect(unapproved.r.buildStrict).toMatch(/Kevin has not approved it/);
    expect(unapproved.added).toHaveLength(0);
  });

  it('control: a real approved build, read through the build lane itself, is judged on its plan', () => {
    const r = review({ answer: finding(), plans: 'real', taskRec: { id: TASK, name: 'BUILD: a box', outcome: 'Approved as-is' } });
    expect(r.r.buildStrict).toBeFalsy();
    expect(r.r.build).toBe(true);
    expect(r.stdin).toContain(PLAN);
    expect(r.r.pass).toBe(true);
  });

  it('a build gets a third round, and is refused for rounds after three, through the lane\'s hand-back door', () => {
    const third = review({ answer: finding(), priorRounds: 2 });
    expect(third.r.refusedBy).toBeNull();
    expect(third.r.round).toBe(3);
    expect(third.r.pass).toBe(true);
    const fourth = review({ answer: finding(), priorRounds: 3 });
    expect(fourth.r.refusedBy).toBe('rounds');
    expect(fourth.r.why).toMatch(/three rounds used on an approved build: build-lane.py next closes its finding rejected \('CANNOT BUILD AS APPROVED:'\)/);
    expect(fourth.passed).toBe(false);
  });

  it('a cause fault inside the plan still blocks a build', () => {
    const r = review({ answer: finding({ cause: 'fail', elsewhere: 'pass', where_else: [] }), priorRounds: 1 });
    expect(r.r.pass).toBe(false);
    expect(r.r.refusedBy).toBe('reviewer');
    expect(r.r.sendBack[0].why).toMatch(/symptom, not the cause/);
    expect(r.passed).toBe(false);
    expect(r.added).toHaveLength(0);
  });

  it('a build with no test that fails without it is still sent back (check 1 is kept)', () => {
    const r = review({ answer: finding({ test_fails_without_fix: 'no', tests: [] }) });
    expect(r.r.pass).toBe(false);
    expect(r.r.sendBack[0].why).toMatch(/no test fails without the fix/);
  });

  it('"elsewhere: fail" naming no place cannot be filed, so a build is still sent back', () => {
    const r = review({ answer: finding({ where_else: [] }) });
    expect(r.r.pass).toBe(false);
    expect(r.r.sendBack[0].why).toMatch(/named no place to file/);
  });

  it('control: a fault fix keeps all three checks and the two rounds', () => {
    const sent = review({ build: false, answer: finding({}, { build: false }) });
    expect(sent.r.pass).toBe(false);
    expect(sent.r.sendBack[0].why).toMatch(/the same bug is elsewhere: scripts\/a-thing.applescript:10/);
    expect(sent.added).toHaveLength(0);
    const used = review({ build: false, answer: finding({}, { build: false }), priorRounds: 2 });
    expect(used.r.refusedBy).toBe('rounds');
  });
});

describe('second reviewer: the places outside a build\'s plan are never lost', () => {
  it('every place goes in the detail; past twelve the where says how many more', () => {
    const places = Array.from({ length: 15 }, (_, i) => `scripts/b-thing.py:${i + 1}`);
    const r = review({ answer: finding({ where_else: places }) });
    expect(r.r.pass).toBe(true);
    expect(r.added).toHaveLength(1);
    expect(r.added[0].where).toMatch(/scripts\/b-thing.py:12 and 3 more \(every place is in the detail\)$/);
    expect(r.added[0].detail).toMatch(/Every place \(15\): /);
    for (const p of places) expect(r.added[0].detail).toContain(p);
  });

  it('a fold onto a finding already pending on another PR is not filed, so the build does not pass on it', () => {
    const other = [
      { op: 'add', id: '20261120-queue-fixer-777', ts: '2026-11-20T08:00:00Z', routine: 'queue-fixer', severity: 'medium',
        title: 'other', where: 'scripts/a.py def parse_row', touches_code: true },
      { op: 'close', id: '20261120-queue-fixer-777', ts: '2026-11-21T08:00:00Z', outcome: 'pending', pr: '999', note: 'x' }];
    const r = review({ answer: finding({ where_else: ['scripts/a.py:10 def parse_row'] }), extra: other });
    expect(r.r.pass).toBe(false);
    expect(r.r.refusedBy).toBe('cannot-run');
    expect(r.r.why).toMatch(/folded onto finding 20261120-queue-fixer-777, which is pending, so they are not recorded/);
    expect(r.passed).toBe(false);
  });

  it('a fold onto Kevin\'s own change request pending on this same PR is not filed either', () => {
    const edit = '20261201-merge-approved-55';
    const other = [
      { op: 'add', id: edit, ts: '2026-12-01T10:00:00Z', routine: 'merge-approved', severity: 'high',
        title: 'Kevin asked for a change on PR #4242', where: 'scripts/a.py def parse_row', touches_code: true },
      { op: 'close', id: edit, ts: '2026-12-01T11:00:00Z', outcome: 'pending', pr: String(PR), note: 'x' }];
    const ans = finding({ where_else: ['scripts/a.py:10 def parse_row'] });
    ans.findings.push({ id: edit, test_fails_without_fix: 'yes', tests: ['tests/a-thing.test.js > the row parses'], cause: 'pass', elsewhere: 'pass',
      why: 'Text only.', where_else: [], in_plan: [] });
    const r = review({ answer: ans, extra: other });
    expect(r.r.build).toBe(true);
    expect(r.r.pass).toBe(false);
    expect(r.r.why).toMatch(new RegExp(`folded onto finding ${edit}, which is pending on this PR`));
  });

  it('a fold onto a finding still open keeps every place in its recurrence note, and the build passes', () => {
    const other = [
      { op: 'add', id: '20261120-queue-fixer-778', ts: '2026-11-20T08:00:00Z', routine: 'queue-fixer', severity: 'medium',
        title: 'other', where: 'scripts/a.py def parse_row', touches_code: true }];
    const r = review({ answer: finding({ where_else: ['scripts/a.py:10 def parse_row', 'scripts/c.py:4'] }), extra: other });
    expect(r.r.pass).toBe(true);
    expect(r.r.outOfPlanFiled).toEqual(['20261120-queue-fixer-778']);
    const rec = r.recurs.find(x => x.id === '20261120-queue-fixer-778');
    expect(rec.note).toContain('scripts/a.py:10 def parse_row; scripts/c.py:4');
  });

  it('a full build-review queue never stops a build: the places are filed past the cap', () => {
    const full = Array.from({ length: 15 }, (_, i) => ({ op: 'add', id: `20261130-build-review-${i}`, ts: '2026-11-30T08:00:00Z',
      routine: 'build-review', severity: 'medium', title: `t${i}`, where: `w${i}`, touches_code: true }));
    const r = review({ answer: finding({ where_else: ['scripts/d-thing.py:7'] }), extra: full });
    expect(r.r.pass).toBe(true);
    expect(r.added.filter(x => x.where === 'scripts/d-thing.py:7')).toHaveLength(1);
  });
});
