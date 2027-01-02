// Tests for the scheduled-job queue.
//
// The bug this guards against lives in shell scheduling and file locking, not in
// application state, so these tests shell out and run real concurrent processes.
// A mocked lock would prove nothing: the failure mode is two processes both
// believing they hold it.
//
// Regression origin: 6 Aug 2026, ten routines fired between 08:07 and 08:33 after
// the Mac woke, produced nine commits in twenty-eight minutes and left the working
// tree dirty across four unrelated features.

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, mkdirSync, chmodSync, appendFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const QUEUE = resolve(__dirname, '../scripts/job-queue.py');
const FINDINGS = resolve(__dirname, '../scripts/findings.py');

// Every assertion here starts real processes, and a loaded machine stretches a
// 300ms case past 1.7s. The 5s default flaked on exactly the kind of busy
// morning this feature exists to fix, and a flaky pre-push gate is what teaches
// people to bypass it.
vi.setConfig({ testTimeout: 60000, hookTimeout: 30000 });

const ROOT = mkdtempSync(join(tmpdir(), 'jobqueue-'));
// A daily cron twelve hours from now (local time, as job-queue.py reads it). A job with
// maxLateMinutes 0 on it is always stale and never inside the 120-minute early grace. A fixed
// '0 2 * * *' read as EARLY from 00:00 to 02:00 (the early-trigger fix of 1 Nov 2026), so the
// skip cases failed every night just after midnight (found 00:18, 16 Nov 2026).
const FAR_CRON = `0 ${(new Date().getHours() + 12) % 24} * * *`;
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

let stateDir;
let schedulePath;

// Fixed reference dates. 2026-08-06 is a Thursday, so:
//   07th Fri, 08th Sat, 09th Sun, 10th Mon.

function env(extra = {}) {
  return {
    ...process.env,
    JOB_QUEUE_DIR: stateDir,
    JOB_QUEUE_SCHEDULE: schedulePath,
    JOB_QUEUE_POLL: '0.05',
    ...extra,
  };
}

function run(args, opts = {}) {
  try {
    const stdout = execFileSync('python3', [QUEUE, ...args], {
      env: env(opts.env), encoding: 'utf8', timeout: 60000,
    });
    return { code: 0, stdout };
  } catch (e) {
    return { code: e.status, stdout: (e.stdout || '') + (e.stderr || '') };
  }
}

function runAsync(args, opts = {}) {
  return new Promise((res) => {
    execFile('python3', [QUEUE, ...args], { env: env(opts.env), timeout: 60000 },
      (err, stdout, stderr) => res({ code: err ? err.code ?? err.status ?? 1 : 0, stdout, stderr }));
  });
}

function events() {
  const f = join(stateDir, 'queue-events.jsonl');
  if (!existsSync(f)) return [];
  return readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// Wait on an event, never a guess (approved build recBG9Agwmz8rZLr6, 6 Dec 2026): a fixed
// setTimeout lost the race at load 44 and failed the merge gate for PR #1040.
async function waitFor(check, what, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    let ok = false;
    try { ok = check(); } catch (e) { ok = false; }
    if (ok) return;
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 25));
  }
}

// Evaluate a helper from job-queue.py directly, for the pure scheduling logic.
function py(expr) {
  const src = `
import importlib.util, datetime, json
spec = importlib.util.spec_from_file_location('jq', ${JSON.stringify(QUEUE)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(${expr}))
`;
  return JSON.parse(execFileSync('python3', ['-c', src], { encoding: 'utf8', env: env() }).trim());
}

beforeEach(() => {
  stateDir = mkdtempSync(join(ROOT, 'state-'));
  schedulePath = join(stateDir, 'schedule.json');
  writeFileSync(schedulePath, JSON.stringify({
    'nightly-sweep': { cron: '0 2 * * *', maxLateMinutes: 180, mode: 'cooperative' },
    'forgiving-job': { cron: '0 2 * * *', maxLateMinutes: 1440, mode: 'cooperative' },
    'every-minute': { cron: '* * * * *', maxLateMinutes: 60, mode: 'wrapped' },
    'unconfigured-cron': { maxLateMinutes: 60 },
  }));
});

// ---------------------------------------------------------------------------
// Day-of-week. This project lost a week of Friday CEO briefs to a scheduler
// that counted Sunday as 1. Standard cron counts Sunday as 0.
// ---------------------------------------------------------------------------
describe('cron day-of-week', () => {
  it('treats 1-5 as Monday to Friday, not Sunday to Thursday', () => {
    expect(py(`m.cron_matches('0 5 * * 1-5', datetime.datetime(2026, 8, 7, 5, 0))`)).toBe(true);   // Friday
    expect(py(`m.cron_matches('0 5 * * 1-5', datetime.datetime(2026, 8, 9, 5, 0))`)).toBe(false);  // Sunday
  });

  it('accepts both 0 and 7 for Sunday', () => {
    expect(py(`m.cron_matches('0 5 * * 0', datetime.datetime(2026, 8, 9, 5, 0))`)).toBe(true);
    expect(py(`m.cron_matches('0 5 * * 7', datetime.datetime(2026, 8, 9, 5, 0))`)).toBe(true);
    expect(py(`m.cron_matches('0 5 * * 0', datetime.datetime(2026, 8, 10, 5, 0))`)).toBe(false);
  });

  it('matches the weekly post run on Monday only', () => {
    expect(py(`m.cron_matches('30 8 * * 1', datetime.datetime(2026, 8, 10, 8, 30))`)).toBe(true);
    expect(py(`m.cron_matches('30 8 * * 1', datetime.datetime(2026, 8, 9, 8, 30))`)).toBe(false);
  });

  it('ORs day-of-month with day-of-week when both are restricted, as cron does', () => {
    // 1st of the month OR a Monday.
    expect(py(`m.cron_matches('0 6 1 * 1', datetime.datetime(2026, 9, 1, 6, 0))`)).toBe(true);
    expect(py(`m.cron_matches('0 6 1 * 1', datetime.datetime(2026, 8, 10, 6, 0))`)).toBe(true);
    expect(py(`m.cron_matches('0 6 1 * 1', datetime.datetime(2026, 8, 11, 6, 0))`)).toBe(false);
  });

  it('handles lists and steps', () => {
    // Batched into one interpreter start: each py() call is a fresh python3.
    expect(py(`[
      m.cron_matches('30 7,14 * * *', datetime.datetime(2026, 8, 6, 14, 30)),
      m.cron_matches('30 7,14 * * *', datetime.datetime(2026, 8, 6, 9, 30)),
      m.cron_matches('*/15 * * * *', datetime.datetime(2026, 8, 6, 9, 45)),
      m.cron_matches('*/15 * * * *', datetime.datetime(2026, 8, 6, 9, 46))
    ]`)).toEqual([true, false, true, false]);
  }, 20000);

  it('finds the last scheduled occurrence, skipping non-matching days', () => {
    // Sunday 09:00 looking back at a Mon-Fri 05:00 job lands on Friday.
    const got = py(`m.last_scheduled('0 5 * * 1-5', datetime.datetime(2026, 8, 9, 9, 0)).isoformat()`);
    expect(got).toBe('2026-08-07T05:00:00');
  });
});

// ---------------------------------------------------------------------------
// Staleness
// ---------------------------------------------------------------------------
describe('staleness cut-off', () => {
  it('skips a nightly sweep that would run in the morning', () => {
    // Time-independent on purpose. The old version branched on the clock and
    // assumed "before 05:00" meant fresh — but before 02:00 the last firing was
    // YESTERDAY, so it failed for two hours every night. A test that is red
    // between midnight and 02:00 is how a gate loses its authority.
    //
    // Fixed window instead: a 02:00 job asked about at 09:00 the same day is
    // seven hours late against a 180 minute limit.
    const late = py(`m.staleness('nightly-sweep', m.load_schedule(),
                       ref=datetime.datetime(2026, 8, 6, 9, 0))[0]`);
    expect(late).toBe(true);
    const onTime = py(`m.staleness('nightly-sweep', m.load_schedule(),
                       ref=datetime.datetime(2026, 8, 6, 3, 0))[0]`);
    expect(onTime).toBe(false);
  });

  // THE REGRESSION (findings 20261106-phase-2-1212 and 20260821-job-digest-304, the same
  // mechanism twice). estate-drift's cron moved to 07:00 on 1 Nov 2026, but its installed
  // launchd trigger still fired at 06:25. last_scheduled returned YESTERDAY's 07:00, the run
  // made itself 1405 minutes late, and the 600-minute ceiling refused it — so the daily
  // estate guard did not run for a whole day and the only trace was one SKIPPED line in its
  // own log. A trigger that fires shortly BEFORE its own occurrence is early, not a day late.
  it('THE REGRESSION: a trigger firing 35 min before its own cron is early, not 1405 min late', () => {
    const r = py(`list(m.staleness('early-trigger-job',
                     {'early-trigger-job': {'cron': '0 7 * * *', 'maxLateMinutes': 600}},
                     ref=datetime.datetime(2026, 11, 6, 6, 25)))`);
    expect(r[0], 'an early run must not be skipped').toBe(false);
    expect(r[2]).toMatch(/early for 2026-11-06 07:00/);
  });

  it('CONTROL: the early grace is bounded, so a genuinely late run is still skipped', () => {
    // Back-test for the line above. Without the 120-minute bound, "nearest occurrence wins"
    // reads a 20:00 run of a 07:00 job as 11 hours early for tomorrow and the stale guard is
    // inert for half of every day.
    const sch = `{'early-trigger-job': {'cron': '0 7 * * *', 'maxLateMinutes': 600}}`;
    const at2000 = py(`list(m.staleness('early-trigger-job', ${sch},
                          ref=datetime.datetime(2026, 11, 6, 20, 0)))`);
    expect(at2000[0], '13 hours after its slot is late, whatever tomorrow holds').toBe(true);
    expect(at2000[2]).toMatch(/780 min late/);
    // And three hours early is beyond the grace, so it is still judged on the last occurrence.
    const at0400 = py(`list(m.staleness('early-trigger-job', ${sch},
                          ref=datetime.datetime(2026, 11, 6, 4, 0)))`);
    expect(at0400[0]).toBe(true);
  });

  it('does not skip a job whose limit is generous', () => {
    const r = run(['acquire', 'forgiving-job']);
    expect(r.code).toBe(0);
    run(['release', 'forgiving-job']);
  });

  it('never skips a job that is missing from the config', () => {
    // A job absent from the schedule is a config bug. Silently dropping it
    // would reproduce the disappearing-evidence problem this replaces.
    const r = run(['acquire', 'job-nobody-configured']);
    expect(r.code).toBe(0);
    run(['release', 'job-nobody-configured']);
  });

  it('honours --no-stale-check', () => {
    const r = run(['acquire', 'nightly-sweep', '--no-stale-check']);
    expect(r.code).toBe(0);
    run(['release', 'nightly-sweep']);
  });

  it('records a skip as skipped, never as a success', () => {
    // maxLateMinutes 0 rather than the 02:00 job, so this cannot pass or fail
    // depending on what time the suite happens to run.
    writeFileSync(schedulePath, JSON.stringify({
      'always-stale': { cron: FAR_CRON, maxLateMinutes: 0, mode: 'cooperative' },
    }));
    expect(run(['acquire', 'always-stale']).code).toBe(3);
    const states = events().map((e) => e.state);
    expect(states).not.toContain('acquired');
    expect(events().every((e) => e.ok !== true)).toBe(true);
  });

  // 4 Sep 2026 (finding 20260905-exceptions-464): four role-agent slot runs never
  // happened with the Mac awake. launchd fired, the queue refused, and the job's
  // OWN runs.log said nothing — indistinguishable from never being scheduled.
  it('writes a SKIPPED line with the reason into the job\'s runs.log when a wrapped run is refused', () => {
    const fakeHome = mkdtempSync(join(ROOT, 'home-'));
    writeFileSync(schedulePath, JSON.stringify({
      'always-stale': { cron: FAR_CRON, maxLateMinutes: 0, mode: 'wrapped' },
    }));
    const r = run(['run', 'always-stale', '--', 'true'], { env: { HOME: fakeHome } });
    expect(r.code).toBe(3);
    const log = join(fakeHome, 'knowledge-os', 'logs', 'always-stale', 'runs.log');
    expect(existsSync(log)).toBe(true);
    const line = readFileSync(log, 'utf8');
    expect(line).toContain('SKIPPED');
    expect(line).toMatch(/late|stale|min/i);        // the reason, not just the fact
  });

  // ─── A DROPPED PASS IS VISIBLE WHERE ABSENCE IS READ ───────────────────────
  //
  // 5 Nov 2026 (finding 20261106-phase-2-1214, the same ask as 20260905-daily-ops-461):
  // the task-manager 17:20 slot was starved out behind content-engine-publish and 2
  // of 3 daily board passes ran. The give-up reached the job's own runs.log and
  // nowhere else. job-status.jsonl is written by ~/tools/run-job.sh, which sits
  // INSIDE the queue wrapper, so a refused run never writes a status row at all —
  // and job-status.jsonl is what the morning routine, estate-status and the CEO
  // brief read. Every arrivals-shaped surface read the day as complete.
  //
  // Back-tested: dropping the log_status_row() call from log_skipped_run makes both
  // tests below red (no job-status.jsonl file is created).
  const statusRows = (home) => {
    const p = join(home, 'knowledge-os', 'logs', 'job-status.jsonl');
    if (!existsSync(p)) return [];
    return readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };

  it('writes an ok:false job-status row when a wrapped run is refused as stale', () => {
    const fakeHome = mkdtempSync(join(ROOT, 'home-'));
    writeFileSync(schedulePath, JSON.stringify({
      'always-stale': { cron: FAR_CRON, maxLateMinutes: 0, mode: 'wrapped' },
    }));
    expect(run(['run', 'always-stale', '--', 'true'], { env: { HOME: fakeHome } }).code).toBe(3);
    const rows = statusRows(fakeHome).filter((r) => r.job === 'always-stale');
    expect(rows).toHaveLength(1);
    expect(rows[0].ok).toBe(false);
    expect(rows[0].exit).toBe(3);
    expect(rows[0].reason).toMatch(/late|stale|min/i);   // the reason, not just the fact
    // The keys morning-digest.py, estate-status.py and ai_team_health.py parse.
    for (const k of ['ts', 'job', 'seconds', 'exit', 'ok', 'reason', 'tail']) {
      expect(rows[0]).toHaveProperty(k);
    }
  });

  it('writes an ok:false job-status row when a wrapped run gives up BUSY behind a holder', async () => {
    const fakeHome = mkdtempSync(join(ROOT, 'home-'));
    writeFileSync(schedulePath, JSON.stringify({
      'long-render': { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped' },
      'board-pass': { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped' },
    }));
    expect(run(['acquire', 'long-render', '--lease', '90']).code).toBe(0);
    const blocked = await runAsync(
      ['run', 'board-pass', '--timeout', '0.02', '--', 'python3', '-c', 'print("ran")'],
      { env: { HOME: fakeHome } });
    expect(blocked.code).toBe(75);
    expect(blocked.stdout).not.toMatch(/ran/);          // the work genuinely did not happen
    const rows = statusRows(fakeHome).filter((r) => r.job === 'board-pass');
    expect(rows).toHaveLength(1);
    expect(rows[0].ok).toBe(false);
    expect(rows[0].exit).toBe(75);
    expect(rows[0].reason).toMatch(/gave up/i);
    expect(rows[0].reason).toContain('long-render');    // names what starved it out
    run(['release', 'long-render']);
  }, 60000);

  it('writes no job-status row for a wrapped run that actually starts', async () => {
    const fakeHome = mkdtempSync(join(ROOT, 'home-'));
    writeFileSync(schedulePath, JSON.stringify({
      'runs-fine': { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped' },
    }));
    const r = await runAsync(['run', 'runs-fine', '--', 'python3', '-c', 'print("ran")'],
      { env: { HOME: fakeHome } });
    expect(r.code).toBe(0);
    // run-job.sh owns the row for a run that started. The queue must not double-write.
    expect(statusRows(fakeHome).filter((x) => x.job === 'runs-fine')).toHaveLength(0);
  }, 60000);

  // ─── A HOLD THAT IS HAPPENING NOW (finding 20261103-phase-5-1173) ──────────
  //
  // audiobook-backfill took the queue at 05:00:37Z on 3 Nov 2026 and held it for
  // 2h11m. Its runs.log carried no line for that day at all, because a wrapped run
  // appended its line only when it FINISHED, so the one place a routine would look
  // for the job's own history said nothing while seven jobs queued behind it.
  it('writes a START line into the job\'s runs.log as soon as a wrapped run takes the lock', () => {
    const fakeHome = mkdtempSync(join(ROOT, 'home-'));
    writeFileSync(schedulePath, JSON.stringify({
      'holder-job': { cron: '* * * * *', maxLateMinutes: 1440, mode: 'wrapped' },
    }));
    const r = run(['run', 'holder-job', '--', 'true'], { env: { HOME: fakeHome } });
    expect(r.code).toBe(0);
    const log = readFileSync(join(fakeHome, 'knowledge-os', 'logs', 'holder-job', 'runs.log'), 'utf8');
    expect(log, 'the hold must be visible in the job\'s own log').toContain('START');
    expect(log, 'and say how long the lease it holds is').toMatch(/lease .* min/);
    expect(log).toMatch(/pid \d+/);
  });

  // ─── AND THE OTHER END OF IT (finding 20261023-queue-fixer-1054) ──────────
  //
  // The START line above shipped on its own. Read on 7 Nov 2026, the newest two
  // lines in compliance-watch's runs.log were both STARTs and compound-brain's
  // held a START with no outcome: the per-job log, the first place a human
  // looks, could not say whether a nightly job finished, failed, or is holding
  // the queue right now. It ran and succeeded every night and read as dead.
  it("writes a DONE line with the outcome and the duration when the run ends", () => {
    const fakeHome = mkdtempSync(join(ROOT, 'home-'));
    writeFileSync(schedulePath, JSON.stringify({
      'ends-ok': { cron: '* * * * *', maxLateMinutes: 1440, mode: 'wrapped' },
    }));
    expect(run(['run', 'ends-ok', '--', 'true'], { env: { HOME: fakeHome } }).code).toBe(0);
    const log = readFileSync(join(fakeHome, 'knowledge-os/logs/ends-ok/runs.log'), 'utf8');
    expect(log).toContain('START');
    expect(log, 'a run that ended must say so in its own log').toMatch(/DONE ok/);
    expect(log, 'and how long it took').toMatch(/took .*s|took \d+ min/);
  });

  it("a failing run's DONE line carries its exit code, not just a start", () => {
    const fakeHome = mkdtempSync(join(ROOT, 'home-'));
    writeFileSync(schedulePath, JSON.stringify({
      'ends-bad': { cron: '* * * * *', maxLateMinutes: 1440, mode: 'wrapped' },
    }));
    const r = run(['run', 'ends-bad', '--', 'sh', '-c', 'exit 3'],
                  { env: { HOME: fakeHome } });
    expect(r.code).toBe(3);
    const log = readFileSync(join(fakeHome, 'knowledge-os/logs/ends-bad/runs.log'), 'utf8');
    expect(log).toMatch(/DONE exit 3/);
  });

  it('a command that cannot start still ends the START line it wrote', () => {
    // The worst case for a reader: a START with nothing after it looks exactly
    // like a job still holding the queue. Every path writes an end.
    const fakeHome = mkdtempSync(join(ROOT, 'home-'));
    writeFileSync(schedulePath, JSON.stringify({
      'ends-never': { cron: '* * * * *', maxLateMinutes: 1440, mode: 'wrapped' },
    }));
    run(['run', 'ends-never', '--', join(ROOT, 'no-such-command-at-all')],
        { env: { HOME: fakeHome } });
    const log = readFileSync(join(fakeHome, 'knowledge-os/logs/ends-never/runs.log'), 'utf8');
    expect(log).toContain('START');
    expect(log).toMatch(/DONE/);
  });
});

// ---------------------------------------------------------------------------
// A HUNG CHILD IS NOT WORK (finding 20261103-phase-5-1173)
//
// LibationCli used 0.22 seconds of CPU in 2 hours 10 minutes on 3 Nov 2026 while
// the healthy wrapper above it kept beating, so the lease never lapsed, sweep
// could never reclaim it, and maxRuntimeMinutes 600 would not have fired until
// about 15:00. The lease mechanism assumed a live wrapper means live work.
//
// Driven here with a tiny sample interval, because a test that waited twenty real
// minutes would be a test nobody runs.
// ---------------------------------------------------------------------------
describe('cpuStallMinutes: a run that stops using CPU is stopped', () => {
  const FAST = { JOB_QUEUE_CPU_SAMPLE: '0.3' };

  it('THE REGRESSION: a wrapped job whose child just sleeps is stopped and the queue freed', () => {
    writeFileSync(schedulePath, JSON.stringify({
      'hangs-job': { cron: '* * * * *', maxLateMinutes: 1440, mode: 'wrapped',
                     cpuStallMinutes: 0.03 },
    }));
    const r = run(['run', 'hangs-job', '--', 'sleep', '30'], { env: FAST });
    expect(r.code, 'a hung run must not sit there until its runtime ceiling').not.toBe(0);
    const reasons = events().map((e) => `${e.state} ${e.reason || ''}`).join(' | ');
    expect(reasons, 'the queue log must name WHY it was stopped').toContain('cpu-stall');
    expect(reasons).toMatch(/no CPU/);
    // And the lock is free again, so the next job can have it.
    expect(run(['acquire', 'hangs-job']).code).toBe(0);
    run(['release', 'hangs-job']);
  });

  it('CONTROL — a job doing real work is never stopped', () => {
    // Without this, a watchdog that killed everything would pass the test above.
    writeFileSync(schedulePath, JSON.stringify({
      'busy-job': { cron: '* * * * *', maxLateMinutes: 1440, mode: 'wrapped',
                    cpuStallMinutes: 0.03 },
    }));
    const r = run(['run', 'busy-job', '--', 'python3', '-c',
                   'import time\nt=time.time()\nx=0\nwhile time.time()-t<3: x+=1'], { env: FAST });
    expect(r.code, 'a job burning CPU for 3 s must finish normally').toBe(0);
    expect(events().map((e) => e.state)).not.toContain('cpu-stall');
  });

  it('CONTROL — a job that declares nothing is never sampled at all', () => {
    // The watchdog is opt-in: a job that legitimately waits on a network read or a
    // browser sign-in uses no CPU for a long time and must never be killed for it.
    writeFileSync(schedulePath, JSON.stringify({
      'patient-job': { cron: '* * * * *', maxLateMinutes: 1440, mode: 'wrapped' },
    }));
    const r = run(['run', 'patient-job', '--', 'sleep', '2'], { env: FAST });
    expect(r.code).toBe(0);
    expect(events().map((e) => e.state)).not.toContain('cpu-stall');
  });

  it('the real schedule declares it only for the job measured to hang', () => {
    const real = JSON.parse(readFileSync(resolve(__dirname, '../scripts/job-schedule.json'), 'utf8'));
    const declared = Object.entries(real)
      .filter(([, cfg]) => cfg && typeof cfg === 'object' && cfg.cpuStallMinutes)
      .map(([name]) => name);
    expect(declared, 'audiobook-backfill is the job with the measured hang').toContain('audiobook-backfill');
    for (const name of declared) {
      expect(real[name].cpuStallNote, `${name} must say why it opted in`).toBeTruthy();
    }
  });
});

// ---------------------------------------------------------------------------
// The core promise: one at a time.
// ---------------------------------------------------------------------------
describe('serialisation under real concurrency', () => {
  // RETRYABLE, and only these two (finding 20260821-queue-fixer-298).
  //
  // Both drive REAL subprocesses against a REAL lock, so under load it is the OS
  // scheduler, not the lock, that decides whether a holder's heartbeat lands in
  // time — and a starved heartbeat lets the lease lapse, which is the documented
  // behaviour, not a bug. Measured on the 21 Aug merge run: one failure in the
  // #90 pass, two in #96, zero in three consecutive isolated runs, zero on a
  // re-run of the full suite (763/763).
  //
  // A gate that goes red for reasons unrelated to the change is precisely what
  // teaches people to reach for SKIP_SYNC_TESTS=1, which CLAUDE.md already warns
  // about. Retrying is safe HERE because the guarantee under test is absolute:
  // a genuine serialisation regression overlaps on every attempt, so it still
  // fails all three. Do not copy this to a test whose bug is itself intermittent.
  it('runs five simultaneous jobs strictly one at a time', { timeout: 60000, retry: 2 }, async () => {
    const jobs = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];
    const results = await Promise.all(jobs.map((j) =>
      runAsync(['run', j, '--no-stale-check', '--timeout', '2', '--',
        'python3', '-c', 'import time; time.sleep(0.6)'])));

    expect(results.every((r) => r.code === 0)).toBe(true);

    // Reconstruct each job's held interval and assert no two overlap.
    const held = [];
    const openAt = {};
    for (const e of events()) {
      if (e.state === 'acquired') openAt[e.job] = e.ts;
      if (e.state === 'released' && openAt[e.job]) {
        held.push({ job: e.job, from: openAt[e.job], to: e.ts });
        delete openAt[e.job];
      }
    }
    expect(held).toHaveLength(5);

    const acquiredOrder = events().filter((e) => e.state === 'acquired').map((e) => e.job);
    expect(new Set(acquiredOrder).size).toBe(5);

    // Between any acquired and its release, no other job may be acquired.
    const seq = events().filter((e) => ['acquired', 'released'].includes(e.state));
    let holder = null;
    for (const e of seq) {
      if (e.state === 'acquired') {
        expect(holder).toBeNull();
        holder = e.job;
      } else {
        expect(holder).toBe(e.job);
        holder = null;
      }
    }
    expect(holder).toBeNull();
  });

  it('reports a queue depth, proving jobs actually waited', async () => {
    const jobs = ['one', 'two', 'three'];
    await Promise.all(jobs.map((j) =>
      runAsync(['run', j, '--no-stale-check', '--timeout', '2', '--',
        'python3', '-c', 'import time; time.sleep(0.5)'])));
    const queued = events().filter((e) => e.state === 'queued');
    expect(queued.length).toBeGreaterThan(0);
  }, 60000);

  // 7 Oct 2026: the sign-in pickup waited for the lock behind the nightly Content Engine render
  // (median hold 240 minutes) and gave up at 120 minutes five times, so Kevin's night sign-ins ran
  // out with nothing picked up. Its REAL schedule entry makes it lock-exempt: it starts within
  // seconds while another job holds the lock, and leaves that holder alone.
  it('signin-pickup, as the real schedule has it, starts within seconds while another job holds the lock', async () => {
    const REAL = JSON.parse(readFileSync(resolve(__dirname, '../scripts/job-schedule.json'), 'utf8'));
    writeFileSync(schedulePath, JSON.stringify({
      'long-render': { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped' },
      'signin-pickup': REAL['signin-pickup'],
    }));
    // A throwaway HOME: a refused run writes a SKIPPED line to ~/knowledge-os/logs/<job>/runs.log,
    // and the real signin-pickup log is read by check-routines.py (review, 29 Sep 2026).
    const fakeHome = mkdtempSync(join(ROOT, 'home-'));
    expect(run(['acquire', 'long-render', '--lease', '90']).code).toBe(0);
    // The control: a job without the exemption, in the same position, gives up on BUSY.
    const blocked = await runAsync(['run', 'other-job', '--timeout', '0.02', '--', 'python3', '-c', 'pass'], { env: { HOME: fakeHome } });
    expect(blocked.code).toBe(75);
    // A short --timeout: if the exemption were lost, the pickup would give up (75) rather than run.
    const t0 = Date.now();
    const pickup = await runAsync(['run', 'signin-pickup', '--timeout', '0.05', '--', 'python3', '-c', 'print("pickup ran")'],
      { env: { HOME: fakeHome } });
    expect(pickup.code).toBe(0);
    expect(pickup.stdout).toMatch(/pickup ran/);
    expect(Date.now() - t0).toBeLessThan(10000);
    const mine = events().filter((e) => e.job === 'signin-pickup').map((e) => e.state);
    expect(mine).toContain('ran-unlocked');
    expect(mine).not.toContain('acquired');
    // ...and the render still holds the lock.
    expect(JSON.parse(readFileSync(join(stateDir, 'lock', 'holder.json'), 'utf8')).job).toBe('long-render');
    run(['release', 'long-render']);
  }, 60000);

  it('gives up with EX_TEMPFAIL rather than running alongside a holder', async () => {
    // Take the lock cooperatively and leave it held.
    expect(run(['acquire', 'holder', '--no-stale-check', '--lease', '10']).code).toBe(0);
    const r = await runAsync(['acquire', 'latecomer', '--no-stale-check', '--timeout', '0.02']);
    expect(r.code).toBe(75);
    expect(events().some((e) => e.state === 'queue-timeout' && e.job === 'latecomer')).toBe(true);
    expect(events().some((e) => e.state === 'acquired' && e.job === 'latecomer')).toBe(false);
    run(['release', 'holder']);
  }, 60000);
});

// ---------------------------------------------------------------------------
// A crashed routine must not block tomorrow.
// ---------------------------------------------------------------------------
describe('stale lock recovery', () => {
  it('breaks a lock whose lease has expired', () => {
    // A cooperative holder exits immediately by design, so only the lease can
    // free it. A zero lease is an already-dead holder.
    expect(run(['acquire', 'crashed', '--no-stale-check', '--lease', '0']).code).toBe(0);
    const r = run(['acquire', 'next-day', '--no-stale-check', '--timeout', '1']);
    expect(r.code).toBe(0);
    expect(events().some((e) => e.state === 'lock-broken')).toBe(true);
    run(['release', 'next-day']);
  });

  it('does NOT break a cooperative lock on PID liveness alone', () => {
    // The shell that ran acquire is already gone. Freeing on that basis would
    // release the lock the instant it was taken, which is the whole bug.
    expect(run(['acquire', 'live-session', '--no-stale-check', '--lease', '30']).code).toBe(0);
    const r = run(['acquire', 'intruder', '--no-stale-check', '--timeout', '0.02']);
    expect(r.code).toBe(75);
    run(['release', 'live-session']);
  });

  it('refuses to let one job release another job lock', () => {
    run(['acquire', 'owner', '--no-stale-check', '--lease', '30']);
    const r = run(['release', 'someone-else']);
    expect(r.code).toBe(64);
    expect(run(['status']).stdout).toMatch(/HELD by owner/);
    run(['release', 'owner']);
  });

  it('extends a lease on heartbeat', () => {
    run(['acquire', 'long-runner', '--no-stale-check', '--lease', '0.001']);
    expect(run(['heartbeat', 'long-runner', '--lease', '30']).code).toBe(0);
    const r = run(['acquire', 'other', '--no-stale-check', '--timeout', '0.02']);
    expect(r.code).toBe(75);
    run(['release', 'long-runner']);
  });

  it('always releases the lock when a wrapped job fails', () => {
    const r = run(['run', 'failing', '--no-stale-check', '--',
      'python3', '-c', 'import sys; sys.exit(9)']);
    expect(r.code).toBe(9);
    expect(run(['status']).stdout).toMatch(/FREE/);
  });
});

// ---------------------------------------------------------------------------
// The control. A queue that ran nothing must be loud, not quiet.
// ---------------------------------------------------------------------------
describe('the queue log is evidence', () => {
  it('writes an event for every outcome, so silence means broken', () => {
    run(['acquire', 'evidence', '--no-stale-check']);
    run(['release', 'evidence']);
    const states = events().map((e) => e.state);
    expect(states).toContain('acquired');
    expect(states).toContain('released');
  });

  it('records held duration on release', () => {
    run(['acquire', 'timed', '--no-stale-check']);
    run(['release', 'timed']);
    const rel = events().find((e) => e.state === 'released');
    expect(typeof rel.held_seconds).toBe('number');
  });
});

// ---------------------------------------------------------------------------
// "Has it already run today?"
//
// Regression origin: 19 Aug 2026. daily-ops stamped its end mark at 14:12:19Z
// and a second FULL run started at 14:22:56Z — ten minutes later — because
// nothing ever asked the question (finding 20260819-daily-ops-252). Phase 9
// deletes the progress file on purpose so tomorrow starts clean, so the only
// durable evidence is the queue log's mark events.
// ---------------------------------------------------------------------------
describe('rantoday', () => {
  function withEvents(events) {
    writeFileSync(join(stateDir, 'queue-events.jsonl'),
      events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  }
  const mark = (ts, note = '', job = 'daily-ops') => ({ ts, job, state: 'mark', note });

  it('refuses a second run once today has an end mark — the 19 Aug case exactly', () => {
    withEvents([
      mark('2026-08-19T11:14:49.535Z'),
      mark('2026-08-19T14:12:19.316Z', 'end'),
    ]);
    const blocked = run(['rantoday', 'daily-ops', '--now', '2026-08-19T14:22:56Z']);
    expect(blocked.code).toBe(3);
    expect(blocked.stdout).toMatch(/ALREADY RAN TODAY/);

    // One minute before that end mark the same day was still open.
    expect(run(['rantoday', 'daily-ops', '--now', '2026-08-19T14:12:00Z']).code).toBe(0);
  });

  it('a start with no end stays resumable, because a dead run must not lock out the day', () => {
    withEvents([mark('2026-08-20T06:06:35.274Z')]);
    expect(run(['rantoday', 'daily-ops', '--now', '2026-08-20T09:00:00Z']).code).toBe(0);
  });

  it("yesterday's end mark does not close today", () => {
    withEvents([mark('2026-08-19T14:12:19.316Z', 'end')]);
    expect(run(['rantoday', 'daily-ops', '--now', '2026-08-20T06:00:00Z']).code).toBe(0);
  });

  it('counts the London day, not the UTC day', () => {
    // 23:30 UTC in BST is 00:30 the NEXT London day, so it closes the 20th, not the 19th.
    withEvents([mark('2026-08-19T23:30:00.000Z', 'end')]);
    expect(run(['rantoday', 'daily-ops', '--now', '2026-08-20T07:00:00Z']).code).toBe(3);
    expect(run(['rantoday', 'daily-ops', '--now', '2026-08-19T23:45:00Z']).code).toBe(3);
  });

  it("another job's end mark never blocks this one", () => {
    withEvents([mark('2026-08-20T06:00:00.000Z', 'end', 'prod-sweep')]);
    expect(run(['rantoday', 'daily-ops', '--now', '2026-08-20T09:00:00Z']).code).toBe(0);
  });

  it('an empty history is a safe start, not an error', () => {
    expect(run(['rantoday', 'daily-ops', '--now', '2026-08-20T09:00:00Z']).code).toBe(0);
  });

  // Finding 20260828-daily-ops-387. `mark --note end` wrote the right event and
  // printed the WRONG sentence: "daily-ops: marked as running". Verified live on
  // 28 Aug 07:24. rantoday reads the log so it was unaffected, but a human or a
  // later run reading the console would conclude the end mark failed and
  // re-stamp it, or treat a finished day as unfinished.
  it('an END stamp says FINISHED, and a start still says running', () => {
    const end = run(['mark', 'daily-ops', '--note', 'end']);
    expect(end.stdout).toMatch(/marked as FINISHED at /);
    expect(end.stdout, 'the 387 bug returning').not.toMatch(/marked as running/);

    const start = run(['mark', 'daily-ops']);
    expect(start.stdout).toMatch(/marked as running at /);
    expect(start.stdout).not.toMatch(/FINISHED/);
  });

  it('the wording changed, the EVENT did not — the log is what rantoday reads', () => {
    run(['mark', 'daily-ops', '--note', 'end']);
    const marks = events().filter((e) => e.state === 'mark');
    expect(marks.at(-1).note).toBe('end');
  });

  // ── runningtoday: a DIFFERENT question (finding 20261230-agent-dispatch-1835) ──
  //
  // 28 Dec 2026: monday-restart asked rantoday whether daily-ops was busy. The
  // desktop app was signed out, daily-ops was never dispatched, and it stamped
  // nothing at all. rantoday answered "no end mark today, safe to start" (exit
  // 0), which the restart read as "still running": it waited 80 minutes for a
  // run that did not exist, then skipped the week. "Has it finished" and "is it
  // running" are not opposites, and a day with no marks answers no to both.
  it('a day with no marks at all is NOT running, though it has not finished either', () => {
    withEvents([mark('2026-08-19T14:12:19.316Z', 'end')]);   // yesterday's run, nothing today
    expect(run(['rantoday', 'daily-ops', '--now', '2026-08-20T07:25:00Z']).code).toBe(0);
    const live = run(['runningtoday', 'daily-ops', '--now', '2026-08-20T07:25:00Z']);
    expect(live.code).toBe(3);
    expect(live.stdout).toMatch(/not running/);
  });

  it('a start mark with no end is running', () => {
    withEvents([mark('2026-08-20T06:06:35.274Z')]);
    const live = run(['runningtoday', 'daily-ops', '--now', '2026-08-20T07:25:00Z']);
    expect(live.code).toBe(0);
    expect(live.stdout).toMatch(/RUNNING/);
  });

  it('a start then an end is not running', () => {
    withEvents([
      mark('2026-08-20T06:06:35.274Z'),
      mark('2026-08-20T07:00:00.000Z', 'end'),
    ]);
    expect(run(['runningtoday', 'daily-ops', '--now', '2026-08-20T07:25:00Z']).code).toBe(3);
  });

  // A second run after an end mark: the newest start wins, so it is running again.
  it('a start AFTER an end is running again', () => {
    withEvents([
      mark('2026-08-20T06:06:35.274Z'),
      mark('2026-08-20T07:00:00.000Z', 'end'),
      mark('2026-08-20T07:10:00.000Z'),
    ]);
    expect(run(['runningtoday', 'daily-ops', '--now', '2026-08-20T07:25:00Z']).code).toBe(0);
  });

  it("another job's start mark never reads as this one running", () => {
    withEvents([mark('2026-08-20T06:00:00.000Z', '', 'prod-sweep')]);
    expect(run(['runningtoday', 'daily-ops', '--now', '2026-08-20T09:00:00Z']).code).toBe(3);
  });

  it('an empty history is not running', () => {
    expect(run(['runningtoday', 'daily-ops', '--now', '2026-08-20T09:00:00Z']).code).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Findings queue
// ---------------------------------------------------------------------------
describe('findings queue', () => {
  let findingsFile;
  function fin(args) {
    try {
      return {
        code: 0,
        stdout: execFileSync('python3', [FINDINGS, ...args], {
          env: { ...process.env, FINDINGS_FILE: findingsFile }, encoding: 'utf8',
        }),
      };
    } catch (e) {
      return { code: e.status, stdout: (e.stdout || '') + (e.stderr || '') };
    }
  }

  beforeEach(() => { findingsFile = join(stateDir, 'findings.jsonl'); });

  it('round-trips add, list, claim and close', () => {
    const id = fin(['add', '--routine', 'drift-monitor', '--title', 'Dead field ref',
      '--where', 'js/config.js:42', '--fix', 'remove it', '--severity', 'high',
      '--touches-code']).stdout.trim();
    expect(id).toMatch(/drift-monitor-001$/);

    expect(fin(['count', '--status', 'open']).stdout.trim()).toBe('1');
    expect(fin(['claim', id, '--by', 'queue-fixer']).code).toBe(0);
    expect(fin(['count', '--status', 'open']).stdout.trim()).toBe('0');
    expect(fin(['count', '--status', 'claimed']).stdout.trim()).toBe('1');

    // 'fixed' needs evidence since 28 Aug 2026 (findings 262 / 266): a bare
    // note is exactly how 201, 203, 204 and 237 were closed as fixed on days
    // the files they named had zero commits. See
    // tests/findings-close-evidence.test.js.
    expect(fin(['close', id, '--outcome', 'fixed', '--note', 'PR #99']).code).not.toBe(0);
    expect(fin(['count', '--status', 'fixed']).stdout.trim()).toBe('0');

    expect(fin(['close', id, '--outcome', 'fixed', '--note', 'PR #99',
      '--evidence', 'verified by hand against the live board']).code).toBe(0);
    expect(fin(['count', '--status', 'fixed']).stdout.trim()).toBe('1');
  });

  it('refuses to claim a finding twice, so two fixers cannot both take it', () => {
    const id = fin(['add', '--routine', 'sweep', '--title', 'x']).stdout.trim();
    expect(fin(['claim', id, '--by', 'a']).code).toBe(0);
    expect(fin(['claim', id, '--by', 'b']).code).not.toBe(0);
  });

  it('survives concurrent appends without losing a finding', () => {
    // Append-only exists so two routines writing at once cannot truncate each
    // other. Proven by writing from several processes at the same moment.
    const procs = Array.from({ length: 8 }, (_, i) =>
      new Promise((res) => execFile('python3',
        [FINDINGS, 'add', '--routine', `r${i}`, '--title', `finding ${i}`],
        { env: { ...process.env, FINDINGS_FILE: findingsFile } }, () => res())));
    return Promise.all(procs).then(() => {
      expect(fin(['count']).stdout.trim()).toBe('8');
    });
  }, 30000);

  // A claim is a 12-hour LEASE. Before `reopen` existed, a fixer run that died
  // mid-run kept its findings for ever: `list --status open` cannot see a claimed
  // finding, so nine high-severity ones sat invisible from 14 to 20 Aug 2026
  // while every routine reported success (finding 20260820-daily-ops-254).
  function backdateClaim(id, hoursAgo) {
    const ts = new Date(Date.now() - hoursAgo * 3600 * 1000)
      .toISOString().replace(/\.\d+Z$/, 'Z');
    appendFileSync(findingsFile,
      JSON.stringify({ op: 'claim', id, ts, by: 'dead-run' }) + '\n');
  }

  it('reopen --stale hands back an expired claim and leaves a live one alone', () => {
    const dead = fin(['add', '--routine', 'drift', '--title', 'stale one',
      '--severity', 'high']).stdout.trim();
    const live = fin(['add', '--routine', 'drift', '--title', 'live one',
      '--severity', 'high']).stdout.trim();
    backdateClaim(dead, 20);
    fin(['claim', live, '--by', 'queue-fixer']);
    expect(fin(['count', '--status', 'claimed']).stdout.trim()).toBe('2');

    const out = fin(['reopen', '--stale']);
    expect(out.code).toBe(0);
    expect(out.stdout).toContain('reopened 1');
    expect(out.stdout).toContain(dead);
    expect(out.stdout).not.toContain('live one');

    expect(fin(['count', '--status', 'claimed']).stdout.trim()).toBe('1');
    // The whole point: it is visible to the fixer again.
    expect(fin(['list', '--status', 'open']).stdout).toContain('stale one');
  });

  it('a reopened finding can be claimed again', () => {
    const id = fin(['add', '--routine', 'drift', '--title', 'retry me']).stdout.trim();
    backdateClaim(id, 20);
    expect(fin(['claim', id, '--by', 'b']).code).not.toBe(0);
    fin(['reopen', '--stale']);
    expect(fin(['claim', id, '--by', 'b']).code).toBe(0);
  });

  it('--dry-run reports without writing, so the count can be back-tested safely', () => {
    const id = fin(['add', '--routine', 'drift', '--title', 'dry']).stdout.trim();
    backdateClaim(id, 20);
    expect(fin(['reopen', '--stale', '--dry-run']).stdout).toContain('reopened 1');
    expect(fin(['count', '--status', 'claimed']).stdout.trim()).toBe('1');
    expect(fin(['reopen', '--stale']).stdout).toContain('reopened 1');
    expect(fin(['count', '--status', 'claimed']).stdout.trim()).toBe('0');
    expect(id).toBeTruthy();
  });

  it('reopen --stale exits 0 and says nothing was reopened when nothing is stale', () => {
    fin(['add', '--routine', 'drift', '--title', 'fresh']);
    const out = fin(['reopen', '--stale']);
    expect(out.code).toBe(0);
    expect(out.stdout.trim()).toBe('reopened 0 finding(s)');
  });

  it('reopen <id> refuses a finding that is not claimed', () => {
    const id = fin(['add', '--routine', 'drift', '--title', 'open one']).stdout.trim();
    expect(fin(['reopen', id]).code).not.toBe(0);
    fin(['claim', id, '--by', 'x']);
    expect(fin(['reopen', id]).code).toBe(0);
    expect(fin(['list', '--status', 'open']).stdout).toContain('open one');
  });

  it('sorts open findings by severity so the fixer works the worst first', () => {
    fin(['add', '--routine', 'a', '--title', 'low one', '--severity', 'low']);
    fin(['add', '--routine', 'b', '--title', 'critical one', '--severity', 'critical']);
    const out = fin(['list', '--status', 'open']).stdout;
    expect(out.indexOf('critical one')).toBeLessThan(out.indexOf('low one'));
  });

  // ── The claim lease (20260819-daily-ops-217) ──────────────────────────────
  //
  // A claim used to be permanent, so a fixer run that died after claiming took
  // its findings with it: invisible to `list --status open`, never picked up
  // again. Nine findings sat that way for 124.9 hours. daily-ops phase 1 had
  // been calling `findings.py reopen --stale` since 14 Aug against a subcommand
  // that did not exist — argparse printed 'invalid choice' and the run carried
  // on, so the repair looked done for five days.
  describe('stale claims come back to the queue', () => {
    // Back-dates the claim op in the log, which is what a dead run leaves.
    function ageClaim(id, hours) {
      const lines = readFileSync(findingsFile, 'utf8').trim().split('\n').map(JSON.parse);
      const when = new Date(Date.now() - hours * 3600e3).toISOString().replace(/\.\d+Z$/, 'Z');
      for (const r of lines) if (r.op === 'claim' && r.id === id) r.ts = when;
      writeFileSync(findingsFile, lines.map((r) => JSON.stringify(r)).join('\n') + '\n');
    }

    it('the reopen subcommand exists at all', () => {
      // The whole failure was argparse rejecting it while the run continued.
      expect(fin(['reopen', '--stale']).stdout).not.toMatch(/invalid choice/);
    });

    it('reopens a claim older than the 12-hour lease and leaves a fresh one alone', () => {
      const stale = fin(['add', '--routine', 'a', '--title', 'abandoned']).stdout.trim();
      const fresh = fin(['add', '--routine', 'b', '--title', 'in progress']).stdout.trim();
      fin(['claim', stale, '--by', 'queue-fixer']);
      fin(['claim', fresh, '--by', 'queue-fixer']);
      ageClaim(stale, 125);
      ageClaim(fresh, 1);

      const out = fin(['reopen', '--stale']).stdout;
      expect(out).toContain(`reopened ${stale}`);
      expect(out).not.toContain(`reopened ${fresh}`);
      // Printed every run, zero included, so a dead fixer is visible.
      expect(out).toMatch(/reopened 1 finding\(s\)/);

      expect(fin(['list', '--status', 'open']).stdout).toContain('abandoned');
      expect(fin(['list', '--status', 'claimed']).stdout).toContain('in progress');
    });

    it('a reopened finding can be claimed again', () => {
      const id = fin(['add', '--routine', 'a', '--title', 'again']).stdout.trim();
      fin(['claim', id, '--by', 'dead-run']);
      ageClaim(id, 99);
      fin(['reopen', '--stale']);
      expect(fin(['claim', id, '--by', 'next-run']).code).toBe(0);
    });

    it('reopens an explicit id whatever its age, for a run known to be dead', () => {
      const id = fin(['add', '--routine', 'a', '--title', 'known dead']).stdout.trim();
      fin(['claim', id, '--by', 'dead-run']);
      expect(fin(['reopen', id]).code).toBe(0);
      expect(fin(['list', '--status', 'open']).stdout).toContain('known dead');
    });

    it('refuses an id that is not claimed, and refuses id plus --stale', () => {
      const id = fin(['add', '--routine', 'a', '--title', 'untouched']).stdout.trim();
      expect(fin(['reopen', id]).code).not.toBe(0);
      fin(['claim', id, '--by', 'x']);
      expect(fin(['reopen', id, '--stale']).code).not.toBe(0);
      expect(fin(['reopen']).code).not.toBe(0);
    });

    it('an undateable claim is reopened and said so, never held for ever', () => {
      // parse_ts returning now() on a bad stamp would make a stale claim look
      // fresh permanently — the exact failure the lease exists to end.
      const id = fin(['add', '--routine', 'a', '--title', 'bad stamp']).stdout.trim();
      fin(['claim', id, '--by', 'x']);
      const lines = readFileSync(findingsFile, 'utf8').trim().split('\n').map(JSON.parse);
      for (const r of lines) if (r.op === 'claim' && r.id === id) r.ts = 'not a date';
      writeFileSync(findingsFile, lines.map((r) => JSON.stringify(r)).join('\n') + '\n');
      const out = fin(['reopen', '--stale']).stdout;
      expect(out).toContain('no readable timestamp');
      expect(out).toContain(`reopened ${id}`);
    });
  });
});

// ---------------------------------------------------------------------------
// The morning digest. The risk this whole feature introduces is a queue that
// quietly stops running everything, so the digest must treat silence as an
// alarm rather than as a clean sweep.
// ---------------------------------------------------------------------------
describe('morning digest', () => {
  const DIGEST = resolve(__dirname, '../scripts/morning-digest.py');
  let logDir;

  function digest(extraEnv = {}) {
    const e = {
      ...process.env,
      JOB_LOG_DIR: logDir,
      JOB_QUEUE_DIR: stateDir,
      JOB_QUEUE_SCHEDULE: schedulePath,
      FINDINGS_FILE: join(logDir, 'findings-queue.jsonl'),
      // Off by default here: most fixtures use a per-minute cron, which the
      // real 45 minute grace window would exclude entirely.
      DIGEST_GRACE_MINUTES: '0',
      ...extraEnv,
    };
    try {
      return { code: 0, out: execFileSync('python3', [DIGEST, '--no-post'], { env: e, encoding: 'utf8' }) };
    } catch (err) {
      return { code: err.status, out: (err.stdout || '') + (err.stderr || '') };
    }
  }

  beforeEach(() => {
    logDir = mkdtempSync(join(ROOT, 'logs-'));
    // A job due every minute is always inside the 26 hour window.
    writeFileSync(schedulePath, JSON.stringify({
      'always-due': { cron: '* * * * *', maxLateMinutes: 60, mode: 'wrapped' },
    }));
  });

  it('treats an empty queue log as an alarm, not as all clear', () => {
    const r = digest();
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/recorded nothing/i);
    expect(r.out).not.toMatch(/white_check_mark/);
  });

  it('flags a job that was due but left no record', () => {
    run(['acquire', 'unrelated', '--no-stale-check']);
    run(['release', 'unrelated']);
    const r = digest();
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/always-due.*no run recorded/);
  });

  it('reports a skipped job as skipped, never as worked', () => {
    writeFileSync(schedulePath, JSON.stringify({
      'always-due': { cron: FAR_CRON, maxLateMinutes: 0, mode: 'cooperative' },
    }));
    expect(run(['acquire', 'always-due']).code).toBe(3);
    const r = digest();
    expect(r.out).toMatch(/skipped/);
    expect(r.out).not.toMatch(/Worked: .*always-due/);
  });

  it('counts a job that acquired the lock as having run', () => {
    expect(run(['acquire', 'always-due', '--no-stale-check']).code).toBe(0);
    run(['release', 'always-due']);
    const r = digest();
    expect(r.out).toMatch(/Worked: .*always-due/);
    expect(r.code).toBe(0);
  });

  it('surfaces open high-severity findings and raises the alarm', () => {
    run(['acquire', 'always-due', '--no-stale-check']);
    run(['release', 'always-due']);
    execFileSync('python3', [FINDINGS, 'add', '--routine', 'drift-monitor',
      '--title', 'Dead field reference', '--severity', 'critical'],
      { env: { ...process.env, FINDINGS_FILE: join(logDir, 'findings-queue.jsonl') } });
    const r = digest();
    expect(r.out).toMatch(/Findings waiting for the fixer: 1/);
    expect(r.out).toMatch(/Dead field reference/);
    expect(r.code).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// The lock is built complete and renamed into place. An earlier version made
// the directory first and wrote the holder file second, which left a window
// where every waiter read "held by nobody" and the ownerless-lock rule could
// then block the queue for two minutes. Caught in a live five-job run.
// ---------------------------------------------------------------------------
describe('lock is never observed half-made', () => {
  it('always has a readable holder the moment it exists', { retry: 2 }, async () => {
    const lockDir = join(stateDir, 'lock');
    let sawOrphan = false;

    // ONE snapshot of the directory, never two separate existence checks.
    //
    // This watcher used to ask existsSync(lockDir) and then existsSync(holder).
    // Release renames the whole lock directory away in a single atomic step, so
    // a release landing between those two syscalls answers "the directory is
    // there" and then "the holder is not" — which is indistinguishable from a
    // half-made lock, while nothing was ever half-made. It failed approximately
    // one run in six under load and passed alone, so it read as a mystery
    // rather than a flake. Caught 28 Aug 2026 by instrumenting the watcher: at
    // the moment it flagged, the lock was already gone (stillThere:false,
    // readdir ENOENT), and a single-snapshot check saw nothing all run.
    //
    // readdirSync answers both questions at once. ENOENT means the lock is not
    // there, which is not an orphan; a listing means it really is there, and
    // only then does a missing holder.json mean what this test is looking for.
    const orphaned = () => {
      try { return !readdirSync(lockDir).includes('holder.json'); }
      catch { return false; }
    };

    const watcher = setInterval(() => { if (orphaned()) sawOrphan = true; }, 1);

    await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map((j) =>
      runAsync(['run', j, '--no-stale-check', '--timeout', '2', '--',
        'python3', '-c', 'import time; time.sleep(0.2)'])));

    clearInterval(watcher);
    expect(sawOrphan).toBe(false);

    // CONTROL. A watcher that can no longer SEE a half-made lock would pass
    // this test for ever by detecting nothing at all, which is the failure mode
    // that makes a green suite worthless. Build the exact shape the original
    // bug produced — the directory present, the holder missing — and require
    // the check to catch it.
    mkdirSync(lockDir, { recursive: true });
    expect(orphaned(), 'the orphan check stopped detecting a real half-made lock').toBe(true);
    rmSync(lockDir, { recursive: true, force: true });
    // Retryable for the same reason as the five-job test above, and with the
    // same limit: the CONTROL at the end of this test is not timing-dependent,
    // so a watcher that has gone blind still fails every attempt.
  });

  it('leaves no staging or dropped directories behind', () => {
    run(['acquire', 'tidy', '--no-stale-check']);
    run(['release', 'tidy']);
    const leftovers = readdirSync(stateDir).filter((n) => n.startsWith('.'));
    expect(leftovers).toEqual([]);
    expect(run(['status']).stdout).toMatch(/FREE/);
  });
});

// ---------------------------------------------------------------------------
// Digest edge cases that would otherwise make it cry wolf daily.
// ---------------------------------------------------------------------------
describe('digest noise control', () => {
  const DIGEST = resolve(__dirname, '../scripts/morning-digest.py');
  let logDir;

  function digest(extraEnv = {}) {
    const e = {
      ...process.env, JOB_LOG_DIR: logDir, JOB_QUEUE_DIR: stateDir,
      JOB_QUEUE_SCHEDULE: schedulePath,
      FINDINGS_FILE: join(logDir, 'findings-queue.jsonl'),
      // Off by default here: most fixtures use a per-minute cron, which the
      // real 45 minute grace window would exclude entirely.
      DIGEST_GRACE_MINUTES: '0',
      ...extraEnv,
    };
    try {
      return { code: 0, out: execFileSync('python3', [DIGEST, '--no-post'], { env: e, encoding: 'utf8' }) };
    } catch (err) {
      return { code: err.status, out: (err.stdout || '') + (err.stderr || '') };
    }
  }

  beforeEach(() => { logDir = mkdtempSync(join(ROOT, 'logs2-')); });

  it('ignores a job switched off in the scheduler', () => {
    writeFileSync(schedulePath, JSON.stringify({
      'paused-task': { cron: '* * * * *', maxLateMinutes: 60, enabled: false },
      'live-task': { cron: '* * * * *', maxLateMinutes: 60 },
    }));
    run(['acquire', 'live-task', '--no-stale-check']);
    run(['release', 'live-task']);
    const r = digest();
    expect(r.out).not.toMatch(/paused-task/);
    expect(r.out).toMatch(/live-task/);
  });

  it('does not flag a job that was only just due and may still be queued', () => {
    // Due every minute, so its last occurrence is inside the grace period.
    //
    // 'long-ago' is picked from the clock, not fixed (5 Oct 2026). It used to be
    // '0 2 * * *', so between 02:00 and 02:45 its last run sat INSIDE the 45
    // minute grace, went unflagged, and the test failed at 02:25 that morning,
    // blocking the pre-push gate and merge-pr.py for that window. 18:00 before
    // noon and 06:00 after it puts the last occurrence 6 to 18 hours back, well
    // outside the grace and inside the digest's 26 hour window, at any hour.
    const longAgoHour = new Date().getHours() < 12 ? 18 : 6;
    writeFileSync(schedulePath, JSON.stringify({
      'just-due': { cron: '* * * * *', maxLateMinutes: 600 },
      'long-ago': { cron: `0 ${longAgoHour} * * *`, maxLateMinutes: 600 },
    }));
    run(['acquire', 'other', '--no-stale-check']);
    run(['release', 'other']);
    const r = digest({ DIGEST_GRACE_MINUTES: '45' });
    expect(r.out).not.toMatch(/just-due/);
    expect(r.out).toMatch(/long-ago/);   // outside the grace window, still flagged
  });
});

// ---------------------------------------------------------------------------
// Some jobs run outside the queue on purpose (the digest, the process reaper).
// They must still be watched: a job left out of the schedule entirely is a job
// nobody notices has stopped.
// ---------------------------------------------------------------------------
describe('the real job-schedule.json', () => {
  const REAL = JSON.parse(readFileSync(resolve(__dirname, '../scripts/job-schedule.json'), 'utf8'));
  const jobs = Object.entries(REAL).filter(([k]) => !k.startsWith('_'));

  // An on-demand job (signin-pickup, 7 Oct 2026: started by the Robot sign-in app) has no clock to be
  // late against. It says so with mode "on-demand", and it is the only kind allowed no cron.
  const clocked = jobs.filter(([, c]) => c.mode !== 'on-demand');
  it('lists on-demand jobs only by name, with no cron; the sign-in pickup never queues for the lock, the merge always does', () => {
    const onDemand = jobs.filter(([, c]) => c.mode === 'on-demand');
    expect(onDemand.map(([n]) => n).sort()).toEqual(['merge-approved', 'signin-pickup']);
    for (const [name, cfg] of onDemand) {
      expect(cfg.cron, `${name} is on demand: a cron would grade it on attendance`).toBeUndefined();
    }
    // Kevin's night sign-ins must not wait behind the render (PR 1); a merge must (PR 2, review, 7 Oct 2026).
    expect(REAL['signin-pickup'].lockExempt).toBe(true);
    expect(REAL['merge-approved'].lockExempt).toBeUndefined();
    expect(REAL['merge-approved'].queueTimeoutMinutes).toBeGreaterThanOrEqual(300);
  });

  it('gives every job a parseable cron and a lateness limit', () => {
    for (const [name, cfg] of clocked) {
      expect(cfg.cron, `${name} has no cron`).toBeTruthy();
      expect(cfg.cron.split(' ')).toHaveLength(5);
      expect(typeof cfg.maxLateMinutes, `${name} has no maxLateMinutes`).toBe('number');
    }
  });

  it('resolves a last-scheduled time for every cron', () => {
    const crons = clocked.map(([, c]) => c.cron);
    const resolved = py(`[m.last_scheduled(c) is not None for c in ${JSON.stringify(crons)}]`);
    expect(resolved.every(Boolean)).toBe(true);
  });

  it('watches the jobs that deliberately bypass the queue', () => {
    // Both exist to report on or clean up after everything else, so they run
    // unqueued. Being unqueued must not mean being unwatched.
    const unqueued = jobs.filter(([, c]) => c.queued === false).map(([n]) => n);
    expect(unqueued).toContain('job-digest');
    expect(unqueued).toContain('mac-guard');
  });

  it('gives obligations more slack than sweeps', () => {
    // A nightly sweep landing mid-morning is noise. A Universal Credit check
    // Mica needs is worth sending late.
    expect(REAL['drift-monitor'].maxLateMinutes)
      .toBeLessThan(REAL['uc-check-slack-notifier'].maxLateMinutes);
    expect(REAL['monthly-rent-due-date'].maxLateMinutes).toBeGreaterThanOrEqual(1440);
  });
});

// ---------------------------------------------------------------------------
// last_scheduled originally stepped back a minute at a time over 96 hours, so
// it returned None for anything rarer than every four days. That made the
// staleness guard inert for the monthly rent job and the quarterly review, and
// hid both from the digest, which only watches jobs it can date.
// ---------------------------------------------------------------------------
describe('last_scheduled reaches back far enough', () => {
  it('dates a monthly cron from mid-month', () => {
    expect(py(`m.last_scheduled('0 6 1 * *', datetime.datetime(2026, 8, 20, 9, 0)).isoformat()`))
      .toBe('2026-08-01T06:00:00');
  });

  it('dates a quarterly cron from months later', () => {
    expect(py(`m.last_scheduled('7 9 1 1,4,7,10 *', datetime.datetime(2026, 9, 30, 9, 0)).isoformat()`))
      .toBe('2026-07-01T09:07:00');
  });

  it('crosses a year boundary', () => {
    expect(py(`m.last_scheduled('7 9 1 1,4,7,10 *', datetime.datetime(2026, 2, 3, 0, 0)).isoformat()`))
      .toBe('2026-01-01T09:07:00');
  });

  it('picks the latest occurrence on the day, not the earliest', () => {
    // Twice-daily dispatch at 07:30 and 14:30, asked at 20:00.
    expect(py(`m.last_scheduled('30 7,14 * * *', datetime.datetime(2026, 8, 6, 20, 0)).isoformat()`))
      .toBe('2026-08-06T14:30:00');
    // ...and the morning one when asked at noon.
    expect(py(`m.last_scheduled('30 7,14 * * *', datetime.datetime(2026, 8, 6, 12, 0)).isoformat()`))
      .toBe('2026-08-06T07:30:00');
  });

  it('rolls back to the previous day before the first firing', () => {
    expect(py(`m.last_scheduled('0 2 * * *', datetime.datetime(2026, 8, 6, 1, 0)).isoformat()`))
      .toBe('2026-08-05T02:00:00');
  });

  it('still honours day-of-week when walking days', () => {
    // Sunday, looking back at a Mon-Fri job: must land on Friday, not Saturday.
    expect(py(`m.last_scheduled('0 5 * * 1-5', datetime.datetime(2026, 8, 9, 9, 0)).isoformat()`))
      .toBe('2026-08-07T05:00:00');
  });
});

// ---------------------------------------------------------------------------
// Readiness. Five of the seven jobs that failed every morning were not broken:
// they fired the instant the Mac woke, before the network and Google Drive were
// up. Waiting fixes them. But waiting on a condition that never clears would
// turn a loud daily failure into a job that silently never runs, so the two
// cases have to be told apart.
// ---------------------------------------------------------------------------
describe('readiness preconditions', () => {
  const VAULT = () => join(stateDir, 'vault');

  function pyq(expr) {
    const src = `
import importlib.util, json, os, errno
spec = importlib.util.spec_from_file_location('jq', ${JSON.stringify(QUEUE)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(${expr}))
`;
    return JSON.parse(execFileSync('python3', ['-c', src], { encoding: 'utf8', env: env() }).trim());
  }

  it('reports an unresolvable host as not ready', () => {
    const [ok] = pyq(`list(m.network_ready('no-such-host.invalid', 443, 2))`);
    expect(ok).toBe(false);
  });

  it('treats a missing or empty Drive folder as not ready', () => {
    expect(pyq(`m.drive_ready(${JSON.stringify(join(stateDir, 'nope'))})[0]`)).toBe(false);
    mkdirSync(VAULT(), { recursive: true });
    expect(pyq(`m.drive_ready(${JSON.stringify(VAULT())})[0]`)).toBe(false);
  });

  it('treats a populated readable folder as ready', () => {
    mkdirSync(VAULT(), { recursive: true });
    writeFileSync(join(VAULT(), 'note.md'), 'hello');
    expect(pyq(`m.drive_ready(${JSON.stringify(VAULT())})[0]`)).toBe(true);
  });

  it('treats Errno 11 "Resource deadlock avoided" as NOT ready', () => {
    // The exact error Google Drive raises when mounted but not serving. It is
    // what took out publish-brain and compound-brain.
    mkdirSync(VAULT(), { recursive: true });
    writeFileSync(join(VAULT(), 'note.md'), 'hello');
    const src = `
import importlib.util, json, builtins, errno
spec = importlib.util.spec_from_file_location('jq', ${JSON.stringify(QUEUE)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
real = builtins.open
def boom(path, *a, **k):
    if str(path).endswith('note.md'):
        raise OSError(errno.EDEADLK, 'Resource deadlock avoided')
    return real(path, *a, **k)
builtins.open = boom
print(json.dumps(list(m.drive_ready(${JSON.stringify(VAULT())}))))
`;
    const [ok, why] = JSON.parse(execFileSync('python3', ['-c', src], { encoding: 'utf8', env: env() }).trim());
    expect(ok).toBe(false);
    expect(why).toMatch(/deadlock/i);
  });

  // Finding 20260907-daily-ops-486. The probe used to RETURN on the first plain
  // file os.listdir handed back. In "Runpreneur - Raw Video" that was a 1.6GB
  // Insta360 installer nothing reads; while it sat un-hydrated it raised EDEADLK
  // and the whole mount read as dead, so content-engine did not run on 5, 6 or
  // 7 Sep 2026. Back-tested: restoring the early `return False` fails both.
  it('keeps probing after one unreadable file and reports the mount ready', () => {
    mkdirSync(VAULT(), { recursive: true });
    // Deliberately the SMALLEST file, so size ordering puts it first and the
    // only thing that can save the probe is carrying on to the next candidate.
    writeFileSync(join(VAULT(), 'Insta360Studio.exe'), 'x');
    writeFileSync(join(VAULT(), 'founder-profile.md'), 'x'.repeat(4096));
    const src = `
import importlib.util, json, builtins, errno
spec = importlib.util.spec_from_file_location('jq', ${JSON.stringify(QUEUE)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
real = builtins.open
def boom(path, *a, **k):
    if str(path).endswith('.exe'):
        raise OSError(errno.EDEADLK, 'Resource deadlock avoided')
    return real(path, *a, **k)
builtins.open = boom
print(json.dumps(list(m.drive_ready(${JSON.stringify(VAULT())}))))
`;
    const [ok, why] = JSON.parse(execFileSync('python3', ['-c', src], { encoding: 'utf8', env: env() }).trim());
    expect(ok).toBe(true);
    expect(why).toMatch(/founder-profile\.md/);
  });

  // Finding 20260907-daily-ops-490. The 486 fix above tries every candidate —
  // but "Runpreneur - Raw Video" holds exactly ONE plain file at the top level
  // (a 366MB Insta360 installer) and fifteen directories, so the list it fell
  // back through had length one and the verdict was still that single file's.
  // Measured against the live folder on 8 Sep 2026: the old probe reported
  // "probe 1 of 1" on the .exe; the fixed one reports 25 candidates and opens a
  // small clip from a dated subfolder.
  it('descends one level when the top level offers no real choice', () => {
    mkdirSync(VAULT(), { recursive: true });
    writeFileSync(join(VAULT(), 'Insta360Studio.exe'), 'x');
    mkdirSync(join(VAULT(), '4 June 26 - 19 July 26'), { recursive: true });
    writeFileSync(join(VAULT(), '4 June 26 - 19 July 26', 'LRV_0001.lrv'), 'x'.repeat(4096));
    const src = `
import importlib.util, json, builtins, errno
spec = importlib.util.spec_from_file_location('jq', ${JSON.stringify(QUEUE)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
real = builtins.open
def boom(path, *a, **k):
    if str(path).endswith('.exe'):
        raise OSError(errno.EDEADLK, 'Resource deadlock avoided')
    return real(path, *a, **k)
builtins.open = boom
print(json.dumps(list(m.drive_ready(${JSON.stringify(VAULT())}))))
`;
    const [ok, why] = JSON.parse(execFileSync('python3', ['-c', src], { encoding: 'utf8', env: env() }).trim());
    expect(ok).toBe(true);
    expect(why, 'the fallback must come from a SUBFOLDER, not the one top-level file').toMatch(/LRV_0001\.lrv/);
  });

  it('does NOT descend when the top level already has enough candidates', () => {
    // The descent runs before every scheduled job. It must stay a cheap yes/no,
    // never a tree walk of a video archive.
    mkdirSync(VAULT(), { recursive: true });
    for (const n of ['a.md', 'b.md', 'c.md']) writeFileSync(join(VAULT(), n), 'x');
    mkdirSync(join(VAULT(), 'deep'), { recursive: true });
    writeFileSync(join(VAULT(), 'deep', 'buried.md'), 'x');
    const src = `
import importlib.util, json, os
spec = importlib.util.spec_from_file_location('jq', ${JSON.stringify(QUEUE)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
listed = []
real = os.listdir
def spy(p):
    listed.append(str(p))
    return real(p)
os.listdir = spy
ok, why = m.drive_ready(${JSON.stringify(VAULT())})
os.listdir = real
print(json.dumps([ok, listed]))
`;
    const [ok, listed] = JSON.parse(execFileSync('python3', ['-c', src], { encoding: 'utf8', env: env() }).trim());
    expect(ok).toBe(true);
    expect(listed.some((p) => p.endsWith('deep')), 'must not walk into subfolders it does not need').toBe(false);
  });

  it('only reports not ready once EVERY candidate has failed, and says how many', () => {
    mkdirSync(VAULT(), { recursive: true });
    writeFileSync(join(VAULT(), 'a.md'), 'a');
    writeFileSync(join(VAULT(), 'b.md'), 'b');
    writeFileSync(join(VAULT(), 'c.md'), 'c');
    const src = `
import importlib.util, json, builtins, errno
spec = importlib.util.spec_from_file_location('jq', ${JSON.stringify(QUEUE)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
real = builtins.open
def boom(path, *a, **k):
    if str(path).endswith('.md'):
        raise OSError(errno.EDEADLK, 'Resource deadlock avoided')
    return real(path, *a, **k)
builtins.open = boom
print(json.dumps(list(m.drive_ready(${JSON.stringify(VAULT())}))))
`;
    const [ok, why] = JSON.parse(execFileSync('python3', ['-c', src], { encoding: 'utf8', env: env() }).trim());
    expect(ok).toBe(false);
    expect(why).toMatch(/all 3 candidates unreadable/);
  });

  it('probes the smallest file first, never a multi-gigabyte placeholder', () => {
    // A yes/no readability question must not open a 1.6GB file. Records which
    // path the probe actually opened.
    mkdirSync(VAULT(), { recursive: true });
    writeFileSync(join(VAULT(), 'huge.exe'), 'x'.repeat(200000));
    writeFileSync(join(VAULT(), 'tiny.md'), 'x');
    const src = `
import importlib.util, json, builtins
spec = importlib.util.spec_from_file_location('jq', ${JSON.stringify(QUEUE)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
opened = []
real = builtins.open
def spy(path, *a, **k):
    opened.append(str(path))
    return real(path, *a, **k)
builtins.open = spy
ok, why = m.drive_ready(${JSON.stringify(VAULT())})
builtins.open = real
print(json.dumps([ok, opened]))
`;
    const [ok, opened] = JSON.parse(execFileSync('python3', ['-c', src], { encoding: 'utf8', env: env() }).trim());
    expect(ok).toBe(true);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/tiny\.md$/);
  });

  it('does NOT defer on a permission error, which waiting never fixes', () => {
    // A process without the macOS privacy grant for CloudStorage gets EPERM no
    // matter how long it waits. Deferring would turn a loud failure silent.
    mkdirSync(VAULT(), { recursive: true });
    const f = join(VAULT(), 'locked.md');
    writeFileSync(f, 'x');
    chmodSync(f, 0o000);
    const [ok, why] = pyq(`list(m.drive_ready(${JSON.stringify(VAULT())}))`);
    chmodSync(f, 0o644);
    expect(ok).toBe(true);
    expect(why).toMatch(/cannot probe/i);
  });

  it('rejects an unknown precondition rather than ignoring it', () => {
    expect(pyq(`list(m.preconditions_met({'needs': ['telepathy']}))`)[0]).toBe(false);
  });

  it('defers with exit 69 and never takes the lock when not ready', () => {
    writeFileSync(schedulePath, JSON.stringify({
      'needs-net': {
        cron: '* * * * *', maxLateMinutes: 600,
        needs: [{ drive: join(stateDir, 'missing-vault') }],
      },
    }));
    const r = run(['acquire', 'needs-net', '--ready-wait', '0']);
    expect(r.code).toBe(69);
    expect(run(['status']).stdout).toMatch(/FREE/);
    const ev = events().at(-1);
    expect(ev.state).toBe('deferred-not-ready');
    expect(events().some((e) => e.state === 'acquired')).toBe(false);
  });

  it('runs normally when the job declares no preconditions', () => {
    expect(run(['acquire', 'plain-job', '--no-stale-check']).code).toBe(0);
    run(['release', 'plain-job']);
  });
});

// ---------------------------------------------------------------------------
// A precondition checked before the queue wait is evidence about THEN.
//
// Preconditions are deliberately checked BEFORE the lock, so a job waiting for
// the network does not hold the queue shut. The gap that leaves: the wait is
// unbounded, and on this Mac the thing that CAUSES a long wait is sleep, which
// is also the thing that kills the network.
//
// 27 Aug 2026: handback-poll queued at 08:30 with the network up, waited 43
// minutes while the Mac slept, took the lock the instant it woke, and died on
// DNS ("nodename nor servname provided"). job-status.jsonl carries the same
// shape for compound-brain (x2), publish-brain, masterplan-sync and
// daily-ops-guard. Each one is a false alarm, and a false alarm repeated is how
// an alarm channel stops being read.
// ---------------------------------------------------------------------------
describe('a precondition can lapse during the queue wait', () => {
  const VAULT = () => join(stateDir, 'lapsing-vault');

  /** Schedule with one blocker and one job whose readiness we can revoke. */
  function scheduleWithVault() {
    writeFileSync(schedulePath, JSON.stringify({
      blocker: { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped' },
      waiter: {
        cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped',
        needs: [{ drive: VAULT() }],
      },
    }));
    mkdirSync(VAULT(), { recursive: true });
    writeFileSync(join(VAULT(), 'note.md'), 'ready at queue time');
  }

  /** Re-check after 1s of waiting, and give the machine 0 min to recover. */
  const FAST = { JOB_QUEUE_RECHECK_AFTER: '1', JOB_QUEUE_POST_LOCK_WAIT: '0' };

  it('DEFERS instead of failing when readiness lapsed while it queued', async () => {
    scheduleWithVault();
    expect(run(['acquire', 'blocker', '--no-stale-check']).code).toBe(0);

    const waiter = runAsync(['acquire', 'waiter', '--no-stale-check'], { env: FAST });
    await new Promise((r) => setTimeout(r, 1500));

    // The machine changes under it, exactly as sleep does to the network.
    rmSync(VAULT(), { recursive: true, force: true });
    run(['release', 'blocker']);

    const r = await waiter;
    expect(r.code).toBe(69);                       // EX_NOTREADY, not a traceback
    expect(events().some((e) => e.state === 'deferred-stale-precondition')).toBe(true);
  });

  it('does not leave the queue shut behind it', async () => {
    scheduleWithVault();
    expect(run(['acquire', 'blocker', '--no-stale-check']).code).toBe(0);
    const waiter = runAsync(['acquire', 'waiter', '--no-stale-check'], { env: FAST });
    await new Promise((r) => setTimeout(r, 1500));
    rmSync(VAULT(), { recursive: true, force: true });
    run(['release', 'blocker']);
    await waiter;

    // Deferring happens AFTER the lock is taken, so a missing release would
    // hold the queue until the lease lapsed.
    expect(run(['status']).stdout).toMatch(/FREE/);
  });

  it('BACK-TEST: without the re-check it acquires on a machine that is not ready', async () => {
    // Same scenario, re-check pushed out of reach. This is the old behaviour,
    // and it is what handed the job a dead network to run against.
    scheduleWithVault();
    expect(run(['acquire', 'blocker', '--no-stale-check']).code).toBe(0);
    const waiter = runAsync(['acquire', 'waiter', '--no-stale-check'],
      { env: { JOB_QUEUE_RECHECK_AFTER: '99999', JOB_QUEUE_POST_LOCK_WAIT: '0' } });
    await new Promise((r) => setTimeout(r, 1500));
    rmSync(VAULT(), { recursive: true, force: true });
    run(['release', 'blocker']);

    const r = await waiter;
    expect(r.code).toBe(0);
    expect(events().some((e) => e.state === 'acquired' && e.job === 'waiter')).toBe(true);
    run(['release', 'waiter']);
  });

  it('proceeds when readiness survived the wait', async () => {
    // The re-check must not turn a healthy long wait into a deferral.
    scheduleWithVault();
    expect(run(['acquire', 'blocker', '--no-stale-check']).code).toBe(0);
    const waiter = runAsync(['acquire', 'waiter', '--no-stale-check'], { env: FAST });
    await new Promise((r) => setTimeout(r, 1500));
    run(['release', 'blocker']);            // vault left in place

    const r = await waiter;
    expect(r.code).toBe(0);
    run(['release', 'waiter']);
  });

  it('leaves a job with no preconditions alone, however long it waited', async () => {
    writeFileSync(schedulePath, JSON.stringify({
      blocker: { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped' },
      waiter: { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped' },
    }));
    expect(run(['acquire', 'blocker', '--no-stale-check']).code).toBe(0);
    const waiter = runAsync(['acquire', 'waiter', '--no-stale-check'], { env: FAST });
    await new Promise((r) => setTimeout(r, 1500));
    run(['release', 'blocker']);

    expect((await waiter).code).toBe(0);
    expect(events().some((e) => e.state === 'deferred-stale-precondition')).toBe(false);
    run(['release', 'waiter']);
  });

  it('does not re-probe after a short wait', () => {
    // The common case must keep its behaviour and its latency. Threshold left
    // at the 60s default: this job takes the lock immediately.
    scheduleWithVault();
    const r = run(['acquire', 'waiter', '--no-stale-check']);
    expect(r.code).toBe(0);
    expect(events().some((e) => e.state === 'waiting-for-ready')).toBe(false);
    run(['release', 'waiter']);
  });
});

// ---------------------------------------------------------------------------
// Queue capacity. A job that waits less time than a routine takes to run does
// not get serialised, it gets dropped.
// ---------------------------------------------------------------------------
describe('waiting longer than the work takes', () => {
  it('waits at least two hours by default', () => {
    // Observed 7 Aug 2026: queue-fixer held the lock 30+ minutes on its first
    // run and three jobs behind it gave up without ever running.
    const src = readFileSync(QUEUE, 'utf8');
    const m = src.match(/^DEFAULT_TIMEOUT_MIN\s*=\s*(\d+)/m);
    expect(m, 'DEFAULT_TIMEOUT_MIN not found').toBeTruthy();
    expect(Number(m[1])).toBeGreaterThanOrEqual(120);
  });

  it('still waits longer than the default lease, so a holder cannot outlast the queue', () => {
    const src = readFileSync(QUEUE, 'utf8');
    const timeout = Number(src.match(/^DEFAULT_TIMEOUT_MIN\s*=\s*(\d+)/m)[1]);
    const lease = Number(src.match(/^DEFAULT_LEASE_MIN\s*=\s*(\d+)/m)[1]);
    // If the wait were shorter than the lease, a single stuck holder would
    // time out everything behind it before its own lock even expired.
    expect(timeout).toBeGreaterThan(lease);
  });

  it('records a timeout as a timeout, never as a success', () => {
    expect(run(['acquire', 'holder', '--no-stale-check', '--lease', '10']).code).toBe(0);
    const r = run(['acquire', 'loser', '--no-stale-check', '--timeout', '0.02']);
    expect(r.code).toBe(75);
    const ev = events().filter((e) => e.job === 'loser');
    expect(ev.some((e) => e.state === 'queue-timeout')).toBe(true);
    expect(ev.some((e) => e.state === 'acquired')).toBe(false);
    run(['release', 'holder']);
  });
});

// ---------------------------------------------------------------------------
// The Mac sleeping mid-job is the failure that broke the queue. A suspended
// process is still ALIVE, so kill -0 passes and the lock stays held for the
// whole lease. drift-monitor held it 4h54m asleep on 8 Aug 2026 and everything
// behind it was skipped for lateness. The fix is a heartbeat, which a suspended
// process cannot fake.
// ---------------------------------------------------------------------------
describe('a sleeping job cannot hold the lock', () => {
  const src = () => readFileSync(QUEUE, 'utf8');

  it('gives wrapped jobs a short lease, not the long cooperative one', () => {
    const wrapped = Number(src().match(/^WRAPPED_LEASE_MIN\s*=\s*(\d+)/m)[1]);
    const coop = Number(src().match(/^DEFAULT_LEASE_MIN\s*=\s*(\d+)/m)[1]);
    expect(wrapped).toBeLessThan(coop);
    expect(wrapped).toBeLessThanOrEqual(10);
  });

  it('beats more often than the lease expires, or the lock drops mid-run', () => {
    // The interval is env-overridable for tests, so read the DEFAULT out of the
    // fallback rather than the literal.
    const m = src().match(/^HEARTBEAT_SECONDS\s*=.*?"(\d+(?:\.\d+)?)"\s*\)/m)
           || src().match(/^HEARTBEAT_SECONDS\s*=\s*(\d+)/m);
    expect(m, 'HEARTBEAT_SECONDS default not found').toBeTruthy();
    const beat = Number(m[1]);
    const lease = Number(src().match(/^WRAPPED_LEASE_MIN\s*=\s*(\d+)/m)[1]) * 60;
    // Needs real headroom: one missed beat must not free a live job's lock.
    expect(beat * 2).toBeLessThan(lease);
  });

  it('keeps the lease alive across a job that runs LONGER than its lease', async () => {
    // The job must outlive the lease or this proves nothing. 3s lease, 6s job,
    // beating every 0.5s: without the heartbeat the lease lapses at 3s and a
    // waiting job steals the lock mid-run.
    const slow = runAsync(['run', 'slow', '--no-stale-check', '--lease', '0.05',
      '--', 'python3', '-c', 'import time; time.sleep(6)'],
      { env: { JOB_QUEUE_HEARTBEAT: '0.5' } });
    await new Promise((r) => setTimeout(r, 4000));   // past the un-beaten expiry
    const stolen = run(['acquire', 'thief', '--no-stale-check', '--timeout', '0.02']);
    expect(stolen.code, 'the lease lapsed mid-run — heartbeat is not working').toBe(75);
    expect((await slow).code).toBe(0);
    expect(events().some((e) => e.state === 'lock-broken' && e.job === 'slow')).toBe(false);
  });

  it('lets the lease lapse when the heartbeat stops, which is what sleep does', async () => {
    // Same setup, heartbeat disabled: the lock MUST become stealable. This is
    // the back-test — without it the case above could pass for the wrong reason.
    //
    // TIGHTENED 9 Sep 2026 with the lease-grace fix (finding 458). The child used
    // to sleep 6s while the test waited 4s, so the lock could equally be free
    // because the holder had FINISHED — and after the grace landed, that is
    // exactly why it still passed. A back-test that passes for the wrong reason
    // is worse than no back-test. The child now outlives the whole observation
    // window, so the only way the lock frees is the lease.
    const slow = runAsync(['run', 'frozen', '--no-stale-check', '--lease', '0.05',
      '--', 'python3', '-c', 'import time; time.sleep(30)'],
      { env: { JOB_QUEUE_HEARTBEAT: '600' } });
    await new Promise((r) => setTimeout(r, 4000));

    // Inside the grace, a holder we can SEE is alive keeps the lock (finding 458:
    // this is where a live render used to be killed by a starved heartbeat).
    expect(run(['acquire', 'nextday', '--no-stale-check', '--timeout', '0.05']).code).toBe(75);

    // Past the grace — which is what a sleeping Mac looks like — it must go.
    const stolen = run(['acquire', 'nextday', '--no-stale-check', '--timeout', '0.05'],
      { env: { JOB_QUEUE_ALIVE_GRACE: '0' } });
    expect(stolen.code, 'a dead holder still blocked the queue').toBe(0);
    run(['release', 'nextday']);
    await slow;
  });

  it('stops beating when the job ends, so the lock does not linger', () => {
    run(['run', 'quick', '--no-stale-check', '--', 'python3', '-c', 'pass']);
    expect(run(['status']).stdout).toMatch(/FREE/);
  });

  // -------------------------------------------------------------------------
  // Losing the lease was ADVISORY, which is the same as not having one.
  //
  // Finding 20260809-drift-028: the heartbeat thread noticed the lock was gone
  // and simply returned. The job carried on to completion, writing alongside
  // whoever now held the queue, and `heartbeat` reported the loss as exit 64 —
  // a usage error, indistinguishable from a typo in the arguments. Nothing
  // failed, nothing alarmed, and two writers is precisely what the queue exists
  // to prevent.
  // -------------------------------------------------------------------------

  it('kills a wrapped job whose lock was broken mid-run', async () => {
    const marker = join(stateDir, 'completed.txt');
    const body = `import time; time.sleep(8); open(${JSON.stringify(marker)}, 'w').write('done')`;
    const job = runAsync(['run', 'evicted', '--no-stale-check', '--lease', '5',
      '--', 'python3', '-c', body], { env: { JOB_QUEUE_HEARTBEAT: '0.3' } });

    // Somebody else takes the lock out from under it. Writing the holder file
    // directly is what a broken lock looks like from this process's side.
    await new Promise((r) => setTimeout(r, 1200));
    writeFileSync(join(stateDir, 'lock', 'holder.json'), JSON.stringify({
      job: 'thief', mode: 'wrapped', acquired_at: Date.now() / 1000,
      lease_until: Date.now() / 1000 + 3600,
    }));

    const r = await job;
    expect(r.code, 'a job that lost its lock still reported success').toBe(70);
    expect(existsSync(marker), 'the evicted job ran to completion anyway').toBe(false);
    expect(events().some((e) => e.state === 'lease-lost' && e.job === 'evicted'),
      'losing the lock was never recorded').toBe(true);
  });

  // -------------------------------------------------------------------------
  // 2 Sep 2026, task-manager 13:00 slot. The heartbeat rewrote holder.json with
  // open(path, "w") — truncate, then write. inbound-triage, polling every two
  // seconds, read the file in the gap, decoded nothing, and break_stale_lock
  // judged the lock ownerless: its age gate keyed on the lock DIRECTORY's
  // mtime (fixed at acquire time), so a live 15-minute-old lock read as 903s
  // of debris. The thief acquired, the heartbeat saw a foreign holder and
  // SIGKILLed a run that had done nothing wrong. No score, no report, no
  // done line, no alarm. Same shape on 27 Aug (prospecting, "lock is not held
  // by anyone": lapsed through sleep, nobody had taken it, run killed anyway).
  // -------------------------------------------------------------------------

  it('holder rewrites never expose a live lock: an unreadable-but-fresh holder is not debris', () => {
    run(['acquire', 'beating', '--no-stale-check', '--lease', '30']);
    const lockDir = join(stateDir, 'lock');
    const holderFile = join(lockDir, 'holder.json');
    // The directory stamp is old (the lock was taken long ago)...
    const old = new Date(Date.now() - 20 * 60 * 1000);
    utimesSync(lockDir, old, old);
    // ...and the holder file is what a reader sees mid-rewrite: empty, but
    // stamped NOW because a heartbeat just touched it.
    writeFileSync(holderFile, '');
    const thief = run(['acquire', 'thief', '--no-stale-check', '--timeout', '0.02']);
    expect(thief.code, 'a live lock was stolen because one read of its holder flickered').toBe(75);
    expect(events().some((e) => e.state === 'lock-broken')).toBe(false);
    rmSync(lockDir, { recursive: true, force: true });
  });

  it('an unreadable holder older than a whole lease IS debris and is cleared', () => {
    run(['acquire', 'crashed', '--no-stale-check', '--lease', '30']);
    const lockDir = join(stateDir, 'lock');
    const holderFile = join(lockDir, 'holder.json');
    writeFileSync(holderFile, '');
    const old = new Date(Date.now() - 20 * 60 * 1000);
    utimesSync(holderFile, old, old);
    utimesSync(lockDir, old, old);
    const next = run(['acquire', 'nextday', '--no-stale-check', '--timeout', '0.05']);
    expect(next.code, 'genuine debris blocked the queue').toBe(0);
    expect(events().some((e) => e.state === 'lock-broken' && /unreadable/.test(e.reason))).toBe(true);
    run(['release', 'nextday']);
  });

  it('writes the holder file atomically — no truncate-then-write anywhere', () => {
    const body = src();
    // write_holder takes the lane's lock directory since 15 Oct 2026 (the guest
    // lane); `path` is HOLDER_FILE for the queue lock.
    expect(body).toMatch(/os\.replace\(tmp, path\)/);
    expect(body).toMatch(/return HOLDER_FILE if lock_dir == LOCK_DIR/);
    // The one legitimate direct write is inside the staging directory that
    // try_take_lock renames into place whole. Nothing may open the LIVE
    // holder path for writing.
    expect(body).not.toMatch(/open\(HOLDER_FILE,\s*["']w["']\)/);
  });

  it('re-takes a lapsed lock nobody claimed instead of killing the run', async () => {
    const marker = join(stateDir, 'retaken-done.txt');
    const go = join(stateDir, 'retaken-go.txt');
    // The child waits for the test's go, not a fixed 3 s that starts before the lock is
    // even gone; 40 s caps it so a broken test never hangs the gate.
    const body = `import os, time
deadline = time.time() + 40
while not os.path.exists(${JSON.stringify(go)}) and time.time() < deadline:
    time.sleep(0.05)
open(${JSON.stringify(marker)}, 'w').write('done')`;
    const job = runAsync(['run', 'sleeper', '--no-stale-check', '--lease', '5',
      '--', 'python3', '-c', body], { env: { JOB_QUEUE_HEARTBEAT: '0.3' } });
    let r;
    try {
      // The lock lapses and is cleared as debris while the job runs, but no
      // other job takes it: there is nobody to collide with. Only once the job
      // really holds it (python start-up can pass a second under load).
      const holder = join(stateDir, 'lock', 'holder.json');
      await waitFor(() => existsSync(holder) && JSON.parse(readFileSync(holder, 'utf8')).job === 'sleeper',
        'the job to take the lock');
      rmSync(join(stateDir, 'lock'), { recursive: true, force: true });
      await waitFor(() => events().some((e) => e.state === 'lock-retaken' && e.job === 'sleeper'),
        'the heartbeat to re-take the lock');
    } finally {
      writeFileSync(go, 'go');
      r = await job;
    }
    expect(r.code, 'a run nobody displaced was killed').toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(events().some((e) => e.state === 'lock-retaken' && e.job === 'sleeper')).toBe(true);
    expect(events().some((e) => e.state === 'lease-lost' && e.job === 'sleeper')).toBe(false);
  });

  // Finding 20260904-content-engine-459. proc.terminate() signalled the
  // immediate child only — the wrapper shell. Everything it had spawned (the
  // Claude agent, an ffmpeg render) survived and kept writing with no lock at
  // all, which is the exact collision this file exists to prevent, arriving
  // through the door marked "stopped".
  //
  // Deliberately NOT tested by spawning a real runaway tree: a test that can
  // orphan a process is a test that can take the pre-push gate down with it,
  // and a red gate for an unrelated reason is what teaches people to reach for
  // SKIP_SYNC_TESTS=1.
  it('gives the child its own process group so the whole tree is killable', () => {
    const src = readFileSync(QUEUE, 'utf8');
    expect(src, 'Popen must start a new session, or killpg has no group to hit')
      .toContain('subprocess.Popen(cmd, start_new_session=True)');
  });

  it('stop_child signals the GROUP, and TERM before KILL', () => {
    const src = readFileSync(QUEUE, 'utf8');
    const body = src.match(/def stop_child\(reason\):([\s\S]*?)\n    def /)[1];
    expect(body).toContain('signal_group(signal.SIGTERM)');
    expect(body).toContain('signal_group(signal.SIGKILL)');
    expect(body, 'a bare terminate() only reaches the wrapper')
      .not.toContain('proc.terminate()');
    // TERM must come first, or a wrapper never writes its done line.
    expect(body.indexOf('signal_group(signal.SIGTERM)'))
      .toBeLessThan(body.indexOf('signal_group(signal.SIGKILL)'));
  });

  it('the interrupt handler passes the signal on to the child', () => {
    // With its own session the child no longer receives the terminal signal by
    // itself, so a handler that only released the lock would orphan the work.
    const src = readFileSync(QUEUE, 'utf8');
    const body = src.match(/def _passthrough\(signum, _frame\):([\s\S]*?)\n\n/)[1];
    expect(body).toContain('signal_group(signal.SIGTERM)');
    expect(body).toContain('release(job');
  });

  it('signal_group falls back to the single child rather than signalling nothing', () => {
    // If start_new_session ever fails, killpg raises and the old behaviour must
    // still happen — half a kill beats none.
    const src = readFileSync(QUEUE, 'utf8');
    const body = src.match(/def signal_group\(sig\):([\s\S]*?)\n    def /)[1];
    expect(body).toContain('os.killpg(os.getpgid(proc.pid), sig)');
    expect(body).toContain('proc.send_signal(sig)');
  });

  it('stops a displaced child with TERM first, so its wrapper can write a done line', async () => {
    const marker = join(stateDir, 'term-seen.txt');
    const body = `import signal, sys, time
def bye(*a):
    open(${JSON.stringify(marker)}, 'w').write('term')
    sys.exit(143)
signal.signal(signal.SIGTERM, bye)
time.sleep(8)`;
    const job = runAsync(['run', 'displaced', '--no-stale-check', '--lease', '5',
      '--', 'python3', '-c', body], { env: { JOB_QUEUE_HEARTBEAT: '0.3' } });
    await new Promise((r) => setTimeout(r, 1200));
    writeFileSync(join(stateDir, 'lock', 'holder.json'), JSON.stringify({
      job: 'thief', mode: 'wrapped', acquired_at: Date.now() / 1000,
      lease_until: Date.now() / 1000 + 3600,
    }));
    const r = await job;
    expect(r.code).toBe(70);
    expect(existsSync(marker), 'the child was SIGKILLed before it could record its own death').toBe(true);
    rmSync(join(stateDir, 'lock'), { recursive: true, force: true });
  });

  // Finding 20260911-daily-ops-phase-2-522. A headless `claude -p` tool call
  // hung inside inbound-triage on 10-11 Sep 2026. The wrapper's heartbeat kept
  // renewing the lease, so the lease never lapsed and the queue was held for 14
  // hours: a live, beating, never-finishing job had no ceiling at all.
  it('stops a job that runs past its ceiling, TERM first, and frees the queue', async () => {
    const marker = join(stateDir, 'ceiling-term.txt');
    const body = `import signal, sys, time
def bye(*a):
    open(${JSON.stringify(marker)}, 'w').write('term')
    sys.exit(143)
signal.signal(signal.SIGTERM, bye)
time.sleep(40)`;
    const started = Date.now();
    const r = await runAsync(['run', 'hung', '--no-stale-check', '--', 'python3', '-c', body],
      { env: { JOB_QUEUE_MAX_RUNTIME_MIN: '0.03', JOB_QUEUE_HEARTBEAT: '0.3' } });
    expect(r.code, 'a run stopped at its ceiling must say so with 124').toBe(124);
    expect(r.stderr).toMatch(/MAX RUNTIME: hung/);
    expect(Date.now() - started, 'the ceiling did not fire; the child slept its full 40 s').toBeLessThan(30000);
    expect(existsSync(marker), 'the child was killed before it could write its done line').toBe(true);
    expect(run(['status']).stdout).toMatch(/FREE/);
    const events = readFileSync(join(stateDir, 'queue-events.jsonl'), 'utf8');
    expect(events).toMatch(/"max-runtime"/);
  });

  it('a child that ignores TERM still dies by KILL after the grace', async () => {
    const body = `import signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
time.sleep(40)`;
    const started = Date.now();
    const r = await runAsync(['run', 'stubborn', '--no-stale-check', '--', 'python3', '-c', body],
      { env: { JOB_QUEUE_MAX_RUNTIME_MIN: '0.02', JOB_QUEUE_STOP_GRACE: '0.5' } });
    expect(r.code).toBe(124);
    expect(Date.now() - started).toBeLessThan(30000);
    expect(run(['status']).stdout).toMatch(/FREE/);
  });

  it("a job's own maxRuntimeMinutes in the schedule wins over the default", async () => {
    const sched = JSON.parse(readFileSync(schedulePath, 'utf8'));
    sched['short-leash'] = { cron: '0 2 * * *', maxLateMinutes: 60, mode: 'wrapped', maxRuntimeMinutes: 0.02 };
    writeFileSync(schedulePath, JSON.stringify(sched));
    const r = await runAsync(['run', 'short-leash', '--no-stale-check', '--', 'python3', '-c', 'import time; time.sleep(40)'],
      { env: { JOB_QUEUE_MAX_RUNTIME_MIN: '480' } });
    expect(r.code).toBe(124);
  });

  // Finding 20260922-daily-ops-564. compound-brain's claude -p went idle at
  // 00:33 on 22 Sep 2026 (1 s of CPU in 6.5 h) while its heartbeat renewed the
  // lease, so it held the queue past 07:00 with ceo-agent waiting behind it. It
  // had no ceiling of its own and inherited the 8-hour default. Driven through
  // the real max_runtime_minutes() against the REAL schedule file; the control
  // proves a job without its own ceiling still reads the default, so a renamed
  // key cannot pass by returning the same number for everything.
  it('the brain jobs carry a one-hour ceiling of their own, not the 8-hour default', () => {
    const code = [
      'import importlib.util, json, sys',
      `spec = importlib.util.spec_from_file_location("q", ${JSON.stringify(QUEUE)})`,
      'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
      'print(json.dumps({j: m.max_runtime_minutes(j) for j in sys.argv[1:]}))',
    ].join('\n');
    const jobs = ['feed-brain', 'compound-brain', 'publish-brain', 'ceo-agent'];
    const e = { ...process.env, JOB_QUEUE_MAX_RUNTIME_MIN: '480' };
    delete e.JOB_QUEUE_SCHEDULE;
    const got = JSON.parse(execFileSync('python3', ['-c', code, ...jobs], { encoding: 'utf8', env: e }));
    for (const j of ['feed-brain', 'compound-brain', 'publish-brain']) {
      expect(got[j], `${j} has no ceiling of its own`).toBeGreaterThan(0);
      expect(got[j], `${j} ceiling is not below the default`).toBeLessThanOrEqual(60);
    }
    expect(got['ceo-agent'], 'control: a job without its own ceiling reads the default').toBe(480);
  });

  // 29 Sep 2026: launchd starts every job with macOS's dataless-file policy OFF (1), so a job
  // could not open a Drive folder this Mac had not opened lately: content-engine skipped the
  // night of 28 Sep and 2074/2075 went out with no socials, blog or podcast. The queue turns the
  // policy ON (2) for the job and everything it starts.
  it.runIf(process.platform === 'darwin')('a wrapped job and its children can open Drive placeholders (dataless policy ON)', () => {
    const probe = 'import ctypes; print("POLICY", ctypes.CDLL(None).getiopolicy_np(3, 0))';
    // Start the way launchd does: policy OFF, then exec the real command.
    const launch = 'import ctypes, os, sys; ctypes.CDLL(None).setiopolicy_np(3, 0, 1); os.execv(sys.executable, [sys.executable] + sys.argv[1:])';
    const control = execFileSync('python3', ['-c', launch, '-c', probe], { encoding: 'utf8' });
    expect(control, 'control: the launch wrapper really starts with the policy OFF').toContain('POLICY 1');
    const out = execFileSync('python3', ['-c', launch, QUEUE, 'run', 'quick', '--no-stale-check', '--',
      'bash', '-c', `python3 -c '${probe}'`], { env: env(), encoding: 'utf8', timeout: 60000 });
    expect(out).toContain('POLICY 2');
  });

  // With placeholders allowed, listing a cold Drive folder and opening a cold file both wait on
  // Drive, and a Drive that has stopped serving can hold either. The probe gives up and reads
  // "not ready"; it never hangs the queue (the post-lock re-check runs while the lock is held).
  it('the Drive probe gives up on a listing or a read that does not come back, instead of hanging the queue', () => {
    const dir = mkdtempSync(join(ROOT, 'drive-'));
    for (const n of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(dir, n), 'x');
    const code = `
import importlib.util, json, os, sys, time
spec = importlib.util.spec_from_file_location("jq", ${JSON.stringify(QUEUE)})
jq = importlib.util.module_from_spec(spec); spec.loader.exec_module(jq)
out = {"healthy": jq.drive_ready(sys.argv[1])[0]}
jq.DRIVE_PROBE_SECONDS = 0.5
real_open, real_listdir = open, os.listdir
jq.open = lambda *a, **k: (time.sleep(4), real_open(*a, **k))[1]
t = time.time(); r = jq.drive_ready(sys.argv[1]); out["read"] = [r[0], r[1], time.time() - t]
jq.open = real_open
os.listdir = lambda *a: (time.sleep(4), real_listdir(*a))[1]
t = time.time(); r = jq.drive_ready(sys.argv[1]); out["listing"] = [r[0], r[1], time.time() - t]
print(json.dumps(out))`;
    const got = JSON.parse(execFileSync('python3', ['-c', code, dir], { encoding: 'utf8', timeout: 60000 }));
    expect(got.healthy, 'control: a folder that reads is ready').toBe(true);
    for (const k of ['read', 'listing']) {
      expect(got[k][0], `${k} stall reads not ready`).toBe(false);
      expect(got[k][1]).toMatch(/did not answer/);
      expect(got[k][2], `${k} stall is cut short`).toBeLessThan(2);
    }
  });

  it('a job that finishes inside its ceiling is untouched', () => {
    const r = run(['run', 'quick', '--no-stale-check', '--', 'python3', '-c', 'print("ok")'],
      { env: { JOB_QUEUE_MAX_RUNTIME_MIN: '0.5' } });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('ok');
  });

  it('heartbeat reports a lost lock with its own exit code, not a usage error', () => {
    run(['acquire', 'holder-a', '--no-stale-check', '--lease', '30']);
    // 70, never 64: a caller that reads 64 as "I passed bad arguments" carries on.
    expect(run(['heartbeat', 'holder-b']).code).toBe(70);
    expect(run(['release', 'holder-a']).code).toBe(0);
  });

  it('assert-held passes while held and fails once the lock has gone', () => {
    run(['acquire', 'phased', '--no-stale-check', '--lease', '30']);
    expect(run(['assert-held', 'phased']).code).toBe(0);
    run(['release', 'phased']);
    const r = run(['assert-held', 'phased']);
    expect(r.code).toBe(70);
    expect(r.stdout).toMatch(/LOST LOCK/);
  });

  it('assert-held fails on an expired lease even while the lock still sits there', () => {
    // The lease is the promise. A holder that outlived it must not be told it is
    // fine merely because nothing has come along to reclaim the lock yet.
    run(['acquire', 'overrun', '--no-stale-check', '--lease', '30']);
    const holderFile = join(stateDir, 'lock', 'holder.json');
    const h = JSON.parse(readFileSync(holderFile, 'utf8'));
    h.lease_until = Date.now() / 1000 - 60;
    writeFileSync(holderFile, JSON.stringify(h));
    expect(run(['assert-held', 'overrun']).code).toBe(70);
    run(['release', 'overrun']);
  });
});

// ---------------------------------------------------------------------------
// One routine, not fourteen.
// ---------------------------------------------------------------------------
describe('the consolidated schedule', () => {
  const REAL = JSON.parse(readFileSync(resolve(__dirname, '../scripts/job-schedule.json'), 'utf8'));

  it('has daily-ops, unqueued and never skipped for lateness', () => {
    const d = REAL['daily-ops'];
    expect(d, 'daily-ops missing from the schedule').toBeTruthy();
    // It IS the daily run. Skipping it means nothing happens at all.
    expect(d.maxLateMinutes).toBeGreaterThanOrEqual(1440);
    // It runs for an hour or more; holding the lock would block the shell jobs.
    expect(d.queued).toBe(false);
  });

  it('leaves exactly three Claude routines enabled: the daily run and the two build slots', () => {
    // The build slot was daily-ops phase 6 until 2 Dec 2026. As the last phase of a long run it never
    // started on 5 of 12 mornings, so it is its own routine at 10:50 (Kevin's "Own slot", 20 Nov 2026).
    // The 15:30 afternoon slot is Kevin's capacity decision of 4 Dec 2026 (throughput fix 3). A fourth
    // enabled Claude routine is still a capacity decision, not a config edit: it fails here.
    const claude = Object.entries(REAL)
      .filter(([k, v]) => !k.startsWith('_') && v.mode === 'cooperative' && v.enabled !== false)
      .map(([k]) => k);
    expect(claude.sort()).toEqual(['build-slot', 'build-slot-afternoon', 'daily-ops']);
  });

  it('keeps the absorbed routines listed, so the digest does not cry wolf', () => {
    // A job deleted from this file is a job nobody notices has stopped. They
    // stay listed with enabled:false instead.
    for (const j of ['drift-monitor', 'prod-e2e-sweep', 'ceo-huddle', 'queue-fixer']) {
      expect(REAL[j], `${j} dropped from the schedule`).toBeTruthy();
      expect(REAL[j].enabled).toBe(false);
    }
  });

  it('still queues the short shell jobs', () => {
    const wrapped = Object.entries(REAL)
      .filter(([k, v]) => !k.startsWith('_') && v.mode === 'wrapped' && v.queued !== false);
    expect(wrapped.length).toBeGreaterThan(5);
  });
});

// ---------------------------------------------------------------------------
// A KILLED RUN MUST NOT BE LOGGED AS "completed".
//
// Finding 20260904-daily-ops-phase2-444. On 3 Sep 2026 the inbound-triage
// 13:00 slot was SIGTERMed 2h37m in. The queue log recorded:
//
//   {"job":"inbound-triage","state":"finished","exit":143}
//   {"job":"inbound-triage","state":"released","held_seconds":9396.2,
//    "outcome":"completed"}
//
// "completed" next to an exit of 143. The queue log is the only durable record
// of what ran, and daily-ops reads it, so the day's evidence said the slot had
// finished normally while no mail had been triaged for 22 hours.
//
// (Those two events are also how we know the QUEUE did not send the TERM: the
// heartbeat's kill path emits `lease-lost`, returns EX_LOSTLOCK rather than the
// child's code, and deliberately skips the release. Neither appears, so the
// 2 Sep lock fix held and the signal came from outside job-queue.py.)
// ---------------------------------------------------------------------------
describe('the queue log names how a run actually ended', () => {
  it('reads both signal conventions — Popen returns -N, a shell reports 128+N', () => {
    // The 3 Sep case arrived as a PLAIN 143, because the direct child is a
    // bash wrapper reporting its own child's death. Reading only the negative
    // form would have missed the exact case this exists for.
    expect(py('m.signal_of(143)')).toBe('SIGTERM');
    expect(py('m.signal_of(137)')).toBe('SIGKILL');
    expect(py('m.signal_of(-15)')).toBe('SIGTERM');
    expect(py('m.signal_of(-9)')).toBe('SIGKILL');
    // An ordinary exit is not a signal, and must not be dressed up as one.
    expect(py('m.signal_of(0)')).toBe(null);
    expect(py('m.signal_of(9)')).toBe(null);
    expect(py('m.signal_of(None)')).toBe(null);
    expect(py('m.signal_of("x")')).toBe(null);
  });

  it('only a clean zero is "completed"', () => {
    expect(py('m.release_outcome(0)')).toEqual({ outcome: 'completed' });
    expect(py('m.release_outcome(143)').outcome).toBe('signalled');
    expect(py('m.release_outcome(143)').reason).toMatch(/SIGTERM/);
    expect(py('m.release_outcome(9)').outcome).toBe('failed');
    // The wrapper died before it ever saw a child exit: not completed, and not
    // a failure we can describe either. Say that, rather than pick one.
    expect(py('m.release_outcome(None)').outcome).toBe('unfinished');
  });

  it('a wrapped run whose child is killed is released as signalled, not completed', () => {
    // Exactly the production shape: a shell child whose OWN child takes the
    // signal, so the wrapper sees a plain 143. The trailing `exit` matters —
    // without it bash execs the last command and is REPLACED by it, and the
    // wrapper sees -15 instead. Both shapes are real; the case below covers
    // the other one.
    const r = run(['run', 'killed-job', '--no-stale-check', '--', 'bash', '-c',
      "python3 -c 'import os, signal; os.kill(os.getpid(), signal.SIGTERM)'; exit $?"]);
    expect(r.code).toBe(143);

    const mine = events().filter((e) => e.job === 'killed-job');
    const finished = mine.find((e) => e.state === 'finished');
    const released = mine.find((e) => e.state === 'released');
    expect(finished.exit).toBe(143);
    expect(finished.signal).toBe('SIGTERM');
    // The regression itself.
    expect(released.outcome).not.toBe('completed');
    expect(released.outcome).toBe('signalled');
    expect(released.reason).toMatch(/SIGTERM/);
    // And the lock is still freed — an honest outcome must not cost the queue.
    expect(run(['status']).stdout).toMatch(/FREE/);
  });

  it('and when the wrapper\'s OWN child takes the signal (Popen reports -15)', () => {
    // bash execs the single command, so the process job-queue started IS the
    // one that dies and Popen.wait() returns the negative form.
    run(['run', 'exec-killed', '--no-stale-check', '--', 'bash', '-c',
      "python3 -c 'import os, signal; os.kill(os.getpid(), signal.SIGTERM)'"]);
    const mine = events().filter((e) => e.job === 'exec-killed');
    expect(mine.find((e) => e.state === 'finished').exit).toBe(-15);
    const released = mine.find((e) => e.state === 'released');
    expect(released.outcome).toBe('signalled');
    expect(released.reason).toMatch(/SIGTERM/);
  });

  it('an ordinary non-zero exit is released as failed, and a clean one as completed', () => {
    run(['run', 'bad-exit', '--no-stale-check', '--', 'python3', '-c', 'import sys; sys.exit(9)']);
    run(['run', 'good-exit', '--no-stale-check', '--', 'python3', '-c', 'pass']);
    const outcome = (job) => events()
      .filter((e) => e.job === job && e.state === 'released').pop().outcome;
    expect(outcome('bad-exit')).toBe('failed');
    expect(outcome('good-exit')).toBe('completed');
  });
});

// ---------------------------------------------------------------------------
// THE MORNING BLOCK MUST NOT BE STARVABLE
//
// Regression origin: 9 Sep 2026 (finding 20260909-daily-ops-exceptions-502).
// content-engine took the lock at 02:16 and still held it past 07:13. Behind it,
// ten deep: mcp-inventory, drift-scan, estate-drift, session-keepalive,
// data-invariants, project-status-sync, ceo-agent, drive-auth, masterplan-sync.
// The four read-only morning scans that tell Kevin the platform is intact never
// ran at all, and nothing anywhere said so in those words.
//
// A read-only check writes nothing another job can collide with, so it opts out
// of the lock entirely rather than queueing behind a four-hour render.
// ---------------------------------------------------------------------------
describe('lock-exempt read-only checks', () => {
  function exemptSchedule() {
    writeFileSync(schedulePath, JSON.stringify({
      'long-render': { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped' },
      'read-only-check': { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped', lockExempt: true },
      'ordinary-job': { cron: '* * * * *', maxLateMinutes: 600, mode: 'cooperative' },
    }));
  }

  it('runs while another job holds the lock, instead of queueing behind it', () => {
    exemptSchedule();
    expect(run(['acquire', 'long-render', '--lease', '90']).code).toBe(0);

    // The control: an ordinary job in the same position gives up on BUSY.
    expect(run(['acquire', 'ordinary-job', '--timeout', '0']).code).toBe(75);

    // The exempt one goes straight through.
    const got = run(['acquire', 'read-only-check', '--timeout', '0']);
    expect(got.code).toBe(0);
    expect(got.stdout).toMatch(/UNLOCKED/);

    // ...and it did NOT take the lock off the holder.
    const holder = JSON.parse(readFileSync(join(stateDir, 'lock', 'holder.json'), 'utf8'));
    expect(holder.job).toBe('long-render');
  });

  it('leaves evidence that it ran, so absence is still detectable', () => {
    exemptSchedule();
    run(['acquire', 'read-only-check', '--timeout', '0']);
    const e = events().filter((r) => r.job === 'read-only-check');
    expect(e.map((r) => r.state)).toContain('ran-unlocked');
  });

  it('releasing is a no-op, never a refusal that reads as a failed run', () => {
    exemptSchedule();
    run(['acquire', 'long-render', '--lease', '90']);
    run(['acquire', 'read-only-check', '--timeout', '0']);
    const rel = run(['release', 'read-only-check']);
    expect(rel.code).toBe(0);                       // not 64 (EX_USAGE)
    // The other job still holds it.
    const holder = JSON.parse(readFileSync(join(stateDir, 'lock', 'holder.json'), 'utf8'));
    expect(holder.job).toBe('long-render');
  });

  it('the real schedule exempts only checks that write nothing shared', () => {
    const real = JSON.parse(readFileSync(resolve(__dirname, '../scripts/job-schedule.json'), 'utf8'));
    const exempt = Object.keys(real).filter((k) => real[k] && real[k].lockExempt);
    // estate-status (14 Sep 2026) reads the job logs and writes ONE Airtable
    // table nothing else writes; it touches neither the repo nor the queue, and
    // a status mirror that waits behind a four-hour render defeats its purpose.
    // job-digest (14 Sep 2026) reads the logs and posts a digest; it reports ON the queue, so it must never wait behind it.
    // handback-poll (14 Sep 2026): Airtable and the gate only; its own inflight check stops a double carry-out.
    // utilita-balance (18 Sep 2026) reads two web pages and posts one Slack
    // message; it writes only its own log and daily mark, which nothing else
    // reads. It MUST be exempt because Utilita's login is a rolling hour that
    // only a visit renews: one night behind a four-hour render and the session
    // lapses, so every morning becomes SIGN-IN NEEDED and the watcher is worse
    // than useless.
    // roy-assistant (24 Sep 2026): Roy must not wait behind a 34-minute triage
    // slot. Its new requests are worked ONLY by its own queue read
    // (ROY_ASSISTANT_RUN=1), so no other run drafts them, and the runner keeps
    // its own one-tick-at-a-time lock (tests/roy-assistant.test.js).
    // content-report-live (29 Sep 2026): the Publishing page's ten-minute check. It reads the engine's state files
    // (written atomically), GoHighLevel and Airtable, and writes ONE row, the content-publishing report, which the
    // hourly publisher also rewrites whole from its own state, so the last writer is always a complete, current
    // report. It never writes the repo, the queue or the engine's state. Behind the lock it froze whenever a render
    // ran, which is the lag it exists to end (10:15 and 11:15 lost on 29 Sep).
    // signin-pickup (7 Oct 2026): the same shape as handback-poll (Airtable, the gate, the robot browser).
    // It waits while another dispatch run is in flight and keeps its own one-pickup lock
    // (tests/signin-pickup.test.js); the robot profile opens in one place at a time.
    // claude-setup-backup (10 Dec 2026) reads ~/.claude and writes only its own history
    // (~/.claude-history.git) and one Drive file nothing else touches; never the repo or the
    // queue's files. About 10 seconds; it must not wait behind the nightly render.
    expect(exempt.sort()).toEqual(['claude-setup-backup', 'content-report-live', 'data-invariants', 'drift-scan', 'drive-auth', 'estate-drift', 'estate-status', 'handback-poll', 'job-digest', 'roy-assistant', 'signin-pickup', 'utilita-balance']);
    // content-engine must never be exempt: it renders and writes.
    expect(real['content-engine'].lockExempt).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// A JOB THAT CANNOT FINISH MUST NEVER TAKE THE LOCK
//
// Regression origin: 9 Sep 2026 (finding 20260909-daily-ops-exceptions-503).
// 27 GB free, a queued clip needing about 42 GB. The render could not complete,
// and the run it could not complete is what held the queue for 4h50m.
// ---------------------------------------------------------------------------
describe('disk precondition', () => {
  it('defers instead of taking the lock when the disk cannot hold the work', () => {
    writeFileSync(schedulePath, JSON.stringify({
      'needs-a-lot': {
        cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped',
        needs: [{ diskGB: 100000000 }],   // no Mac has 100 PB free
        readyWaitMinutes: 0,
      },
    }));
    const got = run(['acquire', 'needs-a-lot', '--timeout', '0']);
    expect(got.code).toBe(69);                       // EX_NOTREADY, a deferral
    expect(got.stdout).toMatch(/NOT READY/);
    expect(existsSync(join(stateDir, 'lock'))).toBe(false);
    const reasons = events().filter((r) => r.state === 'deferred-not-ready').map((r) => r.reason);
    expect(reasons.join(' ')).toMatch(/disk: .*GB free/);
  });

  it('passes when the free space is there, and says how much', () => {
    expect(py(`m.disk_ready(0)[0]`)).toBe(true);
    expect(py(`m.disk_ready(0)[1]`)).toMatch(/GB free/);
  });

  it('an unmeasurable path lets the job run rather than blocking it for ever', () => {
    expect(py(`m.disk_ready(10, '/no/such/path/anywhere')[0]`)).toBe(true);
  });

  it('content-engine declares it, so a full disk defers rather than stalls the queue', () => {
    const real = JSON.parse(readFileSync(resolve(__dirname, '../scripts/job-schedule.json'), 'utf8'));
    const disk = (real['content-engine'].needs || []).filter((n) => n && n.diskGB);
    expect(disk.length).toBe(1);
    // 30 GB, Kevin's call on 9 Sep 2026 (PR #355): watch.py already sizes the
    // room it needs per clip, and the old 60 GB floor held the 22:00 run back
    // with 39 GB free. The assertion used to demand >= 42 and was left red on
    // main by that merge (finding 20260910-queue-fixer-517), which blocks every
    // fixer PR behind it — the gate tests origin/main MERGED WITH the branch, so
    // a red main is a red gate for work that did not break anything.
    //
    // Pinned to the exact figure so a future change is a deliberate edit here
    // with a reason, not a silent drift in either direction.
    //
    // 15 GB, Kevin's call on 13 Sep 2026: the render was refused every night from
    // 11 Sep with 16-17 GB free against 30, so no episode was made for three days.
    // The per-clip check in watch.py (twice the clip plus 5 GB) still refuses a pull
    // that will not fit, so the floor only has to cover a render of a clip already on disk.
    expect(disk[0].diskGB).toBe(15);
  });
});

// ---------------------------------------------------------------------------
// THE DOUBLE-RUN GUARD MUST RECOGNISE THE WORDS ROUTINES ACTUALLY WRITE
//
// Regression origin: 8 Sep 2026 (finding 20260908-daily-ops-497). The guard
// matched a note of exactly "end". Three of the four real closes in the live
// queue log were descriptive and none of them counted, so the day never closed.
// The notes below are copied verbatim from ~/knowledge-os/logs/queue.
// ---------------------------------------------------------------------------
describe('end mark recognition', () => {
  it('counts every close daily-ops has actually written', () => {
    expect(py(`[
      m.is_end_mark('daily-ops', 'end'),
      m.is_end_mark('daily-ops', 'end: report written, phases 1-5 complete'),
      m.is_end_mark('daily-ops', 'daily-ops complete: 5 phases, 2 PRs merged, main restored green'),
      m.is_end_mark('daily-ops', 'daily-ops finished: 5 phases, PR #286 open on protected path')
    ]`)).toEqual([true, true, true, true]);
  });

  it('still refuses a start mark, which is the whole point of the guard', () => {
    expect(py(`[
      m.is_end_mark('daily-ops', ''),
      m.is_end_mark('daily-ops', 'phase 1, 10 Aug run; mark added same day as the guard rewrite'),
      m.is_end_mark('daily-ops', 'ending soon'),
      m.is_end_mark('daily-ops', 'starting phase 1')
    ]`)).toEqual([false, false, false, false]);
  });

  it('rantoday refuses a second run after a descriptive close', () => {
    writeFileSync(schedulePath, JSON.stringify({ 'daily-ops': { maxLateMinutes: 600 } }));
    run(['mark', 'daily-ops', '--note', 'phase 1']);
    expect(run(['rantoday', 'daily-ops']).code).toBe(0);      // start alone never closes the day
    const marked = run(['mark', 'daily-ops', '--note', 'daily-ops finished: 5 phases, report written']);
    expect(marked.stdout).toMatch(/FINISHED/);
    expect(run(['rantoday', 'daily-ops']).code).toBe(3);      // EX_SKIPPED: do not start
  });

  it('--end closes the day without the caller having to know the magic word', () => {
    writeFileSync(schedulePath, JSON.stringify({ 'daily-ops': { maxLateMinutes: 600 } }));
    const marked = run(['mark', 'daily-ops', '--end', '--note', 'report written']);
    expect(marked.stdout).toMatch(/FINISHED/);
    expect(run(['rantoday', 'daily-ops']).code).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// A TIMEOUT MUST NAME THE BLOCKER AND HOW LONG IT HAS BLOCKED
//
// Nine separate queue-timeouts on 9 Sep 2026 each said only "behind
// content-engine", which reads as nine unlucky jobs rather than one job holding
// the machine for five hours.
// ---------------------------------------------------------------------------
describe('queue-timeout evidence', () => {
  it('records how long the holder has held the lock', () => {
    writeFileSync(schedulePath, JSON.stringify({
      'holder-job': { cron: '* * * * *', maxLateMinutes: 600, mode: 'cooperative' },
      'waiter-job': { cron: '* * * * *', maxLateMinutes: 600, mode: 'cooperative' },
    }));
    run(['acquire', 'holder-job', '--lease', '90']);
    expect(run(['acquire', 'waiter-job', '--timeout', '0']).code).toBe(75);
    const t = events().filter((r) => r.state === 'queue-timeout' && r.job === 'waiter-job');
    expect(t.length).toBe(1);
    expect(t[0].behind).toBe('holder-job');
    expect(typeof t[0].holder_held_minutes).toBe('number');
  });
});

// ---------------------------------------------------------------------------
// A LIVE RENDER MUST NOT LOSE ITS LOCK TO A STARVED HEARTBEAT
//
// Regression origin: 4 Sep 2026 (finding 20260904-content-engine-458).
// content-engine was mid-render at load 47. Its heartbeat thread got no CPU, the
// 5-minute lease lapsed, the lock was broken at 10:11 and again at 10:29, and at
// 10:34 prod-sweep-weekly took it — killing a live render with EX_LOSTLOCK. The
// tell in the log is `lock-broken` at 10:11 followed by `lock-retaken` by the
// SAME job 88 seconds later: the process had never gone anywhere.
//
// The lease must still win eventually, because the failure it was built for is
// the Mac sleeping, where the process stays alive and nothing progresses.
// ---------------------------------------------------------------------------
describe('a lapsed lease on a job that is provably still running', () => {
  function holderFile() { return join(stateDir, 'lock', 'holder.json'); }

  /** Put a lock in place by hand with a chosen mode, pid and lease age. */
  function plantLock({ mode, pid, lapsedMinutes }) {
    mkdirSync(join(stateDir, 'lock'), { recursive: true });
    const nowS = Date.now() / 1000;
    writeFileSync(holderFile(), JSON.stringify({
      job: 'long-render', pid, mode,
      acquired_at: nowS - 3600, acquired_iso: new Date().toISOString(),
      lease_until: nowS - lapsedMinutes * 60,
    }));
  }

  function sweepStale(env = {}) {
    const src = `
import importlib.util, json
spec = importlib.util.spec_from_file_location('jq', ${JSON.stringify(QUEUE)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(m.break_stale_lock()))
`;
    return JSON.parse(execFileSync('python3', ['-c', src],
      { encoding: 'utf8', env: { ...process.env, JOB_QUEUE_DIR: stateDir, JOB_QUEUE_SCHEDULE: schedulePath, ...env } }).trim());
  }

  it('leaves the lock alone while the wrapped holder is alive and inside the grace', () => {
    plantLock({ mode: 'wrapped', pid: process.pid, lapsedMinutes: 3 });
    expect(sweepStale()).toBe(null);
    expect(existsSync(holderFile())).toBe(true);
  });

  it('BACK-TEST: with no grace, that same live render loses its lock', () => {
    plantLock({ mode: 'wrapped', pid: process.pid, lapsedMinutes: 3 });
    expect(sweepStale({ JOB_QUEUE_ALIVE_GRACE: '0' })).toMatch(/lease expired/);
    expect(existsSync(holderFile())).toBe(false);
  });

  it('still frees the lock once the grace is past, so a sleeping Mac cannot hold it for hours', () => {
    plantLock({ mode: 'wrapped', pid: process.pid, lapsedMinutes: 60 });
    expect(sweepStale()).toMatch(/lease expired/);
    expect(existsSync(holderFile())).toBe(false);
  });

  it('gives no grace to a cooperative holder, whose shell exited by design', () => {
    plantLock({ mode: 'cooperative', pid: process.pid, lapsedMinutes: 3 });
    expect(sweepStale()).toBe('lease expired');
    expect(existsSync(holderFile())).toBe(false);
  });

  it('gives no grace to a wrapped holder whose process is gone', () => {
    plantLock({ mode: 'wrapped', pid: 2147480000, lapsedMinutes: 3 });
    expect(sweepStale()).toMatch(/pid .* is gone|lease expired/);
    expect(existsSync(holderFile())).toBe(false);
  });

  it('a waiter does not steal the lock from a live holder mid-grace', () => {
    writeFileSync(schedulePath, JSON.stringify({
      'long-render': { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped' },
      'waiter-job': { cron: '* * * * *', maxLateMinutes: 600, mode: 'cooperative' },
    }));
    plantLock({ mode: 'wrapped', pid: process.pid, lapsedMinutes: 3 });
    expect(run(['acquire', 'waiter-job', '--timeout', '0']).code).toBe(75);
    expect(JSON.parse(readFileSync(holderFile(), 'utf8')).job).toBe('long-render');
  });
});

// ---------------------------------------------------------------------------
// A stopped waiter is not a vanished run.
//
// Finding 20260915-daily-ops-exceptions-532: on 14 Sep 2026 the task-manager
// 09:00 slot queued at 08:00:03Z behind knowledge-os-sort and was still waiting
// when its launchd plist was rewritten (09:00 -> 09:20 stagger, PR #405). The
// reload killed the waiter mid-wait. There was no `acquired` event, no
// `queue-timeout`, no SKIPPED line in runs.log and no job-status row — the
// `finally:` block unlinked the ticket and the process died silently, so the
// whole slot disappeared with no record anywhere. check-routines noticed the
// gap a day later; nothing else did.
describe('a waiter stopped mid-queue records itself (finding 20260915-daily-ops-exceptions-532)', () => {
  it('writes a queue event and a SKIPPED line when the waiter is SIGTERMed', async () => {
    const fakeHome = mkdtempSync(join(ROOT, 'home-'));
    // Hold the lock so the second job can only queue.
    expect(run(['acquire', 'forgiving-job', '--lease', '30']).code).toBe(0);

    const { spawn } = await import('node:child_process');
    const waiter = spawn('python3', [QUEUE, 'acquire', 'every-minute', '--timeout', '30'],
      { env: { ...env(), HOME: fakeHome } });
    const exited = new Promise((res) => waiter.on('exit', (code) => res(code)));

    // Wait until it has actually joined the queue, then stop it the way a
    // launchctl reload does.
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !events().some((e) => e.state === 'queued' && e.job === 'every-minute')) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(events().some((e) => e.state === 'queued' && e.job === 'every-minute')).toBe(true);
    waiter.kill('SIGTERM');
    await exited;

    const stopped = events().filter((e) => e.state === 'waiter-stopped' && e.job === 'every-minute');
    expect(stopped.length).toBe(1);
    expect(stopped[0].signal).toBe('SIGTERM');

    const runsLog = join(fakeHome, 'knowledge-os/logs/every-minute/runs.log');
    expect(existsSync(runsLog)).toBe(true);
    expect(readFileSync(runsLog, 'utf8')).toMatch(/SKIPPED.*waiter stopped by SIGTERM/);

    // And the ticket is still cleaned up, as it always was.
    expect(readdirSync(join(stateDir, 'tickets')).length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// A LONG JOB'S BACKGROUND PHASE (15 Oct 2026)
//
// The nightly Content Engine held the queue lock from 22:00:06 to 04:54:10 on
// 14-15 Oct 2026 (24,844 s), about 4.7 hours of it ffmpeg rendering on local
// disk. Behind it apple-notes-bridge and feed-brain gave up after six hours on
// BOTH 14 and 15 Oct and compound-brain on 14 Oct, so the brain went unfed for
// two nights; each needs minutes of machine time.
//
// `job-queue.py background -- <cmd>` declares the render a background phase.
// The queue lock never leaves the render's job, so nothing the queue held back
// before can start; only a job declared `backgroundSafe` may run, one at a time,
// in a guest lane beside it, and the render's job waits for that guest to finish
// before its next step. Real processes against the real script throughout.
// ---------------------------------------------------------------------------
describe("a long job's background phase lets light jobs run beside it", () => {
  let fakeHome, tl, step, host;

  // Every queue call here clears the run identity a parent wrapper may have
  // exported (the suite itself can run under `job-queue.py run merge-approved`).
  const bgEnv = (extra = {}) => ({ HOME: fakeHome, JOB_QUEUE_JOB: '', JOB_QUEUE_RUN_PID: '', ...extra });

  beforeEach(() => {
    fakeHome = mkdtempSync(join(ROOT, 'home-'));
    tl = join(stateDir, 'timeline.txt');
    step = join(stateDir, 'step.py');
    host = join(stateDir, 'host.sh');
    writeFileSync(schedulePath, JSON.stringify({
      'render-host': { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped' },
      'render-host-2': { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped' },
      'light-guest': { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped', backgroundSafe: true, maxRuntimeMinutes: 60 },
      'light-guest-2': { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped', backgroundSafe: true, maxRuntimeMinutes: 60 },
      'heavy-job': { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped' },
      // A render job whose ceiling (6 s) falls mid-render, as the 540-minute one can.
      'short-host': { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped', maxRuntimeMinutes: 0.1 },
      // The flag must be a real true; a string is a typo, not an opt-in.
      'stringy': { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped', backgroundSafe: 'false', maxRuntimeMinutes: 20 },
    }));
    // One step of work: stamps its start and end on the shared timeline. With
    // a fourth argument it holds on until the named steps have started (at most
    // `secs`), so "did the guest start during the render" is decided by the
    // queue, not by how busy the machine running the suite happens to be.
    writeFileSync(step, `import sys, time
label, secs, tl = sys.argv[1], float(sys.argv[2]), sys.argv[3]
until = [u for u in (sys.argv[4] if len(sys.argv) > 4 else "").split(",") if u]
def mark(what):
    with open(tl, "a") as f:
        f.write("%s %s %f\\n" % (label, what, time.time()))
mark("start")
deadline = time.time() + secs
if until:
    while time.time() < deadline:
        try:
            seen = open(tl).read()
        except OSError:
            seen = ""
        if all(("%s start" % u) in seen for u in until):
            break
        time.sleep(0.05)
    time.sleep(0.3)
else:
    time.sleep(secs)
mark("end")
`);
    // The render job's run script, shaped like content-engine-run.sh: a render
    // declared as a background phase, then a step that needs the queue back.
    writeFileSync(host, `set -e
python3 "$Q" background -- python3 "$STEP" "$NAME" "$SECS" "$TL" "$UNTIL"
python3 "$Q" assert-held "$JOB" --quiet
python3 "$STEP" "$NAME-after" "$AFTER" "$TL"
`);
  });

  const hostRun = (job, { name = 'render', secs = '20', until = '', after = '0.2', drainFile = '' } = {}) =>
    runAsync(['run', job, '--no-stale-check', '--timeout', '1', '--', 'bash', host],
      { env: bgEnv({ Q: QUEUE, STEP: step, TL: tl, NAME: name, SECS: secs, UNTIL: until, AFTER: after, JOB: job,
        JOB_QUEUE_DRAIN_FILE: drainFile }) });

  const stepRun = (job, label, secs, timeout = '1') =>
    runAsync(['run', job, '--no-stale-check', '--timeout', timeout, '--', 'python3', step, label, secs, tl],
      { env: bgEnv() });

  function timeline() {
    const t = {};
    if (!existsSync(tl)) return t;
    for (const line of readFileSync(tl, 'utf8').trim().split('\n').filter(Boolean)) {
      const [label, what, at] = line.split(' ');
      (t[label] = t[label] || {})[what] = Number(at);
    }
    return t;
  }

  async function waitFor(pred, ms = 20000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }
  const yielded = (job = 'render-host') => events().some((e) => e.job === job && e.state === 'yielded');

  it('a light job queued behind the render runs DURING it, in the guest lane', async () => {
    const h = hostRun('render-host', { until: 'guest' });
    expect(await waitFor(() => yielded()), 'the render never declared its background phase').toBe(true);
    const g = await stepRun('light-guest', 'guest', '0.3');
    const done = await h;
    expect(g.code, g.stdout + g.stderr).toBe(0);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    const t = timeline();
    expect(t.guest.start).toBeGreaterThan(t.render.start);
    // A CONDITION, NOT TWO CLOCKS A THIRD OF A SECOND APART (finding 20261030-queue-fixer-1137).
    // This used to read `t.guest.end < t.render.end`, and the step script ends the render 0.3s
    // after it SEES the guest start while the guest itself runs for 0.3s: the two ends land on
    // top of each other, so under load it is a coin toss. On 30 Oct 2026 the full suite lost that
    // toss and red-gated a green fixer PR, #857, on 6537 of 6538 tests, while the file on its own
    // passed 157 of 157. What this test is for is that the guest ran WHILE the render held the
    // queue, and the queue's own log says so: the guest's acquire comes before the render's
    // release, whatever the machine was doing.
    expect(t.guest.start, 'the guest started before the render finished').toBeLessThan(t.render.end);
    const lane = events().filter((e) => (e.job === 'light-guest' && e.state === 'acquired')
      || (e.job === 'render-host' && e.state === 'released'));
    expect(lane.map((e) => `${e.job}:${e.state}`)[0], 'the guest acquired after the render let go')
      .toBe('light-guest:acquired');
    const acq = events().find((e) => e.job === 'light-guest' && e.state === 'acquired');
    expect(acq.lane).toBe('guest');
    expect(acq.beside).toBe('render-host');
    // The render's job held the queue lock the whole time: it never changed hands.
    expect(events().filter((e) => e.job === 'render-host' && e.state === 'acquired')).toHaveLength(1);
  });

  it('the render job takes its turn back, waits for a guest still inside, then finishes', async () => {
    const h = hostRun('render-host', { until: 'guest' });
    expect(await waitFor(() => yielded())).toBe(true);
    const g = stepRun('light-guest', 'guest', '2');    // outlives the render on purpose
    const [gr, done] = await Promise.all([g, h]);
    expect(gr.code, gr.stdout + gr.stderr).toBe(0);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    const t = timeline();
    expect(t.guest.start).toBeLessThan(t.render.end);
    expect(t.guest.end).toBeGreaterThan(t.render.end);
    expect(t['render-after'].start, "the job's next step ran beside the guest").toBeGreaterThan(t.guest.end);
    const mine = events().filter((e) => e.job === 'render-host').map((e) => e.state);
    expect(mine.indexOf('acquired')).toBeLessThan(mine.indexOf('yielded'));
    expect(mine.indexOf('yielded')).toBeLessThan(mine.indexOf('resumed'));
    expect(mine.indexOf('resumed')).toBeLessThan(mine.indexOf('released'));
    // Released ONCE, at the end: a mid-run "released" reads as the night's
    // success in the morning digest and in retry-deferred.
    const rel = events().filter((e) => e.job === 'render-host' && e.state === 'released');
    expect(rel).toHaveLength(1);
    expect(rel[0].outcome).toBe('completed');
    const resumed = events().find((e) => e.job === 'render-host' && e.state === 'resumed');
    expect(resumed.guest_wait_seconds).toBeGreaterThan(0);
    expect(existsSync(join(stateDir, 'guest')), 'guest lane left held').toBe(false);
    expect(existsSync(join(stateDir, 'yield.json')), 'phase marker left behind').toBe(false);
  });

  // Review of PR #788 (15 Oct 2026). The night's own 04:00 last-start rule needs the minutes it spent waiting for a
  // guest, so the phase writes them where the run script reads them.
  it('tells the run how long it waited for a guest, in the file the run names', async () => {
    const drain = join(stateDir, 'guest-wait.txt');
    const h = hostRun('render-host', { until: 'guest', drainFile: drain });
    expect(await waitFor(() => yielded())).toBe(true);
    const [gr, done] = await Promise.all([stepRun('light-guest', 'guest', '1.5'), h]);
    expect(gr.code).toBe(0);
    expect(done.code).toBe(0);
    expect(existsSync(drain), 'no guest-wait record written').toBe(true);
    const secs = readFileSync(drain, 'utf8').trim().split('\n').map(Number);
    expect(secs).toHaveLength(1);
    expect(secs[0]).toBeGreaterThan(0);
  });

  // Review of PR #788, finding 1 (reproduced): a render job stopped mid-phase (its 540-minute ceiling, a lost lock,
  // a TERM, a sleep past the lease grace) skips the drain. Its run then frees the queue lock while a guest is still
  // inside, and the next waiter must not take it until that guest has left.
  it('a render job stopped at its ceiling with a guest inside: nobody takes the queue until the guest leaves', async () => {
    const h = hostRun('short-host', { until: 'guest' });     // waits for the guest; its 6 s ceiling stops it first
    expect(await waitFor(() => yielded('short-host'))).toBe(true);
    const g = stepRun('light-guest', 'guest', '9');           // outlives the host's ceiling
    expect(await waitFor(() => (timeline().guest || {}).start)).toBeTruthy();
    const heavy = stepRun('heavy-job', 'heavy', '0.2');
    const [done, gr, hv] = await Promise.all([h, g, heavy]);
    expect(done.code, 'control: the host really was stopped at its ceiling').toBe(124);
    expect(gr.code, gr.stdout + gr.stderr).toBe(0);
    expect(hv.code, hv.stdout + hv.stderr).toBe(0);
    expect(events().find((e) => e.job === 'light-guest' && e.state === 'acquired').lane).toBe('guest');
    const t = timeline();
    expect(t.heavy.start, 'a job took the queue while the guest was still inside').toBeGreaterThan(t.guest.end);
  });

  // Review of PR #788, finding 1 (second half): a guest lane held by a wrapped run belongs to that run's process, not
  // to anything that shares the job's name.
  it('a release or heartbeat from a process that is not the guest run never touches the guest lane', () => {
    const lane = join(stateDir, 'guest');
    mkdirSync(lane);
    const at = Date.now() / 1000;
    writeFileSync(join(lane, 'holder.json'), JSON.stringify({ job: 'light-guest', pid: process.pid, mode: 'wrapped',
      acquired_at: at, acquired_iso: 'now', lease_until: at + 600 }));
    expect(run(['heartbeat', 'light-guest'], { env: bgEnv() }).code).toBe(70);
    run(['release', 'light-guest'], { env: bgEnv() });
    expect(existsSync(join(lane, 'holder.json')), 'a stranger released the guest lane').toBe(true);
    // Control: the run that owns the lane (its pid exported to its own children) is recognised.
    expect(run(['heartbeat', 'light-guest'],
      { env: bgEnv({ JOB_QUEUE_JOB: 'light-guest', JOB_QUEUE_RUN_PID: String(process.pid) }) }).code).toBe(0);
    rmSync(lane, { recursive: true, force: true });
  });

  // Review of PR #788, finding 2: on the night this rolls out, a guest-eligible job still on the OLD code waits in
  // the queue without ever entering the lane. Its older ticket must not hold the lane shut for newer guests.
  it('an older ticket from a waiter that cannot be a guest does not hold the lane shut', async () => {
    const h = hostRun('render-host', { until: 'guest' });
    expect(await waitFor(() => yielded())).toBe(true);
    // An old-code waiter for a guest-eligible job: its ticket has no "guest" mark, and it sorts first.
    const old = join(stateDir, 'tickets', `0000000001.000000-${process.pid}`);
    writeFileSync(old, JSON.stringify({ job: 'light-guest-2', pid: process.pid, at: 'old code' }));
    try {
      const g = await stepRun('light-guest', 'guest', '0.3', '0.5');
      const done = await h;
      expect(g.code, g.stdout + g.stderr).toBe(0);
      expect(done.code).toBe(0);
      // Read the ordering off the lane's OWN recorded sequence, never two wall-clock stamps
      // (finding 20261017-phase-4-961). Comparing t.guest.end with t.render.end lost under
      // parallel suite load: on 17 Oct it went red on PR 808, which touched nothing in the
      // queue, and passed 157 of 157 in isolation on the same tree. The claim is that the
      // guest got INTO the guest lane while the render was still yielded; if the old ticket
      // had held the lane shut it would have waited and acquired only after the host resumed.
      const seq = events();
      const got = seq.findIndex((e) => e.job === 'light-guest' && e.state === 'acquired' && e.lane === 'guest');
      const hostBack = seq.findIndex((e) => e.job === 'render-host' && e.state === 'resumed');
      expect(got, 'the guest never entered the guest lane').toBeGreaterThanOrEqual(0);
      expect(hostBack, 'control: the render host resumed').toBeGreaterThanOrEqual(0);
      expect(got, 'the old ticket held the lane shut').toBeLessThan(hostBack);
    } finally {
      rmSync(old, { force: true });
    }
  });

  // Review round 2 of PR #788: a guest's short ceiling applies ONLY in the guest lane. The same job run normally
  // keeps its own maxRuntimeMinutes, or compound-brain's long video step would be killed on an ordinary night.
  it('a guest-eligible job gets its normal ceiling when it runs normally and the guest ceiling only as a guest', async () => {
    const sched = JSON.parse(readFileSync(schedulePath, 'utf8'));
    sched['two-limits'] = { cron: '* * * * *', maxLateMinutes: 600, mode: 'wrapped', backgroundSafe: true,
      maxRuntimeMinutes: 0.5, guestMaxRuntimeMinutes: 0.05 };      // normal 30 s, guest 3 s
    writeFileSync(schedulePath, JSON.stringify(sched));
    // Normally, with the queue free: a 5 s step finishes inside its 30 s ceiling.
    const normal = await stepRun('two-limits', 'normal', '5');
    expect(normal.code, normal.stdout + normal.stderr).toBe(0);
    expect(events().some((e) => e.job === 'two-limits' && e.state === 'max-runtime'), 'killed at the guest ceiling on a normal run').toBe(false);
    // As a guest beside a render: the same 5 s step is stopped at the 3 s guest ceiling.
    const h = hostRun('render-host', { until: 'asguest' });
    expect(await waitFor(() => yielded())).toBe(true);
    const guest = await stepRun('two-limits', 'asguest', '5');
    const done = await h;
    expect(done.code).toBe(0);
    expect(events().find((e) => e.job === 'two-limits' && e.state === 'acquired' && e.lane === 'guest'), 'control: it ran as a guest').toBeTruthy();
    expect(guest.code, 'the guest ceiling did not apply in the guest lane').toBe(124);
  });

  it('backgroundSafe must be a real true: the string "false" opens nothing', async () => {
    const h = hostRun('render-host', { secs: '2.5' });
    expect(await waitFor(() => yielded())).toBe(true);
    const s = await stepRun('stringy', 'str', '0.1');
    const done = await h;
    expect(s.code).toBe(0);
    expect(done.code).toBe(0);
    const t = timeline();
    expect(t.str.start, '"false" was read as true').toBeGreaterThan(t['render-after'].end);
  });

  it('no two heavy jobs at once: a second render and an undeclared job both wait for the WHOLE run', async () => {
    const h = hostRun('render-host', { secs: '2.5' });
    expect(await waitFor(() => yielded())).toBe(true);
    // A second render job and a heavy job (a Playwright suite, a whisper run)
    // arrive mid-render. Neither is declared safe, so neither may start.
    const second = hostRun('render-host-2', { name: 'render2', secs: '0.3' });
    const heavy = stepRun('heavy-job', 'heavy', '0.3');
    const [done, s2, hv] = await Promise.all([h, second, heavy]);
    for (const r of [done, s2, hv]) expect(r.code, r.stdout + r.stderr).toBe(0);
    const t = timeline();
    // Nothing undeclared overlaps any part of the first run, render included.
    expect(t.heavy.start).toBeGreaterThan(t['render-after'].end);
    expect(t.render2.start).toBeGreaterThan(t['render-after'].end);
    // ...and they do not overlap each other either.
    const spans = [[t.heavy.start, t.heavy.end], [t.render2.start, t['render2-after'].end]].sort((a, b) => a[0] - b[0]);
    expect(spans[1][0]).toBeGreaterThan(spans[0][1]);
    expect(events().some((e) => e.job === 'heavy-job' && e.lane === 'guest')).toBe(false);
  });

  it('guests take turns: two light jobs never run at once, even beside the render', async () => {
    const h = hostRun('render-host', { until: 'g1,g2' });
    expect(await waitFor(() => yielded())).toBe(true);
    const [a, b] = await Promise.all([stepRun('light-guest', 'g1', '0.6'), stepRun('light-guest-2', 'g2', '0.6')]);
    const done = await h;
    for (const r of [a, b, done]) expect(r.code, r.stdout + r.stderr).toBe(0);
    const t = timeline();
    const spans = [[t.g1.start, t.g1.end], [t.g2.start, t.g2.end]].sort((x, y) => x[0] - y[0]);
    expect(spans[1][0], 'two guests overlapped').toBeGreaterThan(spans[0][1]);
    expect(t.g1.start).toBeGreaterThan(t.render.start);
    expect(t.g2.start).toBeGreaterThan(t.render.start);
  });

  it('once the phase is over the lane is shut: a light job then waits for the queue like any other', async () => {
    const h = hostRun('render-host', { secs: '0.3', after: '1.5' });
    expect(await waitFor(() => events().some((e) => e.job === 'render-host' && e.state === 'resumed'))).toBe(true);
    // The job is on its next step (1.5 s), holding the queue in the foreground.
    const g = await stepRun('light-guest', 'late', '0.1');
    const done = await h;
    expect(g.code).toBe(0);
    expect(done.code).toBe(0);
    const t = timeline();
    expect(t.late.start).toBeGreaterThan(t['render-after'].end);
    expect(events().find((e) => e.job === 'light-guest' && e.state === 'acquired').lane).toBeUndefined();
  });

  it('outside a queue run it simply runs the command, as the script line did before', () => {
    const r = run(['background', '--', 'python3', '-c', 'import sys; print("rendered"); sys.exit(7)'], { env: bgEnv() });
    expect(r.code).toBe(7);                    // the command's own exit code, untouched
    expect(r.stdout).toMatch(/rendered/);
    expect(existsSync(join(stateDir, 'yield.json'))).toBe(false);
  });

  it('refuses, and runs nothing, when the run it names no longer holds the queue', () => {
    expect(run(['acquire', 'heavy-job', '--lease', '10'], { env: bgEnv() }).code).toBe(0);
    const ran = join(stateDir, 'ran.txt');
    const r = run(['background', '--', 'python3', '-c', `open(${JSON.stringify(ran)}, "w").write("x")`],
      { env: bgEnv({ JOB_QUEUE_JOB: 'render-host', JOB_QUEUE_RUN_PID: String(process.pid) }) });
    expect(r.code).toBe(70);                   // EX_LOSTLOCK: never render without the lock
    expect(existsSync(ran)).toBe(false);
    expect(existsSync(join(stateDir, 'yield.json'))).toBe(false);
    run(['release', 'heavy-job'], { env: bgEnv() });
  });

  it('a phase marker left by a killed run never opens the lane on its own', () => {
    // A SIGKILLed phase cannot remove its marker. It names a dead process and a
    // run that no longer holds the queue, so it must read as no phase at all.
    expect(run(['acquire', 'heavy-job', '--lease', '10'], { env: bgEnv() }).code).toBe(0);
    writeFileSync(join(stateDir, 'yield.json'), JSON.stringify({ job: 'heavy-job', pid: 999999, run_pid: 999998 }));
    const r = run(['acquire', 'light-guest', '--timeout', '0.02'], { env: bgEnv() });
    expect(r.code).toBe(75);
    run(['release', 'heavy-job'], { env: bgEnv() });
  });

  it('the real schedule opens the guest lane only to the four short night jobs, each with a ceiling', () => {
    const real = JSON.parse(readFileSync(resolve(__dirname, '../scripts/job-schedule.json'), 'utf8'));
    const safe = Object.keys(real).filter((k) => real[k] && real[k].backgroundSafe);
    expect(safe.sort()).toEqual(['apple-notes-bridge', 'compound-brain', 'feed-brain', 'publish-brain']);
    for (const k of safe) {
      expect(real[k].mode, k).toBe('wrapped');
      expect(real[k].lockExempt, k).toBeUndefined();
      // The render's job waits for a guest still inside before its next step,
      // so every guest carries a short GUEST-ONLY ceiling: 20 minutes (review
      // of PR #788; the longest completed run of any of the four is 1,075 s).
      expect(real[k].backgroundSafe, k).toBe(true);
      expect(Number(real[k].guestMaxRuntimeMinutes), k).toBeGreaterThan(0);
      expect(Number(real[k].guestMaxRuntimeMinutes), k).toBeLessThanOrEqual(20);
    }
    // Their normal runs keep the ceilings they had before this PR (round 2 of
    // the review): compound-brain's video step has no per-run cap of its own.
    expect([real['apple-notes-bridge'].maxRuntimeMinutes, real['feed-brain'].maxRuntimeMinutes,
      real['compound-brain'].maxRuntimeMinutes, real['publish-brain'].maxRuntimeMinutes]).toEqual([undefined, 60, 60, 60]);
    // Heavy work never runs as a guest: local whisper, a render, the robot
    // browser, Playwright suites.
    for (const k of ['audiobook-backfill', 'content-engine', 'content-engine-publish', 'merge-approved',
      'prod-sweep-weekly', 'prod-e2e-sweep', 'queue-fixer']) {
      expect(real[k] && real[k].backgroundSafe, k).toBeFalsy();
    }
  });
});
