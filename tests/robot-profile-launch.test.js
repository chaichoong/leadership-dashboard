// Every script that opens a robot browser profile opens it with the installed Google Chrome.
//
// 29 Nov 2026: Chrome 157 and later save sign-ins in a format Playwright's bundled Chromium cannot
// read, and Chromium deletes what it cannot read. scripts/signature-watch.js still used the bundled
// build, so each of its four runs a day signed the robot out of every site on its main profile.
// Kevin signed the robot in to Splitwise at 12:20, a robot read worked at 12:22, the watch ran at
// 12:23 and the profile then held no Splitwise cookie at all; a paid padel booking sat with no
// Splitwise entry and no texts. Proved on a copy of the profile: bundled Chromium 21 cookies -> 0,
// real Chrome 21 -> 19.
//
// So a script that names a profile under ~/.config/od/agent-browser and launches it must ask for
// channel 'chrome' (guarded by an existence check is fine: the fallback only runs with no Chrome).
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '..');
const SCRIPTS = join(ROOT, 'scripts');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === 'node_modules') continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(c|m)?js$|\.py$/.test(name)) out.push(p);
  }
  return out;
}

const ROBOT_PROFILE = /['"]agent-browser['"]|agent-browser\/|PROFILE_ROOT/;
const LAUNCH = /launchPersistentContext\s*\(/;
// channel: 'chrome', channel = 'chrome', or channel: chrome ? 'chrome' : undefined
const CHROME = /channel\s*[:=][^,;\n]*['"]chrome['"]/;

const launchers = walk(SCRIPTS)
  .map((p) => ({ p, src: readFileSync(p, 'utf8') }))
  .filter(({ src }) => ROBOT_PROFILE.test(src) && LAUNCH.test(src));

describe('robot browser profiles open in the installed Google Chrome', () => {
  it('finds the scripts that launch a robot profile (the scan itself works)', () => {
    const names = launchers.map(({ p }) => relative(ROOT, p));
    // Control: if the scan matched nothing it would pass for ever.
    expect(names).toContain('scripts/agent-browser.js');
    expect(names).toContain('scripts/signature-watch.js');
    expect(names.length).toBeGreaterThanOrEqual(5);
  });

  it.each(launchers.map(({ p, src }) => [relative(ROOT, p), src]))('%s asks for channel chrome', (_name, src) => {
    expect(src).toMatch(CHROME);
  });

  it('the signature watch turns the automation switch off as well', () => {
    const src = readFileSync(join(SCRIPTS, 'signature-watch.js'), 'utf8');
    const launch = src.slice(src.indexOf('launchPersistentContext(PROFILE'), src.indexOf('});', src.indexOf('launchPersistentContext(PROFILE')));
    expect(launch).toMatch(CHROME);
    expect(launch).toMatch(/ignoreDefaultArgs:[^\n]*'--enable-automation'/);
  });
});
