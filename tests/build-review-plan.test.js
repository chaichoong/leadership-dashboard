import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'fs';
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
// a temp review state. A build: the where_else places become a new finding and the build passes on
// its plan; it is never closed for rounds; a cause fault still blocks. A fault PR keeps all of it.
const PR = 4242;
const BASE = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
const PROVES = 'tests/a-thing.test.js > the box opens in front';

function review({ build = true, answer, priorRounds = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), 'build-review-'));
  const ledger = join(dir, 'findings.jsonl');
  const add = { op: 'add', id: '20261201-build-lane-9001', ts: '2026-12-01T08:00:00Z', routine: 'build-lane',
    severity: 'high', title: 'Approved build (recBuildAaaaaaaaa): a box', where: 'the plan Kevin approved',
    touches_code: true };
  if (build) add.build_task = 'recBuildAaaaaaaaa';
  writeFileSync(ledger, [add,
    { op: 'close', id: add.id, ts: '2026-12-01T09:00:00Z', outcome: 'pending', pr: String(PR), note: 'built' }]
    .map(r => JSON.stringify(r)).join('\n') + '\n');
  const prior = [];
  for (let i = 0; i < priorRounds; i++) {
    prior.push({ pr: PR, head: 'd'.repeat(40), base: BASE, pass: false, counted: true, refusedBy: 'reviewer',
      findings: [add.id], round: i + 1 });
  }
  writeFileSync(join(dir, 'reviews.json'), JSON.stringify({ records: prior }));
  const out = execFileSync('python3', ['-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("fr", ${JSON.stringify(SCRIPT)})
fr = importlib.util.module_from_spec(spec); spec.loader.exec_module(fr)
ANSWER = json.loads(${JSON.stringify(JSON.stringify(answer))})
fr.tree_head = lambda tree, base: ${JSON.stringify(HEAD)}
fr.findings_left = lambda pr, expected: []
fr.back_test = lambda pr, base, tree=None: {"base": base, "ran": True, "error": None, "refuse": False,
    "files": [], "checkFiles": [], "proven": [{"test": ${JSON.stringify(PROVES)}, "name": "the box opens in front"}]}
fr.gh_pr = lambda pr: ("body", ${JSON.stringify(HEAD)})
fr.tree_diff = lambda tree, base: ""
fr.changed_files = lambda tree, base: []
fr.restore_instructions = lambda tree, base, changes: []
fr.material = lambda *a: ""
fr.launch = lambda prompt, stdin, cwd: (True, json.dumps(dict(ANSWER, head=${JSON.stringify(HEAD)})))
r = fr.review(${PR}, ${JSON.stringify(BASE)}, tree="/nonexistent-tree")
led = [json.loads(l) for l in open(${JSON.stringify(ledger)}) if l.strip()]
print(json.dumps({"r": {k: r.get(k) for k in ("pass", "refusedBy", "why", "round", "build", "outOfPlanFiled", "sendBack")},
                  "passed": fr.passed(${PR}, ${JSON.stringify(HEAD)}),
                  "added": [x for x in led if x.get("op") == "add" and x.get("routine") == "build-review"]}))
`], { encoding: 'utf8', env: { ...process.env, FINDINGS_FILE: ledger, FINDINGS_OVERFLOW_FILE: join(dir, 'ofl.jsonl'),
    FINDINGS_AGENTS_CACHE: join(dir, 'agents.json'), FIXER_REVIEW_DIR: dir } });
  return JSON.parse(out.trim().split('\n').pop());
}

const finding = (over = {}) => ({
  findings: [{ id: '20261201-build-lane-9001', test_fails_without_fix: 'yes', tests: [PROVES], cause: 'pass',
    elsewhere: 'fail', why: 'The fix is right; three more dialogs share the bug.',
    where_else: ['scripts/a-thing.applescript:10', 'scripts/a-thing.applescript:20'], ...over }],
  verdict: 'send-back',
});

describe('second reviewer: an approved build is judged on the plan Kevin approved', () => {
  it('"the same bug is elsewhere" on a build files the places as a new finding and the build passes', () => {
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

  it('a build is never closed for rounds: round 3 is reviewed, and passes on its plan', () => {
    const r = review({ answer: finding(), priorRounds: 2 });
    expect(r.r.refusedBy).toBeNull();
    expect(r.r.round).toBe(3);
    expect(r.r.pass).toBe(true);
  });

  it('a cause fault inside the plan still blocks a build, round after round, and never closes it', () => {
    const r = review({ answer: finding({ cause: 'fail', elsewhere: 'pass', where_else: [] }), priorRounds: 2 });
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
    const sent = review({ build: false, answer: finding() });
    expect(sent.r.pass).toBe(false);
    expect(sent.r.sendBack[0].why).toMatch(/the same bug is elsewhere: scripts\/a-thing.applescript:10/);
    expect(sent.added).toHaveLength(0);
    const used = review({ build: false, answer: finding(), priorRounds: 2 });
    expect(used.r.refusedBy).toBe('rounds');
  });
});
