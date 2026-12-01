import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BROWSER = resolve(ROOT, 'scripts/agent-browser.js');

// EVERY XERO HOST IS ONE SITE (finding 20261129-agent-dispatch-1496, round 3 of 20261005-agent-dispatch-750).
// The Xero entry listed its app hosts by name, twice, and was one short both times: on 29 Nov 2026 the robot
// was signed in to Xero and `read --url https://refund.xero.com/charities` was still refused "not on the
// allowlist", so task recW01dJGmEpNmdpZ had no door for a third spell. The entry now covers xero.com, which
// hostAllowed matches by sub-domain, so a host nobody has listed yet is covered.
// No browser is launched and no network door is opened: hostAllowed is read out of the module.

function allowed(urls) {
  const code = `
    const m = require(${JSON.stringify(BROWSER)});
    const fn = m.hostAllowed || (m.__test && m.__test.hostAllowed);
    console.log(JSON.stringify(${JSON.stringify(urls)}.map(u => !!fn(u))));
  `;
  const out = execFileSync('node', ['-e', code], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
                                                  env: { ...process.env, AGENT_BROWSER_SITES: '' } });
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

  it('does not let a look-alike domain through', () => {
    expect(allowed(['https://xero.com.fixture-phish.test/login',
                    'https://notxero.com/',
                    'https://fixture-xero.test/',
                    'https://go.xero.com.evil.example/Settings'])).toEqual([false, false, false, false]);
  });
});
