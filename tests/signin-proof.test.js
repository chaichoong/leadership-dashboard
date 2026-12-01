// A sign-in is shown as signed in only when the check could have said otherwise (Kevin, 1 Dec 2026:
// "some of it might be guesswork"). Run in a browser that had never signed in anywhere, 20 of the 23
// checks that read "signed in" that morning read signed in there too. Hosts and dates are invented.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = join(ROOT, 'scripts');
const root = mkdtempSync(join(tmpdir(), 'signin-proof-'));
process.env.AGENT_BROWSER_PROFILE_ROOT = root;
process.env.AGENT_BROWSER_LEDGER = join(root, 'ledger.jsonl');
const ab = createRequire(import.meta.url)('../scripts/agent-browser.js');

function py(body, arg) {
  const script = `
import importlib.util, json, os, sys
from datetime import datetime, timezone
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

describe('the empty-browser control', () => {
  const E = { login: true, loginUrl: 'https://a.test/' };
  const at = Date.UTC(2026, 11, 1);
  it('reads the same: the verdict is unproven, and the browser is asked once a fortnight', () => {
    let runs = 0;
    const run = () => { runs++; return { reads: 'in' }; };
    expect(ab.controlUnproven('a.test', E, E.loginUrl, run, at)).toMatch(/proves nothing/);
    expect(ab.controlUnproven('a.test', E, E.loginUrl, run, at + 86400000)).toMatch(/proves nothing/);
    expect(runs).toBe(1);
    ab.controlUnproven('a.test', E, E.loginUrl, run, at + 15 * 86400000);
    expect(runs).toBe(2);
  });
  it('a changed check asks again', () => {
    let runs = 0;
    const run = () => { runs++; return { reads: 'out' }; };
    expect(ab.controlUnproven('b.test', E, 'https://b.test/', run, at)).toBe('');
    expect(ab.controlUnproven('b.test', { ...E, signedInText: ['My account'] }, 'https://b.test/', run, at)).toBe('');
    expect(ab.controlUnproven('b.test', E, 'https://b.test/account', run, at)).toBe('');
    expect(runs).toBe(3);
  });
  it('signed out or a bot check in the empty browser is a difference, so the verdict stands', () => {
    expect(ab.controlUnproven('c.test', E, 'https://c.test/', () => ({ reads: 'out' }), at)).toBe('');
    expect(ab.controlUnproven('d.test', E, 'https://d.test/', () => ({ reads: 'bot-check' }), at)).toBe('');
  });
  it('a control that cannot run is never read as proof, and is not remembered', () => {
    expect(ab.controlUnproven('e.test', E, 'https://e.test/', () => ({ error: 'no browser' }), at)).toMatch(/could not be run/);
    expect(ab.storedControl('e.test', E, 'https://e.test/', at)).toBeNull();
    expect(ab.controlUnproven('e.test', E, 'https://e.test/', () => ({ reads: 'out' }), at)).toBe('');
  });
});

describe('pages that were read as signed in on 1 Dec 2026', () => {
  it.each([
    ['https://shop.test/logon/', '', ''],
    ['https://biz.test/business/loginpage/?next=x', '', ''],
    ['https://cover.test/Container.aspx?CurrentStep=TimedOut', 'Want to talk to us?', 'Session timed out'],
  ])('%s is a door', (url, text, title) => {
    expect(ab.sessionVerdict(url, 0, text, title).signedIn).toBe(false);
  });
  it.each([
    ['403 ERROR The request could not be satisfied. Request blocked. We can not connect to the server'],
    ['Sorry, you have been blocked You are unable to access shop.test'],
    ['Verify it’s you Our systems have detected unusual traffic from your computer network.'],
  ])('a refusal is a bot check: %s', (text) => {
    expect(ab.sessionVerdict('https://shop.test/account/', 0, text, '')).toMatchObject({ signedIn: false, botCheck: true });
  });
  it.each([
    ['https://app.test/organisation/1/dashboard', 'Letters Verify your address', 'Dashboard'],
    ['https://app.test/help/session-timed-out', 'What to do when your session has timed out', 'Help'],
    ['https://app.test/blog/catalogon', '', 'Catalogue'],
  ])('%s is still signed in', (url, text, title) => {
    expect(ab.sessionVerdict(url, 0, text, title)).toMatchObject({ signedIn: true, botCheck: false });
  });
});

describe('who believes an unproven verdict: nobody', () => {
  const U = { signedIn: true, unproven: 'an empty browser reads the same' };
  it('the keep-alive calls it unproven, never signed in or out', () => {
    expect(py(`m = load('ka','session-keepalive.py'); print('---JSON---'); print(json.dumps([m.session_state(x) for x in arg]))`,
      [U, { signedIn: true }, { signedIn: false }, { signedIn: true, unproven: 'x', botCheck: true }]))
      .toEqual(['unproven', 'signed-in', 'signed-out', 'bot-check']);
  });
  it('the hold rule counts it neither way', () => {
    expect(py(`print('---JSON---'); print(json.dumps([sh._read(x) for x in arg]))`, [U, { signedIn: true }])).toEqual([null, 'in']);
  });
  it('the sign-in gate, the blocker sweep and the app do not act on it', () => {
    const r = py(`
m = load('ad','agent-dispatch.py')
sites = {'a.test': {'login': True, 'loginUrl': 'https://a.test/', 'label': 'A'}}
out = "SIGN-IN NEEDED: A (https://a.test/)\\n\\nneeds it"
led = os.path.join(arg['dir'], 'l.jsonl')
def put(**k):
    open(led,'w').write(json.dumps(dict({'at': datetime.now(timezone.utc).isoformat(), 'cmd':'session','site':'a.test','profile':'default'}, **k))+'\\n')
m.BROWSER_LEDGER = led
b = {'kind':'SIGN-IN','subject':'a.test','since':'2026-01-01T00:00:00Z','profile':'','finding':''}
put(signedIn=True); proven = m.blocker_clear_reason(b, sites, {})
put(signedIn=True, unproven='x'); unproven = m.blocker_clear_reason(b, sites, {})
print('---JSON---'); print(json.dumps([
  bool(m.signin_verify_line(out, sites, lambda h: {'signedIn': True, 'url':'u','at':'t'})[0]),
  bool(m.signin_verify_line(out, sites, lambda h: {'signedIn': True, 'unproven':'x','url':'u','at':'t'})[0]),
  bool(proven), bool(unproven)]))`, { dir: root });
    expect(r).toEqual([true, false, true, false]);
  });
  it('the panel shows it as cannot tell', () => {
    const r = py(`
m = load('es','estate-status.py')
now = datetime(2026,12,2,8,0,tzinfo=timezone.utc)
t = [{'label':'A','host':'a.test','url':'https://a.test/','profile':'default'}]
src = {'targets':t,'sites':{'a.test':{'login':True,'loginUrl':'https://a.test/'}},'keepalive':{'at':'2026-12-02T06:40:00+00:00','sites':{'a.test':{'state':'unproven'}}}}
row = m.robot_signins_row(now, src)
src2 = {**src, 'keepalive':{}, 'ledger':[{'at':'2026-12-02T07:00:00Z','cmd':'session','site':'a.test','signedIn':True,'unproven':'x'}]}
print('---JSON---'); print(json.dumps([json.loads(row['payload'])['lines'][0]['state'], row['detail'], json.loads(m.robot_signins_row(now, src2)['payload'])['lines'][0]['state']]))`, {});
    expect(r[0]).toBe('unproven');
    expect(r[1]).toContain('0 signed in');
    expect(r[1]).toContain('1 cannot be told from the page');
    expect(r[2]).toBe('unproven');
  });
});

describe('a loss across many sites at once', () => {
  const day = (ins, outs = []) => Object.fromEntries([...ins.map(k => [k, { state: 'signed-in' }]), ...outs.map(k => [k, { state: 'signed-out' }])]);
  const loss = (before, after) => py(`m = load('ka','session-keepalive.py'); print('---JSON---'); print(json.dumps(m.mass_loss(arg['b'], arg['a'])))`, { b: before, a: after });
  const names = Array.from({ length: 35 }, (_, i) => `s${i}.test`);
  it('23 to 24 Nov 2026: 14 of 35 went overnight', () => {
    expect(loss(day(names), day(names.slice(14), names.slice(0, 14)))).toHaveLength(14);
  });
  it('one or two sites signing the robot out is ordinary', () => {
    expect(loss(day(names), day(names.slice(2), names.slice(0, 2)))).toEqual([]);
    expect(loss(day(['a', 'b']), day([], ['a', 'b']))).toEqual([]);
  });
  it('three of three is a loss, and three of thirty-five is not', () => {
    expect(loss(day(['a', 'b', 'c']), day([], ['a', 'b', 'c']))).toEqual(['a', 'b', 'c']);
    expect(loss(day(names), day(names.slice(3), names.slice(0, 3)))).toEqual([]);
  });
  it('a site that became unproven or stopped by a bot check was not lost', () => {
    expect(loss(day(['a', 'b', 'c']), { a: { state: 'unproven' }, b: { state: 'bot-check' }, c: { state: 'unknown' } })).toEqual([]);
  });
  it('no report to compare with says nothing', () => { expect(loss(null, day([], ['a', 'b', 'c']))).toEqual([]); });
  it('the store lines since the last check are read, and only those', () => {
    const f = join(root, 'store.jsonl');
    writeFileSync(f, ['{"at":"2026-12-01T05:00:00Z","cmd":"store-restored","profile":"default"}',
      '{"at":"2026-12-01T09:00:00Z","cmd":"store-restored","profile":"default","restored":20}',
      '{"at":"2026-12-01T10:00:00Z","cmd":"read","url":"https://x.test/\\"store-"}'].join('\n'));
    expect(py(`m = load('ka','session-keepalive.py'); print('---JSON---'); print(json.dumps([e['restored'] for e in m.store_faults('2026-12-01T06:40:00+00:00', arg)]))`, f)).toEqual([20]);
  });
});

describe('sign-ins we deleted ourselves, 24 to 29 Nov 2026', () => {
  const S = 'studio.test';
  const login = (at) => ({ at, cmd: 'login', host: S, profile: 'default' });
  const read = (at, signedIn) => ({ at, cmd: 'session', site: S, signedIn, signinPage: !signedIn, botCheck: false, profile: 'default' });
  const four = (days) => days.flatMap(d => [login(`${d}T14:00:00Z`), read(new Date(Date.parse(`${d}T06:40:00Z`) + 86400000).toISOString(), false)]);
  const held = [login('2026-10-10T08:00:00Z'), read('2026-10-12T06:40:00Z', true), read('2026-10-13T06:40:00Z', false)];
  const unheld = (ev) => py(`print('---JSON---'); print(json.dumps(len(sh.unheld_signins(arg, '${S}'))))`, ev);
  it('do not stop the ask', () => { expect(unheld([...held, ...four(['2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27'])])).toBe(0); });
  it('the same four outside that time still do', () => { expect(unheld([...held, ...four(['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'])])).toBe(4); });
  it('the edges: the last second inside is excused, the next is not', () => {
    const r = py(`print('---JSON---'); print(json.dumps([sh._wiped(sh._at(x)) for x in arg]))`,
      ['2026-11-24T00:16:59Z', '2026-11-24T00:17:00Z', '2026-11-29T12:23:33Z', '2026-11-29T12:23:34Z']);
    expect(r).toEqual([false, true, true, false]);
  });
  it('his own try inside it is not held against him', () => {
    const fail = (a, b) => py(`print('---JSON---'); print(json.dumps(bool(sh.kevin_signin_failed(arg, {'${S}'}, '2026-11-01T00:00:00Z'))))`, [login(a), read(b, false)]);
    expect(fail('2026-11-27T07:58:00Z', '2026-11-27T08:20:00Z')).toBe(false);
    expect(fail('2026-12-02T07:58:00Z', '2026-12-02T08:20:00Z')).toBe(true);
  });
});

describe('Facebook is looked at once per publishing run', () => {
  it('thirty episodes ask, one look is taken, and a signed-out answer stands for the run', () => {
    const r = py(`
sys.path.insert(0, os.path.join(${JSON.stringify(SCRIPTS)}, 'content-engine'))
import facebook_share as f
n = []
f._look_signed_in = lambda: (n.append(1), False)[1]
got = [f.signed_in() for _ in range(30)]
print('---JSON---'); print(json.dumps([len(n), any(got)]))`, {});
    expect(r).toEqual([1, false]);
  });
  it('the publisher asks through that one door', () => {
    const src = readFileSync(join(SCRIPTS, 'content-engine', 'publish.py'), 'utf8');
    expect(src).toContain('facebook_share.signed_in()');
    expect(src).not.toContain('_look_signed_in');
  });
});
