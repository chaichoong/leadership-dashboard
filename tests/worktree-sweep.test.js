// scripts/worktree-sweep.py: approved build rec59mnNSwe91VJtE (finding 20261128-build-lane-1484).
//
// ORIGIN: both merge paths tore a workspace down by GUESSING its folder from the branch name, so
// a folder named differently from its branch was missed every time and merged workspaces piled up.
// The sweep's own trap is worse than debris: worktree.sh reads a workspace with no commits yet as
// landed, so a sweep that trusted it alone would delete a colleague's fresh session.
//
// Everything here drives the real scripts in a throwaway repo, never the real one.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, copyFileSync, chmodSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';

const REAL = (f) => resolve(__dirname, '..', 'scripts', f);
let base, origin, repo, gh, land;

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
const who = (d) => { git(d, 'config', 'user.email', 'test@example.com'); git(d, 'config', 'user.name', 'Test'); };

function sweep(args, env = {}) {
  const r = spawnSync('python3', [join(repo, 'scripts/worktree-sweep.py'), ...args], {
    cwd: repo, encoding: 'utf8',
    env: { ...process.env, PATH: `${join(base, 'bin')}:${process.env.PATH}`, GH_DB: gh, ...env },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}
const line = (r, folder) => r.out.split('\n').find((l) => l.includes(` ${folder} [`)) || '';

function workspace(folder, branch) {
  const wt = join(repo, '.claude/worktrees', folder);
  git(repo, 'worktree', 'add', '-q', '--no-track', wt, '-b', branch, 'origin/main');
  return wt;
}
function work(wt, branch, { push = true } = {}) {
  writeFileSync(join(wt, `${branch.replace(/\W/g, '-')}.txt`), `${branch}\n`);
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', branch);
  if (push) git(wt, 'push', '-q', '-u', 'origin', branch);
  return git(wt, 'rev-parse', 'HEAD');
}
// What merge-pr.py does: ONE new commit on main, so the branch is never an ancestor of it.
function squash(branch) {
  git(land, 'fetch', '-q', 'origin');
  git(land, 'merge', '--squash', `origin/${branch}`);
  git(land, 'commit', '-qm', `${branch} (squashed)`);
  git(land, 'push', '-q', 'origin', 'main');
}
let n = 0;
const byHead = (branch, state, sha) =>
  writeFileSync(join(gh, `head-${branch.replace(/\W/g, '-')}`), JSON.stringify([{ number: ++n, state, headRefOid: sha }]));
const byCommit = (sha, over = {}) =>
  writeFileSync(join(gh, `commit-${sha}`), JSON.stringify([{ number: ++n, state: 'closed', merged_at: '2026-12-01T00:00:00Z', head: { sha }, ...over }]));

beforeEach(() => {
  n = 0;
  base = mkdtempSync(join(tmpdir(), 'wt-sweep-'));
  origin = join(base, 'origin.git'); repo = join(base, 'clone'); land = join(base, 'land'); gh = join(base, 'gh');
  mkdirSync(gh); mkdirSync(join(base, 'bin'));
  writeFileSync(join(base, 'bin/gh'), `#!/bin/bash
[ -n "$GH_FAIL" ] && { echo "HTTP 502" >&2; exit 1; }
if [ "$1 $2" = "pr list" ]; then f="head-$(printf '%s' "$6" | tr -c 'A-Za-z0-9_' '-')"
else f="commit-$(printf '%s' "$2" | cut -d/ -f5)"; fi
if [ -f "$GH_DB/$f" ]; then cat "$GH_DB/$f"; else echo '[]'; fi
`);
  chmodSync(join(base, 'bin/gh'), 0o755);
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git(base, 'clone', '-q', origin, land); who(land);
  mkdirSync(join(land, 'scripts'));
  for (const f of ['worktree.sh', 'worktree-sweep.py']) copyFileSync(REAL(f), join(land, 'scripts', f));
  writeFileSync(join(land, '.gitignore'), 'node_modules\n*.local.md\n');
  git(land, 'add', '-A'); git(land, 'commit', '-qm', 'base'); git(land, 'push', '-q', 'origin', 'HEAD:main');
  git(base, 'clone', '-q', origin, repo); who(repo);
  expect(repo.startsWith(tmpdir())).toBe(true);
});
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

describe('a merged workspace goes, whatever its folder is called', () => {
  it('sweep removes a squash-merged clean workspace, and a dry run only names it', () => {
    const wt = workspace('done-one', 'fix/done-one');
    byHead('fix/done-one', 'MERGED', work(wt, 'fix/done-one'));
    squash('fix/done-one');
    expect(line(sweep(['sweep', '--dry-run']), 'done-one')).toMatch(/^WOULD REMOVE/);
    expect(existsSync(wt)).toBe(true);
    const r = sweep(['sweep']);
    expect(r.status).toBe(0);
    expect(line(r, 'done-one')).toMatch(/^removed/);
    expect(existsSync(wt)).toBe(false);
  });

  it('branch finds the folder by the branch it holds, not by its name', () => {
    const a = workspace('queue-fixes-x', 'fix/queue-fixes-x-protected');
    work(a, 'fix/queue-fixes-x-protected'); squash('fix/queue-fixes-x-protected');
    const r = sweep(['branch', 'fix/queue-fixes-x-protected']);
    expect(JSON.parse(r.out)).toMatchObject({ folder: 'queue-fixes-x', removed: true });
    expect(existsSync(a)).toBe(false);
  });

  it('a branch with no slash goes, by branch and by sweep (found by its commit)', () => {
    const a = workspace('queue-fixes-y', 'pr763-fix');
    work(a, 'pr763-fix'); squash('pr763-fix');
    expect(JSON.parse(sweep(['branch', 'pr763-fix']).out).removed).toBe(true);
    const b = workspace('queue-fixes-z', 'pr987');
    byCommit(work(b, 'pr987')); squash('pr987');
    expect(line(sweep(['sweep']), 'queue-fixes-z')).toMatch(/^removed/);
    expect(existsSync(b)).toBe(false);
  });

  it('a detached HEAD whose commit merged is removed', () => {
    const wt = workspace('loose', 'fix/loose');
    byCommit(work(wt, 'fix/loose')); squash('fix/loose');
    git(wt, 'checkout', '-q', '--detach');
    expect(line(sweep(['sweep']), 'loose')).toMatch(/^removed .*\[detached\]/);
    expect(existsSync(wt)).toBe(false);
  });

  it('a commit that came into main through a real merge is proof on its own', () => {
    const wt = workspace('merged', 'fix/merged');
    work(wt, 'fix/merged');
    git(land, 'fetch', '-q', 'origin');
    git(land, 'merge', '-q', '--no-ff', '-m', 'merge', 'origin/fix/merged');
    git(land, 'push', '-q', 'origin', 'main');
    expect(line(sweep(['sweep']), 'merged')).toMatch(/^removed/);
  });
});

describe('nothing that could be lost is removed', () => {
  it('keeps uncommitted files, an extra unpushed commit and an unmerged PR, each with its reason', () => {
    const dirty = workspace('dirty', 'fix/dirty');
    byHead('fix/dirty', 'MERGED', work(dirty, 'fix/dirty')); squash('fix/dirty');
    writeFileSync(join(dirty, 'unsaved.txt'), 'x');
    const extra = workspace('extra', 'fix/extra');
    byHead('fix/extra', 'MERGED', work(extra, 'fix/extra')); squash('fix/extra');
    writeFileSync(join(extra, 'later.txt'), 'later'); git(extra, 'add', '-A'); git(extra, 'commit', '-qm', 'later');
    const live = workspace('live', 'feature/build-recabc-1');
    byHead('feature/build-recabc-1', 'OPEN', work(live, 'feature/build-recabc-1'));
    const shut = workspace('shut', 'fix/shut');
    byHead('fix/shut', 'CLOSED', work(shut, 'fix/shut'));
    const r = sweep(['sweep']);
    expect(line(r, 'dirty')).toMatch(/^kept .*\]: 1 uncommitted file/); // judged here, before worktree.sh is asked
    expect(line(r, 'extra')).toMatch(/^kept .*merged on a different commit/);
    expect(line(r, 'live')).toMatch(/^kept .*still open/);
    expect(line(r, 'shut')).toMatch(/^kept .*closed without merging/);
    for (const wt of [dirty, extra, live, shut]) expect(existsSync(wt)).toBe(true);
  });

  it('reports a refusal by worktree.sh and leaves the folder, on both commands', () => {
    // GitHub says merged, but main does not hold the work: worktree.sh has the last word.
    const wt = workspace('claimed', 'fix/claimed');
    byHead('fix/claimed', 'MERGED', work(wt, 'fix/claimed'));
    expect(line(sweep(['sweep']), 'claimed')).toMatch(/^kept .*worktree\.sh refused: .*not merged/);
    const b = sweep(['branch', 'fix/claimed']);
    expect(b.status).toBe(0);
    expect(JSON.parse(b.out)).toMatchObject({ removed: false });
    expect(existsSync(wt)).toBe(true);
  });

  it('THE TRAP: a fresh workspace with no commits is kept, even after main moves on', () => {
    const wt = workspace('fresh', 'claude/fresh');
    const other = workspace('other', 'fix/other');
    work(other, 'fix/other'); squash('fix/other');
    expect(line(sweep(['sweep']), 'fresh')).toMatch(/^kept .*new session/);
    expect(existsSync(wt)).toBe(true);
  });

  it('keeps a merged folder holding a git-ignored file nothing remakes, but not for node_modules', () => {
    const a = workspace('notes', 'fix/notes');
    byHead('fix/notes', 'MERGED', work(a, 'fix/notes')); squash('fix/notes');
    writeFileSync(join(a, 'playbook.local.md'), 'only copy');
    const b = workspace('modules', 'fix/modules');
    byHead('fix/modules', 'MERGED', work(b, 'fix/modules')); squash('fix/modules');
    mkdirSync(join(b, 'node_modules')); writeFileSync(join(b, 'node_modules/x.js'), '');
    const r = sweep(['sweep']);
    expect(line(r, 'notes')).toMatch(/^kept .*playbook\.local\.md/);
    expect(line(r, 'modules')).toMatch(/^removed/);
    expect(existsSync(a)).toBe(true);
  });

  it('a GitHub that cannot be read leaves every folder and says NOT CHECKED', () => {
    const wt = workspace('unread', 'fix/unread');
    byHead('fix/unread', 'MERGED', work(wt, 'fix/unread')); squash('fix/unread');
    const loose = workspace('unread-loose', 'fix/unread-loose');       // looked up by its commit
    byCommit(work(loose, 'fix/unread-loose')); squash('fix/unread-loose');
    git(loose, 'checkout', '-q', '--detach');
    const r = sweep(['sweep'], { GH_FAIL: '1' });
    expect(r.status).toBe(0);
    expect(line(r, 'unread-loose')).toMatch(/^NOT CHECKED .*HTTP 502/);
    expect(existsSync(loose)).toBe(true);
    expect(line(r, 'unread')).toMatch(/^NOT CHECKED .*HTTP 502/);
    expect(existsSync(wt)).toBe(true);
  });
});

describe('the pinned workspaces survive', () => {
  // Each one here is proven merged, so only the pin saves it.
  it.each([
    ['content-engine-runtime', 'fix/a'], ['away-1', 'fix/b'], ['away-2', 'fix/c'], ['main-checkout', 'fix/d'],
    ['by-branch-1', 'chore/away-1'], ['by-branch-2', 'chore/away-2'], ['by-branch-3', 'chore/main-checkout'],
  ])('folder %s on %s', (folder, branch) => {
    const wt = workspace(folder, branch);
    byHead(branch, 'MERGED', work(wt, branch)); squash(branch);
    expect(line(sweep(['sweep']), folder)).toMatch(/^kept .*pinned/);
    expect(JSON.parse(sweep(['branch', branch]).out).skipped).toMatch(/never torn down/);
    expect(existsSync(wt)).toBe(true);
  });

  it('a workspace on main survives both commands', () => {
    git(repo, 'checkout', '-q', '-b', 'chore/main-checkout');
    const wt = join(repo, '.claude/worktrees/runtime');
    git(repo, 'worktree', 'add', '-q', wt, 'main');
    byHead('main', 'MERGED', git(wt, 'rev-parse', 'HEAD'));
    expect(line(sweep(['sweep']), 'runtime')).toMatch(/^kept .*pinned/);
    expect(JSON.parse(sweep(['branch', 'main']).out).skipped).toMatch(/never torn down/);
    expect(existsSync(wt)).toBe(true);
  });
});

it('a branch with no workspace is an answer, not an error', () => {
  const r = sweep(['branch', 'fix/nowhere']);
  expect(r.status).toBe(0);
  expect(JSON.parse(r.out)).toEqual({ branch: 'fix/nowhere', skipped: 'no workspace' });
});

it('the override flag appears nowhere in the script', () => {
  expect(readFileSync(REAL('worktree-sweep.py'), 'utf8')).not.toContain('--force');
});
