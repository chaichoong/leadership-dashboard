import { defineConfig } from 'vitest/config';
import ClockSkewReporter from './tests/clock-skew-reporter.js';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.js'],
    // 'default' keeps the normal output; the second one adds a banner when the
    // Mac slept mid-run, so a suspended run stops reading as a real failure.
    // See tests/clock-skew-reporter.js for the incident that caused it.
    reporters: ['default', new ClockSkewReporter()],
    // 30 s, not vitest's 5 s default (29 Sep 2026). Many tests start a Python or
    // git process, and on this Mac under load (load average 20 to 27 that day)
    // the Content Engine publish selftest alone took 4.9 s. Two tests timed out
    // at 5 s and the merge gate refused a PR that did not touch them. A hung test
    // still fails, in 30 s instead of 5.
    //
    // 90 s since 17 Dec 2026, and the SAME INCIDENT one size up (findings
    // 20261216-phase-4-1697 and 20261212-queue-fixer-1665). The merge gate refused
    // PRs 1101, 1105, 1109, 1110, 1111 and 1112 — four reds each, which is the
    // robot's stop — on test files none of them touched, and every one of those
    // files passes alone in 10 to 11 s. The reds named a DIFFERENT set of files on
    // each run (main-checkout-at-start, scheduled-tasks-tracked, compliance-watch,
    // content-engine-review-gaps), and the recorded failure was FILE > DESCRIBE with
    // no leaf test name, which is a budget running out and not an assertion. The gate
    // runs between 02:00 and 03:10 and again at 09:48, beside the wrapped slot jobs:
    // tests/main-checkout-at-start.test.js took 22.4 s at the gate's own concurrency
    // with nothing else on the Mac, against a per-test budget of 30 s. 90 s is what
    // fourteen of this suite's own subprocess-heavy files already set for themselves
    // (vi.setConfig at the top of adobe-assign, job-queue, prod-walk, the browser
    // files), so this stops the default being the odd one out and leaves nothing to
    // sweep file by file. A hung test still fails, in 90 s instead of 30, which is
    // well inside the 5-minute DURATION_CEILING_MS the clock-skew reporter treats as
    // the line between a slow morning and a suspension.
    testTimeout: 90_000,
    // NEVER SET AT ALL until 17 Dec 2026, so every beforeAll/afterAll in the suite ran
    // on vitest's 10 s default — a THIRD of the per-test budget, on the hooks that build
    // and tear down scratch git repositories. A hook that runs out is reported against the
    // describe block with no leaf test name, which is exactly the shape the gate recorded
    // when it refused those six pull requests: tests/main-checkout-at-start.test.js builds
    // 16 scratch repos (a bare origin, two clones and several commits each) and removes the
    // lot in one afterAll. Same number as testTimeout, because the work is the same work.
    hookTimeout: 90_000,
    // One event-loop turn after every test: see tests/setup-yield.js.
    // Git's repository variables never reach a test: see tests/setup-git-env.js.
    // The estate's real state folders never take a test's write: see tests/setup-state-dirs.js.
    setupFiles: ['tests/setup-git-env.js', 'tests/setup-state-dirs.js', 'tests/setup-yield.js'],
    // Once before the run and once after: the run fails if any test changed this repository's own
    // git settings (core.bare, core.hooksPath, user.*, commit.gpgsign). See the file for 2 Oct 2026.
    globalSetup: ['tests/real-repo-config-tripwire.js'],
  },
});
