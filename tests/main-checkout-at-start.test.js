// Findings 20261129-agent-dispatch-1492 and -1493 (2 Dec 2026): on 29 Nov 2026 two approved jobs failed because
// the main checkout was 3 commits behind origin/main and nothing refreshed it on a clock. Every agent runner now
// exports AGENT_REFRESH_MAIN_CHECKOUT=1 and sources scripts/agent-tools.sh, which runs
// `refresh-main-checkout.py --at-start` before claude starts: a fast-forward only, never over uncommitted work, a
// local commit, an in-progress git operation or a file origin/main would overwrite, never while another run works
// from the checkout, and loud when it refuses. Each case builds a real scratch repo with an "origin" behind which
// the checkout sits, so git itself decides. The cases after the first six come from the attack on PR 1067.
import { describe, it, expect, afterAll } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, realpathSync, existsSync, readdirSync, chmodSync, utimesSync } from 'node:fs';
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
function behindCheckout(files = {}, { added = { 'merged-fix.txt': 'the command the job needs\n' }, otherEnv = {} } = {}) {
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
  for (const [rel, body] of Object.entries(added)) writeFileSync(join(other, rel), body);
  git(other, 'add', '-f', '.');
  execFileSync('git', ['commit', '-qm', 'merged fix'], { cwd: other, env: { ...process.env, ...otherEnv } });
  git(other, 'push', '-q', 'origin', 'HEAD:main');
  return dir;
}
const STATUS = join(ROOT, 'job-status.jsonl');
const atStart = (dir, env = {}) => spawnSync('python3', [SCRIPT, '--at-start', '--repo', dir],
  { encoding: 'utf8', env: { ...process.env, MAIN_CHECKOUT_STATUS_LOG: STATUS, ...env } });
// Runs at_start inside python with runs_in_flight replaced, so a test can act "between the checks and the move".
const atStartHooked = (dir, hookBody) => spawnSync('python3', ['-c', `
import importlib.util, subprocess, sys
spec = importlib.util.spec_from_file_location("r", ${JSON.stringify(SCRIPT)}); r = importlib.util.module_from_spec(spec); spec.loader.exec_module(r)
def hook(repo):
${hookBody}
    return []
sys.exit(r.at_start(${JSON.stringify(dir)}, hooks={"runs_in_flight": hook}))
`], { encoding: 'utf8', env: { ...process.env, MAIN_CHECKOUT_STATUS_LOG: STATUS } });
const behind = (dir) => git(dir, 'rev-list', '--count', 'HEAD..origin/main');

describe('findings 1492/1493: an unattended run brings a stale main checkout current before it starts', () => {
  it('a clean checkout behind origin/main is moved forward by a fast-forward', () => {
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

  it('agent-tools.sh refreshes ONLY when the runner opted in, and only the main checkout', () => {
    const tools = Object.fromEntries(['agent-tools.sh', 'refresh-main-checkout.py', 'tool_path.py', 'agent-settings.json']
      .map((f) => [`scripts/${f}`, readFileSync(join(SCRIPTS, f), 'utf8')]));
    const dir = behindCheckout(tools);
    const src = `source ${JSON.stringify(join(dir, 'scripts/agent-tools.sh'))} >/dev/null 2>&1; echo "$AGENT_CHECKOUT_STATE"`;
    const run = (env) => spawnSync('/bin/bash', ['-c', src], { encoding: 'utf8', env: { ...process.env, MAIN_CHECKOUT_STATUS_LOG: STATUS, AGENT_REFRESH_MAIN_CHECKOUT: '', ...env } });
    git(dir, 'fetch', '-q', 'origin');
    // A plain source, as a test or a helper makes it, never moves anything, even when it IS the main checkout.
    expect(run({ AGENT_MAIN_CHECKOUT: dir }).stdout.trim()).toBe('');
    expect(behind(dir)).toBe('1');
    // Opted in, but a copy that is not the main checkout: never moved.
    expect(run({ AGENT_MAIN_CHECKOUT: '/somewhere/else', AGENT_REFRESH_MAIN_CHECKOUT: '1' }).stdout.trim()).toBe('');
    expect(behind(dir)).toBe('1');
    const asMain = run({ AGENT_MAIN_CHECKOUT: dir, AGENT_REFRESH_MAIN_CHECKOUT: '1' });
    expect(asMain.stdout.trim()).toMatch(/^MAIN CHECKOUT REFRESHED/);
    expect(behind(dir)).toBe('0');
  });

  // ── AGENT_CHECKOUT_STATE REPORTS THIS SOURCE, NEVER AN OUTER RUN'S ────────────────────────────
  //
  // 15 Dec 2026. A runner EXPORTS AGENT_CHECKOUT_STATE, so every process it starts inherits it —
  // the merge gate, and the vitest run inside it. A source that moved nothing left that inherited
  // line standing and reported the parent's refresh as its own. Every gate run from 9 to 15 Dec
  // was red on exactly this (15 REFUSED lines in merge-gate.log), and eight PRs could not merge.
  //
  // ONE FINDING, ONE TEST, one route each to the same guarantee. The MERGE card each held is
  // named with it, and every one of these fails on the script as it was.
  const toolsCopy = () => Object.fromEntries(
    ['agent-tools.sh', 'refresh-main-checkout.py', 'tool_path.py', 'agent-settings.json']
      .map((f) => [`scripts/${f}`, readFileSync(join(SCRIPTS, f), 'utf8')]));
  const PARENT = 'MAIN CHECKOUT REFRESHED: chore/main-checkout moved forward 3 commit(s)';

  // A scratch checkout with the real scripts in it, and a `source` that prints what this source
  // made of AGENT_CHECKOUT_STATE. The parent's line is in the environment every time, exactly as
  // a runner leaves it. `read` takes the shell snippet, so a case can look from a grandchild.
  function sourcing(parent = PARENT, read = 'echo "$AGENT_CHECKOUT_STATE"') {
    const dir = behindCheckout(toolsCopy());
    git(dir, 'fetch', '-q', 'origin');
    const src = `source ${JSON.stringify(join(dir, 'scripts/agent-tools.sh'))} >/dev/null 2>&1; ${read}`;
    const run = (env) => spawnSync('/bin/bash', ['-c', src], {
      encoding: 'utf8',
      env: { ...process.env, MAIN_CHECKOUT_STATUS_LOG: STATUS, AGENT_CHECKOUT_STATE: parent, AGENT_REFRESH_MAIN_CHECKOUT: '', ...env },
    });
    return { dir, run };
  }

  // 20261209-merge-approved-1632 — PR #1081's MERGE card.
  it('a plain source reports nothing, and never the outer run\'s line', () => {
    const { dir, run } = sourcing();
    expect(run({ AGENT_MAIN_CHECKOUT: dir }).stdout.trim()).toBe('');
    expect(behind(dir)).toBe('1');                         // and it moved nothing, as before
  });

  // 20261209-merge-approved-1638 — PR #1101's MERGE card.
  it('opted in on a copy that is not the main checkout, it reports nothing', () => {
    const { dir, run } = sourcing();
    expect(run({ AGENT_MAIN_CHECKOUT: '/somewhere/else', AGENT_REFRESH_MAIN_CHECKOUT: '1' }).stdout.trim()).toBe('');
    expect(behind(dir)).toBe('1');
  });

  // 20261211-merge-approved-1661 — PR #1105's MERGE card.
  it('an opt-in that is not exactly 1 reports nothing, however true it looks', () => {
    const { dir, run } = sourcing();
    for (const flag of ['0', 'true', 'yes', 'TRUE', '1 ']) {
      expect(run({ AGENT_MAIN_CHECKOUT: dir, AGENT_REFRESH_MAIN_CHECKOUT: flag }).stdout.trim(), flag).toBe('');
    }
    expect(behind(dir)).toBe('1');
  });

  // 20261212-merge-approved-1667 — PR #1109's MERGE card.
  it('with no AGENT_MAIN_CHECKOUT named, a copy the built-in default does not name reports nothing', () => {
    // An empty value falls through to the hard-coded main checkout, which a scratch repo is not.
    const { dir, run } = sourcing();
    expect(run({ AGENT_MAIN_CHECKOUT: '', AGENT_REFRESH_MAIN_CHECKOUT: '1' }).stdout.trim()).toBe('');
    expect(behind(dir)).toBe('1');
  });

  // 20261215-merge-approved-1684 — PR #1110's MERGE card. The leak was through the ENVIRONMENT,
  // so clearing the shell variable is not enough: what a child process reads is the thing.
  it('the cleared value is exported, so a child process reads nothing either', () => {
    const { dir, run } = sourcing(PARENT, '/bin/bash -c \'echo "$AGENT_CHECKOUT_STATE"\'');
    expect(run({ AGENT_MAIN_CHECKOUT: dir }).stdout.trim()).toBe('');
  });

  // 20261215-merge-approved-1685 — PR #1111's MERGE card. A refusal is inherited exactly as a
  // refresh is, and reporting another run's refusal is the same false report.
  it('an inherited STALE line is cleared the same way as an inherited REFRESHED one', () => {
    const stale = 'MAIN CHECKOUT STALE: chore/main-checkout is 2 commit(s) behind origin/main. REFUSED: 1 tracked file(s) hold uncommitted work';
    const { dir, run } = sourcing(stale);
    expect(run({ AGENT_MAIN_CHECKOUT: dir }).stdout.trim()).toBe('');
    expect(run({ AGENT_MAIN_CHECKOUT: '/somewhere/else', AGENT_REFRESH_MAIN_CHECKOUT: '1' }).stdout.trim()).toBe('');
    expect(behind(dir)).toBe('1');
  });

  // 20261215-merge-approved-1686 — PR #1112's MERGE card. The live shape: a runner refreshes for
  // real, and something it starts sources agent-tools.sh again. That second source must not
  // report the first one's work as its own, and the first must still report its own.
  it('a nested source under a runner that really refreshed reports nothing of the parent\'s work', () => {
    const { dir, run } = sourcing('');
    const refreshed = run({ AGENT_MAIN_CHECKOUT: dir, AGENT_REFRESH_MAIN_CHECKOUT: '1' });
    expect(refreshed.stdout.trim()).toMatch(/^MAIN CHECKOUT REFRESHED: chore\/main-checkout moved forward 1 commit/);
    expect(behind(dir)).toBe('0');
    // Now the runner's own line is in the environment, and a nested plain source moved nothing.
    const nested = sourcing(refreshed.stdout.trim());
    expect(nested.run({ AGENT_MAIN_CHECKOUT: nested.dir }).stdout.trim()).toBe('');
  });

  it('every runner that starts claude opts in before it sources agent-tools.sh', () => {
    const src = '. "$(dirname "$0")/agent-tools.sh"';
    const runners = readdirSync(SCRIPTS).filter((f) => f.endsWith('.sh') && readFileSync(join(SCRIPTS, f), 'utf8').includes(src));
    expect(runners.sort()).toEqual(['agent-slot-run.sh', 'handback-poll-run.sh', 'inbound-triage-run.sh', 'roy-assistant-run.sh',
      'session-keepalive-run.sh', 'signin-pickup-run.sh', 'task-manager-run.sh']);
    for (const f of runners) {
      const body = readFileSync(join(SCRIPTS, f), 'utf8');
      const startsClaude = /claude/i.test(body.replace(/^#.*$/gm, '').replace(/agent-tools\.sh/g, ''));
      const optIn = body.indexOf('export AGENT_REFRESH_MAIN_CHECKOUT=1');
      if (startsClaude) {
        expect(optIn, f).toBeGreaterThan(-1);
        expect(optIn, f).toBeLessThan(body.indexOf(src));
      } else {
        expect(optIn, f).toBe(-1);                       // session-keepalive starts no claude: no refresh
      }
    }
  });

  it('attack 2a: a local merge commit with its own edits is never thrown away', () => {
    const dir = behindCheckout();
    git(dir, 'checkout', '-qb', 'side');
    writeFileSync(join(dir, 'a.txt'), 'edited on a side branch\n');
    git(dir, 'commit', '-qam', 'side edit');
    git(dir, 'checkout', '-q', 'chore/main-checkout');
    git(dir, 'merge', '-q', '--no-ff', '-m', 'local merge', 'side');
    const head = git(dir, 'rev-parse', 'HEAD');
    const r = atStart(dir);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/REFUSED: it holds work origin\/main does not/);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('edited on a side branch\n');
  });

  it('attack 2b: a commit made between the checks and the move is never dropped', () => {
    const dir = behindCheckout();
    const r = atStartHooked(dir, `
    open(repo + "/late.txt", "w").write("committed after the checks\\n")
    subprocess.run(["git", "add", "late.txt"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-qm", "late"], cwd=repo, check=True)`);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/REFUSED: the fast-forward would not apply/);
    expect(git(dir, 'log', '-1', '--format=%s')).toBe('late');
    expect(readFileSync(join(dir, 'late.txt'), 'utf8')).toContain('after the checks');
  });

  it('attack: an IGNORED local file that origin/main adds is never overwritten', () => {
    const dir = behindCheckout({ '.gitignore': 'local.env\n' }, { added: { 'local.env': 'from origin\n' } });
    writeFileSync(join(dir, 'local.env'), 'my own local settings\n');
    const r = atStart(dir);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/REFUSED: 1 file\(s\) origin\/main adds already exist here \(untracked or ignored\).*local\.env/);
    expect(readFileSync(join(dir, 'local.env'), 'utf8')).toBe('my own local settings\n');
    expect(behind(dir)).toBe('1');
  });

  it('attack: a rebase in progress is left for a person to finish', () => {
    const dir = behindCheckout();
    mkdirSync(join(dir, '.git', 'rebase-merge'));
    const r = atStart(dir);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/REFUSED: a git operation is in progress \(rebase-merge\)/);
    expect(behind(dir)).toBe('1');
  });

  it('attack: the wrong branch, and a detached HEAD, are never moved', () => {
    const dir = behindCheckout();
    git(dir, 'checkout', '-qb', 'someone-elses-branch');
    let r = atStart(dir);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/REFUSED: it is on `someone-elses-branch`, not chore\/main-checkout/);
    expect(behind(dir)).toBe('1');
    git(dir, 'checkout', '-q', '--detach');
    r = atStart(dir);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/REFUSED: it is on a detached HEAD, not chore\/main-checkout/);
    expect(behind(dir)).toBe('1');
  });

  it('attack: busy means any python, bash, zsh, node or vitest process working IN the checkout, never an idle shell', () => {
    const repo = '/x/repo';
    const ps = [
      '100 1 /bin/zsh -c cd /x/repo && python3 scripts/estate-status.py',
      '101 100 python3 scripts/estate-status.py',
      '102 1 /usr/bin/python3 scripts/merge-pr.py --pr 5',
      '103 1 node /x/repo/node_modules/.bin/vitest run tests/a.test.js',
      '104 1 -zsh',
      '105 1 /bin/bash --login',
      '106 1 python3 scripts/other.py',
      '107 1 /usr/bin/python3 /x/repo/scripts/job-queue.py run slot -- x',
      '108 1 /bin/bash /x/repo/scripts/agent-slot-run.sh',
      '109 1 python3 somewhere-else.py',
    ].join('\n');
    const cwds = { 100: '/x/repo', 101: '/x/repo', 102: '/x/repo', 103: '/x/repo/tests', 104: '/x/repo', 105: '/x/repo',
      106: '/x/repo/.claude/worktrees/w', 107: '/x/repo', 108: '/', 109: '/tmp' };
    const r = spawnSync('python3', ['-c', `
import importlib.util, json
spec = importlib.util.spec_from_file_location("r", ${JSON.stringify(SCRIPT)}); r = importlib.util.module_from_spec(spec); spec.loader.exec_module(r)
print(json.dumps([p for p, _ in r.runs_in_flight("/x/repo", me=999999, ps_text=${JSON.stringify(ps)}, cwds={int(k): v for k, v in json.loads(${JSON.stringify(JSON.stringify(cwds))}).items()})]))
`], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    // zsh -c, its python, merge-pr by a relative path, vitest, and a runner by its absolute path. Not: two idle
    // shells, a run in a worktree, a job waiting in the queue, a process elsewhere.
    expect(JSON.parse(r.stdout)).toEqual([100, 101, 102, 103, 108]);
  });

  it('attack: a real `zsh -c "cd <repo> && ..."` run is seen through its working folder', async () => {
    const dir = behindCheckout();
    const other = spawn('/bin/zsh', ['-c', `cd ${JSON.stringify(dir)} && python3 -c "import time; time.sleep(30)"`], { stdio: 'ignore' });
    try {
      await new Promise((ok) => setTimeout(ok, 500));
      const r = atStart(dir);
      expect(r.stdout).toMatch(/DEFERRED: \d+ other run\(s\) are working from this checkout/);
      expect(behind(dir)).toBe('1');
    } finally { other.kill(); }
  });

  it('attack: a fetch made in the last 15 minutes is reused, an older one is made again', () => {
    const dir = behindCheckout();
    // Fetch once, then make origin move again: a second start inside 15 minutes does not fetch, so it sees the
    // first fetch's origin/main and moves only to that.
    expect(atStart(dir).stdout).toMatch(/^MAIN CHECKOUT REFRESHED/);
    const other = `${dir}-other`;
    writeFileSync(join(other, 'second.txt'), 'x\n'); git(other, 'add', '.'); git(other, 'commit', '-qm', 'second'); git(other, 'push', '-q', 'origin', 'HEAD:main');
    expect(atStart(dir).stdout).toMatch(/^MAIN CHECKOUT CURRENT/);
    expect(existsSync(join(dir, 'second.txt'))).toBe(false);
    // Twenty minutes later the fetch is made again.
    const old = (Date.now() - 20 * 60 * 1000) / 1000;
    utimesSync(join(dir, '.git', 'FETCH_HEAD'), old, old);
    expect(atStart(dir).stdout).toMatch(/^MAIN CHECKOUT REFRESHED/);
    expect(existsSync(join(dir, 'second.txt'))).toBe(true);
  });

  it('attack: a fetch that hangs is stopped and leaves no lock behind', () => {
    const dir = behindCheckout();
    const hang = join(ROOT, `hang${n++}.sh`);
    writeFileSync(hang, '#!/bin/sh\nexec sleep 60\n'); chmodSync(hang, 0o755);
    git(dir, 'config', 'remote.origin.uploadpack', hang);
    const t0 = Date.now();
    const r = atStart(dir, { AT_START_FETCH_TIMEOUT: '2' });
    expect(Date.now() - t0).toBeLessThan(20000);
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/^MAIN CHECKOUT NOT CHECKED: git fetch took over 2 seconds and was stopped/);
    const locks = [];
    const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.lock')) locks.push(p); } };
    walk(join(dir, '.git'));
    expect(locks).toEqual([]);
    expect(behind(dir)).toBe('0');            // nothing fetched, nothing moved: the run uses the code on disk
  }, 30000);

  it('every result is one job-status line, and the estate row goes red after 6 hours behind', () => {
    const eight = new Date(Date.now() - 8 * 3600 * 1000).toISOString();
    const dir = behindCheckout({}, { otherEnv: { GIT_COMMITTER_DATE: eight, GIT_AUTHOR_DATE: eight } });
    const log = join(ROOT, `status${n++}.jsonl`);
    git(dir, 'checkout', '-q', '--detach');
    const r = atStart(dir, { MAIN_CHECKOUT_STATUS_LOG: log });
    expect(r.status).toBe(1);
    const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0]).slice(0, 7)).toEqual(['ts', 'job', 'seconds', 'exit', 'ok', 'reason', 'tail']);
    expect(lines[0]).toMatchObject({ job: 'main-checkout-refresh', exit: 1, ok: false, behind: 1 });
    expect(lines[0].behindHours).toBeGreaterThan(6);
    const row = spawnSync('python3', ['-c', `
import importlib.util, json, sys
from datetime import datetime, timezone
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
spec = importlib.util.spec_from_file_location("es", ${JSON.stringify(join(SCRIPTS, 'estate-status.py'))}); es = importlib.util.module_from_spec(spec); spec.loader.exec_module(es)
print(json.dumps(es.main_checkout_row(datetime.now(timezone.utc), repo=${JSON.stringify(dir)}, log=${JSON.stringify(log)})))
`], { encoding: 'utf8' });
    const out = JSON.parse(row.stdout);
    expect(out).toMatchObject({ key: 'main-checkout', kind: 'report', status: 'Failed' });
    expect(out.detail).toMatch(/^1 commit\(s\) behind origin\/main for [0-9.]+ hours \(red past 6\)\. Last at-start: MAIN CHECKOUT STALE/);
  });
});
