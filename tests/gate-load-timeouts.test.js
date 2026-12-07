// A TIMEOUT IS NOT AN ASSERTION (finding 20261204-build-slot-1583).
//
// The merge gate runs the whole suite under heavy parallel load: 553 s of wall
// clock for 5,740 s of test time on 4 Dec 2026. A case that passes in 8 s on its
// own can sit far longer there waiting for a core, and when it crosses the cap the
// gate reports a failed FILE with zero failed TESTS. That reads exactly like a
// real red, and it is the more expensive of the two to misread:
//
//   4 Dec  PR #1086 went red twice on a DIFFERENT set of three files each time
//          (content-engine-spotify-waits, content-engine-crossed-records,
//          padel-paid). All pass alone. None are touched by that PR.
//   28 Nov four PRs (998, 1005, 1013, 1015) went red on fixer-second-review.test.js
//          reporting a failed file with no failed test.
//   5 Dec  the gate on PR #1087 died with subprocess.TimeoutExpired after exactly
//          1800 s. Nothing was tested, the reviewer never ran, the PR was closed,
//          and four findings that each held a written, passing fix went back on
//          the queue.
//
// Two caps, one fault. These guard both, because raising a file as it shows up is
// whack-a-mole across 447 test files and the queue has played that game four times.
//
// Nothing here runs the suite: it reads the two settings that decide the caps.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

describe('the suite-wide cap holds under the merge gate\'s load', () => {
  it('vitest.config.js gives every test at least 90 s', () => {
    const m = read('vitest.config.js').match(/testTimeout:\s*([\d_]+)/);
    expect(m, 'vitest.config.js must set testTimeout explicitly').toBeTruthy();
    expect(Number(m[1].replace(/_/g, ''))).toBeGreaterThanOrEqual(90_000);
  });

  // Vitest's hook default is 10 s, tighter than its test default, and a beforeAll
  // that builds a scratch git repository or starts Chromium is the same slow work.
  it('vitest.config.js gives every hook at least 90 s', () => {
    const m = read('vitest.config.js').match(/hookTimeout:\s*([\d_]+)/);
    expect(m, 'vitest.config.js must set hookTimeout explicitly').toBeTruthy();
    expect(Number(m[1].replace(/_/g, ''))).toBeGreaterThanOrEqual(90_000);
  });

  // EVERY test file, not the three 1583 named (the reviewer's round-1 send-back, 6 Dec 2026:
  // "many test files still pin caps below the new 90s suite cap; the guard checks only three
  // named files"). A FILE-LEVEL pin exists to RAISE the cap above the global, so one BELOW the
  // global is always wrong: it reintroduces exactly the cap this morning's change removed.
  // Measured when this was written: 7 such pins in 4 files (agent-browser-labelis,
  // job-queue, job-queue-sweep, job-schedule-grading), all raised to 90s in the same PR.
  it('no test file pins its own cap below the suite cap', () => {
    const dir = join(root, 'tests');
    const tooTight = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.test.js')) continue;
      const src = readFileSync(join(dir, name), 'utf8');
      for (const block of src.matchAll(/setConfig\(\{([^}]*)\}/g)) {
        for (const m of block[1].matchAll(/(test|hook)Timeout:\s*([\d_]+)/g)) {
          const ms = Number(m[2].replace(/_/g, ''));
          if (ms < 90_000) tooTight.push(`${name}: ${m[1]}Timeout ${ms}`);
        }
      }
    }
    expect(tooTight).toEqual([]);
  });

  // Per-test pins, in EVERY test file (the reviewer's round-2 send-back, 6 Dec 2026: "many
  // per-test caps of 20-60s remain, because the guard only scans four named files"). It named
  // 13 places; the scan found 86 pins below 90 s in 27 files, all raised to 90 s in the same PR.
  // A per-test pin is the third argument of it()/test(), written either as the closing
  // `}, 60000);` on its own line or as an options object `it('...', { timeout: 30000 }, ...)`.
  // A pin of 1 s or less is a deliberate fast-fail, not a cap, and is left alone.
  it('no test in any file pins its own cap below the suite cap', () => {
    const dir = join(root, 'tests');
    const tooTight = [];
    const ms = (raw) => Number(raw.replace(/_/g, ''));
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.test.js') || name === 'gate-load-timeouts.test.js') continue;
      const lines = readFileSync(join(dir, name), 'utf8').split('\n');
      lines.forEach((line, i) => {
        const close = line.match(/^\s*\}\)?\s*,\s*([\d_]{4,})\s*\)\s*;?\s*(\/\/.*)?$/);
        if (close && ms(close[1]) > 1000 && ms(close[1]) < 90_000) tooTight.push(`${name}:${i + 1}: ${ms(close[1])}`);
        const opts = line.match(/\b(?:it|test)(?:\.\w+)?\([^)]*\{\s*timeout:\s*([\d_]+)/);
        if (opts && ms(opts[1]) > 1000 && ms(opts[1]) < 90_000) tooTight.push(`${name}:${i + 1}: ${ms(opts[1])}`);
      });
    }
    expect(tooTight).toEqual([]);
  });
});

describe('the gate does not read its own expiry as a red suite', () => {
  it('each half of the suite gets more than sh()\'s 1800 s default', () => {
    const src = read('scripts/fixer-merge.py');
    const m = src.match(/^SUITE_TIMEOUT\s*=\s*(\d+)/m);
    expect(m, 'fixer-merge.py must name its suite timeout').toBeTruthy();
    expect(Number(m[1])).toBeGreaterThan(1800);
  });

  // BOTH merge gates, not just this one (the reviewer's round-1 send-back: "The same 1800s
  // suite wall stays in the other merge gate (merge-pr.py)"). merge-pr.py is what Kevin's
  // approved MERGE cards actually run through, so leaving its twin at 1800 would have left the
  // fault exactly where it costs him a tap that does nothing.
  it('the other merge gate gets the same wall', () => {
    const src = read('scripts/merge-pr.py');
    const m = src.match(/^SUITE_TIMEOUT\s*=\s*(\d+)/m);
    expect(m, 'merge-pr.py must name its suite timeout').toBeTruthy();
    expect(Number(m[1])).toBeGreaterThan(1800);
  });

  it('both the vitest and the browser half are run with it', () => {
    const src = read('scripts/fixer-merge.py');
    // the two sh() calls that start a suite each pass timeout=SUITE_TIMEOUT
    const vitest = src.match(/"npx",\s*"vitest",\s*"run"[\s\S]{0,400}?\)\n/);
    const browser = src.match(/"npx",\s*"playwright",\s*"test"[\s\S]{0,400}?\)\n/);
    expect(vitest, 'the vitest call must be findable').toBeTruthy();
    expect(browser, 'the playwright call must be findable').toBeTruthy();
    expect(vitest[0]).toMatch(/timeout=SUITE_TIMEOUT/);
    expect(browser[0]).toMatch(/timeout=SUITE_TIMEOUT/);
  });
});

// A FIXTURE DATE COMPARED WITH THE CLOCK IS A TIME BOMB (finding 20261206-phase-4-1603).
//
// tenant_notice_problem (scripts/agent-dispatch.py) refuses a notice whose visit date has
// already passed. Three fixtures in tests/six-rulings-checks.test.js hardcoded the 4th of
// December 2026, so they passed every run until that day and failed every run after.
// On 6 Dec that turned MAIN red, and because the merge gate tests origin/main + the PR,
// the red landed on every open pull request at once: PR #1086's gate, and PR #1081's,
// whose MERGE card Kevin had already approved on 3 Dec. Same family as the caps above:
// a red that says nothing about the code, and the expensive kind to misread.
//
// The sibling files build the date with a day(n) helper relative to today
// (tests/agent-dispatch-submit-rules.test.js:41). This keeps it that way.
describe('no test fixture hands the clock a date that will go stale', () => {
  it('no --tenant-notice date is hardcoded in any test file', () => {
    const dir = join(root, 'tests');
    const offenders = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.test.js')) continue;
      const src = readFileSync(join(dir, name), 'utf8');
      // a notice value that opens with a literal calendar date, however it is passed
      const re = /(?:tenant_notice\s*=\s*|--tenant-notice\s+|NOTICE\s*=\s*)["'](\d{4}-\d{2}-\d{2})/g;
      for (const m of src.matchAll(re)) offenders.push(`${name}: ${m[1]}`);
    }
    expect(offenders).toEqual([]);
  });
});
