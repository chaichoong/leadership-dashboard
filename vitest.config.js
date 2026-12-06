import { defineConfig } from 'vitest/config';
import ClockSkewReporter from './tests/clock-skew-reporter.js';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.js'],
    // 'default' keeps the normal output; the second one adds a banner when the
    // Mac slept mid-run, so a suspended run stops reading as a real failure.
    // See tests/clock-skew-reporter.js for the incident that caused it.
    reporters: ['default', new ClockSkewReporter()],
    // 90 s, not vitest's 5 s default (29 Sep 2026; raised from 30 s on 6 Dec 2026,
    // finding 20261204-build-slot-1583). Many tests start a Python, git, node or
    // Chromium process, and on this Mac under load (load average 20 to 27 on
    // 29 Sep) the Content Engine publish selftest alone took 4.9 s. Two tests
    // timed out at 5 s and the merge gate refused a PR that did not touch them.
    //
    // 30 s was still too tight for the MERGE GATE, which is the only run that
    // matters here: it took 553 s of wall clock for 5,740 s of test time, so a
    // case that passes in 8 s alone can sit far longer waiting for a core. On
    // 4 Dec the gate on PR #1086 went red twice on a DIFFERENT set of three
    // files each time (content-engine-spotify-waits, content-engine-crossed-
    // records, padel-paid), each of which passes alone, and on 28 Nov four PRs
    // went red on fixer-second-review.test.js reporting a failed FILE with zero
    // failed TESTS, which is a timeout and not an assertion. Raising each file
    // as it shows up is whack-a-mole across 447 test files; the cap itself is
    // the fault, so it moves once, here.
    //
    // A hung test still fails, in 90 s instead of 30. Nothing that passes gets
    // slower: a timeout only ever shortens a run that was going to fail.
    testTimeout: 90_000,
    // Vitest's hook default is 10 s, far tighter than the test default, and a
    // beforeAll that builds a scratch git repository or starts Chromium is
    // exactly the slow-under-load work above. Same reasoning, same number.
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
