// A sign-in is shown as signed in only when the check could have said otherwise (Kevin, 1 Dec 2026:
// "some of it might be guesswork"). Run in a browser that had never signed in anywhere, 20 of the 23
// checks that read "signed in" that morning read signed in there too. Hosts and dates are invented.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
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
  it('signed out in the empty browser is a difference, so the verdict stands', () => {
    expect(ab.controlUnproven('c.test', E, 'https://c.test/', () => ({ reads: 'out' }), at)).toBe('');
  });
  it('a control that saw nothing is never read as proof, and is not remembered', () => {
    expect(ab.controlUnproven('e.test', E, 'https://e.test/', () => ({ error: 'no browser' }), at)).toMatch(/proved nothing/);
    expect(ab.storedControl('e.test', E, 'https://e.test/', at)).toBeNull();
    expect(ab.controlUnproven('e.test', E, 'https://e.test/', () => ({ reads: 'out' }), at)).toBe('');
  });
  it('a caller that may not wait uses an old answer rather than believe the page', () => {
    ab.controlUnproven('g.test', E, 'https://g.test/', () => ({ reads: 'in' }), at);
    expect(ab.controlUnproven('g.test', E, 'https://g.test/', null, at + 60 * 86400000)).toMatch(/proves nothing/);
    expect(ab.controlUnproven('g.test', { ...E, doorUrls: ['g.test/x'] }, 'https://g.test/', null, at)).toBe('');
  });
  it('a caller that may not wait runs no browser and, with nothing on file, behaves as before', () => {
    expect(ab.controlUnproven('f.test', E, 'https://f.test/', null, at)).toBe('');
    ab.controlUnproven('f.test', E, 'https://f.test/', () => ({ reads: 'in' }), at);
    expect(ab.controlUnproven('f.test', E, 'https://f.test/', null, at)).toMatch(/proves nothing/);
  });
});

// The real command and the real Chrome, against a server in this process. allowed names end .test.
describe('the whole way through, in a real browser', () => {
  let server, port, hits, fail, t;
  const page = (body) => `<!doctype html><title>Practice</title><body>${body}</body>`;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const has = /sid=/.test(req.headers.cookie || '');
      hits.push(`${has ? 'cookie' : 'empty'} ${req.url}`);
      if (req.url === '/set') { res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=1; Max-Age=999999' }); return res.end(page('set')); }
      if (req.url === '/bot' && !has) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page('Verify you are human')); }
      if (req.url === '/missing') { res.writeHead(404, { 'content-type': 'text/html' }); return res.end(page('My account')); }
      if (req.url === '/account') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page(has ? 'My account' : '<input type="password">')); }
      if (req.url === '/challenge' && !hits.includes('passed')) { hits.push('passed'); res.writeHead(403, { 'content-type': 'text/html' }); return res.end(page('One moment<script>setTimeout(()=>location.reload(),300)</script>')); }
      if (req.url === '/broken' || (fail && !has)) { res.writeHead(502, { 'content-type': 'text/html' }); return res.end(page('Bad gateway')); }
      res.writeHead(200, { 'content-type': 'text/html' }); res.end(page('Welcome'));
    });
    await new Promise(ok => server.listen(0, '127.0.0.1', ok));
    port = server.address().port;
  });
  afterAll(() => server.close());
  beforeEach(() => {
    hits = []; fail = false;
    const h = mkdtempSync(join(tmpdir(), 'signin-e2e-'));
    const site = (path) => ({ label: 'Practice', login: true, loginUrl: `http://acct.test:${port}${path}` });
    t = { root: join(h, 'profiles'), sites: join(h, 'sites.json'), ledger: join(h, 'ledger.jsonl') };
    writeFileSync(t.sites, JSON.stringify({ 'acct.test': site('/account'), 'front.test': { ...site('/front'), loginUrl: `http://front.test:${port}/front` },
      'chal.test': { ...site('/'), loginUrl: `http://chal.test:${port}/challenge` }, 'err.test': { ...site('/'), loginUrl: `http://err.test:${port}/broken` },
      'bot.test': { ...site('/'), loginUrl: `http://bot.test:${port}/bot` }, 'gone.test': { ...site('/'), loginUrl: `http://gone.test:${port}/missing` },
      'words.test': { ...site('/'), loginUrl: `http://words.test:${port}/account`, signedInText: ['My account'] } }));
  });
  const run = (args, extra = {}) => new Promise((ok) => {
    const c = spawn(process.execPath, [join(SCRIPTS, 'agent-browser.js'), ...args], { stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, AGENT_BROWSER_PROFILE_ROOT: t.root, AGENT_BROWSER_SITES_FILE: t.sites, AGENT_BROWSER_LEDGER: t.ledger,
        AGENT_BROWSER_TEST_RESOLVER: ['acct', 'front', 'chal', 'err', 'bot', 'gone', 'words'].map(x => `${x}.test=127.0.0.1`).join(','), ...extra } });
    let out = '', err = '';
    c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { err += d; });
    c.on('exit', (code) => { let j = null; try { j = JSON.parse(out); } catch { j = null; } ok({ code, err, j,
      ledger: existsSync(t.ledger) ? readFileSync(t.ledger, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [] }); });
  });
  const url = (p) => `http://acct.test:${port}${p}`;

  it('a page only an account sees is proved, a page anyone sees is not, and the control carries no cookie', async () => {
    await run(['read', '--url', url('/set')]);
    hits.length = 0;
    const acct = await run(['session', '--site', 'acct.test', '--control']);
    expect(acct.j, acct.err).toMatchObject({ signedIn: true });
    expect(acct.j.unproven).toBeUndefined();
    expect(hits).toContain('cookie /account');
    expect(hits).toContain('empty /account');
    const front = await run(['session', '--site', 'front.test', '--control']);
    expect(front.j.unproven).toMatch(/proves nothing/);
    expect(front.j.cannotTell).toBe(true);
    expect(front.ledger.at(-1)).toMatchObject({ cmd: 'session', site: 'front.test', signedIn: true, unproven: front.j.unproven });
    expect(readdirSync(t.root).sort()).toEqual(['.spare', 'controls.json', 'default']);
  }, 90000);
  it('a site that must show its account page is proved by the empty browser not showing it', async () => {
    await run(['read', '--url', `http://words.test:${port}/set`]);
    const r = await run(['session', '--site', 'words.test', '--control']);
    expect(r.j, r.err).toMatchObject({ signedIn: true });
    expect(r.j.unproven).toBeUndefined();
  }, 90_000);
  it('a bot check in the empty browser is no answer, and is not kept', async () => {
    await run(['read', '--url', `http://bot.test:${port}/set`]);
    const r = await run(['session', '--site', 'bot.test', '--control']);
    expect(r.j.unproven).toMatch(/proved nothing/);      // the bot check, or its time running out on a busy Mac
    expect(r.j.cannotTell).toBeUndefined();
    expect(existsSync(join(t.root, 'controls.json'))).toBe(false);
  }, 150000);
  it('an empty browser that hangs is cut off at its time, and the verdict still comes back', async () => {
    const from = Date.now();
    const r = await run(['session', '--site', 'bot.test', '--control'].map(x => (x === 'bot.test' ? 'front.test' : x)), { AGENT_BROWSER_CONTROL_MS: '1500' });
    expect(r.j).toMatchObject({ signedIn: true });
    expect(r.j.unproven).toMatch(/proved nothing/);
    expect(Date.now() - from).toBeLessThan(45000);
    const src = readFileSync(join(SCRIPTS, 'agent-browser.js'), 'utf8');
    expect(src).toMatch(/timeout: CONTROL_MS, killSignal: 'SIGKILL'/);
  }, 90000);
  it('the control never asks for a control of its own', async () => {
    const r = await run(['session', '--site', 'front.test', '--control'], { AGENT_BROWSER_CONTROL: '1' });
    expect(r.j.unproven).toBeUndefined();
    expect(hits.filter(x => x.endsWith('/front'))).toHaveLength(1);
  }, 90_000);
  it('without --control no second browser is opened', async () => {
    await run(['session', '--site', 'front.test']);
    expect(hits.filter(x => x.endsWith('/front'))).toHaveLength(1);
  }, 90_000);
  it('an error seen only by the empty browser is not kept as its answer', async () => {
    await run(['read', '--url', `http://front.test:${port}/set`]);
    fail = true;
    const r = await run(['session', '--site', 'front.test', '--control']);
    expect(r.j.unproven).toMatch(/proved nothing.*502/);
    expect(existsSync(join(t.root, 'controls.json'))).toBe(false);
  }, 90_000);
  it('a 403 challenge that then lets the robot in is not an error page; an error page is', async () => {
    const ok = await run(['session', '--site', 'chal.test']);
    expect(ok.j, ok.err).toMatchObject({ signedIn: true });
    expect(ok.j.unproven).toBeUndefined();
    expect((await run(['session', '--site', 'err.test'])).j.unproven).toMatch(/error page \(502\)/);
    expect((await run(['session', '--site', 'gone.test'])).j.unproven).toBeUndefined();       // a working page that answers 404
  }, 90_000);
  it('a wipe between two steps is mended before the second one opens, and the ledger says so', async () => {
    await run(['read', '--url', url('/set')]);
    const db = join(t.root, 'default', 'Default', 'Cookies');
    const sq = (q) => execFileSync('sqlite3', ['-init', '/dev/null', db, q], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    for (let i = 0; i < 6; i++) sq(`INSERT INTO cookies SELECT creation_utc, 'p${i}.test', top_frame_site_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, last_access_utc, has_expires, is_persistent, priority, samesite, source_scheme, source_port, last_update_utc, source_type, has_cross_site_ancestor FROM cookies WHERE host_key='acct.test' LIMIT 1;`);
    await run(['read', '--url', url('/account')]);            // the step that takes the spare
    expect(readdirSync(join(t.root, '.spare', 'default')).some(n => n.endsWith('.db'))).toBe(true);
    sq('DELETE FROM cookies;');
    hits.length = 0;
    const r = await run(['session', '--site', 'acct.test']);
    expect(hits).toContain('cookie /account');
    expect(r.j).toMatchObject({ signedIn: true });
    const line = r.ledger.find(l => l.cmd === 'store-restored');
    expect(line).toMatchObject({ profile: 'default', gone: 7 });
    expect(JSON.stringify(r.ledger)).not.toMatch(/encrypted|763131/i);
  }, 90000);
});

it('Kevin\'s window: the file is looked at before it opens, and the spare is taken after his sign-in is on the ledger', () => {
  const src = readFileSync(join(SCRIPTS, 'agent-browser.js'), 'utf8');
  const at = src.indexOf("if (cmd === 'login') {"), body = src.slice(at, src.indexOf("if (cmd === 'session') {", at));
  const order = ['stood = keepSignins(dir);', "spawn('open'", "ledger({ cmd: 'login'", 'spareAfterSignin(dir, stood);'].map(x => body.indexOf(x));
  expect(order.every(n => n > 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(ab.kevinSignedInSince('default', 0)).toBe(false);
  writeFileSync(process.env.AGENT_BROWSER_LEDGER, '{"at":"2026-12-01T08:00:00Z","cmd":"login","host":"a.test","profile":"default"}\n');
  expect(ab.kevinSignedInSince('default', Date.parse('2026-12-01T07:00:00Z'))).toBe(true);
  expect(ab.kevinSignedInSince('default', Date.parse('2026-12-01T08:00:00Z'))).toBe(false);
  expect(ab.kevinSignedInSince('spotify', 0)).toBe(false);
});

describe('the hooks round the profile', () => {
  const store = createRequire(import.meta.url)('../scripts/signin-store.js');
  const chrome = (ms) => (ms + 11644473600000) * 1000;
  let dir, live;
  const sq = (q) => execFileSync('sqlite3', ['-init', '/dev/null', live, q], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const row = (h, v = 'aa', at = Date.now() - 86400000) => sq(`INSERT INTO cookies VALUES (${chrome(at)}, '${h}', '', 'sid', '', X'${v}', '/', ${chrome(Date.now() + 9e9)}, 1, 1, 0, 1, 1, 1, 0, 2, 443, 0, 1, 0);`);
  beforeEach(() => {
    dir = join(root, 'p' + Math.random().toString(36).slice(2)); live = join(dir, 'Default', 'Cookies');
    mkdirSync(join(dir, 'Default'), { recursive: true });
    sq(`CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('version','24');
      CREATE TABLE cookies(creation_utc INTEGER,host_key TEXT,top_frame_site_key TEXT,name TEXT,value TEXT,encrypted_value BLOB,path TEXT,expires_utc INTEGER,is_secure INTEGER,is_httponly INTEGER,last_access_utc INTEGER,has_expires INTEGER,is_persistent INTEGER,priority INTEGER,samesite INTEGER,source_scheme INTEGER,source_port INTEGER,last_update_utc INTEGER,source_type INTEGER,has_cross_site_ancestor INTEGER);`);
    for (let i = 0; i < 8; i++) row(`.s${i}.test`);
    writeFileSync(process.env.AGENT_BROWSER_LEDGER, '');
  });
  it('a step takes the spare, and mends a wipe', () => {
    expect(ab.keepSignins(dir).state).toBe('first');
    sq('DELETE FROM cookies;');
    expect(ab.keepSignins(dir)).toMatchObject({ state: 'restored', restored: 8 });
    expect(readFileSync(process.env.AGENT_BROWSER_LEDGER, 'utf8')).toMatch(/store-restored/);
  });
  it('a site he has signed in to since the spare keeps what he left', () => {
    ab.keepSignins(dir);
    sq('DELETE FROM cookies;'); row('.s3.test', 'cc', Date.now() + 1000);
    writeFileSync(process.env.AGENT_BROWSER_LEDGER, JSON.stringify({ at: new Date(Date.now() + 2000).toISOString(), cmd: 'login', host: 's3.test', profile: dir.split('/').pop() }) + '\n');
    ab.keepSignins(dir);
    expect(sq("SELECT hex(encrypted_value) FROM cookies WHERE host_key='.s3.test';")).toBe('CC');
    expect(sq('SELECT count(*) FROM cookies;')).toBe('8');
  });
  it('his window\'s spare holds his new sign-in, so the next wipe gives it back', () => {
    const before = ab.keepSignins(dir);
    row('.new.test', 'dd', Date.now());
    ab.spareAfterSignin(dir, before);
    sq('DELETE FROM cookies;');
    ab.keepSignins(dir);
    expect(sq("SELECT hex(encrypted_value) FROM cookies WHERE host_key='.new.test';")).toBe('DD');
  });
  it('a window opened on an unmended wipe, or an unreadable file, leaves the good spare the newest', () => {
    ab.keepSignins(dir);
    const good = store.spares(dir)[0].file;
    sq("DELETE FROM cookies; UPDATE meta SET value='99';");
    const wiped = ab.keepSignins(dir);
    expect(wiped.state).toBe('wiped');
    ab.spareAfterSignin(dir, wiped);
    expect(store.spares(dir)[0].file).toBe(good);
    writeFileSync(live, 'not a database at all, long enough to be read as one'.repeat(40));
    const bad = ab.keepSignins(dir);
    expect(bad.state).toBe('error');
    ab.spareAfterSignin(dir, bad);
    expect(store.spares(dir)[0].file).toBe(good);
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
  it('a site that cannot be judged is asked for once a day at most, and Kevin\'s sign-in clears its wall', () => {
    const r = py(`
from datetime import timedelta
m = load('ad','agent-dispatch.py')
sites = {'a.test': {'login': True, 'loginUrl': 'https://a.test/', 'label': 'A', 'profiles': [{'profile':'two','loginUrl':'https://a.test/'}]}}
now = datetime.now(timezone.utc)
iso = lambda h: (now - timedelta(hours=h)).isoformat()
led = os.path.join(arg['dir'], 'm.jsonl'); m.BROWSER_LEDGER = led
def put(loginh, readh, profile='default'):
    rows = [{'at': iso(loginh),'cmd':'login','host':'a.test','profile':profile}] if loginh else []
    rows.append({'at': iso(readh),'cmd':'session','site':'a.test','profile':profile,'signedIn':True,'unproven':'x','cannotTell':True})
    open(led,'w').write(''.join(json.dumps(x)+'\\n' for x in rows))
u = {'signedIn': True, 'unproven':'x','cannotTell':True,'url':'u','at':'t'}
out = "SIGN-IN NEEDED: A (https://a.test/)\\n\\nneeds it"
wall = lambda p='': {'kind':'SIGN-IN','subject':'a.test','since':iso(10),'profile':p,'finding':''}
got = {}
put(2, 1)
got['sameDayLine'] = bool(m.signin_verify_line(out, sites, lambda h: u)[0])
got['sameDayWall'] = bool(m.kevin_tried_reason('SIGN-IN','a.test',sites,iso(48)))
got['clears'] = bool(m.blocker_clear_reason(wall(), sites, {}))
put(2, 1, 'two')
got['profileClears'] = bool(m.blocker_clear_reason(wall('two'), sites, {}, walk=lambda h, profile, url: u))
got['otherProfile'] = bool(m.blocker_clear_reason(wall(), sites, {}))
put(12, 1); got['olderThanWall'] = bool(m.blocker_clear_reason(wall(), sites, {}))
put(30, 1); got['nextDayLine'] = bool(m.signin_verify_line(out, sites, lambda h: u)[0]); got['nextDayWall'] = bool(m.kevin_tried_reason('SIGN-IN','a.test',sites,iso(48)))
put(0, 1); got['neverAsked'] = bool(m.signin_verify_line(out, sites, lambda h: u)[0])
print('---JSON---'); print(json.dumps(got))`, { dir: root });
    expect(r).toEqual({ sameDayLine: true, sameDayWall: true, clears: true, profileClears: true, otherProfile: false,
      olderThanWall: false, nextDayLine: false, nextDayWall: false, neverAsked: false });
  });
  it('one bad answer, a window left open, a signed-out read since, or another site\'s window is not his sign-in', () => {
    const r = py(`
from datetime import timedelta
m = load('ad','agent-dispatch.py')
now = datetime.now(timezone.utc); iso = lambda h: (now - timedelta(hours=h)).isoformat()
log = lambda h, **k: dict({'at': iso(h),'cmd':'login','host':'a.test','profile':'default'}, **k)
rd = lambda h, **k: dict({'at': iso(h),'cmd':'session','site':'a.test','profile':'default','signedIn':True,'unproven':'x','cannotTell':True}, **k)
t = lambda ev, hosts={'a.test'}: bool(sh.kevin_unproven_try(ev, hosts))
S = {'a.test': {'login':True,'loginUrl':'https://sso.test/'}, 'b.test': {'login':True,'loginUrl':'https://sso.test/'}, 'c.test': {'login':True,'loginUrl':'https://door.c.test/'}}
print('---JSON---'); print(json.dumps([t([log(2), rd(1)]), t([log(2), rd(1, cannotTell=False)]), t([log(2, timedOut=True), rd(1)]),
  t([log(10), rd(5, signedIn=False, unproven='', cannotTell=False, signinPage=True), rd(1)]),
  sorted(m.own_hosts('a.test','a.test',S)), sorted(m.own_hosts('c.test','c.test',S)),
  bool(m.unproven_try({'signedIn':True,'unproven':'the site answered with an error page (503)'}, 'a.test', S, events=[log(2), rd(1)]))]))`, {});
    expect(r).toEqual([true, false, false, false, ['a.test'], ['c.test', 'door.c.test'], false]);
  });
  it('the walk carries the mark, and the sweep does not clear a profile wall on it alone', () => {
    const stub = join(root, 'stub.js');
    writeFileSync(stub, `console.log(JSON.stringify({ signedIn: true, unproven: 'x', cannotTell: true, url: 'u' }))`);
    const r = py(`
m = load('ad','agent-dispatch.py'); m.AGENT_BROWSER = arg['stub']; m.BROWSER_LEDGER = os.path.join(arg['dir'],'none.jsonl')
m.node_bin = lambda: arg['node']
v = m.session_walk('a.test')
S = {'a.test': {'login':True,'loginUrl':'https://a.test/','profiles':[{'profile':'two','loginUrl':'https://a.test/'}]}}
wall = {'kind':'SIGN-IN','subject':'a.test','since':'2026-01-01T00:00:00+00:00','profile':'two','finding':''}
print('---JSON---'); print(json.dumps([v.get('unproven'), v.get('cannotTell'), m.blocker_clear_reason(wall, S, {}, walk=lambda h, profile, url: v),
  bool(m.blocker_clear_reason(wall, S, {}, walk=lambda h, profile, url: {'signedIn': True}))]))`, { stub, dir: root, node: process.execPath });
    expect(r).toEqual(['x', true, '', true]);
  });
  it('the app opens a window for it the first time, and hands the work back after', () => {
    const r = py(`
import io, contextlib, argparse
from datetime import timedelta
m = load('ad','agent-dispatch.py')
sites = {'a.test': {'login': True, 'loginUrl': 'https://a.test/', 'label': 'A'}}
led = os.path.join(arg['dir'], 'w.jsonl'); m.BROWSER_LEDGER = led
m.load_login_sites = lambda *a, **k: sites
m.signin_waiting = lambda *a, **k: [{'host':'a.test','loginUrl':'https://a.test/','label':'A','shortSession':False,'tasks':[{'id':'rec1','name':'n'}]}]
m.session_check = lambda *a, **k: {'signedIn': True, 'unproven':'x','cannotTell':True,'url':'u','at':'t','source':'walk'}
m.signin_done = lambda *a, **k: {'handedBack': ['rec1']}
def go(rows):
    open(led,'w').write(''.join(json.dumps(x)+'\\n' for x in rows))
    b = io.StringIO()
    with contextlib.redirect_stdout(b): m.cmd_signin_waiting(argparse.Namespace(no_walk=False, dry_run=False, site=None))
    d = json.loads(b.getvalue()); return [len(d['sites']), len(d['alreadyLive'])]
now = datetime.now(timezone.utc).isoformat()
print('---JSON---'); print(json.dumps([go([]), go([{'at':(datetime.now(timezone.utc)-timedelta(minutes=5)).isoformat(),'cmd':'login','host':'a.test','profile':'default'},{'at':now,'cmd':'session','site':'a.test','profile':'default','signedIn':True,'unproven':'x','cannotTell':True}])]))`, { dir: root });
    expect(r).toEqual([[1, 0], [0, 1]]);
  });
  it('the panel shows it as cannot tell', () => {
    const r = py(`
m = load('es','estate-status.py')
now = datetime(2026,12,2,8,0,tzinfo=timezone.utc)
t = [{'label':'A','host':'a.test','url':'https://a.test/','profile':'default'}]
src = {'targets':t,'sites':{'a.test':{'login':True,'loginUrl':'https://a.test/'}},'keepalive':{'at':'2026-12-02T06:40:00+00:00','sites':{'a.test':{'state':'unproven'}}}}
row = m.robot_signins_row(now, src)
src2 = {**src, 'keepalive':{}, 'ledger':[{'at':'2026-12-02T07:00:00Z','cmd':'session','site':'a.test','signedIn':True,'unproven':'x','cannotTell':True}]}
print('---JSON---'); print(json.dumps([json.loads(row['payload'])['lines'][0]['state'], row['detail'], json.loads(m.robot_signins_row(now, src2)['payload'])['lines'][0]['state']]))`, {});
    expect(r[0]).toBe('unproven');
    expect(r[1]).toContain('0 signed in');
    expect(r[1]).toContain('1 cannot be told from the page');
    expect(r[2]).toBe('unproven');
  });
});

describe('the panel asks for a sign-in only when something needs it', () => {
  const states = (keep, extra = {}) => py(`
m = load('es','estate-status.py')
hosts = ['job.test','task.test','idle.test']
t = [{'label':h,'host':h,'url':'https://%s/' % h,'profile':'default'} for h in hosts] + [{'label':'two','host':'job.test','url':'https://job.test/','profile':'two'}]
led = [{'at':'2026-12-02T07:00:00Z','cmd':'session','site':h,'signedIn':False,'signinPage':True} for h in hosts] + [{'at':'2026-12-02T07:00:00Z','cmd':'session','site':'job.test','profile':'two','signedIn':False,'signinPage':True}]
p = m.signin_payload(datetime(2026,12,2,8,0,tzinfo=timezone.utc), {'targets':t,'sites':{h:{'login':True,'loginUrl':'https://%s/' % h} for h in hosts},'keepalive':arg,'ledger':led})
print('---JSON---'); print(json.dumps([[l['label'], l['state'], l['how']] for l in p['lines']]))`, keep);
  const no = { needed: false, state: 'signed-out' }, yes = { needed: true, state: 'signed-out' };
  const keep = { at: '2026-12-02T06:40:00+00:00', sites: { 'job.test': yes, 'task.test': yes, 'idle.test': no } };
  const asked = (k) => states(k).filter(x => x[1] === 'signed-out').map(x => x[0]);
  it('needed: shown as signed out. Recorded as not needed: sign in when needed', () => {
    expect(states(keep).find(x => x[0] === 'idle.test')).toEqual(['idle.test', 'on-demand', 'nothing needs it']);
    expect(asked(keep)).toEqual(['job.test', 'task.test', 'two']);           // the profile has no row: nobody looked
  });
  it('a profile is judged on its own row', () => {
    expect(asked({ ...keep, sites: { ...keep.sites, 'job.test (two)': no } })).toEqual(['job.test', 'task.test']);
  });
  it.each([['no row', { ...keep, sites: {} }], ['a row nobody filled in', { ...keep, sites: { 'idle.test': { state: 'signed-out', waiting: [] } } }],
    ['a report 27 hours old', { ...keep, at: '2026-12-01T05:00:00+00:00' }], ['a report with no time', { sites: keep.sites }], ['no report', {}]])('%s hides nothing', (_n, k) => {
    expect(asked(k)).toContain('idle.test');
  });
});

describe('the 06:40 run records what is needed', () => {
  const needed = (over) => py(`
import io, contextlib
m = load('ka','session-keepalive.py'); d = arg['dir']; m.STATE_DIR = d; m.STATUS = os.path.join(d,'status.json'); m.SCHEDULE = os.path.join(d,'s.json')
open(m.SCHEDULE,'w').write(json.dumps(arg['schedule'])); m.signin_hold.LEDGER = os.path.join(d,'none')
m.load_sites = lambda: {h: {'login': True, 'loginUrl': u, 'label': h} for h, u in arg['sites'].items()}
m.read_site = lambda h, e, **k: {'signedIn': True, 'unproven': 'x'} if h == 'unsure.test' else {'signedIn': True}
def groups():
    if arg['groups'] is None: raise RuntimeError('HTTP 503')
    return arg['groups']
m.waiting_groups = groups; m.file_finding = lambda *a: None
with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()): m.cmd_run()
print('---JSON---'); print(json.dumps({k: r.get('needed', 'not recorded') for k, r in json.load(open(m.STATUS))['sites'].items()}))`,
  Object.assign({ dir: mkdtempSync(join(tmpdir(), 'signin-need-')), schedule: { pub: { cron: '0 * * * *', mode: 'wrapped', signins: ['job.test'] } },
    sites: { 'job.test': 'https://job.test/', 'task.test': 'https://task.test/', 'unsure.test': 'https://unsure.test/', 'folded.test': 'https://door.test/', 'door.test': 'https://door.test/' },
    groups: [{ host: 'task.test', tasks: [{ id: 'rec1', name: 'work' }] }, { host: 'door.test', tasks: [{ id: 'rec2', name: 'work' }] }] }, over));
  it('for every site whatever its state: a job, a task, or a task on the sign-in page it shares', () => {
    expect(needed({})).toEqual({ 'job.test': true, 'task.test': true, 'unsure.test': false, 'folded.test': true, 'door.test': true });
  });
  it('nothing is recorded when the waiting read fails, or a job\'s list cannot be read', () => {
    expect(new Set(Object.values(needed({ groups: null })))).toEqual(new Set(['not recorded']));
    expect(new Set(Object.values(needed({ schedule: { pub: { cron: '0 * * * *', signins: 'job.test' } } })))).toEqual(new Set(['not recorded']));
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

describe('the 06:40 run itself', () => {
  const runOnce = (before, reads, events, dry = false) => py(`
import io, contextlib
m = load('ka','session-keepalive.py')
d = arg['dir']; m.STATE_DIR = d; m.STATUS = os.path.join(d,'status.json'); m.SCHEDULE = os.path.join(d,'none.json')
open(m.SCHEDULE,'w').write('{}')
if arg['before'] is not None: open(m.STATUS,'w').write(json.dumps(arg['before']))
led = os.path.join(d,'led.jsonl'); open(led,'w').write(''.join(json.dumps(e)+'\\n' for e in arg['events'])); m.signin_hold.LEDGER = led
m.load_sites = lambda: {h: {'login': True, 'loginUrl': 'https://%s/' % h, 'label': h} for h in arg['reads']}
asked = []
def read(h, e, **k):
    asked.append(bool(k.get('control'))); return arg['reads'][h]
m.read_site = read
m.waiting_groups = lambda: []
filed = []
m.file_finding = lambda t, x: filed.append([t, x])
o, e = io.StringIO(), io.StringIO()
with contextlib.redirect_stdout(o), contextlib.redirect_stderr(e): code = m.cmd_run(dry_run=arg['dry'])
print('---JSON---'); print(json.dumps({'code': code, 'filed': filed, 'err': e.getvalue(), 'counts': json.loads(o.getvalue())['counts'], 'after': json.load(open(m.STATUS)), 'control': all(asked)}))`,
  { dir: mkdtempSync(join(tmpdir(), 'signin-ka-')), before, reads, events, dry });
  const IN = { signedIn: true, url: 'u' }, OUT = { signedIn: false, signinPage: true, url: 'u' }, UN = { signedIn: true, unproven: 'x', url: 'u' };
  const was = (hosts) => ({ at: '2026-12-01T06:40:00+00:00', sites: Object.fromEntries(hosts.map(h => [h, { state: 'signed-in' }])) });
  const H = ['a.test', 'b.test', 'c.test', 'd.test'];
  const store1 = { at: new Date(Date.now() - 3600e3).toISOString(), cmd: 'store-restored', profile: 'default', restored: 20 };
  it('a good morning is green, files nothing and compares every site with an empty browser', () => {
    const r = runOnce(was(H), Object.fromEntries(H.map(h => [h, IN])), []);
    expect(r).toMatchObject({ code: 0, filed: [], control: true, counts: { 'signed-in': 4, unproven: 0 } });
  });
  it('a mass loss is red, named, and one finding', () => {
    const r = runOnce(was(H), { 'a.test': OUT, 'b.test': OUT, 'c.test': OUT, 'd.test': IN }, []);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/MASS SIGN-OUT: 3 sign-ins .*a\.test, b\.test, c\.test/);
    expect(r.filed).toHaveLength(1);
  });
  it('a mended wipe is red and filed once, not again the next morning', () => {
    const reads = Object.fromEntries(H.map(h => [h, IN]));
    const first = runOnce(was(H), reads, [store1]);
    expect(first.code).toBe(1);
    expect(first.filed).toHaveLength(1);
    const next = runOnce(first.after, reads, [store1]);
    expect(next).toMatchObject({ code: 0, filed: [] });
  });
  it('the check is run with --control by the daily run, and without it by the keep-warm', () => {
    const stub = join(root, 'argv.sh');
    writeFileSync(stub, '#!/bin/sh\necho "{\\"signedIn\\": true, \\"url\\": \\"$*\\"}"\n', { mode: 0o755 });
    const r = py(`
m = load('ka','session-keepalive.py'); m.node_bin = lambda: arg
print('---JSON---'); print(json.dumps([m.read_site('a.test', {}, control=True)['url'], m.read_site('a.test', {})['url']]))`, stub);
    expect(r[0]).toMatch(/session --site a\.test --control$/);
    expect(r[1]).toMatch(/session --site a\.test$/);
  });
  it('a dry run does not use a mass loss up either', () => {
    const lost = { 'a.test': OUT, 'b.test': OUT, 'c.test': OUT, 'd.test': IN };
    const dry = runOnce(was(H), lost, [], true);
    expect(dry.filed).toEqual([]);
    expect(runOnce(dry.after, lost, []).filed).toHaveLength(1);
  });
  it('a dry run files nothing and does not use the event up', () => {
    const reads = Object.fromEntries(H.map(h => [h, IN]));
    const dry = runOnce({ ...was(H), storeSeenTo: new Date(Date.now() - 7200e3).toISOString() }, reads, [store1], true);
    expect(dry.filed).toEqual([]);
    expect(runOnce(dry.after, reads, [store1]).filed).toHaveLength(1);
  });
  it('no report to read is the last day looked at, never nothing', () => {
    expect(runOnce(null, { 'a.test': IN }, [store1]).code).toBe(1);
  });
  it('one clash over the file is not an alarm; five are', () => {
    const e = (n) => Array.from({ length: n }, () => ({ ...store1, cmd: 'store-error', why: 'locked' }));
    expect(runOnce(was(H), { 'a.test': IN }, e(1)).code).toBe(0);
    expect(runOnce(was(H), { 'a.test': IN }, e(5)).code).toBe(1);
  });
  it('a site the check cannot judge is counted apart and raises nothing', () => {
    const r = runOnce(was(H), { 'a.test': UN, 'b.test': UN, 'c.test': UN, 'd.test': IN }, []);
    expect(r).toMatchObject({ code: 0, filed: [], counts: { 'signed-in': 1, unproven: 3, 'signed-out': 0 } });
    expect(r.after.sites['a.test']).toEqual(expect.objectContaining({ state: 'unproven', unproven: 'x' }));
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
  it('another profile lost its own once, on 24 Nov, and is judged as usual after that', () => {
    expect(py(`print('---JSON---'); print(json.dumps([sh._wiped(sh._at(x), 'spotify') for x in arg]))`,
      ['2026-11-24T02:00:00Z', '2026-11-24T14:00:00Z', '2026-11-27T08:00:00Z'])).toEqual([true, false, false]);
  });
  it('an answer to a "which site" wall given then is still remembered', () => {
    expect(py(`print('---JSON---'); print(json.dumps(sh.kevin_login_after(arg, {'asked.test'}, '2026-11-20T00:00:00Z')))`,
      [{ at: '2026-11-27T09:00:00Z', cmd: 'login', host: 'b.test', forWall: 'asked.test', profile: 'default' }])).toEqual(['2026-11-27T09:00:00Z', 'b.test']);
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
  it('a verdict that cannot tell is not a sign-in there either', () => {
    expect(py(`
sys.path.insert(0, os.path.join(${JSON.stringify(SCRIPTS)}, 'content-engine'))
import facebook_share as f, types
res = []
for d in arg:
    f.subprocess = types.SimpleNamespace(run=lambda *a, **k: types.SimpleNamespace(stdout=json.dumps(d)))
    res.append(f._look_signed_in())
print('---JSON---'); print(json.dumps(res))`, [{ signedIn: true }, { signedIn: true, unproven: 'x' }, { signedIn: false }])).toEqual([true, false, false]);
  });
  it('the publisher asks through that one door', () => {
    const src = readFileSync(join(SCRIPTS, 'content-engine', 'publish.py'), 'utf8');
    expect(src).toContain('facebook_share.signed_in()');
    expect(src).not.toContain('_look_signed_in');
  });
});
