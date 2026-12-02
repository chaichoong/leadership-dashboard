// A Spotify podcast retry HELD because the episodes list could not be read never counted as an attempt, so the
// three-attempt hold never fired and nobody was told: an episode could stay off Spotify for ever (finding
// 20261119-agent-dispatch-1380, task recIOxibSoKTGQA0I). The fix stamps held_since on the first hold and raises ONE
// task through the task gate after 48 hours held. Review of PR 1076: one Spotify sign-out holds every episode, so an
// OPEN hold task is joined, never doubled (S2); the task says "may not have gone out" and why, with no hours in its
// name (S3); it is a TASK owned by the Operations Manager, because the Social Media Manager is never handed work (S5).
// Drives the REAL finish_extras and the real raiser on fakes: no Spotify, no Drive, no GoHighLevel, no Airtable, and
// the task gate is never run.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const CE = path.resolve(__dirname, '..', 'scripts', 'content-engine');

function py(body) {
  const script = String.raw`
import sys, os, io, json, contextlib, types, subprocess
sys.path.insert(0, ${JSON.stringify(CE)})
import publish, approval
res = None
with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
${body.split('\n').map((l) => '    ' + l).join('\n')}
print(json.dumps(res))
`;
  return JSON.parse(execFileSync('python3', ['-c', script], { encoding: 'utf8', cwd: CE }));
}

describe('a Spotify retry held on an unreadable list raises one task after 48 hours', () => {
  it('the real finish_extras: nothing under 48 h, one task at 48 h, never a second, and a readable list ends the hold', () => {
    const r = py('res = publish._selftest_spotify_hold_card()');
    expect(r.first_hold).toEqual({ status: 'failed', held_since: true, cards: 0, attempts: 1 });   // stamped, not an attempt
    expect(r.under_48h_cards).toBe(0);
    expect(r.at_48h).toEqual({ cards: 1, held_card: 'recFAKEHOLD1', says: true, names: [2300, 2301],
      why: 'the episodes list is not readable (signed out)' });           // every held episode, and the real reason
    expect(r.second_hold_cards).toBe(1);
    // S2: a second episode held past 48 h while that task is open joins its record; no second task
    expect(r.second_episode).toEqual({ cards: 1, held_card: 'recFAKEHOLD1', record: [2300, 2301] });
    expect(r.after_close).toEqual({ cards: 2, held_card: 'recFAKEHOLD2' });  // closed: the next hold gets a new one
    expect(r.uploads_while_held).toBe(0);                                                         // a hold never uploads blind
    expect(r.after_read).toEqual({ held_since: false, held_card: false, uploads: 1 });   // the read ends the hold AND its task link
    // MUST FIX (review of 3b3b57be): held_card counts only while THAT task is open
    expect(r.control_still_open).toEqual({ cards: 2, held_card: 'recFAKEHOLD2' });  // still open: no second task
    expect(r.closed_still_held).toEqual({ cards: 3, held_card: 'recFAKEHOLD3', names_closed: 'recFAKEHOLD2' });   // A: a new task naming the closed one
    // closed every hour for 10 hours: ONE new task, naming the closed one; the episode stays on record; 25 h on, the next
    expect(r.closed_hourly).toEqual({ cards: 1, names_closed: 'recCLOSED0', on_record: true, after_24h: 2, next_names: 'recFAKEHOLD4' });
    expect(r.read_clears).toEqual({ held_since: false, held_card: false });
    expect(r.held_again).toEqual({ cards: 6, held_card: 'recFAKEHOLD6' });          // B: read, failed upload, held again
    // S3: the open-task read fails 8 hours running: ONE ERROR line, at the 6th; the next good read resets the count
    expect(r.read_alarm).toEqual({ alarms: [0, 0, 0, 0, 0, 1, 0, 0], count: 8, reset: true, cards: 6, held_card: 'recFAKEHOLD6' });
    expect(r.gate_down).toEqual({ held_card: null, status: 'failed' });                          // retried next hour
  });

  it('the task goes through create-agent-task.py, owned by the Operations Manager, and says what it cannot prove', () => {
    const r = py(String.raw`
calls = []
class R:
    def __init__(self, rc, out): self.returncode, self.stdout, self.stderr = rc, out, ""
def fake_run(cmd, *a, **k):
    calls.append(cmd); return R(0, 'log line\n{"taskId": "recNEWHOLD"}')
publish.subprocess = types.SimpleNamespace(run=fake_run)
why = "the episodes list was not readable: the title search showed neither the title nor 'No results'"
first = publish.raise_spotify_hold_card([2300, 2301], "2026-12-01T10:00:00Z", why)
cmd = calls[0]
fields = json.loads(cmd[cmd.index("--fields-json") + 1])
replaced = publish.raise_spotify_hold_card([2300], "2026-12-01T10:00:00Z", why, earlier="recCLOSEDHOLD")
redesc = json.loads(calls[-1][calls[-1].index("--fields-json") + 1])[approval.TF["desc"]]
publish.subprocess = types.SimpleNamespace(run=lambda *a, **k: R(1, "refused"))
try: publish.raise_spotify_hold_card([2301], "x", why); refused = None
except SystemExit as ex: refused = str(ex)
res = {"first": first, "gate": os.path.basename(cmd[1]), "verb": cmd[2], "force": "--force" in cmd,
       "owner": cmd[cmd.index("--owner") + 1] if "--owner" in cmd else None,
       "name": fields[approval.TF["name"]], "team": fields.get(approval.TF["team"]), "status": fields[approval.TF["status"]],
       "desc": fields[approval.TF["desc"]], "refused": refused, "redesc": redesc}`);
    expect(r.first).toBe('recNEWHOLD');
    expect([r.gate, r.verb, r.force]).toEqual(['create-agent-task.py', 'create', true]);
    expect(r.owner).toBe('task-manager');              // S5: the Operations Manager places stuck tasks
    expect(r.team).toBeNull();                         // never the Social Media Manager, which is never handed work
    expect(r.status).toBe('Today');                    // a task, not an approval card
    expect(r.name).toContain('Runpreneur');            // the read's control matches on this word
    expect(r.name).not.toMatch(/\d/);                  // S3: no hours, no episode: one name for every hold
    expect(r.desc).toContain('Episode 2300, Episode 2301 may not have gone out');
    expect(r.desc).toContain("neither the title nor 'No results'");   // the real reason, from the list read
    expect(r.desc).toContain('over one page');         // signed in can be unreadable too
    expect(r.desc).toContain('More episodes may follow');
    expect(r.desc).toContain('not an approval');
    expect(r.refused).toContain('task gate failed');
    expect(r.desc).not.toContain('earlier task');
    expect(r.redesc).toContain('An earlier task for this, recCLOSEDHOLD, was closed while the episodes were still held');
  });

  it('the open-task read: closed tasks do not count, and a broken read raises nothing', () => {
    const r = py(String.raw`
seen = []
def fake(replies):
    def call(method, url, body=None):
        seen.append(url); return replies.pop(0)
    return call
publish.watch._airtable = fake([{"records": [{"id": "recCTL"}]}, {"records": [{"id": "recOPEN1"}]}])
found = publish.open_spotify_hold_task()
formula = __import__("urllib.parse").parse.unquote(seen[-1])
publish.watch._airtable = fake([{"records": [{"id": "recCTL"}]}, {"records": []}])
none = publish.open_spotify_hold_task()
out = []
for replies in ([{"records": []}], [{"records": [{"id": "recCTL"}]}, {"error": "INVALID_FILTER_BY_FORMULA"}]):
    publish.watch._airtable = fake(replies)
    try: publish.open_spotify_hold_task(); out.append(None)
    except SystemExit as ex: out.append(str(ex))
res = {"found": found, "none": none, "formula": formula, "broken": out}`);
    expect(r.found).toBe('recOPEN1');
    expect(r.none).toBeNull();
    expect(r.formula).toContain('{Status}!="Completed"');
    expect(r.formula).toContain('{Status}!="Cancelled"');
    expect(r.broken[0]).toContain('CONTROL failed');
    expect(r.broken[1]).toContain('no records list');
  });
});
