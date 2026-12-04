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

  it('a verdict Undo takes back the verdict before it', () => {
    const out = py(`print(json.dumps([
      judge([c("11-20", "09:00", "Changes requested. oops"),
             c("11-20", "09:01", "Undone by Kevin within five seconds. Back in the approval queue, not decided."),
             c("11-20", "09:05", "${APPROVE}")]),
      judge([c("11-20", "09:00", "${APPROVE}"),
             c("11-20", "09:01", "Undone by Kevin within five seconds. Back in the approval queue, not decided."),
             c("11-20", "09:05", "Changes requested. Do it again.")])]))`);
    expect(out[0]).toMatchObject({ first: 'approved', firstTime: true });
    expect(out[1]).toMatchObject({ first: 'corrected', firstTime: false });
  });

  it('a step Undo takes back a done-your-step or can\'t-do answer, never a verdict', () => {
    const out = py(`
ev = F.events_from_comments([c("11-20", "09:00", "Changes requested. Fix it."), c("11-21", "09:00", "${APPROVE}"),
     c("11-21", "10:00", "Kevin can't do his step. Why: no access"),
     c("11-21", "10:01", "Kevin took back his answer with Undo. The card is back in his queue.")])
print(json.dumps({"kinds": [v["kind"] for v in F.verdicts_of(ev)], "r": F.first_time(ev, START, END)}))`);
    expect(out.kinds).toEqual(['changes', 'approved']);   // both verdicts stand
    expect(out.r).toMatchObject({ first: 'corrected', firstTime: false });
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

  it('words in Feedback History with no stored verdict beside them are a correction, whatever they say', () => {
    const out = py(`
noted = {"Feedback History": ${FH('[2026-11-20 09:00] Make it shorter please')}}
later = {"Approval Outcome": "Approved as-is", "Approved At": "2026-11-22T09:00:00.000Z",
         "Feedback History": ${FH('[2026-11-20 09:00] Looks fine to me')}}
matched = {"Approval Outcome": "Approved as-is", "Approved At": "2026-11-20T09:00:30.000Z",
           "Feedback History": ${FH('[2026-11-20 09:00] Thanks, go ahead')}}
print(json.dumps([F.first_time(F.events_from_fields(x), START, END) for x in (noted, later, matched)]))`);
    expect(out[0]).toMatchObject({ first: 'corrected', firstTime: false });   // no receipt, no change word: still a correction
    expect(out[1]).toMatchObject({ first: 'corrected', firstTime: false });   // an unmatched note before the stored approval
    expect(out[2]).toMatchObject({ first: 'approved', firstTime: true });     // the same-minute note is the stored approval's own
  });

  it('the same-minute note takes the stored verdict, and asks_for_change reads only a matched approval note', () => {
    const out = py(`
f = {"Approval Outcome": "Approved as-is", "Approved At": "2026-11-20T09:00:40.000Z",
     "Feedback History": ${FH('[2026-11-20 09:00] Send it from the shared mailbox instead')}}
ev = F.events_from_fields(f)
print(json.dumps({"kinds": [e["kind"] for e in ev], "r": F.first_time(ev, START, END)}))`);
    expect(out.kinds).toEqual(['approved']);              // the block became the verdict, not a second event
    expect(out.r).toMatchObject({ first: 'corrected' });  // an approval whose words ask for a change
  });

  it('receipts are London time: a summer receipt is not read an hour late', () => {
    const out = py(`
S, E = datetime(2026, 7, 1, tzinfo=timezone.utc), datetime(2026, 8, 1, tzinfo=timezone.utc)
f = {"Approval Outcome": "Approved as-is", "Approved At": "2026-07-15T10:20:00.000Z", "Approval Feedback": "ok",
     "Feedback History": ${FH('[2026-07-15 09:45] Please use the other supplier.\n\n[2026-07-15 10:20] ok')},
     "Notes": "[15 Jul 2026 10:50 \u2014 agent-dispatch] FEEDBACK ANSWERED (round 1):\\n- x -> y"}
bare = {"Approval Outcome": "Approved as-is", "Approved At": "2026-07-15T10:20:00.000Z", "Approval Feedback": "ok",
        "Notes": "[15 Jul 2026 11:10 \\u2014 agent-dispatch] FEEDBACK ANSWERED (round 1):\\n- x -> y"}
print(json.dumps([F.first_time(F.events_from_fields(x), S, E) for x in (f, bare)]))`);
    expect(out[0]).toMatchObject({ first: 'corrected', firstTime: false });   // 10:50 London is 09:50Z, after the 09:45 note
    // 11:10 London is 10:10Z: the send-back came BEFORE the 10:20Z approval. Read as UTC it would
    // fall after it, and the card would wrongly count as approved first time.
    expect(out[1]).toMatchObject({ first: 'corrected', firstTime: false });
  });

  it('a done-your-step line and a stored rejection, on the fields', () => {
    const out = py(`
proof = {"Approval Outcome": "Approved as-is", "Approved At": "2026-11-20T09:00:00.000Z",
         "Feedback History": ${FH('[2026-11-21 09:00] Done, here is the proof: paid')}}
rej = {"Approval Outcome": "Rejected", "Approved At": "2026-11-20T09:00:00.000Z",
       "Feedback History": ${FH('[2026-11-20 09:00] Duplicate of another task')}}
print(json.dumps([F.first_time(F.events_from_fields(x), START, END) for x in (proof, rej)]))`);
    expect(out[0]).toMatchObject({ first: 'approved', firstTime: true });
    expect(out[1]).toMatchObject({ first: 'rejected', firstTime: false });
  });

  it('the page\'s standing-rule and attachment tails are not Kevin\'s words', () => {
    const out = py(`print(json.dumps([
      F.comment_note("approved", "${APPROVE} Note: Go ahead. Attached: quote.pdf. Kept as a standing rule for AI Test Agent."),
      F.comment_note("changes", "Changes requested. Shorter. Kept as a standing rule for AI Test Agent."),
      judge([c("11-20", "09:00", "${APPROVE} Note: Go ahead. Kept as a standing rule for AI Test Agent.")])]))`);
    expect(out[0]).toBe('Go ahead.');
    expect(out[1]).toBe('Shorter.');
    expect(out[2]).toMatchObject({ firstTime: true });    // "remember" in a tail would otherwise read as a change ask
  });

  it('a knock-back stamp in Feedback History is not a verdict', () => {
    const out = py(`
f = {"Feedback History": ${FH('[2026-11-20 09:00] Knocked back to 2026-11-25')}}
print(json.dumps(F.first_time(F.events_from_fields(f), START, END)))`);
    expect(out).toBeNull();
  });
});

describe('the panel line shows the first-time figure and keeps the final verdict beside it', () => {
  it('answer, number and colour: the colour is judged on the first-time figure (Kevin, 2 Dec 2026)', () => {
    const out = py(`
A = load("ath", "ai_team_health.py")
l = A.judge_firsttime({"asIs": 93, "minor": 2, "changes": 3, "rejected": 2, "total": 100,
                       "first": {"cards": 80, "firstTime": 58, "corrected": 18, "rejected": 4, "sentBackLater": 2}})
print(json.dumps(l))`);
    expect(out.answer).toBe('72% approved first time (final verdict approved 93%)');
    expect(out.number).toBe(72);
    expect(out.colour).toBe('amber');                     // judged on 72%, not on the 93% beside it
    expect(out.short).toBe('72% approved first time');
    expect(out.historyKey).toBe('firsttimeFirst');        // never trended against the old figure's days
    expect(out.extra).toContainEqual(['Final verdict approved as-is (the old figure, not the score above)', '93% (93 of 100)']);
    expect(out.extra).toContainEqual(['The colour is judged on', 'your first verdict (Kevin, 2 Dec 2026)']);
    expect(out.extra.map(e => e[0])).not.toContain('Approved first, then sent back later');   // the fields cannot see it
    expect(out.extra.map(e => e[0])).toContain('What the fields cannot see');
  });

  it('the colour bands sit on the first-time figure: 85 green, 70 amber, under 70 red, whatever the final verdict says', () => {
    const out = py(`
A = load("ath", "ai_team_health.py")
def j(first_time, as_is=95):
    return A.judge_firsttime({"asIs": as_is, "total": 100, "first": {"cards": 100, "firstTime": first_time}})["colour"]
print(json.dumps([j(85), j(84), j(70), j(69), j(90, as_is=50)]))`);
    expect(out).toEqual(['green', 'amber', 'amber', 'red', 'green']);
  });

  it('no card with a first verdict in the window: the colour falls back to the final verdict and the line says so', () => {
    const out = py(`
A = load("ath", "ai_team_health.py")
l = A.judge_firsttime({"asIs": 60, "total": 100, "first": {"cards": 0, "firstTime": 0}})
m = A.judge_firsttime({"asIs": 0, "total": 0, "first": {"cards": 10, "firstTime": 9}})
n = A.judge_firsttime({"asIs": 0, "total": 0, "first": {"cards": 0, "firstTime": 0}})
print(json.dumps([l, m, n]))`);
    expect(out[0].colour).toBe('red');
    expect(out[0].number).toBeNull();
    expect(out[0].extra).toContainEqual(['The colour is judged on', 'the final verdict today, because no card had its first verdict in the last 14 days']);
    expect(out[1].colour).toBe('green');                  // first verdicts but no final verdict yet: still judged
    expect(out[1].answer).toBe('90% approved first time (no final verdict in the last 14 days)');
    expect(out[2].colour).toBe('grey');
  });

  it('a broken first-time figure: the fall-back colour is the final verdict\'s own band, and with no final verdicts the line is grey and names the fault', () => {
    const out = py(`
A = load("ath", "ai_team_health.py")
a = A.judge_firsttime({"asIs": 75, "total": 100, "firstError": "tally broke"})
b = A.judge_firsttime({"asIs": 0, "total": 0, "firstError": "tally broke"})
print(json.dumps([a, b]))`);
    expect(out[0].colour).toBe('amber');                  // 75% of final verdicts: amber, not a fixed green
    expect(out[0].number).toBe(75);
    expect(out[1].colour).toBe('grey');
    expect(out[1].answer).toContain('the first-time figure could not be read (tally broke)');
  });

  it('the week that straddles the change compares the lights the old way, so the new rule alone is not "worse"', () => {
    const out = py(`
A = load("ath", "ai_team_health.py")
def lines(first_time, as_is):
    ls = [A.line(d["key"], "green", "fine", 0, (), [], "s") for d in A.LINES if d["key"] != "firsttime"]
    ls.append(A.judge_firsttime({"asIs": as_is, "total": 100, "first": {"cards": 100, "firstTime": first_time}}))
    return sorted(ls, key=lambda l: l["n"])
def run(first_time, as_is, last_day, prev_keep="green"):
    ls = lines(first_time, as_is)
    lights = A.build_lights(ls, A.group_verdicts(ls))
    keep = [x for x in lights if x["key"] == "keep"][0]
    old = A.lights_the_old_way(ls, last_day)
    prev = {x["key"]: "green" for x in lights}; prev["keep"] = prev_keep
    v = A.team_verdict({"number": 3, "atLeast": False}, {"number": 3}, lights, prev, ls, old)
    return {"keep": keep["colour"], "old": (old or {}).get("keep"), "worse": v["worseLights"], "turned": v["turnedRed"], "red": v["redLights"]}
print(json.dumps([
    run(73, 92, "2026-11-29"),            # amber only because the rule changed: not worse
    run(73, 92, "2026-12-02"),            # last week already judged the new way: compared as shown
    run(73, 75, "2026-11-29"),            # amber the old way too: really worse than last week's green
    run(60, 92, "2026-11-29"),            # red the new way, green the old way: named red, not "went red"
    run(60, 60, "2026-11-29"),            # red both ways: it did go red
]))`);
    expect(out[0]).toEqual({ keep: 'amber', old: 'green', worse: [], turned: [], red: [] });
    expect(out[1]).toEqual({ keep: 'amber', old: null, worse: ['keep'], turned: [], red: [] });
    expect(out[2]).toEqual({ keep: 'amber', old: 'amber', worse: ['keep'], turned: [], red: [] });
    expect(out[3]).toEqual({ keep: 'red', old: 'green', worse: [], turned: [], red: ['keep'] });
    expect(out[4]).toEqual({ keep: 'red', old: 'red', worse: ['keep'], turned: ['keep'], red: ['keep'] });
  });

  it('a fault in the first-time figure falls back to the old colour and figure, says so, and logs it', () => {
    const out = execFileSync('/usr/bin/python3', ['-c', `
import importlib.util, json, os, sys
from datetime import datetime, timezone
def load(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(${JSON.stringify(SCRIPTS)}, file))
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m
A = load("ath", "ai_team_health.py"); aar = load("aar", "agent-accuracy-report.py")
def boom(*a): raise RuntimeError("tally broke")
A.first_time_tally = boom
NOW = datetime(2026, 11, 25, 12, 0, tzinfo=timezone.utc)
rows = [{"id": "r1", "fields": {"Task Name": "a", "Approval Outcome": "Approved as-is", "Approved At": "2026-11-24T09:00:00.000Z", "Sent For Approval By": ["recAGENTxxxxxxx01"]}}]
f = A.facts_firsttime(rows, rows, aar, NOW)
print(json.dumps({"f": f, "l": A.judge_firsttime(f)}))`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const r = JSON.parse(out);
    expect(r.f.firstError).toBe('tally broke');
    expect(r.l.colour).toBe('green');
    expect(r.l.number).toBe(100);
    expect(r.l.historyKey).toBeUndefined();                // the old figure goes under the old figure's key
    expect(r.l.answer).toBe('Final verdict approved 100% (the first-time figure could not be read)');
    expect(r.l.extra).toContainEqual(['First-time figure could not be read', 'tally broke']);
    expect(r.l.extra).toContainEqual(['The colour is judged on', 'the final verdict today, because the first-time figure could not be read']);
  });

  it('the stderr line names the fault', () => {
    const res = require('child_process').spawnSync('/usr/bin/python3', ['-c', `
import importlib.util, os
from datetime import datetime, timezone
def load(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(${JSON.stringify(SCRIPTS)}, file))
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m
A = load("ath", "ai_team_health.py"); aar = load("aar", "agent-accuracy-report.py")
def boom(*a): raise RuntimeError("tally broke")
A.first_time_tally = boom
A.facts_firsttime([], [], aar, datetime(2026, 11, 25, tzinfo=timezone.utc))`], { encoding: 'utf8' });
    expect(res.stderr).toMatch(/first-time figure could not be read: tally broke/);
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

  it('first_time_tally leaves out form cards and cards with no agent link', () => {
    const out = py(`
A = load("ath", "ai_team_health.py")
aar = load("aar", "agent-accuracy-report.py")
cut = datetime(2026, 11, 18, tzinfo=timezone.utc)
ag = ["recAGENTxxxxxxx01"]
ok = lambda n, extra: {"id": n, "fields": dict({"Task Name": n, "Approval Outcome": "Approved as-is", "Approved At": "2026-11-20T09:00:00.000Z"}, **extra)}
rows = [ok("a", {"Sent For Approval By": ag}), ok("b", {"Team Member": ag}), ok("RENT FORM: c", {"Sent For Approval By": ag}), ok("d", {})]
print(json.dumps(A.first_time_tally(rows, aar, cut)))`);
    expect(out).toMatchObject({ cards: 2, firstTime: 2 });
  });
});
