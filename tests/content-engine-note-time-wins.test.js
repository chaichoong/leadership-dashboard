// HIS TIME WINS (2 Dec 2026, fix 4; finding 20261011-agent-dispatch-826, task recXMbJNhzFkz0ALW, episode 2212).
// Kevin sent 2212 back saying its Learnings from my diary section starts at 5:55 of the full episode. The captions
// around that time hold no Learnings word (the small speech model wrote other words), and the note-time route only took
// his time when a Learnings word sat within 6 s before or 2 s after it, so his time was ignored, the clip finder found
// nothing, and the card was walled for the fixer lane. Now a time on his note always places the clip: on the Learnings
// words heard there when there are any (unchanged), and at his time anyway when there are none, marked "captions did not
// confirm" on the ledger, the receipt, the gate's proof line and a CHECK line at the top of the card.
// Everything runs on INVENTED captions: no video, no network, no Airtable, no Drive, no card is sent.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const CE = path.resolve(__dirname, '..', 'scripts', 'content-engine');

function py(body) {
  const script = String.raw`
import sys, os, io, json, tempfile, contextlib, types
sys.path.insert(0, ${JSON.stringify(CE)})
import render, watch, qa, approval
out, err = io.StringIO(), io.StringIO(); res = None
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
${body.split('\n').map((l) => '    ' + l).join('\n')}
print(json.dumps({"res": res, "out": out.getvalue(), "err": err.getvalue()}))
`;
  return JSON.parse(execFileSync('python3', ['-c', script], { encoding: 'utf8', cwd: CE }));
}

// 2212's shape: jingle cut at 22.09 s, his 5:55 on the full episode is 348 s on the recording. The captions there are
// the words the small model wrote for the passage (no Learnings word); the sign-off comes later.
const REDO_2212 = String.raw`
tmp = tempfile.mkdtemp(); clip = os.path.join(tmp, "c.insv"); open(clip, "w").write("x")
note = "The learnings from my diary section kick in at 5 minutes and 55 seconds of the full episode, so please revisit this."
led = {"c.insv": {"episode": 2212, "role": "episode", "status": "rendered", "local": clip, "date": "2026-06-21", "drive_id": "d",
                  "duration": 525.1, "intro_at": 22.09}}
watch.load_ledger = lambda: led; watch.save_ledger = lambda l: None
srt = os.path.join(tmp, "s.srt")
open(srt, "w").write("1\n00:05:40,000 --> 00:05:45,080\nrecovery sessions to ensure that you're not pushing yourself\n\n"
                     "2\n00:05:45,080 --> 00:05:47,000\nof injury unnecessarily.\n\n"
                     "3\n00:05:48,000 --> 00:05:54,520\nThe next one I have to say is that if you're training for a race\n\n"
                     "4\n00:08:15,000 --> 00:08:20,000\nstay positive, stay happy, see you tomorrow\n")
render.transcribe = lambda c, w: ("text", srt)
render.render_masters = lambda *a, **k: {}
render.title_from_transcript = lambda t: "t"
render.build_outputs = lambda *a, **k: {"lfmd": "l", "lfmd_yt": "y", "lfmd_srt": "s"}
render.publish_to_drive = lambda *a, **k: ("f", {"lfmd": "L", "lfmd_yt": "Y", "lfmd_srt": "S"})
render.find_or_create_record = lambda *a, **k: ("rec1", "found")
watch._airtable = lambda *a, **k: {}
render.release_hold = lambda d: None
unblocked = []
render.clear_block = lambda day, card, evidence, run=None, mark=None: unblocked.append(evidence) or True
approval.load_state = lambda: {"2212": {"task": "recFAKE0000002212", "verdict": "changes", "feedback": note, "redo_blocked": {"code": "x"}}}
sent = []
approval.refresh_card = lambda day, receipt=None: sent.append(open(receipt).read())
`;

describe('his time wins: the 2212 send-back gets its clip at 5:55', () => {
  it('the Learnings rebuild starts the clip at his time, ends it on the sign-off, and marks it unconfirmed', () => {
    const r = py(REDO_2212 + String.raw`
render.redo_lfmd(2212)
e = led["c.insv"]
res = {"window": e["lfmd_window"], "by": e["lfmd_window_by"], "note": e.get("lfmd_from_note"), "unused": e.get("lfmd_note_unused"),
       "receipt": sent, "unblocked": unblocked}`);
    const r2 = r.res;
    expect(r2.window).toEqual([348, 500]);        // his 5:55 (348 s recorded) to the sign-off cue's end, 8:20
    expect(r2.by).toBe('operator');
    expect(r2.note).toEqual({ full: 355, master: 348, window: [348, 500], heard: '', unconfirmed: true });
    expect(r2.unused).toBe(null);
    expect(r2.receipt).toHaveLength(1);
    expect(r2.receipt[0]).toContain('rebuilt from 5:55 to 8:27 of the full episode (placed at the time on your note (5:55); '
      + 'the captions did not confirm a Learnings line there)');
    expect(r2.unblocked[0]).toContain('placed at the time on Kevin\'s note; the captions did not confirm a Learnings line there');
  });

  it('the hourly receipt for the re-rendered day says the same', () => {
    const r = py(String.raw`
text = render.sent_back_receipt("The learnings from my diary section kick in at 5 minutes and 55 seconds of the full episode.")
ep = {"episode": 2212, "role": "episode", "status": "rendered", "intro_at": 22.09, "lfmd_window": [348.0, 500.0], "lfmd_window_by": "operator",
      "lfmd_from_note": {"full": 355.0, "master": 348.0, "window": [348.0, 500.0], "heard": "", "unconfirmed": True, "finder": [430.0, 500.0]}}
res = render.concrete_receipt(text, 2212, {"a": ep}, {"redo_lfmd_before": {"window": None}})`);
    expect(r.res).toContain('now runs from 5:55 to 8:27 of the full episode (placed at the time on your note (5:55); '
      + 'the captions did not confirm a Learnings line there, and the clip finder heard one at 7:17) (there was none before)');
  });

  it('CONTROL: a Learnings word heard near his time still starts the clip on it, with no unconfirmed mark', () => {
    const r = py(REDO_2212.replace('The next one I have to say is that if you\'re training for a race', 'So the learnings from my diary today are that')
      + String.raw`
render.redo_lfmd(2212)
res = led["c.insv"].get("lfmd_from_note")`);
    expect(r.res).toEqual({ full: 355, master: 348, window: [348, 500], heard: 'So the learnings from my diary today are that' });
  });

  it('a time past the end of the recording still places nothing and says so', () => {
    const r = py(REDO_2212.replace('5 minutes and 55 seconds', '9 minutes and 55 seconds') + String.raw`
try: render.redo_lfmd(2212); res = "rebuilt"
except SystemExit as ex: res = str(ex)
res = [res, led["c.insv"].get("lfmd_from_note")]`);
    expect(r.res).toEqual(['episode 2212 has no diary section in its transcript', null]);
    expect(r.err).toContain('is past the end of the recording');
  });
});

describe('the gate and the card carry the mark', () => {
  const EP = String.raw`
ep = {"lfmd_window": [348.0, 500.0], "duration": 900.0, "lfmd_window_by": "operator", "intro_at": 22.09}
note = {"full": 355.0, "master": 348.0, "window": [348.0, 500.0], "heard": "", "unconfirmed": True}
`;
  it('a clip placed at his time passes the share rule on his note, and the proof line says the captions did not confirm it', () => {
    const r = py(EP + String.raw`
res = [list(qa.lfmd_position(dict(ep, lfmd_from_note=note), 0, 2212)),
       list(qa.lfmd_position(dict(ep, lfmd_from_note=dict(note, unconfirmed=None)), 0, 2212)[:2]),
       list(qa.lfmd_position(dict(ep, lfmd_from_note=dict(note, unconfirmed="yes")), 0, 2212)[:2]),
       list(qa.lfmd_position(dict(ep, lfmd_from_note=dict(note, window=[300.0, 400.0])), 0, 2212)[:2])]`);
    // 348 s of a 900 s recording is 38%, under the 40% share rule: without the mark this clip is refused
    expect(r.res[0].slice(0, 2)).toEqual([true, true]);
    expect(r.res[0][2]).toContain('placed by the time on your note, captions did not confirm a Learnings line there (5:55 of the full episode)');
    expect(r.res.slice(1)).toEqual([[false, true], [false, true], [false, true]]);   // no mark, a mark that is not True, another window
  });

  it('the card puts a CHECK line at the top when the gate placed the clip at his time unconfirmed', () => {
    const r = py(EP + String.raw`
line = "- Learnings clip position: " + qa.lfmd_position(dict(ep, lfmd_from_note=note), 0, 2212)[2]
full = {"fields": {"Video Edited URL": "v", "Thumbnail URL": "t", "Summary Video URL": "s", "Reframed Video URL": "r"}}
with_mark = approval.build_card(2212, full, proof_lines=["Checks the engine ran on the files (proof, not a promise):", line])[2]
without = approval.build_card(2212, full, proof_lines=["Checks the engine ran on the files (proof, not a promise):", "- Learnings clip position: starts at 7:00"])[2]
res = [with_mark.split("\n\n")[1], without.split("\n\n")[1], line in with_mark]`);
    expect(r.res[0]).toBe('CHECK BEFORE YOU APPROVE: the Learnings from my diary clip starts at the time on your note, but the captions '
      + 'did not confirm a Learnings line there. Watch its first seconds; if it is the wrong place, send the card back with the right time.');
    expect(r.res[1].startsWith('Watch before you approve:')).toBe(true);
    expect(r.res[2]).toBe(true);
  });
});
