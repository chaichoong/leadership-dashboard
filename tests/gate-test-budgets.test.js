// THE GATE'S REDS WERE TIME RUNNING OUT, NOT CODE
//
// Findings 20261216-phase-4-1697 (critical) and 20261212-queue-fixer-1665. Between 8 and 17 Dec 2026
// the merge gate refused SIX pull requests — 1101, 1105, 1109, 1110, 1111 and 1112 — four reds each,
// which is scripts/merge-approved.py's stop, so six MERGE cards Kevin had already approved went quiet.
// None of the reds was an assertion. Each named a different set of files, none of which the pull
// request touched, and every one of those files passes alone in 10 to 11 seconds. Main itself was
// green throughout: 447 files and 9808 tests on origin/main f3f4a39f, exit 0.
//
// Two separate faults, one per finding, and a test each below.
//
//   1697 — THE COST. tests/main-checkout-at-start.test.js ran the real refresh-main-checkout.py CLI
//          in all 16 cases, and each of those asks runs_in_flight() who else is working from the
//          checkout: a `ps` over every process on the Mac and an `lsof -d cwd` over every python,
//          bash, zsh and node on it, the second with a 60-second timeout of its own. 32 machine-wide
//          probes for 16 cases, only four of which are about busy detection at all.
//   1665 — THE BUDGET. The per-test budget was 30 s against a file measured at 22.4 s under the
//          gate's own concurrency, and hookTimeout was NEVER SET, so every beforeAll and afterAll in
//          the suite ran on vitest's 10-second default — a third of the per-test budget, on the hooks
//          that build and remove scratch git repositories.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import config from '../vitest.config.js';

describe('finding 20261216-phase-4-1697: a case that is not about busy detection asks the machine nothing', () => {
  it('only the busy-detection cases run the real at-start CLI, and the rest inject an idle list', () => {
    // at_start has taken a hooks parameter since the file was written; the cases that do not care who
    // else is running now use it instead of paying ps and lsof. Four cases still run the real CLI,
    // because what they prove IS the busy check: an in-flight run, the start after it ends, a queued
    // waiter, and the idle-shell attack. Before this change there were thirteen.
    const src = readFileSync(resolve(__dirname, 'main-checkout-at-start.test.js'), 'utf8');
    const body = src.slice(src.indexOf('describe('));   // the helpers above define both names
    const real = body.match(/(?<![A-Za-z])atStart\(/g) || [];
    const idle = body.match(/(?<![A-Za-z])atStartIdle\(/g) || [];
    expect(real.length).toBeLessThanOrEqual(4);
    // The control: a file that called neither would read as a pass for ever.
    expect(idle.length).toBeGreaterThanOrEqual(8);
  });
});

describe('finding 20261212-queue-fixer-1665: the suite\'s budgets leave headroom over the slowest measured file', () => {
  // tests/main-checkout-at-start.test.js, measured 16 Dec 2026 at the gate's own concurrency.
  const WORST_MEASURED_MS = 22_405;
  const HEADROOM = 3;

  it('a test and a hook each get at least three times that, and a hook gets a budget at all', () => {
    expect(config.test.testTimeout).toBeGreaterThanOrEqual(WORST_MEASURED_MS * HEADROOM);
    // Unset means vitest's 10 s default, which is what it was until 17 Dec 2026.
    expect(config.test.hookTimeout).toBeDefined();
    expect(config.test.hookTimeout).toBeGreaterThanOrEqual(WORST_MEASURED_MS * HEADROOM);
    // And both stay under the ceiling tests/clock-skew-reporter.js treats as proof of a suspended Mac
    // rather than a slow morning, so a genuine hang is still caught and still reads as a hang.
    const CEILING_MS = 5 * 60 * 1000;
    expect(config.test.testTimeout).toBeLessThan(CEILING_MS);
    expect(config.test.hookTimeout).toBeLessThan(CEILING_MS);
  });
});
