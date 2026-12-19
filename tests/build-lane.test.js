import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LANE = resolve(ROOT, 'scripts/build-lane.py');
const FINDINGS = resolve(ROOT, 'scripts/findings.py');

// AN APPROVED BUILD GETS BUILT (Kevin, 20 Nov 2026). Approving a Build card built nothing: the
// hand-back run filed a finding and kept the task open, and the fault fixer (2 closed that day,
// 391 open) never reached one. Ten approved builds were open, the oldest from 30 Sep; one ranked
// 347th of 378. These tests drive the real build-lane.py and findings.py against a temp findings
// queue, with the task reads, the dispatcher's CLI and GitHub stubbed: every dispatcher call lands
// in CALLS, every task read comes from TASKS.
function lane(snippet, queue = '') {
  const dir = mkdtempSync(join(tmpdir(), 'build-lane-'));
  const file = join(dir, 'findings.jsonl');
  writeFileSync(file, queue);
  const script = `
import importlib.util, json, sys, io, contextlib
sys.path.insert(0, ${JSON.stringify(resolve(ROOT, 'scripts'))})
spec = importlib.util.spec_from_file_location('bl', ${JSON.stringify(LANE)})
bl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bl)
m = bl.ad()
AF = m.AF
TASKS, CALLS, PRS = {}, [], {}
def task(i, name="BUILD: a thing", ttype="Build", outcome="Approved as-is", status="Today",
         approved="2026-11-18T10:00:00.000Z", created="2026-09-01T09:00:00.000Z", sent=True, hard=False, notes=""):
    f = {AF["name"]: name, AF["status"]: status, AF["approvalOutcome"]: outcome, AF["approvedAt"]: approved,
         AF["notes"]: notes, AF["agentOutput"]: "PLAN for " + i}
    if ttype: f[AF["taskType"]] = ttype
    if sent: f[AF["sentForApprovalBy"]] = ["recAgentAaaaaaaaa"]
    if hard: f[m.HARD_DEADLINE_FIELD] = True
    TASKS[i] = {"id": i, "createdTime": created, "fields": f}
def _read(i):
    if i not in TASKS: raise RuntimeError("Airtable GET -> HTTP 404")
    return json.loads(json.dumps(TASKS[i]))
def _dispatch(args):
    CALLS.append(list(args))
    if args[0] == "complete": TASKS[args[1]]["fields"][AF["status"]] = "Completed"
    return 0, "{}", ""
bl.read_task = _read
bl.dispatch_cli = _dispatch
# GitHub is never reached: a PR the test did not set reads as open and unmerged.
bl.github_pr = lambda n: PRS.get(int(n)) or {"merged": False, "mergeCommit": "", "url": "", "state": "open"}
class A:
    def __init__(self, **kw): self.__dict__.update(kw)
def run(fn, **kw):
    out, err = io.StringIO(), None
    try:
        with contextlib.redirect_stdout(out):
            fn(A(**kw))
    except SystemExit as e:
        err = str(e)
    return {"out": out.getvalue(), "err": err}
def state(): return bl.findings.current_state()
def lane_rows(): return [dict(id=r["id"], task=r.get("build_task"), status=r.get("status")) for r in bl.lane(state())]
${snippet}
`;
  const out = execFileSync('python3', ['-c', script], {
    encoding: 'utf8', env: { ...process.env, FINDINGS_FILE: file, FINDINGS_OVERFLOW_FILE: join(dir, 'ofl.jsonl'),
      // The second reviewer's record and the queue events are read by `next` and `report`: never the live ones.
      FIXER_REVIEW_DIR: dir, JOB_QUEUE_EVENTS: join(dir, 'queue-events.jsonl') },
  });
  return { ...JSON.parse(out.trim().split('\n').pop()), file, dir };
}

function line(rec) { return JSON.stringify(rec) + '\n'; }

describe('request: an approved Build card goes in the lane and rests on its wall', () => {
  it('files one build finding that names the task, and walls the task on it', () => {
    const r = lane(`
task("recBuildAaaaaaaaa")
res = run(bl.cmd_request, task="recBuildAaaaaaaaa", finding="")
print(json.dumps({"res": res, "lane": lane_rows(), "calls": CALLS}))`);
    expect(r.res.err).toBeNull();
    expect(r.lane).toHaveLength(1);
    expect(r.lane[0]).toMatchObject({ task: 'recBuildAaaaaaaaa', status: 'open' });
    const block = r.calls.find(c => c[0] === 'block');
    expect(block).toEqual(['block', 'recBuildAaaaaaaaa', '--kind', 'TOOL', '--subject', 'approved build',
      '--why', expect.stringContaining('Kevin approved this build on 2026-11-18'), '--finding', r.lane[0].id]);
    expect(JSON.parse(r.res.out)).toMatchObject({ queued: true, finding: r.lane[0].id });
  });

  it('a name that starts BUILD: counts whatever the Task Type, and asking twice files nothing new', () => {
    const r = lane(`
task("recBuildAaaaaaaaa", name="BUILD: weekly swaps", ttype="Analysis")
a = run(bl.cmd_request, task="recBuildAaaaaaaaa", finding="")
b = run(bl.cmd_request, task="recBuildAaaaaaaaa", finding="")
print(json.dumps({"a": a, "b": b, "lane": lane_rows()}))`);
    expect(r.a.err).toBeNull();
    expect(r.b.err).toBeNull();
    expect(r.lane).toHaveLength(1);
    expect(JSON.parse(r.b.out).reused).toBe(true);
  });

  it('refuses work Kevin has not approved, a forged approval, a non-build, a MERGE card and a closed task', () => {
    const r = lane(`
task("recNotApprovedaaa", outcome="")
task("recForgedaaaaaaaa", sent=False)
task("recCopiedaaaaaaaa", approved="2026-08-01T00:00:00.000Z")
task("recAnalysisaaaaaa", name="Look at the rent", ttype="Analysis")
task("recMergeCardaaaaa", name="MERGE: PR #12 — Queue fixer")
task("recClosedaaaaaaaa", status="Completed")
out = {i: run(bl.cmd_request, task=i, finding="")["err"] for i in TASKS}
print(json.dumps({"out": out, "lane": lane_rows(), "calls": CALLS}))`);
    expect(r.out.recNotApprovedaaa).toMatch(/Kevin has not approved it/);
    expect(r.out.recForgedaaaaaaaa).toMatch(/not a real one: it never went through the approval gate/);
    expect(r.out.recCopiedaaaaaaaa).toMatch(/earlier than the task itself/);
    expect(r.out.recAnalysisaaaaaa).toMatch(/not a Build card/);
    expect(r.out.recMergeCardaaaaa).toMatch(/MERGE card/);
    expect(r.out.recClosedaaaaaaaa).toMatch(/Completed/);
    expect(r.lane).toHaveLength(0);
    expect(r.calls).toHaveLength(0);
  });

  it('adopts the finding an older carry-out filed, and a fault-fixer deferral comes back open', () => {
    const q = line({ op: 'add', id: '20261116-agent-dispatch-1331', ts: '2026-11-16T16:35:51Z', routine: 'agent-dispatch',
      severity: 'medium', title: 'Build approved twice: eBay search (task recDPkv36UXe8QDD9)', where: 'scripts/ebay-search.py', touches_code: true })
      + line({ op: 'close', id: '20261116-agent-dispatch-1331', ts: '2026-11-17T07:00:00Z', outcome: 'deferred', note: 'too big' });
    const r = lane(`
task("recDPkv36UXe8QDD9")
res = run(bl.cmd_request, task="recDPkv36UXe8QDD9", finding="20261116-agent-dispatch-1331")
print(json.dumps({"res": res, "lane": lane_rows(), "calls": CALLS}))`, q);
    expect(r.res.err).toBeNull();
    expect(r.lane).toEqual([{ id: '20261116-agent-dispatch-1331', task: 'recDPkv36UXe8QDD9', status: 'open' }]);
    expect(r.calls[0]).toContain('20261116-agent-dispatch-1331');
  });

  it('after the slot could not build it, asks for a revised card; a new approval queues it again', () => {
    const q = line({ op: 'add', id: '20261120-build-lane-1', ts: '2026-11-19T00:00:00Z', routine: 'build-lane',
      severity: 'high', title: 'Approved build: x', where: 'the plan Kevin approved on task recBuildAaaaaaaaa',
      touches_code: true, build_task: 'recBuildAaaaaaaaa' })
      + line({ op: 'close', id: '20261120-build-lane-1', ts: '2026-11-20T08:00:00Z', outcome: 'rejected',
        note: 'CANNOT BUILD AS APPROVED: the plan needs a paid API key' });
    const r = lane(`
task("recBuildAaaaaaaaa", approved="2026-11-18T10:00:00.000Z")
before = run(bl.cmd_request, task="recBuildAaaaaaaaa", finding="")
TASKS["recBuildAaaaaaaaa"]["fields"][AF["approvedAt"]] = "2026-11-21T10:00:00.000Z"
after = run(bl.cmd_request, task="recBuildAaaaaaaaa", finding="")
print(json.dumps({"before": before, "after": after, "lane": lane_rows()}))`, q);
    expect(r.before.err).toMatch(/could not build it as approved.*paid API key.*revised plan card/);
    expect(r.after.err).toBeNull();
    expect(r.lane.filter(x => x.status === 'open')).toHaveLength(1);
  });
});

describe('worklist: approved builds are the build slot\'s, never in the fault sections', () => {
  it('lists a build under APPROVED BUILDS even when it sits on a TOOL wall, and leaves it out of BLOCKING and THE REST', () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-lane-wl-'));
    const q = join(dir, 'q.jsonl');
    writeFileSync(q,
      line({ op: 'add', id: 'b-1', ts: '2026-11-19T00:00:00Z', routine: 'build-lane', severity: 'high',
        title: 'Approved build: eBay search', where: 'task recDPkv36UXe8QDD9', touches_code: true, build_task: 'recDPkv36UXe8QDD9' })
      + line({ op: 'add', id: 'f-1', ts: '2026-11-19T00:00:00Z', routine: 'agent-dispatch', severity: 'high',
        title: 'Agent blocked: a fault', where: 'x', touches_code: true })
      + line({ op: 'add', id: 'f-2', ts: '2026-11-19T00:00:00Z', routine: 'agent-dispatch', severity: 'low',
        title: 'Some other fault', where: 'y', touches_code: true }));
    const blockers = join(dir, 'blockers.json');
    writeFileSync(blockers, JSON.stringify({ openTasksRead: true, readAt: '2026-11-20T08:00:00Z', open: [
      { kind: 'TOOL', task: 'recDPkv36UXe8QDD9', finding: 'b-1', days: 2 },
      { kind: 'TOOL', task: 'recOtherTaskaaaaa', finding: 'f-1', days: 1 }] }));
    const env = { ...process.env, FINDINGS_FILE: q, FINDINGS_OVERFLOW_FILE: join(dir, 'o.jsonl') };
    const text = execFileSync('python3', [FINDINGS, 'worklist', '--blockers', blockers], { encoding: 'utf8', env });
    const json = JSON.parse(execFileSync('python3', [FINDINGS, 'worklist', '--blockers', blockers, '--json'], { encoding: 'utf8', env }));
    expect(text.split('\n')[0]).toMatch(/^BLOCKING: 1 finding/);   // the first line the fixer reads is unchanged
    expect(text).toMatch(/APPROVED BUILDS: 1 build\(s\)[^\n]*\n  b-1  task recDPkv36UXe8QDD9/);
    expect(json.builds.map(b => [b.finding, b.task])).toEqual([['b-1', 'recDPkv36UXe8QDD9']]);
    expect(json.blocking.map(b => b.finding)).toEqual(['f-1']);
    expect(json.rest.map(r => r.id)).toEqual(['f-2']);
  });

  it('build-tag adopts a finding once, and refuses a second task or a closed finding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-lane-tag-'));
    const q = join(dir, 'q.jsonl');
    writeFileSync(q, line({ op: 'add', id: 'f-1', ts: '2026-11-19T00:00:00Z', routine: 'agent-dispatch', severity: 'high', title: 't', where: 'w' })
      + line({ op: 'add', id: 'f-2', ts: '2026-11-19T00:00:00Z', routine: 'agent-dispatch', severity: 'high', title: 't2', where: 'w2' })
      + line({ op: 'close', id: 'f-2', ts: '2026-11-19T01:00:00Z', outcome: 'fixed', evidence: 'abc' }));
    const env = { ...process.env, FINDINGS_FILE: q };
    const tag = (...a) => { try { execFileSync('python3', [FINDINGS, 'build-tag', ...a], { encoding: 'utf8', env, stdio: 'pipe' }); return 0; } catch (e) { return e.status; } };
    expect(tag('f-1', '--task', 'recBuildAaaaaaaaa')).toBe(0);
    expect(tag('f-1', '--task', 'recBuildAaaaaaaaa')).toBe(0);     // asking again is a no-op
    expect(tag('f-1', '--task', 'recOtherTaskaaaaa')).toBe(2);     // one finding builds one task
    expect(tag('f-2', '--task', 'recOtherTaskaaaaa')).toBe(2);     // a landed fix is not a build waiting
    expect(readFileSync(q, 'utf8').split('\n').filter(l => l.includes('"op": "build"'))).toHaveLength(1);
  });

  // ─── THE AFTERNOON SLOT'S CLAIM IS A BUILD IN PROGRESS TOO ─────────────────
  //
  // Sibling of finding 20261217-phase-1-1725, found sweeping for the same drift. build-tag
  // reopens a CLAIMED finding so a fault fixer's park cannot hold the build lane for twelve
  // hours — but it recognised only the string "build-slot". The 15:30 slot has claimed under
  // "build-slot-afternoon" since 6 Dec 2026 (Kevin, 4 Dec 2026, throughput fix 3), so its own
  // build in progress read as a fault fixer's claim and was reopened out from under it. Both
  // slot names are a build; anything else is still the park this guard exists for.
  it('build-tag leaves EITHER build slot\'s claim alone, and still reopens a fault fixer\'s', () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-lane-slotclaim-'));
    const env = { ...process.env };
    const reopensAfterClaimBy = (by) => {
      const q = join(dir, `q-${by}.jsonl`);
      writeFileSync(q, line({ op: 'add', id: 'f-1', ts: '2026-12-18T00:00:00Z', routine: 'agent-dispatch',
        severity: 'high', title: 't', where: 'w' })
        + line({ op: 'claim', id: 'f-1', ts: '2026-12-19T06:00:00Z', by }));
      execFileSync('python3', [FINDINGS, 'build-tag', 'f-1', '--task', 'recBuildAaaaaaaaa'],
        { encoding: 'utf8', env: { ...env, FINDINGS_FILE: q }, stdio: 'pipe' });
      return readFileSync(q, 'utf8').split('\n').filter(l => l.includes('"op": "reopen"')).length;
    };
    expect(`build-slot reopens: ${reopensAfterClaimBy('build-slot')}`).toBe('build-slot reopens: 0');
    expect(`build-slot-afternoon reopens: ${reopensAfterClaimBy('build-slot-afternoon')}`)
      .toBe('build-slot-afternoon reopens: 0');
    // The control: a fault fixer's claim is still reopened, so the widening is to two named
    // slots and not to every claimer.
    expect(`queue-fixer reopens: ${reopensAfterClaimBy('queue-fixer')}`).toBe('queue-fixer reopens: 1');
  });
});

describe('next: one build at a time, deadline first, then the oldest approval', () => {
  const q = ['A', 'B', 'C', 'D'].map((x, n) => line({ op: 'add', id: `b-${x}`, ts: `2026-11-1${n}T00:00:00Z`, routine: 'build-lane',
    severity: 'high', title: `Approved build ${x}`, where: `task ${x}`, touches_code: true, build_task: `recBuild${x}aaaaaaaa` })).join('');

  it('takes the Hard Deadline build first, then the oldest approval; drops a closed task; says what it could not read', () => {
    const r = lane(`
task("recBuildAaaaaaaaa", approved="2026-10-01T00:00:00.000Z")
task("recBuildBaaaaaaaa", approved="2026-11-18T00:00:00.000Z", hard=True)
task("recBuildCaaaaaaaa", status="Completed")
def rd(i):
    if i == "recBuildDaaaaaaaa": raise RuntimeError("Airtable GET -> HTTP 503: try later")
    return bl.view(bl.read_task(i))
out = bl.plan_next(state(), rd, on_origin=lambda b: False)
print(json.dumps(out))`, q);
    expect(r.take.task).toBe('recBuildBaaaaaaaa');
    expect(r.queue.map(x => x.task)).toEqual(['recBuildBaaaaaaaa', 'recBuildAaaaaaaaa']);
    expect(r.drop.map(x => x.task)).toEqual(['recBuildCaaaaaaaa']);
    expect(r.unread.map(x => x.task)).toEqual(['recBuildDaaaaaaaa']);
    expect(r.orderChecked).toBe(false);
  });

  it('takes nothing new while a build is being worked', () => {
    const claimed = q + line({ op: 'claim', id: 'b-C', ts: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), by: 'build-slot' });
    const r = lane(`
for x in "ABCD": task("recBuild%saaaaaaaa" % x)
print(json.dumps(bl.plan_next(state(), lambda i: bl.view(bl.read_task(i)), on_origin=lambda b: False)))`, claimed);
    expect(r.take).toBeNull();
    expect(r.inProgress.map(x => x.finding)).toEqual(['b-C']);
  });
});

describe('finish: the task closes only on a merged PR, with the PR as proof', () => {
  const add = line({ op: 'add', id: 'b-1', ts: '2026-11-19T00:00:00Z', routine: 'build-lane', severity: 'high',
    title: 'Approved build', where: 'task', touches_code: true, build_task: 'recBuildAaaaaaaaa' });

  it('writes BUILT with the PR and merge commit, then completes', () => {
    const q = add + line({ op: 'close', id: 'b-1', ts: '2026-11-20T08:00:00Z', outcome: 'pending', pr: '1001' })
      + line({ op: 'land', id: 'b-1', ts: '2026-11-20T08:30:00Z', pr: '1001' });
    const r = lane(`
task("recBuildAaaaaaaaa")
PRS[1001] = {"merged": True, "mergeCommit": "abcdef1234567890", "url": "https://github.com/x/y/pull/1001", "state": "closed"}
res = run(bl.cmd_finish, task="recBuildAaaaaaaaa", changed="")
print(json.dumps({"res": res, "calls": CALLS}))`, q);
    expect(r.res.err).toBeNull();
    expect(r.calls[0][0]).toBe('annotate');
    expect(r.calls[0][3]).toMatch(/^BUILT: PR #1001 merged, commit abcdef123456 \(https:\/\/github.com\/x\/y\/pull\/1001\)/);
    expect(r.calls[1]).toEqual(['complete', 'recBuildAaaaaaaaa']);
  });

  it('refuses while the PR waits, when GitHub says it did not merge, and after the slot sent it back', () => {
    const pending = add + line({ op: 'close', id: 'b-1', ts: '2026-11-20T08:00:00Z', outcome: 'pending', pr: '1002' });
    const notMerged = add + line({ op: 'land', id: 'b-1', ts: '2026-11-20T08:30:00Z', pr: '1003' });
    const rejected = add + line({ op: 'close', id: 'b-1', ts: '2026-11-20T08:00:00Z', outcome: 'rejected', note: 'CANNOT BUILD AS APPROVED: needs a key' });
    const snippet = `
task("recBuildAaaaaaaaa")
PRS[1003] = {"merged": False, "mergeCommit": "", "url": "", "state": "closed"}
res = run(bl.cmd_finish, task="recBuildAaaaaaaaa", changed="")
print(json.dumps({"res": res, "calls": CALLS}))`;
    const a = lane(snippet, pending);
    const b = lane(snippet, notMerged);
    const c = lane(snippet, rejected);
    expect(a.res.err).toMatch(/waits on PR #1002/);
    expect(b.res.err).toMatch(/PR #1003 is closed on GitHub/);
    expect(c.res.err).toMatch(/needs a key.*revised plan card/);
    for (const x of [a, b, c]) expect(x.calls).toEqual([]);
  });
});

describe('the skills that run the lane say so', () => {
  const skill = (n) => readFileSync(resolve(ROOT, '.claude/scheduled-tasks', n, 'SKILL.md'), 'utf8');
  it('the dispatcher carries an approved Build out through the lane and closes it with finish', () => {
    const s = skill('agent-dispatch');
    expect(s).toMatch(/build-lane\.py request TASKID/);
    expect(s).toMatch(/build-lane\.py finish TASKID/);
  });
  it('the build slot is its own routine (2 Dec 2026), daily-ops only reports it, and the fixer holds its rules', () => {
    // As daily-ops phase 6 the slot never started on 5 of 12 mornings: a build is never run twice.
    expect(skill('daily-ops')).not.toMatch(/## Phase 6/);
    expect(skill('daily-ops')).not.toMatch(/build-lane\.py next/);
    expect(skill('daily-ops')).toMatch(/python3 scripts\/build-lane\.py report/);
    const slot = skill('build-slot');
    // Two slots a day since 6 Dec 2026: every step names the running slot, <SLOT>, which is one of the two.
    expect(slot).toMatch(/job-queue\.py rantoday <SLOT>/);
    expect(slot).toMatch(/job-queue\.py mark <SLOT> --end/);
    expect(slot).toMatch(/`SLOT` below is `build-slot-afternoon` when this run was started by the scheduled task\n`build-slot-afternoon`, and `build-slot` otherwise/);
    expect(slot).toMatch(/BUILD SLOT\*\* section of `~\/\.claude\/scheduled-tasks\/queue-fixer\/SKILL\.md`/);
    const fixer = skill('queue-fixer');
    expect(fixer).toMatch(/## BUILD SLOT/);
    expect(fixer).toMatch(/build-lane\.py next --apply --slot <SLOT>/);
    expect(fixer).toMatch(/findings\.py claim <finding> --by <SLOT>/);
    expect(fixer).toMatch(/"three or more open, do not open a fourth" rule is daily-ops phase 4's and never\napplies here/);
    expect(fixer).toMatch(/A build PR is never closed on a send-back:\*\*/);
    // The attack on PR 1068: every line `next` can print has its step.
    for (const said of ['ALREADY BUILT TODAY:', 'GIVE UP: PR #n', 'PR CLOSED: PR #n', 'CHECK FIRST']) {
      expect(fixer).toContain(said);
    }
  });
  it('the lane script exists where the skills call it', () => {
    expect(existsSync(LANE)).toBe(true);
  });
});

describe('the independent review of 20 Nov 2026: each finding pinned', () => {
  it('two cards with the same name are two builds, each on its own finding', () => {
    const r = lane(`
task("recBuildAaaaaaaaa", name="BUILD: weekly report")
task("recBuildBaaaaaaaa", name="BUILD: weekly report")
a = run(bl.cmd_request, task="recBuildAaaaaaaaa", finding="")
b = run(bl.cmd_request, task="recBuildBaaaaaaaa", finding="")
print(json.dumps({"a": a, "b": b, "lane": lane_rows()}))`);
    expect(r.a.err).toBeNull();
    expect(r.b.err).toBeNull();
    expect(r.lane.map(x => x.task).sort()).toEqual(['recBuildAaaaaaaaa', 'recBuildBaaaaaaaa']);
    expect(new Set(r.lane.map(x => x.id)).size).toBe(2);
  });

  it('a Cancelled card is never built', () => {
    const r = lane(`
task("recBuildAaaaaaaaa", status="Cancelled")
print(json.dumps({"res": run(bl.cmd_request, task="recBuildAaaaaaaaa", finding=""), "lane": lane_rows()}))`);
    expect(r.res.err).toMatch(/it is Cancelled/);
    expect(r.lane).toEqual([]);
  });

  it('the workspace name is lowercase (worktree.sh refuses capitals) and the branch matches it', () => {
    const r = lane(`print(json.dumps({"ws": bl.workspace("recDPkv36UXe8QDD9")}))`);
    expect(r.ws).toEqual(['build-recdpkv36uxe8qdd9', 'feature/build-recdpkv36uxe8qdd9']);
    expect(r.ws[0]).toMatch(/^[a-z0-9][a-z0-9-]*$/);   // scripts/worktree.sh's own topic rule
  });

  const q = ['A', 'B'].map((x, n) => line({ op: 'add', id: `b-${x}`, ts: `2026-11-1${n}T00:00:00Z`, routine: 'build-lane',
    severity: 'high', title: `Approved build ${x}`, where: `task ${x}`, touches_code: true, build_task: `recBuild${x}aaaaaaaa` })).join('');

  it('a build stopped part way (its branch on origin) is resumed before anything new, deadline or not', () => {
    const r = lane(`
task("recBuildAaaaaaaaa", hard=True)
task("recBuildBaaaaaaaa", approved="2026-11-19T00:00:00.000Z")
out = bl.plan_next(state(), lambda i: bl.view(bl.read_task(i)), on_origin=lambda b: "recbuildbaaaaaaaa" in b)
print(json.dumps(out))`, q);
    expect(r.take.task).toBe('recBuildBaaaaaaaa');
    expect(r.take.resume).toBe(true);
    // the finding's own number is in the branch, so a re-approved build never resumes an old branch
    expect(r.take.branch).toBe('feature/build-recbuildbaaaaaaaa-b');
  });

  it('says NOT CHECKED, never "nothing to build", when no task could be read; a deleted task is dropped', () => {
    const r = lane(`
def bad(i):
    raise RuntimeError("Airtable GET -> HTTP 401: expired")
bl.read_task = bad
res = run(bl.cmd_next, json=False)
def gone(i):
    if i == "recBuildBaaaaaaaa": raise RuntimeError("Airtable GET /tbl/recX -> HTTP 404: NOT_FOUND")
    return bl.view(_read(i))
task("recBuildAaaaaaaaa")
one_gone = bl.plan_next(state(), gone, on_origin=lambda b: False)
def all_gone(i):
    raise RuntimeError("Airtable GET /tbl/recX -> HTTP 404: NOT_FOUND")
every_gone = bl.plan_next(state(), all_gone, on_origin=lambda b: False, table_ok=lambda: False)
alone_gone = bl.plan_next(state(), all_gone, on_origin=lambda b: False, table_ok=lambda: True)
print(json.dumps({"text": res["out"], "drop": one_gone["drop"], "everyDrop": every_gone["drop"],
                  "everyUnread": len(every_gone["unread"]), "aloneDrop": len(alone_gone["drop"])}))`, q);
    expect(r.text).toMatch(/^NOT CHECKED: 2 approved build\(s\) wait/);
    expect(r.text).not.toMatch(/NOTHING TO BUILD/);
    expect(r.drop.map(d => d.task)).toEqual(['recBuildBaaaaaaaa']);   // others read fine: it was deleted
    expect(r.everyDrop).toEqual([]);                                  // every one 404s: the table is wrong
    expect(r.everyUnread).toBe(2);
    expect(r.aloneDrop).toBe(2);                                      // the table answers: they were deleted
  });

  it('a built PR that has not merged is listed for the slot to check first', () => {
    const waiting = q + line({ op: 'close', id: 'b-A', ts: '2026-11-20T08:00:00Z', outcome: 'pending', pr: '1010' });
    const r = lane(`
task("recBuildBaaaaaaaa")
bl.branch_on_origin = lambda b: False
res = run(bl.cmd_next, json=False)
print(json.dumps({"text": res["out"]}))`, waiting);
    expect(r.text).toMatch(/PR WAITING: b-A \(task recBuildAaaaaaaaa\) is built; PR #1010 has not merged/);
    expect(r.text).toMatch(/^TAKE: b-B/);
  });

  it('"Approved with minor edits": his note is written into the plan before the closing line, so the build can close', () => {
    const r = lane(`
task("recBuildAaaaaaaaa", outcome="Approved with minor edits")
TASKS["recBuildAaaaaaaaa"]["fields"][AF["approvalFeedback"]] = "Use Friday, not Thursday"
TASKS["recBuildAaaaaaaaa"]["fields"][AF["agentOutput"]] = "Plan line\\n\\n**Carrying this out will involve:** building it."
seen = {}
def _d(args):
    CALLS.append(list(args))
    if args[0] == "revise": seen["text"] = open(args[3]).read()
    return 0, "{}", ""
bl.dispatch_cli = _d
res = run(bl.cmd_request, task="recBuildAaaaaaaaa", finding="")
print(json.dumps({"res": res, "text": seen.get("text"), "calls": [c[0] for c in CALLS]}))`);
    expect(r.res.err).toBeNull();
    expect(r.calls).toEqual(['revise', 'block']);
    expect(r.text).toMatch(/Plan line\n\nKEVIN'S EDIT \(the build slot builds it in\): Use Friday, not Thursday\n\n\*\*Carrying this out will involve:\*\* building it\.\n$/);
  });

  it('the finding names no protected file, so a waiting build never reads as "no fixer can reach it"', () => {
    const r = lane(`
task("recBuildAaaaaaaaa", name="BUILD: a weekly report")
run(bl.cmd_request, task="recBuildAaaaaaaaa", finding="")
f = [x for x in state().values() if x.get("build_task")][0]
text = " ".join(str(f.get(k) or "") for k in ("title", "where", "detail", "proposed_fix"))
print(json.dumps({"hit": m.merge_card.protected_named(text)}))`);
    expect(r.hit).toBeFalsy();
  });

  it('adopting a finding the fault fixer claimed reopens it; a second finding for a queued build is merged in', () => {
    const qq = line({ op: 'add', id: 'f-old', ts: '2026-11-16T00:00:00Z', routine: 'agent-dispatch', severity: 'high',
      title: 'Build approved: the thing (task recBuildAaaaaaaaa)', where: 'scripts/x.py', touches_code: true })
      + line({ op: 'claim', id: 'f-old', ts: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), by: 'queue-fixer' })
      + line({ op: 'add', id: 'f-dup', ts: '2026-11-17T00:00:00Z', routine: 'agent-dispatch', severity: 'medium',
        title: 'Approved build again: the thing (task recBuildAaaaaaaaa)', where: 'scripts/x.py', touches_code: true });
    const r = lane(`
task("recBuildAaaaaaaaa")
a = run(bl.cmd_request, task="recBuildAaaaaaaaa", finding="f-old")
b = run(bl.cmd_request, task="recBuildAaaaaaaaa", finding="f-dup")
s = state()
print(json.dumps({"a": a, "b": b, "old": s["f-old"].get("status"), "dup": s["f-dup"].get("duplicate_of")}))`, qq);
    expect(r.a.err).toBeNull();
    expect(r.b.err).toBeNull();
    expect(r.old).toBe('open');
    expect(r.dup).toBe('f-old');
  });

  it('a build is never merged into a fault', () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-lane-dupe-'));
    const qf = join(dir, 'q.jsonl');
    writeFileSync(qf, line({ op: 'add', id: 'b-1', ts: '2026-11-19T00:00:00Z', routine: 'build-lane', severity: 'high', title: 'Approved build', where: 'task', build_task: 'recBuildAaaaaaaaa' })
      + line({ op: 'add', id: 'f-1', ts: '2026-11-19T00:00:00Z', routine: 'agent-dispatch', severity: 'high', title: 'a fault', where: 'task' }));
    let status = 0;
    try { execFileSync('python3', [FINDINGS, 'dupe', 'b-1', '--of', 'f-1'], { encoding: 'utf8', env: { ...process.env, FINDINGS_FILE: qf }, stdio: 'pipe' }); } catch (e) { status = e.status; }
    expect(status).toBe(2);
  });

  it('a queued build is not a stuck robot: the status row stays green until it has waited 14 days', () => {
    const r = JSON.parse(execFileSync('python3', ['-c', `
import importlib.util, json
spec = importlib.util.spec_from_file_location('es', ${JSON.stringify(resolve(ROOT, 'scripts/estate-status.py'))})
es = importlib.util.module_from_spec(spec); spec.loader.exec_module(es)
w = lambda d: {"task": "recT%d" % d, "kind": "TOOL", "subject": "approved build", "days": d, "toolState": "unclaimed", "finding": "b"}
fresh = es.blockers_summary({"openTasksRead": True, "open": [w(5)], "stale": [w(5)]})
late = es.blockers_summary({"openTasksRead": True, "open": [w(15)], "stale": [w(15)]})
print(json.dumps({"fresh": [fresh[0], fresh[1], fresh[2]["buildsQueued"]], "late": [late[0], late[1]]}))`], { encoding: 'utf8' }));
    expect(r.fresh[0]).toBe('Worked');
    expect(r.fresh[1]).toMatch(/1 build you approved waits in the build lane/);
    expect(r.fresh[2]).toBe(1);
    expect(r.late[0]).toBe('Failed');
    expect(r.late[1]).toMatch(/waited 14 days or more in the build lane: the morning build slot is not keeping up/);
  });

  it('a build approved weeks before the lane is late only by its days IN the lane', () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-lane-late-'));
    const qf = join(dir, 'q.jsonl');
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    writeFileSync(qf, line({ op: 'add', id: 'f-970', ts: '2026-10-17T00:00:00Z', routine: 'agent-dispatch', severity: 'critical', title: 't', where: 'w' })
      + line({ op: 'build', id: 'f-970', ts: now, task: 'recMExrqAfKbwC1FJ', by: 'build-lane' }));
    const r = JSON.parse(execFileSync('python3', ['-c', `
import importlib.util, json
spec = importlib.util.spec_from_file_location('es', ${JSON.stringify(resolve(ROOT, 'scripts/estate-status.py'))})
es = importlib.util.module_from_spec(spec); spec.loader.exec_module(es)
w = {"task": "recMExrqAfKbwC1FJ", "kind": "TOOL", "subject": "approved build", "days": 34.2, "toolState": "no-fixer", "findingStatus": "open", "finding": "f-970"}
s = es.blockers_summary({"openTasksRead": True, "open": [w], "stale": [w]})
print(json.dumps([s[0], s[1]]))`], { encoding: 'utf8', env: { ...process.env, FINDINGS_FILE: qf } }));
    expect(r[0]).toBe('Worked');
    expect(r[1]).not.toMatch(/not keeping up/);
  });

  it('one unreadable task never stops the day: TAKE still shows, the other is UNREAD, no NOT CHECKED line', () => {
    const r = lane(`
task("recBuildAaaaaaaaa")
def rd(i):
    if i == "recBuildBaaaaaaaa": raise RuntimeError("Airtable GET -> HTTP 503")
    return _read(i)
bl.read_task = rd
bl.branch_on_origin = lambda b: False
print(json.dumps({"text": run(bl.cmd_next, json=False)["out"]}))`, q);
    expect(r.text).toMatch(/^TAKE: b-A/);
    expect(r.text).toMatch(/\nUNREAD b-B \(task recBuildBaaaaaaaa\)/);
    expect(r.text).not.toMatch(/NOT CHECKED/);
  });

  it('minor edits: a plain (not bold) closing line on a long plan still gets the note above it', () => {
    const r = lane(`
task("recBuildAaaaaaaaa", outcome="Approved with minor edits")
TASKS["recBuildAaaaaaaaa"]["fields"][AF["approvalFeedback"]] = "Run it at 17:00 on Thursdays " * 12
TASKS["recBuildAaaaaaaaa"]["fields"][AF["agentOutput"]] = ("A long plan line. " * 40) + "\\n\\nCarrying this out will involve: building it."
seen = {}
def _d(args):
    CALLS.append(list(args))
    if args[0] == "revise": seen["text"] = open(args[3]).read()
    return 0, "{}", ""
bl.dispatch_cli = _d
res = run(bl.cmd_request, task="recBuildAaaaaaaaa", finding="")
print(json.dumps({"res": res, "tail": seen.get("text", "").rstrip().split("\\n")[-1]}))`);
    expect(r.res.err).toBeNull();
    expect(r.tail).toBe('Carrying this out will involve: building it.');
  });

  it('the AI team health counts no waiting build as a code fault; a build on a MERGE card still shows', () => {
    const r = JSON.parse(execFileSync('python3', ['-c', `
import importlib.util, json
def load(n, f):
    spec = importlib.util.spec_from_file_location(n, f); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m
ah = load('ah', ${JSON.stringify(resolve(ROOT, 'scripts/ai_team_health.py'))})
es = load('es', ${JSON.stringify(resolve(ROOT, 'scripts/estate-status.py'))})
queued = {"task": "recQ", "kind": "TOOL", "subject": "approved build", "finding": "b-1", "toolState": "unclaimed", "findingStatus": "open", "days": 5}
merge = {"task": "recM", "kind": "TOOL", "subject": "approved build", "finding": "b-2", "toolState": "merge-card", "findingStatus": "pending", "days": 5, "mergeCard": {"pr": 77}}
fault = {"task": "recF", "kind": "TOOL", "subject": "uploader", "finding": "f-1", "toolState": "unclaimed", "days": 1}
groups = ah.fault_groups({"open": [queued, merge, fault]})
summ = es.blockers_summary({"openTasksRead": True, "open": [queued, merge], "stale": [queued, merge]})
print(json.dumps({"groups": sorted(groups), "detail": summ[1], "queued": summ[2]["buildsQueued"]}))`], { encoding: 'utf8' }));
    expect(r.groups).toEqual(['b-2', 'f-1']);
    expect(r.detail).toMatch(/waiting on a merge card in your approval queue \(PR #77\)/);
    expect(r.queued).toBe(1);
  });

  it('one wall name everywhere: build-lane, findings and the task clock agree', () => {
    const r = lane(`
import importlib.util as u
spec = u.spec_from_file_location("tm", ${JSON.stringify(resolve(ROOT, 'scripts/task-manager.py'))})
tm = u.module_from_spec(spec); spec.loader.exec_module(tm)
print(json.dumps({"names": [bl.WALL_SUBJECT, bl.findings.BUILD_WALL_SUBJECT, tm.BUILD_WALL_SUBJECT]}))`);
    expect(new Set(r.names).size).toBe(1);
  });

  it('request --finding refuses a finding that is not this task\'s, so a mistyped id never pulls a fault out', () => {
    const qq = line({ op: 'add', id: 'f-other', ts: '2026-11-16T00:00:00Z', routine: 'agent-dispatch', severity: 'high',
      title: 'Uploader times out', where: 'scripts/up.py', touches_code: true })
      + line({ op: 'add', id: 'f-named', ts: '2026-11-16T00:00:00Z', routine: 'agent-dispatch', severity: 'high',
        title: 'Agent blocked: a build', where: 'x', touches_code: true });
    const r = lane(`
task("recBuildAaaaaaaaa", notes="[16 Nov 2026] BLOCKER OPEN (TOOL a build): ... [finding f-named]")
bad = run(bl.cmd_request, task="recBuildAaaaaaaaa", finding="f-other")
good = run(bl.cmd_request, task="recBuildAaaaaaaaa", finding="f-named")
print(json.dumps({"bad": bad, "good": good, "lane": lane_rows()}))`, qq);
    expect(r.bad.err).toMatch(/finding f-other is not this task's build/);
    expect(r.good.err).toBeNull();
    expect(r.lane).toEqual([{ id: 'f-named', task: 'recBuildAaaaaaaaa', status: 'open' }]);
  });
});


// THE SLOT'S OWN OPEN PULL REQUESTS (2 Dec 2026, fix 4). On 30 Nov the build slot built nothing: it had
// no rule for its own open PRs, so it borrowed the fix queue's "three open, do not open a fourth".
// And a send-back on a build PR was never answered (PR 1017's round 2). The lane now says what it owes
// its own PRs, puts a sent-back build PR before any new build, and never counts the fix queue's PRs.
describe('next: the slot works its own open build PR first, and the fix queue\'s PR cap never stops it', () => {
  const two = ['A', 'B'].map((x, n) => line({ op: 'add', id: `b-${x}`, ts: `2026-11-1${n}T00:00:00Z`, routine: 'build-lane',
    severity: 'high', title: `Approved build ${x}`, where: `task ${x}`, touches_code: true, build_task: `recBuild${x}aaaaaaaa` })).join('');

  it('three open fix-queue PRs do not stop a build: TAKE, and the rule line counts only build PRs', () => {
    const faults = [1, 2, 3].map(n => line({ op: 'add', id: `f-${n}`, ts: '2026-11-20T00:00:00Z', routine: 'phase-4',
      severity: 'high', title: `Fault ${n}`, where: `scripts/x${n}.py`, touches_code: true })
      + line({ op: 'close', id: `f-${n}`, ts: '2026-11-21T00:00:00Z', outcome: 'pending', pr: String(900 + n) })).join('');
    const r = lane(`
task("recBuildAaaaaaaaa")
task("recBuildBaaaaaaaa")
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
print(json.dumps({"text": run(bl.cmd_next, json=False)["out"]}))`, two + faults);
    expect(r.text).toMatch(/^TAKE: b-A/);
    expect(r.text).toMatch(/OPEN PULL REQUESTS: the build slot counts only its own build PRs \(0 open\)\. The fix queue's "three open, do not open a fourth" rule is phase 4's and never stops a build\./);
    expect(r.text).not.toMatch(/PR WAITING: f-/);
  });

  it('a build PR the second reviewer sent back is the morning\'s work: ANSWER, no new build', () => {
    const waiting = two + line({ op: 'close', id: 'b-A', ts: '2026-11-20T08:00:00Z', outcome: 'pending', pr: '1017' });
    const r = lane(`
import os
json.dump({"records": [
  {"pr": 1017, "round": 1, "head": "a" * 40, "pass": True, "refusedBy": None, "counted": True},
  {"pr": 1017, "round": 2, "head": "b" * 40, "pass": False, "refusedBy": "reviewer", "counted": True,
   "at": "2026-11-30T07:47:11Z", "sendBack": [{"id": "b-A", "why": "it fixes the symptom, not the cause: the control is skipped"}]}]},
  open(os.path.join(os.environ["FIXER_REVIEW_DIR"], "reviews.json"), "w"))
task("recBuildBaaaaaaaa")
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
out = bl.plan_next(state(), lambda i: bl.view(bl.read_task(i)))
print(json.dumps({"text": run(bl.cmd_next, json=False)["out"], "take": out["take"], "answer": out["answer"]}))`, waiting);
    expect(r.take).toBeNull();
    expect(r.answer).toMatchObject({ finding: 'b-A', pr: '1017' });
    expect(r.text).toMatch(/^ANSWER: PR #1017 \(b-A, task recBuildAaaaaaaaa\) was sent back by the second reviewer in round 2/);
    expect(r.text).toMatch(/\n  SENT BACK b-A: it fixes the symptom, not the cause/);
    expect(r.text).not.toMatch(/^TAKE:/m);
    expect(r.text).toMatch(/PR WAITING: b-A .* the second reviewer sent it back in round 2\./);
    expect(r.text).toMatch(/counts only its own build PRs \(1 open\)/);
  });

  it('a build PR the reviewer passed (waiting on Kevin\'s MERGE card) does not hold the lane: TAKE goes on', () => {
    const waiting = two + line({ op: 'close', id: 'b-A', ts: '2026-11-20T08:00:00Z', outcome: 'pending', pr: '1037' });
    const r = lane(`
import os
json.dump({"records": [{"pr": 1037, "round": 1, "head": "c" * 40, "pass": True, "refusedBy": None}]},
  open(os.path.join(os.environ["FIXER_REVIEW_DIR"], "reviews.json"), "w"))
task("recBuildBaaaaaaaa")
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
print(json.dumps({"text": run(bl.cmd_next, json=False)["out"]}))`, waiting);
    expect(r.text).toMatch(/^TAKE: b-B/);
    expect(r.text).toMatch(/PR WAITING: b-A .* the second reviewer passed head cccccccccccc: only the gate or Kevin's MERGE card is left\./);
  });

  it('a review record that cannot be read is said on the line, never read as passed', () => {
    const waiting = two + line({ op: 'close', id: 'b-A', ts: '2026-11-20T08:00:00Z', outcome: 'pending', pr: '1017' });
    const r = lane(`
import os
open(os.path.join(os.environ["FIXER_REVIEW_DIR"], "reviews.json"), "w").write("{not json")
task("recBuildBaaaaaaaa")
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
print(json.dumps({"text": run(bl.cmd_next, json=False)["out"]}))`, waiting);
    expect(r.text).toMatch(/PR WAITING: b-A .* its review could not be read/);
  });
});

// THE SLOT IS NEVER HELD FOR EVER (2 Dec 2026, the attack on PR 1068). An ANSWER owed blocks every new
// build, so a build PR the reviewer refused three times, or one closed on GitHub without merging, must
// leave the slot: the first through the lane's own hand-back door, the second back into the queue. And
// the slot builds once a day, whichever text asked it to.
describe('next: a build PR that cannot pass or was closed frees the slot, and one build a day', () => {
  const pair = [['A', 'b-A'], ['B', 'b-B']].map(([x, id], n) => line({ op: 'add', id, ts: `2026-11-1${n}T00:00:00Z`,
    routine: 'build-lane', severity: 'high', title: `Approved build (recBuild${x}aaaaaaaa): ${x}`, where: `task ${x}`,
    touches_code: true, build_task: `recBuild${x}aaaaaaaa` })).join('');
  const waiting = pair + line({ op: 'close', id: 'b-A', ts: '2026-11-20T08:00:00Z', outcome: 'pending', pr: '1015' });

  it('refused for rounds: --apply closes it CANNOT BUILD AS APPROVED with what was sent back, and the next build is taken', () => {
    const r = lane(`
import os
json.dump({"records": [{"pr": 1015, "round": 4, "head": "a" * 40, "pass": False, "refusedBy": "rounds", "counted": False,
   "why": "three rounds used on an approved build", "sendBack": []},
  ]}, open(os.path.join(os.environ["FIXER_REVIEW_DIR"], "reviews.json"), "w"))
task("recBuildAaaaaaaaa")
task("recBuildBaaaaaaaa")
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
before = bl.plan_next(state(), lambda i: bl.view(bl.read_task(i)))
text = run(bl.cmd_next, json=False, apply=True)["out"]
a = state()["b-A"]
fin = run(bl.cmd_finish, task="recBuildAaaaaaaaa", changed="")
print(json.dumps({"answer": before["answer"], "take": before["take"]["finding"], "text": text, "a": a, "fin": fin}))`, waiting);
    expect(r.answer).toBeNull();
    expect(r.take).toBe('b-B');
    expect(r.text).toMatch(/^GIVE UP: PR #1015 \(b-A, task recBuildAaaaaaaaa\) was refused after three review rounds\. Closed rejected/m);
    expect(r.text).toMatch(/gh pr close 1015 --comment/);
    expect(r.a.status).toBe('rejected');
    expect(r.a.close_note).toMatch(/^CANNOT BUILD AS APPROVED: the second reviewer refused PR #1015 after three rounds/);
    // The existing door: finish now tells the agent to submit ONE revised plan card.
    expect(r.fin.err).toMatch(/could not build it as approved: CANNOT BUILD AS APPROVED.*Submit ONE revised plan card/);
  });

  it('a build PR closed on GitHub without merging goes back in the queue, never held as the ANSWER', () => {
    const r = lane(`
import os
json.dump({"records": [{"pr": 1015, "round": 1, "head": "a" * 40, "pass": False, "refusedBy": "reviewer", "counted": True,
   "sendBack": [{"id": "b-A", "why": "x"}]}]}, open(os.path.join(os.environ["FIXER_REVIEW_DIR"], "reviews.json"), "w"))
task("recBuildAaaaaaaaa")
task("recBuildBaaaaaaaa")
PRS[1015] = {"merged": False, "mergeCommit": "", "url": "", "state": "closed"}
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
before = bl.plan_next(state(), lambda i: bl.view(bl.read_task(i)))
text = run(bl.cmd_next, json=False, apply=True)["out"]
print(json.dumps({"answer": before["answer"], "closed": [w["finding"] for w in before["closedPr"]],
                  "text": text, "a": state()["b-A"]["status"]}))`, waiting);
    expect(r.answer).toBeNull();
    expect(r.closed).toEqual(['b-A']);
    expect(r.text).toMatch(/PR CLOSED: PR #1015 \(b-A, task recBuildAaaaaaaaa\) was closed on GitHub without merging\. Back in the queue/);
    expect(r.a).toBe('open');
  });

  it('control: an open build PR the reviewer sent back is still the ANSWER', () => {
    const r = lane(`
import os
json.dump({"records": [{"pr": 1015, "round": 1, "head": "a" * 40, "pass": False, "refusedBy": "reviewer", "counted": True,
   "sendBack": [{"id": "b-A", "why": "x"}]}]}, open(os.path.join(os.environ["FIXER_REVIEW_DIR"], "reviews.json"), "w"))
task("recBuildBaaaaaaaa")
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
out = bl.plan_next(state(), lambda i: bl.view(bl.read_task(i)))
print(json.dumps({"answer": out["answer"] and out["answer"]["finding"], "closed": out["closedPr"]}))`, waiting);
    expect(r.answer).toBe('b-A');
    expect(r.closed).toEqual([]);
  });

  it('once a day: a build already taken today, or the slot\'s end mark today, stops --apply before anything moves', () => {
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const r = lane(`
import os
task("recBuildAaaaaaaaa")
task("recBuildBaaaaaaaa")
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
open(os.environ["JOB_QUEUE_EVENTS"], "w").write(json.dumps({"job": "build-slot", "state": "mark", "ts": ${JSON.stringify(now)}, "note": ""}) + "\\n")
started_only = run(bl.cmd_next, json=False, apply=True)["out"]
with open(os.environ["JOB_QUEUE_EVENTS"], "a") as fh:
    fh.write(json.dumps({"job": "build-slot", "state": "mark", "ts": ${JSON.stringify(now)}, "note": "end: PR #1 merged"}) + "\\n")
ended = run(bl.cmd_next, json=False, apply=True)["out"]
os.remove(os.environ["JOB_QUEUE_EVENTS"])
bl.findings.append({"op": "claim", "id": "b-A", "ts": ${JSON.stringify(now)}, "by": "build-slot"})
claimed = run(bl.cmd_next, json=False, apply=True)["out"]
print(json.dumps({"started": started_only, "ended": ended, "claimed": claimed}))`, pair);
    // The slot's own start mark (step 0 leaves it before asking) is not a reason to stop.
    expect(r.started).toMatch(/^TAKE: b-A/);
    expect(r.ended).toMatch(/^ALREADY BUILT TODAY: the build-slot slot already left its end mark today\. Take nothing/);
    expect(r.claimed).toMatch(/^ALREADY BUILT TODAY: this slot already took a build today \(b-A, claimed by build-slot\)/);
  });

  // TWO SLOTS A DAY (Kevin, 4 Dec 2026, throughput fix 3; live 6 Dec once the merge gate re-ran failed
  // unit tests). 10:50 build-slot and 15:30 build-slot-afternoon: one build each, never two at once.
  it('two slots a day: the afternoon takes the next build after the morning\'s, one each, never two at once', () => {
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const r = lane(`
import os
task("recBuildAaaaaaaaa")
task("recBuildBaaaaaaaa")
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
bl.pr_state = lambda n: {"state": "OPEN"}
pm = "build-slot-afternoon"
# the morning claimed b-A and its build is still running: the afternoon must not start a second
bl.findings.append({"op": "claim", "id": "b-A", "ts": ${JSON.stringify(now)}, "by": "build-slot"})
busy = run(bl.cmd_next, json=False, apply=True, slot=pm)["out"]
# the morning's build is in a PR now, and the morning left its end mark
bl.findings.append({"op": "close", "id": "b-A", "ts": ${JSON.stringify(now)}, "outcome": "pending", "pr": "1015"})
open(os.environ["JOB_QUEUE_EVENTS"], "w").write(json.dumps({"job": "build-slot", "state": "mark", "ts": ${JSON.stringify(now)}, "note": "end: PR #1015 merged"}) + "\\n")
afternoon = run(bl.cmd_next, json=False, apply=True, slot=pm)["out"]
morning_again = run(bl.cmd_next, json=False, apply=True)["out"]
bl.findings.append({"op": "claim", "id": "b-B", "ts": ${JSON.stringify(now)}, "by": pm})
afternoon_again = run(bl.cmd_next, json=False, apply=True, slot=pm)["out"]
print(json.dumps({"busy": busy, "afternoon": afternoon, "morningAgain": morning_again, "afternoonAgain": afternoon_again}))`, pair);
    expect(r.busy).not.toMatch(/ALREADY BUILT TODAY/);
    expect(r.busy).toMatch(/IN PROGRESS: b-A/);
    expect(r.busy).not.toMatch(/^TAKE:/m);
    expect(r.afternoon).not.toMatch(/ALREADY BUILT TODAY/);
    expect(r.afternoon).toMatch(/^TAKE: b-B/m);
    expect(r.morningAgain).toMatch(/^ALREADY BUILT TODAY: this slot already took a build today \(b-A, claimed by build-slot\)/);
    expect(r.afternoonAgain).toMatch(/^ALREADY BUILT TODAY: this slot already took a build today \(b-B, claimed by build-slot-afternoon\)/);
  });

  it('two builds already taken today, whoever claimed them, stop both slots', () => {
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const r = lane(`
task("recBuildAaaaaaaaa")
task("recBuildBaaaaaaaa")
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
bl.findings.append({"op": "claim", "id": "b-A", "ts": ${JSON.stringify(now)}, "by": "queue-fixer"})
one = run(bl.cmd_next, json=False, apply=True, slot="build-slot-afternoon")["out"]
bl.findings.append({"op": "claim", "id": "b-B", "ts": ${JSON.stringify(now)}, "by": "a-session"})
two_m = run(bl.cmd_next, json=False, apply=True)["out"]
two_a = run(bl.cmd_next, json=False, apply=True, slot="build-slot-afternoon")["out"]
print(json.dumps({"one": one, "twoM": two_m, "twoA": two_a}))`, pair);
    expect(r.one).not.toMatch(/ALREADY BUILT TODAY/);        // one foreign claim: still in progress, not a stop
    for (const out of [r.twoM, r.twoA]) {
      expect(out).toMatch(/^ALREADY BUILT TODAY: 2 builds were already taken today \(b-A, claimed by queue-fixer, b-B, claimed by a-session\); 2 a day/);
    }
  });
});

// A BUILD THAT NO LONGER STANDS COSTS NO HOUR (2 Dec 2026, fix 4). On 1 Dec the slot spent its morning on
// a card whose change had shipped seven weeks earlier, and three waiting builds were copies of findings
// already inside a bundle build. Before the slot takes a build, cheap checks say whether it still stands.
describe('next: a build that may already be done is checked first, never taken blind', () => {
  const three = [['A', '20261110-lane-101'], ['B', '20261110-lane-102'], ['C', '20261110-lane-103']].map(([x, id], n) => line({ op: 'add', id, ts: `2026-11-1${n}T00:00:00Z`,
    routine: 'build-lane', severity: 'high', title: `Approved build ${x}`, where: `task ${x}`, touches_code: true,
    build_task: `recBuild${x}aaaaaaaa` })).join('');

  it('a build an OLDER waiting build\'s plan carries is skipped, and --apply defers it with the reason', () => {
    const r = lane(`
task("recBuildAaaaaaaaa", approved="2026-11-25T10:00:00.000Z")
task("recBuildBaaaaaaaa", approved="2026-11-23T10:00:00.000Z")
task("recBuildCaaaaaaaa", approved="2026-11-24T10:00:00.000Z")
TASKS["recBuildBaaaaaaaa"]["fields"][AF["agentOutput"]] = "A bundle: build 20261110-lane-101 and two more as six PRs."
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
before = run(bl.cmd_next, json=False)["out"]
after = run(bl.cmd_next, json=False, apply=True)["out"]
again = run(bl.cmd_next, json=False)["out"]
print(json.dumps({"before": before, "after": after, "again": again, "a": state()["20261110-lane-101"]}))`, three);
    expect(r.before).toMatch(/^TAKE: 20261110-lane-102/);
    expect(r.before).toMatch(/CHECK FIRST 20261110-lane-101 \(task recBuildAaaaaaaaa\): the approved plan of build 20261110-lane-102 \(task recBuildBaaaaaaaa, approved earlier\) carries this build, so it is built there\./);
    expect(r.after).toMatch(/SETTLED 20261110-lane-101/);
    expect(r.a.status).toBe('deferred');
    expect(r.a.close_note).toMatch(/^INSIDE ANOTHER BUILD: the approved plan of build 20261110-lane-102/);
    expect(r.a.deferred_until).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(r.again).not.toMatch(/20261110-lane-101/);
  });

  // 2 Dec 2026: a build Kevin approved on 30 Nov as its own pull request was flagged "inside" a bundle
  // approved a week earlier that only named its task. A reader recorded that it stands, the flag stayed,
  // and the first `next --apply` of the new 10:50 routine would have deferred it unread.
  it('a build a reader marked as standing is not deferred into the older build that names it', () => {
    const r = lane(`
task("recBuildAaaaaaaaa", approved="2026-11-25T10:00:00.000Z")
task("recBuildBaaaaaaaa", approved="2026-11-23T10:00:00.000Z")
task("recBuildCaaaaaaaa", approved="2026-11-24T10:00:00.000Z")
TASKS["recBuildBaaaaaaaa"]["fields"][AF["agentOutput"]] = "A bundle: also does part of task recBuildAaaaaaaaa."
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
before = run(bl.cmd_next, json=False)["out"]
st = run(bl.cmd_stands, finding="20261110-lane-101", note="approved later as its own pull request")
after = run(bl.cmd_next, json=False, apply=True)["out"]
print(json.dumps({"before": before, "after": after, "st": st, "a": state()["20261110-lane-101"]}))`, three);
    expect(r.before).toMatch(/CHECK FIRST 20261110-lane-101 .*carries this build/);
    expect(r.st.err).toBeNull();
    expect(r.after).not.toMatch(/SETTLED/);
    expect(r.after).not.toMatch(/CHECK FIRST 20261110-lane-101/);
    expect(r.a.status).toBe('open');
  });

  // The clock that matters is the OLDER build's approval, not this build's own: a mark between the two
  // still settles the pair (a check against this build's own approval time would wrongly defer here).
  it('a stands note after the older build\'s approval counts even when it is before this build\'s own', () => {
    const between = three + line({ op: 'recur', id: '20261110-lane-101', ts: '2026-11-24T09:00:00Z',
      note: 'STANDS CHECKED: built on its own, not in the bundle', fix: '' });
    const r = lane(`
task("recBuildAaaaaaaaa", approved="2026-11-25T10:00:00.000Z")
task("recBuildBaaaaaaaa", approved="2026-11-23T10:00:00.000Z")
task("recBuildCaaaaaaaa", approved="2026-11-24T10:00:00.000Z")
TASKS["recBuildBaaaaaaaa"]["fields"][AF["agentOutput"]] = "A bundle: build 20261110-lane-101 and two more as six PRs."
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
after = run(bl.cmd_next, json=False, apply=True)["out"]
print(json.dumps({"after": after, "a": state()["20261110-lane-101"]}))`, between);
    expect(r.after).not.toMatch(/SETTLED/);
    expect(r.a.status).toBe('open');
  });

  it('a stands note from BEFORE the older build was approved does not stop the deferral', () => {
    const old = three + line({ op: 'recur', id: '20261110-lane-101', ts: '2026-11-20T09:00:00Z',
      note: 'STANDS CHECKED: an earlier commit was a different box', fix: '' });
    const r = lane(`
task("recBuildAaaaaaaaa", approved="2026-11-25T10:00:00.000Z")
task("recBuildBaaaaaaaa", approved="2026-11-23T10:00:00.000Z")
task("recBuildCaaaaaaaa", approved="2026-11-24T10:00:00.000Z")
TASKS["recBuildBaaaaaaaa"]["fields"][AF["agentOutput"]] = "A bundle: build 20261110-lane-101 and two more as six PRs."
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
after = run(bl.cmd_next, json=False, apply=True)["out"]
print(json.dumps({"after": after, "a": state()["20261110-lane-101"]}))`, old);
    expect(r.after).toMatch(/SETTLED 20261110-lane-101/);
    expect(r.a.status).toBe('deferred');
  });

  it('a NEWER plan carrying an older build does not defer it, so a pair or a loop never defers each other', () => {
    const r = lane(`
task("recBuildAaaaaaaaa", approved="2026-11-01T10:00:00.000Z")
task("recBuildBaaaaaaaa", approved="2026-11-02T10:00:00.000Z")
task("recBuildCaaaaaaaa", approved="2026-11-03T10:00:00.000Z")
TASKS["recBuildAaaaaaaaa"]["fields"][AF["agentOutput"]] = "Also builds 20261110-lane-102."
TASKS["recBuildBaaaaaaaa"]["fields"][AF["agentOutput"]] = "Also builds 20261110-lane-103."
TASKS["recBuildCaaaaaaaa"]["fields"][AF["agentOutput"]] = "Also builds 20261110-lane-101."
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
out = bl.plan_next(state(), lambda i: bl.view(bl.read_task(i)))
same = dict(TASKS)
for t in ("recBuildAaaaaaaaa", "recBuildBaaaaaaaa", "recBuildCaaaaaaaa"):
    TASKS[t]["fields"][AF["approvedAt"]] = "2026-11-05T10:00:00.000Z"
tie = bl.plan_next(state(), lambda i: bl.view(bl.read_task(i)))
print(json.dumps({"take": out["take"]["finding"], "check": sorted(c["finding"] for c in out["check"]),
                  "tieTake": tie["take"]["finding"], "tieCheck": sorted(c["finding"] for c in tie["check"])}))`, three);
    // A carries B, B carries C, C carries A: the oldest (A) is free and taken; B and C wait inside older builds.
    expect(r.take).toBe('20261110-lane-101');
    expect(r.check).toEqual(['20261110-lane-102', '20261110-lane-103']);
    // The same approval time: the lower finding id is the older, so the loop still has one free build.
    expect(r.tieTake).toBe('20261110-lane-101');
    expect(r.tieCheck).toEqual(['20261110-lane-102', '20261110-lane-103']);
  });

  it('a plan that names a build only to leave it out does not carry it; one that names its TASK does', () => {
    const r = lane(`
task("recBuildAaaaaaaaa", approved="2026-11-20T10:00:00.000Z")
task("recBuildBaaaaaaaa", approved="2026-11-25T10:00:00.000Z")
task("recBuildCaaaaaaaa", approved="2026-11-26T10:00:00.000Z")
TASKS["recBuildAaaaaaaaa"]["fields"][AF["agentOutput"]] = ("Out of scope: 20261110-lane-102 is NOT part of this build; "
    "it stays its own card.\\nIt also does the work of task recBuildCaaaaaaaa.")
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
out = bl.plan_next(state(), lambda i: bl.view(bl.read_task(i)))
print(json.dumps({"check": {c["finding"]: c["check"]["kind"] for c in out["check"]},
                  "queue": [x["finding"] for x in out["queue"]]}))`, three);
    expect(r.check).toEqual({ '20261110-lane-103': 'inside' });
    expect(r.queue).toEqual(['20261110-lane-101', '20261110-lane-102']);
  });

  it('a build a landed build carried is a lead only: --apply never closes it; the printed close and finish then work', () => {
    const landed = three + line({ op: 'close', id: '20261110-lane-102', ts: '2026-11-25T08:00:00Z', outcome: 'pending', pr: '1048' })
      + line({ op: 'land', id: '20261110-lane-102', ts: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), pr: '1048' });
    const r = lane(`
task("recBuildAaaaaaaaa", approved="2026-10-14T10:00:00.000Z")
task("recBuildBaaaaaaaa", approved="2026-10-01T10:00:00.000Z", status="Completed")
task("recBuildCaaaaaaaa", approved="2026-11-24T10:00:00.000Z")
TASKS["recBuildBaaaaaaaa"]["fields"][AF["agentOutput"]] = "Also covers 20261110-lane-101."
bl.branch_on_origin = lambda b: False
bl.landed_commits = lambda f, t, since="": []
PRS[1048] = {"merged": True, "mergeCommit": "d" * 40, "url": "https://example.invalid/pr/1048", "state": "closed"}
nxt = run(bl.cmd_next, json=False, apply=True)["out"]
untouched = state()["20261110-lane-101"]["status"]
out = bl.plan_next(state(), lambda i: bl.view(bl.read_task(i)))
cmd, safe = bl.check_command(out["check"][0])
rc, o, e = bl.findings_cli(cmd)
fin = run(bl.cmd_finish, task="recBuildAaaaaaaaa", changed="")
print(json.dumps({"next": nxt, "untouched": untouched, "safe": safe, "rc": rc, "e": e,
                  "a": state()["20261110-lane-101"], "fin": fin, "calls": CALLS}))`, landed);
    expect(r.next).not.toMatch(/SETTLED/);
    expect(r.next).toMatch(/CHECK FIRST 20261110-lane-101 \(task recBuildAaaaaaaaa\): build 20261110-lane-102, whose approved plan names this build, landed in PR #1048: read that PR before closing this one\./);
    expect(r.next).toMatch(/^TAKE: 20261110-lane-103/);
    expect(r.untouched).toBe('open');
    expect(r.safe).toBe(false);
    expect(r.rc, r.e).toBe(0);
    expect(r.a.status).toBe('fixed');
    expect(r.a.close_note).toMatch(/^ALREADY BUILT: the build of task recBuildBaaaaaaaa, whose approved plan named this build, landed in PR #1048/);
    expect(r.fin.err).toBeNull();
    expect(r.calls.find(c => c[0] === 'annotate')[3]).toMatch(/^BUILT: PR #1048 merged/);
  });

  it('a commit on main naming the build is a lead, not proof: CHECK FIRST, never applied; stands clears it', () => {
    const r = lane(`
task("recBuildAaaaaaaaa", approved="2026-10-14T10:00:00.000Z")
task("recBuildBaaaaaaaa", approved="2026-11-23T10:00:00.000Z")
task("recBuildCaaaaaaaa", approved="2026-11-24T10:00:00.000Z")
bl.branch_on_origin = lambda b: False
def commits(f, t, since=""):
    if f != "20261110-lane-101": return []
    return [] if since and since > "2026-11-01" else [("e" * 40, "Fix: the same box (task recBuildAaaaaaaaa)")]
bl.landed_commits = commits
first = run(bl.cmd_next, json=False, apply=True)["out"]
st = run(bl.cmd_stands, finding="20261110-lane-101", note="the commit fixed a different box")
second = run(bl.cmd_next, json=False)["out"]
print(json.dumps({"first": first, "second": second, "a": state()["20261110-lane-101"], "st": st}))`, three);
    expect(r.first).toMatch(/CHECK FIRST 20261110-lane-101 \(task recBuildAaaaaaaaa\): commit eeeeeeeeeeee on main names it: Fix: the same box/);
    expect(r.first).toMatch(/If it is so: python3 scripts\/findings\.py close 20261110-lane-101 --outcome fixed --evidence e{40}/);
    expect(r.first).not.toMatch(/SETTLED/);
    expect(r.first).toMatch(/^TAKE: 20261110-lane-102/);
    expect(r.a.status).toBe('open');
    expect(r.st.err).toBeNull();
    expect(r.a.recurrences[0].note).toMatch(/^STANDS CHECKED: the commit fixed a different box/);
    expect(r.second).toMatch(/^TAKE: 20261110-lane-101/);
  });

  it('a resumed build (its branch on origin) is never skipped by a check: the work exists', () => {
    const r = lane(`
task("recBuildAaaaaaaaa", approved="2026-10-14T10:00:00.000Z")
task("recBuildBaaaaaaaa", approved="2026-11-23T10:00:00.000Z")
TASKS["recBuildBaaaaaaaa"]["fields"][AF["agentOutput"]] = "Also covers 20261110-lane-101."
bl.branch_on_origin = lambda b: "recbuildaaaaaaaaa" in b
bl.landed_commits = lambda f, t, since="": []
print(json.dumps({"text": run(bl.cmd_next, json=False)["out"]}))`, three);
    expect(r.text).toMatch(/^TAKE: 20261110-lane-101 .*RESUME/);
    expect(r.text).not.toMatch(/CHECK FIRST 20261110-lane-101/);
  });
});

// THE MORNING REPORT KEEPS ITS LINE (2 Dec 2026). The slot left daily-ops, so the report reads what it
// did from the lane and the slot's own marks, and says plainly when it did not run.
describe('report: what the build slot did, for the daily-ops report', () => {
  it('says the slot did not run when it left no mark, and lists the lane\'s moves', () => {
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const q = line({ op: 'add', id: 'f-A', ts: '2026-11-10T00:00:00Z', routine: 'build-lane', severity: 'high',
      title: 'Approved build A', where: 'task A', touches_code: true, build_task: 'recBuildAaaaaaaaa' })
      + line({ op: 'claim', id: 'f-A', ts: now, by: 'build-slot' })
      + line({ op: 'close', id: 'f-A', ts: now, outcome: 'pending', pr: '1100', note: 'built' });
    const r = lane(`
import os
open(os.environ["JOB_QUEUE_EVENTS"], "w").write(json.dumps({"job": "daily-ops", "state": "mark", "ts": ${JSON.stringify(now)}}) + "\\n")
none = run(bl.cmd_report, hours=26)["out"]
os.remove(os.environ["JOB_QUEUE_EVENTS"])
unread = run(bl.cmd_report, hours=26)["out"]
with open(os.environ["JOB_QUEUE_EVENTS"], "w") as fh:
    fh.write(json.dumps({"job": "build-slot", "state": "mark", "ts": ${JSON.stringify(now)}, "note": ""}) + "\\n")
half = run(bl.cmd_report, hours=26)["out"]
# two slots a day: the afternoon's marks count too, and one run without an end mark is still named
with open(os.environ["JOB_QUEUE_EVENTS"], "a") as fh:
    fh.write(json.dumps({"job": "build-slot", "state": "mark", "ts": ${JSON.stringify(now)}, "note": "end: PR #1 merged"}) + "\\n")
    fh.write(json.dumps({"job": "build-slot-afternoon", "state": "mark", "ts": ${JSON.stringify(now)}, "note": ""}) + "\\n")
two = run(bl.cmd_report, hours=26)["out"]
print(json.dumps({"none": none, "half": half, "unread": unread, "two": two}))`, q);
    expect(r.none).toMatch(/^BUILD SLOT: did not run in the last 26 hours\./);
    expect(r.none).toMatch(/took f-A \(task recBuildAaaaaaaaa\)/);
    expect(r.none).toMatch(/built f-A \(task recBuildAaaaaaaaa\): PR #1100, waiting to merge/);
    expect(r.unread).toMatch(/^BUILD SLOT: NOT CHECKED whether it ran/);
    expect(r.half).toMatch(/^BUILD SLOT: ran 1 time\(s\) in the last 26 hours, and 1 run\(s\) left no end mark \(stopped part way\)\./);
    expect(r.two).toMatch(/^BUILD SLOT: ran 2 time\(s\) in the last 26 hours, and 1 run\(s\) left no end mark \(stopped part way\)\./);
  });

  it('a run leaves a start and an end mark and counts once; an end note in any of job-queue\'s words is an end', () => {
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const r = lane(`
import os
with open(os.environ["JOB_QUEUE_EVENTS"], "w") as fh:
    for note in ("", "build-slot finished: PR #1100 merged", "", "end"):
        fh.write(json.dumps({"job": "build-slot", "state": "mark", "ts": ${JSON.stringify(now)}, "note": note}) + "\\n")
print(json.dumps({"text": run(bl.cmd_report, hours=26)["out"], "marks": bl.slot_marks("2000-01-01T00:00:00Z")}))`);
    expect(r.marks).toEqual([2, 2]);
    expect(r.text).toMatch(/^BUILD SLOT: ran 2 time\(s\) in the last 26 hours\./);
  });
});
