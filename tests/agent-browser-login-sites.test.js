// The Robot sign-in app lists every allowlisted site that holds Kevin's login
// and knows where its sign-in page is (4 Sep 2026). A login site without a
// loginUrl is invisible to the picker, and the hand-back line agents use
// ("SIGN-IN NEEDED: <site>") then has no tap behind it.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const require_ = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { loadSites } = require_(join(ROOT, 'scripts', 'agent-browser.js'));

describe('login sites on the allowlist', () => {
  const sites = loadSites();
  it.each(['app.pingen.com', 'dashboard.stripe.com', 'manage.gocardless.com', 'studio.youtube.com',
           'www.linkedin.com', 'www.edfenergy.com', 'ewf.companieshouse.gov.uk', 'acrobat.adobe.com',
           // GoDaddy, 3 Dec 2026 (finding 20261201-agent-dispatch-1520): an approved step needed
           // auto-renew switched off for socialhousingholdings.com and no session could even be
           // checked, because neither godaddy.com nor account.godaddy.com was on any list.
           'sso.godaddy.com'])
    ('%s is a login site with a sign-in URL on its own host family', (host) => {
      expect(sites[host] && sites[host].login).toBe(true);
      const u = new URL(sites[host].loginUrl);
      const family = host.split('.').slice(-2).join('.');
      expect(u.hostname.endsWith(family)).toBe(true);
    });
  // Kevin PERMITTED American Express on 18 Sep 2026, so both of its hosts are
  // named here rather than deleted from the pattern: the guard still has to say out
  // loud which bank or credit site is allowed and who allowed it. A site that
  // is simply dropped from the list below reads identically to one nobody ever
  // considered, and that is the state this test exists to prevent. Anything not
  // on PERMITTED still fails.
  const PERMITTED = new Set([                                  // Kevin, 18 Sep 2026
    'global.americanexpress.com',
    'www.americanexpress.com',
  ]);
  it('no bank or credit file is held in the robot profile without Kevin deciding so', () => {
    for (const h of Object.keys(sites)) {
      if (PERMITTED.has(h)) continue;
      expect(h).not.toMatch(/starling|americanexpress|hl\.co\.uk|equifax/);
    }
  });
  it('every permitted bank or credit site is actually in the profile', () => {
    // A permission left behind after the site is removed would silently widen
    // the guard for the next site that matches the pattern.
    for (const h of PERMITTED) expect(Object.keys(sites)).toContain(h);
  });
});

describe('a sign-in door covers the app hosts the work happens on', () => {
  const { hostAllowed } = require_(join(ROOT, 'scripts', 'agent-browser.js'));
  // One site whose door and app pages sit on different hosts is ONE entry, under `hosts`. Finding
  // 20261005-agent-dispatch-750 was Xero (door login.xero.com, reports on reporting.xero.com) and
  // finding 20261201-agent-dispatch-1520 was GoDaddy (door sso.godaddy.com, every domain and
  // renewal page on account.godaddy.com). An entry for the door alone leaves the task with no door.
  it.each([
    ['https://account.godaddy.com/products', true],
    ['https://www.godaddy.com/', true],
    ['https://sso.godaddy.com/?realm=idp', true],
    ['https://reporting.xero.com/', true],
    ['https://go.xero.com/Dashboard', true],
    ['https://notgodaddy.example.com/', false],
  ])('%s is allowed: %s', (url, allowed) => {
    expect(hostAllowed(url)).toBe(allowed);
  });
});

describe('loadSites merges sites.json per host', () => {
  it('a sites.json entry written by `login` does not erase the builtin loginUrl', () => {
    // Hermetic: our own sites file, not whatever ~/.config holds on this Mac.
    const { mkdtempSync, writeFileSync, rmSync } = require_('node:fs');
    const { tmpdir } = require_('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'od-sites-'));
    const file = join(dir, 'sites.json');
    writeFileSync(file, JSON.stringify({ 'acrobat.adobe.com': { label: 'Adobe Acrobat Sign', login: true } }));
    const modPath = join(ROOT, 'scripts', 'agent-browser.js');
    const prev = process.env.AGENT_BROWSER_SITES_FILE;
    process.env.AGENT_BROWSER_SITES_FILE = file;
    delete require_.cache[require_.resolve(modPath)];
    try {
      const fresh = require_(modPath).loadSites();
      expect(fresh['acrobat.adobe.com'].login).toBe(true);
      expect(fresh['acrobat.adobe.com'].loginUrl).toMatch(/^https:\/\/acrobat\.adobe\.com\//);
    } finally {
      if (prev === undefined) delete process.env.AGENT_BROWSER_SITES_FILE; else process.env.AGENT_BROWSER_SITES_FILE = prev;
      delete require_.cache[require_.resolve(modPath)];
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// 21 Sep 2026: the content engine reads the Runpreneur podcast's public show page for each episode's link.
describe('the public Spotify show page', () => {
  const { pickLinks, hostAllowed } = require_(join(ROOT, 'scripts', 'agent-browser.js'));
  it('is allowed, and holds no login', () => {
    expect(hostAllowed('https://open.spotify.com/show/6hL5SLvsU1VDMHVaWZZ3tO')).toBe(true);
    expect(loadSites()['open.spotify.com'].login).toBe(false);
  });
  it('read --links returns each matching link once, with its words, and nothing else', () => {
    const got = pickLinks([
      { href: 'https://open.spotify.com/episode/5XRmBZhlJptMDKnyW1tRNi', text: '  Episode 2064 - Regaining Fitness  ' },
      { href: 'https://open.spotify.com/episode/5XRmBZhlJptMDKnyW1tRNi', text: 'play button' },
      { href: 'https://open.spotify.com/show/6hL5SLvsU1VDMHVaWZZ3tO', text: 'Runpreneur' },
      { href: null, text: 'broken' },
    ], '/episode/');
    expect(got).toEqual([{ href: 'https://open.spotify.com/episode/5XRmBZhlJptMDKnyW1tRNi', text: 'Episode 2064 - Regaining Fitness' }]);
    expect(pickLinks([{ href: 'https://x/episode/a', text: 'a' }], '')).toEqual([]);
    expect(pickLinks([{ href: 'https://x/episode/a', text: ' ' }, { href: 'https://x/episode/a', text: 'Episode 2064 - T' }], '/episode/'))
      .toEqual([{ href: 'https://x/episode/a', text: 'Episode 2064 - T' }]);   // review: a wordless cover link ahead of the title
    expect(pickLinks([...Array(9)].map((_, i) => ({ href: `https://x/episode/${i}`, text: String(i) })), '/episode/', 3)).toHaveLength(3);
  });
});

// 25 Sep 2026. Kevin asked how to add a site for the robots and how to sign the two Duckworth
// Utilita flats back in. Two gaps answered here: `login` wrote a new site with no sign-in page,
// so it never showed in the Robot sign-in app again; and the app only knew the main profile,
// so it could not open either flat, each of which is a separate Utilita login in its own profile.
describe('signin-list and login: every sign-in the Robot sign-in app can open', () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync } = require_('node:fs');
  const { tmpdir } = require_('node:os');
  const { execFileSync, spawnSync } = require_('node:child_process');
  const modPath = join(ROOT, 'scripts', 'agent-browser.js');

  // Hermetic: our own sites file, never the one on this Mac.
  function withSites(content, fn) {
    const dir = mkdtempSync(join(tmpdir(), 'od-signin-list-'));
    const file = join(dir, 'sites.json');
    if (content !== undefined) writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    const prev = process.env.AGENT_BROWSER_SITES_FILE;
    process.env.AGENT_BROWSER_SITES_FILE = file;
    delete require_.cache[require_.resolve(modPath)];
    try { return fn(require_(modPath), file); } finally {
      if (prev === undefined) delete process.env.AGENT_BROWSER_SITES_FILE; else process.env.AGENT_BROWSER_SITES_FILE = prev;
      delete require_.cache[require_.resolve(modPath)];
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const FLATS = {
    'my.flatmeters.co.uk': { label: 'Utilita (Duckworth PAYG)', login: true, profiles: [
      { profile: 'utilita-apt1', label: 'Utilita Apartment 1', loginUrl: 'https://my.flatmeters.co.uk/energy' },
      { profile: 'utilita-apt2', label: 'Utilita Apartment 2', loginUrl: 'https://my.flatmeters.co.uk/energy' },
    ] },
  };

  it('lists one line per flat on its own profile, and never a main-profile line for Utilita (driven)', () => {
    withSites({ ...FLATS, 'www.topcashback.co.uk': { label: 'TopCashback', login: true } }, (_m, file) => {
      const out = execFileSync('node', [modPath, 'signin-list'],
        { encoding: 'utf8', env: { ...process.env, AGENT_BROWSER_SITES_FILE: file } }).trim().split('\n');
      expect(out).toContain('Utilita Apartment 1 | my.flatmeters.co.uk | https://my.flatmeters.co.uk/energy | utilita-apt1');
      expect(out).toContain('Utilita Apartment 2 | my.flatmeters.co.uk | https://my.flatmeters.co.uk/energy | utilita-apt2');
      // The keep-alive tests a top-level loginUrl on the MAIN profile, so Utilita must have none.
      expect(out.filter(l => l.includes('my.flatmeters.co.uk | ') && l.endsWith('| default'))).toEqual([]);
      // Builtins still come through on the main profile; a login site with no page cannot be opened.
      expect(out).toContain('Pingen (letters) | app.pingen.com | https://app.pingen.com/ | default');
      expect(out.some(l => l.includes('topcashback'))).toBe(false);
      for (const l of out) expect(l.split(' | ')).toHaveLength(4);
    });
  });

  it('an unusable profile entry is reported by name, never dropped in silence', () => {
    withSites({ 'my.flatmeters.co.uk': { label: 'U', login: true, profiles: [
      { profile: '../escape', loginUrl: 'https://my.flatmeters.co.uk/energy' },
      { profile: 'elsewhere', loginUrl: 'https://evil.example.com/login' },
      { profile: 'nopage' },
      { profile: 'fine', label: 'A | B', loginUrl: 'https://my.flatmeters.co.uk/energy' },
    ] } }, (m, file) => {
      const problems = [];
      const got = m.signinTargets(m.loadSites(), problems).filter(t => t.host === 'my.flatmeters.co.uk');
      expect(got).toEqual([{ label: 'A - B', host: 'my.flatmeters.co.uk', url: 'https://my.flatmeters.co.uk/energy', profile: 'fine' }]);
      expect(problems).toHaveLength(3);
      expect(problems.join('\n')).toMatch(/\.\.\/escape/);
      expect(problems.join('\n')).toMatch(/elsewhere/);
      expect(problems.join('\n')).toMatch(/nopage/);
      const r = spawnSync('node', [modPath, 'signin-list'], { encoding: 'utf8', env: { ...process.env, AGENT_BROWSER_SITES_FILE: file } });
      expect(r.status).toBe(0);
      expect(r.stderr).toMatch(/SKIPPED: my\.flatmeters\.co\.uk: profile elsewhere/);
    });
  });

  it('a new site signed in on the main profile keeps its sign-in page, so the app lists it next time', () => {
    withSites({ 'www.topcashback.co.uk': { label: 'TopCashback', login: true } }, (m, file) => {
      expect(m.recordLoginSite('https://portal.example.co.uk/login', { label: 'Example portal', add: true }))
        .toEqual({ host: 'portal.example.co.uk', changed: true });
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      expect(saved['portal.example.co.uk']).toEqual({ label: 'Example portal', login: true, loginUrl: 'https://portal.example.co.uk/login' });
      // Only what the file held plus the new entry: the builtins are never copied in, where
      // the copies used to outrank every later change to a builtin.
      expect(Object.keys(saved).sort()).toEqual(['portal.example.co.uk', 'www.topcashback.co.uk']);
      expect(m.signinTargets().map(t => t.host)).toContain('portal.example.co.uk');
      // A site already on the list with no page gets its page, and keeps its own name.
      m.recordLoginSite('https://www.topcashback.co.uk/account', { label: 'ignored' });
      expect(JSON.parse(readFileSync(file, 'utf8'))['www.topcashback.co.uk'])
        .toEqual({ label: 'TopCashback', login: true, loginUrl: 'https://www.topcashback.co.uk/account' });
    });
  });

  it('a sign-in on a flat\'s own profile never gives the site a main-profile page', () => {
    withSites(FLATS, (m, file) => {
      const before = statSync(file).mtimeMs;
      expect(m.recordLoginSite('https://my.flatmeters.co.uk/energy', { profile: 'utilita-apt1' }).changed).toBe(false);
      expect(statSync(file).mtimeMs).toBe(before);
      // Even on the main profile: the entry has flats, so its page stays theirs.
      expect(m.recordLoginSite('https://my.flatmeters.co.uk/energy', {}).changed).toBe(false);
      expect(JSON.parse(readFileSync(file, 'utf8'))['my.flatmeters.co.uk'].loginUrl).toBeUndefined();
      // A brand-new site on its own profile joins the allowlist without a main-profile page.
      expect(m.recordLoginSite('https://app.newthing.co.uk/', { profile: 'newthing', label: 'New thing' }).changed).toBe(false);
      m.recordLoginSite('https://app.newthing.co.uk/', { profile: 'newthing', label: 'New thing', add: true });
      expect(JSON.parse(readFileSync(file, 'utf8'))['app.newthing.co.uk']).toEqual({ label: 'New thing', login: true });
    });
  });

  it('a site that already has its page is left alone, and nothing but https is ever recorded', () => {
    withSites({}, (m, file) => {
      expect(m.recordLoginSite('https://app.pingen.com/', {}).changed).toBe(false);
      // An http page still opens (agents' lines accept http), it is just never written.
      const plain = m.recordLoginSite('http://plain.example.com/login', { add: true });
      expect(plain.changed).toBe(false);
      expect(plain.note).toMatch(/not https/);
      expect(m.recordLoginSite('http://www.topcashback.co.uk/account', {}).changed).toBe(false);
      expect(() => m.recordLoginSite('not a url', {})).toThrow(/not a web address/);
      // A pasted address carrying a name and password is refused, and the password is not echoed.
      let msg = '';
      try { m.recordLoginSite('https://kevin:hunter2@portal.example.co.uk/login', { add: true }); } catch (e) { msg = e.message; }
      expect(msg).toMatch(/name or password/);
      expect(msg).not.toMatch(/hunter2/);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({});
    });
  });

  // Found in review: HMRC's and Loom's sign-in pages sit on www., under entries keyed on the
  // parent. Matching the exact host alone wrote a second HMRC entry without shortSession, and
  // the keep-alive would then have raised a false HMRC sign-in task every morning.
  it('a sign-in page on a subdomain belongs to its parent entry: HMRC and Loom add nothing', () => {
    withSites({}, (m, file) => {
      expect(m.recordLoginSite('https://www.tax.service.gov.uk/gg/sign-in', {}).changed).toBe(false);
      expect(m.recordLoginSite('https://www.loom.com/looms/videos', {}).changed).toBe(false);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({});
      const hmrc = m.signinTargets().filter(t => t.label === 'HMRC');
      expect(hmrc).toHaveLength(1);
    });
    // A parent that holds a login but no page gets the page, on the parent's own entry.
    withSites({ 'example.co.uk': { label: 'Example', login: true } }, (m, file) => {
      expect(m.recordLoginSite('https://www.example.co.uk/signin', {})).toEqual({ host: 'example.co.uk', changed: true });
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ 'example.co.uk': { label: 'Example', login: true, loginUrl: 'https://www.example.co.uk/signin' } });
    });
    // A parent that holds NO login (gov.uk) is never turned into one: the new site gets its own entry.
    // It keeps the parent's short session: a GOV.UK service signs in through One Login, which
    // lapses in an hour, and without the flag the keep-alive raises a task for it every morning.
    withSites({}, (m, file) => {
      m.recordLoginSite('https://www.council.gov.uk/login', { label: 'Council', add: true });
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      expect(saved).toEqual({ 'www.council.gov.uk': { label: 'Council', login: true, loginUrl: 'https://www.council.gov.uk/login', shortSession: true } });
      expect(m.loadSites()['gov.uk'].login).toBe(false);
      // gov.uk's own address is refused too: it covers every *.gov.uk host.
      const own = m.recordLoginSite('https://gov.uk/login', {});
      expect(own.changed).toBe(false);
      expect(own.note).toMatch(/read-only site/);
      expect(m.loadSites()['gov.uk'].login).toBe(false);
    });
  });

  // Second review: a sibling on the same registrable domain is that site, as agent-dispatch.py
  // signin_site_for already resolves a task line. Writing it widened the allowlist to a whole
  // domain (evernote.com) or put a Utilita login on the main profile (www.flatmeters.co.uk).
  it('a sibling address is never recorded as a second site, and the app opens the owner\'s lines', () => {
    const sites = { ...FLATS, 'www.evernote.com': { label: 'Evernote', login: true } };
    withSites(sites, (m, file) => {
      const before = readFileSync(file, 'utf8');
      expect(m.recordLoginSite('https://www.flatmeters.co.uk/login', {}).changed).toBe(false);
      expect(m.recordLoginSite('https://www.flatmeters.co.uk/login', { profile: 'utilita-apt1' }).changed).toBe(false);
      expect(m.recordLoginSite('https://evernote.com/login', {}).changed).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe(before);
      const forUtilita = execFileSync('node', [modPath, 'signin-list', '--for', 'https://www.flatmeters.co.uk/login'],
        { encoding: 'utf8', env: { ...process.env, AGENT_BROWSER_SITES_FILE: file } }).trim().split('\n');
      expect(forUtilita.map(l => l.split(' | ')[3])).toEqual(['utilita-apt1', 'utilita-apt2']);
      const forNew = execFileSync('node', [modPath, 'signin-list', '--for', 'https://portal.example.co.uk/'],
        { encoding: 'utf8', env: { ...process.env, AGENT_BROWSER_SITES_FILE: file } }).trim();
      expect(forNew).toBe('');
      const forHmrc = execFileSync('node', [modPath, 'signin-list', '--for', 'https://www.tax.service.gov.uk/gg/sign-in'],
        { encoding: 'utf8', env: { ...process.env, AGENT_BROWSER_SITES_FILE: file } }).trim();
      expect(forHmrc).toBe('HMRC | tax.service.gov.uk | https://www.tax.service.gov.uk/gg/sign-in | default');
    });
    // A shared platform domain is never a sibling: Amazon Business is its own site.
    withSites({}, (m, file) => {
      expect(m.recordLoginSite('https://business.amazon.co.uk/signin', { label: 'Amazon Business', add: true }).changed).toBe(true);
      expect(JSON.parse(readFileSync(file, 'utf8'))['business.amazon.co.uk'].loginUrl).toBe('https://business.amazon.co.uk/signin');
    });
  });

  // Third review: "Add a new site" on www.youtube.com opened YouTube Studio and said it was
  // already listed, while robots still could not read www.youtube.com. A site Kevin adds on
  // purpose (`add`, the app's "new" lines) is its own site; only a site with flats absorbs it.
  it('a sibling Kevin adds on purpose becomes its own site, except beside a site with flats', () => {
    withSites({ ...FLATS }, (m, file) => {
      const env = { ...process.env, AGENT_BROWSER_SITES_FILE: file };
      expect(execFileSync('node', [modPath, 'signin-list', '--for', 'https://www.youtube.com/'], { encoding: 'utf8', env }).trim()).toBe('');
      expect(m.recordLoginSite('https://www.youtube.com/', {}).changed).toBe(false);          // a task line: never
      expect(m.recordLoginSite('https://www.youtube.com/', { label: 'YouTube', add: true }))
        .toEqual({ host: 'www.youtube.com', changed: true });
      expect(m.hostAllowed('https://www.youtube.com/watch?v=x')).toBe(true);
      expect(m.recordLoginSite('https://www.flatmeters.co.uk/login', { add: true }).changed).toBe(false);
      expect(JSON.parse(readFileSync(file, 'utf8'))['www.flatmeters.co.uk']).toBeUndefined();
    });
  });

  // Fourth review: an agent line "SIGN-IN NEEDED: Strava (https://strava-login.example.net/)" is
  // grouped under Strava by its label, and Strava has no page, so the app opened the agent's URL
  // and `login` put that host on the list. Only "Add a new site" (add) puts a new host on it.
  it('a sign-in from a task line never puts a new host on the list', () => {
    withSites({ 'www.strava.com': { label: 'Strava', login: true } }, (m, file) => {
      const before = readFileSync(file, 'utf8');
      const r = m.recordLoginSite('https://strava-login.example.net/', {});
      expect(r.changed).toBe(false);
      expect(r.refuse).toMatch(/not on the robot's list, so no sign-in window was opened/);
      expect(m.hostAllowed('https://strava-login.example.net/')).toBe(false);
      // A parent that holds no login is not a way in either.
      expect(m.recordLoginSite('https://portal.fylde.gov.uk/login', {}).refuse).toBeTruthy();
      // And `login` itself refuses before any window opens: exit 1, the reason on stderr
      // (which the app shows as "Could not open the window"). Never reaches Chrome.
      // Fenced so a regression can never open Chrome on the real robot profile: a throwaway
      // HOME (the profile and ledger live under it) and no PATH (`open` cannot be found).
      const home = mkdtempSync(join(tmpdir(), 'od-refuse-home-'));
      const run = spawnSync(process.execPath, [modPath, 'login', '--url', 'https://strava-login.example.net/'],
        { encoding: 'utf8', env: { AGENT_BROWSER_SITES_FILE: file, HOME: home, PATH: '/nonexistent' }, timeout: 20000 });
      rmSync(home, { recursive: true, force: true });
      expect(run.status).toBe(1);
      expect(run.stderr).toMatch(/BROWSER REFUSED: strava-login\.example\.net is not on the robot's list/);
      expect(run.stdout).not.toMatch(/Chrome window open/);
      expect(readFileSync(file, 'utf8')).toBe(before);
      // An existing login site still gets its page from a task line.
      expect(m.recordLoginSite('https://www.strava.com/login', {}).changed).toBe(true);
      expect(JSON.parse(readFileSync(file, 'utf8'))['www.strava.com'].loginUrl).toBe('https://www.strava.com/login');
    });
  });

  it('a short session is inherited from any ancestor, and a bare platform domain is never a site', () => {
    withSites({}, (m, file) => {
      m.recordLoginSite('https://idam.companieshouse.gov.uk/login', { label: 'Companies House account', add: true });
      expect(JSON.parse(readFileSync(file, 'utf8'))['idam.companieshouse.gov.uk'].shortSession).toBe(true);
      const g = m.recordLoginSite('https://google.com/', { add: true });
      expect(g.changed).toBe(false);
      expect(g.note).toMatch(/many separate sign-ins/);
      expect(m.hostAllowed('https://mail.google.com/')).toBe(false);
      expect(m.recordLoginSite('https://mail.google.com/mail/u/0/', { label: 'Gmail', add: true }).changed).toBe(true);
      expect(m.hostAllowed('https://drive.google.com/')).toBe(false);
    });
  });

  it('the registrable domain agrees with agent-dispatch.py, host for host', () => {
    const hosts = ['app.pingen.com', 'www.topcashback.co.uk', 'my.flatmeters.co.uk', 'www.tax.service.gov.uk',
      'gov.uk', 'evernote.com', 'a.b.nhs.uk', 'x.co', 'localhost', 'www.amazon.co.uk'];
    const py = execFileSync('python3', ['-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('ad', ${JSON.stringify(join(ROOT, 'scripts', 'agent-dispatch.py'))})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps([m.signin_domain(h) for h in json.loads(sys.argv[1])]))`, JSON.stringify(hosts)], { encoding: 'utf8' });
    const { signinDomain } = require_(modPath);
    expect(hosts.map(signinDomain)).toEqual(JSON.parse(py.trim().split('\n').pop()));
  });

  it('a label with a line break stays on one line of the app\'s list', () => {
    withSites({ 'x.example.co.uk': { label: 'Two\nlines | here', login: true, loginUrl: 'https://x.example.co.uk/' } }, (m) => {
      const t = m.signinTargets().find(t => t.host === 'x.example.co.uk');
      expect(t.label).toBe('Two lines - here');
    });
  });

  it('a sites file that will not parse is refused, never rewritten from one entry', () => {
    withSites('{ "www.loom.com": { "label": "Loom", ', (m, file) => {
      expect(() => m.recordLoginSite('https://portal.example.co.uk/login', { add: true })).toThrow();
      expect(readFileSync(file, 'utf8')).toBe('{ "www.loom.com": { "label": "Loom", ');
    });
    // An empty file reads as an empty list, the way loadSites reads it.
    withSites('', (m, file) => {
      m.recordLoginSite('https://portal.example.co.uk/login', { add: true });
      expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')))).toEqual(['portal.example.co.uk']);
    });
    // A missing file is a first run: the site is written.
    withSites(undefined, (m, file) => {
      m.recordLoginSite('https://portal.example.co.uk/login', { add: true });
      expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')))).toEqual(['portal.example.co.uk']);
    });
  });
});

// Sourcing (11 Nov 2026): the Customer Service agent reads listings and prices for a SOURCING card
// (scripts/agent_sourcing_format.py). On 2 Nov eBay was "NOT CHECKED" because the robot refused it.
// These sites are READ-ONLY: allowed for `read`, never a login site, never in the sign-in list.
describe('the read-only sourcing sites', () => {
  const HOSTS = ['gumtree.com', 'ebay.co.uk', 'vinted.co.uk', 'screwfix.com', 'toolstation.com',
                 'diy.com', 'argos.co.uk', 'ao.com', 'currys.co.uk',
                 // Seven more (11 Nov 2026), the same read-only shape.
                 'wickes.co.uk', 'markselectrical.co.uk', 'appliancecity.co.uk', 'ikea.com', 'dunelm.com',
                 'travisperkins.co.uk', 'homebase.co.uk'];
  // Hermetic: an empty sites.json, so only the builtins decide.
  const fresh = () => {
    const { mkdtempSync, writeFileSync } = require_('node:fs');
    const { tmpdir } = require_('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'od-sites-'));
    const file = join(dir, 'sites.json');
    writeFileSync(file, '{}');
    const modPath = join(ROOT, 'scripts', 'agent-browser.js');
    const prev = process.env.AGENT_BROWSER_SITES_FILE;
    process.env.AGENT_BROWSER_SITES_FILE = file;
    delete require_.cache[require_.resolve(modPath)];
    const mod = require_(modPath);
    const done = () => {
      if (prev === undefined) delete process.env.AGENT_BROWSER_SITES_FILE; else process.env.AGENT_BROWSER_SITES_FILE = prev;
      delete require_.cache[require_.resolve(modPath)];
      require_('node:fs').rmSync(dir, { recursive: true, force: true });
    };
    return { mod, done };
  };

  it.each(HOSTS)('%s is allowed for read, bare and www., and holds no login', (host) => {
    const { mod, done } = fresh();
    try {
      expect(mod.hostAllowed(`https://${host}/some/listing`)).toBe(true);
      expect(mod.hostAllowed(`https://www.${host}/some/listing`)).toBe(true);
      const entry = mod.loadSites()[host];
      expect(entry.login).toBe(false);
      expect(entry.loginUrl).toBeUndefined();
      expect(entry.selfRefresh).toBeUndefined();
      expect(entry.note).toMatch(/No sign-in, no messages, no buying/);
    } finally { done(); }
  });

  it('none of them appears in the Robot sign-in list', () => {
    const { mod, done } = fresh();
    try {
      const listed = mod.signinTargets(mod.loadSites()).map(t => t.host);
      for (const h of HOSTS) {
        expect(listed.some(l => l === h || l.endsWith('.' + h))).toBe(false);
      }
      // CONTROL: the sign-in list is not simply empty.
      expect(listed.length).toBeGreaterThan(0);
      // A look-alike host is still refused: the allowlist matches the host or a subdomain, nothing else.
      expect(mod.hostAllowed('https://notgumtree.com/p/1')).toBe(false);
      expect(mod.hostAllowed('https://ebay.co.uk.example.com/itm/1')).toBe(false);
    } finally { done(); }
  });
});

// A site whose sign-in door and app pages sit on different hosts (finding 20261005-agent-dispatch-750,
// 29 Nov 2026). The robot signed in to Xero at login.xero.com and was then refused every page worth
// reading: go.xero.com is not a subdomain of login.xero.com, so hostAllowed said "not on the allowlist",
// while agent-dispatch.py's site_reachable read the same entry as covering it and refused to raise a
// SITE wall. Ten days with a door neither way. It was papered over on 12 Oct 2026 by hand-added entries
// in the robot's PRIVATE sites.json, which no checkout carries and a rewrite of that file would drop, so
// the builtin entry is read here against an EMPTY sites file. An entry's `hosts` list closes it, and the
// entry stays ONE site, so the sign-in picker and the daily keep-alive are unchanged.
describe("an entry's app hosts are on the allowlist", () => {
  const { mkdtempSync, writeFileSync, rmSync } = require_('node:fs');
  const { tmpdir } = require_('node:os');
  const modPath = join(ROOT, 'scripts', 'agent-browser.js');
  const builtinOnly = (fn) => {
    const dir = mkdtempSync(join(tmpdir(), 'od-xero-sites-'));
    const file = join(dir, 'sites.json');
    writeFileSync(file, '{}');
    const prev = process.env.AGENT_BROWSER_SITES_FILE;
    process.env.AGENT_BROWSER_SITES_FILE = file;
    delete require_.cache[require_.resolve(modPath)];
    try { fn(require_(modPath)); } finally {
      if (prev === undefined) delete process.env.AGENT_BROWSER_SITES_FILE; else process.env.AGENT_BROWSER_SITES_FILE = prev;
      delete require_.cache[require_.resolve(modPath)];
      rmSync(dir, { recursive: true, force: true });
    }
  };
  it.each(['go.xero.com', 'my.xero.com', 'central.xero.com', 'reporting.xero.com'])
    ('%s is allowed by the builtin list, bare and www.', (host) => {
      builtinOnly((mod) => {
        expect(mod.hostAllowed(`https://${host}/Settings/Subscription`)).toBe(true);
        expect(mod.hostAllowed(`https://www.${host}/`)).toBe(true);
      });
    });
  it('the sign-in door still works and a look-alike is still refused', () => {
    builtinOnly((mod) => {
      expect(mod.hostAllowed('https://login.xero.com/identity/user/login')).toBe(true);
      expect(mod.hostAllowed('https://go.xero.com.evil.example/Settings')).toBe(false);
      expect(mod.hostAllowed('https://notxero.com/')).toBe(false);
      expect(mod.hostAllowed('https://xero.com/')).toBe(false);        // the bare domain is not listed
    });
  });
  it('Xero is still one site to the sign-in picker and the keep-alive', () => {
    builtinOnly((mod) => {
      const sites = mod.loadSites();
      expect(Object.keys(sites).filter(h => h === 'xero.com' || h.endsWith('.xero.com'))).toEqual(['login.xero.com']);
      expect(sites['login.xero.com'].hosts).toContain('go.xero.com');
      expect(mod.signinTargets(sites).map(t => t.host).filter(h => h.endsWith('.xero.com'))).toEqual(['login.xero.com']);
    });
  });
});

// ROUND 2 of finding 20261005-agent-dispatch-750. The reviewer: "The JS allowlist now honours an
// entry's `hosts`, but the Python mirror `site_reachable` still resolves only by key and parent domain
// and ignores `hosts`." That mismatch IS the bug: on 5 Oct the browser refused to read go.xero.com as
// "not on the allowlist" while agent-dispatch.py read the same entry as covering it and refused to
// raise a SITE wall, so the task had no door either way for 10 days. Both readers, one answer.
describe('the two readers of the allowlist give one answer', () => {
  const { execFileSync } = require_('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = require_('node:fs');
  const { tmpdir } = require_('node:os');
  const modPath = join(ROOT, 'scripts', 'agent-browser.js');
  const fresh = () => {
    const dir = mkdtempSync(join(tmpdir(), 'od-xero-two-'));
    const file = join(dir, 'sites.json');
    writeFileSync(file, '{}');
    const prev = process.env.AGENT_BROWSER_SITES_FILE;
    process.env.AGENT_BROWSER_SITES_FILE = file;
    delete require_.cache[require_.resolve(modPath)];
    const mod = require_(modPath);
    return { mod, done: () => {
      if (prev === undefined) delete process.env.AGENT_BROWSER_SITES_FILE; else process.env.AGENT_BROWSER_SITES_FILE = prev;
      delete require_.cache[require_.resolve(modPath)];
      rmSync(dir, { recursive: true, force: true });
    } };
  };
  const pyAnswer = (host, sites) => {
    const out = execFileSync('python3', ['-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("ad", ${JSON.stringify(join(ROOT, 'scripts', 'agent-dispatch.py'))})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
a = json.loads(sys.stdin.read())
print(json.dumps({"entry": m.site_reachable(a["host"], a["sites"]),
                  "hosts": m.entry_hosts("login.xero.com", a["sites"]["login.xero.com"])}))
`], { input: JSON.stringify({ host, sites }), encoding: 'utf8' });
    return JSON.parse(String(out).trim().split('\n').pop());
  };
  const XERO = {
    'login.xero.com': { label: 'Xero', login: true, loginUrl: 'https://login.xero.com/identity/user/login',
                        hosts: ['go.xero.com', 'my.xero.com', 'central.xero.com', 'reporting.xero.com'] },
  };

  it('Python reads the entry\'s app hosts, as the browser does', () => {
    const r = pyAnswer('go.xero.com', XERO);
    expect(r.entry).toBe('login.xero.com');                    // reachable through the entry that signs in
    expect(r.hosts).toContain('reporting.xero.com');
    expect(r.hosts[0]).toBe('login.xero.com');                 // the key itself is always first
  });

  it('an app host on a listed entry is never a SITE wall the browser would also refuse', () => {
    const { mod, done } = fresh();
    try {
      for (const host of ['go.xero.com', 'my.xero.com', 'central.xero.com', 'reporting.xero.com']) {
        // The browser allows the read...
        expect(mod.hostAllowed(`https://${host}/`)).toBe(true);
        // ...and Python agrees the entry covers it, so no card asks Kevin to add a site already on the list.
        expect(pyAnswer(host, XERO).entry).toBe('login.xero.com');
      }
    } finally { done(); }
  });

  it('an entry with no `hosts` list, and a look-alike, behave exactly as before', () => {
    const plain = { 'app.example.com': { label: 'X', login: true, loginUrl: 'https://app.example.com/in' } };
    const out = execFileSync('python3', ['-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("ad", ${JSON.stringify(join(ROOT, 'scripts', 'agent-dispatch.py'))})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
a = json.loads(sys.stdin.read())
print(json.dumps({"sub": m.site_reachable("reports.app.example.com", a["plain"]),
                  "other": m.site_reachable("app.example.com.evil.test", a["plain"]),
                  "noList": m.entry_hosts("app.example.com", a["plain"]["app.example.com"])}))
`], { input: JSON.stringify({ plain }), encoding: 'utf8' });
    const r = JSON.parse(String(out).trim().split('\n').pop());
    expect(r.sub).toBe('app.example.com');                     // a real sub-domain still reaches its entry
    expect(r.other).toBe('');                                  // a look-alike still reaches nothing
    expect(r.noList).toEqual(['app.example.com']);             // no `hosts` list changes nothing
  });
});
