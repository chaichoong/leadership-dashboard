// Kevin, 2 Oct 2026: "The robot sign-in constantly asks me to re-sign in for
// three specific sites ... ensure it doesn't happen moving forwards and only
// when required." The 06:40 keep-alive raised a sign-in card every morning for
// any listed site that read signed out, with no memory of whether his last
// sign-in had stuck: EDF 15 cards, Amazon 7, and BW Legal's portal (no account
// yet) one a day. scripts/signin_hold.py is the memory. These drive the real
// functions; the fixtures are the sites' own ledger lines.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = join(ROOT, 'scripts');

function py(body, arg) {
  const script = `
import importlib.util, json, os, sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import signin_hold as sh
def load(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(${JSON.stringify(SCRIPTS)}, file))
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m
arg = json.loads(sys.argv[1])
${body}
`;
  return JSON.parse(execFileSync('python3', ['-c', script, JSON.stringify(arg || {})], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('---JSON---')[1]);
}

const login = (at, host, profile = 'default') => ({ at, cmd: 'login', host, profile, mode: 'plain-chrome-mock-keychain', sessionCookiesKept: 0 });
const check = (at, site, signedIn, extra = {}) => ({ at, cmd: 'session', site, url: `https://${site}/`, signedIn, botCheck: false, profile: 'default', ...extra });
const out = (at, site) => check(at, site, false, { signinPage: true });
const seen = (at, site) => check(at, site, true, { signinPage: false });

// EDF's ledger, 30 Sep to 2 Oct 2026: signed out at the 06:40 check the morning after each sign-in.
const EDF = 'www.edfenergy.com';
const EDF_LINES = [
  out('2026-09-30T05:40:28.912Z', EDF),
  login('2026-09-30T08:24:12.926Z', EDF),
  out('2026-10-01T05:40:30.352Z', EDF),
  login('2026-10-01T08:48:10.871Z', EDF),
  out('2026-10-02T05:40:30.921Z', EDF),
];
// A site that holds: one sign-in, seen signed in every morning for three weeks, then a real lapse.
const P = 'app.pingen.com';
const daily = (site, from, days) => Array.from({ length: days }, (_, i) =>
  seen(new Date(Date.parse(from) + i * 86400000).toISOString(), site));
const HELD_THEN_LAPSED = [login('2026-09-01T08:00:00Z', P), ...daily(P, '2026-09-02T05:40:00Z', 20), out('2026-09-22T05:40:00Z', P)];

const unheld = (events, host, urlHost) => py(`
print('---JSON---'); print(json.dumps([d.strftime('%Y-%m-%d') for d in sh.unheld_signins(arg['events'], arg['host'], arg.get('urlHost'))]))`,
  { events, host, urlHost });

describe('a site that does not stay signed in (signin_hold.unheld_signins)', () => {
  it('EDF, signed out the morning after each of the last two sign-ins: both are named', () => {
    expect(unheld(EDF_LINES, EDF)).toEqual(['2026-09-30', '2026-10-01']);
  });

  it('one sign-in that did not hold is not enough: he is asked a second time', () => {
    expect(unheld(EDF_LINES.slice(3), EDF)).toEqual([]);
    expect(unheld([], EDF)).toEqual([]);
  });

  it('BW Legal, no account yet: each window closes still signed out, minutes later', () => {
    const BW = 'portal.bwlegal.co.uk';
    expect(unheld([
      login('2026-09-30T08:23:04.392Z', BW), out('2026-09-30T09:00:57.048Z', BW),
      login('2026-10-01T08:47:23.974Z', BW), out('2026-10-01T08:49:13.499Z', BW),
    ], BW)).toEqual(['2026-09-30', '2026-10-01']);
  });

  it('Amazon and EDF today: signed in minutes after the window closes, signed out the next morning', () => {
    const now = [...EDF_LINES, login('2026-10-02T16:45:34.303Z', EDF), seen('2026-10-02T16:49:42Z', EDF)];
    // A sign-in that cannot be judged yet changes nothing either way.
    expect(unheld(now, EDF)).toEqual(['2026-09-30', '2026-10-01']);
    expect(unheld([...now, out('2026-10-03T05:40:30Z', EDF)], EDF)).toEqual(['2026-10-01', '2026-10-02']);
  });

  it('a sign-in seen still signed in 36 hours later puts the site back on the daily list', () => {
    const held = [...EDF_LINES, login('2026-10-02T16:45:34Z', EDF), seen('2026-10-03T05:40:30Z', EDF), seen('2026-10-04T05:40:30Z', EDF)];
    expect(unheld(held, EDF)).toEqual([]);
    // ...and when that session lapses a week on, he is asked: it is a site that holds now.
    expect(unheld([...held, out('2026-10-11T05:40:30Z', EDF)], EDF)).toEqual([]);
  });

  it('a session that held for weeks and then lapsed is a real lapse: the site stays on the daily list', () => {
    expect(unheld(HELD_THEN_LAPSED, P)).toEqual([]);
  });

  // The app writes the `login` line whether or not he got in, and closes the card unchecked.
  it('a site that has held before needs four failed sign-ins running, not two: a window he closed early is not the site failing', () => {
    const again = (day) => [login(`2026-09-${day}T08:00:00Z`, P), out(`2026-09-${day + 1}T05:40:00Z`, P)];
    const two = [...HELD_THEN_LAPSED, ...again(22), ...again(23)];
    expect(unheld(two, P)).toEqual([]);
    expect(unheld([...two, ...again(24)], P)).toEqual([]);
    expect(unheld([...two, ...again(24), ...again(25)], P)).toEqual(['2026-09-22', '2026-09-23', '2026-09-24', '2026-09-25']);
  });

  it('signed in again with no window on the ledger (Your turn, a sister site, a wrong read put right) is a sign-in, and clears old strikes', () => {
    // Two sign-ins that did not hold, then seen signed in daily for 25 days, then a lapse.
    const came_back = [login('2026-09-01T08:00:00Z', P), out('2026-09-02T05:40:00Z', P), login('2026-09-02T08:00:00Z', P), out('2026-09-03T05:40:00Z', P),
      ...daily(P, '2026-09-05T05:40:00Z', 25), out('2026-10-01T05:40:00Z', P)];
    expect(unheld(came_back, P)).toEqual([]);
    // Spotify, 15 Sep 2026: its one sign-in read signed out at the door at 09:35:52 and signed in 39 seconds later.
    const S = 'creators.spotify.com';
    const spotify = [login('2026-09-15T07:30:00Z', S), check('2026-09-15T09:35:52Z', S, false, { url: 'https://creators.spotify.com/pod/login' }),
      seen('2026-09-15T09:36:31Z', S), ...daily(S, '2026-09-16T05:41:00Z', 14),
      out('2026-09-30T05:41:00Z', S), login('2026-09-30T08:00:00Z', S), out('2026-10-01T05:41:00Z', S)];
    expect(unheld(spotify, S)).toEqual([]);
    // It is judged from the moment it came back, not from the window before it: back on
    // day 10 and out again on day 11 is a sign-in that did not hold, not one that held 8 days.
    const E = 'www.example-energy.co.uk';
    const back_then_out = [login('2026-09-01T08:00:00Z', E), out('2026-09-02T05:40:00Z', E), login('2026-09-02T08:00:00Z', E), out('2026-09-03T05:40:00Z', E),
      seen('2026-09-10T10:00:00Z', E), out('2026-09-11T05:40:00Z', E)];
    expect(unheld(back_then_out, E)).toEqual(['2026-09-01', '2026-09-10']);
  });

  it('signed in again with no window never erases a sign-in that HELD: the site keeps its four-in-a-row bar', () => {
    // Held three weeks, lapsed, came back with no window at 09:00, out the next morning, then ONE closed window.
    const once = [...HELD_THEN_LAPSED, seen('2026-09-22T09:00:00Z', P), out('2026-09-23T05:40:00Z', P),
      login('2026-09-23T08:00:00Z', P), out('2026-09-24T05:40:00Z', P)];
    expect(unheld(once, P)).toEqual([]);
    // One wrong signed-out read in the middle of a held session, a real lapse a day later, one closed window.
    const wrong_read = [login('2026-09-01T08:00:00Z', P), ...daily(P, '2026-09-02T05:40:00Z', 9), out('2026-09-11T05:40:00Z', P),
      seen('2026-09-11T09:00:00Z', P), out('2026-09-12T09:00:00Z', P), login('2026-09-12T10:00:00Z', P), out('2026-09-13T05:40:00Z', P)];
    expect(unheld(wrong_read, P)).toEqual([]);
  });

  it('one window whose reads went signed out, signed in, signed out is ONE sign-in that did not hold, never two', () => {
    const S = 'creators.spotify.com';
    expect(unheld([login('2026-09-15T07:30:00Z', S), out('2026-09-15T09:35:52Z', S), seen('2026-09-15T09:36:31Z', S), out('2026-09-16T05:41:00Z', S)], S)).toEqual([]);
  });

  it('the time of day he signs in does not change the verdict: signed out inside 36 hours is not holding', () => {
    const E = 'www.example-energy.co.uk';
    const evening = [login('2026-09-01T18:30:00Z', E), seen('2026-09-02T05:40:00Z', E), out('2026-09-03T05:40:00Z', E),
      login('2026-09-03T18:30:00Z', E), seen('2026-09-04T05:40:00Z', E), out('2026-09-05T05:40:00Z', E)];
    const morning = [login('2026-09-01T08:30:00Z', E), seen('2026-09-02T05:40:00Z', E), out('2026-09-03T05:40:00Z', E),
      login('2026-09-03T08:30:00Z', E), seen('2026-09-04T05:40:00Z', E), out('2026-09-05T05:40:00Z', E)];
    expect(unheld(evening, E)).toEqual(['2026-09-01', '2026-09-03']);
    expect(unheld(morning, E)).toEqual(['2026-09-01', '2026-09-03']);
  });

  it('a morning with no check does not restart the asking (EDF had none on 22 Sep 2026)', () => {
    // Signed out 44.9 hours after the third sign-in, with no read in between: that sign-in
    // is not judged, and the two before it still stand.
    const missed = [...EDF_LINES, login('2026-10-02T08:48:00Z', EDF), out('2026-10-04T05:40:30Z', EDF)];
    expect(unheld(missed, EDF)).toEqual(['2026-09-30', '2026-10-01']);
  });

  it('a signed-out read after days of nothing usable is not a strike: nobody saw whether it held', () => {
    // Cloudflare's shape: signed in minutes after the window, then bot checks for five days, then signed out.
    const C = 'dash.cloudflare.com';
    const bots = (from) => Array.from({ length: 5 }, (_, i) => check(new Date(Date.parse(from) + i * 86400000).toISOString(), C, false, { botCheck: true, signinPage: false }));
    const round = (d) => [login(`2026-09-${d}T06:00:00Z`, C), seen(`2026-09-${d}T06:21:00Z`, C), ...bots(`2026-09-${d + 1}T05:42:00Z`), out(`2026-09-${d + 6}T05:42:00Z`, C)];
    expect(unheld([...round(10), ...round(17)], C)).toEqual([]);
    // The same with no reads at all for two mornings: signed in at 21.7 hours, signed out at 93.7.
    const E = 'www.example-energy.co.uk';
    const gap = (d) => [login(`2026-09-${d}T08:00:00Z`, E), seen(`2026-09-${d + 1}T05:42:00Z`, E), out(`2026-09-${d + 4}T05:42:00Z`, E)];
    expect(unheld([...gap(10), ...gap(15)], E)).toEqual([]);
  });

  it('a sign-in that is not judged does not break a run of sign-ins that did not hold', () => {
    const E = 'www.example-energy.co.uk';
    expect(unheld([login('2026-09-10T08:00:00Z', E), out('2026-09-11T05:40:00Z', E),
      login('2026-09-11T08:00:00Z', E), seen('2026-09-12T05:40:00Z', E),               // alive at 22 hours, then he opens a window again
      login('2026-09-12T14:00:00Z', E), out('2026-09-13T05:40:00Z', E)], E)).toEqual(['2026-09-10', '2026-09-12']);
  });

  it('two windows with no check between them are one sign-in, judged from the later one', () => {
    const twice = [...EDF_LINES.slice(0, 2), login('2026-09-30T08:30:00Z', EDF), ...EDF_LINES.slice(2)];
    expect(unheld(twice, EDF)).toEqual(['2026-09-30', '2026-10-01']);
  });

  it('a bot check, and a read that did not land on a sign-in page, are not signed-out reads', () => {
    const bot = [...EDF_LINES.slice(0, 4), check('2026-10-02T05:40:30Z', EDF, false, { botCheck: true, signinPage: false })];
    expect(unheld(bot, EDF)).toEqual([]);
    const slow = [...EDF_LINES.slice(0, 4), check('2026-10-02T05:40:30Z', EDF, false, { signinPage: false })];
    expect(unheld(slow, EDF)).toEqual([]);
  });

  it("a signed-out read where the robot's own refresh could not run, or its second read failed, is not a strike", () => {
    const A = 'www.amazon.co.uk';
    const lines = (refresh) => [login('2026-10-01T08:47:44Z', A), check('2026-10-02T05:40:40Z', A, false, { signinPage: true, selfRefresh: refresh }),
      login('2026-10-02T16:45:03Z', A), check('2026-10-03T05:40:40Z', A, false, { signinPage: true, selfRefresh: refresh })];
    expect(unheld(lines('not run: the profile is in use'), A)).toEqual([]);
    expect(unheld(lines('ran, then the second read failed: page.goto: Timeout 45000ms exceeded'), A)).toEqual([]);
    expect(unheld(lines('ran, still signed out'), A)).toEqual(['2026-10-01', '2026-10-02']);
  });

  it('a line from before signinPage was recorded is a signed-out read only on a sign-in address', () => {
    const old = (url) => [login('2026-09-22T07:14:16Z', EDF), check('2026-09-23T05:40:37Z', EDF, false, { url }),
      login('2026-09-23T07:14:50Z', EDF), check('2026-09-24T05:40:29Z', EDF, false, { url })];
    expect(unheld(old('https://www.edfenergy.com/myaccount/login'), EDF)).toEqual(['2026-09-22', '2026-09-23']);
    expect(unheld(old('https://www.amazon.co.uk/ap/signin?openid.pape.max_auth_age=0'), EDF)).toEqual(['2026-09-22', '2026-09-23']);
    expect(unheld(old('https://signin.account.gov.uk/enter-email'), EDF)).toEqual(['2026-09-22', '2026-09-23']);
    expect(unheld(old('https://www.edfenergy.com/500'), EDF)).toEqual([]);
    expect(unheld(old('https://www.edfenergy.com/cdn-cgi/challenge'), EDF)).toEqual([]);
  });

  it("the sign-in page's host counts as the site's (www.loom.com for loom.com); another site's and another profile's do not", () => {
    const loom = [login('2026-09-30T08:00:00Z', 'www.loom.com'), out('2026-10-01T05:40:00Z', 'loom.com'),
      login('2026-10-01T08:00:00Z', 'www.loom.com'), out('2026-10-02T05:40:00Z', 'loom.com')];
    expect(unheld(loom, 'loom.com', 'www.loom.com')).toEqual(['2026-09-30', '2026-10-01']);
    expect(unheld(loom, 'loom.com')).toEqual([]);
    expect(unheld(EDF_LINES, 'www.amazon.co.uk')).toEqual([]);
    expect(unheld(EDF_LINES.map(e => e.cmd === 'login' ? { ...e, profile: 'utilita-apt1' } : e), EDF)).toEqual([]);
  });

  it('the order of the lines and the form of the timestamp do not matter', () => {
    const shuffled = [EDF_LINES[4], EDF_LINES[1], EDF_LINES[3], EDF_LINES[0], EDF_LINES[2]];
    expect(unheld(shuffled, EDF)).toEqual(['2026-09-30', '2026-10-01']);
    const offset = EDF_LINES.map(e => ({ ...e, at: e.at.replace(/T(\d\d):(\d\d:\d\d)\.\d+Z$/, (_, h, r) => `T${String(Number(h) + 1).padStart(2, '0')}:${r}+01:00`) }));
    expect(unheld(offset, EDF)).toEqual(['2026-09-30', '2026-10-01']);
  });

  it('load_events keeps only sign-ins and checks, and a missing ledger is no history', () => {
    const dir = mkdtempSync(join(tmpdir(), 'od-signin-hold-'));
    const file = join(dir, 'runs.jsonl');
    const noise = Array.from({ length: 200 }, (_, i) => JSON.stringify({ at: '2026-10-01T10:00:00Z', cmd: 'read', url: `https://www.amazon.co.uk/your-orders/orders?startIndex=${i}`, profile: 'default' }));
    writeFileSync(file, [...EDF_LINES.map(e => JSON.stringify(e)), 'not json {"session"', ...noise].join('\n') + '\n');
    const got = py(`
ev = sh.load_events(arg['file'])
print('---JSON---'); print(json.dumps({'n': len(ev), 'cmds': sorted({e['cmd'] for e in ev}), 'missing': sh.load_events(arg['file'] + '.nope'),
  'unheld': len(sh.unheld_signins(ev, 'www.edfenergy.com'))}))`, { file });
    expect(got).toEqual({ n: 5, cmds: ['login', 'session'], missing: [], unheld: 2 });
  });
});

describe('the 06:40 keep-alive (session-keepalive.py cmd_run)', () => {
  // The real cmd_run with Airtable and the task create stubbed. The browser stub
  // does what `agent-browser.js session` does: it writes this morning's read to
  // the ledger and returns it, so the rule only sees today's read if it looks
  // AFTER the check.
  const TCB = 'www.topcashback.co.uk';
  // Before this morning's run. TopCashback: signed in 22 Sep, seen signed in for a week.
  const BEFORE = [...EDF_LINES.slice(0, 4), login('2026-09-22T07:15:00Z', TCB), ...daily(TCB, '2026-09-23T05:41:00Z', 9)];
  const run = (events, opts = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'od-keepalive-'));
    const ledger = join(dir, 'runs.jsonl');
    writeFileSync(ledger, events.map(e => JSON.stringify(e)).join('\n') + '\n');
    // The job schedule the run reads for each job's `signins` (18 Nov 2026): none by default, so the
    // real scripts/job-schedule.json never decides a test that is not about it.
    const schedule = join(dir, 'job-schedule.json');
    writeFileSync(schedule, typeof opts.schedule === 'string' ? opts.schedule : JSON.stringify(opts.schedule || {}));
    // Kevin's "I can't do this" lines (agent-dispatch.py keepalive_decline): none by default.
    const declined = join(dir, 'declined.jsonl');
    writeFileSync(declined, (opts.declined || []).map(e => JSON.stringify(e)).join('\n'));
    return py(`
import contextlib, io
ka = load('ka', 'session-keepalive.py')
sh.LEDGER = arg['ledger']
ka.SCHEDULE = arg['schedule']
ka.DECLINED = arg['declined']
ka.STATE_DIR = arg['dir']; ka.STATUS = os.path.join(arg['dir'], 'status.json')
ka.load_sites = lambda: arg.get('sites') or {
  'www.edfenergy.com': {'label': 'EDF Energy', 'login': True, 'loginUrl': 'https://www.edfenergy.com/myaccount/login'},
  'www.topcashback.co.uk': {'label': 'TopCashback', 'login': True, 'loginUrl': 'https://www.topcashback.co.uk/logon/'}}
checked = []
def read_site(host, entry, timeout=300, profile='', url='', control=False):
    checked.append([host, profile or 'default', url])
    live = (profile or 'default') in arg.get('liveProfiles', [])
    line = {'at': arg.get('readAt', '2026-10-02T05:40:30.921Z'), 'cmd': 'session', 'site': host, 'url': url or entry['loginUrl'], 'signedIn': live,
            'botCheck': False, 'signinPage': not live, 'profile': profile or 'default'}
    with open(arg['ledger'], 'a') as fh:
        fh.write(json.dumps(line) + '\\n')
    return line
ka.read_site = read_site
walls = []
def block_wall(tid, host, profile, why):
    walls.append([tid, host, profile])
    if arg.get('blockRefused'): raise RuntimeError('ERROR: refusing a SIGN-IN wall: the test says no')
ka.block_wall = block_wall
# The waiting read (agent-dispatch.py signin-waiting --no-walk), stubbed: by default a task of real
# work waits on each site, so the sign-in rule above is what decides (7 Oct 2026).
WORK = {'host': None, 'tasks': [{'id': 'recWork', 'name': 'Read the bill'}]}
groups = arg.get('groups', [dict(WORK, host='www.edfenergy.com'), dict(WORK, host='www.topcashback.co.uk')])
reads = []
def waiting_groups():
    reads.append(1)
    if arg.get('waitingBroken'): raise RuntimeError('signin-waiting failed: Airtable unreachable')
    return groups
ka.waiting_groups = waiting_groups
# The read before 7 Oct 2026, stubbed as well: a revert of that change must never reach Airtable from a test.
ka.already_waiting = lambda host: False
created, outputs, statuses = [], [], []
def create_task(fields, dry_run):
    created.append(fields[ka.F['name']]); outputs.append(fields[ka.F['agentOutput']]); statuses.append(fields[ka.F['status']])
    if arg.get('incomplete'): raise RuntimeError('card recNew was created but incomplete (exit 4): fields not written')
    return {'created': True, 'action': arg.get('gateAction', 'created'), 'taskId': 'recNew'}
ka.create_task = create_task
if arg.get('broken'):
    def boom(*a, **k): raise RuntimeError('ledger unreadable')
    sh.unheld_signins = boom
if arg.get('triedBroken'):
    def boom2(*a, **k): raise RuntimeError('ledger unreadable')
    sh.kevin_signin_failed = boom2
buf, err = io.StringIO(), io.StringIO()
with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(err):
    code = ka.cmd_run()
report = json.load(open(ka.STATUS))
print('---JSON---'); print(json.dumps({'code': code, 'created': created, 'outputs': outputs, 'statuses': statuses, 'walls': walls,
  'checked': checked, 'said': json.loads(buf.getvalue()),
  'status': report['sites'], 'report': {k: v for k, v in report.items() if k != 'sites'}, 'stderr': err.getvalue(),
  'reads': len(reads)}))`, { ledger, dir, ...opts, schedule, declined });
  };

  it('raises no card for EDF, still raises one for a site that held and then lapsed, and says so', () => {
    const got = run(BEFORE);
    expect(got.code).toBe(0);
    expect(got.created).toEqual(['SIGN-IN: TopCashback session lapsed']);
    expect(got.status[EDF].state).toBe('signed-out');
    expect(got.status[EDF].notHolding).toBe(true);
    expect(got.status[EDF].task).toBe('not raised: signed out again after the sign-ins of 30 Sep and 1 Oct');
    expect(got.status[TCB].notHolding).toBeUndefined();
    expect(got.said.signedOut).toEqual(['EDF Energy', 'TopCashback']);
    expect(got.said.signInWhenNeeded).toEqual(['EDF Energy']);
  });

  it('with one sign-in on the ledger, EDF is asked for as before', () => {
    expect(run(BEFORE.filter(e => e !== EDF_LINES[1])).created).toEqual(['SIGN-IN: EDF Energy session lapsed', 'SIGN-IN: TopCashback session lapsed']);
  });

  it('a rule that cannot be worked out never silences the ask: both cards are raised and the row says why', () => {
    const got = run(BEFORE, { broken: true });
    expect(got.created).toEqual(['SIGN-IN: EDF Energy session lapsed', 'SIGN-IN: TopCashback session lapsed']);
    expect(got.status[EDF].notHoldingError).toBe('ledger unreadable');
  });

  // 7 Oct 2026: 46 keep-alive cards in 31 days, and 81 of Kevin's 109 sign-ins handed no task to a
  // robot. A signed-out site is asked for only when work waits on it.
  const ONE_SIGNIN = BEFORE.filter(e => e !== EDF_LINES[1]);    // EDF's rule no longer excuses it
  it('a signed-out site with no task waiting raises no card: the state is recorded and nothing is asked', () => {
    const got = run(ONE_SIGNIN, { groups: [] });
    expect(got.created).toEqual([]);
    expect(got.status[TCB].state).toBe('signed-out');
    expect(got.status[TCB].nothingWaiting).toBe(true);
    expect(got.status[TCB].task).toBe('not raised: no task is waiting on this site');
    expect(got.said.nothingWaiting).toEqual(['EDF Energy', 'TopCashback']);
    expect(got.reads).toBe(1);                                   // one read for the whole run
  });

  it('a task waiting on the site raises its card, naming that task; another site\'s task does not', () => {
    const got = run(ONE_SIGNIN, { groups: [{ host: TCB, tasks: [{ id: 'recQuote', name: 'Get the Chedburgh quote' }] }] });
    expect(got.created).toEqual(['SIGN-IN: TopCashback session lapsed']);
    expect(got.status[TCB].waiting).toEqual(['recQuote']);
    expect(got.status[EDF].nothingWaiting).toBe(true);
  });

  it('the keep-alive\'s own open card is not work: alone it raises nothing, beside work it is the one card', () => {
    const own = { id: 'recOwn', name: 'SIGN-IN: TopCashback session lapsed' };
    expect(run(ONE_SIGNIN, { groups: [{ host: TCB, tasks: [own] }] }).created).toEqual([]);
    const both = run(ONE_SIGNIN, { groups: [{ host: TCB, tasks: [own, { id: 'recQuote', name: 'Get the Chedburgh quote' }] }] });
    expect(both.created).toEqual([]);
    expect(both.status[TCB].task).toBe('already waiting');
  });

  // Kevin, 8 Oct 2026: his window closed and this check still found the site signed out. Asking him
  // again cannot help, and the blocker sweep sends the waiting task another route.
  it('a site his own sign-in did not get the robot into raises no card, even with work waiting', () => {
    const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
    const waiting = { groups: [{ host: TCB, tasks: [{ id: 'recQuote', name: 'Get the Chedburgh quote' }] }] };
    const got = run([...ONE_SIGNIN, login(ago(1), TCB)], { ...waiting, readAt: ago(0.5) });
    expect(got.created).toEqual([]);
    expect(got.status[TCB].kevinTried).toBe(true);
    expect(got.status[TCB].task).toBe('not raised: his own sign-in did not get the robot in');
    // A rule that cannot be worked out never silences the ask (review, 8 Oct 2026).
    const broken = run([...ONE_SIGNIN, login(ago(1), TCB)], { ...waiting, readAt: ago(0.5), triedBroken: true });
    expect(broken.created).toEqual(['SIGN-IN: TopCashback session lapsed']);
    expect(broken.status[TCB].kevinTriedError).toBe('ledger unreadable');
    // His window a day earlier, read next morning: it may have worked and expired, so he is asked.
    expect(run([...ONE_SIGNIN, login(ago(20), TCB)], { ...waiting, readAt: ago(0.5) }).created)
      .toEqual(['SIGN-IN: TopCashback session lapsed']);
  });

  // 18 Nov 2026: the robot's YouTube Studio sign-in read signed out every morning from 17 Oct, and
  // no card was raised for 33 days because the hourly publisher that uses it is a scheduled job,
  // not a task. A job lists the sign-ins it uses under `signins` on its job-schedule.json entry.
  const JOB = { publisher: { cron: '15 7-20 * * *', mode: 'wrapped', signins: [TCB] } };
  it('a signed-out site a scheduled job uses raises ONE card with no task waiting; a site no job uses raises none', () => {
    const got = run(ONE_SIGNIN, { groups: [], schedule: JOB });
    expect(got.code).toBe(0);
    expect(got.created).toEqual(['SIGN-IN: TopCashback session lapsed']);
    expect(got.outputs[0]).toMatch(/^SIGN-IN NEEDED: TopCashback \(https:\/\/www\.topcashback\.co\.uk\/logon\/\)/);
    expect(got.outputs[0]).toContain('and a scheduled job uses it (publisher).');
    expect(got.outputs[0]).not.toContain('0 tasks');
    expect(got.status[TCB].neededBy).toEqual(['publisher']);
    expect(got.status[TCB].nothingWaiting).toBeUndefined();
    expect(got.status[EDF].nothingWaiting).toBe(true);           // no task, no job: recorded, never asked for
    expect(got.status[EDF].neededBy).toBeUndefined();
    expect(got.said.neededByJob).toEqual(['TopCashback']);
    expect(got.said.nothingWaiting).toEqual(['EDF Energy']);
    expect(got.said.jobNeedsUnchecked).toEqual({});
  });

  it('once per lapse: while its card is open the next morning raises nothing, and after the card closes a new lapse raises one', () => {
    const own = { id: 'recOwn', name: 'SIGN-IN: TopCashback session lapsed' };
    const open = run(ONE_SIGNIN, { groups: [{ host: TCB, tasks: [own] }], schedule: JOB });
    expect(open.created).toEqual([]);
    expect(open.status[TCB].task).toBe('already waiting');
    // His sign-in closed the card (signin-done) and the site lapsed again: one new card.
    expect(run(ONE_SIGNIN, { groups: [], schedule: JOB }).created).toEqual(['SIGN-IN: TopCashback session lapsed']);
  });

  it('a site whose sign-in page is another login site finds its open card where signin-waiting files it, so it is not raised twice', () => {
    // An invented pair shaped like go.xero.com and login.xero.com: the app host signs in on the login host,
    // and signin-waiting files the app host's card under the login host (signin_door_host).
    const APP = 'app.example-books.co.uk', DOOR = 'login.example-books.co.uk';
    const sites = {
      [APP]: { label: 'Books (app)', login: true, loginUrl: `https://${DOOR}/identity/user/login` },
      [DOOR]: { label: 'Books', login: true, loginUrl: `https://${DOOR}/identity/user/login` },
    };
    const schedule = { publisher: { cron: '15 7-20 * * *', signins: [APP] } };
    const first = run([], { sites, schedule, groups: [] });
    expect(first.created).toEqual(['SIGN-IN: Books (app) session lapsed']);
    const open = run([], { sites, schedule, groups: [{ host: DOOR, tasks: [{ id: 'recOwn', name: 'SIGN-IN: Books (app) session lapsed' }] }] });
    expect(open.created).toEqual([]);
    expect(open.status[APP].task).toBe('already waiting');
    // Work filed under the door is still the door's own, never this host's (unchanged).
    const work = run([], { sites, groups: [{ host: DOOR, tasks: [{ id: 'recWork', name: 'Read the ledger' }] }] });
    expect(work.status[APP].nothingWaiting).toBe(true);
    expect(work.created).toEqual(['SIGN-IN: Books session lapsed']);
    // Both lapse the same morning, a job using one and a task waiting on the other: ONE card, because
    // the card raised first counts for the rest of the run where tomorrow's read will file it.
    const same = run([], { sites, schedule, groups: [{ host: DOOR, tasks: [{ id: 'recWork', name: 'Read the ledger' }] }] });
    expect(same.created).toEqual(['SIGN-IN: Books (app) session lapsed']);
    expect(same.status[DOOR].task).toBe('already waiting');
  });

  // 18 Nov 2026: the podcast upload runs on the robot's separate `spotify` profile, which no check read.
  // An invented site shaped like it: a main-profile sign-in and one separate profile on the same host.
  const POD = 'creators.example-pods.co.uk';
  const POD_SITES = { [POD]: { label: 'Pods', login: true, loginUrl: `https://${POD}/login`,
    profiles: [{ profile: 'podcast', label: 'Pods (podcast upload)', loginUrl: `https://${POD}/login?p=1` }] } };
  const POD_JOB = { uploader: { cron: '15 7-20 * * *', signins: [{ host: POD, profile: 'podcast' }] } };
  const POD_CARD = 'SIGN-IN: Pods (podcast upload) session lapsed';
  const POD_KEY = `${POD} (podcast)`;
  it('a separate profile a job uses is checked on that profile and, signed out, raises ONE card walled on it', () => {
    const got = run([], { sites: POD_SITES, schedule: POD_JOB, groups: [] });
    expect(got.code).toBe(0);
    expect(got.checked).toContainEqual([POD, 'podcast', `https://${POD}/login?p=1`]);   // that profile, from its own door
    expect(got.created).toEqual([POD_CARD]);
    expect(got.statuses).toEqual(['Today']);                       // the wall, not the create, puts it in Kevin's queue
    expect(got.walls).toEqual([['recNew', POD, 'podcast']]);
    expect(got.outputs[0]).not.toContain('SIGN-IN NEEDED');        // that line would open the main profile's window
    expect(got.outputs[0]).toContain("robot's separate podcast browser profile");
    expect(got.status[POD_KEY]).toMatchObject({ profile: 'podcast', state: 'signed-out', neededBy: ['uploader'] });
    expect(got.status[POD].nothingWaiting).toBe(true);             // the main profile: no job, no task, nothing asked
    expect(got.said.neededByJob).toEqual(['Pods (podcast upload)']);
  });

  it('the main profile being signed in says nothing about the separate one, and a live profile raises nothing', () => {
    const mainLive = run([], { sites: POD_SITES, schedule: POD_JOB, groups: [], liveProfiles: ['default'] });
    expect(mainLive.status[POD].state).toBe('signed-in');
    expect(mainLive.walls).toEqual([['recNew', POD, 'podcast']]);
    const profLive = run([], { sites: POD_SITES, schedule: POD_JOB, groups: [], liveProfiles: ['podcast'] });
    expect(profLive.created).toEqual([]);
    expect(profLive.walls).toEqual([]);
    expect(profLive.status[POD_KEY].state).toBe('signed-in');
  });

  it('once per lapse on the profile: its own open card, or any wall on that profile, is the ask; a main-profile card is not', () => {
    const own = run([], { sites: POD_SITES, schedule: POD_JOB, groups: [{ host: POD, profile: 'podcast', tasks: [{ id: 'recOwn', name: POD_CARD }] }] });
    expect(own.created).toEqual([]);
    expect(own.status[POD_KEY].task).toBe('already waiting');
    const wall = run([], { sites: POD_SITES, schedule: POD_JOB, groups: [{ host: POD, profile: 'podcast', tasks: [{ id: 'recWork', name: 'Upload the episode' }] }] });
    expect(wall.created).toEqual([]);
    expect(wall.status[POD_KEY].task).toBe('already waiting');
    const mainCard = run([], { sites: POD_SITES, schedule: POD_JOB, groups: [{ host: POD, tasks: [{ id: 'recMain', name: 'SIGN-IN: Pods session lapsed' }] }] });
    expect(mainCard.created).toEqual([POD_CARD]);
  });

  it('the "Kevin tried" rule reads that profile only', () => {
    const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
    const tried = run([login(ago(1), POD, 'podcast')], { sites: POD_SITES, schedule: POD_JOB, groups: [], readAt: ago(0.5) });
    expect(tried.created).toEqual([]);
    expect(tried.status[POD_KEY].kevinTried).toBe(true);
    // His window on the MAIN profile is no try at the separate one.
    const other = run([login(ago(1), POD)], { sites: POD_SITES, schedule: POD_JOB, groups: [], readAt: ago(0.5) });
    expect(other.created).toEqual([POD_CARD]);
  });

  it('a card whose wall is refused, or a gate that did not create it, fails loudly and walls nothing that is not ours', () => {
    const refused = run([], { sites: POD_SITES, schedule: POD_JOB, groups: [], blockRefused: true });
    expect(refused.code).toBe(1);
    expect(refused.status[POD_KEY].task.error).toMatch(/card recNew was created but its sign-in wall was refused/);
    expect(refused.stderr).toMatch(/ERROR: card recNew was created but its sign-in wall was refused/);
    const folded = run([], { sites: POD_SITES, schedule: POD_JOB, groups: [], gateAction: 'updated' });
    expect(folded.walls).toEqual([]);
    expect(folded.status[POD_KEY].task.error).toMatch(/the task gate did not create the card \(updated\)/);
    // A profile the site does not list is never checked, and fails the run.
    const missing = run([], { sites: POD_SITES, schedule: { uploader: { signins: [{ host: POD, profile: 'other' }] } }, groups: [] });
    expect(missing.code).toBe(1);
    expect(missing.said.jobNeedsUnchecked).toEqual({ [`${POD} (other)`]: ['uploader'] });
    expect(missing.checked.filter(c => c[1] === 'other')).toEqual([]);
  });

  it('his "I can\'t do this" on the profile\'s last card stops the ask for 7 days, then it asks again', () => {
    const ago = (d) => new Date(Date.now() - d * 86400e3).toISOString();
    const said = (at) => [{ at, host: POD, profile: 'podcast', task: 'recOld', why: 'I have no login for that account' }];
    const recent = run([], { sites: POD_SITES, schedule: POD_JOB, groups: [], declined: said(ago(2)) });
    expect(recent.created).toEqual([]);
    expect(recent.status[POD_KEY].kevinDeclined).toBe(true);
    expect(recent.status[POD_KEY].task).toMatch(/^not raised: Kevin said on .* he cannot sign in: I have no login for that account$/);
    expect(run([], { sites: POD_SITES, schedule: POD_JOB, groups: [], declined: said(ago(8)) }).created).toEqual([POD_CARD]);
    // A "can't" on another profile of the same site is not this one's.
    const other = [{ at: ago(1), host: POD, profile: 'elsewhere', task: 'recX', why: 'no' }];
    expect(run([], { sites: POD_SITES, schedule: POD_JOB, groups: [], declined: other }).created).toEqual([POD_CARD]);
  });

  it('a card the gate half-made (exit 4) fails the run and is named, never left quietly', () => {
    const got = run([], { sites: POD_SITES, schedule: POD_JOB, groups: [], incomplete: true });
    expect(got.code).toBe(1);
    expect(got.walls).toEqual([]);
    expect(got.stderr).toMatch(/ERROR: card recNew was created but incomplete/);
  });

  it('card_host files a card exactly where signin-waiting files it, through the real card text and agent-dispatch.py\'s own rule', () => {
    // The builtin list (no sites.json), plus an invented site whose sign-in page sits on a sub-domain of
    // another login site that has no entry of its own: signin-waiting takes the longest parent entry.
    const builtin = JSON.parse(execFileSync('node', [join(SCRIPTS, 'agent-browser.js'), 'sites'], {
      encoding: 'utf8', env: { ...process.env, AGENT_BROWSER_SITES_FILE: join(tmpdir(), 'od-no-sites-file.json') } }));
    const sites = { ...builtin,
      'portal.example-cover.co.uk': { label: 'Example Cover portal', login: true, loginUrl: 'https://auth.example-cover.co.uk/login' },
      'example-cover.co.uk': { label: 'Example Cover', login: true, loginUrl: 'https://www.example-cover.co.uk/account' },
      'www.example-cover.co.uk': { label: 'Example Cover (www)', login: true, loginUrl: 'https://www.example-cover.co.uk/account' } };
    const got = py(`
from datetime import datetime
ka = load('ka', 'session-keepalive.py')
spec = importlib.util.spec_from_file_location('ad', os.path.join(${JSON.stringify(SCRIPTS)}, 'agent-dispatch.py'))
ad = importlib.util.module_from_spec(spec); spec.loader.exec_module(ad)
sites = arg['sites']
out = {}
for host, entry in sorted(ka.keepalive_sites(sites).items()):
    card = ka.signin_task_fields(host, entry, datetime(2026, 11, 18, 6, 40), [], ['a-job'])[ka.F['agentOutput']]
    m = ad.parse_signin_line(card)
    out[host] = [ka.card_host(host, entry, sites), ad.signin_site_for(m['site'], m['url'], sites) if m else None]
print('---JSON---'); print(json.dumps(out))`, { sites });
    expect(Object.keys(got).length).toBeGreaterThan(10);                     // control: the real list was walked
    for (const [host, [mine, theirs]] of Object.entries(got)) expect([host, mine]).toEqual([host, theirs]);
    expect(got['portal.example-cover.co.uk'][0]).toBe('www.example-cover.co.uk');
    expect(got['studio.youtube.com'][0]).toBe('studio.youtube.com');
    expect(got['www.facebook.com'][0]).toBe('www.facebook.com');
  });

  it('a site a job uses still follows the "did not hold" and "Kevin tried" rules unchanged', () => {
    // EDF did not stay signed in after his last two sign-ins: no card, even though a job uses it.
    const held = run(BEFORE, { groups: [], schedule: { publisher: { cron: '15 7-20 * * *', signins: [EDF, TCB] } } });
    expect(held.created).toEqual(['SIGN-IN: TopCashback session lapsed']);
    expect(held.status[EDF].notHolding).toBe(true);
    expect(held.status[EDF].neededBy).toEqual(['publisher']);
    // His own window an hour ago and a signed-out read since: asking again cannot help.
    const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
    const tried = run([...ONE_SIGNIN, login(ago(1), TCB)], { groups: [], schedule: JOB, readAt: ago(0.5) });
    expect(tried.created).toEqual([]);
    expect(tried.status[TCB].kevinTried).toBe(true);
  });

  it('a job switched off uses nothing', () => {
    const off = run(ONE_SIGNIN, { groups: [], schedule: { publisher: { ...JOB.publisher, enabled: false } } });
    expect(off.created).toEqual([]);
    expect(off.status[TCB].nothingWaiting).toBe(true);
  });

  it('a job sign-in the run does not check, or a schedule it cannot read, fails the run and says so; every site is still checked', () => {
    const offList = run(ONE_SIGNIN, { groups: [], schedule: { publisher: { cron: '15 7-20 * * *', signins: [TCB, 'www.facebook.com'] } } });
    expect(offList.code).toBe(1);
    expect(offList.created).toEqual(['SIGN-IN: TopCashback session lapsed']);
    expect(offList.said.jobNeedsUnchecked).toEqual({ 'www.facebook.com': ['publisher'] });
    expect(offList.stderr).toMatch(/ERROR: a scheduled job uses a sign-in this run does not check.*www\.facebook\.com \(publisher\)/);
    const unreadable = run(ONE_SIGNIN, { schedule: '{ not json' });
    expect(unreadable.code).toBe(1);
    expect(unreadable.report.jobNeedsError).toMatch(/Expecting property name/);
    expect(unreadable.stderr).toMatch(/ERROR: scripts\/job-schedule\.json could not be read/);
    // The run went on: a task waiting on a site still raises its card.
    expect(unreadable.created).toEqual(['SIGN-IN: EDF Energy session lapsed', 'SIGN-IN: TopCashback session lapsed']);
    // One job's malformed list is that job's alone: the other job's site is still asked for.
    const oneBad = run(ONE_SIGNIN, { groups: [], schedule: { broken: { cron: '0 9 * * *', signins: EDF }, publisher: JOB.publisher } });
    expect(oneBad.code).toBe(1);
    expect(oneBad.created).toEqual(['SIGN-IN: TopCashback session lapsed']);
    expect(oneBad.said.jobNeedsProblems).toHaveLength(1);
    expect(oneBad.said.jobNeedsProblems[0]).toMatch(/^broken: signins must be a list of hosts/);
    expect(oneBad.stderr).toMatch(/ERROR: scripts\/job-schedule\.json has a job whose sign-ins could not be read/);
  });

  it('the real schedule: every sign-in a job lists is a site the keep-alive checks on any Mac, and the publisher lists Studio and Facebook', () => {
    // The builtin list only (no sites.json), as a fresh Mac would read it, so the need never rests on a local file.
    const sites = JSON.parse(execFileSync('node', [join(SCRIPTS, 'agent-browser.js'), 'sites'], {
      encoding: 'utf8', env: { ...process.env, AGENT_BROWSER_SITES_FILE: join(tmpdir(), 'od-no-sites-file.json') } }));
    // Every job's list as written, switched on or not, so parking a job never hides a bad host.
    const schedule = JSON.parse(readFileSync(join(SCRIPTS, 'job-schedule.json'), 'utf8'));
    const declared = Object.entries(schedule).filter(([k, v]) => !k.startsWith('_') && v && v.signins);
    const got = py(`
ka = load('ka', 'session-keepalive.py')
items = [i for cfg in arg['declared'] for i in cfg]
bad = [i for i in items if not (isinstance(i, str) and i in ka.keepalive_sites(arg['sites'])
                                or isinstance(i, dict) and ka.profile_entry(arg['sites'], i['host'], i['profile']))]
print('---JSON---'); print(json.dumps({'parsed': ka.job_signins(), 'bad': bad, 'n': len(items)}))`,
    { sites, declared: declared.map(([, cfg]) => cfg.signins) });
    expect(declared.length).toBeGreaterThan(0);                               // control: there are declarations to check
    expect(got.n).toBeGreaterThan(2);
    expect(got.parsed[1]).toEqual([]);                                        // every list reads
    expect(got.bad).toEqual([]);                                              // and every sign-in is one the keep-alive checks
    const publisher = schedule['content-engine-publish'].signins;
    expect(publisher).toContain('studio.youtube.com');
    expect(publisher).toContain('www.facebook.com');
    // The podcast upload runs on the robot's separate `spotify` profile: listed as that profile, never
    // as the main profile's Spotify, whose card would open a window that never reaches the job.
    expect(publisher).toContainEqual({ host: 'creators.spotify.com', profile: 'spotify' });
    expect(publisher).not.toContain('creators.spotify.com');
  });

  it('a waiting read that fails raises nothing and says NOT CHECKED, never a quiet board', () => {
    const got = run(ONE_SIGNIN, { waitingBroken: true });
    expect(got.created).toEqual([]);
    expect(got.status[TCB].task.error).toMatch(/signin-waiting failed/);
    expect(got.said.notChecked).toEqual(['EDF Energy', 'TopCashback']);
    expect(got.said.nothingWaiting).toEqual([]);
  });

  it('the reason names his sign-ins by the London day, and all four for a site that has held', () => {
    const note = (events) => py(`
ka = load('ka', 'session-keepalive.py')
print('---JSON---'); print(json.dumps(ka.not_holding_note(arg['host'], {'loginUrl': 'https://' + arg['host'] + '/'}, arg['events'])))`, { events, host: EDF });
    // 23:10 UTC on 29 Sep is 00:10 on 30 Sep in London.
    expect(note([login('2026-09-29T23:10:00Z', EDF), ...EDF_LINES.slice(2)]))
      .toBe('not raised: signed out again after the sign-ins of 30 Sep and 1 Oct');
    const again = (day) => [login(`2026-09-${day}T08:00:00Z`, EDF), out(`2026-09-${day + 1}T05:40:00Z`, EDF)];
    expect(note([login('2026-09-01T08:00:00Z', EDF), ...daily(EDF, '2026-09-02T05:40:00Z', 5), out('2026-09-18T05:40:00Z', EDF),
      ...again(18), ...again(19), ...again(20), ...again(21)]))
      .toBe('not raised: signed out again after the sign-ins of 18 Sep, 19 Sep, 20 Sep and 21 Sep');
    expect(note(EDF_LINES.slice(3))).toBe('');
  });
});

describe('the Robot sign-ins panel row (estate-status.py)', () => {
  const payload = (history, ledger) => py(`
from datetime import datetime, timezone
es = load('es', 'estate-status.py')
src = {'targets': [{'label': 'EDF Energy', 'host': 'www.edfenergy.com', 'url': 'https://www.edfenergy.com/myaccount/login', 'profile': 'default'}],
       'sites': {'www.edfenergy.com': {'login': True, 'loginUrl': 'https://www.edfenergy.com/myaccount/login'}},
       'keepalive': {}, 'ledger': arg['ledger'], 'signinHistory': arg['history'], 'readings': [], 'accounts': []}
now = datetime(2026, 10, 2, 6, 0, tzinfo=timezone.utc)
print('---JSON---'); print(json.dumps({'line': es.signin_payload(now, src)['lines'][0], 'detail': es.robot_signins_row(now, src)['detail']}))`,
  { history, ledger });

  it('a separate profile\'s line shows the robot\'s own check on that profile, never "not checked yet" (18 Nov 2026)', () => {
    const POD = 'creators.example-pods.co.uk';
    const line = (ledger) => py(`
from datetime import datetime, timezone
es = load('es', 'estate-status.py')
src = {'targets': [{'label': 'Pods (podcast upload)', 'host': ${JSON.stringify(POD)}, 'url': 'https://${POD}/login', 'profile': 'podcast'}],
       'sites': {${JSON.stringify(POD)}: {'login': True, 'loginUrl': 'https://${POD}/login'}},
       'keepalive': {}, 'ledger': arg['ledger'], 'signinHistory': arg['ledger'], 'readings': [], 'accounts': []}
now = datetime(2026, 11, 18, 7, 0, tzinfo=timezone.utc)
print('---JSON---'); print(json.dumps(es.signin_payload(now, src)['lines'][0]))`, { ledger });
    const read = (at, profile, signedIn) => ({ at, cmd: 'session', site: POD, url: `https://${POD}/login`, signedIn, botCheck: false, profile });
    expect(line([read('2026-11-18T06:41:00Z', 'podcast', false)])).toMatchObject({ state: 'signed-out', how: 'robot check' });
    expect(line([read('2026-11-18T06:41:00Z', 'podcast', true)])).toMatchObject({ state: 'signed-in', how: 'robot check' });
    // A check on the main profile is not this profile's.
    expect(line([read('2026-11-18T06:41:00Z', 'default', true)])).toMatchObject({ state: 'unchecked' });
  });

  it('EDF reads "sign in when needed" with the reason, never a red Signed out', () => {
    const got = payload(EDF_LINES, EDF_LINES);
    expect(got.line.state).toBe('on-demand');
    expect(got.line.how).toBe('did not stay signed in');
    expect(got.line.at).toBe('2026-10-02T05:40:30.000Z');
    expect(got.detail).toBe('1 sign-ins: 0 signed in, 0 signed out, 1 sign in when needed.');
  });

  it('after ONE sign-in that did not hold it is still Signed out, with its button', () => {
    expect(payload(EDF_LINES.slice(3), EDF_LINES.slice(3)).line.state).toBe('signed-out');
  });

  it('with no history read it is Signed out: a missing read never quietens the panel', () => {
    expect(payload(null, EDF_LINES).line.state).toBe('signed-out');
  });

  it('his sign-in after the last look reads "you signed in", and a signed-in look reads signed in, whatever came before', () => {
    const mine = [...EDF_LINES, login('2026-10-02T05:50:00Z', EDF)];
    expect(payload(mine, mine).line.state).toBe('you-signed-in');
    const live = [...mine, seen('2026-10-02T05:55:00Z', EDF)];
    expect(payload(live, live).line.state).toBe('signed-in');
  });

  it('load_signin_sources hands the rule the WHOLE ledger: sign-ins older than the 2 MB tail still count', () => {
    const dir = mkdtempSync(join(tmpdir(), 'od-estate-signins-'));
    const ledger = join(dir, 'runs.jsonl');
    const pad = 'x'.repeat(400);
    const noise = Array.from({ length: 6000 }, (_, i) => JSON.stringify({ at: '2026-10-01T10:00:00Z', cmd: 'read', url: `https://www.amazon.co.uk/o?i=${i}&p=${pad}`, profile: 'default' }));
    writeFileSync(ledger, [...EDF_LINES.slice(0, 4).map(e => JSON.stringify(e)), ...noise, JSON.stringify(EDF_LINES[4])].join('\n') + '\n');
    const got = py(`
from datetime import datetime, timezone
import types
es = load('es', 'estate-status.py')
es.BROWSER_LEDGER = arg['ledger']
es.KEEPALIVE_STATUS = arg['ledger'] + '.none'; es.UTILITA_READINGS = arg['ledger'] + '.none'; es.UTILITA_ACCOUNTS = arg['ledger'] + '.none'
sites = {'www.edfenergy.com': {'label': 'EDF Energy', 'login': True, 'loginUrl': 'https://www.edfenergy.com/myaccount/login'}}
es._browser = lambda *a: types.SimpleNamespace(stderr='', stdout=json.dumps(sites) if a[0] == 'sites'
    else 'EDF Energy | www.edfenergy.com | https://www.edfenergy.com/myaccount/login | default\\n')
src = es.load_signin_sources()
line = es.signin_payload(datetime(2026, 10, 2, 6, 0, tzinfo=timezone.utc), src)['lines'][0]
print('---JSON---'); print(json.dumps({'size': os.path.getsize(arg['ledger']), 'tail': es.LEDGER_TAIL_BYTES,
  'loginsInTail': sum(1 for e in src['ledger'] if e.get('cmd') == 'login'), 'history': len(src['signinHistory']), 'state': line['state']}))`, { ledger });
    expect(got.size).toBeGreaterThan(got.tail);
    expect(got.loginsInTail).toBe(0);
    expect(got.history).toBe(5);
    expect(got.state).toBe('on-demand');
  });

  // Drift only: the wording itself is tested on the page, in tests/sync-invariants/robot-signins-panel.spec.js.
  it('the page matches on the same reason string the script writes', () => {
    const why = py(`print('---JSON---'); print(json.dumps(sh.WHY))`);
    expect(readFileSync(join(ROOT, 'os', 'agents', 'index.html'), 'utf8')).toContain(`ln.how === '${why}'`);
    expect(readFileSync(join(ROOT, 'tests', 'sync-invariants', 'robot-signins-panel.spec.js'), 'utf8')).toContain(`how: '${why}'`);
  });
});

// Kevin, 8 Oct 2026: "every time I add it or every time I try and sign in, it doesn't disappear.
// It just keeps asking." These two read his own try off the ledger, so the blocker sweep sends
// such a wall back to its agent and `block` refuses to raise it again. Shaped from the 7 and 8 Oct
// ledger (a portal whose every check after his window still landed on its login page); hosts and
// times are invented.
describe("his own try that did not get the robot in", () => {
  const PORTAL = 'portal.example-broker.co.uk';
  it('a window on the site, then a signed-out read and no signed-in read since, is a failed try', () => {
    const r = py(`
ev = arg["ev"]
print("---JSON---" + json.dumps({
  "failed": sh.kevin_signin_failed(ev, {arg["host"]}, "2026-10-06T00:00:00Z"),
  "before": sh.kevin_signin_failed(ev, {arg["host"]}, "2026-10-08T12:00:00Z"),
  "later_in": sh.kevin_signin_failed(ev + [arg["inn"]], {arg["host"]}, "2026-10-06T00:00:00Z"),
  "no_read": sh.kevin_signin_failed(ev[:2], {arg["host"]}, "2026-10-06T00:00:00Z"),
  "other": sh.kevin_signin_failed(ev, {"another.example.com"}, "2026-10-06T00:00:00Z"),
  "child_read": sh.kevin_signin_failed(arg["child"], {arg["host"]}, "2026-10-06T00:00:00Z"),
  "next_morning": sh.kevin_signin_failed(arg["late"], {arg["host"]}, "2026-10-06T00:00:00Z")}))`, {
      host: PORTAL,
      ev: [out('2026-10-07T05:43:00.000Z', PORTAL), login('2026-10-07T10:52:00.000Z', PORTAL),
           out('2026-10-07T10:53:00.000Z', PORTAL), login('2026-10-08T11:59:13.000Z', PORTAL),
           out('2026-10-08T11:59:42.000Z', PORTAL)],
      inn: seen('2026-10-08T13:00:00.000Z', PORTAL),
      // A read of a different address under it says nothing about this one.
      child: [login('2026-10-08T11:59:13.000Z', PORTAL), out('2026-10-08T12:10:00.000Z', 'www.' + PORTAL)],
      // A sign-in that may have worked and expired overnight is not a failed try (review, 8 Oct 2026).
      late: [login('2026-10-06T12:11:00.000Z', PORTAL), out('2026-10-07T05:43:00.000Z', PORTAL)],
    });
    // His newest window, and the first signed-out read after it.
    expect(r.failed).toEqual(['2026-10-08T11:59:13.000Z', '2026-10-08T11:59:42.000Z', PORTAL]);
    expect(r.before).toBeNull();      // no window after the look-back start
    expect(r.later_in).toBeNull();    // the robot got in after all
    expect(r.no_read).toBeNull();     // nothing read since his window yet
    expect(r.other).toBeNull();
    expect(r.child_read).toBeNull();
    expect(r.next_morning).toBeNull();
  });

  it('a window opened from a blocked robot counts for the address it was opened for, wherever he signed in', () => {
    const r = py(`
ev = arg["ev"]
print("---JSON---" + json.dumps({
  "child": sh.kevin_login_after(ev, {"www.clips.example"}, "2026-10-06T00:00:00Z"),
  "wall": sh.kevin_login_after(ev, {"cover.example"}, "2026-10-06T00:00:00Z"),
  "own": sh.kevin_login_after(ev, {"clips.example"}, "2026-10-06T00:00:00Z")}))`, {
      ev: [login('2026-10-07T10:51:00.000Z', 'clips.example'),
           { ...login('2026-10-08T12:04:00.000Z', 'quotes.cover-insurer.example'), forWall: 'cover.example' }],
    });
    // Exact hosts only (review, 8 Oct 2026): a parent and its www. site are separate sign-ins.
    expect(r.child).toBeNull();                                        // tiktok.com is not www.tiktok.com
    expect(r.wall).toEqual(['2026-10-08T12:04:00.000Z', 'quotes.cover-insurer.example']);
    expect(r.own).toEqual(['2026-10-07T10:51:00.000Z', 'clips.example']);
  });
});
