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
import { readFileSync } from 'node:fs';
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

  // The three files 1583 named must not pin themselves BELOW the suite cap again:
  // a per-test `}, 30000)` override silently caps a case under the global.
  it('the files the gate kept failing hold no cap below the suite cap', () => {
    const files = [
      'tests/content-engine-spotify-waits.test.js',
      'tests/content-engine-crossed-records.test.js',
      'tests/padel-paid.test.js',
    ];
    const tooTight = [];
    for (const f of files) {
      const src = read(f);
      // a trailing per-test timeout: `}, 30000);`
      for (const m of src.matchAll(/\}\s*,\s*([\d_]+)\s*\)\s*;/g)) {
        const ms = Number(m[1].replace(/_/g, ''));
        if (ms >= 1000 && ms < 90_000) tooTight.push(`${f}: }, ${ms})`);
      }
      // a file-level pin: vi.setConfig({ testTimeout: N })
      for (const m of src.matchAll(/setConfig\(\{[^}]*?(?:test|hook)Timeout:\s*([\d_]+)/g)) {
        const ms = Number(m[1].replace(/_/g, ''));
        if (ms < 90_000) tooTight.push(`${f}: setConfig ${ms}`);
      }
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
