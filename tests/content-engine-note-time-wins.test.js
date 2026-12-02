// Kevin's send-back time is the cut ONLY when nothing else gives a clip (2 Dec 2026, fix 4; finding
// 20261011-agent-dispatch-826, task recXMbJNhzFkz0ALW, episode 2212).
//
// 2212: he said the Learnings section starts at 5:55. The captions there hold no Learnings word (the small speech model
// wrote other words), the clip finder heard the line nowhere in the episode, and the note-time route takes his time only
// when a Learnings word sits 6 s before to 2 s after it. So there was no clip, and the card was walled for ever.
//
// Ruling (planner, revised the same day): his time is the cut ONLY when the finder has NO Learnings window anywhere in
// the episode and no window is kept or placed by hand. Then the clip starts at his time, marked "captions did not hear
// the Learnings line anywhere", on the receipt, the gate's proof line and a CHECK line on top of the card. Everywhere
// else M1 of the PR 948 review stands, and the output is exactly origin/main's (asserted below on 2132's shape, with
// origin/main's own output, ledger, receipts and log lines, captured 2 Dec 2026 by running the same harness on both).
// The 40% share rule is NOT waived for such a clip: it measures where the clip starts, which a wrong time can get wrong.
//
// Everything runs on INVENTED captions: no video, no network, no Airtable, no Drive, no card is sent.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const CE = path.resolve(__dirname, '..', 'scripts', 'content-engine');

function py(body) {
  const script = String.raw`
import sys, os, io, json, tempfile, contextlib, types, subprocess
sys.path.insert(0, ${JSON.stringify(CE)})
import render, watch, qa, approval
out, err = io.StringIO(), io.StringIO(); res = None
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
${body.split('\n').map((l) => '    ' + l).join('\n')}
print(json.dumps({"res": res, "out": out.getvalue(), "err": err.getvalue()}))
`;
  return JSON.parse(execFileSync('python3', ['-c', script], { encoding: 'utf8', cwd: CE }));
}

// A Learnings rebuild (render.redo_lfmd) on invented captions, with every outside call faked.
const REBUILD = (day, note, captions, entry) => String.raw`
tmp = tempfile.mkdtemp(); clip = os.path.join(tmp, "c.insv"); open(clip, "w").write("x")
note = ${JSON.stringify(note)}
led = {"c.insv": dict({"episode": ${day}, "role": "episode", "status": "rendered", "local": clip, "date": "2026-06-21", "drive_id": "d"}, **json.loads(${JSON.stringify(JSON.stringify(entry))}))}
watch.load_ledger = lambda: led; watch.save_ledger = lambda l: None
srt = os.path.join(tmp, "s.srt")
open(srt, "w").write(${JSON.stringify(captions)})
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
approval.load_state = lambda: {"${day}": {"task": "recFAKE000000${day}", "verdict": "changes", "feedback": note, "redo_blocked": {"code": "x"}}}
sent = []
approval.refresh_card = lambda day, receipt=None: sent.append(open(receipt).read())
`;
const ENTRY_OF = 'e = led["c.insv"]; entry = {k: e.get(k) for k in ("lfmd_window", "lfmd_window_by", "lfmd_from_note", "lfmd_note_unused", "lfmd_phrase")}';

// 2212's shape: jingle cut at 22.09 s, so his 5:55 on the full episode is 348 s on the recording. The captions there are
// the words the small model wrote for the passage (no Learnings word), and nothing else in the talk names the diary.
const NOTE_2212 = 'The learnings from my diary section kick in at 5 minutes and 55 seconds of the full episode, so please revisit this.';
const CAPS_2212 = '1\n00:05:40,000 --> 00:05:45,080\nrecovery sessions to ensure that you\'re not pushing yourself\n\n'
  + '2\n00:05:45,080 --> 00:05:47,000\nof injury unnecessarily.\n\n'
  + '3\n00:05:48,000 --> 00:05:54,520\nThe next one I have to say is that if you\'re training for a race\n\n'
  + '4\n00:08:15,000 --> 00:08:20,000\nstay positive, stay happy, see you tomorrow\n';
const MARK_2212 = { full: 355, master: 348, window: [348, 500], heard: '', unconfirmed: true };

describe('no Learnings window anywhere: his time is the cut, marked (2212)', () => {
  it('the rebuild starts the clip at his 5:55, ends it on the sign-off, marks it, and the receipt says why', () => {
    const r = py(REBUILD(2212, NOTE_2212, CAPS_2212, { duration: 525.1, intro_at: 22.09 }) + String.raw`
render.redo_lfmd(2212)
${ENTRY_OF}
res = {"entry": entry, "receipt": sent, "unblocked": unblocked}`).res;
    expect(r.entry).toEqual({ lfmd_window: [348, 500], lfmd_window_by: 'operator', lfmd_from_note: MARK_2212, lfmd_note_unused: null, lfmd_phrase: null });
    expect(r.receipt).toHaveLength(1);
    expect(r.receipt[0]).toContain('rebuilt from 5:55 to 8:27 of the full episode (placed at the time on your note (5:55), '
      + 'because the captions did not hear the Learnings line anywhere in this episode)');
    expect(r.unblocked[0]).toContain('placed at the time on Kevin\'s note; the captions heard no Learnings line anywhere in the episode');
  });

  it('the hourly receipt for the re-rendered day says the same', () => {
    const r = py(String.raw`
text = render.sent_back_receipt(${JSON.stringify(NOTE_2212)})
ep = {"episode": 2212, "role": "episode", "status": "rendered", "intro_at": 22.09, "lfmd_window": [348.0, 500.0], "lfmd_window_by": "operator",
      "lfmd_from_note": {"full": 355.0, "master": 348.0, "window": [348.0, 500.0], "heard": "", "unconfirmed": True}}
res = render.concrete_receipt(text, 2212, {"a": ep}, {"redo_lfmd_before": {"window": None}})`).res;
    expect(r).toContain('now runs from 5:55 to 8:27 of the full episode (placed at the time on your note (5:55), because the captions '
      + 'did not hear the Learnings line anywhere in this episode) (there was none before)');
  });

  it('2121-type: a time that belongs to ANOTHER episode, on one with no Learnings line, still cuts there, with the warning', () => {
    // 2121 was given 2122's 5:05 on 19 Oct 2026. Here the episode has no diary line at all; his 5:05 (298 s recorded,
    // jingle cut at 25.65 s, 7 s jingle) is cut, the gate passes it on the share rule (298 of 600 s, 49%) and the card
    // carries the CHECK line, so he sees it is the wrong place and sends it back.
    const caps = '1\n00:04:50,000 --> 00:05:10,000\nand the dog was barking at the gate the whole way round\n\n'
      + '2\n00:07:20,000 --> 00:07:30,000\nthank you as always, see you tomorrow\n';
    const r = py(REBUILD(2121, 'Learnings from my diary is at 5:05 of the full episode.', caps, { duration: 600.0, intro_at: 25.65 }) + String.raw`
render.redo_lfmd(2121)
${ENTRY_OF}
pos = qa.lfmd_position(e, 0, 2121)
full = {"fields": {"Video Edited URL": "v", "Thumbnail URL": "t", "Summary Video URL": "s", "Reframed Video URL": "r"}}
card = approval.build_card(2121, full, proof_lines=["Checks the engine ran on the files (proof, not a promise):", "- Learnings clip position: " + pos[2]])[2]
res = {"entry": entry, "pos": list(pos[:2]), "detail": pos[2], "top": card.split("\n\n")[1]}`).res;
    expect(r.entry.lfmd_window).toEqual([298, 450]);
    expect(r.entry.lfmd_from_note).toEqual({ full: 305, master: 298, window: [298, 450], heard: '', unconfirmed: true });
    expect(r.pos).toEqual([true, true]);
    expect(r.detail).toContain('placed by the time on your note, captions did not hear the Learnings line anywhere in the episode (5:05 of the full episode)');
    expect(r.top).toBe('CHECK BEFORE YOU APPROVE: the Learnings from my diary clip starts at the time you gave, because the captions '
      + 'did not hear the Learnings line anywhere in this episode. Watch its first seconds; if it is the wrong place, send the card back with the right time.');
  });

  it('a time past the end of the recording places nothing, as on origin/main', () => {
    const r = py(REBUILD(2212, NOTE_2212.replace('5 minutes and 55 seconds', '9 minutes and 55 seconds'), CAPS_2212, { duration: 525.1, intro_at: 22.09 }) + String.raw`
try: render.redo_lfmd(2212); res = "rebuilt"
except SystemExit as ex: res = str(ex)
res = [res, led["c.insv"].get("lfmd_from_note")]`);
    expect(r.res).toEqual(['episode 2212 has no diary section in its transcript', null]);
    expect(r.err).toContain('(9:55 of the full episode) found no Learnings line; the finder decides');
  });
});

describe('a Learnings window anywhere else, or a hand window: exactly origin/main (M1 stands)', () => {
  it('2132\'s shape: the finder heard the line at 6:58, his 4:50 heard nothing; the rebuild, receipts and logs equal origin/main\'s', () => {
    const NOTE = 'Learning from my diary is at 4m50s of the episode - please sort and resubmit for approval';
    const caps = '1\n00:04:30,000 --> 00:04:40,000\nAnd that\'s what I\'m saying at the moment. My team\n\n'
      + '2\n00:06:58,000 --> 00:07:05,000\nSo ultimately the learnings from my diary today are that\n\n'
      + '3\n00:09:30,000 --> 00:09:40,000\nthank you as always, see you tomorrow\n';
    const r = py(REBUILD(2132, NOTE, caps, { duration: 600.0, intro_at: 27.27, date: '2026-02-02' }) + String.raw`
render.redo_lfmd(2132)
${ENTRY_OF}
hourly = render.concrete_receipt(render.sent_back_receipt(note), 2132, {"a": dict(e, status="rendered")}, {"redo_lfmd_before": {"window": None}})
res = {"entry": entry, "receipt": sent, "unblocked": unblocked, "hourly": hourly}`);
    // origin/main 3701a64a, same harness: every value below was printed by it
    expect(r.res.entry).toEqual({ lfmd_from_note: null, lfmd_note_unused: { full: 290 }, lfmd_phrase: 'learnings from my diary', lfmd_window: [418, 580], lfmd_window_by: 'detector' });
    expect(r.res.receipt).toEqual(['- ' + NOTE + ' → the Learnings from my diary clip is rebuilt from 7:05 to 9:47 of the full episode (your time (4:50) found no Learnings line; the clip is from the clip finder) and goes to the socials and the YouTube Short with this episode\n']);
    expect(r.res.unblocked).toEqual(['the Learnings clip of episode 2132 was rebuilt from 418.0 to 580.0 s (found by the detector)']);
    expect(r.res.hourly).toBe('- ' + NOTE + ' → the episode was re-rendered and its Learnings from my diary clip now runs from 7:05 to 9:47 of the full episode (your time (4:50) found no Learnings line; the clip is from the clip finder) (there was none before); it goes to the socials and the YouTube Short with this episode\n');
    expect(r.err).toBe("episode 2132: the Learnings time on Kevin's note (4:50 of the full episode) found no Learnings line; the finder decides\n");
    expect(r.out).toBe('episode 2132: Learnings clip rebuilt -> ok (record rec1)\n');
  });

  it('the night render: a finder window elsewhere, a kept hand window, a doubted hand window all decide exactly as origin/main', () => {
    const r = py(String.raw`
talk = ["some of the talk goes here"] * 300 + ["So the learnings from my diary today are that"] + ["rest more"] * 60 + ["thank you as always, see you tomorrow"] + ["[BLANK_AUDIO]"] * 3
quiet = ["some of the talk goes here"] * 300 + ["rest more"] * 61 + ["thank you as always, see you tomorrow"] + ["[BLANK_AUDIO]"] * 3
def cues(lines): return "".join("%d\n00:%02d:%02d,000 --> 00:%02d:%02d,900\n%s\n\n" % (i + 1, i // 60, i % 60, i // 60, i % 60, t) for i, t in enumerate(lines))
tmp = tempfile.mkdtemp(); clip = os.path.join(tmp, "VID_X.insv"); open(clip, "w").write("x")
TALK = [talk]
def transcribe(c, w):
    s = os.path.join(w, "transcript.srt"); open(s, "w").write(cues(TALK[0])); return " ".join(TALK[0]), s
class P:
    def __init__(self, o): self.stdout, self.returncode = o, 0
real = subprocess.run
subprocess.run = lambda cmd, *a, **k: P("400") if os.path.basename(cmd[0]) == "ffprobe" else real(cmd, *a, **k)
render.transcribe = transcribe
def stop(*a, **k): raise RuntimeError("stopped after the window was decided")
render.clip_role = lambda d, has: "episode"
render.find_pans_for = stop
sys.modules["pointing"] = types.SimpleNamespace(pans_arg=lambda p: "")
watch.save_ledger = lambda l: None
watch.spoken_day = lambda t: 2132
watch.resolve_episode = lambda d, s, prev_day_has_talk=False: (2132, "test")
res = []
for t, seed in ((talk, {"lfmd_at_keep": {"full": 107.0, "master": 100.0}}),
                (quiet, {"lfmd_at_keep": {"full": 107.0, "master": 100.0}, "lfmd_window_keep": [150.0, 250.0]}),
                (quiet, {"lfmd_at_keep": {"full": 107.0, "master": 100.0}, "lfmd_window_doubted": [150.0, 250.0]})):
    TALK[0] = t
    led = {"VID_X.insv": dict({"local": clip, "date": "2026-02-19", "day": 2132, "status": "pulled"}, **seed)}
    e1 = io.StringIO()
    with contextlib.redirect_stderr(e1):
        try: render.process("VID_X.insv", led, keep=True)
        except RuntimeError: pass
    e = led["VID_X.insv"]
    res.append([{k: e.get(k) for k in ("lfmd_window", "lfmd_window_by", "lfmd_from_note", "lfmd_note_unused", "lfmd_doubted_kept", "lfmd_phrase")}, e1.getvalue()])`).res;
    // origin/main 3701a64a, same harness: every value below was printed by it
    const LOG = (who) => "VID_X.insv: the Learnings time on Kevin's note (1:47 of the full episode) found no Learnings line; " + who + ' decides this render\n';
    expect(r[0]).toEqual([{ lfmd_window: [300, 361.9], lfmd_window_by: 'detector', lfmd_from_note: null, lfmd_note_unused: { full: 107 }, lfmd_doubted_kept: null, lfmd_phrase: 'learnings from my diary' }, LOG('the detector')]);
    expect(r[1]).toEqual([{ lfmd_window: [150, 250], lfmd_window_by: 'operator', lfmd_from_note: null, lfmd_note_unused: { full: 107 }, lfmd_doubted_kept: null, lfmd_phrase: null }, LOG('the kept window')]);
    expect(r[2][0]).toEqual({ lfmd_window: [150, 250], lfmd_window_by: 'operator', lfmd_from_note: null, lfmd_note_unused: { full: 107 }, lfmd_doubted_kept: true, lfmd_phrase: null });
    expect(r[2][1].startsWith(LOG('the detector'))).toBe(true);
  });
});

describe('the gate judges a note-placed clip by the 40% rule, and the card carries the mark', () => {
  const EP = String.raw`
ep = {"lfmd_window": [348.0, 500.0], "duration": 525.1, "lfmd_window_by": "operator", "intro_at": 22.09}
note = {"full": 355.0, "master": 348.0, "window": [348.0, 500.0], "heard": "", "unconfirmed": True}
early = {"lfmd_window": [113.0, 290.0], "duration": 600.0, "lfmd_window_by": "operator", "intro_at": 25.65}
enote = {"full": 120.0, "master": 113.0, "window": [113.0, 290.0], "heard": "", "unconfirmed": True}
`;
  it('past 40%: passes, and its proof line says the captions did not hear the line', () => {
    const r = py(EP + 'res = list(qa.lfmd_position(dict(ep, lfmd_from_note=note), 0, 2212))').res;
    expect(r.slice(0, 2)).toEqual([true, true]);
    expect(r[2]).toContain('placed by the time on your note, captions did not hear the Learnings line anywhere in the episode (5:55 of the full episode)');
  });

  it('before 40%: NOT exempt; the gate refuses, saying the time may belong elsewhere, exactly where an unmarked hand window is refused', () => {
    const r = py(EP + String.raw`
res = [list(qa.lfmd_position(dict(early, lfmd_from_note=enote), 0, 2121)),
       list(qa.lfmd_position(early, 0, 2121)[:2]),
       list(qa.lfmd_position(dict(early, lfmd_from_note=dict(enote, unconfirmed="yes")), 0, 2121)[:2]),
       list(qa.lfmd_position(dict(early, lfmd_from_note=dict(enote, window=[100.0, 290.0])), 0, 2121)[:2])]`).res;
    expect(r[0].slice(0, 2)).toEqual([false, true]);
    expect(r[0][2]).toContain('captions did not hear the Learnings line anywhere in the episode (2:00 of the full episode), and it starts before 40% of the');
    expect(r[0][2]).toContain('may belong to another part or another episode');
    expect(r.slice(1)).toEqual([[false, true], [false, true], [false, true]]);
  });

  it('the CHECK line goes on top only when the proof carries the mark', () => {
    const r = py(EP + String.raw`
line = "- Learnings clip position: " + qa.lfmd_position(dict(ep, lfmd_from_note=note), 0, 2212)[2]
full = {"fields": {"Video Edited URL": "v", "Thumbnail URL": "t", "Summary Video URL": "s", "Reframed Video URL": "r"}}
with_mark = approval.build_card(2212, full, proof_lines=["Checks the engine ran on the files (proof, not a promise):", line])[2]
without = approval.build_card(2212, full, proof_lines=["Checks the engine ran on the files (proof, not a promise):", "- Learnings clip position: starts at 7:00"])[2]
res = [with_mark.split("\n\n")[1], without.split("\n\n")[1], line in with_mark]`).res;
    expect(r[0]).toBe('CHECK BEFORE YOU APPROVE: the Learnings from my diary clip starts at the time you gave, because the captions '
      + 'did not hear the Learnings line anywhere in this episode. Watch its first seconds; if it is the wrong place, send the card back with the right time.');
    expect(r[1].startsWith('Watch before you approve:')).toBe(true);
    expect(r[2]).toBe(true);
  });
});
