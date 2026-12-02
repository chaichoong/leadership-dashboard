import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BROWSER = resolve(ROOT, 'scripts/agent-browser.js');
// The BUILTIN list only, never Kevin's own sites.json: a host he added himself would make this pass or
// fail for a reason that is not in the repo.
const EMPTY_SITES = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'od-xero-sites-'));
  const f = join(dir, 'sites.json');
  writeFileSync(f, '{}');
  return f;
})();

// EVERY XERO HOST IS ONE SITE (finding 20261129-agent-dispatch-1496, round 3 of 20261005-agent-dispatch-750).
// The Xero entry listed its app hosts by name, twice, and was one short both times: on 29 Nov 2026 the robot
// was signed in to Xero and `read --url https://refund.xero.com/charities` was still refused "not on the
// allowlist", so task recW01dJGmEpNmdpZ had no door for a third spell.
//
// THE ENTRY DOES NOT COVER xero.com, AND THIS HEADER USED TO SAY IT DID (round 2 of PR #1056, the second
// reviewer). refund.xero.com is listed BY NAME, as the other four are. Round 2 of finding 750 decided the
// apex is not listed and pinned that in tests/agent-browser-login-sites.js, and a fixer that flipped a guard
// to make its own change pass would be doing the thing the gate's protected paths exist to stop. So a named
// list is still one host short by design, and what this PR fixes is the CONSEQUENCE of that: an unlisted host
// under a site the robot is already signed in to is refused WITH the one-line change that would add it
// (nearMissRefusal), instead of a bare "not on the allowlist" the task side could not tell from a site the
// robot has no business on. Whether a whole domain should be listed at once is Kevin's call, filed as
// finding 20261201-queue-fixer-1512, not the fixer's to make.
// No browser is launched and no network door is opened: hostAllowed is read out of the module.

function refusal(url) {
  const code = `
    const m = require(${JSON.stringify(BROWSER)});
    console.log(JSON.stringify(m.nearMissRefusal(${JSON.stringify(url)})));
  `;
  const out = execFileSync('node', ['-e', code], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
                                                   env: { ...process.env, AGENT_BROWSER_SITES_FILE: EMPTY_SITES } });
  return JSON.parse(out.trim().split('\n').pop());
}

function allowed(urls) {
  const code = `
    const m = require(${JSON.stringify(BROWSER)});
    const fn = m.hostAllowed || (m.__test && m.__test.hostAllowed);
    console.log(JSON.stringify(${JSON.stringify(urls)}.map(u => !!fn(u))));
  `;
  const out = execFileSync('node', ['-e', code], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
                                                  env: { ...process.env, AGENT_BROWSER_SITES_FILE: EMPTY_SITES } });
  return JSON.parse(out.trim().split('\n').pop());
}

describe('the Xero entry lists the host this finding was filed on', () => {
  it('allows refund.xero.com, the four already listed, and the sign-in door', () => {
    const urls = [
      'https://refund.xero.com/charities',            // the read that was refused on 29 Nov 2026
      'https://go.xero.com/Settings/Subscription',
      'https://my.xero.com/',
      'https://central.xero.com/s/',
      'https://reporting.xero.com/!AbCdE/v1/Run/1000',
      'https://login.xero.com/identity/user/login',
    ];
    expect(allowed(urls)).toEqual(urls.map(() => true));
  });

  it('leaves the narrowness round 2 decided exactly as it was', () => {
    // The bare domain stays off the list, and so does a Xero host nobody has reviewed. That is the point
    // of finding 20261201-queue-fixer-1512, and it is Kevin's call, not a guard for the fixer to flip.
    expect(allowed(['https://xero.com/', 'https://apps.xero.com/uk'])).toEqual([false, false]);
  });

  // THE CAUSE, not the sixth host: a refusal under a site we are signed in to carries its one-line door.
  // Rounds 1 and 2 of this finding added hosts by name and the NEXT unlisted host read as a plain "not on
  // the allowlist", which the task side could not tell from a site the robot has no business on, so it
  // became a TOOL wall nobody could clear. The list stays as narrow as Kevin set it; the refusal changes.
  it('refuses an unlisted host under a signed-in site WITH the entry to add it to', () => {
    const why = refusal('https://apps.xero.com/uk');
    expect(why).toMatch(/apps\.xero\.com is not on the robot's list/);
    expect(why).toMatch(/login\.xero\.com is \(Xero\)/);
    expect(why).toMatch(/one-line change and not a wall/);
    expect(why).toMatch(/add "apps\.xero\.com" to that entry's `hosts` list/);
    expect(why).toMatch(/not added by itself/);          // the list is not widened behind Kevin's back
  });

  it('says nothing for a host already allowed, or one with no listed sibling', () => {
    expect(refusal('https://refund.xero.com/charities')).toBe('');   // allowed, so there is nothing to say
    expect(refusal('https://fixture-unrelated.test/')).toBe('');
    // A shared platform domain is never read as a sibling: one Google domain hosts unrelated sign-ins.
    expect(refusal('https://adwords.google.com/')).toBe('');
  });

  it('does not let a look-alike domain through', () => {
    expect(allowed(['https://xero.com.fixture-phish.test/login',
                    'https://notxero.com/',
                    'https://fixture-xero.test/',
                    'https://go.xero.com.evil.example/Settings'])).toEqual([false, false, false, false]);
  });
});

// TWO READERS OF ONE LIST MUST GIVE ONE ANSWER (round 2 of PR #1056, found by the second reviewer).
//
// agent-dispatch.py decides whether a blocked host is reachable with site_reachable, and when nothing matched
// by name it fell back to signin_site_for, which matches the shared REGISTRABLE DOMAIN. That fallback exists
// so a SIGN-IN NEEDED line naming www.pingen.com resolves to the app.pingen.com entry: it names the DOOR, it
// does not say the robot may open the host. Used for reachability it made the two readers of one list
// disagree — apps.xero.com read as reachable in agent-dispatch.py while agent-browser.js refused every visit
// to it — so no SITE wall was raised on it and one raised by hand could be cleared again as "on the robot's
// list". That is a wall with no door, the family this finding belongs to.
//
// Back-tested by putting the fallback back, which fails the first case below.
describe('agent-dispatch.py and the browser agree on which hosts are reachable', () => {
  const DISPATCH = resolve(ROOT, 'scripts/agent-dispatch.py');

  function reachable(hosts) {
    const code = `
import json, importlib.util, sys
spec = importlib.util.spec_from_file_location("ad", ${JSON.stringify(DISPATCH)})
ad = importlib.util.module_from_spec(spec)
sys.modules["ad"] = ad
spec.loader.exec_module(ad)
sites = ad.load_login_sites()
print(json.dumps({h: bool(ad.site_reachable(h, sites)) for h in ${JSON.stringify(hosts)}}))
`;
    const out = execFileSync('python3', ['-c', code], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 120000, env: { ...process.env, AGENT_BROWSER_SITES_FILE: EMPTY_SITES } });
    return JSON.parse(out.trim().split('\n').pop());
  }

  it('an unlisted SIBLING sub-domain is NOT reachable, so its wall is a SITE wall with a door', () => {
    const r = reachable(['apps.xero.com', 'xero.com', 'refund.xero.com', 'go.xero.com', 'login.xero.com']);
    // The harm this fixes: the browser refuses apps.xero.com, so a SITE wall on it is the honest wall and
    // must be recordable and not clearable as "on the robot's list".
    expect(r['apps.xero.com']).toBe(false);
    // The fallback still does the job it was written for. `xero.com` and `topcashback.co.uk` are the sites'
    // OWN registrable domains, so a wall an agent writes loosely against either NAMES that site, and its
    // wall is a SIGN-IN, not a SITE. That is a different question from whether a URL on that exact host can
    // be opened, and narrowing it would have turned every loosely-written sign-in wall into a SITE wall for
    // Kevin: tests/agent-dispatch-blockers.test.js pins exactly that, with TopCashback's bare domain.
    expect(r['xero.com']).toBe(true);
    // And the hosts listed by name stay reachable: the fix narrows nothing it should not.
    expect(r['refund.xero.com']).toBe(true);
    expect(r['go.xero.com']).toBe(true);
    expect(r['login.xero.com']).toBe(true);
  });

  it('every host the browser allows under Xero, this file calls reachable', () => {
    const hosts = ['login.xero.com', 'go.xero.com', 'my.xero.com', 'central.xero.com',
                   'reporting.xero.com', 'refund.xero.com'];
    const browser = allowed(hosts.map(h => `https://${h}/`));
    const python = reachable(hosts);
    expect(hosts.map(h => python[h])).toEqual(browser);
  });
});
