import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { readFileSync, existsSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GATE = resolve(ROOT, 'scripts/fixer-merge.py');
const SRC = readFileSync(GATE, 'utf8');
const FIXER_SKILL = join(process.env.HOME, '.claude/scheduled-tasks/queue-fixer/SKILL.md');
const OPS_SKILL = join(process.env.HOME, '.claude/scheduled-tasks/daily-ops/SKILL.md');

// ── THE FIXER MERGES ITS OWN WORK (Kevin, 29 Aug 2026) ─────────────────────
//
// "the fixer needs to merge them all so that there's nothing left hanging
// that's not finished."
//
// He was the drain on the entire fix queue and he is not a code reviewer. On
// the day he said it: 213 open findings, 4 critical, 59 high, 8 more in
// overflow, two fixer PRs unmerged — against a cap of ten a day. The routine's
// own skill already said that until he merged them, "everything you write
// today is theatre."
//
// What replaces his review is this gate, and it has to be STRICTER than the
// glance it replaces, or this is just removing a safeguard.

const py = (args) => {
  try {
    return { ok: true, out: execFileSync('python3', [GATE, ...args], { encoding: 'utf8' }) };
  } catch (e) { return { ok: false, out: `${e.stdout || ''}${e.stderr || ''}` }; }
};

describe('the gate runs the WHOLE suite, not a subset', () => {
  it('runs vitest AND the browser suite', () => {
    // `npm test` is vitest only. Both of this platform's worst incidents — the
    // 8,667-transaction Report Amount blanking and the split sign-flip — would
    // have walked through a vitest-only check.
    expect(SRC).toMatch(/npx", "vitest", "run/);
    expect(SRC).toMatch(/playwright", "test", "tests\/sync-invariants\//);
  });

  it('a green vitest with a red browser suite is NOT green', () => {
    expect(SRC).toMatch(/out\["vitest"\]\["ok"\] and out\["browser"\]\["ok"\]/);
  });

  it('a red gate merges nothing and leaves the PR open', () => {
    expect(SRC).toMatch(/the gate is RED — left open, nothing merged/);
    const fn = SRC.slice(SRC.indexOf('def cmd_merge'));
    // The merge call must sit AFTER the gate check, not beside it.
    const redAt = fn.indexOf('if not ok:');
    const mergeAt = fn.indexOf('gh", "pr", "merge');
    expect(redAt, 'the red-gate guard is gone').toBeGreaterThan(-1);
    expect(mergeAt).toBeGreaterThan(-1);
    expect(redAt).toBeLessThan(mergeAt);
  });
});

describe('what the fixer may never merge on its own', () => {
  const protectedBlock = SRC.match(/PROTECTED = \(([\s\S]*?)\)/)[1];

  it('money, the approval loop, the send path and the shared files', () => {
    // Chosen by what has actually caused incidents here, not by feel.
    for (const p of ['js/money.js', 'js/reconciliation.js', 'js/cashflow.js',
                     'js/config.js', 'js/shared.js',
                     'scripts/agent-dispatch.py', 'scripts/send-email.py',
                     'scripts/slack-automation/', 'os/agents/index.html']) {
      expect(protectedBlock, `not protected: ${p}`).toContain(p);
    }
  });

  it("the robots' permissions cannot be loosened by a robot", () => {
    // 21 Sep 2026, after PR #495: the deny list and the runners that pass it
    // are what stop a headless agent editing code or pushing. Driven through
    // the real protected_hits(), with a control that an ordinary script clears.
    const robot = ['scripts/agent-settings.json', 'scripts/agent-tools.sh',
      'scripts/agent-slot-run.sh', 'scripts/task-manager-run.sh',
      'scripts/inbound-triage-run.sh', 'scripts/handback-poll-run.sh',
      'scripts/signin-pickup-run.sh', 'scripts/roy-assistant-run.sh'];
    for (const f of robot) expect(existsSync(resolve(ROOT, f)), `missing: ${f}`).toBe(true);
    const code = [
      'import importlib.util, json, sys',
      `spec = importlib.util.spec_from_file_location("fm", ${JSON.stringify(GATE)})`,
      'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
      'print(json.dumps([h["file"] for h in m.protected_hits(json.loads(sys.argv[1]))]))',
    ].join('\n');
    const files = [...robot, 'scripts/mac-status.sh'];
    const out = execFileSync('python3', ['-c', code, JSON.stringify(files)], { encoding: 'utf8' });
    expect(JSON.parse(out)).toEqual(robot);
  });

  it('the approval loop cannot fix itself', () => {
    // A wrong fix here breaks the mechanism that stops agents acting without
    // Kevin. It must not be able to merge a change to that mechanism.
    expect(protectedBlock).toContain('scripts/agent-dispatch.py');
    expect(protectedBlock).toContain('scripts/slack-automation/');
  });

  it('a protected hit is a REFUSAL, not a warning it proceeds past', () => {
    const fn = SRC.slice(SRC.indexOf('def cmd_merge'), SRC.indexOf('def main'));
    // Since 7 Oct 2026 a protected PR's gate runs (Kevin's MERGE card carries the
    // result, and a red one never reaches his queue), so the refusal sits AFTER the
    // gate and BEFORE the merge call: a lucky green run can still never merge it.
    // The behaviour is driven for real in tests/merge-card.test.js.
    expect(fn).toMatch(/if not d\["mayAutoMerge"\]:[\s\S]{0,1400}return 0 if not card/);
    const refuseAt = fn.indexOf('if not d["mayAutoMerge"]:');
    const mergeAt = fn.indexOf('"gh", "pr", "merge"');
    expect(refuseAt, 'the protected-path refusal is gone').toBeGreaterThan(-1);
    expect(mergeAt).toBeGreaterThan(-1);
    expect(refuseAt).toBeLessThan(mergeAt);
  });

  it('matches a directory prefix, not just exact paths', () => {
    // scripts/slack-automation/ has several files; protecting only the folder
    // name would protect none of them.
    expect(SRC).toMatch(/p\.endswith\("\/"\) and f\.startswith\(p\)/);
  });
});

describe('a merge is only real when it landed', () => {
  it('confirms against the API, not gh’s exit code', () => {
    // `gh pr merge` exits non-zero when it cannot check out main locally — a
    // worktree holds it — even though the merge succeeded. Trusting the exit
    // code would report a successful merge as a failure every single time.
    expect(SRC).toMatch(/gh", "pr", "view"[\s\S]{0,120}state,mergedAt/);
    expect(SRC).toMatch(/state\.get\("state"\) == "MERGED"/);
  });

  it('lands the findings ONLY after the merge is confirmed', () => {
    // Closing them earlier is what put forty findings on record as "fixed"
    // against four PRs that never landed (26 Aug 2026).
    const fn = SRC.slice(SRC.indexOf('def cmd_merge'));
    // Assert the guard EXISTS before comparing positions. indexOf returns -1
    // when it is gone, and -1 is less than everything, so an ordering test
    // alone passes vacuously against a deleted guard — which is exactly what
    // it did on the first attempt.
    const guardAt = fn.indexOf('if merged:');
    const landAt = fn.indexOf('findings.py');
    expect(guardAt, 'the `if merged:` guard is gone').toBeGreaterThan(-1);
    expect(landAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(landAt);
  });
});

describe('a merged workspace is torn down by the merge itself (finding 20261102-queue-fixer-1170)', () => {
  // STEP 5b of the fixer skill said to run `worktree.sh done` after a successful merge, and
  // nothing enforced it: on 2 Nov 2026 five merged fixer workspaces were still on disk, two of
  // them three and four weeks old. A run that hits its time ceiling never reaches its own step 5b.
  const drive = (snippet) => JSON.parse(execFileSync('python3', ['-c', `
import importlib.util, json, os, shutil, stat, subprocess, sys, tempfile
spec = importlib.util.spec_from_file_location('fm', ${JSON.stringify(GATE)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
repo = os.path.realpath(tempfile.mkdtemp())
os.makedirs(os.path.join(repo, 'scripts'))
sweeper = os.path.join(os.path.dirname(${JSON.stringify(GATE)}), 'worktree-sweep.py')
if os.path.exists(sweeper): shutil.copy(sweeper, os.path.join(repo, 'scripts'))
def git(*a): subprocess.run(['git', '-c', 'user.email=t@example.com', '-c', 'user.name=T', *a], cwd=repo, check=True, capture_output=True)
git('init', '-q', '-b', 'trunk'); git('commit', '-q', '--allow-empty', '-m', 'base')
log = os.path.join(repo, 'called.txt')
sh = os.path.join(repo, 'scripts', 'worktree.sh')
open(sh, 'w').write(chr(35) + '!/bin/bash' + chr(10) + 'echo "$@" >> ' + log + chr(10) + 'echo "removed the workspace"' + chr(10))
os.chmod(sh, 0o755)
m.REPO = repo
def ws(topic, branch):
    git('worktree', 'add', '-q', os.path.join(repo, '.claude', 'worktrees', topic), '-b', branch)
def called():
    return open(log).read().split() if os.path.exists(log) else []
${snippet}
`], { encoding: 'utf8' }).trim().split('\n').pop());

  it('runs worktree.sh done for the branch it just merged, and reports a refusal', () => {
    const r = drive(`
ws('queue-fixes-2026-11-03', 'fix/queue-fixes-2026-11-03')
out = m.teardown_workspace('fix/queue-fixes-2026-11-03', '')
print(json.dumps({'out': out, 'called': called()}))`);
    expect(r.out.topic).toBe('queue-fixes-2026-11-03');
    expect(r.out.removed).toBe(true);
    expect(r.out.say).toContain('removed the workspace');
    expect(r.called).toEqual(['done', 'queue-fixes-2026-11-03']);
  });

  it('finds the folder by the branch it holds when the two names differ (rec59mnNSwe91VJtE)', () => {
    const r = drive(`
ws('queue-fixes-2026-11-10', 'fix/queue-fixes-2026-11-10-protected')
out = m.teardown_workspace('fix/queue-fixes-2026-11-10-protected', '')
print(json.dumps({'out': out, 'called': called()}))`);
    expect(r.out.topic).toBe('queue-fixes-2026-11-10');
    expect(r.out.removed).toBe(true);
    expect(r.called).toEqual(['done', 'queue-fixes-2026-11-10']);
  });

  it('a sweep that gives no answer is reported as not removed, never raised', () => {
    const r = drive(`
if os.path.exists(os.path.join(repo, 'scripts', 'worktree-sweep.py')): os.remove(os.path.join(repo, 'scripts', 'worktree-sweep.py'))
out = m.teardown_workspace('fix/anything', '')
print(json.dumps({'out': out}))`);
    expect(r.out.removed).toBe(false);
    expect(r.out.say).toMatch(/gave no answer/);
  });

  it('never touches content-engine-runtime or main, whatever the branch says', () => {
    const r = drive(`
ws('content-engine-runtime', 'content-engine-runtime')
ws('main', 'main')
a = m.teardown_workspace('content-engine-runtime', '')
b = m.teardown_workspace('main', '')
print(json.dumps({'a': a, 'b': b, 'called': called()}))`);
    // Those two worktrees run the nightly and daytime content-engine jobs and removing them
    // breaks both with no error raised.
    expect(r.a.skipped).toMatch(/never torn down/);
    expect(r.b.skipped).toMatch(/never torn down/);
    expect(r.called).toEqual([]);
  });

  it('says plainly when the branch could not be deleted because a worktree held it', () => {
    const r = drive(`
out = m.teardown_workspace('fix/gone-already', "failed to run git: error: cannot lock ref 'refs/heads/x'")
print(json.dumps({'out': out, 'called': called()}))`);
    expect(r.out.skipped).toBe('no workspace on disk');
    expect(r.out.note).toMatch(/could not delete the branch because a worktree still held it/);
    expect(r.called).toEqual([]);
  });

  it('the teardown runs only after the merge is confirmed, beside the findings landing', () => {
    const fn = SRC.slice(SRC.indexOf('def cmd_merge'));
    const guardAt = fn.indexOf('if merged:');
    const tearAt = fn.indexOf('teardown_workspace(branch');
    expect(guardAt, 'the `if merged:` guard is gone').toBeGreaterThan(-1);
    expect(tearAt, 'the teardown call is gone').toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(tearAt);
  });
});

describe('the routines actually use it', () => {
  it('the fixer skill calls the gate, not a bare gh merge', () => {
    const s = readFileSync(FIXER_SKILL, 'utf8');
    expect(s).toMatch(/fixer-merge\.py merge --pr/);
    expect(s).toMatch(/Do not merge with a bare `gh pr merge`/);
  });

  it('daily-ops phase 4 does too', () => {
    expect(readFileSync(OPS_SKILL, 'utf8')).toMatch(/fixer-merge\.py merge --pr/);
  });

  it('the cap was raised, because ten a day could never drain 213', () => {
    const s = readFileSync(FIXER_SKILL, 'utf8');
    expect(s).toMatch(/Cap of 25 per run/);
    // And the report must show whether the queue is actually clearing.
    expect(s).toMatch(/Report the arithmetic, not just the count/);
  });

  it('an open fixer PR now MEANS something specific', () => {
    // Before, it meant "waiting for Kevin". Now it means the gate went red or
    // it touched a protected path — and the report has to say which.
    expect(readFileSync(OPS_SKILL, 'utf8')).toMatch(/gate went RED, or it touched a protected path/);
  });
});

describe('it decides correctly on real pull requests', () => {
  it('flags a PR that touched the approval loop', () => {
    // PR #187 changed scripts/agent-dispatch.py and scripts/send-email.py.
    const r = py(['check', '--pr', '187']);
    if (!r.ok) return;  // offline or gh unavailable — not this test's business
    const d = JSON.parse(r.out);
    expect(d.mayAutoMerge).toBe(false);
    expect(d.protected.map((h) => h.file)).toContain('scripts/agent-dispatch.py');
  });

  it('clears a PR that touched neither', () => {
    // PR #189 added the Loom search and its test only.
    const r = py(['check', '--pr', '189']);
    if (!r.ok) return;
    expect(JSON.parse(r.out).mayAutoMerge).toBe(true);
  });
});
