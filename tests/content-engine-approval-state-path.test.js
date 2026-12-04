// No test can reach the Content Engine's live state (finding 20261203-phase-3-1559).
//
// What happened: tests/content-engine-note-time-wins.test.js stubs `approval.load_state` to hand
// back a fixture episode and does NOT stub `approval.save_state`. approval.mark re-reads the state
// and saves it on purpose (a step running after the sync must not save a copy read before it), so
// the fixture episode 2121, task recFAKE0000002121, was written into the live
// ~/knowledge-os/logs/content-engine/approvals.json. The hourly sync then read 2121 as a sent-back
// card on every run and recorded redo_not_queued against an Airtable card id that does not exist.
// It was harmless only because that day carried a youtube_link, so content_report.py excluded it;
// a fixture day without one would have been worked every hour and stuck for ever.
//
// Stubbing the writer per test is a list that is always one test short, so two things changed.
// watch.py reads CONTENT_ENGINE_DIR, which tests/setup-state-dirs.js points at a fresh temp folder
// for every test file, the same way AGENT_DISPATCH_DIR already protects the dispatcher's ledger.
// And approval.py's and publish.py's state paths are resolved at CALL time rather than bound at
// import, so redirecting watch.LEDGER inside a test actually moves the write.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';

const CE = path.resolve(__dirname, '..', 'scripts', 'content-engine');

function py(body, env) {
  const script = String.raw`
import sys, os, io, json, tempfile, contextlib
sys.path.insert(0, ${JSON.stringify(CE)})
import watch, approval, publish
out, err = io.StringIO(), io.StringIO(); res = None
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
${body.split('\n').map((l) => '    ' + l).join('\n')}
print(json.dumps({"res": res, "out": out.getvalue(), "err": err.getvalue()}))
`;
  return JSON.parse(execFileSync('python3', ['-c', script], {
    encoding: 'utf8', cwd: CE, env: { ...process.env, ...(env || {}) },
  })).res;
}

const LIVE = path.join(os.homedir(), 'knowledge-os', 'logs', 'content-engine');

describe('the Content Engine state a test can reach', () => {
  it('every test file runs with the state folder moved off the live one', () => {
    // The env var every Python child a test starts inherits. Set by tests/setup-state-dirs.js.
    expect(process.env.CONTENT_ENGINE_DIR).toBeTruthy();
    expect(process.env.CONTENT_ENGINE_DIR.startsWith(LIVE)).toBe(false);
    const r = py(String.raw`
import render, platform_copy, content_report, performance, runpreneur_sync, runpreneur_map, od_lane, drive_api
res = {"ledger": watch.LEDGER, "approvals": approval._state_path(), "publishing": publish._state_path(),
       "cardFailures": approval._failures_path(),
       "work": watch.WORK, "publishCache": publish.PUBLISH_CACHE, "driveIds": drive_api.IDS_FILE,
       "intro": render.INTRO_LOCAL, "kmCache": platform_copy.KM_CACHE,
       "publisherStamp": content_report.PUBLISHER_STAMP, "performance": performance.STATE,
       "runpreneurSync": runpreneur_sync.STATE, "runpreneurMap": runpreneur_map.STATE_DIR,
       "odBank": od_lane.BANK, "odLane": od_lane.STATE, "odPoints": od_lane.POINTS,
       "odCards": od_lane.CARDS_DIR}`);
    // Round 2 of finding 20261203-phase-3-1559: the second reviewer found five more state paths the
    // first fix did not move. Every one this folder writes is named here, so the next one that is
    // added hard-coded, or bound to the live folder, fails the gate rather than reaching Kevin's
    // live state through a test. Keep this list complete.
    for (const key of Object.keys(r)) {
      expect(r[key].startsWith(process.env.CONTENT_ENGINE_DIR), key).toBe(true);
      expect(r[key].startsWith(LIVE), key).toBe(false);
    }
  });

  it('a write with no CONTENT_ENGINE_DIR still goes beside the ledger, so the real run is unchanged', () => {
    const r = py(String.raw`
box = tempfile.mkdtemp()
watch.LEDGER = os.path.join(box, "ledger.json")
# Pin the import-bound constants at a sentinel folder. Code from BEFORE the fix writes THERE, so
# back-testing this file cannot reach the live state. It did on 3 Dec 2026, when the first version
# of this test was run against origin/main and wrote the fixture over the real approvals.json: the
# strongest proof the bug was real, and a trap this test must not leave for the next reader.
approval.STATE = os.path.join(box, "sentinel", "approvals.json")
publish.STATE = os.path.join(box, "sentinel", "publishing.json")
approval.save_state({"2121": {"task": "recFAKE0000002121"}})
publish.save_state({"2121": {"youtube_link": "x"}})
res = {"approvals": os.path.exists(os.path.join(box, "approvals.json")),
       "publishing": os.path.exists(os.path.join(box, "publishing.json")),
       "sentinel": os.path.exists(os.path.join(box, "sentinel")),
       "read_back": approval.load_state(), "box": box}`, { CONTENT_ENGINE_DIR: '' });
    // Bound at import, both writes would have gone to the real folder instead of the redirected one.
    expect(r.approvals).toBe(true);
    expect(r.publishing).toBe(true);
    expect(r.sentinel).toBe(false);   // nothing reached the import-bound path
    expect(r.read_back).toEqual({ '2121': { task: 'recFAKE0000002121' } });
  });
});
