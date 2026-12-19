// Exactly ONE Claude routine may actually RUN, and it must be daily-ops.
//
// Fourteen separately-scheduled routines stampeded on wake and overwrote each
// other. Serialising them behind a lock then produced a worse failure: a routine
// suspended by the Mac sleeping keeps HOLDING the lock (drift-monitor held it
// 4h54m on 8 Aug 2026), so everything behind it was skipped for lateness and
// ceo-huddle never ran once.
//
// This guard used to read the scheduler's scheduled-tasks.json. On 10 Aug 2026
// that file turned out to be one the app NO LONGER WRITES, so the guard was
// wrong in both directions: it cried stacking over an already-disabled routine
// (reddening the pre-push gate for main), and it would equally have reported all
// clear for a routine genuinely enabled tomorrow.
//
// It now reads what actually RAN, from the queue event log the jobs write
// themselves. The back-test at the bottom is the point of the whole file: feed
// it the real 10 Aug shape and the false alarm must NOT fire.

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const GUARD = resolve(__dirname, '../scripts/check-routines.py');
const ROOT = mkdtempSync(join(tmpdir(), 'routineguard-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

let box, routineDir, eventsPath, schedulePath;

/** A routine is a folder with a SKILL.md. That is what separates it from the
 *  shell jobs, which take the same lock legitimately many times a day. */
function writeRoutines(names) {
  for (const n of names) {
    mkdirSync(join(routineDir, n), { recursive: true });
    writeFileSync(join(routineDir, n, 'SKILL.md'), `# ${n}\n`);
  }
}

function hoursAgo(h) {
  return new Date(Date.now() - h * 3600_000).toISOString().replace('Z', '') + 'Z';
}

/** state defaults to 'acquired' — the ordinary "this job got going" event. */
function writeEvents(rows) {
  mkdirSync(join(box, 'queue'), { recursive: true });
  writeFileSync(eventsPath, rows.map((r) => JSON.stringify({
    ts: r.ts ?? hoursAgo(2), job: r.job, state: r.state ?? 'acquired',
    ...(r.exit !== undefined ? { exit: r.exit } : {}),
    ...(r.note !== undefined ? { note: r.note } : {}),
  })).join('\n') + '\n');
}

function guard(windowHours = 26, extraEnv = {}) {
  // The module reads both paths from the environment at import, so the env
  // below is all the isolation needed — no monkey-patching of the real file.
  const src = `
import importlib.util, json
spec = importlib.util.spec_from_file_location('cr', ${JSON.stringify(GUARD)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
code, res = m.check(${windowHours})
print(json.dumps({"code": code, "res": res}))
`;
  return JSON.parse(execFileSync('python3', ['-c', src], {
    encoding: 'utf8',
    env: {
      ...process.env,
      JOB_QUEUE_EVENTS: eventsPath,
      CLAUDE_ROUTINE_DIR: routineDir,
      JOB_SCHEDULE_FILE: schedulePath,
      SLOT_RUNS_LOG_DIR: join(box, 'logs'),
      // The installed-vs-declared check reads host state (~/Library/LaunchAgents
      // and the installer script). Every test points it at its own empty box, so
      // no test can read, or be reddened by, the real Mac's plists.
      LAUNCH_AGENTS_DIR: join(box, 'LaunchAgents'),
      SLOT_INSTALLER: join(box, 'install-slot-jobs.sh'),
      ...extraEnv,
    },
  }).trim());
}

/** Write a fake install-slot-jobs.sh JOBS array: {job: "6:25"} or {job: "7:30,12:30"}. */
function writeInstaller(times) {
  const lines = Object.entries(times).map(([n, t]) => `  "${n}|${t}|/bin/true"`);
  writeFileSync(join(box, 'install-slot-jobs.sh'),
    `#!/bin/bash\nJOBS=(\n${lines.join('\n')}\n)\n`);
}

/** Write a fake installed plist with the given hour:minute firing times. */
function writePlist(job, slots) {
  const dir = join(box, 'LaunchAgents');
  mkdirSync(dir, { recursive: true });
  const entries = slots.map((s) => {
    const [h, m] = s.split(':');
    const hour = h === '*' ? '' : `<key>Hour</key><integer>${Number(h)}</integer>`;
    return `<dict>${hour}<key>Minute</key><integer>${Number(m)}</integer></dict>`;
  }).join('');
  writeFileSync(join(dir, `com.kevinbrittain.${job}.plist`),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.kevinbrittain.${job}</string>
<key>StartCalendarInterval</key><array>${entries}</array>
</dict></plist>\n`);
}

/** The job register. An approved slot MUST appear here too — an allowlist entry
 *  for a job nobody registered would be waved past the guard AND be invisible to
 *  the digest that notices a job has stopped. */
/** The two sanctioned build slots, exactly as the real register carries them. Every
 *  schedule fixture carries them too: since 19 Dec 2026 the registration control covers
 *  APPROVED_ROUTINES as well as APPROVED_SLOTS (finding 20261217-phase-1-1725), so a
 *  fixture that leaves them out trips "cannot verify" before the test under it is reached. */
const BUILD_SLOTS = {
  'build-slot': { cron: '50 10 * * *', mode: 'cooperative', queued: false, completedWhen: 'end-mark' },
  'build-slot-afternoon': { cron: '30 15 * * *', mode: 'cooperative', queued: false, completedWhen: 'end-mark' },
};

function writeSchedule(names) {
  writeFileSync(schedulePath, JSON.stringify(
    Object.fromEntries(names.map((n) => [n, BUILD_SLOTS[n] ?? { cron: '0 9 * * *', mode: 'wrapped' }])), null, 2));
}

beforeEach(() => {
  box = mkdtempSync(join(ROOT, 'box-'));
  routineDir = join(box, 'scheduled-tasks');
  eventsPath = join(box, 'queue', 'queue-events.jsonl');
  schedulePath = join(box, 'job-schedule.json');
  mkdirSync(routineDir, { recursive: true });
  // Default: every slot the guard allowlists is registered, so existing tests
  // exercise the stacking logic rather than the registration control.
  // payment-run added 19 Sep 2026 (finding 20260919-daily-ops-551). Every name
  // in cr.APPROVED_SLOTS must be here, or the guard's registration control fires
  // (exit 2, "cannot verify") before any test reaches the behaviour it is about.
  // The two build slots joined this list on 19 Dec 2026 (finding 20261217-phase-1-1725):
  // the registration control now covers APPROVED_ROUTINES too, so a sanctioned Claude
  // routine nobody registered is caught in the same breath as a sanctioned slot nobody
  // registered. Both holes let a job be waved past the guard AND be invisible to the
  // digest that notices a job has stopped.
  writeSchedule(['inbound-triage', 'task-manager', 'ceo-agent', 'prospecting',
                 'uc-check', 'prod-sweep-weekly', 'payment-run',
                 'build-slot', 'build-slot-afternoon']);
});

// 4 Sep 2026 (finding 20260905-exceptions-464): four role-agent slot runs never
// happened with the Mac awake, and nothing raised it. An absent run leaves no
// event, so only the SCHEDULE knows how many there should have been.
describe('slot attendance', () => {
  beforeEach(() => writeRoutines(['daily-ops']));

  it('counts what each approved slot should have run against what it did, without calling it stacking', () => {
    // inbound-triage fires 3x a day; only one run in the window.
    writeFileSync(schedulePath, JSON.stringify({
      'inbound-triage': { cron: '0 9,13,17 * * *', mode: 'wrapped' },
      'task-manager': { cron: '0 9,13,17 * * *', mode: 'wrapped' },
      'ceo-agent': { cron: '45 6 * * *', mode: 'wrapped' },
      prospecting: { cron: '15 9 * * *', mode: 'wrapped' },
      'prod-sweep-weekly': { cron: '0 11 * * *', mode: 'wrapped' },
      // A daily cron in the fixture on purpose: the live one is Friday-only, and
      // a weekday-dependent expectation would pass or fail by the day of the week.
      'payment-run': { cron: '0 21 * * *', mode: 'wrapped' },
      ...BUILD_SLOTS,
    }, null, 2));
    writeEvents([{ job: 'daily-ops', state: 'mark' }, { job: 'inbound-triage' }]);
    const { code, res } = guard();
    expect(code).toBe(0);                       // nothing stacked, and a miss must not pretend it did
    expect(res.slot_attendance['inbound-triage'].ran).toBe(1);
    expect(res.slot_attendance['inbound-triage'].expected).toBeGreaterThanOrEqual(2);
    expect(res.slot_shortfalls).toContain('inbound-triage');
    // ceo-agent never ran in the window. prospecting is in the fixture but no longer an
    // approved slot (parked 27 Sep 2026), so attendance must not count it at all.
    expect(res.slot_shortfalls).toContain('ceo-agent');
    expect(res.slot_attendance).not.toHaveProperty('prospecting');
    expect(res.missed_slot_runs).toMatch(/inbound-triage 1 of/);
  });

  it('reports no shortfall when every expected firing produced a run', () => {
    writeFileSync(schedulePath, JSON.stringify({
      'inbound-triage': { cron: '0 9,13,17 * * *', mode: 'wrapped' },
      'task-manager': { cron: '0 9,13,17 * * *', mode: 'wrapped' },
      'ceo-agent': { cron: '45 6 * * *', mode: 'wrapped' },
      prospecting: { cron: '15 9 * * *', mode: 'wrapped' },
      'prod-sweep-weekly': { cron: '0 11 * * *', mode: 'wrapped' },
      // A daily cron in the fixture on purpose: the live one is Friday-only, and
      // a weekday-dependent expectation would pass or fail by the day of the week.
      'payment-run': { cron: '0 21 * * *', mode: 'wrapped' },
      ...BUILD_SLOTS,
    }, null, 2));
    const rows = [{ job: 'daily-ops', state: 'mark' }];
    for (const n of ['inbound-triage', 'task-manager', 'ceo-agent', 'prospecting',
                     'prod-sweep-weekly', 'payment-run']) {
      for (let i = 0; i < 4; i += 1) rows.push({ job: n, ts: hoursAgo(3 + i) });
    }
    // The build slots are graded on their own start mark, not on `acquired`: they never
    // take the queue lock. One each, so "every expected firing produced a run" holds for
    // them too rather than reading as a shortfall that has nothing to do with this test.
    rows.push({ job: 'build-slot', state: 'mark', ts: hoursAgo(4) });
    rows.push({ job: 'build-slot-afternoon', state: 'mark', ts: hoursAgo(3) });
    writeEvents(rows);
    const { code, res } = guard();
    expect(code).toBe(0);
    expect(res.slot_shortfalls).toEqual([]);
    expect(res.missed_slot_runs).toBeUndefined();
  });
});

describe('only daily-ops may actually run', () => {
  beforeEach(() => writeRoutines(
    ['daily-ops', 'drift-monitor', 'prod-e2e-sweep', 'ceo-huddle', 'uc-check-slack-notifier']));

  it('passes when only daily-ops left a mark', () => {
    writeEvents([{ job: 'daily-ops', state: 'mark' }]);
    const { code, res } = guard();
    expect(code).toBe(0);
    expect(res.ok).toBe(true);
    expect(res.extras).toEqual([]);
  });

  it('fails when a second routine actually ran, and names it', () => {
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'drift-monitor', state: 'acquired' },
    ]);
    const { code, res } = guard();
    expect(code).toBe(1);
    expect(res.extras).toEqual(['drift-monitor']);
    expect(res.reason).toMatch(/drift-monitor/);
  });

  it('names every extra, not just the first', () => {
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'drift-monitor' }, { job: 'prod-e2e-sweep' }, { job: 'ceo-huddle' },
    ]);
    const { code, res } = guard();
    expect(code).toBe(1);
    expect(res.extras).toEqual(['ceo-huddle', 'drift-monitor', 'prod-e2e-sweep']);
  });

  it('reports WHEN the extra ran, because "it stacked" is not actionable', () => {
    const when = hoursAgo(3);
    writeEvents([{ job: 'daily-ops', state: 'mark' }, { job: 'drift-monitor', ts: when }]);
    const { res } = guard();
    expect(res.when['drift-monitor']).toBe(when);
  });

  it('tells you what to do about it, not just that it is wrong', () => {
    writeRoutines(['some-new-weekly-thing']);
    writeEvents([{ job: 'daily-ops', state: 'mark' }, { job: 'some-new-weekly-thing' }]);
    const { res } = guard();
    // A new routine is usually someone solving a real problem the obvious way.
    // The message has to point at the right way, or it just gets re-enabled.
    expect(res.reason).toMatch(/phase/i);
    expect(res.reason).toMatch(/6b|weekly|monthly/i);
  });

  it('counts started and acquired too, not only mark', () => {
    writeEvents([{ job: 'daily-ops', state: 'mark' }, { job: 'ceo-huddle', state: 'started' }]);
    expect(guard().code).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// The whole reason this check exists: shell jobs use the same lock, all day.
// ---------------------------------------------------------------------------
describe('registered shell jobs are not routines', () => {
  it('passes while compound-brain, mac-guard and friends take the lock', () => {
    writeRoutines(['daily-ops', 'drift-monitor']);
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'compound-brain' }, { job: 'knowledge-os-sort' }, { job: 'masterplan-sync' },
      { job: 'mac-guard' }, { job: 'uc-notifier-watchdog' }, { job: 'publish-brain' },
    ]);
    const { code, res } = guard();
    expect(code).toBe(0);
    expect(res.non_routine_jobs_that_ran).toContain('compound-brain');
    expect(res.extras).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The control. Each of these would otherwise read "no extra routines, all
// clear" for ever, which is exactly how the old guard stopped guarding.
// ---------------------------------------------------------------------------
describe('cannot-verify is a failure, never a pass', () => {
  it('fails when the event log is missing', () => {
    writeRoutines(['daily-ops']);
    const { code, res } = guard();
    expect(code).toBe(2);
    expect(res.reason).toMatch(/cannot read the queue event log/);
  });

  it('fails on an empty window rather than reporting all clear', () => {
    // The shell jobs run several times a day, so a silent window means the log
    // stopped, not that the Mac was quiet.
    writeRoutines(['daily-ops']);
    writeEvents([{ job: 'compound-brain', ts: hoursAgo(200) }]);
    const { code, res } = guard();
    expect(code).toBe(2);
    expect(res.reason).toMatch(/no queue events at all/);
  });

  it('fails when the routine folder is empty, since it would match nothing', () => {
    writeEvents([{ job: 'daily-ops', state: 'mark' }]);
    const { code, res } = guard();
    expect(code).toBe(2);
    expect(res.reason).toMatch(/no routines found/);
  });

  it('fails when daily-ops itself left no mark — nothing ran at all', () => {
    writeRoutines(['daily-ops']);
    writeEvents([{ job: 'compound-brain' }, { job: 'mac-guard' }]);
    const { code, res } = guard();
    expect(code).toBe(1);
    expect(res.reason).toMatch(/left no mark/);
  });

  it('survives a torn line without going blind', () => {
    writeRoutines(['daily-ops', 'drift-monitor']);
    mkdirSync(join(box, 'queue'), { recursive: true });
    writeFileSync(eventsPath,
      '{"ts": "' + hoursAgo(2) + '", "job": "daily-ops", "state": "mark"}\n' +
      '{"ts": "not json\n' +
      '{"ts": "' + hoursAgo(1) + '", "job": "drift-monitor", "state": "acquired"}\n');
    const { code, res } = guard();
    expect(code).toBe(1);
    expect(res.extras).toEqual(['drift-monitor']);
  });
});

// ---------------------------------------------------------------------------
// BACK-TEST. This is the bug the rewrite exists for. On 10 Aug 2026 the guard
// reported ROUTINE STACKING for uc-check-slack-notifier, which was already
// disabled and had last actually run on 8 Aug. That false alarm failed
// tests/job-queue.test.js:446 and reddened the pre-push gate for main.
// ---------------------------------------------------------------------------
describe('back-test: the 10 Aug false alarm', () => {
  it('does NOT fire for a routine that is idle however its config reads', () => {
    writeRoutines(['daily-ops', 'uc-check-slack-notifier']);
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'compound-brain' }, { job: 'audiobook-backfill' }, { job: 'masterplan-sync' },
      // Its last real run, two days before the alarm. Outside the window.
      { job: 'uc-check-slack-notifier', ts: hoursAgo(50) },
    ]);
    const { code, res } = guard();
    expect(code).toBe(0);
    expect(res.extras).toEqual([]);
  });

  it('DOES fire the moment that same routine genuinely runs again', () => {
    // The mirror image, and the half the old config check had gone blind to.
    writeRoutines(['daily-ops', 'uc-check-slack-notifier']);
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'uc-check-slack-notifier', ts: hoursAgo(1) },
    ]);
    const { code, res } = guard();
    expect(code).toBe(1);
    expect(res.extras).toEqual(['uc-check-slack-notifier']);
  });
});

describe('the guard is actually wired in', () => {
  it('runs as phase 1 of the routine, so a stack is caught the next morning', () => {
    const routine = readFileSync(resolve(__dirname, '../docs/daily-ops-routine.md'), 'utf8');
    expect(routine).toContain('check-routines.py');
  });

  it('daily-ops writes the mark the guard depends on', () => {
    // Without this line in phase 1 the guard fails every day with "nothing ran".
    const routine = readFileSync(resolve(__dirname, '../docs/daily-ops-routine.md'), 'utf8');
    expect(routine).toMatch(/job-queue\.py mark daily-ops/);
  });
});

// ─── APPROVED ROLE-AGENT SLOTS (Kevin's restructure, 26 Aug 2026) ─────
//
// Role-specific work now runs in fixed slots instead of inside a daily-ops
// sequence that reached 6h43 on 26 Aug. A slot is a WRAPPED shell job: it
// takes the lock and heartbeats, so a sleeping one frees the lock in minutes.
// That is the whole difference between a slot and the second Claude routine
// this guard exists to prevent.
//
// Until now a slot passed the guard by being named differently from its skill
// folder (`task-manager` vs `task-manager-board`). That convention was
// deliberate and documented, but it made the guard's verdict depend on a
// filename rather than on whether Kevin sanctioned the job. The first test
// below is the back-test for the trap that removes.
describe('approved role-agent slots run beside daily-ops', () => {
  it('does NOT fire when an approved slot shares its skill folder name', () => {
    // THE TRAP THIS REMOVES: before the allowlist, the only thing keeping
    // task-manager clean was that no folder was called `task-manager`. Rename
    // the folder to match the job — the obvious tidy-up — and the guard cried
    // stacking every morning over a job Kevin had explicitly sanctioned.
    writeRoutines(['daily-ops', 'task-manager', 'ceo-agent']);
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'task-manager', state: 'acquired' },
      { job: 'ceo-agent', state: 'acquired' },
    ]);
    const { code, res } = guard();
    expect(code).toBe(0);
    expect(res.extras).toEqual([]);
    expect(res.approved_slots_that_ran).toEqual(['ceo-agent', 'task-manager']);
  });

  it('still fires for a routine that is NOT on the allowlist', () => {
    // The allowlist widens the door by exactly six named jobs and not one more.
    writeRoutines(['daily-ops', 'task-manager', 'drift-monitor']);
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'task-manager', state: 'acquired' },
      { job: 'drift-monitor', state: 'acquired' },
    ]);
    const { code, res } = guard();
    expect(code).toBe(1);
    expect(res.extras).toEqual(['drift-monitor']);
  });

  it('the build slot routine (its own Claude task since 2 Dec 2026) runs beside daily-ops without stacking', () => {
    // Fix 4: approved builds left daily-ops phase 6, where the slot never started on 5 of 12 mornings.
    // It is sanctioned by name; a second unnamed routine is still the alarm.
    writeRoutines(['daily-ops', 'build-slot', 'drift-monitor']);
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'build-slot', state: 'mark' },
    ]);
    const clean = guard();
    expect(clean.code).toBe(0);
    expect(clean.res.extras).toEqual([]);
    expect(clean.res.approved_slots_that_ran).toContain('build-slot');
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'build-slot', state: 'mark' },
      { job: 'drift-monitor', state: 'acquired' },
    ]);
    expect(guard().res.extras).toEqual(['drift-monitor']);
    // And it is registered, so the digest notices the day it does not run.
    const sched = JSON.parse(readFileSync(resolve(__dirname, '../scripts/job-schedule.json'), 'utf8'));
    expect(sched['build-slot']).toMatchObject({ cron: '50 10 * * *', mode: 'cooperative', queued: false });
  });

  // ─── THE AFTERNOON BUILD SLOT (Kevin, 4 Dec 2026, throughput fix 3) ─────
  //
  // Finding 20261217-phase-1-1725. The second slot went live on 6 Dec 2026 and was registered in
  // job-schedule.json at "30 15 * * *", but nothing added it to APPROVED_ROUTINES, so from the first
  // afternoon it ran the guard exited 1 with "ROUTINE STACKING: build-slot-afternoon" every single
  // morning. An alarm that is wrong every day is how a real stacking event gets missed, which is the
  // same lesson payment-run taught on 19 Sep 2026. The second test is the general form: any Claude
  // routine added to the schedule the same way is caught before it fires a false alarm for a fortnight.
  it('the afternoon build slot runs beside daily-ops without stacking', () => {
    writeRoutines(['daily-ops', 'build-slot', 'build-slot-afternoon', 'drift-monitor']);
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'build-slot', state: 'mark' },
      { job: 'build-slot-afternoon', state: 'mark' },
    ]);
    const clean = guard();
    expect(clean.res.extras).toEqual([]);
    expect(clean.code).toBe(0);
    expect(clean.res.approved_slots_that_ran).toContain('build-slot-afternoon');
    // A second unnamed routine is still the alarm: the door widened by one named job, not by shape.
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'build-slot-afternoon', state: 'mark' },
      { job: 'drift-monitor', state: 'acquired' },
    ]);
    expect(guard().res.extras).toEqual(['drift-monitor']);
    // And it is registered, so the digest notices the day it does not run.
    const sched = JSON.parse(readFileSync(resolve(__dirname, '../scripts/job-schedule.json'), 'utf8'));
    expect(sched['build-slot-afternoon']).toMatchObject({ cron: '30 15 * * *', mode: 'cooperative', queued: false });
  });

  it('every Claude routine registered beside daily-ops is sanctioned by name', () => {
    // Computed, not a list: a job that is cooperative, outside the queue and graded on its own end
    // mark IS a Claude routine running beside daily-ops, by job-schedule.json's own definitions. Each
    // one must be daily-ops itself or named in an allowlist, or the guard reads it as a rogue.
    const src = `
import importlib.util, json
spec = importlib.util.spec_from_file_location('cr', ${JSON.stringify(GUARD)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps({"the_routine": m.THE_ROUTINE,
                  "sanctioned": sorted(set(m.APPROVED_SLOTS) | set(m.APPROVED_ROUTINES))}))
`;
    const { the_routine, sanctioned } = JSON.parse(
      execFileSync('python3', ['-c', src], { encoding: 'utf8' }).trim());
    const real = JSON.parse(readFileSync(resolve(__dirname, '../scripts/job-schedule.json'), 'utf8'));
    const jobs = real.jobs || real;
    const routines = Object.entries(jobs).filter(([name, j]) => name !== '_comment'
      && j && typeof j === 'object' && j.mode === 'cooperative' && j.queued === false
      && j.completedWhen === 'end-mark').map(([name]) => name);
    for (const name of routines) {
      expect(`${name}: ${name === the_routine || sanctioned.includes(name) ? 'sanctioned' : 'NOT in APPROVED_ROUTINES'}`)
        .toBe(`${name}: sanctioned`);
    }
    // The control: a filter that matched nothing would read as a pass for ever.
    expect(routines).toContain('build-slot');
    expect(routines).toContain('build-slot-afternoon');
    expect(routines.length).toBeGreaterThanOrEqual(3);   // 3 on 17 Dec 2026
  });

  it('a Claude routine in the register that no allowlist names is cannot-verify, BEFORE it ever runs', () => {
    // Finding 20261217-phase-1-1725, filed three mornings running. The allowlist already had to
    // be a subset of the register; this is the other direction. build-slot-afternoon sat in
    // job-schedule.json from 4 Dec 2026 with nothing in APPROVED_ROUTINES, and the only thing
    // that ever noticed was a false ROUTINE STACKING alarm fired AFTER it had run — every
    // morning for a fortnight. The guard now says which side to fix, with no run needed.
    writeRoutines(['daily-ops']);
    writeEvents([{ job: 'daily-ops', state: 'mark' }]);
    writeFileSync(schedulePath, JSON.stringify({
      'inbound-triage': { cron: '0 9,13,17 * * *', mode: 'wrapped' },
      'task-manager': { cron: '0 9,13,17 * * *', mode: 'wrapped' },
      'ceo-agent': { cron: '45 6 * * *', mode: 'wrapped' },
      'prospecting': { cron: '15 9 * * *', mode: 'wrapped' },
      'uc-check': { cron: '0 11 * * *', mode: 'wrapped' },
      'prod-sweep-weekly': { cron: '0 11 * * 7', mode: 'wrapped' },
      'payment-run': { cron: '0 21 * * 5', mode: 'wrapped' },
      'build-slot': { cron: '50 10 * * *', mode: 'cooperative', queued: false, completedWhen: 'end-mark' },
      'build-slot-afternoon': { cron: '30 15 * * *', mode: 'cooperative', queued: false, completedWhen: 'end-mark' },
      'build-slot-evening': { cron: '0 20 * * *', mode: 'cooperative', queued: false, completedWhen: 'end-mark' },
    }, null, 2));
    const drifted = guard();
    expect(drifted.code).toBe(2);
    expect(drifted.res.reason).toContain('build-slot-evening');
    expect(drifted.res.reason).not.toContain('build-slot-afternoon');

    // Control: the same register WITHOUT the unsanctioned routine is clean, so the check is
    // reacting to the drift and not simply to the shape of this fixture.
    writeFileSync(schedulePath, JSON.stringify({
      'inbound-triage': { cron: '0 9,13,17 * * *', mode: 'wrapped' },
      'task-manager': { cron: '0 9,13,17 * * *', mode: 'wrapped' },
      'ceo-agent': { cron: '45 6 * * *', mode: 'wrapped' },
      'prospecting': { cron: '15 9 * * *', mode: 'wrapped' },
      'uc-check': { cron: '0 11 * * *', mode: 'wrapped' },
      'prod-sweep-weekly': { cron: '0 11 * * 7', mode: 'wrapped' },
      'payment-run': { cron: '0 21 * * 5', mode: 'wrapped' },
      'build-slot': { cron: '50 10 * * *', mode: 'cooperative', queued: false, completedWhen: 'end-mark' },
      'build-slot-afternoon': { cron: '30 15 * * *', mode: 'cooperative', queued: false, completedWhen: 'end-mark' },
    }, null, 2));
    expect(guard().code).toBe(0);
  });

  it('a sanctioned Claude routine that nobody registered is cannot-verify too', () => {
    // The first direction, widened on 19 Dec 2026 to cover APPROVED_ROUTINES. An entry here for
    // a job absent from job-schedule.json would be waved past this guard AND be invisible to the
    // digest that notices a job has stopped — the same hole payment-run opened on 19 Sep 2026.
    writeRoutines(['daily-ops']);
    writeEvents([{ job: 'daily-ops', state: 'mark' }]);
    writeSchedule(['inbound-triage', 'task-manager', 'ceo-agent', 'prospecting',
                   'uc-check', 'prod-sweep-weekly', 'payment-run', 'build-slot']);
    const missing = guard();
    expect(missing.code).toBe(2);
    expect(missing.res.reason).toContain('build-slot-afternoon');
  });

  it('the build slot\'s start and end marks are ONE run, so a missed morning is not hidden', () => {
    // The attack on PR 1068: a routine that leaves a start mark and an end mark counted twice, so one
    // run a day read as two and one missed morning in two read as none missed.
    writeRoutines(['daily-ops', 'build-slot']);
    writeSchedule(['inbound-triage', 'task-manager', 'ceo-agent', 'prospecting',
                   'uc-check', 'prod-sweep-weekly', 'payment-run',
                   'build-slot', 'build-slot-afternoon']);
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'build-slot', state: 'mark', note: '', ts: hoursAgo(3) },
      { job: 'build-slot', state: 'mark', note: 'end: PR #1100 merged', ts: hoursAgo(2) },
    ]);
    const { res } = guard();
    expect(res.slot_attendance['build-slot'].ran).toBe(1);
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'build-slot', state: 'mark', note: 'build-slot finished: nothing to build', ts: hoursAgo(2) },
    ]);
    // An end mark alone is not a run that started in the window.
    expect(guard().res.slot_attendance['build-slot'].ran).toBe(0);
  });

  it('names the slots that ran, so a clean run still shows its working', () => {
    writeRoutines(['daily-ops', 'uc-check']);
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'uc-check', state: 'acquired' },
    ]);
    const { res } = guard();
    expect(res.reason).toMatch(/uc-check/);
  });

  it('CANNOT VERIFY when an allowlisted slot is missing from the register', () => {
    // A slot waved through here but absent from job-schedule.json is invisible
    // to the digest that notices a job has stopped. Silent on both surfaces is
    // exactly the shape of failure this whole design keeps hitting, so the
    // disagreement is exit 2, never a pass.
    writeRoutines(['daily-ops']);
    writeEvents([{ job: 'daily-ops', state: 'mark' }]);
    writeSchedule(['inbound-triage']);           // the other five are missing
    const { code, res } = guard();
    expect(code).toBe(2);
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/missing from the job register/);
    expect(res.reason).toMatch(/ceo-agent/);
  });

  it('CANNOT VERIFY when the register itself is unreadable', () => {
    writeRoutines(['daily-ops']);
    writeEvents([{ job: 'daily-ops', state: 'mark' }]);
    rmSync(schedulePath, { force: true });
    const { code, res } = guard();
    expect(code).toBe(2);
    expect(res.reason).toMatch(/cannot read the job register/);
  });

  it('every allowlisted slot is registered in the REAL job-schedule.json', () => {
    // The control above, run against production rather than a fixture. This is
    // what fails the pre-push gate if somebody allowlists a job and forgets to
    // register it.
    const src = `
import importlib.util, json
spec = importlib.util.spec_from_file_location('cr', ${JSON.stringify(GUARD)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps({"slots": sorted(m.APPROVED_SLOTS), "registered": sorted(m.registered_jobs() or [])}))
`;
    const { slots, registered } = JSON.parse(
      execFileSync('python3', ['-c', src], { encoding: 'utf8' }).trim());
    expect(slots.length).toBeGreaterThan(0);
    for (const s of slots) expect(registered).toContain(s);
  });
});

// ---------------------------------------------------------------------------
// A DAY GATE THAT LIVES IN THE SKILL MUST STILL BE VISIBLE TO ATTENDANCE
//
// Regression origin: 5 Sep 2026 (finding 20260905-daily-ops-466). prod-sweep-weekly
// fires on "0 11 * * *" — daily on purpose, because this codebase forbids a weekday
// in a cron after losing a week of Friday CEO briefs to one — and works on Sundays
// only. Attendance did not know, so it expected a run every day and printed MISSED
// SLOT RUNS six days out of seven. An alarm that is wrong most of the time is an
// alarm nobody reads.
// ---------------------------------------------------------------------------
describe('a slot whose day gate is in the skill', () => {
  beforeEach(() => writeRoutines(['daily-ops']));

  function attendance(runsOnDays, ref) {
    const src = `
import importlib.util, json, datetime
spec = importlib.util.spec_from_file_location('cr', ${JSON.stringify(GUARD)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
sched = {"prod-sweep-weekly": {"cron": "0 11 * * *", "mode": "wrapped"${runsOnDays ? ', "runsOnDays": [7]' : ''}}}
print(json.dumps(m.slot_attendance({}, sched, 26, ref=datetime.datetime.fromisoformat(${JSON.stringify(ref)}))))
`;
    return JSON.parse(execFileSync('python3', ['-c', src], { encoding: 'utf8' }).trim());
  }

  const WEDNESDAY = '2026-09-09T15:00:00';
  const MONDAY = '2026-09-14T09:00:00';   // the morning after a Sunday run, still inside the 26h window

  it('BACK-TEST: without runsOnDays the Sunday-only sweep reads as missed on a Wednesday', () => {
    expect(attendance(false, WEDNESDAY)['prod-sweep-weekly'].shortfall).toBe(1);
  });

  it('expects nothing on a day the job does not work', () => {
    expect(attendance(true, WEDNESDAY)['prod-sweep-weekly'].expected).toBe(0);
    expect(attendance(true, WEDNESDAY)['prod-sweep-weekly'].shortfall).toBe(0);
  });

  it('still expects the Sunday run, so a genuinely missed sweep is still caught', () => {
    expect(attendance(true, MONDAY)['prod-sweep-weekly'].expected).toBe(1);
    expect(attendance(true, MONDAY)['prod-sweep-weekly'].shortfall).toBe(1);
  });

  it('the real schedule declares it, so the daily false alarm is actually gone', () => {
    const real = JSON.parse(readFileSync(resolve(__dirname, '../scripts/job-schedule.json'), 'utf8'));
    expect(real['prod-sweep-weekly'].runsOnDays).toEqual([7]);
    // ONE NAMED DAY since 3 Nov 2026 (finding 20261101-phase-1-1155): the cron read '0 11 * * *',
    // so launchd fired the slot at 11:00 every day and six mornings a week started a Claude slot
    // that took the queue lock and skipped in 14 seconds. Sunday is 0 in this codebase's cron
    // reader AND in launchd, the installer writes the NAME and maps it in one place, and the
    // Sunday gate stays in the SKILL, so a wrong number cannot walk on the wrong day.
    expect(real['prod-sweep-weekly'].cron).toBe('0 11 * * 0');
    expect(readFileSync(resolve(__dirname, '../scripts/install-slot-jobs.sh'), 'utf8'))
      .toMatch(/"prod-sweep-weekly\|Sun 11:00\|/);
  });
});

// A lock-exempt read-only check never writes `acquired`, because it never takes
// the lock (finding 20260909-daily-ops-exceptions-502). If this guard did not
// count `ran-unlocked`, exempting them would turn "starved" into "never ran".
describe('lock-exempt checks still count as having run', () => {
  beforeEach(() => writeRoutines(['daily-ops']));

  it('treats ran-unlocked as evidence the job got going', () => {
    writeSchedule(['inbound-triage', 'task-manager', 'ceo-agent', 'prospecting',
                   'prod-sweep-weekly', 'payment-run', 'build-slot', 'build-slot-afternoon']);
    writeEvents([
      { job: 'daily-ops', state: 'mark' },
      { job: 'drift-scan', state: 'ran-unlocked' },
    ]);
    const { code, res } = guard();
    expect(code).toBe(0);
    expect(res.non_routine_jobs_that_ran).toContain('drift-scan');
  });
});


// 12-13 Sep 2026 (finding 20260913-daily-ops-526): the Claude usage cap was hit
// and every slot printed "You've hit your limit" and exited 1 within seconds. Each
// still wrote `acquired`, so attendance read "task-manager 3 of 3" for a day in
// which nothing ran. The runs.log below is the real shape of that day.
describe('a slot that died is not a slot that ran', () => {
  beforeEach(() => writeRoutines(['daily-ops']));

  function slotSchedule() {
    writeFileSync(schedulePath, JSON.stringify({
      'inbound-triage': { cron: '0 9,13,17 * * *', mode: 'wrapped', enabled: false },
      'task-manager': { cron: '0 0-23 * * *', mode: 'wrapped' },
      'ceo-agent': { cron: '45 6 * * *', mode: 'wrapped', enabled: false },
      prospecting: { cron: '15 9 * * *', mode: 'wrapped', enabled: false },
      'prod-sweep-weekly': { cron: '0 11 * * *', mode: 'wrapped', enabled: false },
      'payment-run': { cron: '0 21 * * *', mode: 'wrapped', enabled: false },
      ...BUILD_SLOTS,
    }, null, 2));
  }

  function runsLog(blocks) {
    mkdirSync(join(box, 'logs', 'task-manager'), { recursive: true });
    writeFileSync(join(box, 'logs', 'task-manager', 'runs.log'), blocks.join('\n') + '\n');
  }

  const CAP = [
    '===== task-manager run [13:00 slot] Sun Sep 13 13:00:45 BST 2026 =====',
    "You've hit your limit · resets 7pm (Europe/London)",
    'TASK-MANAGER VERIFY FAIL: verify never ran this slot',
    '===== done rc=1 Sun Sep 13 13:00:46 BST 2026 =====',
  ].join('\n');
  const OK = '===== task-manager run [09:00 slot] =====\nscored 91\n===== done rc=0 Sun Sep 13 09:10:00 BST 2026 =====';
  const BROKE = '===== task-manager run [11:00 slot] =====\nTraceback: boom\n===== done rc=2 Sun Sep 13 11:00:03 BST 2026 =====';

  function runs(exits) {
    const rows = [{ job: 'daily-ops', state: 'mark' }];
    exits.forEach((e, i) => {
      rows.push({ job: 'task-manager', ts: hoursAgo(10 - i) });
      if (e !== null) rows.push({ job: 'task-manager', state: 'finished', exit: e, ts: hoursAgo(10 - i) });
    });
    return rows;
  }

  it('BACK-TEST: a usage-cap death is counted as died, named as the allowance, and is a shortfall', () => {
    slotSchedule();
    runsLog(['old history', OK, CAP, CAP]);
    writeEvents(runs([0, 1, 1]));
    const { code, res } = guard();
    expect(code).toBe(0);
    const v = res.slot_attendance['task-manager'];
    expect(v.ran).toBe(3);
    expect(v.died).toBe(2);
    expect(v.worked).toBe(1);
    expect(v.causes).toEqual({ 'usage-cap': 2 });
    expect(res.slot_shortfalls).toContain('task-manager');
    expect(res.missed_slot_runs).toMatch(/task-manager worked 1 of/);
    expect(res.missed_slot_runs).toMatch(/2 died: the AI allowance ran out x2/);
  });

  // 4 Oct 2026: from Saturday 16:30 to Sunday 19:00 the CLI printed "You've hit your
  // WEEKLY limit". The old exact-phrase marker missed it, so every death read as a
  // plain "exit 1" and the report never said the allowance ran out.
  it("BACK-TEST: the weekly wording is counted as the allowance too", () => {
    slotSchedule();
    const WEEKLY = CAP.replace("hit your limit", 'hit your weekly limit').replace('resets 7pm', 'resets Oct 4 at 7pm');
    runsLog(['old history', OK, WEEKLY, WEEKLY.replace("You've", 'You’ve')]);
    writeEvents(runs([0, 1, 1]));
    const { code, res } = guard();
    expect(code).toBe(0);
    expect(res.slot_attendance['task-manager'].causes).toEqual({ 'usage-cap': 2 });
    expect(res.missed_slot_runs).toMatch(/2 died: the AI allowance ran out x2/);
  });

  // Finding 20260914-fix-session-529: since PR #405 a runner that finds the
  // allowance out writes `done rc=0 (PAUSED: ...)` and exits 0 without Claude.
  const PAUSED = '===== task-manager run [15:00 slot] =====\nPAUSED: allowance out\n===== done rc=0 (PAUSED: the Claude allowance is out; queued to re-run at reset) Mon =====';

  it('BACK-TEST: an allowance-paused exit 0 is not a slot that worked', () => {
    slotSchedule();
    runsLog(['old history', OK, PAUSED, PAUSED]);
    writeEvents(runs([0, 0, 0]));
    const { res } = guard();
    const v = res.slot_attendance['task-manager'];
    expect(v.ran).toBe(3);
    expect(v.died).toBe(2);
    expect(v.worked).toBe(1);
    expect(v.causes).toEqual({ 'allowance-paused': 2 });
    expect(res.slot_shortfalls).toContain('task-manager');
  });

  it('a paused run and a cap death are both named, and a plain clean run is untouched', () => {
    slotSchedule();
    runsLog([PAUSED, CAP, OK]);
    writeEvents(runs([0, 1, 0]));
    const v = guard().res.slot_attendance['task-manager'];
    expect(v.died).toBe(2);
    expect(v.worked).toBe(1);
    expect(v.causes).toEqual({ 'allowance-paused': 1, 'usage-cap': 1 });
  });

  it('names a non-cap death by its exit code, not as the allowance', () => {
    slotSchedule();
    runsLog([BROKE]);
    writeEvents(runs([2]));
    const v = guard().res.slot_attendance['task-manager'];
    expect(v.died).toBe(1);
    expect(v.causes).toEqual({ 'exit 2': 1 });
  });

  it('a run still in progress (no finished event) is not dead', () => {
    slotSchedule();
    runsLog([OK]);
    writeEvents(runs([0, null]));
    const v = guard().res.slot_attendance['task-manager'];
    expect(v.died).toBe(0);
    expect(v.worked).toBe(2);
  });

  it('an unreadable runs.log still counts the death, and says it could not read the cause', () => {
    slotSchedule();
    writeEvents(runs([1]));
    const v = guard().res.slot_attendance['task-manager'];
    expect(v.died).toBe(1);
    expect(v.causes).toEqual({ 'exit 1 (runs.log unreadable)': 1 });
  });
});

// ---------------------------------------------------------------------------
// A CLOCK WRITTEN IN A LABEL MUST BE THE CLOCK THE JOB ACTUALLY FIRES ON
// (findings 20261015-phase-1-895 and 20261019-phase-2-989, 23 Oct 2026).
// APPROVED_SLOTS described prod-sweep-weekly as "Sundays 07:30" while its cron
// had read "0 11 * * *" since 26 Aug 2026, and the slot table said 11:00: three
// statements of one clock, none of them checked against the cron. Run against
// production, so this is what fails the pre-push gate next time one drifts.
// Back-tested by putting 07:30 back, which fails.
describe('the clock in an allowlist label agrees with the job\'s own cron', () => {
  it('every APPROVED_SLOTS label that names a time matches its cron', () => {
    const src = `
import importlib.util, json
spec = importlib.util.spec_from_file_location('cr', ${JSON.stringify(GUARD)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps({"slots": m.APPROVED_SLOTS, "sched": m.read_schedule()
                  if hasattr(m, "read_schedule") else {}}))
`;
    const { slots } = JSON.parse(execFileSync('python3', ['-c', src], { encoding: 'utf8' }).trim());
    const sched = JSON.parse(readFileSync(resolve(__dirname, '../scripts/job-schedule.json'), 'utf8'));
    const jobs = sched.jobs || sched;
    const checked = [];
    for (const [name, label] of Object.entries(slots)) {
      const said = /\b(\d{1,2}):(\d{2})\b/.exec(label);
      const cron = (jobs[name] || {}).cron;
      if (!said || !cron) continue;              // no clock claimed, or no cron to check it against
      const [min, hour] = cron.split(/\s+/);
      if (!/^\d+$/.test(min) || !/^\d+$/.test(hour)) continue;   // a list or step: not one clock
      checked.push(name);
      expect(`${name} label says ${said[0]}, cron fires ${hour}:${min.padStart(2, '0')}`)
        .toBe(`${name} label says ${said[0]}, cron fires ${Number(said[1])}:${said[2]}`);
    }
    // The control: a label with no clock in it, or a cron this test cannot read,
    // would make the loop above vacuous and read as a pass for ever.
    expect(checked.length).toBeGreaterThanOrEqual(3);   // 3 on 23 Oct 2026
    expect(checked).toContain('prod-sweep-weekly');
  });
});

// ─── THE DECLARED TIME IS NOT THE INSTALLED TIME ────────────────────────────
//
// Finding 20261107-daily-ops-1233. estate-drift was moved from 06:25 to 07:00 on
// 1 Nov 2026, because at 06:25 it read the Drive Decisions folder 25 minutes
// before the 06:45 CEO memory sweep wrote that day's rulings, so it printed
// "0 rulings behind" and exited 0 every morning. The move landed in
// job-schedule.json, in install-slot-jobs.sh and in CLAUDE.md, and a test already
// asserts those three agree.
//
// It never landed on the Mac. Nothing reinstalls a plist, so the installed job
// kept firing at 06:25 for six more days while every repo surface said 07:00 —
// and this guard, the thing that runs every morning, had no opinion about it.
//
// Proven live when the check was written: it named estate-drift at 06:25 against
// a declared 07:00 on the real Mac. Back-test below: an agreeing pair reports
// nothing, so the check cannot be a line that always prints.
describe('installed firing times against declared ones', () => {
  beforeEach(() => {
    writeRoutines(['daily-ops']);
    writeEvents([{ job: 'daily-ops', state: 'mark' }]);
  });

  it('THE REGRESSION: names a job installed at 06:25 while declared at 07:00', () => {
    writeInstaller({ 'estate-drift': '7:00' });
    writePlist('estate-drift', ['6:25']);
    const { code, res } = guard();
    expect(code).toBe(0);                       // nothing is stacking — a different fault
    expect(res.plist_drift).toHaveLength(1);
    expect(res.plist_drift[0]).toContain('estate-drift');
    expect(res.plist_drift[0]).toContain('06:25');
    expect(res.plist_drift[0]).toContain('07:00');
    expect(res.plist_unchecked).toEqual([]);
  });

  it('says nothing when the installed time matches the declared one', () => {
    writeInstaller({ 'estate-drift': '7:00' });
    writePlist('estate-drift', ['7:00']);
    expect(guard().res.plist_drift).toEqual([]);
  });

  it('compares every firing of a job that runs more than once a day', () => {
    writeInstaller({ 'rent-check': '7:30,12:30' });
    writePlist('rent-check', ['7:30', '14:30']);   // second read moved, first intact
    const drift = guard().res.plist_drift;
    expect(drift).toHaveLength(1);
    expect(drift[0]).toContain('14:30');
  });

  it('matches an hourly job on the minute, with no hour to compare', () => {
    writeInstaller({ 'utilita-balance': '*:05,*:35' });
    writePlist('utilita-balance', ['*:05', '*:35']);
    expect(guard().res.plist_drift).toEqual([]);
  });

  it('ignores the weekday on a once-a-week job and still checks its time', () => {
    writeInstaller({ 'payment-run': 'Fri 21:00' });
    writePlist('payment-run', ['21:00']);
    expect(guard().res.plist_drift).toEqual([]);
    writePlist('payment-run', ['16:00']);          // the pre-18 Sep 2026 time
    expect(guard().res.plist_drift[0]).toContain('16:00');
  });

  it('reports a job that is not installed as NOT CHECKED, never as agreeing', () => {
    writeInstaller({ 'estate-drift': '7:00' });
    mkdirSync(join(box, 'LaunchAgents'), { recursive: true });   // readable, but empty
    const { res } = guard();
    expect(res.plist_drift).toEqual([]);
    expect(res.plist_unchecked.join(' ')).toContain('estate-drift');
    expect(res.plist_unchecked.join(' ')).toContain('not installed');
  });

  it('reports an unreadable installer as NOT CHECKED rather than clean', () => {
    writePlist('estate-drift', ['6:25']);          // no installer written
    const { res } = guard();
    expect(res.plist_drift).toEqual([]);
    expect(res.plist_unchecked).toHaveLength(1);
    expect(res.plist_unchecked[0]).toContain('cannot read');
  });

  it('reports a corrupt plist as NOT CHECKED rather than agreeing', () => {
    writeInstaller({ 'estate-drift': '7:00' });
    mkdirSync(join(box, 'LaunchAgents'), { recursive: true });
    writeFileSync(join(box, 'LaunchAgents', 'com.kevinbrittain.estate-drift.plist'),
      'not a plist at all');
    const { res } = guard();
    expect(res.plist_drift).toEqual([]);
    expect(res.plist_unchecked[0]).toContain('unreadable');
  });
});
