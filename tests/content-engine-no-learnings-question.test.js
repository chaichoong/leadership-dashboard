// AN EPISODE WITH NO LEARNINGS SECTION IS A QUESTION FOR KEVIN, NOT A WALL FOR THE FIXER
//
// Findings 20261011-agent-dispatch-826 (8 sightings since 11 Oct 2026) and 20261201-phase-3-1509.
// When Kevin sends an episode back for its Learnings from my diary section and the rebuild finds no diary
// line, render.redo_requested blocked the day with a TOOL wall on the clip finder — every time, whatever the
// recording held. Episode 2212 sat on that wall for 118 hours: its own captions (340 segments, 532 s) hold
// nothing that could be the spoken line anywhere, so no change to the finder could ever clear it, and each
// fixer run that claimed it failed to reproduce it while the card kept waiting.
//
// Driven against the real render.lfmd_candidate_anywhere and render.ask_kevin_no_learnings. Captions are
// invented, in 2212's shape: the show's own name in the intro (which the finder sets aside by design) and no
// Learnings line in the body. Nothing is published, no card is written and no network door is opened.

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CE = resolve(__dirname, '../scripts/content-engine');

// The LAST line only: these functions print what they did for the night's log, above their JSON.
function py(code) {
  const out = execFileSync('python3', ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(CE)})\n${code}`],
    { encoding: 'utf8', timeout: 60000 }).trim();
  return out.split('\n').pop();
}

function cue(n, from, to, text) {
  return `${n}\n00:0${Math.floor(from / 60)}:${String(from % 60).padStart(2, '0')},000 --> 00:0${Math.floor(to / 60)}:${String(to % 60).padStart(2, '0')},000\n${text}\n`;
}

// 2212's shape: the show's name in the intro, then an episode about a training plan. No Learnings line.
const NO_SECTION = [
  cue(1, 30, 35, 'Welcome back to the diary of a Runpreneur, day two two one two.'),
  cue(2, 40, 45, 'I am out on the lanes this morning and it is cold.'),
  cue(3, 350, 356, 'A training plan that cannot bend is a training plan that breaks you.'),
  cue(4, 520, 528, 'Right, that is me. Thanks for running with me. See you tomorrow.'),
].join('\n');

// The same episode where he DOES say it, mis-heard by whisper as "dive" — the near-miss guard's case.
const NEAR_MISS = [
  cue(1, 30, 35, 'Welcome back to the diary of a Runpreneur, day two two one two.'),
  cue(2, 300, 306, 'So the learnings from my dive today, and there are three of them.'),
  cue(3, 520, 528, 'Right, that is me. See you tomorrow.'),
].join('\n');

function srtFile(body, day = 2212) {
  const root = mkdtempSync(join(tmpdir(), 'ce-no-lfmd-'));
  mkdirSync(join(root, String(day)));
  writeFileSync(join(root, String(day), `Episode_${day}_Full_Episode_YT.srt`), body);
  return root;
}

function candidate(root, day = 2212) {
  return JSON.parse(py(`import json, render
print(json.dumps(render.lfmd_candidate_anywhere(${day}, root=${JSON.stringify(root)})))`));
}

describe('an episode with no Learnings section', () => {
  it('reads 2212\'s shape as no candidate anywhere, with what it read', () => {
    const [found, where] = candidate(srtFile(NO_SECTION));
    expect(found).toBe(false);
    expect(where).toMatch(/read all 4 caption lines/);
    expect(where).toMatch(/Episode_2212_Full_Episode_YT\.srt/);
  });

  it('reads a mis-heard line as a candidate, so the finder keeps the fixer\'s wall', () => {
    const [found, where] = candidate(srtFile(NEAR_MISS));
    expect(found).toBe(true);
    expect(where).toMatch(/its captions say/);
  });

  it('says NOT CHECKED, never "nothing is there", when the captions cannot be read', () => {
    const [found, where] = candidate(mkdtempSync(join(tmpdir(), 'ce-empty-')));
    expect(found).toBeNull();
    expect(where).toMatch(/could not be read/);
    const [emptyFound, emptyWhere] = candidate(srtFile(''));
    expect(emptyFound).toBeNull();
    expect(emptyWhere).toMatch(/no caption lines/);
  });

  it('asks Kevin: the day comes off the rebuild list, with his two answers and no fixer wall', () => {
    const box = mkdtempSync(join(tmpdir(), 'ce-ask-'));
    const list = join(box, 'redo.txt');
    writeFileSync(list, '2212 Kevin asked for the Learnings section\n2213 another day\n');
    const out = JSON.parse(py(`import json, render
marked = {}
def mark(day, **kw): marked[str(day)] = kw
why = render.ask_kevin_no_learnings(2212, {"synced": "2026-11-26T09:30:00", "task": "recFixture0000001"},
                                    "its captions hold no Learnings line", path=${JSON.stringify(list)}, mark=mark)
print(json.dumps({"why": why, "marked": marked, "list": open(${JSON.stringify(list)}).read()}))`));
    expect(out.list).toBe('2213 another day\n');                       // off the list: every night would fail the same way
    expect(out.marked['2212'].redo_not_queued.why).toMatch(/question for you, not a fix/);
    expect(out.marked['2212'].redo_not_queued.why).toMatch(/2212@start-end/);
    expect(out.marked['2212'].redo_not_queued.why).toMatch(/publish with no Learnings clip/);
    expect(out.marked['2212'].redo_blocked).toBeNull();                // never the fixer's wall
    expect(out.why).toMatch(/Nothing is published while it waits/);
  });
  it('parks the receipt, so the resubmit door does not promise the clip or ask again', () => {
    const box = mkdtempSync(join(tmpdir(), 'ce-receipt-'));
    const receipt = join(box, '2212.md');
    writeFileSync(receipt, 'the Learnings clip is back');
    const out = JSON.parse(py(`import json, os, render
marked = {}
def mark(day, **kw): marked[str(day)] = kw
render.ask_kevin_no_learnings(2212, {"synced": "x", "task": "recFixture0000001"}, "no Learnings line",
                              path=${JSON.stringify(join(box, 'no-such-list.txt'))},
                              receipt=${JSON.stringify(receipt)}, mark=mark)
print(json.dumps({"left": sorted(os.listdir(${JSON.stringify(box)})), "marked": sorted(marked)}))`));
    expect(out.left).toHaveLength(1);
    expect(out.left[0]).toMatch(/^2212\.md\.asked-\d{8}-\d{6}$/);   // parked, as block_sent_back parks it
    expect(out.marked).toEqual(['2212']);
  });
});

// A QUESTION ASKED IS NOT WORK OWED (round 2 of PR #1056, found by the second reviewer).
//
// The first version of this fix took the day off the fixer lane and asked Kevin, and stopped there. The day
// is still sent back with verdict "changes", and queue_sent_back reads exactly that: within the hour it would
// re-queue the day through redo_day, whose `mark(... redo_not_queued=None)` cleared the question, the night
// re-rendered the episode, the rebuild failed in the same way and it asked again. The stuck wall became a
// nightly loop, which is worse, and the cases above could not see it because they inject `mark` and never go
// through queue_sent_back. These drive the real queue_sent_back with every door injected: no clips are
// rendered, no card is read over the network and nothing is published.
describe('the day waits on Kevin rather than being re-queued every hour', () => {
  const CARD = { verdict: 'changes', synced: '2026-11-26T09:30:00', task: 'recFixture0000001',
                 feedback: 'Please put the Learnings from my diary section back in.' };

  function sweep(extra) {
    const box = mkdtempSync(join(tmpdir(), 'ce-queue-'));
    return JSON.parse(py(`import json, render
state = {"2212": json.loads(${JSON.stringify(JSON.stringify({ ...CARD, ...extra }))})}
marked = {}
def mark(day, **kw): marked.setdefault(str(day), {}).update(kw)
def live(task): return "Changes requested", ${JSON.stringify(CARD.feedback)}
ran = []
def noop(day, *a, **k): ran.append(day)          # redo_day never really renders in a test
render.redo_day = noop
out = render.queue_sent_back(state=state, ledger={}, root=${JSON.stringify(box)},
                             redo_file=${JSON.stringify(join(box, 'none.txt'))}, episodes={}, live=live,
                             run=lambda *a, **k: None, mark=mark, running=False, last_night=None,
                             code="fixturecode", reach=lambda led: set())
print(json.dumps({"out": {k: {str(d): v for d, v in out[k].items()} if isinstance(out[k], dict) else out[k]
                          for k in out}, "marked": marked, "ran": ran}))`));
  }

  it('an asked question holds the day: not queued, not re-rendered, not asked twice', () => {
    const r = sweep({ redo_not_queued: { for: CARD.synced, askedKevin: true,
                                         why: 'episode 2212 has no Learnings from my diary section to cut' } });
    expect(r.out.queued).toEqual([]);
    expect(r.out.waiting['2212']).toMatch(/^asked Kevin: episode 2212 has no Learnings/);
    expect(r.marked).toEqual({});            // the question is left exactly as it was written
  });

  // The two controls: the wait must be keyed on the CARD, and on the question, not on the field. Each is
  // asserted by the absence of the "asked Kevin" wait, because what happens after that check is the ordinary
  // sent-back path and is covered by the content-engine's own tests, not by this one.
  it('Kevin\'s answer ends the wait: a question stamped against an older card does not hold the day', () => {
    // His answer moves `synced`, so the key stops matching, exactly as redo_blocked's does.
    const r = sweep({ redo_not_queued: { for: '2026-11-20T08:00:00', askedKevin: true, why: 'older card' } });
    expect(String(r.out.waiting['2212'] || '')).not.toMatch(/asked Kevin/);
  });

  it('an ordinary redo_not_queued note, with no question in it, still does not hold the day', () => {
    // Every other writer of redo_not_queued records something it COULD not do, which must be retried. Only
    // `askedKevin` means "waiting on him", so the flag is read and not the field's presence.
    const r = sweep({ redo_not_queued: { for: CARD.synced, why: 'the card could not be read' } });
    expect(String(r.out.waiting['2212'] || '')).not.toMatch(/asked Kevin/);
  });
});
