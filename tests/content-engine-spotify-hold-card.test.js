// A Spotify podcast retry HELD because the episodes list could not be read never counted as an attempt, so the
// three-attempt hold never fired and nobody was told: an episode could stay off Spotify for ever (finding
// 20261119-agent-dispatch-1380, task recIOxibSoKTGQA0I). The fix stamps held_since on the first hold and raises ONE
// card through the task gate after 48 hours held. Drives the REAL finish_extras and the real card raiser on fakes:
// no Spotify, no Drive, no GoHighLevel, no Airtable, and the task gate is never run.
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

describe('a Spotify retry held on an unreadable list raises one card after 48 hours', () => {
  it('the real finish_extras: nothing under 48 h, one card at 48 h, never a second, and a readable list ends the hold', () => {
    const r = py('res = publish._selftest_spotify_hold_card()');
    expect(r.first_hold).toEqual({ status: 'failed', held_since: true, cards: 0, attempts: 1 });   // stamped, not an attempt
    expect(r.under_48h_cards).toBe(0);
    expect(r.at_48h).toEqual({ cards: 1, held_card: 'recFAKEHOLD1', says: true });
    expect(r.second_hold_cards).toBe(1);
    expect(r.uploads_while_held).toBe(0);                                                         // a hold never uploads blind
    expect(r.after_read).toEqual({ held_since: false, held_card: 'recFAKEHOLD1', uploads: 1 });
    expect(r.gate_down).toEqual({ held_card: null, status: 'failed' });                          // retried next hour
  });

  it('the card goes through create-agent-task.py, once per episode, and a card already on the board is reused', () => {
    const r = py(String.raw`
calls = []
class R:
    def __init__(self, rc, out): self.returncode, self.stdout, self.stderr = rc, out, ""
def fake_run(cmd, *a, **k):
    calls.append(cmd); return R(0, 'log line\n{"taskId": "recNEWHOLD"}')
publish.subprocess = types.SimpleNamespace(run=fake_run)
board = {}
approval.existing_task = lambda name: board.get(name)
pod = {"title": "Episode 2300 - T"}
first = publish.raise_spotify_hold_card(2300, pod, "2026-12-01T10:00:00Z")
cmd = calls[0]
fields = json.loads(cmd[cmd.index("--fields-json") + 1])
board[publish.spotify_hold_card_name(2300)] = "recOLDHOLD"
again = publish.raise_spotify_hold_card(2300, pod, "2026-12-01T10:00:00Z")
publish.subprocess = types.SimpleNamespace(run=lambda *a, **k: R(1, "refused"))
board.clear()
try: publish.raise_spotify_hold_card(2301, pod, "x"); refused = None
except SystemExit as ex: refused = str(ex)
res = {"first": first, "gate": os.path.basename(cmd[1]), "verb": cmd[2], "force": "--force" in cmd,
       "name": fields[approval.TF["name"]], "team": fields[approval.TF["team"]], "desc": fields[approval.TF["desc"]],
       "again": again, "calls": len(calls), "refused": refused}`);
    expect(r.first).toBe('recNEWHOLD');
    expect([r.gate, r.verb, r.force]).toEqual(['create-agent-task.py', 'create', true]);
    expect(r.name).toContain('Episode 2300');
    expect(r.name).toContain('Runpreneur');            // approval.existing_task's control matches on this word
    expect(r.team).toEqual(['recRcy1Edas6rGaaF']);     // the Social Media Manager, the engine's own agent
    expect(r.desc).toContain('Spotify sign-in');
    expect(r.again).toBe('recOLDHOLD');
    expect(r.calls).toBe(1);                           // the second call found the card and created nothing
    expect(r.refused).toContain('task gate failed');
  });
});
