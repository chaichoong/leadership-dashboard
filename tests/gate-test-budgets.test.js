// THE GATE'S OWN TIME BUDGETS MUST NOT BE A RACE AGAINST THE MACHINE
//
// Findings 20261216-phase-4-1697 (critical) and 20261212-queue-fixer-1665. Between 8 and 17 Dec
// 2026 the merge gate refused SIX pull requests — 1101, 1105, 1109, 1110, 1111 and 1112 — four
// reds each, which is scripts/merge-approved.py's stop, so six MERGE cards Kevin had already
// approved went quiet. None of the reds was an assertion. Each named a different set of test
// files, none of which the pull request touched, and every one of those files passes alone in
// 10 to 11 seconds. tests/main-checkout-at-start.test.js was measured at 22.4 s at the gate's own
// concurrency with nothing else on the Mac, against a 30 s per-test budget and vitest's unset
// 10 s hook budget.
//
// A budget sized at the measured worst case is not a budget, it is a coin toss, and the cost of
// losing it is a whole morning's queue. So the two budgets are asserted here against that
// measurement rather than left to whoever edits the config next: a per-test and a per-hook budget
// each at least three times the slowest file this suite has been measured at under gate load.
//
// This file fails on the code before it: testTimeout read 30_000 and hookTimeout was never set at
// all, so every beforeAll and afterAll in the suite — including the one that removes 16 scratch
// git repositories — ran on vitest's 10 s default.
import { describe, it, expect } from 'vitest';
import config from '../vitest.config.js';

// tests/main-checkout-at-start.test.js, measured 16 Dec 2026 at the gate's own concurrency.
const WORST_MEASURED_MS = 22_405;
const HEADROOM = 3;

describe('findings 1697/1665: the suite\'s time budgets leave headroom over the slowest measured file', () => {
  it('a test gets at least three times the slowest file measured under gate load', () => {
    expect(config.test.testTimeout).toBeGreaterThanOrEqual(WORST_MEASURED_MS * HEADROOM);
  });

  it('a hook gets its own budget, and the same headroom', () => {
    // Unset means vitest's 10 s default, which is a THIRD of the per-test budget on the hooks that
    // build and tear down scratch repositories. An overrunning hook is reported against the describe
    // block with no leaf test name, which is the shape the gate recorded on all six refusals.
    expect(config.test.hookTimeout).toBeDefined();
    expect(config.test.hookTimeout).toBeGreaterThanOrEqual(WORST_MEASURED_MS * HEADROOM);
  });

  it('and both stay under the ceiling that reads as a suspended Mac, so a hang is still caught', () => {
    // tests/clock-skew-reporter.js treats five minutes as proof of a suspension rather than a slow
    // morning. A budget above that would turn a genuine hang into a sleep banner.
    const CEILING_MS = 5 * 60 * 1000;
    expect(config.test.testTimeout).toBeLessThan(CEILING_MS);
    expect(config.test.hookTimeout).toBeLessThan(CEILING_MS);
  });
});
