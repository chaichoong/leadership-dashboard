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
approval.save_state = lambda st: None   # finding 20261203-phase-3-1559: this fixture reached the LIVE approvals.json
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
const MARK_2212 = { full: 355, master: 348, window: [348, 500], heard: '', unconfirmed: true, end_confirmed: true };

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
    expect(r.entry.lfmd_from_note).toEqual({ full: 305, master: 298, window: [298, 450], heard: '', unconfirmed: true, end_confirmed: true });
    expect(r.pos).toEqual([true, true]);
    expect(r.detail).toContain('placed by the time on your note, captions did not hear the Learnings line anywhere in the episode (5:05 of the full episode)');
    expect(r.top).toBe('CHECK BEFORE YOU APPROVE: the Learnings from my diary clip starts at 5:05, the time on your note, because the captions '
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
    expect(r[0]).toBe('CHECK BEFORE YOU APPROVE: the Learnings from my diary clip starts at 5:55, the time on your note, because the captions '
      + 'did not hear the Learnings line anywhere in this episode. Watch its first seconds; if it is the wrong place, send the card back with the right time.');
    expect(r[1].startsWith('Watch before you approve:')).toBe(true);
    expect(r[2]).toBe(true);
  });
});

// Review of PR 1076 (attack on 6cb9cae2), S1: the note parser, the CHECK line's time, and an end with no sign-off.
describe('S1: his time is read only when it is plainly the Learnings start', () => {
  it('the attacker\'s notes: 5m55 is 5:55, a time about another subject or episode is no time', () => {
    const notes = [
      ['The learnings from my diary clip is missing. It starts at 5:55.', 355],
      ['The learnings from my diary clip is missing, it starts at 5m55', 355],        // 6cb9cae2 read 5:00
      ['The learnings from my diary clip is missing, it starts at 5.55', null],
      ['The learnings from my diary clip is missing, it starts at 555', null],
      ['The learnings from my diary clip is missing. The thumbnail title is wrong at 2:10.', null],
      ['The learnings from my diary clip is missing. Also cut the jingle at 0:26.', null],
      ['The learnings from my diary clip is missing, it starts at 5:55. In the short it is at 0:40.', 355],
      ['Learnings from my diary missing: starts at 5:55, and the audio drops at 3:10 in the learnings.', null],
      ['The learnings from my diary clip should start about 6 minutes and 30 seconds in.', 390],
      ['The learnings from my diary clip should start at minus 5:55.', null],
      ['The learnings from my diary clip is missing and the thumbnail at 2:10 is blurry.', null],   // 6cb9cae2 read 2:10
      ['The learnings from my diary clip cuts off too early, it should end at 7:30.', null],
      ['The learnings from my diary clip should run until 7:30.', null],
      ['There are no learnings from my diary. Last episode they were at 5:55.', null],
      ['There are no learnings from my diary on this. On episode 2120 it was at 5:55.', null],
      ['Please add the learnings from my diary, I mention my diet at 3:20 but the learnings are at the end.', null],
      ['The learnings from my diary are missing. Around 2:00 I talk about my training, which is fine.', null],
      ['No learnings from my diary clip. The learnings are about 10 seconds before the end.', null],
      ['Learning from my diary is at 4m50s of the episode - please sort and resubmit for approval', 290],
      ['The learnings from my diary start at 5 minutes 20', null],                    // a bare number after minutes is no time
      ['The learnings from my diary start at 6m40s.', 400],
    ];
    const r = py('res = [render.learnings_time_from(n)[1] for n in ' + JSON.stringify(notes.map((n) => n[0])) + ']').res;
    expect(r).toEqual(notes.map((n) => n[1]));
  });
});

const CAPS_NOSIGN = CAPS_2212.replace('stay positive, stay happy, see you tomorrow', 'and then the road went uphill for a while')
  + '\n5\n00:10:30,000 --> 00:10:35,000\nmore about the shoes and the weather\n\n6\n00:12:00,000 --> 00:12:05,000\nbye\n';

describe('S1: no sign-off after his time, so the end is not confirmed either', () => {
  it('the rebuild marks the end, the gate line and the CHECK line say the time and the end, and so does the receipt', () => {
    const r = py(REBUILD(2212, NOTE_2212, CAPS_NOSIGN, { duration: 730.0, intro_at: 22.09 }) + String.raw`
render.redo_lfmd(2212)
${ENTRY_OF}
pos = qa.lfmd_position(e, 0, 2212)
full = {"fields": {"Video Edited URL": "v", "Thumbnail URL": "t", "Summary Video URL": "s", "Reframed Video URL": "r"}}
card = approval.build_card(2212, full, proof_lines=["Checks the engine ran on the files (proof, not a promise):", "- Learnings clip position: " + pos[2]])[2]
res = {"entry": entry, "detail": pos[2], "top": card.split("\n\n")[1], "receipt": sent}`).res;
    expect(r.entry.lfmd_from_note).toEqual({ full: 355, master: 348, window: [348, 500], heard: '', unconfirmed: true, end_confirmed: false });
    expect(r.detail).toContain('(5:55 of the full episode), and no sign-off was heard after it, so its end at 8:27 is not confirmed either');
    expect(r.top).toBe('CHECK BEFORE YOU APPROVE: the Learnings from my diary clip starts at 5:55, the time on your note, because the captions '
      + 'did not hear the Learnings line anywhere in this episode. No sign-off was heard after it either, so its end at 8:27 is not '
      + 'confirmed: watch its last seconds too. Watch its first seconds; if it is the wrong place, send the card back with the right time.');
    expect(r.receipt[0]).toContain('because the captions did not hear the Learnings line anywhere in this episode; no sign-off was heard '
      + 'after it, so its end is not confirmed either)');
  });
});

// M1: the rebuild never placed by his time over a hand window on the entry (6cb9cae2 replaced [420, 500] with [348, 500]).
describe('M1: a rebuild with a hand window on the entry is exactly origin/main', () => {
  it('a hand window alone, and kept: no clip, the hand window untouched, as origin/main', () => {
    const out = [];
    for (const extra of [{ lfmd_window: [420, 500], lfmd_window_by: 'operator' },
      { lfmd_window: [420, 500], lfmd_window_by: 'operator', lfmd_window_keep: [420, 500] }]) {
      out.push(py(REBUILD(2212, NOTE_2212, CAPS_2212, { duration: 525.1, intro_at: 22.09, ...extra }) + String.raw`
built = []
render.build_outputs = lambda *a, **k: built.append(k.get("lfmd")) or {"lfmd": "l", "lfmd_yt": "y", "lfmd_srt": "s"}
try: render.redo_lfmd(2212); r = "rebuilt"
except SystemExit as ex: r = str(ex)
${ENTRY_OF}
res = [r, built, entry["lfmd_window"], entry["lfmd_window_by"], entry["lfmd_from_note"], sent]`).res);
    }
    // origin/main 3701a64a, the attacker's probe (redo_probe.py hand / keep): every value below was printed by it
    for (const r of out) expect(r).toEqual(['episode 2212 has no diary section in its transcript', [], [420, 500], 'operator', null, []]);
  });

  it('a window an earlier note-time cut placed is HIS time, not a hand window: a newer time moves it', () => {
    const r = py(REBUILD(2212, NOTE_2212.replace('5 minutes and 55 seconds', '6 minutes and 10 seconds'), CAPS_2212, {
      duration: 525.1, intro_at: 22.09, lfmd_window: [348, 500], lfmd_window_by: 'operator',
      lfmd_from_note: { full: 355, master: 348, window: [348, 500], heard: '', unconfirmed: true, end_confirmed: true } }) + String.raw`
render.redo_lfmd(2212)
${ENTRY_OF}
res = entry`).res;
    expect(r.lfmd_window).toEqual([363, 500]);
    expect(r.lfmd_from_note).toMatchObject({ full: 370, master: 363, unconfirmed: true });
  });
});

// M2: a two-part episode. 6cb9cae2 cut part 2 at his time (on the joined clock, read on part 2's own), and that window
// made part_one_end cut part 1 BEFORE its own Learnings (200 s instead of 299.3 s).
describe('M2: his time is never the cut on a part that will be joined', () => {
  const TWO_PART = String.raw`
def cues(rows): return "".join("%d\n%s --> %s\n%s\n\n" % (i + 1, render.srt_ts(a), render.srt_ts(b), t) for i, (a, b, t) in enumerate(rows))
p1 = [(i * 10.0, i * 10.0 + 9.0, "some of the talk about the run goes here") for i in range(20)]
p1 += [(200.0, 209.0, "So the learnings from my diary today are that rest matters"), (210.0, 219.0, "and sleep matters more than the miles")]
p1 += [(220.0 + i * 10, 229.0 + i * 10, "more about rest and sleep") for i in range(7)] + [(290.0, 299.0, "thank you as always, see you tomorrow")]
p2 = [(0.0, 5.0, "please stitch this one together with the previous clip"), (6.0, 15.0, "so where was I, the hill was long")]
p2 += [(16.0 + i * 10, 25.0 + i * 10, "and the road went on past the farm") for i in range(9)] + [(110.0, 118.0, "stay positive, see you tomorrow")]
tmp = tempfile.mkdtemp(); keep = os.path.join(tmp, "keep"); os.makedirs(keep)
for a in render.RECIPE: open(os.path.join(keep, "master_%s.mp4" % a.replace(":", "x")), "w").write("x")
open(os.path.join(keep, "transcript.srt"), "w").write(cues(p1))
clip = os.path.join(tmp, "2300 Full Part 2.insv"); open(clip, "w").write("x")
led = {"2300 Full Part 1.insv": {"date": "2026-06-21", "day": 2300, "episode": 2300, "role": "episode", "status": "rendered", "keep_masters": keep},
       "2300 Full Part 2.insv": {"local": clip, "date": "2026-06-21", "day": 2300, "status": "pulled", "lfmd_at_keep": {"full": 47.0, "master": 40.0}}}
def transcribe(c, w):
    s = os.path.join(w, "transcript.srt"); open(s, "w").write(cues(p2)); return " ".join(t for _, _, t in p2), s
class P:
    def __init__(self, o): self.stdout, self.returncode = o, 0
real = subprocess.run
subprocess.run = lambda cmd, *a, **k: P("120") if os.path.basename(cmd[0]) == "ffprobe" else real(cmd, *a, **k)
render.transcribe = transcribe
render.clip_role = lambda d, has: "episode"
render.render_masters = lambda *a, **k: {}
joined = []
render.join_masters = lambda bdir, pdir, p1_end, p2_start, wd: joined.append([p1_end, p2_start]) or {"16:9": "j", "9:16": "j"}
render.media_seconds = lambda p: 411.3
def stop(*a, **k): raise RuntimeError("stopped at the outputs")
render.title_from_transcript = lambda t: "t"
render.thumb_lines = lambda t: ("A", "B", "rule")
render.build_outputs = stop
watch.save_ledger = lambda l: None
watch.spoken_day = lambda t: 2300
watch.resolve_episode = lambda d, s, prev_day_has_talk=False: (2300, "test")
try: render.process("2300 Full Part 2.insv", led, keep=True); r = "rendered"
except RuntimeError as ex: r = str(ex)
e = led["2300 Full Part 2.insv"]
res = {"r": r, "join": joined, "joined_window": e.get("lfmd_window"), "from_note": e.get("lfmd_from_note"), "unused": e.get("lfmd_note_unused")}`;

  it('fixture through the real night render: part 1 keeps its Learnings, the joined episode takes the finder\'s clip and the plain receipt', () => {
    const r = py(TWO_PART);
    // origin/main 3701a64a, the same fixture without the outputs stub: join at [299.3, 6.0], no note mark, note unused at 47 s
    expect(r.res.join).toEqual([[299.3, 6]]);
    expect(r.res.r).toBe('stopped at the outputs');
    expect(r.res.joined_window[0]).toBe(200);           // the finder hears part 1's line on the joined clock
    expect(r.res.from_note).toBeNull();
    expect(r.res.unused).toEqual({ full: 47 });         // the receipt says his time found no line; the clip is the finder's
    expect(r.err).toContain("the Learnings time on Kevin's note (0:47 of the full episode) found no Learnings line; the detector decides this render");
  });

  it('the decision: never on a part, a joined episode or a day waiting for its next part; yes on one recording', () => {
    const r = py(String.raw`
one = {"day": 2300, "episode": 2300, "status": "rendered", "role": "episode"}
may = lambda key, e, led, text="": render.note_time_may_cut(e, None, key, text, led)
res = [may("a.insv", one, {"a.insv": one}),
       may("2300 Full Part 2.insv", {"day": 2300}, {}),
       may("b.insv", {"day": 2300}, {}, "please stitch this together with the previous clip"),
       may("b.insv", dict(one, joined_from="a.insv"), {}),
       may("b.insv", one, {"a.insv": {"day": 2300, "episode": 2300, "role": "episode", "status": "rendered"}}),
       may("b.insv", one, {"a.insv": {"day": 2300, "episode": 2300, "role": "part", "joined_into": "c.insv"}}),
       may("b.insv", one, {"2300 Full Part 2.insv": {"day": 2300, "status": "new"}}),
       may("b.insv", one, {"a.insv": {"day": 2300, "episode": 2299, "role": "episode", "status": "rendered"}}),
       render.note_time_may_cut(one, [300.0, 400.0], "a.insv", "", {}),
       render.note_time_may_cut(dict(one, lfmd_window_doubted=[1.0, 90.0]), None, "a.insv", "", {}),
       # S1 (review of 3b3b57be): another episode's catch-up clip from the same day, not pulled yet, is not a part of
       # this one; a clip with no episode yet still waits on the day, as keep_for_next_part does
       may("b.insv", one, {"cu.insv": {"day": 2300, "episode": None, "status": "new", "size": 10**10}}),
       may("b.insv", one, {"cu.insv": {"day": 2300, "episode": 2300, "status": "pulled", "size": 10**10}}),
       may("b.insv", {"day": 2300}, {"cu.insv": {"day": 2300, "episode": None, "status": "new", "size": 10**10}})]`).res;
    // one recording; Part 2 by name; by its note to the editor; joined; another recording of its episode rendered;
    // its episode has a joined part; a long clip of its day still waits; a catch-up episode of another day (2131 on
    // 2132's recording day) is not a part; a finder window; a doubted hand window
    expect(r).toEqual([true, false, false, false, false, false, false, true, false, false, true, false, false]);
  });
});

// S4: a clip cut at his time and refused by the 40% rule on a sent-back card was re-rendered and re-uploaded every night.
describe('S4: a refused note-time clip waits for an answer, with one task, and is not rebuilt every night', () => {
  const EARLY = 'Learnings from my diary is at 2:00 of the full episode.';
  const CAPS_EARLY = '1\n00:01:45,000 --> 00:02:05,000\nand the dog was barking at the gate the whole way round\n\n'
    + '2\n00:04:40,000 --> 00:04:50,000\nthank you as always, see you tomorrow\n';
  const NIGHTS = (extra) => REBUILD(2121, EARLY, CAPS_EARLY, { duration: 600.0, intro_at: 25.65 }) + String.raw`
renders, tasks = [], []
real_transcribe = render.transcribe
render.transcribe = lambda c, w: renders.append(1) or real_transcribe(c, w)
def refresh(day, receipt=None):
    if not qa.lfmd_position(led["c.insv"], 0, day)[0]: raise SystemExit("episode %d: the output gate blocked the refresh; fix the files first" % day)
    sent.append(open(receipt).read())
approval.refresh_card = refresh
render.raise_note_refused_task = lambda day, key, detail, e, card, earlier=None: tasks.append([day, key]) or "recFAKEREFUSED"
approval.open_task_named = lambda name, what="task": "recFAKEREFUSED" if tasks else None
lst = os.path.join(tmp, "redo"); open(lst, "w").write("2121 Kevin's note\n")
def night():
    o = io.StringIO()
    with contextlib.redirect_stdout(o): render.redo_requested(lst)
    return o.getvalue()
${extra}`;

  it('night 1 renders once and raises one task; night 2 renders nothing; accepted, night 3 resends with no render', () => {
    const r = py(NIGHTS(String.raw`
n1 = night(); r1 = [len(renders), len(tasks), led["c.insv"].get("lfmd_note_refused", {}).get("task")]
n2 = night(); r2 = [len(renders), len(tasks)]
qa.accept_early(2121, ledger=led, save=lambda l: None)
n3 = night(); r3 = [len(renders), len(tasks), len(sent), "lfmd_note_refused" in led["c.insv"]]
res = {"n1": n1, "r1": r1, "n2": n2, "r2": r2, "r3": r3, "receipt": sent, "n3": n3}`)).res;
    expect(r.r1).toEqual([1, 1, 'recFAKEREFUSED']);
    expect(r.n1).toContain('redo: episode 2121 not rebuilt: episode 2121 waits for an answer');
    expect(r.n1).not.toContain('FAILED');
    expect(r.r2).toEqual([1, 1]);                      // no transcription, no render, no upload, no second task
    expect(r.n2).toContain('not rebuilt again until it is accepted (qa.py accept-early --day 2121) or the note changes');
    expect(r.r3).toEqual([1, 1, 1, false]);            // sent back to Kevin with its receipt, still one render
    expect(r.receipt[0]).toContain('placed at the time on your note (2:00)');
    expect(r.n3).toContain('the accepted Learnings clip went back to Kevin with its receipt, with no new render');
  });

  it('a new note is a new answer: the next night cuts again; a task the gate refused is tried again, never another render', () => {
    const r = py(NIGHTS(String.raw`
calls = []
def flaky(day, key, detail, e, card, earlier=None):
    calls.append(key)
    if len(calls) == 1: raise SystemExit("task gate failed: down")
    return "recFAKEREFUSED"
render.raise_note_refused_task = flaky
night(); a = [len(renders), led["c.insv"]["lfmd_note_refused"]["task"]]
night(); b = [len(renders), led["c.insv"]["lfmd_note_refused"]["task"], len(calls)]
st = approval.load_state(); st["2121"]["feedback"] = "Learnings from my diary is at 3:00 of the full episode."
approval.load_state = lambda: st
night(); c = [len(renders), led["c.insv"]["lfmd_window"]]
res = {"a": a, "b": b, "c": c}`)).res;
    expect(r.a).toEqual([1, null]);                    // recorded first, so a gate that is down costs no render
    expect(r.b).toEqual([1, 'recFAKEREFUSED', 2]);     // the task is raised on the skipped night
    expect(r.c[0]).toBe(2);                            // the new note is cut
    expect(r.c[1][0]).toBe(173);                       // 3:00 on the full episode is 173 s recorded
  });

  it('the task: once per day and note, through the gate, owned by the Operations Manager, with the two ways out', () => {
    const r = py(String.raw`
calls = []
class R:
    def __init__(self, rc, out): self.returncode, self.stdout, self.stderr = rc, out, ""
render.subprocess = types.SimpleNamespace(run=lambda cmd, *a, **k: calls.append(cmd) or R(0, '{"taskId": "recNEWREFUSED"}'))
board = {}
approval.open_task_named = lambda name, what="task": board.get(name)
e = {"lfmd_window": [113.0, 290.0], "intro_at": 25.65, "duration": 600.0}
card = {"task": "recCARD00000002121", "feedback": "Learnings from my diary is at 2:00 of the full episode."}
first = render.raise_note_refused_task(2121, "abc123", "the gate's words", e, card)
fields = json.loads(calls[0][calls[0].index("--fields-json") + 1])
board[render.NOTE_REFUSED_TASK % (2121, "abc123")] = "recOLD"
again = render.raise_note_refused_task(2121, "abc123", "the gate's words", e, card)
res = {"first": first, "again": again, "calls": len(calls), "owner": calls[0][calls[0].index("--owner") + 1], "force": "--force" in calls[0],
       "name": fields[approval.TF["name"]], "status": fields[approval.TF["status"]], "team": fields.get(approval.TF["team"]),
       "desc": fields[approval.TF["desc"]], "k1": render.note_key(card["feedback"]), "k2": render.note_key("  " + card["feedback"] + "\n"),
       "k3": render.note_key("Learnings from my diary is at 6:30 of the full episode.")}`).res;
    expect([r.first, r.again, r.calls]).toEqual(['recNEWREFUSED', 'recOLD', 1]);
    expect([r.owner, r.force, r.status, r.team]).toEqual(['task-manager', true, 'Today', null]);
    expect(r.name).toBe('CONTENT: Runpreneur Episode 2121 Learnings clip at the note time starts too early (note abc123)');
    expect(r.desc).toContain('first 40% of the episode');
    expect(r.desc).toContain('usually belongs to another part or another episode');
    expect(r.desc).toContain('1. The clip is right');
    expect(r.desc).toContain('qa.py accept-early --day 2121');
    expect(r.desc).toContain('2. The time is wrong');
    expect(r.desc).toContain('recCARD00000002121');
    expect(r.desc).toContain('not an approval');
    expect(r.k1).toBe(r.k2);                           // the same note, spaced differently, is the same note
    expect(r.k1).not.toBe(r.k3);
  });
});

// S2 (review of 3b3b57be): a refusal task closed with no answer left the episode waiting for ever, because the old
// check matched a task of ANY status. The wait holds only while its task is OPEN.
describe('S2: a note refusal waits only while its task is open', () => {
  const EARLY = 'Learnings from my diary is at 2:00 of the full episode.';
  const CAPS_EARLY = '1\n00:01:45,000 --> 00:02:05,000\nand the dog was barking at the gate the whole way round\n\n'
    + '2\n00:04:40,000 --> 00:04:50,000\nthank you as always, see you tomorrow\n';
  const RUN = (closeIt) => REBUILD(2121, EARLY, CAPS_EARLY, { duration: 600.0, intro_at: 25.65 }) + String.raw`
renders, raised, board = [], [], {"open": None}
real_transcribe = render.transcribe
render.transcribe = lambda c, w: renders.append(1) or real_transcribe(c, w)
def refresh(day, receipt=None):
    if not qa.lfmd_position(led["c.insv"], 0, day)[0]: raise SystemExit("episode %d: the output gate blocked the refresh" % day)
    sent.append(1)
approval.refresh_card = refresh
def raise_task(day, key, detail, e, card, earlier=None):
    raised.append(earlier); board["open"] = "recREF%d" % len(raised); return board["open"]
render.raise_note_refused_task = raise_task
approval.open_task_named = lambda name, what="task": board["open"]
lst = os.path.join(tmp, "redo"); open(lst, "w").write("2121 Kevin's note\n")
def night():
    o = io.StringIO()
    with contextlib.redirect_stdout(o): render.redo_requested(lst)
    return o.getvalue()
night()
${closeIt ? 'board["open"] = None' : ''}
n2 = night(); n3 = night()
res = {"renders": len(renders), "raised": raised, "task": led["c.insv"]["lfmd_note_refused"]["task"], "n2": n2, "n3": n3, "sent": len(sent)}`;

  it('closed with no answer: ONE new task naming the closed one, still no nightly render', () => {
    const r = py(RUN(true)).res;
    expect(r.raised).toEqual([null, 'recREF1']);       // the second task names the first, closed one
    expect(r.task).toBe('recREF2');
    expect(r.renders).toBe(1);
    expect(r.sent).toBe(0);
    expect(r.n2).toContain('note refusal task was closed without an answer; task recREF2 raised');
    expect(r.n3).not.toContain('raised');              // the new one is open: no third
  });

  it('control: still open, nothing new is raised', () => {
    const r = py(RUN(false)).res;
    expect(r.raised).toEqual([null]);
    expect(r.task).toBe('recREF1');
    expect(r.renders).toBe(1);
  });

  it('the new task says the earlier one was closed without an answer, and the open-only read is the duplicate guard', () => {
    const r = py(String.raw`
calls = []
class R:
    def __init__(self, rc, out): self.returncode, self.stdout, self.stderr = rc, out, ""
render.subprocess = types.SimpleNamespace(run=lambda cmd, *a, **k: calls.append(cmd) or R(0, '{"taskId": "recNEW"}'))
names = []
approval.open_task_named = lambda name, what="task": names.append(name) or None
e = {"lfmd_window": [113.0, 290.0], "intro_at": 25.65, "duration": 600.0}
tid = render.raise_note_refused_task(2121, "abc123", "words", e, {"task": "recCARD"}, earlier="recOLDCLOSED")
desc = json.loads(calls[0][calls[0].index("--fields-json") + 1])[approval.TF["desc"]]
res = {"tid": tid, "names": names, "desc": desc}`).res;
    expect(r.tid).toBe('recNEW');
    expect(r.names).toEqual(['CONTENT: Runpreneur Episode 2121 Learnings clip at the note time starts too early (note abc123)']);
    expect(r.desc).toContain('An earlier task for this, recOLDCLOSED, was closed without either answer, so the card is still held.');
  });
});
