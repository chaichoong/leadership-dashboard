// merge-pr.py: the one way an interactive session merges a PR.
//
// Regression origin: 29 Sep 2026. 405 of the 472 changes that reached main in
// the previous 30 days arrived by `gh pr merge --squash` from an interactive
// Claude session, and nothing tested that route (scripts/pre-push gates only a
// direct push to main; no GitHub workflow runs the tests). merge-pr.py runs the
// robot fixer's proven gate on the merge result, walks the pages the PR touches,
// and merges only when that is green. Two independent reviews (29 Sep 2026)
// found the false greens and false refusals each block below now pins.
//
// What must never happen, and is driven here:
//   * GREEN ON NOTHING: a walk that did not run, timed out, or cannot be read
//     counts as a pass. It must be "cannot judge" = refused.
//   * A WARN PASSES SILENTLY, or a FAIL hides behind a live WARN that shares
//     its reasons ("Loading..." on a panel that never renders).
//   * AN OLD FAILURE EXCUSES A NEW ONE: status alone, a capped error list, or a
//     second copy of one error all hid new errors. Reasons AND counts compared.
//   * A FLAKY TEST, A GATE THAT COMES AND GOES, A NEW PAGE OR A 404 WORDED
//     DIFFERENTLY refuses a good PR.
//   * A SKIPPED RETRY PASSES as green.
//   * THE TESTED TREE IS NOT THE MERGED TREE.
//   * A LEAK: the merge tree, a half-built worktree, the local server, test
//     workers and Playwright's detached web server survive a timeout or an
//     interrupt; or a sweep removes the queue fixer's own worktree.
//   * THE --delete-branch TRAP (3 and 4 Sep 2026): only the REMOTE branch goes.
//   * A PRIVATE NAME IN THE SQUASH MESSAGE (29 Sep 2026): the title, body or a
//     commit message names someone on the roster, or the refusal repeats it.
//
// Nothing here contacts GitHub or the network: `gh` and `npx` are stubs first
// on PATH, "origin" is a bare repo on disk, the fixer module is a fake, and
// prod-walk.js / affected-pages.py are fakes inside a real merge tree served on
// 127.0.0.1.

import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts/merge-pr.py');
const scratch = [];
afterAll(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }); });

// The yield after each test that stops the vitest worker RPC timing out lives in
// tests/setup-yield.js, loaded for every file by vitest.config.js.
const tmp = (p) => { const d = mkdtempSync(join(tmpdir(), p)); scratch.push(d); return d; };

const LOAD = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("merge_pr", ${JSON.stringify(SCRIPT)})
mp = importlib.util.module_from_spec(spec); spec.loader.exec_module(mp)
`;

function py(code, input) {
  const r = spawnSync('python3', ['-c', LOAD + code], { input: input == null ? '' : JSON.stringify(input), encoding: 'utf8', timeout: 60000 });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

// ─── the pure decision ────────────────────────────────────────────────

function verdicts(cases) {
  return py(`
out = []
for c in json.load(sys.stdin):
    main_ids = set(c["mainIds"]) if c.get("mainIds") is not None else None
    ok, why = mp.verdict(c["gate"], c.get("walk"), c.get("live"), c.get("regate"), main_ids)
    f = mp.walk_findings(c.get("walk"), c.get("live"), c.get("regate"), main_ids) if c.get("walk") is not None else None
    out.append({"merge": ok, "why": why, "findings": f,
                "recheck": mp.recheck_ids(c.get("walk"), main_ids) if c.get("walk") else []})
print(json.dumps(out))
`, cases);
}

const page = (id, status, extra = {}) => ({ id, status, consoleErrors: [], leaks: [], softLeaks: [], failedRequests: [], chars: 900, ...extra });
const walked = (pages, { exit = null, bootErrors = [], scope = 'some', extra = {} } = {}) => ({
  scope, requested: pages.map(p => p.id),
  exit: exit ?? (pages.some(p => p.status === 'FAIL') ? 1 : 0), timedOut: false,
  result: { ok: !pages.some(p => p.status === 'FAIL'), ran: true, pagesWalked: pages.length,
            counts: {}, writesBlocked: 0, bootErrors, pages, ...extra },
});
const liveRun = (pages, opts = {}) => {
  const w = walked(pages, opts);
  delete w.scope;
  return w;
};
const LOCAL = 'http://127.0.0.1:51234';
const LIVE = 'https://app.operationsdirector.co.uk';
const loading = (id, status = 'WARN') => page(id, status, { gate: 'still loading' });

describe('verdict: what the gate decides from what it saw', () => {
  const green = walked([page('pnl', 'PASS'), page('tasks', 'PASS')]);
  const cases = {
    'vitest or browser red': { gate: false, walk: null },
    'red even when the walk would be green': { gate: false, walk: green },
    'scope none: no walk needed': { gate: true, walk: { scope: 'none' } },
    'walk green': { gate: true, walk: green },
    'walk ran:false (never signed in)': { gate: true, walk: { scope: 'all', requested: [], exit: 3, timedOut: false,
      result: { ok: false, ran: false, reason: 'NOT SIGNED IN' } } },
    // ran:false decides on its own, whatever the exit code and page list say.
    'walk ran:false with exit 0 and pages listed': { gate: true,
      walk: { ...green, result: { ...green.result, ran: false, reason: 'stopped' } } },
    'walk timed out': { gate: true, walk: { ...green, timedOut: true, exit: null } },
    'walk output unreadable': { gate: true, walk: { ...green, result: null } },
    'walk exit 2': { gate: true, walk: { ...green, exit: 2 } },
    'walk exit 1 with no failing page (stopped early)': { gate: true, walk: walked([page('pnl', 'PASS')], { exit: 1 }) },
    'a page never reached': { gate: true, walk: walked([page('pnl', 'FAIL', { error: 'not reached: the 8-minute budget ran out first' })]) },
    'an asked-for page missing from the walk': { gate: true, walk: { ...walked([page('pnl', 'PASS')]), requested: ['pnl', 'tasks'] } },
    'a page the walk does not know, failing both sides': { gate: true,
      walk: walked([page('old-page', 'FAIL', { error: 'not in PAGE_REGISTRY' })]),
      live: liveRun([page('old-page', 'FAIL', { error: 'not in PAGE_REGISTRY' })]) },
    'affected-pages could not judge': { gate: true, walk: { scope: null, error: 'cannot tell which pages the PR touches' } },
    // ── reasons, not status ──
    'same error on both sites, told apart only by host, port, query and line:col': { gate: true,
      walk: walked([page('pnl', 'FAIL', { consoleErrors: [`TypeError: x is undefined @ ${LOCAL}/js/pnl.js?v=2.1:120:7`] }), page('tasks', 'PASS')]),
      live: liveRun([page('pnl', 'FAIL', { consoleErrors: [`TypeError: x is undefined @ ${LIVE}/js/pnl.js?v=2.0:118:3`] })]) },
    // Python's server and GitHub Pages word the same 404 differently.
    'the same 404, worded by two different servers': { gate: true,
      walk: walked([page('pnl', 'FAIL', { consoleErrors: [`Failed to load resource: the server responded with a status of 404 (File not found) @ ${LOCAL}/js/gone.js`] })]),
      live: liveRun([page('pnl', 'FAIL', { consoleErrors: [`Failed to load resource: the server responded with a status of 404 (Not Found) @ ${LIVE}/js/gone.js`] })]) },
    'a NEW error on a page that already fails live for another reason': { gate: true,
      walk: walked([page('pnl', 'FAIL', { consoleErrors: ['TypeError: x is undefined @ /js/pnl.js', 'ReferenceError: newThing is not defined @ /js/pnl.js'] })]),
      live: liveRun([page('pnl', 'FAIL', { consoleErrors: ['TypeError: x is undefined @ /js/pnl.js'] })]) },
    'page went blank, live fails only on a console error': { gate: true,
      walk: walked([page('pnl', 'FAIL', { chars: 3, consoleErrors: ['TypeError: x @ /js/pnl.js'] })]),
      live: liveRun([page('pnl', 'FAIL', { consoleErrors: ['TypeError: x @ /js/pnl.js'] })]) },
    // Review 2, item 1: a panel that never renders but still reads "Loading..."
    // shares live's WARN gate reason. A FAIL is never excused by a WARN live.
    'FAIL here (never rendered, still reads Loading...), WARN live on the same gate': { gate: true,
      walk: walked([loading('tasks', 'FAIL')]), live: liveRun([loading('tasks')]) },
    // Review 3, item 2: a hidden panel still has innerText, so only prod-walk's
    // `rendered` flag tells a panel that never showed from one that did.
    'never rendered here, live renders but fails on the same console error': { gate: true,
      walk: walked([page('pnl', 'FAIL', { rendered: false, consoleErrors: ['TypeError: x @ /js/pnl.js'] })]),
      live: liveRun([page('pnl', 'FAIL', { rendered: true, consoleErrors: ['TypeError: x @ /js/pnl.js'] })]) },
    // ── counts and truncation (review 2, item 2) ──
    'one more copy of an error live already has': { gate: true,
      walk: walked([page('pnl', 'FAIL', { consoleErrors: ['TypeError: x @ /js/pnl.js:1:1', 'TypeError: x @ /js/pnl.js:9:9'], consoleErrorCount: 2 })]),
      live: liveRun([page('pnl', 'FAIL', { consoleErrors: ['TypeError: x @ /js/pnl.js:1:1'], consoleErrorCount: 1 })]) },
    'more leaks here than live, same snippets': { gate: true,
      walk: walked([page('pnl', 'FAIL', { leaks: ['Total: £NaN'], leakCount: 3 })]),
      live: liveRun([page('pnl', 'FAIL', { leaks: ['Total: £NaN'], leakCount: 1 })]) },
    'an error list truncated here': { gate: true,
      walk: walked([page('pnl', 'FAIL', { consoleErrors: ['a'], truncated: true })]),
      live: liveRun([page('pnl', 'FAIL', { consoleErrors: ['a'] })]) },
    'an error list truncated live': { gate: true,
      walk: walked([page('pnl', 'FAIL', { consoleErrors: ['a'] })]),
      live: liveRun([page('pnl', 'FAIL', { consoleErrors: ['a'], truncated: true })]) },
    'more boot errors here than live, same text': { gate: true,
      walk: walked([page('pnl', 'PASS')], { bootErrors: ['pageerror: boom'], extra: { bootErrorCount: 4 } }),
      live: liveRun([page('pnl', 'PASS')], { bootErrors: ['pageerror: boom'], extra: { bootErrorCount: 1 } }) },
    'boot error list truncated': { gate: true,
      walk: walked([page('pnl', 'PASS')], { bootErrors: ['pageerror: boom'], extra: { bootTruncated: true } }),
      live: liveRun([page('pnl', 'PASS')], { bootErrors: ['pageerror: boom'] }) },
    // ── WARN pages ──
    'a page stuck on Loading in the merge result, PASS live': { gate: true,
      walk: walked([loading('tasks')]), live: liveRun([page('tasks', 'PASS')]) },
    'a page at its sign-in screen on both sites': { gate: true,
      walk: walked([page('agents', 'WARN', { gate: 'asks who is viewing' })]),
      live: liveRun([page('agents', 'WARN', { gate: 'asks who is viewing' })]) },
    // The two sign-ins the walk can never pass (2 Oct 2026): "not checked", never "problems".
    'two pages behind a sign-in the walk cannot pass, live too': { gate: true,
      walk: walked([page('comms', 'WARN', { gate: 'asks for a Google sign-in' }), page('crm', 'WARN', { gate: 'shows its own sign-in screen' })]),
      live: liveRun([page('comms', 'WARN', { gate: 'asks for a Google sign-in' }), page('crm', 'WARN', { gate: 'shows its own sign-in screen' })]) },
    'a sign-in page beside a page that is really broken live': { gate: true,
      walk: walked([page('comms', 'WARN', { gate: 'asks for a Google sign-in' }), page('pnl', 'FAIL', { consoleErrors: ['TypeError: x is undefined @ /js/pnl.js'] })]),
      live: liveRun([page('comms', 'WARN', { gate: 'asks for a Google sign-in' }), page('pnl', 'FAIL', { consoleErrors: ['TypeError: x is undefined @ /js/pnl.js'] })]) },
    // Property Manager is a page the walk IS built to sign in to: the same gate there means a sign-in broke.
    'a page the walk should sign in to shows its sign-in screen, live too': { gate: true,
      walk: walked([page('property-manager', 'WARN', { gate: 'shows its own sign-in screen' })]),
      live: liveRun([page('property-manager', 'WARN', { gate: 'shows its own sign-in screen' })]) },
    'comms shows the gate that belongs to crm, live too': { gate: true,
      walk: walked([page('comms', 'WARN', { gate: 'shows its own sign-in screen' })]),
      live: liveRun([page('comms', 'WARN', { gate: 'shows its own sign-in screen' })]) },
    'comms still loading on both sites': { gate: true,
      walk: walked([loading('comms')]), live: liveRun([loading('comms')]) },
    'a sign-in page that also throws an error, live too': { gate: true,
      walk: walked([page('comms', 'WARN', { gate: 'asks for a Google sign-in', consoleErrors: ['TypeError: y is undefined @ /js/follow-up.js'] })]),
      live: liveRun([page('comms', 'WARN', { gate: 'asks for a Google sign-in', consoleErrors: ['TypeError: y is undefined @ /js/follow-up.js'] })]) },
    'a new bare NaN (soft leak), PASS live': { gate: true,
      walk: walked([page('pnl', 'WARN', { softLeaks: ['Rent this month NaN total'] })]),
      live: liveRun([page('pnl', 'PASS')]) },
    'WARN only for a failed request, PASS live': { gate: true,
      walk: walked([page('pnl', 'WARN', { failedRequests: [`500 ${LOCAL}/api/x`] })]),
      live: liveRun([page('pnl', 'PASS')]) },
    // ── a gate that comes and goes (review 2, item 6) ──
    'only a gate is new, second local walk clears it': { gate: true,
      walk: walked([loading('tasks')]), live: liveRun([page('tasks', 'PASS')]),
      regate: walked([page('tasks', 'PASS')]) },
    'only a gate is new, second local walk still stuck': { gate: true,
      walk: walked([loading('tasks')]), live: liveRun([page('tasks', 'PASS')]),
      regate: walked([loading('tasks')]) },
    'only a gate is new, second local walk broke': { gate: true,
      walk: walked([loading('tasks')]), live: liveRun([page('tasks', 'PASS')]),
      regate: { requested: ['tasks'], exit: 3, timedOut: false, result: { ok: false, ran: false, reason: 'NOT SIGNED IN' } } },
    'a gate AND a console error are new: no second walk can excuse it': { gate: true,
      walk: walked([page('tasks', 'FAIL', { gate: 'still loading', consoleErrors: ['TypeError: y'] })]),
      live: liveRun([page('tasks', 'PASS')]),
      regate: walked([page('tasks', 'PASS')]) },
    // ── a page new in this PR (review 2, item 4) ──
    'a new page FAILS in the merge result': { gate: true, mainIds: ['pnl', 'tasks'],
      walk: walked([page('pnl', 'PASS'), page('brand-new', 'FAIL', { consoleErrors: ['TypeError: z'] })]) },
    'a new page WARNS in the merge result': { gate: true, mainIds: ['pnl', 'tasks'],
      walk: walked([page('pnl', 'PASS'), page('brand-new', 'WARN', { gate: 'asks who is viewing' })]) },
    'a new page WARNS and an old page FAILS the same as live': { gate: true, mainIds: ['pnl', 'tasks'],
      walk: walked([page('pnl', 'FAIL', { consoleErrors: ['TypeError: old'] }), page('brand-new', 'WARN', { gate: 'still loading' })]),
      live: liveRun([page('pnl', 'FAIL', { consoleErrors: ['TypeError: old'] })]) },
    'boot errors, and every walked page is new': { gate: true, mainIds: ['pnl', 'tasks'],
      walk: walked([page('brand-new', 'PASS')], { bootErrors: ['pageerror: boom'] }),
      live: liveRun([page('pnl', 'PASS')], { bootErrors: ['pageerror: boom'] }) },
    // ── boot errors ──
    'a new boot error, every page PASS': { gate: true,
      walk: walked([page('pnl', 'PASS'), page('tasks', 'PASS')], { bootErrors: [`pageerror: boom @ ${LOCAL}/js/shared.js:10:2`] }),
      live: liveRun([page('pnl', 'PASS')], { bootErrors: [] }) },
    'a boot error live has too': { gate: true,
      walk: walked([page('pnl', 'PASS')], { bootErrors: [`pageerror: boom @ ${LOCAL}/js/shared.js:10:2`] }),
      live: liveRun([page('pnl', 'PASS')], { bootErrors: [`pageerror: boom @ ${LIVE}/js/shared.js:11:2`] }) },
    // ── live re-check ──
    'FAIL, live recheck cannot run': { gate: true, walk: walked([page('pnl', 'FAIL', { error: 'x' })]),
      live: { requested: ['pnl'], exit: 2, timedOut: false, result: { ok: false, ran: false, reason: 'no usable token file' } } },
    'FAIL, live recheck never ran': { gate: true, walk: walked([page('pnl', 'FAIL', { error: 'x' })]), live: null },
  };
  const names = Object.keys(cases);
  const got = Object.fromEntries(verdicts(names.map(n => cases[n])).map((v, i) => [names[i], v]));

  it('red tests never merge', () => {
    expect(got['vitest or browser red'].merge).toBe(false);
    expect(got['vitest or browser red'].why).toMatch(/RED/);
    expect(got['red even when the walk would be green'].merge).toBe(false);
  });
  it('green tests with nothing to walk, or a clean walk, merge', () => {
    expect(got['scope none: no walk needed'].merge).toBe(true);
    expect(got['walk green'].merge).toBe(true);
    expect(got['walk green'].recheck).toEqual([]);
  });
  it('a walk that did not happen, or cannot be read, is "cannot judge", never a pass', () => {
    for (const n of ['walk ran:false (never signed in)', 'walk ran:false with exit 0 and pages listed', 'walk timed out',
                     'walk output unreadable', 'walk exit 2', 'walk exit 1 with no failing page (stopped early)',
                     'a page never reached', 'an asked-for page missing from the walk',
                     'a page the walk does not know, failing both sides', 'affected-pages could not judge',
                     'FAIL, live recheck cannot run', 'FAIL, live recheck never ran']) {
      expect(got[n].merge, n).toBe(false);
      expect(got[n].why, n).toMatch(/^cannot judge/);
    }
  });
  it('the same problem on both sites is main\'s, once host, port, query and line:col are stripped', () => {
    const v = got['same error on both sites, told apart only by host, port, query and line:col'];
    expect(v.merge).toBe(true);
    expect(v.findings.alreadyBrokenLive).toEqual(['pnl']);
  });
  it('the same 404 worded by two servers is the same reason', () => {
    const v = got['the same 404, worded by two different servers'];
    expect(v.merge, v.why).toBe(true);
    expect(v.findings.alreadyBrokenLive).toEqual(['pnl']);
  });
  it('a NEW reason on a page that already fails live blocks: status alone would excuse it', () => {
    const v = got['a NEW error on a page that already fails live for another reason'];
    expect(v.merge).toBe(false);
    expect(v.findings.newFailures).toEqual(['pnl']);
    expect(v.findings.newReasons.pnl).toEqual(['console errors: 2 here, 1 live',
                                               'console: ReferenceError: newThing is not defined @ /js/pnl.js']);
  });
  it('a panel gone blank is its own reason, not excused by an old console error', () => {
    expect(got['page went blank, live fails only on a console error'].merge).toBe(false);
    expect(got['page went blank, live fails only on a console error'].findings.newReasons.pnl).toEqual(['blank: under 40 characters']);
  });
  it('a panel prod-walk says never rendered is new, even when live fails on the same error', () => {
    const v = got['never rendered here, live renders but fails on the same console error'];
    expect(v.merge).toBe(false);
    expect(v.findings.newReasons.pnl).toEqual(['not rendered']);
  });
  it('a FAIL here against a WARN live is always new, even with the same gate reason', () => {
    const v = got['FAIL here (never rendered, still reads Loading...), WARN live on the same gate'];
    expect(v.merge).toBe(false);
    expect(v.findings.newReasons.tasks).toEqual(['status: FAIL here, WARN live']);
    // Not a gate-only difference, so no second walk could excuse it.
    expect(v.findings.gateOnly).toEqual([]);
  });
  it('one more DISTINCT error here than live blocks, even when both normalise to the same text', () => {
    expect(got['one more copy of an error live already has'].merge).toBe(false);
    expect(got['one more copy of an error live already has'].findings.newReasons.pnl).toEqual(['console errors: 2 here, 1 live']);
  });
  it('the same error repeated more often here than live does not block (29 Sep 2026)', () => {
    // prod-walk's own counts include repeats, and a page that polls repeats an
    // error a different number of times on each walk. Comparing those counts
    // refused healthy PRs; only distinct entries are compared.
    expect(got['more leaks here than live, same snippets'].merge).toBe(true);
    expect(got['more boot errors here than live, same text'].merge).toBe(true);
  });
  it('a list prod-walk cut short, on either side, cannot be compared', () => {
    for (const n of ['an error list truncated here', 'an error list truncated live', 'boot error list truncated']) {
      expect(got[n].merge, n).toBe(false);
      expect(got[n].why, n).toMatch(/^cannot judge: .*limit/);
    }
  });
  it('WARN pages are re-walked live: a new gate or a new bare NaN blocks', () => {
    const v = got['a page stuck on Loading in the merge result, PASS live'];
    expect(v.recheck).toEqual(['tasks']);
    expect(v.merge).toBe(false);
    expect(v.findings.newReasons.tasks).toEqual(['gate: still loading']);
    expect(v.findings.gateOnly).toEqual(['tasks']);
    expect(got['a new bare NaN (soft leak), PASS live'].merge).toBe(false);
  });
  it('a gate that clears on a second local walk does not block; one still there does', () => {
    expect(got['only a gate is new, second local walk clears it'].merge).toBe(true);
    expect(got['only a gate is new, second local walk still stuck'].merge).toBe(false);
    expect(got['only a gate is new, second local walk still stuck'].findings.newReasons.tasks).toEqual(['gate: still loading']);
    expect(got['only a gate is new, second local walk broke'].why).toMatch(/^cannot judge: the second local walk/);
    const mixed = got['a gate AND a console error are new: no second walk can excuse it'];
    expect(mixed.merge).toBe(false);
    expect(mixed.findings.gateOnly).toEqual([]);
  });
  it('a WARN that live shares is reported, never blocking', () => {
    const v = got['a page at its sign-in screen on both sites'];
    expect(v.merge).toBe(true);
    expect(v.findings.alreadyBrokenLive).toEqual(['agents']);
  });
  // 2 Oct 2026: "2 page(s) show the same problems on the live site: comms, crm" printed on
  // every page-walking merge and was raised with Kevin as two broken pages. Both were healthy:
  // the walk holds no Google session and no page passcode, so it stops at their sign-in.
  it('a page behind a sign-in the walk cannot pass is "not checked", never "problems"', () => {
    const v = got['two pages behind a sign-in the walk cannot pass, live too'];
    expect(v.merge).toBe(true);
    expect(v.findings.alreadyBrokenLive).toEqual(['comms', 'crm']);
    expect(v.findings.signInOnly).toEqual(['comms', 'crm']);
    expect(v.why).toBe('tests green and nothing new; 2 page(s) stop at a sign-in the walk cannot pass, '
      + 'on the live site too, so they were not checked: comms, crm');
  });
  it('a really broken page beside a sign-in page is still called a problem, and each is named once', () => {
    const v = got['a sign-in page beside a page that is really broken live'];
    expect(v.merge).toBe(true);
    expect(v.why).toBe('tests green and nothing new; 1 page(s) show the same problems on the live site, so main '
      + 'already has them: pnl; 1 page(s) stop at a sign-in the walk cannot pass, on the live site too, so they were not checked: comms');
  });
  it('an error behind the sign-in, or a gate the walk is meant to pass, stays a problem', () => {
    const errored = got['a sign-in page that also throws an error, live too'];
    expect(errored.findings.signInOnly).toEqual([]);
    expect(errored.why).toContain('1 page(s) show the same problems on the live site, so main already has them: comms');
    const viewer = got['a page at its sign-in screen on both sites'];
    expect(viewer.findings.signInOnly).toEqual([]);
    expect(viewer.why).toContain('show the same problems on the live site, so main already has them: agents');
    const stuck = got['comms still loading on both sites'];
    expect(stuck.findings.signInOnly).toEqual([]);
    expect(stuck.why).toContain('show the same problems on the live site, so main already has them: comms');
  });
  // Found in review, 2 Oct 2026: keyed on the gate alone, a broken Property Manager or Tasks
  // sign-in on main would have read "cannot pass, not checked". The page decides, not the label.
  // Found in review: the result JSON's list was asserted only as [], which a hard-coded [] passes.
  it('the result JSON lists each not-checked sign-in page by id', () => {
    const both = [page('comms', 'WARN', { gate: 'asks for a Google sign-in' }), page('crm', 'WARN', { gate: 'shows its own sign-in screen' }),
                  page('tasks', 'WARN', { gate: 'asks who is viewing' })];
    const summary = py(`
c = json.load(sys.stdin)
s = mp.walk_summary(c["walk"], c["live"], None, {"comms", "crm", "tasks"})
print(json.dumps({"notChecked": s["notCheckedSignIn"], "already": s["alreadyBrokenLive"]}))
`, { walk: walked(both), live: liveRun(both) });
    expect(summary.notChecked).toEqual(['comms', 'crm']);
    expect(summary.already).toEqual(['comms', 'crm', 'tasks']);
  });
  it('the quiet note is for comms and crm only, each with its own gate', () => {
    const pm = got['a page the walk should sign in to shows its sign-in screen, live too'];
    expect(pm.merge).toBe(true);
    expect(pm.findings.signInOnly).toEqual([]);
    expect(pm.why).toBe('tests green and nothing new; 1 page(s) show the same problems on the live site, so main '
      + 'already has them: property-manager');
    const wrongGate = got['comms shows the gate that belongs to crm, live too'];
    expect(wrongGate.findings.signInOnly).toEqual([]);
    expect(wrongGate.why).toContain('show the same problems on the live site, so main already has them: comms');
  });
  it('failed requests are reported, never blocking', () => {
    const v = got['WARN only for a failed request, PASS live'];
    expect(v.merge).toBe(true);
    expect(v.findings.requestFailures).toEqual([{ id: 'pnl', onlyInMergeResult: ['500 /api/x'] }]);
    expect(v.findings.alreadyBrokenLive).toEqual([]);
  });
  it('a page new in this PR stays out of the live re-walk and is judged alone', () => {
    const fail = got['a new page FAILS in the merge result'];
    expect(fail.merge).toBe(false);
    expect(fail.findings.newFailures).toEqual(['brand-new']);
    expect(fail.recheck).toEqual([]);
    const warn = got['a new page WARNS in the merge result'];
    expect(warn.merge).toBe(true);
    expect(warn.findings.newPagesWarn).toEqual(['brand-new']);
    expect(warn.why).toMatch(/new page\(s\) WARN, reported: brand-new/);
    const both = got['a new page WARNS and an old page FAILS the same as live'];
    expect(both.recheck).toEqual(['pnl']);
    expect(both.merge).toBe(true);
    // The boot comparison still needs a page main has, even if none was walked.
    expect(got['boot errors, and every walked page is new'].recheck).toEqual(['pnl']);
    expect(got['boot errors, and every walked page is new'].merge).toBe(true);
  });
  it('boot errors are judged: new blocks, shared with live does not', () => {
    const v = got['a new boot error, every page PASS'];
    expect(v.recheck).toEqual(['pnl']);
    expect(v.merge).toBe(false);
    expect(v.findings.newFailures).toEqual(['(boot)']);
    expect(got['a boot error live has too'].merge).toBe(true);
  });
});

describe('walk timeout sits after prod-walk\'s own hard stop', () => {
  it('so prod-walk prints its partial result before we kill it', () => {
    const walkSrc = readFileSync(join(ROOT, 'scripts/prod-walk.js'), 'utf8');
    const hardStopMs = Number(walkSrc.match(/const HARD_STOP_MS = (\d+)/)[1]);
    const ours = py('print(json.dumps(mp.WALK_TIMEOUT))');
    expect(ours * 1000).toBeGreaterThan(hardStopMs);
  });
});

describe('the local server proves it serves THIS tree', { timeout: 60_000 }, () => {
  it('a matching nonce passes; a wrong nonce or no nonce file is a mismatch', () => {
    const good = tmp('merge-pr-served-');
    const other = tmp('merge-pr-other-');
    const empty = tmp('merge-pr-empty-');
    writeFileSync(join(good, 'merge-gate-nonce.txt'), 'abc123\n');
    writeFileSync(join(other, 'merge-gate-nonce.txt'), 'somebody-else\n');
    const out = py(`
res = {}
for name, d in json.load(sys.stdin).items():
    port = mp.free_port()
    p = mp.launch_server(d, port)
    try:
        res[name] = mp.wait_served(p, port, "abc123")
    finally:
        mp.stop_group(p)
print(json.dumps(res))
`, { good, other, empty });
    expect(out.good).toBe(null);
    expect(out.other).toMatch(/nonce mismatch/);
    expect(out.empty).toMatch(/HTTP 404/);
  });
});

// ─── stubs: gh, npx, and a real git "origin" on disk ──────────────────

// npx stands in for vitest, the first Playwright run and the --last-failed
// retry. Like the real Playwright, the retry only knows which tests failed if
// .last-run.json sits in test-results/run-<PLAYWRIGHT_PORT>/.
const NPX_STUB = `#!/usr/bin/env python3
import json, os, signal, subprocess, sys, time
D = os.path.dirname(os.path.abspath(__file__))
cfg = json.load(open(os.path.join(D, "suites.json")))
args = sys.argv[1:]
kind = "vitest" if args[:1] == ["vitest"] else ("retry" if "--last-failed" in args else "browser")
def note(line):
    with open(os.path.join(D, "npx-events.log"), "a") as fh:
        fh.write(line + "\\n")
with open(os.path.join(D, "npx-calls.log"), "a") as fh:
    fh.write(json.dumps({"kind": kind, "args": args, "cwd": os.getcwd(),
                         "port": os.environ.get("PLAYWRIGHT_PORT"), "pid": os.getpid()}) + "\\n")
spec = cfg.get(kind) or {}
port = os.environ.get("PLAYWRIGHT_PORT")
if spec.get("hang"):
    if spec.get("grandchild"):
        g = subprocess.Popen(["sleep", "60"])              # same process group
        open(os.path.join(D, "grandchild.pid"), "w").write(str(g.pid))
    if spec.get("detachedServer"):
        s = subprocess.Popen([sys.executable, "-m", "http.server", port, "--bind", "127.0.0.1"],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True)       # like Playwright's webServer
        open(os.path.join(D, "server.pid"), "w").write(str(s.pid))
    if spec.get("ignoreInt"):
        signal.signal(signal.SIGINT, signal.SIG_IGN)
    else:
        def on_int(*_):
            note("INT " + kind)
            sys.exit(130)
        signal.signal(signal.SIGINT, on_int)
    if spec.get("interruptParent"):
        os.kill(os.getppid(), signal.SIGTERM)
    time.sleep(60)
    sys.exit(1)
if kind == "vitest" and spec.get("first") and not os.path.exists(os.path.join(D, "vitest-first-done")):
    open(os.path.join(D, "vitest-first-done"), "w").close()
    print(spec["first"]["out"])
    sys.exit(spec["first"]["exit"])
if kind == "browser" and spec.get("failed") is not None:
    d = os.path.join(os.getcwd(), "test-results", "run-" + port)
    os.makedirs(d, exist_ok=True)
    json.dump({"status": spec.get("status", "failed"), "failedTests": spec["failed"]}, open(os.path.join(d, ".last-run.json"), "w"))
if kind == "retry":
    seed = os.path.join(os.getcwd(), "test-results", "run-" + port, ".last-run.json")
    if not os.path.exists(seed):
        print("no last-run file: would run the WHOLE suite", file=sys.stderr)
        sys.exit(1)
    json.dump(spec["report"], open(os.environ["PLAYWRIGHT_JSON_OUTPUT_FILE"], "w"))
print(spec.get("out", kind + " output"))
sys.exit(spec.get("exit", 0))
`;

function stubs(view, { mergeConfirms = true, mergeExit = 0, suites = {} } = {}) {
  const dir = tmp('merge-pr-bin-');
  writeFileSync(join(dir, 'view.json'), JSON.stringify(view));
  writeFileSync(join(dir, 'suites.json'), JSON.stringify(suites));
  if (!mergeConfirms) writeFileSync(join(dir, 'never-merges'), '');
  const gh = join(dir, 'gh');
  writeFileSync(gh, `#!/bin/bash
D="$(cd "$(dirname "$0")" && pwd)"
printf '%s\\n' "$*" >> "$D/calls.log"
if [ "$1 $2" = "pr view" ]; then
  case "$*" in
    *state,mergedAt*) if [ -f "$D/merged" ]; then echo '{"state":"MERGED","mergedAt":"2026-09-29T00:00:00Z"}'; else echo '{"state":"OPEN","mergedAt":null}'; fi ;;
    *) if [ -f "$D/viewed" ] && [ -f "$D/view-late.json" ]; then cat "$D/view-late.json"; else touch "$D/viewed"; cat "$D/view.json"; fi ;;
  esac
  exit 0
fi
if [ "$1 $2" = "pr merge" ]; then [ -f "$D/never-merges" ] || touch "$D/merged"; echo merged; exit ${mergeExit}; fi
if [ "$1" = "api" ]; then echo '{}'; exit 0; fi
echo "gh stub: unexpected call: $*" >&2
exit 9
`);
  chmodSync(gh, 0o755);
  writeFileSync(join(dir, 'npx'), NPX_STUB);
  chmodSync(join(dir, 'npx'), 0o755);
  const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');
  return {
    dir, calls: () => read('calls.log'), events: () => read('npx-events.log'), read,
    npx: () => read('npx-calls.log').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)),
  };
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// origin/main + a PR branch, a clone for the script's REPO, and the merge tree
// built the way build_merge_result builds it: origin/main, then the PR merged.
// main's js/config.js registers pnl and tasks, so any other page is new.
function gitFixture({ ff = false, pullRef = false, prMessage = null, mainMergedIn = false, mainMovesAgain = false } = {}) {
  const root = tmp('merge-pr-git-');
  const origin = join(root, 'origin.git');
  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  const work = join(root, 'work');
  git(root, 'clone', '--quiet', origin, work);
  git(work, 'config', 'user.email', 'gate@test'); git(work, 'config', 'user.name', 'gate');
  mkdirSync(join(work, 'js')); mkdirSync(join(work, 'docs'));
  writeFileSync(join(work, 'js/pnl.js'), 'v1\n');
  writeFileSync(join(work, 'js/config.js'), "const PAGE_REGISTRY = [\n  { id: 'pnl' },\n  { id: 'tasks' },\n];\n");
  writeFileSync(join(work, 'docs/a.md'), 'a\n');
  git(work, 'add', '-A'); git(work, 'commit', '--quiet', '-m', 'base'); git(work, 'push', '--quiet', 'origin', 'main');
  git(work, 'checkout', '--quiet', '-b', 'feature/x');
  writeFileSync(join(work, 'js/pnl.js'), 'v2 from the PR\n');
  git(work, 'add', '-A'); git(work, 'commit', '--quiet', '-m', 'the PR');
  if (prMessage) {
    writeFileSync(join(work, 'docs/pr.md'), 'second PR commit\n');
    git(work, 'add', '-A'); git(work, 'commit', '--quiet', '-m', prMessage);
  }
  git(work, 'push', '--quiet', 'origin', 'feature/x');
  git(work, 'checkout', '--quiet', 'main');
  if (!ff) {
    writeFileSync(join(work, 'docs/before.md'), 'main moved before the gate\n');
    git(work, 'add', '-A'); git(work, 'commit', '--quiet', '-m', 'main moves'); git(work, 'push', '--quiet', 'origin', 'main');
  }
  if (mainMergedIn) {
    // The PR's head becomes a merge commit of its own. 'into the PR': the PR
    // merges main in (git merge origin/main, or GitHub's Update branch), first
    // parent the PR's commit, as on PRs #636 and #638 (29 Sep 2026). 'onto
    // main': the PR is re-made on main's tip (checkout -B feature/x main, merge
    // --no-ff), first parent main: the exact parents of the gate's own merge.
    const pr = git(work, 'rev-parse', 'feature/x');
    const onto = mainMergedIn === 'onto main';
    git(work, 'checkout', '--quiet', ...(onto ? ['-B', 'feature/x', 'main'] : ['feature/x']));
    git(work, 'merge', '--quiet', '--no-edit', '--no-ff', onto ? pr : 'main');
    git(work, 'push', '--quiet', 'origin', 'feature/x');
    git(work, 'checkout', '--quiet', 'main');
    if (mainMovesAgain) {
      writeFileSync(join(work, 'docs/after.md'), 'main moved after the PR merged it in\n');
      git(work, 'add', '-A'); git(work, 'commit', '--quiet', '-m', 'main moves again'); git(work, 'push', '--quiet', 'origin', 'main');
    }
  }
  const head = git(work, 'rev-parse', 'feature/x');
  // GitHub's refs/pull/5/head, as the gate reads it before building.
  if (pullRef) git(work, 'push', '--quiet', 'origin', 'feature/x:refs/pull/5/head');
  const base = git(work, 'rev-parse', 'main');
  const repo = join(root, 'repo');
  git(root, 'clone', '--quiet', origin, repo);
  git(repo, 'config', 'user.email', 'gate@test'); git(repo, 'config', 'user.name', 'gate');
  git(repo, 'fetch', '--quiet', 'origin', 'feature/x:refs/fixer/pr-5');
  const tree = join(root, 'tree');
  git(repo, 'worktree', 'add', '--quiet', '--detach', tree, 'origin/main');
  git(tree, 'merge', '--quiet', '--no-edit', 'refs/fixer/pr-5');
  const moveMain = (file) => {
    git(work, 'pull', '--quiet', 'origin', 'main');
    mkdirSync(dirname(join(work, file)), { recursive: true });
    writeFileSync(join(work, file), 'main moved during the gate\n');
    git(work, 'add', '-A'); git(work, 'commit', '--quiet', '-m', 'during the gate'); git(work, 'push', '--quiet', 'origin', 'main');
  };
  return { root, repo, tree, base, head, moveMain };
}

const OPEN = {
  // Deliberately NOT the tree's head: the head merged must be the head TESTED.
  state: 'OPEN', isDraft: false, headRefOid: 'f'.repeat(40), title: 'Fix: a thing',
  body: 'Why: the thing was broken.',
  commits: [{ oid: 'c'.repeat(40), messageHeadline: 'the PR', messageBody: '' }],
  baseRefName: 'main', headRefName: 'feature/x', isCrossRepository: false,
  headRepository: { name: 'leadership-dashboard', nameWithOwner: 'chaichoong/leadership-dashboard' },
};

const gateLog = (home) => readFileSync(join(home, 'knowledge-os/logs/merge-gate.log'), 'utf8').trim().split('\n');

function cli(args, bin, home) {
  const r = spawnSync('python3', [SCRIPT, ...args], {
    encoding: 'utf8', env: { ...process.env, PATH: `${bin.dir}:${process.env.PATH}`, HOME: home }, timeout: 30000,
  });
  return { code: r.status, json: r.stdout.trim() ? JSON.parse(r.stdout) : null, stderr: r.stderr };
}

describe('merge-pr.py CLI', { timeout: 60_000 }, () => {
  it('bad arguments exit 2 with one JSON why', () => {
    const bin = stubs(OPEN);
    const home = tmp('merge-pr-home-');
    for (const args of [[], ['--pr', 'abc'], ['--pr', '0'], ['--pr', '-3'], ['--nonsense']]) {
      const r = cli(args, bin, home);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.json.merged).toBe(false);
      expect(r.json.why).toMatch(/bad arguments/);
    }
    expect(bin.calls()).toBe('');   // never reached GitHub
    expect(gateLog(home).every(l => l.split('\t')[3] === 'BROKE')).toBe(true);
  });

  it('a PR that is not OPEN is refused (exit 1) and nothing is merged or fetched', () => {
    const bin = stubs({ ...OPEN, state: 'CLOSED', headRefOid: 'abc1234def' + '0'.repeat(30) });
    const home = tmp('merge-pr-home-');
    const r = cli(['--pr', '5'], bin, home);
    expect(r.code).toBe(1);
    expect(r.json.merged).toBe(false);
    expect(r.json.why).toMatch(/CLOSED, not OPEN/);
    const calls = bin.calls().trim().split('\n');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^pr view 5 --json /);
    const line = gateLog(home).pop().split('\t');
    expect(line[1]).toBe('5');
    expect(line[2]).toBe('abc1234d');
    expect(line[3]).toBe('REFUSED');
  });

  it('a draft is refused unless it is a dry run', () => {
    const bin = stubs({ ...OPEN, isDraft: true });
    const r = cli(['--pr', '5'], bin, tmp('merge-pr-home-'));
    expect(r.code).toBe(1);
    expect(r.json.why).toMatch(/draft/);
    expect(bin.calls()).not.toMatch(/pr merge/);
  });

  it('a PR that targets another branch is refused', () => {
    const bin = stubs({ ...OPEN, baseRefName: 'release' });
    const r = cli(['--pr', '5'], bin, tmp('merge-pr-home-'));
    expect(r.code).toBe(1);
    expect(r.json.why).toMatch(/targets release, not main/);
  });
});

// ─── the whole run: fake fixer, real git, fake walk ───────────────────

// The second and later local walks read walk-local-2.json when it exists.
const FAKE_WALK = `
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2);
const base = a[a.indexOf('--base') + 1];
const only = a.includes('--only') ? a[a.indexOf('--only') + 1] : '';
const root = path.resolve(__dirname, '..');
const which = base.startsWith('http://127.0.0.1:') ? 'local' : 'live';
const log = path.join(root, 'walk-calls.log');
const before = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\\n').filter(l => l.includes('"local"')).length : 0;
const second = path.join(root, 'walk-local-2.json');
const file = which === 'local' && before > 0 && fs.existsSync(second) ? second : path.join(root, 'walk-' + which + '.json');
const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
(async () => {
  let served = '';
  // Proves the local walk is pointed at a server that serves THIS tree.
  if (which === 'local') served = (await (await fetch(base + 'served-marker.txt')).text()).trim();
  fs.appendFileSync(log, JSON.stringify({ which, base, only, served }) + '\\n');
  process.stdout.write(JSON.stringify(cfg.out) + '\\n', () => process.exit(cfg.exit));
})();
`;

// affected-pages.py stand-in: the CLI answer from affected.json, and the same
// parse_registry() the real one exposes, which merge-pr.py imports.
const FAKE_AFFECTED = `
import json, os, re, sys
def parse_registry(src):
    return [{"id": i} for i in re.findall(r"id: '([^']+)'", src)]
if __name__ == "__main__":
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    cfg = json.load(open(os.path.join(root, "affected.json")))
    open(os.path.join(root, "affected-stdin.txt"), "w").write(sys.stdin.read())
    print(json.dumps(cfg["out"]))
    sys.exit(cfg.get("exit", 0))
`;

const DRIVER = `
import io, contextlib, os, shutil, subprocess, tempfile, socket, types
cfg = json.loads(os.environ["FAKE_CFG"])
destroyed = []
server_pids = []
# Loopback only: the local server and its nonce poll may connect, nothing else may (15 Nov 2026).
_rc, _ga = socket.socket.connect, socket.getaddrinfo
def _connect(self, addr):
    if not (isinstance(addr, (str, bytes)) or (isinstance(addr, tuple) and str(addr[0]) in ("127.0.0.1", "::1", "localhost"))):
        raise OSError("network call in a test: %r" % (addr,))
    return _rc(self, addr)
def _getaddrinfo(host, *a, **k):
    if host is not None and str(host) not in ("127.0.0.1", "::1", "localhost"):
        raise OSError("network call in a test: DNS for %r" % (host,))
    return _ga(host, *a, **k)
socket.socket.connect, socket.getaddrinfo = _connect, _getaddrinfo
# The MERGE card merge-pr.py may re-read just before its merge call (--card): a fake merge_card
# whose every read is recorded. None in cfg = a read that fails.
card_reads = []
if "card" in cfg:
    fake_mc = types.ModuleType("merge_card")
    fake_mc.APPROVED = ("Approved as-is", "Approved with minor edits")
    # cardReadJumps: seconds the wall clock jumps inside each card read (the Mac asleep, review N8).
    jumps, wall_now = list(cfg.get("cardReadJumps") or []), [1000.0]
    mp.wall = lambda: wall_now[0]
    def _get_card(task_id):
        card_reads.append(task_id)
        if jumps:
            wall_now[0] += jumps.pop(0)
        if cfg["card"] is None:
            raise RuntimeError("Airtable GET -> HTTP 503 (invented)")
        return dict(cfg["card"])
    fake_mc.get_card = _get_card
    sys.modules["merge_card"] = fake_mc

def git(*args, cwd=None):
    return subprocess.run(["git", *args], cwd=cwd or cfg["repo"], capture_output=True, text=True)

def fixer_worktree(pr):
    path = os.path.join(cfg["scratch"], "fixer-merge-%d-xyz" % pr)
    git("worktree", "add", "--detach", path, "origin/main")
    return path

class FakeFixer:
    def protected_hits(self, files):
        return [{"file": f, "rule": f} for f in files if f == "js/config.js"]
    def build_merge_result(self, pr):
        if cfg.get("build") == "interrupted":
            fixer_worktree(pr)             # registered, then the run dies before returning it
            raise KeyboardInterrupt()
        if cfg.get("build") == "refused-while-fixer-builds":
            fixer_worktree(pr)             # the queue fixer building the same PR meanwhile
            return None, "PR does not merge cleanly onto origin/main"
        return cfg["tree"], None
    def destroy_merge_result(self, path):
        destroyed.append(path)
        if cfg.get("build"):
            git("worktree", "remove", "--force", path)
            shutil.rmtree(path, ignore_errors=True)
            git("worktree", "prune")

    def tests_cannot_run(self, tree):
        # The REAL check, run on the fixture tree: whether its node_modules
        # can start vitest and Playwright is exactly what is under test.
        return real_fm.tests_cannot_run(tree)

real_fm = mp.fixer()
real_fm.REPO = cfg["repo"]
mp._FM = FakeFixer()
mp.REPO = cfg["repo"]
for k, v in (cfg.get("patch") or {}).items():
    setattr(mp, k, v)
if cfg.get("suitesCrash"):
    def crash(tree):
        raise RuntimeError("the suite runner crashed")
    mp.run_suites = crash
if cfg.get("interruptServerPoll"):
    real_launch = mp.launch_server
    def launch(tree, port):
        p = real_launch(tree, port)
        server_pids.append(p.pid)
        return p
    def poll(p, port, nonce):
        raise KeyboardInterrupt()
    mp.launch_server, mp.wait_served = launch, poll
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    code = mp.main(cfg["argv"])
alive = []
for pid in server_pids:
    try:
        os.kill(pid, 0)
        alive.append(pid)
        os.killpg(pid, 9)
    except OSError:
        pass
print(json.dumps({"code": code, "result": json.loads(buf.getvalue()), "destroyed": destroyed, "serverAlive": alive, "cardReads": card_reads}))
`;

// A pid read from a file the stub may never have written. Only a positive
// integer is a process: process.kill(0, ...) signals this test run's WHOLE
// process group, which is how a failing case once killed vitest itself.
const realPid = (pid) => (/^\d+$/.test(String(pid).trim()) && Number(pid) > 0 ? Number(pid) : null);
function pidAlive(pid) {
  const n = realPid(pid);
  if (!n) return false;
  try { process.kill(n, 0); return true; } catch (e) { return false; }
}
function killIfAlive(pid) {
  const n = realPid(pid);
  if (!n) return;
  try { process.kill(n, 'SIGKILL'); } catch (e) { /* already gone */ }
}

function flow({ view = OPEN, suites = {}, affected = { out: { scope: 'some', pages: ['pnl', 'tasks'], files: [] }, exit: 0 },
                local = null, local2 = null, live = null, argv = ['--pr', '5'], mergeConfirms = true, mergeExit = 0,
                ff = false, moveMain = null, build = null, suitesCrash = false, interruptServerPoll = false,
                patch = null, pullRef = false, headIsReal = false, env = {}, prMessage = null, viewLate = null,
                mainMergedIn = false, mainMovesAgain = false, nodeModules = 'usable', card = undefined, patchCfg = {} } = {}) {
  const bin = stubs(view, { mergeConfirms, mergeExit, suites });
  const home = tmp('merge-pr-home-');
  const g = gitFixture({ ff, pullRef, prMessage, mainMergedIn, mainMovesAgain });
  if (headIsReal) writeFileSync(join(bin.dir, 'view.json'), JSON.stringify({ ...view, headRefOid: g.head }));
  // What gh says on the second and later reads (the re-read just before merging).
  if (viewLate != null) writeFileSync(join(bin.dir, 'view-late.json'), typeof viewLate === 'string' ? viewLate : JSON.stringify(viewLate));
  const tree = g.tree;
  // What build_merge_result links in: a node_modules holding both runners.
  // 'dangling' is the 5 Oct 2026 tree (a link to a session worktree's
  // node_modules that does not exist); 'empty' is a node_modules without them.
  if (nodeModules === 'usable' || nodeModules === 'empty') {
    mkdirSync(join(tree, 'node_modules'));
    writeFileSync(join(tree, 'node_modules', '.package-lock.json'), '{}\n');
  }
  if (nodeModules === 'usable') {
    for (const p of ['vitest', '@playwright/test']) {
      mkdirSync(join(tree, 'node_modules', p), { recursive: true });
      writeFileSync(join(tree, 'node_modules', p, 'package.json'), JSON.stringify({ name: p }));
    }
  }
  if (nodeModules === 'dangling') symlinkSync(join(g.root, 'session-worktree', 'node_modules'), join(tree, 'node_modules'));
  mkdirSync(join(tree, 'scripts'), { recursive: true });
  writeFileSync(join(tree, 'scripts/prod-walk.js'), FAKE_WALK);
  writeFileSync(join(tree, 'scripts/affected-pages.py'), FAKE_AFFECTED);
  writeFileSync(join(tree, 'served-marker.txt'), 'merge-result-tree\n');
  writeFileSync(join(tree, 'affected.json'), JSON.stringify(affected));
  if (local) writeFileSync(join(tree, 'walk-local.json'), JSON.stringify(local));
  if (local2) writeFileSync(join(tree, 'walk-local-2.json'), JSON.stringify(local2));
  if (live) writeFileSync(join(tree, 'walk-live.json'), JSON.stringify(live));
  if (moveMain) g.moveMain(moveMain);           // main moves AFTER the tree was built
  // argv may be built from the fixture (a test that names the fixture's own head).
  const cfg = { tree, repo: g.repo, scratch: g.root, argv: typeof argv === 'function' ? argv(g) : argv, build, suitesCrash, interruptServerPoll, patch,
                ...(card !== undefined ? { card } : {}), ...patchCfg };
  const r = spawnSync('python3', ['-c', LOAD + DRIVER], {
    encoding: 'utf8', timeout: 90000,
    env: { ...process.env, PATH: `${bin.dir}:${process.env.PATH}`, HOME: home, FAKE_CFG: JSON.stringify(cfg), MERGE_PR_REF_WAIT: '0', ...env },
  });
  expect(r.status, r.stderr).toBe(0);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  const walkLog = join(tree, 'walk-calls.log');
  return {
    ...out, stderr: r.stderr, stdout: r.stdout, gh: bin.calls(), npx: bin.npx(), events: bin.events(), bin, home,
    log: gateLog(home).pop().split('\t'), g,
    walks: existsSync(walkLog) ? readFileSync(walkLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [],
    affectedStdin: existsSync(join(tree, 'affected-stdin.txt')) ? readFileSync(join(tree, 'affected-stdin.txt'), 'utf8') : null,
  };
}

const walkOut = (pages, extra = {}) => ({
  out: { ok: !pages.some(p => p.status === 'FAIL'), ran: true, pagesWalked: pages.length,
         counts: { PASS: pages.filter(p => p.status === 'PASS').length, WARN: pages.filter(p => p.status === 'WARN').length,
                   FAIL: pages.filter(p => p.status === 'FAIL').length },
         writesBlocked: 2, bootErrors: [], pages: pages.map(p => page(p.id, p.status, p)), ...extra },
  exit: pages.some(p => p.status === 'FAIL') ? 1 : 0,
});
const NONE = { out: { scope: 'none', pages: [], files: [] } };
const expected = (id, title) => ({ id, title, ok: true, tests: [{ status: 'expected', results: [{ status: 'passed' }] }] });

// Each case starts git, Python, a web server and node. Vitest's default 5 s per
// test is too tight when the Mac is busy (load average 8 to 10 on 29 Sep 2026).
describe('merge-pr.py end to end (fakes, real git, no network)', { timeout: 60_000 }, () => {
  it('runs vitest, then Playwright, both IN the merge tree, each once', () => {
    const r = flow({ affected: NONE });
    expect(r.code).toBe(0);
    const tree = realpathSync(r.g.tree);
    expect(r.npx.map(c => [c.kind, c.args.join(' '), realpathSync(c.cwd)])).toEqual([
      ['vitest', 'vitest run --allowOnly=false', tree],
      ['browser', 'playwright test tests/sync-invariants/ --forbid-only --reporter=dot', tree],
    ]);
    expect(r.npx[1].port).toMatch(/^\d+$/);   // pinned, so its .last-run.json is known
  });

  // 29 Sep 2026: at load average 20 to 48, three of five full vitest runs passed
  // every test and still exited 1 on vitest's own worker RPC timeout.
  const summary = (err) => [
    ' Test Files  233 passed (233)', '      Tests  3842 passed (3842)', '     Errors  1 error', '',
    '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯', '', 'Vitest caught 1 unhandled error during the test run.', '',
    '⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯', err, ' ❯ Object.onTimeoutError rpc.js:53:10',
    // A test prints error-looking lines on purpose; they must not count.
    'RuntimeError: no agent file at /tmp/x/no-such-agent.md',
  ].join('\n');

  it('vitest passing every test but losing its own worker RPC: re-run once, reported, then merged', () => {
    const r = flow({ affected: NONE, suites: { vitest: {
      first: { exit: 1, out: summary('Error: [vitest-worker]: Timeout calling "onTaskUpdate"') }, exit: 0 } } });
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(true);
    expect(r.result.vitest.ok).toBe(true);
    expect(r.result.vitest.runnerFlakeRetried).toBe(true);
    expect(r.npx.map(c => c.kind)).toEqual(['vitest', 'vitest', 'browser']);
  });

  it('an unhandled error from test code is never re-run away', () => {
    const r = flow({ affected: NONE, suites: { vitest: {
      first: { exit: 1, out: summary('TypeError: Cannot read properties of undefined (reading x)') }, exit: 0 } } });
    expect(r.code).toBe(1);
    expect(r.result.vitest.ok).toBe(false);
    expect(r.npx.map(c => c.kind)).toEqual(['vitest']);
    expect(r.gh).not.toMatch(/pr merge/);
  });

  // 6 Dec 2026 (throughput fix 2): since 20 Nov, 23 of 31 red refusals later merged with no
  // change to the PR, every one naming a vitest test. A red run that names its failing files
  // re-runs ONLY those files, once, in the same tree.
  const vred = (files, extra = []) => [
    ...files.map(f => ` FAIL  ${f} > suite > a test`), '',
    ` Test Files  ${files.length} failed | 232 passed (${232 + files.length})`,
    `      Tests  ${files.length} failed | 3841 passed (3842)`, ...extra,
  ].join('\n');
  const vgreen = (n) => ` Test Files  ${n} passed (${n})\n      Tests  12 passed (12)`;
  function fakeFindings() {
    const d = tmp('merge-pr-findings-');
    const script = join(d, 'findings.py');
    writeFileSync(script, `import json, os, sys\nopen(os.path.join(os.path.dirname(os.path.abspath(__file__)), "calls.jsonl"), "a").write(json.dumps(sys.argv[1:]) + "\\n")\nprint("filed")\n`);
    return { script, calls: () => (existsSync(join(d, 'calls.jsonl')) ? readFileSync(join(d, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []) };
  }

  it('vitest red in named files: only those files re-run once; green merges, is reported, logged, and files one finding per file', () => {
    const f = fakeFindings();
    const files = ['tests/job-queue.test.js', 'tests/secret-copy-guard.test.js'];
    const r = flow({ affected: NONE, patch: { FINDINGS_SCRIPT: f.script },
      suites: { vitest: { first: { exit: 1, out: vred(files) }, exit: 0, out: vgreen(2) } } });
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(true);
    expect(r.result.vitest.ok).toBe(true);
    expect(r.result.vitest.okAfterRetry).toBe(true);
    expect(r.result.vitest.flakyRetried).toEqual(files);
    expect(r.npx.map(c => c.kind)).toEqual(['vitest', 'vitest', 'browser']);   // one re-run, never two
    expect(r.npx[1].args).toEqual(['vitest', 'run', '--allowOnly=false', ...files]);
    expect(realpathSync(r.npx[1].cwd)).toBe(realpathSync(r.g.tree));          // the same tree
    const calls = f.calls();
    expect(calls).toHaveLength(2);
    expect(calls[0].slice(0, 5)).toEqual(['add', '--routine', 'merge-gate', '--title', 'Flaky unit test: tests/job-queue.test.js']);
    expect(calls[1]).toContain('tests/secret-copy-guard.test.js');
    expect(r.result.vitest.flakeFindings.every(x => x.ok)).toBe(true);
    expect(r.log[3]).toBe('MERGED');
    expect(r.log[5]).toBe(files.join('; '));
  });

  it('vitest red again on the re-run: refused exactly as before, no finding filed', () => {
    const f = fakeFindings();
    const files = ['tests/job-queue.test.js'];
    const r = flow({ affected: NONE, patch: { FINDINGS_SCRIPT: f.script },
      suites: { vitest: { first: { exit: 1, out: vred(files) }, exit: 1, out: vred(files) } } });
    expect(r.code).toBe(1);
    expect(r.result.merged).toBe(false);
    expect(r.result.vitest.ok).toBe(false);
    expect(r.result.vitest.okAfterRetry).toBe(false);
    expect(r.result.vitest.retry.why).toBe('red again on the re-run');
    expect(r.result.why).toMatch(/the test gate is RED/);
    expect(r.npx.map(c => c.kind)).toEqual(['vitest', 'vitest']);
    expect(f.calls()).toEqual([]);
    expect(r.gh).not.toMatch(/pr merge/);
    expect(r.log[3]).toBe('REFUSED');
  });

  it('a re-run that exits 0 but ran fewer files than failed is not green', () => {
    const files = ['tests/a.test.js', 'tests/b.test.js'];
    const r = flow({ affected: NONE, patch: { FINDINGS_SCRIPT: fakeFindings().script },
      suites: { vitest: { first: { exit: 1, out: vred(files) }, exit: 0, out: vgreen(1) } } });
    expect(r.code).toBe(1);
    expect(r.result.vitest.ok).toBe(false);
  });

  it('no re-run when the failing files cannot stand for the failure: count mismatch, unhandled error, or more than 5 files', () => {
    const cases = [
      vred(['tests/a.test.js']).replace('1 failed | 232', '2 failed | 231'),
      vred(['tests/a.test.js'], ['', '⎯⎯⎯ Unhandled Error ⎯⎯⎯', 'TypeError: x']),
      vred(['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js', 'tests/d.test.js', 'tests/e.test.js', 'tests/f.test.js']),
    ];
    for (const out of cases) {
      const r = flow({ affected: NONE, patch: { FINDINGS_SCRIPT: fakeFindings().script },
        suites: { vitest: { first: { exit: 1, out }, exit: 0, out: vgreen(6) } } });
      expect(r.code, out).toBe(1);
      expect(r.npx.map(c => c.kind), out).toEqual(['vitest']);
      expect(r.gh).not.toMatch(/pr merge/);
    }
  });

  it('--dry-run reports a flaky file but files no finding', () => {
    const f = fakeFindings();
    const r = flow({ affected: NONE, argv: ['--pr', '5', '--dry-run'], patch: { FINDINGS_SCRIPT: f.script },
      suites: { vitest: { first: { exit: 1, out: vred(['tests/a.test.js']) }, exit: 0, out: vgreen(1) } } });
    expect(r.code).toBe(0);
    expect(r.result.vitest.flakyRetried).toEqual(['tests/a.test.js']);
    expect(f.calls()).toEqual([]);
  });

  it('refuses before building when GitHub\'s PR ref has not caught up with the PR head (29 Sep 2026)', () => {
    // The gate once built the previous head seconds after a push, ran green for
    // five minutes, and GitHub refused the merge. Now it stops before building.
    const r = flow({ affected: NONE, pullRef: true });            // ref = the real head, gh says 'fff...'
    expect(r.code).toBe(1);
    expect(r.result.why).toMatch(/^cannot judge: GitHub's refs\/pull\/5\/head is [0-9a-f]{12}, not the PR head f{12}/);
    expect(r.npx).toEqual([]);
    expect(r.gh).not.toMatch(/pr merge/);
  });

  it('builds as normal when the PR ref matches the head gh reports', () => {
    const r = flow({ affected: NONE, pullRef: true, headIsReal: true });
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(true);
  });

  // MERGE cards (7 Oct 2026): Kevin approves ONE head. scripts/merge-approved.py passes it as
  // --expect-head, and a push after the card was raised must never merge on his "yes".
  it('--expect-head: a different head is refused before any test runs, and nothing merges', () => {
    const r = flow({ affected: NONE, argv: ['--pr', '5', '--expect-head', 'deadbeef'.repeat(5)] });
    expect(r.code).toBe(1);
    expect(r.result.why).toMatch(/^the PR head is [0-9a-f]{12}, not deadbeefdead, the head Kevin approved on its MERGE card; nothing merged$/);
    expect(r.npx).toEqual([]);
    expect(r.gh).not.toMatch(/pr merge/);
  });

  it('--expect-head: the very head the gate tested merges as normal', () => {
    const r = flow({ affected: NONE, argv: (g) => ['--pr', '5', '--expect-head', g.head] });
    expect(r.result.head).toBe(r.g.head);
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(true);
  });

  // --card (15 Nov 2026 review R1): merge-approved.py asks merge-pr.py to re-read Kevin's MERGE card
  // just before the merge call, so a verdict he changed during the 5 to 45 minute gate is followed.
  // Optional and off: every session's own `merge-pr.py --pr N` must behave exactly as before.
  const CARD = { id: 'recCardAaaaaaaaaa', pr: 5, status: 'Today', outcome: 'Approved as-is', approvedAt: '2026-11-06T08:30:00.000Z' };
  const WITH_CARD = (g) => ['--pr', '5', '--expect-head', g.head, '--card', CARD.id, '--card-approved-at', CARD.approvedAt];

  it('--card absent (every session\'s own merge): the card is never read, and the merge goes as before', () => {
    const r = flow({ affected: NONE, argv: (g) => ['--pr', '5', '--expect-head', g.head], card: { ...CARD, outcome: 'Rejected' } });
    expect(r.cardReads).toEqual([]);
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(true);
    expect(r.result.cardCheck).toBeUndefined();
  });

  it('--card: still approved at that Approved At, it merges, and the card was read once, after the tests', () => {
    const r = flow({ affected: NONE, argv: WITH_CARD, card: CARD });
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(true);
    expect(r.result.cardCheck).toBe('unchanged');
    expect(r.cardReads).toEqual([CARD.id]);
    expect(r.npx.map((c) => c.kind)).toEqual(['vitest', 'browser']);
  });

  for (const [label, card, kind, why] of [
    ['rejected during the gate', { ...CARD, status: 'Completed', outcome: 'Rejected' }, 'changed', /its verdict is now Rejected, not an approval/],
    ['his approval undone', { ...CARD, status: 'Approval', outcome: '', approvedAt: '' }, 'changed', /its verdict is now blank, not an approval/],
    ['approved again (a new Approved At)', { ...CARD, approvedAt: '2026-11-06T09:45:00.000Z' }, 'changed', /its Approved At is now 2026-11-06T09:45:00\.000Z/],
    ['a card that cannot be read', null, 'unreadable', /could not be read just before the merge, so nothing was merged: Airtable GET -> HTTP 503/],
  ]) {
    it(`--card, ${label}: the tests ran, then NOTHING merges, with its own reason in the JSON`, () => {
      const r = flow({ affected: NONE, argv: WITH_CARD, card });
      expect(r.code).toBe(1);
      expect(r.result.merged).toBe(false);
      expect(r.result.cardCheck).toBe(kind);
      expect(r.result.why).toMatch(why);
      expect(r.gh).not.toMatch(/pr merge/);
      expect(r.npx.map((c) => c.kind)).toEqual(['vitest', 'browser']);
      expect(r.log[3]).toBe('REFUSED');
    });
  }

  // Review N8: the Mac can sleep inside the last card read, so what it said is hours old by the merge call.
  it('--card, one read the Mac slept through: the card is read once more, and still approved, it merges', () => {
    const slept = flow({ affected: NONE, argv: WITH_CARD, card: CARD, patchCfg: { cardReadJumps: [3 * 3600] } });
    expect(slept.cardReads).toEqual([CARD.id, CARD.id]);
    expect(slept.code).toBe(0);
    expect(slept.result.merged).toBe(true);
  });

  it('--card, two reads the Mac slept through: nothing merges, "unreadable", and GitHub is never asked to merge', () => {
    const r = flow({ affected: NONE, argv: WITH_CARD, card: CARD, patchCfg: { cardReadJumps: [3 * 3600, 3 * 3600] } });
    expect(r.code).toBe(1);
    expect(r.result.merged).toBe(false);
    expect(r.result.cardCheck).toBe('unreadable');
    expect(r.result.why).toMatch(/took over 30 seconds to read, twice \(the Mac may have slept\)/);
    expect(r.gh).not.toMatch(/pr merge/);
  });

  it('--card, the card Cancelled during the gate with its approval left on: nothing merges (review N11)', () => {
    const r = flow({ affected: NONE, argv: WITH_CARD, card: { ...CARD, status: 'Cancelled' } });
    expect(r.code).toBe(1);
    expect(r.result.cardCheck).toBe('changed');
    expect(r.result.why).toMatch(/it is now Cancelled/);
    expect(r.gh).not.toMatch(/pr merge/);
  });

  it('--card without --card-approved-at is a bad argument (exit 2), never a merge with half a check', () => {
    const r = flow({ affected: NONE, argv: ['--pr', '5', '--card', CARD.id], card: CARD });
    expect(r.code).toBe(2);
    expect(r.result.why).toMatch(/bad arguments: --card and --card-approved-at go together/);
    expect(r.gh).toBe('');
  });

  it('vitest red: refused, no Playwright, no retry, no walk, no merge, tree removed', () => {
    const r = flow({ suites: { vitest: { exit: 1 } } });
    expect(r.code).toBe(1);
    expect(r.result.vitest.ok).toBe(false);
    expect(r.result.browser.ok).toBe(null);
    expect(r.npx.map(c => c.kind)).toEqual(['vitest']);
    expect(r.walks).toEqual([]);
    expect(r.gh).not.toMatch(/pr merge/);
    expect(r.destroyed).toEqual([r.g.tree]);
    expect(r.log[3]).toBe('REFUSED');
  });

  // 5 Oct 2026, PR #709: started from a session worktree with no node_modules,
  // the merge tree's link dangled, vitest died before one test ran, and the
  // gate said "the test gate is RED". A gate that never ran its tests is not a
  // red gate, and must never read like one.
  for (const [state, reason] of [
    ['dangling', /node_modules links to .*\/session-worktree\/node_modules, which does not exist/],
    ['empty', /node_modules has no vitest and no @playwright\/test/],
  ]) {
    it(`a merge tree whose node_modules cannot start vitest (${state}): "tests could not run", never RED, nothing run or merged`, () => {
      for (const argv of [['--pr', '5'], ['--pr', '5', '--dry-run']]) {
        const r = flow({ affected: NONE, nodeModules: state, argv });
        expect(r.code, argv.join(' ')).toBe(1);
        expect(r.result.merged).toBe(false);
        expect(r.result.why).toMatch(/^tests could not run: /);
        expect(r.result.why).toMatch(reason);
        expect(r.result.why).not.toMatch(/RED/);
        expect(r.result.testsRan).toBe(false);
        expect(r.npx, 'a suite was started in a tree that cannot run it').toEqual([]);
        expect(r.gh).not.toMatch(/pr merge/);
        expect(r.destroyed).toEqual([r.g.tree]);
        expect(r.log[3]).toBe('NOT-RUN');
        expect(r.log[4]).toMatch(/^tests could not run: /);
      }
    });
  }

  it('reads base, head and files from the tree; merges the TESTED head; deletes only the remote branch', () => {
    const r = flow({ affected: NONE });
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(true);
    expect(r.result.base).toBe(r.g.base);
    expect(r.result.head).toBe(r.g.head);
    expect(r.result.headAtView).toBe('f'.repeat(40));
    // The PR changes js/pnl.js only; docs/before.md came from main, not the PR.
    expect(r.affectedStdin).toBe('js/pnl.js\n');
    // The subject is the title the name check read last (29 Sep 2026 review).
    expect(r.gh).toMatch(new RegExp(`^pr merge 5 --squash --match-head-commit ${r.g.head} --subject Fix: a thing \\(#5\\)$`, 'm'));
    expect(r.gh).not.toMatch(/--delete-branch/);
    expect(r.gh).toMatch(/^api -X DELETE repos\/chaichoong\/leadership-dashboard\/git\/refs\/heads\/feature\/x$/m);
    expect(r.result.branchDeleted).toBe(true);
    expect(r.result.mainMovedBy).toBe(null);
    expect(r.destroyed).toEqual([r.g.tree]);
    expect(r.log[3]).toBe('MERGED');
  });

  it('a PR that fast-forwards main (no merge commit) still yields base and head', () => {
    const r = flow({ affected: NONE, ff: true });
    expect(r.code).toBe(0);
    expect(r.result.base).toBe(r.g.base);
    expect(r.result.head).toBe(r.g.head);
    expect(r.gh).toMatch(new RegExp(`--match-head-commit ${r.g.head} --subject `, 'm'));
  });

  // 29 Sep 2026, PRs #636 and #638: each PR had merged main into itself, so the
  // merge fast-forwarded and HEAD was the PR's OWN merge commit, with two
  // parents like the gate's. The gate read the PR's commit as the base and main
  // as the head, then refused: "main was rewritten during the gate".
  for (const [mainMergedIn, mainMovesAgain, how] of [
    ['into the PR', false, 'git fast-forwards to it, as on #638'],
    ['into the PR', true, 'main moved again, so the gate merges it'],
    ['onto main', false, 'first parent main\'s tip, the gate\'s own parents; git fast-forwards to it'],
  ]) {
    it(`a PR head that is its own merge with main (${how}): base is main, head is the PR's merge commit`, () => {
      const r = flow({ affected: NONE, mainMergedIn, mainMovesAgain });
      const [top, ...parents] = git(r.g.tree, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ');
      if (mainMovesAgain) expect(parents).toEqual([r.g.base, r.g.head]);   // the gate's own merge commit
      else expect([top, parents.length]).toEqual([r.g.head, 2]);           // the PR's own merge commit
      if (!mainMovesAgain) expect(parents[0] === r.g.base).toBe(mainMergedIn === 'onto main');
      expect(r.code, r.result.why).toBe(0);
      expect(r.result.merged).toBe(true);
      expect(r.result.base).toBe(r.g.base);
      expect(r.result.head).toBe(r.g.head);
      expect(r.result.mainMovedBy).toBe(null);
      // The PR's own file only: docs/before.md came from main through the merge.
      expect(r.affectedStdin).toBe('js/pnl.js\n');
      expect(r.gh).toMatch(new RegExp(`--match-head-commit ${r.g.head} --subject `, 'm'));
    });
  }

  it('a tree git did not build by merging onto origin/main is cannot judge, never a guess', () => {
    const g = gitFixture();
    const read = () => py(`print(json.dumps(mp.tree_shas(${JSON.stringify(g.tree)})))`);
    git(g.tree, 'reset', '--quiet', '--hard', 'refs/fixer/pr-5');   // ORIG_HEAD = the merge, HEAD = the PR under it
    expect(read()[2]).toMatch(/^the merge tree's HEAD [0-9a-f]{8} is neither a merge onto [0-9a-f]{8} nor a fast-forward from it$/);
    // worktree add and merge both write ORIG_HEAD; if it is ever missing, refuse.
    git(g.tree, 'update-ref', '-d', 'ORIG_HEAD');
    expect(read()).toEqual([null, null, 'cannot tell which origin/main commit the tree was built on']);
  });

  it('main moved during the gate onto a file the PR changes: refused, run it again', () => {
    const r = flow({ affected: NONE, moveMain: 'js/pnl.js' });
    expect(r.code).toBe(1);
    expect(r.result.why).toMatch(/main changed the same files during the gate, run it again: js\/pnl\.js/);
    expect(r.gh).not.toMatch(/pr merge/);
  });

  it('main moved during the gate onto other files only: merged, and said so', () => {
    const r = flow({ affected: NONE, moveMain: 'docs/elsewhere.md' });
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(true);
    expect(r.result.mainMovedBy).toBe('1 commits, other files only, not re-tested');
  });

  it('a new failure on a page that already fails live for another reason: refused', () => {
    const r = flow({
      local: walkOut([{ id: 'pnl', status: 'FAIL', consoleErrors: ['TypeError: old', 'ReferenceError: new'] }, { id: 'tasks', status: 'PASS' }]),
      live: walkOut([{ id: 'pnl', status: 'FAIL', consoleErrors: ['TypeError: old'] }]),
    });
    expect(r.code).toBe(1);
    expect(r.result.walk.newFailures).toEqual(['pnl']);
    expect(r.result.walk.newReasons.pnl).toEqual(['console errors: 2 here, 1 live', 'console: ReferenceError: new']);
    expect(r.gh).not.toMatch(/pr merge/);
  });

  it('the same failure live: merged, reported; only FAIL/WARN pages are re-walked live', () => {
    const r = flow({
      local: walkOut([{ id: 'pnl', status: 'FAIL', consoleErrors: ['TypeError: old @ http://127.0.0.1:5555/js/pnl.js:1:2'] },
                      { id: 'tasks', status: 'WARN', gate: 'asks who is viewing' }]),
      live: walkOut([{ id: 'pnl', status: 'FAIL', consoleErrors: ['TypeError: old @ https://app.operationsdirector.co.uk/js/pnl.js:9:9'] },
                     { id: 'tasks', status: 'WARN', gate: 'asks who is viewing' }]),
    });
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(true);
    expect(r.result.walk.alreadyBrokenLive).toEqual(['pnl', 'tasks']);
    expect(r.result.walk.notCheckedSignIn).toEqual([]);
    expect(r.result.why).toBe('merged: tests green and nothing new; 2 page(s) show the same problems on the live site, so main already has them: pnl, tasks');
    expect(r.result.walk.writesBlocked).toBe(2);
    expect(r.result.walk.mainRegistryRead).toBe(true);
    expect(r.walks).toHaveLength(2);
    expect(r.walks[0]).toMatchObject({ which: 'local', only: 'pnl,tasks', served: 'merge-result-tree' });
    expect(r.walks[0].base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(r.walks[1]).toMatchObject({ which: 'live', base: 'https://app.operationsdirector.co.uk/', only: 'pnl,tasks' });
  });

  it('a page stuck on Loading only in the merge result, still stuck on a second local walk: refused', () => {
    const r = flow({
      local: walkOut([{ id: 'pnl', status: 'PASS' }, { id: 'tasks', status: 'WARN', gate: 'still loading' }]),
      local2: walkOut([{ id: 'tasks', status: 'WARN', gate: 'still loading' }]),
      live: walkOut([{ id: 'tasks', status: 'PASS' }]),
    });
    expect(r.code).toBe(1);
    expect(r.result.walk.newFailures).toEqual(['tasks']);
    expect(r.walks.map(w => [w.which, w.only])).toEqual([['local', 'pnl,tasks'], ['live', 'tasks'], ['local', 'tasks']]);
    expect(r.walks[2].served).toBe('merge-result-tree');   // the same server, still up
  });

  it('a Loading gate that clears on the second local walk: merged', () => {
    const r = flow({
      local: walkOut([{ id: 'pnl', status: 'PASS' }, { id: 'tasks', status: 'WARN', gate: 'still loading' }]),
      local2: walkOut([{ id: 'tasks', status: 'PASS' }]),
      live: walkOut([{ id: 'tasks', status: 'PASS' }]),
    });
    expect(r.code).toBe(0);
    expect(r.result.walk.gateOnlyRewalked).toEqual(['tasks']);
    expect(r.result.walk.newFailures).toEqual([]);
  });

  it('a page new in this PR is never sent to the live site: FAIL refused, WARN merged and reported', () => {
    const fail = flow({
      affected: { out: { scope: 'some', pages: ['pnl', 'brand-new'], files: [] } },
      local: walkOut([{ id: 'pnl', status: 'PASS' }, { id: 'brand-new', status: 'FAIL', consoleErrors: ['TypeError: z'] }]),
    });
    expect(fail.code).toBe(1);
    expect(fail.result.walk.newFailures).toEqual(['brand-new']);
    expect(fail.walks.map(w => w.which)).toEqual(['local']);
    const warn = flow({
      affected: { out: { scope: 'some', pages: ['tasks', 'brand-new'], files: [] } },
      local: walkOut([{ id: 'tasks', status: 'WARN', gate: 'asks who is viewing' }, { id: 'brand-new', status: 'WARN', gate: 'still loading' }]),
      live: walkOut([{ id: 'tasks', status: 'WARN', gate: 'asks who is viewing' }]),
    });
    expect(warn.code).toBe(0);
    expect(warn.result.walk.newPagesWarn).toEqual(['brand-new']);
    expect(warn.walks[1]).toMatchObject({ which: 'live', only: 'tasks' });
  });

  it('only boot errors to compare: the live re-walk boots on one walked page', () => {
    const r = flow({
      local: walkOut([{ id: 'pnl', status: 'PASS' }, { id: 'tasks', status: 'PASS' }], { bootErrors: ['pageerror: boom'] }),
      live: walkOut([{ id: 'pnl', status: 'PASS' }], { bootErrors: [] }),
    });
    expect(r.code).toBe(1);
    expect(r.result.walk.newFailures).toEqual(['(boot)']);
    expect(r.walks[1]).toMatchObject({ which: 'live', only: 'pnl' });
  });

  it('the walk did not happen (ran:false, exit 3): refused, no live walk', () => {
    const r = flow({ local: { out: { ok: false, ran: false, reason: 'NOT SIGNED IN' }, exit: 3 } });
    expect(r.code).toBe(1);
    expect(r.result.why).toMatch(/^cannot judge/);
    expect(r.walks.map(w => w.which)).toEqual(['local']);
  });

  it('affected-pages cannot read its map (exit 2): refused, nothing walked', () => {
    const r = flow({ affected: { out: {}, exit: 2 } });
    expect(r.code).toBe(1);
    expect(r.result.why).toMatch(/cannot judge.*exit 2/);
    expect(r.walks).toEqual([]);
  });

  it('flaky browser tests: only the failed ones re-run once, green counts, names reported and logged', () => {
    const r = flow({
      affected: NONE,
      suites: {
        browser: { exit: 1, failed: ['id-a', 'id-b'] },
        retry: { exit: 0, report: { suites: [{ title: 'tasks.spec.js', specs: [], suites: [
          { title: 'Tasks page', specs: [expected('id-a', 'saves'), expected('id-b', 'filters')] }] }] } },
      },
    });
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(true);
    expect(r.result.browser.ok).toBe(false);
    expect(r.result.browser.okAfterRetry).toBe(true);
    expect(r.result.browser.flakyRetried).toEqual(['tasks.spec.js › Tasks page › saves', 'tasks.spec.js › Tasks page › filters']);
    const retries = r.npx.filter(c => c.kind === 'retry');
    expect(retries).toHaveLength(1);                          // one retry, never two
    expect(retries[0].args.join(' ')).toBe('playwright test tests/sync-invariants/ --last-failed --forbid-only --reporter=dot,json');
    expect(retries[0].port).not.toBe(r.npx[1].port);          // its own run folder, seeded
    expect(r.log[3]).toBe('MERGED');
    expect(r.log[5]).toBe('tasks.spec.js › Tasks page › saves; tasks.spec.js › Tasks page › filters');
  });

  it('a first browser run that was cut short is never retried into a green (review 3, item 1)', () => {
    // Playwright writes .last-run.json even after an interrupt, listing only the
    // tests that failed before the cut. Retrying that list would merge a suite
    // that mostly never ran.
    const r = flow({
      affected: NONE,
      suites: { browser: { exit: 1, failed: ['id-a'], status: 'interrupted' },
                retry: { exit: 0, report: { suites: [] } } },
    });
    expect(r.code).toBe(1);
    expect(r.result.browser.okAfterRetry).toBe(false);
    expect(r.result.browser.retry.why).toMatch(/ended 'interrupted', not 'failed'/);
    expect(r.npx.filter(c => c.kind === 'retry')).toHaveLength(0);
    expect(r.gh).not.toMatch(/pr merge/);
  });

  it('red again on the retry: refused', () => {
    const r = flow({
      affected: NONE,
      suites: {
        browser: { exit: 1, failed: ['id-a'] },
        retry: { exit: 1, report: { suites: [{ title: 'tasks.spec.js', specs: [
          { id: 'id-a', ok: false, title: 'saves', tests: [{ status: 'unexpected' }] }] }] } },
      },
    });
    expect(r.code).toBe(1);
    expect(r.result.browser.okAfterRetry).toBe(false);
    expect(r.result.browser.retry.stillFailing).toEqual(['tasks.spec.js › saves']);
    expect(r.gh).not.toMatch(/pr merge/);
  });

  it('a retry that SKIPS instead of passing is refused (spec.ok is true for a skip)', () => {
    const r = flow({
      affected: NONE,
      suites: {
        browser: { exit: 1, failed: ['id-a'] },
        retry: { exit: 0, report: { suites: [{ title: 'tasks.spec.js', specs: [
          { id: 'id-a', ok: true, title: 'saves', tests: [{ status: 'skipped', results: [{ status: 'skipped' }] }] }] }] } },
      },
    });
    expect(r.code).toBe(1);
    expect(r.result.browser.retry.why).toBe('retry skipped instead of passing');
    expect(r.result.browser.retry.skipped).toEqual(['tasks.spec.js › saves']);
  });

  it('a browser failure with no failed test recorded is not retried', () => {
    const r = flow({ affected: NONE, suites: { browser: { exit: 1, failed: [] } } });
    expect(r.code).toBe(1);
    expect(r.result.browser.retry.why).toMatch(/nothing to retry/);
    expect(r.npx.filter(c => c.kind === 'retry')).toEqual([]);
  });

  it('a retry that runs too long gets SIGINT first, so Playwright can stop its own web server', () => {
    const r = flow({
      affected: NONE, patch: { RETRY_TIMEOUT: 2, PLAYWRIGHT_GRACE: 3 },
      suites: { browser: { exit: 1, failed: ['id-a'] }, retry: { hang: true } },
    });
    expect(r.code).toBe(1);
    expect(r.result.browser.retry.why).toMatch(/ran past/);
    expect(r.events).toMatch(/^INT retry$/m);
  });

  it('a retry that ignores SIGINT is killed, and the detached web server on its port is swept', () => {
    const r = flow({
      affected: NONE, patch: { RETRY_TIMEOUT: 2, PLAYWRIGHT_GRACE: 1 },
      suites: { browser: { exit: 1, failed: ['id-a'] }, retry: { hang: true, ignoreInt: true, detachedServer: true } },
    });
    const server = r.bin.read('server.pid');
    const leaked = pidAlive(server);
    killIfAlive(server);
    expect(r.code).toBe(1);
    expect(server).toMatch(/^\d+$/);
    expect(leaked, 'the detached web server outlived the gate').toBe(false);
  });

  it('an interrupt during vitest stops its whole process group, grandchildren included', () => {
    const r = flow({ patch: { PLAYWRIGHT_GRACE: 3 }, suites: { vitest: { hang: true, interruptParent: true, grandchild: true } } });
    const grandchild = r.bin.read('grandchild.pid');
    const leaked = pidAlive(grandchild);
    killIfAlive(grandchild);
    expect(r.code).toBe(2);
    expect(r.result.why).toMatch(/the gate itself broke: KeyboardInterrupt/);
    expect(r.events).toMatch(/^INT vitest$/m);                // SIGINT first
    expect(leaked, 'a test worker outlived the gate').toBe(false);
    expect(r.destroyed).toEqual([r.g.tree]);
    expect(r.log[3]).toBe('BROKE');
  });

  it('dry run green: exit 0, nothing merged, logged DRYRUN-GREEN', () => {
    const r = flow({ argv: ['--pr', '5', '--dry-run'], local: walkOut([{ id: 'pnl', status: 'PASS' }, { id: 'tasks', status: 'PASS' }]) });
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(false);
    expect(r.result.why).toMatch(/^DRY RUN/);
    expect(r.gh).not.toMatch(/pr merge|api -X/);
    expect(r.log[3]).toBe('DRYRUN-GREEN');
  });

  it('gh exits non-zero but GitHub says MERGED (a worktree holds main): reported as merged', () => {
    const r = flow({ affected: NONE, mergeExit: 1 });
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(true);
  });

  it('green, but GitHub does not confirm the merge: exit 1, never reported as merged', () => {
    const r = flow({ affected: NONE, mergeConfirms: false });
    expect(r.code).toBe(1);
    expect(r.result.merged).toBe(false);
    expect(r.gh).not.toMatch(/api -X DELETE/);
  });

  it('a crash in the suite runner still removes the merge tree (exit 2, BROKE)', () => {
    const r = flow({ suitesCrash: true });
    expect(r.code).toBe(2);
    expect(r.result.why).toMatch(/the gate itself broke: RuntimeError/);
    expect(r.destroyed).toEqual([r.g.tree]);
    expect(r.log[3]).toBe('BROKE');
  });

  it('an interrupt DURING the build removes the worktree the build registered', () => {
    const r = flow({ argv: ['--pr', '987654'], build: 'interrupted' });
    expect(r.code).toBe(2);
    expect(r.destroyed).toHaveLength(1);
    expect(r.destroyed[0]).toMatch(/fixer-merge-987654-/);
    expect(git(r.g.repo, 'worktree', 'list')).not.toMatch(/fixer-merge-987654-/);
  });

  it('an ordinary refusal never sweeps: the queue fixer may be building the same PR', () => {
    const r = flow({ argv: ['--pr', '987655'], build: 'refused-while-fixer-builds' });
    expect(r.code).toBe(1);
    expect(r.result.why).toMatch(/could not build the merge result/);
    expect(r.destroyed).toEqual([]);
    expect(git(r.g.repo, 'worktree', 'list')).toMatch(/fixer-merge-987655-xyz/);
  });

  it('an interrupt while waiting for the local server still stops the server', () => {
    const r = flow({ interruptServerPoll: true });
    expect(r.code).toBe(2);
    expect(r.serverAlive).toEqual([]);
  });
});

// ─── private names (29 Sep 2026) ──────────────────────────────────────
//
// This repo is PUBLIC. A squash merge writes a commit message no local hook
// sees: GitHub builds it from the PR title, body and commit messages. On
// 29 Sep 2026 published messages were found naming tenants and addresses.
// Fictional names only: this file is public too.

const NAMED = 'Jane Testwood';
function roster(lines = `# test roster\n${NAMED}\nMartin\n`) {
  const d = tmp('merge-pr-roster-');
  writeFileSync(join(d, 'roster.txt'), lines);
  return { OD_REDACT_NAMES: join(d, 'roster.txt') };
}
const WITHHELD = '[withheld: names a person on the private roster]';
// Nothing the gate prints or logs may repeat the name it is protecting.
function neverRepeats(r, home) {
  expect(r.stdout).not.toMatch(/testwood/i);
  expect(r.stderr).not.toMatch(/testwood/i);
  expect(readFileSync(join(home, 'knowledge-os/logs/merge-gate.log'), 'utf8')).not.toMatch(/testwood/i);
}

describe('merge-pr.py refuses a PR whose squash message would name someone on the private roster', { timeout: 60_000 }, () => {
  // Through flow(), not cli(): if this check ever breaks, the run goes on into
  // the FAKE fixer and a scratch repo, never a real merge tree.
  const refusedEarly = (view, field) => {
    const r = flow({ affected: NONE, env: roster(), view });
    expect(r.code).toBe(1);
    expect(r.result.merged).toBe(false);
    expect(r.result.why).toMatch(new RegExp(`^PR #5 names a person on the private roster in: ${field}\\. This repo is PUBLIC`));
    // Refused on gh's word alone: one read, nothing built, nothing tested, nothing merged.
    expect(r.gh.trim().split('\n')).toHaveLength(1);
    expect(r.npx).toEqual([]);
    expect(r.destroyed).toEqual([]);
    expect(r.log[3]).toBe('REFUSED');
    neverRepeats(r, r.home);
    return r;
  };

  it('in the title: refused before anything is built, and the title is withheld from the result', () => {
    const r = refusedEarly({ ...OPEN, title: `Arrears: chase ${NAMED}` }, 'title');
    expect(r.result.title).toBe(WITHHELD);
  });

  it('in the body, in any case and split across a line: refused, the clean title still shown', () => {
    const r = refusedEarly({ ...OPEN, body: 'Chased JANE\n  testwood for the rent.' }, 'body');
    expect(r.result.title).toBe('Fix: a thing');
  });

  it('in a commit message gh lists: refused, naming the commit by its short sha', () => {
    refusedEarly({ ...OPEN, commits: [...OPEN.commits,
      { oid: 'd'.repeat(40), messageHeadline: 'Fix rent', messageBody: `Paid by ${NAMED}.` }] }, 'commit dddddddd');
  });

  it('in several places: every field is listed', () => {
    refusedEarly({ ...OPEN, title: NAMED, body: NAMED,
      commits: [{ oid: 'e'.repeat(40), messageHeadline: NAMED, messageBody: '' }] }, 'title, body, commit eeeeeeee');
  });

  it('a first name alone is NOT caught (full names only, by design) and the PR merges', () => {
    const r = flow({ affected: NONE, env: roster(), view: { ...OPEN, title: 'Jane paid the rent', body: 'Martin fixed it' } });
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(true);
    expect(r.result.privateNames).toBe('clean: title, body and 1 commit message(s)');
  });

  it('with no roster it warns, says NOT checked, and carries on (as the commit hooks do)', () => {
    const r = flow({ affected: NONE, env: { OD_REDACT_NAMES: '/nonexistent/roster.txt' },
      view: { ...OPEN, title: `Arrears: ${NAMED}` } });
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(true);
    expect(r.result.privateNames).toBe('NOT checked: no roster at /nonexistent/roster.txt');
    expect(r.stderr).toMatch(/private names NOT checked/);
  });

  for (const ff of [false, true]) {
    it(`a commit in the TESTED tree that gh never listed names someone: refused before the tests run${ff ? ' (fast-forward)' : ''}`, () => {
      // gh lists at most 100 commits, and a push during the gate adds commits it
      // never listed: the tree is what gets merged, so the tree is read too.
      const r = flow({ affected: NONE, ff, env: roster(), prMessage: `Docs\n\nRent from ${NAMED} is in.` });
      expect(r.code).toBe(1);
      expect(r.result.why).toMatch(new RegExp(`^PR #5 names a person on the private roster in: commit ${r.g.head.slice(0, 8)}\\.`));
      expect(r.npx).toEqual([]);
      expect(r.gh).not.toMatch(/pr merge/);
      expect(r.destroyed).toEqual([r.g.tree]);
      neverRepeats(r, r.home);
    });
  }

  it('the title is changed during the gate to name someone: the re-read just before merging refuses', () => {
    const r = flow({ affected: NONE, env: roster(), viewLate: { ...OPEN, title: `Arrears: ${NAMED}` } });
    expect(r.code).toBe(1);
    expect(r.result.merged).toBe(false);
    expect(r.result.why).toMatch(/^PR #5 changed during the gate and now names a person on the private roster in: title\./);
    expect(r.result.title).toBe('Fix: a thing');
    expect(r.gh).toMatch(/^pr view 5 --json title,body,commits$/m);
    expect(r.gh).not.toMatch(/pr merge/);
    neverRepeats(r, r.home);
  });

  it('the re-read before merging cannot be read: cannot judge, not merged', () => {
    const r = flow({ affected: NONE, env: roster(), viewLate: 'not json' });
    expect(r.code).toBe(1);
    expect(r.result.why).toMatch(/^cannot judge: could not re-read the PR before merging: gh gave no JSON/);
    expect(r.gh).not.toMatch(/pr merge/);
  });

  it('a clean PR with a roster loaded: checked three ways, then merged', () => {
    const r = flow({ affected: NONE, env: roster() });
    expect(r.code).toBe(0);
    expect(r.result.merged).toBe(true);
    expect(r.result.privateNames).toBe('clean: title, body and 1 commit message(s)');
    const views = r.gh.split('\n').filter(l => /^pr view 5 --json /.test(l) && !/state,mergedAt/.test(l));
    expect(views).toHaveLength(2);     // the first read, and the re-read just before merging
    expect(views[0]).toMatch(/,body,commits$/);
  });
});
