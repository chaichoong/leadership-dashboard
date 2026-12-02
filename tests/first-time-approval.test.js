import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// "Approved first time" (2 Dec 2026). The AI team panel's "Drafts are right first time" line read
// about 93% "approved without changes" because it counted each card's ONE stored verdict, which
// every press overwrites: a card sent back twice and then approved counted as approved. The rule
// now lives in scripts/first_time_approval.py and reads the card's whole history. Every test drives
// the real functions. Data is invented: this repo is public.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = resolve(ROOT, 'scripts');

function py(code) {
  const script = `
import importlib.util, json, sys, os
from datetime import datetime, timedelta, timezone
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
def load(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(${JSON.stringify(SCRIPTS)}, file))
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m
F = load("fta", "first_time_approval.py")
START = datetime(2026, 11, 18, tzinfo=timezone.utc)
END = datetime(2026, 12, 3, tzinfo=timezone.utc)
def c(day, hm, text): return {"createdTime": "2026-%sT%s:00.000Z" % (day, hm), "text": text}
def judge(comments): return F.first_time(F.events_from_comments(comments), START, END)
${code}
`;
  return JSON.parse(execFileSync('/usr/bin/python3', ['-c', script], { encoding: 'utf8' }));
}

const APPROVE = 'Approved as-is. Back to AI Test Agent to carry out.';

describe('first verdict, from the page\'s own comment lines (one per press)', () => {
  it('approved first time', () => {
    const out = py(`print(json.dumps(judge([c("11-20", "09:00", "${APPROVE}")])))`);
    expect(out).toMatchObject({ first: 'approved', firstTime: true, sentBackLater: false });
  });

  it('changes requested then approved is not first time, though the stored verdict says approved', () => {
    const out = py(`print(json.dumps(judge([c("11-20", "09:00", "Changes requested. Use the right address."),
                                            c("11-21", "10:00", "${APPROVE}")])))`);
    expect(out).toMatchObject({ first: 'corrected', firstTime: false });
  });

  it('two rounds on one task: sent back twice, then approved, counts once and not first time', () => {
    const out = py(`
r = judge([c("11-19", "09:00", "Changes requested. Wrong date."), c("11-20", "09:00", "Changes requested. Still wrong."),
           c("11-22", "09:00", "${APPROVE}")])
t = F.tally([r])
print(json.dumps({"r": r, "t": t}))`);
    expect(out.r.firstTime).toBe(false);
    expect(out.t).toMatchObject({ cards: 1, firstTime: 0, corrected: 1, pct: 0 });
  });

  it('an approval whose note asks for a change is a correction; a note that asks nothing is not', () => {
    const out = py(`print(json.dumps([
      judge([c("11-20", "09:00", "${APPROVE} Note: Send it from the shared mailbox instead.")]),
      judge([c("11-20", "09:00", "${APPROVE} Note: Thanks, go ahead.")]),
      judge([c("11-20", "09:00", "Approved with minor edits. Back to AI Test Agent to carry out. Note: fix the date")]),
      judge([c("11-20", "09:00", "Approved with minor edits. Back to AI Test Agent to carry out.")]),   # edited: a change, words or not
    ]))`);
    expect(out.map(r => r.first)).toEqual(['corrected', 'approved', 'corrected', 'corrected']);
    expect(out.map(r => r.firstTime)).toEqual([false, true, false, false]);
  });

  it('approved first and sent back later in the same job is not first time', () => {
    const out = py(`print(json.dumps(judge([c("11-20", "09:00", "${APPROVE}"),
                                            c("11-24", "09:00", "Changes requested. The work card is wrong.")])))`);
    expect(out).toMatchObject({ first: 'approved', firstTime: false, sentBackLater: true });
  });

  it('a snooze, a done-your-step and an I-cannot-do-this are not verdicts: a card with only those is not counted', () => {
    const out = py(`print(json.dumps({
      "only": judge([c("11-20", "09:00", "Knocked back by Kevin until 2026-11-25."),
                     c("11-21", "09:00", "Kevin did his step. Proof: done"),
                     c("11-22", "09:00", "Kevin can't do his step. Why: no access")]),
      "then": judge([c("11-20", "09:00", "Knocked back by Kevin until 2026-11-25."), c("11-25", "09:00", "${APPROVE}")])}))`);
    expect(out.only).toBeNull();
    expect(out.then).toMatchObject({ first: 'approved', firstTime: true });
  });

  it('an Undo takes back the verdict before it', () => {
    const out = py(`print(json.dumps(judge([c("11-20", "09:00", "Changes requested. oops"),
      c("11-20", "09:01", "Kevin took back his answer with Undo. The card is back in his queue."),
      c("11-20", "09:05", "${APPROVE}")])))`);
    expect(out.firstTime).toBe(true);
  });

  it('a rejection first is counted, and is not approved first time', () => {
    const out = py(`print(json.dumps(F.tally([judge([c("11-20", "09:00", "Rejected. Reason: Duplicate")])])))`);
    expect(out).toMatchObject({ cards: 1, firstTime: 0, rejected: 1 });
  });

  it('window edges: the FIRST verdict decides, start is in, end is out, and a job first judged earlier is never counted', () => {
    const out = py(`print(json.dumps([
      judge([c("11-18", "00:00", "${APPROVE}")]),                                        # on the start: in
      judge([c("11-17", "23:59", "${APPROVE}")]),                                        # a minute before: out
      judge([c("11-17", "23:59", "Changes requested. x"), c("11-20", "09:00", "${APPROVE}")]),  # first verdict before: out
      F.first_time(F.events_from_comments([c("12-03", "00:00", "${APPROVE}")]), START, END),   # on the end: out
    ]))`);
    expect(out[0]).toMatchObject({ firstTime: true });
    expect(out.slice(1)).toEqual([null, null, null]);
  });
});

describe('first verdict, rebuilt from the fields when there are no comments', () => {
  const FH = (s) => JSON.stringify(s);

  it('a blank history with a stored verdict counts that verdict as the first: it is the only evidence there is', () => {
    const out = py(`print(json.dumps([
      F.first_time(F.events_from_fields({"Approval Outcome": "Approved as-is", "Approved At": "2026-11-20T09:00:00.000Z"}), START, END),
      F.first_time(F.events_from_fields({"Approval Outcome": "Changes requested", "Approved At": "2026-11-20T09:00:00.000Z",
                                         "Approval Feedback": "redo it"}), START, END)]))`);
    expect(out.map(r => r.first)).toEqual(['approved', 'corrected']);
  });

  it('a FEEDBACK ANSWERED receipt proves the words before it were a send-back, though the stored verdict is approved', () => {
    const out = py(`
f = {"Approval Outcome": "Approved as-is", "Approved At": "2026-11-22T09:00:00.000Z",
     "Feedback History": ${FH('[2026-11-20 09:00] Please use the other supplier.')},
     "Notes": "[21 Nov 2026 08:00 \\u2014 agent-dispatch] FEEDBACK ANSWERED (round 1):\\n- point -> done"}
print(json.dumps(F.first_time(F.events_from_fields(f), START, END)))`);
    expect(out).toMatchObject({ first: 'corrected', firstTime: false });
  });

  it('a receipt after "I can\'t do this step" answers his step, not a verdict on the work', () => {
    const out = py(`
f = {"Approval Outcome": "Approved as-is", "Approved At": "2026-11-20T09:00:00.000Z",
     "Feedback History": ${FH("[2026-11-20 10:00] I can't do this step: no access")},
     "Notes": "[20 Nov 2026 11:00 \\u2014 agent-dispatch] FEEDBACK ANSWERED (round 1):\\n- x -> y"}
print(json.dumps(F.first_time(F.events_from_fields(f), START, END)))`);
    expect(out).toMatchObject({ first: 'approved', firstTime: true });
  });

  it('a knock-back stamp in Feedback History is not a verdict', () => {
    const out = py(`
f = {"Feedback History": ${FH('[2026-11-20 09:00] Knocked back to 2026-11-25')}}
print(json.dumps(F.first_time(F.events_from_fields(f), START, END)))`);
    expect(out).toBeNull();
  });
});

describe('the panel line shows the first-time figure and keeps the final verdict beside it', () => {
  it('answer, number and colour: colour still on the final verdict until Kevin decides', () => {
    const out = py(`
A = load("ath", "ai_team_health.py")
l = A.judge_firsttime({"asIs": 93, "minor": 2, "changes": 3, "rejected": 2, "total": 100,
                       "first": {"cards": 80, "firstTime": 58, "corrected": 18, "rejected": 4, "sentBackLater": 2}})
print(json.dumps(l))`);
    expect(out.answer).toBe('72% approved first time (final verdict approved 93%)');
    expect(out.number).toBe(72);
    expect(out.colour).toBe('green');                     // judged on 93%, the figure the light reads today
    expect(out.historyKey).toBe('firsttimeFirst');        // never trended against the old figure's days
    expect(out.extra).toContainEqual(['Final verdict approved as-is (the old figure, not the score above)', '93% (93 of 100)']);
  });

  it('the new figure is never trended against a week of the old one', () => {
    const out = py(`
A = load("ath", "ai_team_health.py")
NOW = datetime(2026, 12, 9, 12, 0, tzinfo=timezone.utc)
l = A.judge_firsttime({"asIs": 9, "total": 10, "first": {"cards": 10, "firstTime": 7}})
hist = {"2026-12-02": {"firsttime": 93}}
h = A.apply_history([l], hist, NOW)
print(json.dumps({"trend": l["trend"], "today": h["2026-12-09"]}))`);
    expect(out.trend.before).toBeNull();
    expect(out.trend.since).toBe('2026-12-09');          // "trend from" today, not the old figure's first day
    expect(out.today.firsttimeFirst).toBe(70);
    expect(out.today.firsttime).toBeUndefined();
  });

  it('facts_firsttime counts a card sent back and waiting again (no stored verdict) by its first verdict', () => {
    const out = py(`
A = load("ath", "ai_team_health.py")
aar = load("aar", "agent-accuracy-report.py")
NOW = datetime(2026, 11, 25, 12, 0, tzinfo=timezone.utc)
ag = ["recAGENTxxxxxxx01"]
decided = [
  {"id": "r1", "fields": {"Task Name": "a", "Approval Outcome": "Approved as-is", "Approved At": "2026-11-24T09:00:00.000Z", "Sent For Approval By": ag}},
  {"id": "r2", "fields": {"Task Name": "b", "Sent For Approval By": ag, "Feedback History": "[2026-11-23 09:00] Wrong figure, redo it",
                          "Notes": "[23 Nov 2026 10:00 \\u2014 agent-dispatch] FEEDBACK ANSWERED (round 1):\\n- x -> y"}},
]
f = A.facts_firsttime(decided, decided[:1], aar, NOW)
print(json.dumps(f))`);
    expect(out).toMatchObject({ asIs: 1, total: 1 });
    expect(out.first).toMatchObject({ cards: 2, firstTime: 1, corrected: 1, pct: 50 });
  });
});
