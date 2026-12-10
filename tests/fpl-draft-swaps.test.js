// Kevin's weekly FPL Draft swap card (approved build recQZZjNELK1x3cAc, 26 Nov 2026).
//
// Phase 1 recommends and never swaps, so what these pin is the rule engine and the
// NOT CHECKED path. The fixtures in tests/fixtures/fpl/ are recorded reads, trimmed to
// the fields the script uses; gw11-expected rebuilds the squad Kevin judged by hand on
// 20 Nov 2026 (see its README.md for what is recorded and what is reconstructed).
//
// Back-tested, 27 Nov 2026: setting MIN_MINUTES to 0 makes the edge scenario fail
// ("a free agent on 299 minutes was considered"), and emptying A_GRADE makes the
// expected scenario fail (Gibbs-White becomes droppable and McGinn is signed against
// rule 2). Neither passes without the build.
//
// Back-tested, 9 Dec 2026 (send-back round 1): on the round-1 script the three rule-3
// short-absence tests and the --now create-call test fail; they pass with the fix.
import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts', 'fpl-draft-swaps.py');
const FIXTURES = join(ROOT, 'tests', 'fixtures', 'fpl');

// Reads the plan straight out of the module, so the test sees the figures and not a
// print of them. WHEN is fixed: a scoring rule must not change answer with the clock.
function plan(scenario, when = '2026-11-20T09:00:00+00:00') {
  const py = `
import importlib.util, json, sys
from datetime import datetime
spec = importlib.util.spec_from_file_location('m', ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
p = m.build_plan(m.Reader(fixtures=sys.argv[1]), when=datetime.fromisoformat(sys.argv[2]))
print('---JSON---')
print(json.dumps({
  'gameweek': p['gameweek'],
  'squad_gameweek': p['squad_gameweek'],
  'squad': sorted(x['player']['web_name'] for x in p['squad']),
  'slots': sorted(x['slot'] for x in p['squad']),
  'swaps': [{'out': s['out']['web_name'], 'in': s['in']['web_name'], 'pos': s['position'],
             'slot': s['slot'], 'out_week': round(s['out_week'], 2), 'in_week': round(s['in_week'], 2),
             'out_five': round(s['out_five'], 2), 'in_five': round(s['in_five'], 2)} for s in p['swaps']],
  'goalkeeper': (p['goalkeeper'] or {}).get('web_name'),
  'free_agents': sorted(e['web_name'] for e in p['free_agents']),
  'skipped': p['skipped'],
  'card': m.card_text(p),
  'fields_name': m.card_fields(p)[m.F['name']],
  'gate': m.gate(p, when=datetime.fromisoformat(sys.argv[2])),
}))
`;
  const out = execFileSync('python3', ['-c', py, join(FIXTURES, scenario), when], { encoding: 'utf8' });
  return JSON.parse(out.split('---JSON---')[1]);
}

function readError(scenario) {
  const py = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location('m', ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
from datetime import datetime, timezone
try:
    m.build_plan(m.Reader(fixtures=sys.argv[1]), when=datetime(2026, 11, 20, 9, 0, tzinfo=timezone.utc))
except m.FplReadError as exc:
    print('NOT CHECKED: %s' % exc)
else:
    print('NO ERROR RAISED')
`;
  return execFileSync('python3', ['-c', py, join(FIXTURES, scenario)], { encoding: 'utf8' }).trim();
}

describe('the swaps the five rules give (gw11-expected)', () => {
  it("reproduces the two swaps Kevin made that the rules also reach, and starts the best keeper", () => {
    const p = plan('gw11-expected');
    expect(p.gameweek).toBe(11);
    const pairs = p.swaps.map((s) => `${s.out}>${s.in}`);
    expect(pairs).toContain('McBurnie>N.Jackson');
    expect(pairs).toContain('Pickford>Verbruggen');
    // Rule 5: the new player takes the slot of the player he replaces.
    const gk = p.swaps.find((s) => s.in === 'Verbruggen');
    expect(gk.pos).toBe('GKP');
    expect(gk.slot).toBeGreaterThan(0);
    // Rule 5: best-scoring goalkeeper starts.
    expect(p.goalkeeper).toBe('Verbruggen');
  });

  it('refuses the third swap Kevin made by hand, because rule 2 looks five gameweeks out', () => {
    // McGinn beats Dewsbury-Hall this week and is worse over the next five. Kevin signed him
    // anyway on 20 Nov, on that morning's figures. On these figures the rule says no, and the
    // card has to say no too — a rule that bends to the recorded outcome is not a rule.
    const p = plan('gw11-expected');
    expect(p.swaps.some((s) => s.in === 'McGinn')).toBe(false);
    expect(p.free_agents).toContain('McGinn');
  });

  it('the card leads with the ask, says it changed nothing, and names the deadline', () => {
    const p = plan('gw11-expected');
    expect(p.fields_name).toBe('FPL swaps GW11');
    expect(p.card.split('\n')[0]).toMatch(/^FPL SWAPS GW11: .*Put Verbruggen in goal\. Deadline /);
    expect(p.card).toContain('This recommends only. Nothing in your team has changed.');
    expect(p.card).toContain('**Carrying this out will involve:**');
    // Every number in the card carries its source: the read times are printed.
    expect(p.card).toMatch(/Read at: .*draft bootstrap/);
  });

  it('the gate is quiet until the deadline is inside 36 hours', () => {
    // GW11 deadline is Sat 21 Nov 11:00. Two days before, nothing is owed.
    expect(plan('gw11-expected', '2026-11-19T09:00:00+00:00').gate)
      .toMatch(/more than the 36-hour window/);
    expect(plan('gw11-expected', '2026-11-20T09:00:00+00:00').gate).toBeNull();
  });
});

describe('waivers not yet processed (waivers-false)', () => {
  // Build review, 9 Dec 2026: plan item 2 asked for a waivers-false recording. Every read
  // here succeeds and the deadline is 9.5 hours off, so the waiver check alone is what
  // keeps the hour quiet.
  it('the gate is quiet until waivers are processed, even inside the deadline window', () => {
    expect(plan('waivers-false').gate).toBe('waivers for GW11 are not processed yet');
    expect(plan('edge').gate).toBeNull();
  });

  it('a card run before waivers writes nothing (the create call is never reached)', () => {
    const py = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location('m', ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
def boom(*a, **k):
    raise AssertionError('a card was raised before waivers were processed')
m.create_task = boom
m.existing_card = boom
code = m.main(['card', '--fixtures', sys.argv[1], '--now', '2026-11-20T09:00:00+00:00'])
print('exit %d' % code)
`;
    const r = spawnSync('python3', ['-c', py, join(FIXTURES, 'waivers-false')], { encoding: 'utf8' });
    expect(r.stderr).not.toMatch(/AssertionError/);
    expect(r.stdout).toMatch(/quiet: waivers for GW11 are not processed yet\. No card\./);
    expect(r.stdout.trim().split('\n').pop()).toBe('exit 0');
  });
});

describe('the rule edges (edge)', () => {
  it('keeps an A-grade through one bad week (rule 3)', () => {
    const p = plan('edge');
    expect(p.swaps.some((s) => s.out === 'Palmer')).toBe(false);
  });

  it('ignores a free agent on 299 minutes and considers one on 300 (rule 4)', () => {
    const p = plan('edge');
    expect(p.free_agents).not.toContain('Under300');
    expect(p.free_agents).toContain('Exactly300');
    expect(p.skipped.minutes).toBeGreaterThan(0);
  });

  it('halves a doubtful player at 50% and scores a blank gameweek at zero (rule 1)', () => {
    const p = plan('edge');
    // Doubtful50 and Exactly300 are the same player but for fitness: 9.0 ppg, same club,
    // same fixture. The doubtful one must score about half of the fit one.
    const py = `
import importlib.util, json, sys
from datetime import datetime, timezone
spec = importlib.util.spec_from_file_location('m', ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
r = m.Reader(fixtures=sys.argv[1])
b = m.read_bootstrap(r); fx = m.read_fixtures(r, 11)
els = {e['web_name']: e for e in b['elements']}
print('---JSON---')
print(json.dumps({n: round(m.week_score(els[n], fx), 3) for n in ('Exactly300', 'Doubtful50', 'Blanker')}))
`;
    const got = JSON.parse(execFileSync('python3', ['-c', py, join(FIXTURES, 'edge')], { encoding: 'utf8' })
      .split('---JSON---')[1]);
    expect(got.Doubtful50).toBeCloseTo(got.Exactly300 / 2, 3);
    expect(got.Blanker).toBe(0);     // his club has no fixture that gameweek
  });
});

describe('the squad is the one Kevin owns after waivers (waivers-moved)', () => {
  // Build review, 6 Dec 2026: the card is only raised after waivers are processed, but the
  // squad was read from the last played gameweek's picks, which is the squad from BEFORE
  // those waivers. waivers-moved is gw11-expected after Kevin dropped McBurnie and signed
  // N.Jackson on waivers; the GW11 picks still list McBurnie.
  it('builds the squad from current ownership, not the old picks', () => {
    const p = plan('waivers-moved');
    expect(p.squad).toContain('N.Jackson');
    expect(p.squad).not.toContain('McBurnie');
    expect(p.squad).toHaveLength(15);
    // The signing takes the slot the dropped player left, so no two players share a slot.
    expect(new Set(p.slots).size).toBe(15);
    expect(p.slots.every((n) => n >= 1)).toBe(true);
  });

  it('never recommends a waiver Kevin already made', () => {
    const p = plan('waivers-moved');
    expect(p.swaps.some((x) => x.out === 'McBurnie' || x.in === 'N.Jackson')).toBe(false);
    expect(p.free_agents).not.toContain('N.Jackson');
  });

  it('a squad the ownership read cannot find whole is NOT CHECKED, not an empty squad', () => {
    expect(readError('fail-owns-nobody'))
      .toMatch(/^NOT CHECKED: league element-status: entry 96186 owns 0 players, but the GW11 squad had 15/);
  });
});

describe('a broken read is NOT CHECKED, never an empty population', () => {
  it('a 500 page instead of JSON stops the run', () => {
    expect(readError('fail-game-500')).toMatch(/^NOT CHECKED: draft game: body was not JSON/);
  });

  it('a reply missing waivers_processed stops the run', () => {
    expect(readError('fail-no-waivers-key'))
      .toBe("NOT CHECKED: draft game: reply has no 'waivers_processed' key");
  });

  it('"No pick history" is not an empty squad', () => {
    // The dangerous one: a string where a squad belongs would read as "you own nobody",
    // and every free agent would beat nobody.
    expect(readError('fail-no-pick-history'))
      .toMatch(/^NOT CHECKED: entry 96186 picks GW11: site answered 'No pick history'/);
  });

  it('a team-id shift between the two sites is CAUGHT, not passed', () => {
    // Build review, 30 Nov 2026: the control comparing the draft and fantasy fixture lists
    // was the only guard against every difficulty moving one club sideways. Here the draft
    // site's ids are shifted by one; the run must stop, not score on the wrong clubs.
    expect(readError('fail-team-id-mismatch'))
      .toMatch(/^NOT CHECKED: team ids do not line up between the draft and fantasy sites: 0 fixtures matched of 1/);
  });

  it('a control that cannot run (no draft fixtures for the gameweek) is NOT CHECKED, never a pass', () => {
    expect(readError('fail-no-draft-fixtures'))
      .toMatch(/^NOT CHECKED: team ids could not be checked: the draft site lists no fixtures/);
  });

  it('every passing fixture really runs the team-id control on the gameweek it scores', () => {
    // The scenarios that pass must reach the control with fixtures to compare, so a pass is
    // proof the ids matched and not a skipped check. live-20261127 is the real recording
    // that targets GW12; gw11-expected and edge target GW11.
    const py = `
import importlib.util, json, sys
from datetime import datetime
spec = importlib.util.spec_from_file_location('m', ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
r = m.Reader(fixtures=sys.argv[1]); b = m.read_bootstrap(r)
gw, _ = m.next_deadline(b, datetime.fromisoformat(sys.argv[2]))
draft = (b.get('fixtures') or {}).get(str(gw)) or []
fantasy = m.read_fixtures(r, gw)
m.team_map(b, fantasy, draft)
print('---JSON---')
print(json.dumps({'gw': gw, 'draft': len(draft), 'fantasy': len(fantasy)}))
`;
    const cases = [['live-20261127', '2026-11-27T07:00:00+00:00', 12],
      ['gw11-expected', '2026-11-20T09:00:00+00:00', 11], ['edge', '2026-11-20T09:00:00+00:00', 11]];
    for (const [scenario, when, gw] of cases) {
      const got = JSON.parse(execFileSync('python3', ['-c', py, join(FIXTURES, scenario), when], { encoding: 'utf8' })
        .split('---JSON---')[1]);
      expect(got.gw).toBe(gw);
      expect(got.draft).toBeGreaterThan(0);
      expect(got.draft).toBe(got.fantasy);
    }
    // And the real GW12 recording builds a whole plan through that control.
    expect(plan('live-20261127', '2026-11-27T07:00:00+00:00').gameweek).toBe(12);
  });

  it('no card is ever built from a failed read (the create call is never reached)', () => {
    // Build review, 8 Dec 2026: this ran main() on the real clock, so a December run found
    // no deadline ahead in the November fixtures and every scenario stopped at the calendar,
    // not at the read it was named for. main() now takes --now, and each scenario must stop
    // on ITS OWN failure, named in stderr.
    const py = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location('m', ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
def boom(*a, **k):
    raise AssertionError('create_task was called after a failed read')
m.create_task = boom
m.existing_card = boom
code = m.main(['card', '--force', '--fixtures', sys.argv[1], '--now', '2026-11-20T09:00:00+00:00'])
print('exit %d' % code)
`;
    const cases = [
      ['fail-game-500', /NOT CHECKED: draft game: body was not JSON/],
      ['fail-no-waivers-key', /NOT CHECKED: draft game: reply has no 'waivers_processed' key/],
      ['fail-no-pick-history', /NOT CHECKED: entry 96186 picks GW11: site answered 'No pick history'/],
      ['fail-team-id-mismatch', /NOT CHECKED: team ids do not line up between the draft and fantasy sites/],
      ['fail-no-draft-fixtures', /NOT CHECKED: team ids could not be checked: the draft site lists no fixtures/],
      ['fail-owns-nobody', /NOT CHECKED: league element-status: entry 96186 owns 0 players/],
    ];
    for (const [scenario, why] of cases) {
      const r = spawnSync('python3', ['-c', py, join(FIXTURES, scenario)], { encoding: 'utf8' });
      expect(r.stdout.trim(), scenario).toBe('exit 2');
      expect(r.stderr, scenario).toMatch(why);
      expect(r.stderr, scenario).not.toMatch(/AssertionError/);
    }
  });
});

// Build review, 8 Dec 2026: rule 3's escape hatch read news_return, which the site leaves
// null for every player, so every out A-grade counted as a long absence and one bad week
// (a short injury, a one-match ban) could drop Palmer. The return date is in the news line.
function withPalmer(change, when = '2026-11-20T09:00:00+00:00') {
  const py = `
import importlib.util, json, os, shutil, sys, tempfile
from datetime import datetime
spec = importlib.util.spec_from_file_location('m', ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
tmp = tempfile.mkdtemp(); where = os.path.join(tmp, 'edge'); shutil.copytree(sys.argv[1], where)
bp = os.path.join(where, 'bootstrap.json'); b = json.load(open(bp))
for e in b['elements']:
    if e['web_name'] == 'Palmer':
        e.update(json.loads(sys.argv[2]))
json.dump(b, open(bp, 'w'))
when = datetime.fromisoformat(sys.argv[3])
p = m.build_plan(m.Reader(fixtures=where), when=when)
pal = [e for e in b['elements'] if e['web_name'] == 'Palmer'][0]
dl = {n: m.parse_utc(ev['deadline_time']) for n, ev in m.events_by_gw(b).items()}
shutil.rmtree(tmp)
print('---JSON---')
print(json.dumps({'dropped': any(s['out']['web_name'] == 'Palmer' for s in p['swaps']),
                  'long': m.long_out(pal, p['gameweek'], dl)}))
`;
  const out = execFileSync('python3', ['-c', py, join(FIXTURES, 'edge'), JSON.stringify(change), when],
    { encoding: 'utf8' });
  return JSON.parse(out.split('---JSON---')[1]);
}

describe('rule 3: a short absence is a bad week, a long one is not', () => {
  const out = { chance_of_playing_next_round: 0, news_return: null };

  it('keeps an A-grade injured for one week (news says "Expected back")', () => {
    const got = withPalmer({ ...out, status: 'i', news: 'Knee injury - Expected back 24 Nov' });
    expect(got.long).toBe(false);
    expect(got.dropped).toBe(false);
  });

  it('keeps an A-grade suspended for one match (news says "until")', () => {
    const got = withPalmer({ ...out, status: 's', news: 'Suspended until 25 Nov' });
    expect(got.long).toBe(false);
    expect(got.dropped).toBe(false);
  });

  it('treats an unknown return date, or a return after all five gameweeks, as long', () => {
    expect(withPalmer({ ...out, status: 'i', news: 'Hamstring injury - Unknown return date' }).long).toBe(true);
    expect(withPalmer({ ...out, status: 'i', news: 'Hamstring injury - Expected back 2 Jan' }).long).toBe(true);
  });

  it('treats leaving the league as long', () => {
    expect(withPalmer({ ...out, status: 'u', news: 'Has joined Barcelona permanently' }).long).toBe(true);
  });

  it('finds a return date for every dated out player in the live recording', () => {
    // The cause, pinned on real data: news_return is null throughout, and every news line
    // that names a date must still give one.
    const py = `
import importlib.util, json, sys
from datetime import datetime, timezone
spec = importlib.util.spec_from_file_location('m', ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
b = json.load(open(sys.argv[1]))
ref = datetime(2026, 11, 27, 18, 30, tzinfo=timezone.utc)
dated = [e for e in b['elements'] if e['status'] in 'isn' and ('Expected back' in (e['news'] or '') or 'until' in (e['news'] or ''))]
print('---JSON---')
print(json.dumps({'dated': len(dated), 'withReturn': sum(1 for e in dated if m.return_date(e, ref)),
                  'nullField': all(not e.get('news_return') for e in dated),
                  'jan': [m.return_date(e, ref).isoformat() for e in dated if 'back 2 Jan' in e['news']]}))
`;
    const got = JSON.parse(execFileSync('python3',
      ['-c', py, join(FIXTURES, 'live-20261127', 'bootstrap.json')], { encoding: 'utf8' }).split('---JSON---')[1]);
    expect(got.nullField).toBe(true);
    expect(got.dated).toBeGreaterThanOrEqual(20);
    expect(got.withReturn).toBe(got.dated);
    expect(got.jan.every((d) => d.startsWith('2027-01-02'))).toBe(true);
  });
});

describe('the selftest the job runs', () => {
  it('passes every recorded scenario', () => {
    const out = execFileSync('python3', [SCRIPT, 'selftest'], { encoding: 'utf8' });
    expect(out).toContain('selftest: all scenarios ok');
  });
});
