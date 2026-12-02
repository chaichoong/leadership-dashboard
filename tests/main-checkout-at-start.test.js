// Findings 20261129-agent-dispatch-1492 and -1493 (2 Dec 2026): on 29 Nov 2026 two approved jobs failed because
// the main checkout was 3 commits behind origin/main and nothing refreshed it on a clock. Every agent runner now
// sources scripts/agent-tools.sh, which runs `refresh-main-checkout.py --at-start` before claude starts: never
// over uncommitted work, never while another run works from the checkout, and loud when it refuses. Each case
// builds a real scratch repo with an "origin" behind which the checkout sits, so git itself decides.
import { describe, it, expect, afterAll } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, copyFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPTS = resolve(__dirname, '../scripts');
const SCRIPT = join(SCRIPTS, 'refresh-main-checkout.py');
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'atstart-')));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

let n = 0;
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const cfg = (d) => { for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['commit.gpgsign', 'false']]) git(d, 'config', k, v); };

// A checkout on chore/main-checkout, one commit behind its origin's main.
function behindCheckout(files = {}) {
  const dir = join(ROOT, `case${n++}`);
  const origin = `${dir}-origin.git`;
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, dir]);
  cfg(dir);
  writeFileSync(join(dir, 'a.txt'), '1\n');
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  for (const [rel, body] of Object.entries(files)) writeFileSync(join(dir, rel), body);
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'one'); git(dir, 'push', '-q', 'origin', 'HEAD:main');
  git(dir, 'checkout', '-qb', 'chore/main-checkout', 'origin/main');
  const other = `${dir}-other`;
  execFileSync('git', ['clone', '-q', origin, other]);
  cfg(other);
  writeFileSync(join(other, 'merged-fix.txt'), 'the command the job needs\n');
  git(other, 'add', '.'); git(other, 'commit', '-qm', 'merged fix'); git(other, 'push', '-q', 'origin', 'HEAD:main');
  return dir;
}
const atStart = (dir) => spawnSync('python3', [SCRIPT, '--at-start', '--repo', dir], { encoding: 'utf8' });

describe('findings 1492/1493: an unattended run brings a stale main checkout current before it starts', () => {
  it('a clean checkout behind origin/main is moved forward with reset --keep', () => {
    const dir = behindCheckout();
    const r = atStart(dir);
    expect(r.stdout).toMatch(/^MAIN CHECKOUT REFRESHED: chore\/main-checkout moved forward 1 commit/);
    expect(r.status).toBe(0);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(git(dir, 'rev-parse', 'origin/main'));
    expect(git(dir, 'branch', '--show-current')).toBe('chore/main-checkout');
    expect(readFileSync(join(dir, 'merged-fix.txt'), 'utf8')).toContain('the command');
  });

  it('never touches a checkout with uncommitted work, and says so loudly', () => {
    const dir = behindCheckout();
    writeFileSync(join(dir, 'a.txt'), 'a session is editing this\n');
    const head = git(dir, 'rev-parse', 'HEAD');
    const r = atStart(dir);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^MAIN CHECKOUT STALE: chore\/main-checkout is 1 commit\(s\) behind origin\/main.*REFUSED: 1 tracked file\(s\) hold uncommitted work.*a\.txt/);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a session is editing this\n');
  });

  it('never refreshes under another run working from the checkout, and the next start does', async () => {
    const dir = behindCheckout({ 'scripts/slow-run.sh': 'sleep 30\n' });
    const other = spawn('/bin/bash', [join(dir, 'scripts/slow-run.sh')], { stdio: 'ignore' });
    try {
      await new Promise((ok) => setTimeout(ok, 300));
      const r = atStart(dir);
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(/MAIN CHECKOUT STALE.*DEFERRED: 1 other run\(s\) are working from this checkout/);
      expect(r.stdout).toContain(`pid ${other.pid}`);
      expect(git(dir, 'rev-list', '--count', 'HEAD..origin/main')).toBe('1');
    } finally { other.kill(); }
    await new Promise((ok) => other.once('exit', ok));
    expect(atStart(dir).stdout).toMatch(/^MAIN CHECKOUT REFRESHED/);
  });

  it('a job only WAITING in the queue is not a run in flight', async () => {
    const dir = behindCheckout({ 'scripts/job-queue.py': 'import time; time.sleep(30)\n' });
    const waiter = spawn('python3', [join(dir, 'scripts/job-queue.py'), 'run', 'x'], { stdio: 'ignore' });
    try {
      await new Promise((ok) => setTimeout(ok, 300));
      expect(atStart(dir).stdout).toMatch(/^MAIN CHECKOUT REFRESHED/);
    } finally { waiter.kill(); }
  });

  it('the hazard finding 1193 feared does not hold: a runner bash reset mid-run finishes on its OLD bytes', async () => {
    const dir = behindCheckout({ 'scripts/runner.sh': 'echo first\nsleep 1\necho old-second\n' });
    // origin/main changes the runner itself; the checkout is reset while the runner is half way through.
    const other = `${dir}-other`;
    writeFileSync(join(other, 'scripts/runner.sh'), 'echo first\nsleep 1\necho NEW-SECOND-AND-A-LONGER-LINE; echo extra\n');
    git(other, 'commit', '-qam', 'runner changed'); git(other, 'push', '-q', 'origin', 'HEAD:main');
    let out = '';
    const runner = spawn('/bin/bash', [join(dir, 'scripts/runner.sh')]);
    runner.stdout.on('data', (d) => { out += d; });
    await new Promise((ok) => setTimeout(ok, 300));
    git(dir, 'fetch', '-q', 'origin');
    git(dir, 'reset', '-q', '--keep', 'origin/main');
    await new Promise((ok) => runner.once('exit', ok));
    expect(out).toBe('first\nold-second\n');
    expect(readFileSync(join(dir, 'scripts/runner.sh'), 'utf8')).toContain('NEW-SECOND');
  });

  it('agent-tools.sh makes the refresh for the main checkout only, before the run, and carries the verdict', () => {
    const tools = Object.fromEntries(['agent-tools.sh', 'refresh-main-checkout.py', 'tool_path.py', 'agent-settings.json']
      .map((f) => [`scripts/${f}`, readFileSync(join(SCRIPTS, f), 'utf8')]));
    const dir = behindCheckout(tools);
    const src = `source ${JSON.stringify(join(dir, 'scripts/agent-tools.sh'))} >/dev/null 2>&1; echo "$AGENT_CHECKOUT_STATE"`;
    const notMain = spawnSync('/bin/bash', ['-c', src], { encoding: 'utf8', env: { ...process.env, AGENT_MAIN_CHECKOUT: '/somewhere/else' } });
    expect(notMain.stdout.trim()).toBe('');
    git(dir, 'fetch', '-q', 'origin');
    expect(git(dir, 'rev-list', '--count', 'HEAD..origin/main')).toBe('1');   // a copy that is not the main checkout is never moved
    const asMain = spawnSync('/bin/bash', ['-c', src], { encoding: 'utf8', env: { ...process.env, AGENT_MAIN_CHECKOUT: dir } });
    expect(asMain.stdout.trim()).toMatch(/^MAIN CHECKOUT REFRESHED/);
    expect(git(dir, 'rev-list', '--count', 'HEAD..origin/main')).toBe('0');
  });
});
