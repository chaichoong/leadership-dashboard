// A sign-in door with nothing on it that says so is still signed out (7 Oct 2026).
// GoHighLevel's daily check landed on app.gohighlevel.com/?logout=true and read "signed in" (ledger
// L2897, L3042), which reset the sign-in count and raised a fresh card. Virgin Media's landed on
// /myvmo2/existing-customer ("Sign in to see your bills") and read "signed in" every time (L3158,
// L3204, L3215, L3230), so a sign-in wall was cleared twice on a session that was not there. The
// unit half drives sessionVerdict on those real landings; the second half runs the real `session`
// command against a local site, to prove the check walks the site's checkUrl and reads the door.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import http from 'node:http';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts', 'agent-browser.js');
const b = createRequire(import.meta.url)(SCRIPT);

// The entries as recorded in the private sites.json on 7 Oct 2026 (backup sites.json.bak-20261007-pr1).
const BILLS = 'https://www.virginmedia.com/support/help/billing-and-payment/my-virgin-media/billing';
const VM = { label: 'virginmedia.com', login: true, loginUrl: 'https://virginmedia.com/', checkUrl: BILLS,
  doorUrls: ['oauth.virginmediao2.co.uk/as/authorization.oauth2', 'www.virginmedia.com/myvmo2/existing-customer'] };
const GHL = { label: 'app.gohighlevel.com', login: true, loginUrl: 'https://app.gohighlevel.com/',
  checkUrl: 'https://app.gohighlevel.com/settings/billing' };
const AMAZON = { label: 'Amazon', login: true, loginUrl: 'https://www.amazon.co.uk/gp/css/order-history' };
const walk = (entry) => ({ entry, start: entry.checkUrl || entry.loginUrl });
const signedIn = (url, entry, pw = 0) => b.sessionVerdict(url, pw, '', '', entry && walk(entry)).signedIn;

describe('the session verdict reads a door that shows no password box', () => {
  it('the real landings of 5 to 7 Oct read signed out', () => {
    // GoHighLevel, ledger L2897 and L3042: a sign-out address, with or without the site's entry.
    expect(signedIn('https://app.gohighlevel.com/?logout=true')).toBe(false);
    expect(signedIn('https://app.gohighlevel.com/?logout=true', GHL)).toBe(false);
    expect(b.sessionVerdict('https://app.gohighlevel.com/?logout=true', 0).door).toBe('a sign-out address');
    // Virgin Media, ledger L3158/L3204/L3215/L3230: the existing-customer page is one of its doors.
    expect(signedIn('https://www.virginmedia.com/myvmo2/existing-customer', VM)).toBe(false);
    // Where its bills link sent the robot on 7 Oct (ledger L3232): the VMO2 sign-in, email first, no password box.
    // A fresh browser with no session, sent straight to the check page (the bills link's own address) the
    // same day, landed on that sign-in too, so the check page does send a signed-out robot to the door.
    expect(signedIn('https://oauth.virginmediao2.co.uk/as/authorization.oauth2?client_id=vm-onprem-pingfederate'
      + '&request_uri=urn%3Aietf%3Aparams%3Aoauth%3Arequest_uri%3ALf5OcWSDw7MEjmq6VeW3cw2vIYVs_jah', VM)).toBe(false);
    // GoHighLevel's billing page with no session (a fresh browser, 7 Oct): back to the app's own door.
    expect(signedIn('https://app.gohighlevel.com/?url=%252Fsettings%252Fbilling', GHL)).toBe(false);
    expect(b.onSigninPage('https://app.gohighlevel.com/?url=%252Fsettings%252Fbilling', 0, '', '', walk(GHL))).toBe(true);
  });
  // A PASSWORDLESS DOOR IS STILL A DOOR (finding 20261117-agent-dispatch-1340).
  // portal.gascaresolutions.co.uk asks for an email address and emails a login code back: no
  // password box, an ordinary address, no /login in the path, no door entry in sites.json. Every
  // test above read "not a door", so `session` answered signedIn true while the page WAS the
  // sign-in form, and at 07:31 on 17 Nov 2026 the wall-clearing check wrote BLOCKER CLEARED on
  // task rechq1EFCIurfoeaa for a sign-in that had never happened. The robot met the same wall again.
  // Back-test: take the SIGNIN_TEXT_RE branch out of sessionVerdict and every case here fails.
  it('a sign-in form that emails a login code is a door, whatever the address says (1340)', () => {
    // The portal's own page, in the order it reads: the site's header and cookie line first, so
    // the words that give the door away sit past the 600 characters `session` used to read.
    const portal = 'Gas Care Solutions\nCustomer Portal\n'
      + 'We use cookies to make this site work. '.repeat(14)
      + '\nSign in to view your documents\nEmail address\nEmail me a login code\n'
      + 'We will send a 6 digit code to your email address.';
    expect(portal.length).toBeGreaterThan(600);
    const v = b.sessionVerdict('https://portal.gascaresolutions.co.uk/', 0, portal, 'Customer Portal');
    expect(v.signedIn).toBe(false);
    expect(v.atDoor).toBe(true);
    expect(v.door).toMatch(/emails a login code/);
    // And the sign-in app must be told it is the sign-in page, or nothing acts on the verdict.
    expect(b.onSigninPage('https://portal.gascaresolutions.co.uk/', 0, portal, 'Customer Portal')).toBe(true);
    // Every other wording of the same door, each on an ordinary address with no password box.
    for (const t of ['Text me a one-time code to continue', 'Request a login code',
      "We'll email you a security code", 'Enter the code we emailed to you',
      'Log in to access your account', 'Sign in to continue']) {
      expect(b.sessionVerdict('https://x.example/account', 0, t).signedIn, t).toBe(false);
    }
  });

  // CONTROL: the cost of a false "signed out" is one sign-in prompt, so the phrases are narrow.
  // A signed-in page that merely carries the words, or a nav with Sign in and Sign out links,
  // must still read signed in — otherwise the keep-warm sweep would ask Kevin for every site.
  it('the words alone are not a door: a signed-in page still reads signed in (1340 control)', () => {
    for (const t of ['Welcome back, Kevin. Sign out', 'Your documents\nSign in\nHelp\nContact us',
      'Your code of practice is attached', 'Sign in details updated successfully',
      'We emailed you a copy of your invoice', 'Login history']) {
      expect(b.sessionVerdict('https://x.example/account', 0, t).signedIn, t).toBe(true);
    }
  });

  it('every other sign-out spelling, and only as a word of the address', () => {
    for (const u of ['https://x.example/logout', 'https://x.example/log-out?next=/', 'https://x.example/signout',
      'https://x.example/sign-out/', 'https://x.example/LogOff.aspx', 'https://x.example/account?action=log-off']) {
      expect(signedIn(u), u).toBe(false);
    }
    expect(signedIn('https://x.example/dialogoutline')).toBe(true);
    expect(signedIn('https://x.example/catalogue/outlet')).toBe(true);
  });
  it('controls: a page of the account still reads signed in, and a site checked at its own loginUrl is never sent "to its door"', () => {
    expect(signedIn('https://app.gohighlevel.com/settings/billing', GHL)).toBe(true);
    expect(signedIn('https://app.gohighlevel.com/v2/location/abc/dashboard', GHL)).toBe(true);
    expect(signedIn('https://www.virginmedia.com/myvmo2/your-bills', VM)).toBe(true);
    // Amazon is checked at its loginUrl, its order history: landing there is the signed-in page itself.
    expect(signedIn('https://www.amazon.co.uk/gp/css/order-history', AMAZON)).toBe(true);
    // With no entry the verdict is the old one: a bare page is signed in, a password box is not.
    expect(signedIn('https://www.virginmedia.com/myvmo2/existing-customer')).toBe(true);
    expect(signedIn('https://app.gohighlevel.com/settings/billing', GHL, 1)).toBe(false);
  });
});

// ANOTHER SITE'S SIGN-IN PAGE, HOLDING A TICKET BACK (29 Nov 2026). From 24 to 29 Nov every check of
// acrobat.adobe.com landed on auth.services.adobe.com, Adobe's own sign-in page: an email box first, so
// no password box, no /login in the path, none of the passwordless words. All 29 checks read "signed
// in". The Robot sign-in app believed them, so Kevin's Sign in at 12:17 and 12:21 on 29 Nov opened no
// window and the wall was written cleared, twice, on a session that had lapsed. Read off every session
// line in the ledger to 29 Nov: a landing on another host whose address names the host the check began
// on as where to come back to was a sign-in page every time (Adobe, Google, Spotify, Atlassian).
// Back-test: take the return-address rule out of doorLanding and the first case here fails.
const ADOBE = { label: 'Adobe Acrobat Sign', login: true, loginUrl: 'https://acrobat.adobe.com/link/documents/agreements/' };
const SPOTIFY = { label: 'Spotify for Creators', login: true, loginUrl: 'https://creators.spotify.com/pod/dashboard' };
const ATLASSIAN = { label: 'Atlassian admin', login: true, loginUrl: 'https://admin.atlassian.com/' };
const XERO = { label: 'Xero', login: true, loginUrl: 'https://login.xero.com/identity/user/login' };
const LOOM = { label: 'Loom', login: true, loginUrl: 'https://www.loom.com/looms/videos' };
// The landing exactly as the ledger holds it (29 Nov 2026 12:21:40Z), cut after the return address.
const ADOBE_DOOR = 'https://auth.services.adobe.com/en_GB/index.html?callback=https%3A%2F%2Fims-na1.adobelogin.com'
  + '%2Fims%2Fadobeid%2Fdc-prod-virgoweb%2FAdobeID%2Ftoken%3Fredirect_uri%3Dhttps%253A%252F%252Facrobat.adobe.com'
  + '%252Flink%252Fdocuments%252Fagreements%252F%2523old_hash%253D%2526from_ims%253Dtrue%253Fclient_id%253Ddc-prod-virgoweb';
describe('another site\'s sign-in page that holds a return address to the site is a door', () => {
  it('Adobe\'s sign-in page reads signed out, and the sign-in app is told it is the sign-in page', () => {
    const page = 'Sign in\nEmail address\nContinue\nOr\nContinue with Google\nContinue with Apple\nCreate an account';
    const v = b.sessionVerdict(ADOBE_DOOR, 0, page, 'Sign in', walk(ADOBE));
    expect(v.signedIn).toBe(false);
    expect(v.atDoor).toBe(true);
    expect(v.door).toMatch(/return address to acrobat\.adobe\.com/);
    expect(b.onSigninPage(ADOBE_DOOR, 0, page, 'Sign in', walk(ADOBE))).toBe(true);
  });
  it('the same shape on Spotify and Atlassian reads signed out too', () => {
    expect(signedIn('https://accounts.spotify.com/en-GB/login?continue=https%3A%2F%2Fcreators.spotify.com%2Fapi%2Fshell'
      + '%2Fgateway%3FcreateAccountIfNecessary%3Dfalse', SPOTIFY)).toBe(false);
    expect(signedIn('https://id.atlassian.com/login?continue=https%3A%2F%2Fadmin.atlassian.com%2F%3Fare%3Daid', ATLASSIAN)).toBe(false);
  });

  // CONTROLS. The cost of a false "signed out" is one sign-in prompt for a live session, so the rule
  // needs another host AND a return address naming this site's own host.
  it('a signed-in landing on another host, with no return address, still reads signed in', () => {
    expect(signedIn('https://go.xero.com/app/!BPWNb/homepage', XERO)).toBe(true);
    expect(signedIn('https://acrobat.adobe.com/link/documents/agreements/#agreement_state=draft', ADOBE)).toBe(true);
    expect(signedIn('https://www.loom.com/looms/videos', LOOM)).toBe(true);
  });
  it('a return address to some OTHER site, or one on the site\'s own host, is not this rule', () => {
    expect(signedIn('https://share.example/view?continue=https%3A%2F%2Fother.example%2Fhome', ADOBE)).toBe(true);
    expect(signedIn('https://acrobat.adobe.com/link/home?next=https%3A%2F%2Facrobat.adobe.com%2Flink', ADOBE)).toBe(true);
    // A longer host that only starts with the site's name is another site.
    expect(signedIn('https://auth.example/x?redirect_uri=https%3A%2F%2Facrobat.adobe.com.evil.example%2F', ADOBE)).toBe(true);
    // With no entry (no start address) the verdict is the old one.
    expect(signedIn(ADOBE_DOOR)).toBe(true);
  });
  it('one stray % anywhere in the address does not hide the return address', () => {
    expect(signedIn(ADOBE_DOOR + '&state=%ZZ', ADOBE)).toBe(false);
    expect(signedIn(ADOBE_DOOR + '&note=100%', ADOBE)).toBe(false);
    expect(signedIn('https://auth.example/x?bad=%E2%82&redirect_uri=https%3A%2F%2Facrobat.adobe.com%2F', ADOBE)).toBe(false);
  });
});

// MICROSOFT'S SIGN-IN PAGE (approved build recp3F4KE73FS0nqt). Ledger line 10361, 19 Nov 2026 09:35: a check
// of outlook.office365.com landed on login.microsoftonline.com with a return address on
// outlook.cloud.microsoft, another of Microsoft's own mail hosts, and read "signed in".
// Back-test: take the idpDoor call out of doorLanding and the first case here fails.
const OUTLOOK = { label: 'Outlook', login: true, loginUrl: 'https://outlook.office365.com/' };
const msDoor = (back) => 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize'
  + '?scope=https%3A%2F%2Foutlook.office.com%2F.default%20openid%20profile%20offline_access'
  + `&redirect_uri=${encodeURIComponent(back)}&response_mode=fragment&response_type=code`;
describe('Microsoft\'s sign-in page is a door, whatever return address it carries (recp3F4KE73FS0nqt)', () => {
  it('the 19 Nov landing, sent back to outlook.cloud.microsoft, reads signed out', () => {
    const url = msDoor('https://outlook.cloud.microsoft/mail/');
    const v = b.sessionVerdict(url, 0, '', '', walk(OUTLOOK));
    expect(v.signedIn).toBe(false);
    expect(v.atDoor).toBe(true);
    expect(v.door).toBe('the Microsoft sign-in page (login.microsoftonline.com)');
    expect(b.onSigninPage(url, 0, '', '', walk(OUTLOOK))).toBe(true);
    // The other two hosts, for any Microsoft-backed site.
    expect(signedIn('https://login.live.com/oauth20_authorize.srf?client_id=x', OUTLOOK)).toBe(false);
    expect(signedIn('https://login.microsoft.com/common/reprocess?ctx=x', OUTLOOK)).toBe(false);
  });
  it('the usual landing, sent back to outlook.office365.com, still reads signed out', () => {
    expect(signedIn(msDoor('https://outlook.office365.com/mail/'), OUTLOOK)).toBe(false);
  });
  it('controls: the mailbox itself, a look-alike host, and a check that began on the sign-in host', () => {
    expect(signedIn('https://outlook.office365.com/mail/', OUTLOOK)).toBe(true);
    expect(signedIn('https://outlook.cloud.microsoft/mail/', OUTLOOK)).toBe(true);
    expect(signedIn('https://login.microsoftonline.com.evil.example/home', OUTLOOK)).toBe(true);
    const own = { label: 'Microsoft', login: true, loginUrl: 'https://login.microsoftonline.com/' };
    expect(b.doorLanding('https://login.microsoftonline.com/common/home', walk(own))).toBe('');
    // With no entry (no start address) the verdict is the old one.
    expect(b.doorLanding(msDoor('https://outlook.cloud.microsoft/mail/'))).toBe('');
  });
});

// ── the real `session` command, end to end ──────────────────────────────────
let server, port, signedInNow = false;
const made = [];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const page = (body) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><html><body>${body}</body></html>`); };
    if (u.pathname === '/bills') {
      if (signedInNow) return page('<h1>Your bills</h1>');
      res.writeHead(302, { location: '/as/authorization.oauth2?request_uri=one-time' }); return res.end();
    }
    if (u.pathname === '/as/authorization.oauth2') return page('<h1>Sign in</h1><label>Email address<input type="email"></label><button>Next</button>');
    if (u.pathname === '/billing') { res.writeHead(302, { location: '/?url=%252Fbilling' }); return res.end(); }
    // The Acturis container as it stood on 29 Oct 2026: the signed-in landing, with a password box
    // the page keeps hidden (finding 20261029-agent-dispatch-1124).
    if (u.pathname === '/container') {
      return page('<h1>Welcome to Everywhen</h1><p>TNT Management Limited</p><p>Account reference 72207884</p>'
        + '<a href="/account">My Account</a><button>Get a quote</button>'
        + '<div style="display:none"><label>Change password<input type="password" name="pw"></label></div>'
        + '<input type="password" name="pw2" style="visibility:hidden">');
    }
    if (u.pathname === '/container-door') {
      return page('<h1>Sign in</h1><label>Password<input type="password" name="pw"></label><button>Sign in</button>');
    }
    return page('<h1>Welcome</h1><p>Pick a product.</p>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
afterAll(() => { server.close(); for (const d of made) rmSync(d, { recursive: true, force: true }); });

function home(entry) {
  const h = mkdtempSync(join(tmpdir(), 'od-door-'));
  made.push(h);
  const root = join(h, '.config', 'od', 'agent-browser');
  mkdirSync(join(root, 'default'), { recursive: true });
  const sites = join(root, 'sites.json');
  writeFileSync(sites, JSON.stringify({ '127.0.0.1': entry }));
  return { HOME: h, AGENT_BROWSER_SITES_FILE: sites, AGENT_BROWSER_PROFILE_ROOT: root };
}
function session(env) {
  return new Promise(res => {
    const c = spawn(process.execPath, [SCRIPT, 'session', '--site', '127.0.0.1'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', d => { out += d; });
    c.stderr.on('data', d => { err += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), 90000);
    c.on('exit', code => {
      clearTimeout(t);
      let json = null;
      try { json = JSON.parse(out.trim().split('\n').pop()); } catch { /* reported by the assertion */ }
      const ledger = readFileSync(join(env.HOME, 'knowledge-os', 'logs', 'agent-browser', 'runs.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
      res({ code, json, err, ledger });
    });
  });
}

describe('`session` walks the checkUrl and reads where it lands', () => {
  it('signed out: the check page sends the robot to a door with no password box, and the ledger says so', async () => {
    signedInNow = false;
    const env = home({ label: 'Local VM', login: true, loginUrl: `http://127.0.0.1:${port}/`,
      checkUrl: `http://127.0.0.1:${port}/bills`, doorUrls: ['127.0.0.1/as/authorization.oauth2'] });
    const r = await session(env);
    expect(r.code, r.err).toBe(0);
    expect(r.json.url).toMatch(/\/as\/authorization\.oauth2\?request_uri=one-time$/);
    expect(r.json.passwordFields).toBe(0);
    expect(r.json.signedIn).toBe(false);
    expect(r.json.signinPage).toBe(true);
    const line = r.ledger.filter(l => l.cmd === 'session').pop();
    expect(line).toMatchObject({ site: '127.0.0.1', signedIn: false, signinPage: true });
    // Signed in: the same check page shows the account.
    signedInNow = true;
    const live = await session(env);
    expect(live.json.url).toBe(`http://127.0.0.1:${port}/bills`);
    expect(live.json.signedIn).toBe(true);
  }, 120000);
  it('a check page that sends the robot back to the site\'s own loginUrl reads signed out (GoHighLevel\'s shape)', async () => {
    const env = home({ label: 'Local GHL', login: true, loginUrl: `http://127.0.0.1:${port}/`, checkUrl: `http://127.0.0.1:${port}/billing` });
    const r = await session(env);
    expect(r.code, r.err).toBe(0);
    expect(r.json.url).toBe(`http://127.0.0.1:${port}/?url=%252Fbilling`);
    expect(r.json.passwordFields).toBe(0);
    expect(r.json.signedIn).toBe(false);
    expect(r.json.door).toBe("the site's own sign-in page");
  }, 120000);

  // Finding 20261029-agent-dispatch-1124. The signed-in Acturis page keeps a hidden password box,
  // so the count read 1 and the account read signed out minutes after Kevin signed it in. Only a
  // box he can see is a door; the control below proves a real one still is.
  it('a hidden password box on the signed-in page is not a door, and a visible one still is', async () => {
    const env = home({ label: 'Local Acturis', login: true, loginUrl: `http://127.0.0.1:${port}/`,
      checkUrl: `http://127.0.0.1:${port}/container` });
    const r = await session(env);
    expect(r.code, r.err).toBe(0);
    expect(r.json.url).toBe(`http://127.0.0.1:${port}/container`);
    expect(r.json.passwordFields).toBe(0);
    expect(r.json.signedIn).toBe(true);
    expect(r.json.signinPage).toBe(false);

    const door = home({ label: 'Local Acturis door', login: true, loginUrl: `http://127.0.0.1:${port}/`,
      checkUrl: `http://127.0.0.1:${port}/container-door` });
    const d = await session(door);
    expect(d.code, d.err).toBe(0);
    expect(d.json.passwordFields).toBe(1);
    expect(d.json.signedIn).toBe(false);
  }, 120000);
});
