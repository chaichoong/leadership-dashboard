import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';

// claude-login-watch.py (22 Dec 2026). The Mac's own Claude sign-in ran out at 03:23 UTC on
// 20 Dec, every phone door's link died at 06:31, and the doors kept printing "Ready", so
// nothing went red until Kevin's phone was refused the next day. The reminder and launchctl
// are stubs here, so no test can ping his phone or restart a real door. Every name, id and
// date below is invented; the log lines copy the real shape of the 20 Dec failure.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = resolve(ROOT, 'scripts/claude-login-watch.py');
const NOW = '2027-03-10T12:00:00+00:00';
const ms = (iso) => Date.parse(iso);
const TOKEN = 'sk-ant-PLANTED-refresh-0123456789';

let dir;
let calls;
const DOOR_A = 'com.kevinbrittain.agent-door-test-room';
const DOOR_B = 'com.kevinbrittain.agent-door-test-desk';
const SERVER = 'com.kevinbrittain.remote-control-server';

const log = (name) => join(dir, 'logs', `${name}.log`);
const plist = (label, out) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<key>StandardOutPath</key><string>${out}</string></dict></plist>`;
const started = (when, who) => `${when} starting ${who} door\n\u001b[7A\u001b[J·✔︎· Ready · test · HEAD\n`;
const died = '\u001b[8A\u001b[J[06:31:36] Session failed: RemoteIO: transport closed permanently (code 401) cse_01FAKEFAKEFAKE\n';
const signedOut = '[06:31:51] Error: Failed to refresh session cse_01FAKE token: Remote Control is only available with claude.ai subscriptions. Please use `/login` to sign in.\n';

function credential(oauth) {
  const p = join(dir, 'credential.json');
  writeFileSync(p, JSON.stringify({ mcpOAuth: {}, claudeAiOauth: oauth }));
  return p;
}
const signedInUntil = (iso) => credential({
  accessToken: 'sk-ant-PLANTED-access', refreshToken: TOKEN, expiresAt: ms(NOW) + 3600e3,
  refreshTokenExpiresAt: ms(iso), scopes: ['user:inference', 'user:sessions:claude_code'],
});
const CLI_IN = '{"loggedIn": true, "authMethod": "claude.ai"}';
const CLI_OUT = '{"loggedIn": false, "authMethod": "none"}';

function run({ cred, cli = CLI_IN, args = [], now = NOW, state, unloaded = '' } = {}) {
  const env = {
    ...process.env,
    HOME: join(dir, 'home'),
    CLAUDE_LOGIN_WATCH_NOW: now,
    CLAUDE_LOGIN_WATCH_STATE: state || join(dir, 'state.json'),
    CLAUDE_LOGIN_WATCH_NUDGE: join(dir, 'stub.sh'),
    CLAUDE_LOGIN_WATCH_LAUNCHCTL: join(dir, 'stub.sh'),
    CLAUDE_LOGIN_WATCH_AUTH_STATUS: cli,
    TZ: 'Europe/London',
    UNLOADED: unloaded,
  };
  if (cred) env.CLAUDE_LOGIN_WATCH_CREDENTIAL = cred;
  const res = spawnSync('python3', [SCRIPT, ...args], { encoding: 'utf8', env });
  const made = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) : [];
  rmSync(calls, { force: true });
  return { code: res.status, out: res.stdout + res.stderr, calls: made };
}
const restarts = (r) => r.calls.filter((c) => c.startsWith('kickstart'));
// The stub answers 0 to launchctl print, so every test door reads as loaded.
const nudges = (r) => r.calls.filter((c) => /^(raise|clear) claude-login/.test(c));
const raised = (r) => r.calls.filter((c) => c.startsWith('raise '));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'claude-login-'));
  calls = join(dir, 'calls.txt');
  const agents = join(dir, 'home', 'Library', 'LaunchAgents');
  mkdirSync(agents, { recursive: true });
  mkdirSync(join(dir, 'logs'));
  writeFileSync(join(dir, 'stub.sh'), `#!/bin/bash\necho "$*" >> "${calls}"\n[ "$1" = print ] && [ -n "$UNLOADED" ] && [ "\${2##*/}" = "$UNLOADED" ] && exit 113\nexit 0\n`);
  chmodSync(join(dir, 'stub.sh'), 0o755);
  writeFileSync(join(agents, `${DOOR_A}.plist`), plist(DOOR_A, log('a')));
  writeFileSync(join(agents, `${DOOR_B}.plist`), plist(DOOR_B, log('b')));
  writeFileSync(join(agents, `${SERVER}.plist`), plist(SERVER, log('server')));
  // Not a door: the watch must never read or restart it.
  writeFileSync(join(agents, 'com.kevinbrittain.some-other-job.plist'), plist('com.kevinbrittain.some-other-job', log('other')));
  writeFileSync(log('other'), started('2027-03-01 08:00:00', 'Other') + died);
  for (const n of ['a', 'b', 'server']) writeFileSync(log(n), started('2027-03-01 08:00:00', n));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('claude-login-watch: the end date', () => {
  it('healthy: clears the reminder, restarts nothing, never prints a token', () => {
    const r = run({ cred: signedInUntil('2027-03-30T10:07:00Z') });
    expect(r.code).toBe(0);
    expect(r.out).toContain('claude-login: HEALTHY, signed in until Tue 30 Mar at 11:07');
    expect(r.out).toMatch(/DOORS\s+3 read, 0 signed out since their last start, 0 dropped/);
    expect(nudges(r)).toEqual(['clear claude-login', 'clear claude-login-down']);
    expect(restarts(r)).toEqual([]);
    expect(r.out).not.toContain('PLANTED');
  });

  it('due: a week ahead, one reminder naming the date and the one step', () => {
    const r = run({ cred: signedInUntil('2027-03-15T10:07:00Z') });
    expect(r.code).toBe(0);
    expect(r.out).toContain('claude-login: DUE, renew before Mon 15 Mar at 10:07');
    expect(nudges(r)[0]).toBe('clear claude-login-down');
    const [raise] = raised(r);
    expect(raise).toMatch(/^raise claude-login It runs out Mon 15 Mar at 10:07\. When it does, your phone's agent chats stop\./);
    expect(raise).toContain('click Authorize');
  });

  it('the 20 Dec shape: tokens wiped, every door dead, reminder raised, run red, nothing restarted', () => {
    for (const n of ['a', 'b']) writeFileSync(log(n), started('2027-03-01 08:00:00', n) + died);
    writeFileSync(log('server'), started('2027-03-01 08:00:00', 'server') + signedOut + died);
    const cred = credential({ accessToken: '', refreshToken: '', expiresAt: 0, refreshTokenExpiresAt: ms('2027-03-09T03:23:10Z') });
    const r = run({ cred, cli: CLI_OUT });
    expect(r.code).toBe(1);
    expect(r.out).toContain('LOGIN       no claude.ai sign-in is stored on this Mac');
    expect(r.out).toMatch(/DOORS\s+3 read, 1 signed out since their last start, 3 dropped/);
    expect(r.out).toContain('claude-login: BROKEN');
    expect(nudges(r)[0]).toBe('clear claude-login');
    // Its own key, so the break pings even while last week's "renew" reminder is still open.
    expect(raised(r)).toEqual([expect.stringMatching(/^raise claude-login-down Your phone's agent chats are down: no claude.ai sign-in is stored/)]);
    expect(restarts(r)).toEqual([]);
  });

  it('past its end date with tokens still stored is broken too', () => {
    const r = run({ cred: signedInUntil('2027-03-10T11:59:00Z') });
    expect(r.code).toBe(1);
    expect(r.out).toContain('the sign-in ran out Wed 10 Mar at 11:59');
  });

  it('the CLI saying signed out wins over a keychain that looks fine', () => {
    const r = run({ cred: signedInUntil('2027-03-30T10:07:00Z'), cli: CLI_OUT });
    expect(r.code).toBe(1);
    expect(r.out).toContain('the CLI says it is signed out');
  });

  it('a robot key or API key is not the doors\' sign-in', () => {
    const r = run({ cred: signedInUntil('2027-03-30T10:07:00Z'), cli: '{"loggedIn": true, "authMethod": "apiKey"}' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('claude-login: BROKEN');
  });
});

describe('claude-login-watch: a blind check is red, and never Kevin\'s job', () => {
  it('an unreadable sign-in is UNKNOWN: red, no reminder', () => {
    const r = run({ cred: join(dir, 'missing.json') });
    expect(r.code).toBe(1);
    expect(r.out).toContain('claude-login: UNKNOWN');
    expect(nudges(r)).toEqual([]);
  });

  it('a sign-in with no end date cannot warn ahead, so it is UNKNOWN', () => {
    const r = run({ cred: credential({ accessToken: 'x', refreshToken: TOKEN }) });
    expect(r.code).toBe(1);
    expect(r.out).toContain('no early warning is possible');
    expect(nudges(r)).toEqual([]);
  });

  it('a door whose log cannot be read turns the run red but never blocks the 7-day warning', () => {
    rmSync(log('b'));
    const r = run({ cred: signedInUntil('2027-03-15T10:07:00Z') });
    expect(r.code).toBe(1);
    expect(r.out).toContain('agent-door-test-desk: log unreadable');
    expect(r.out).toContain('claude-login: DUE, renew before Mon 15 Mar at 10:07; door log unreadable: agent-door-test-desk');
    expect(raised(r)).toEqual([expect.stringMatching(/^raise claude-login It runs out/)]);
  });

  it('an end date no clock can hold is UNKNOWN, not a crash', () => {
    const r = run({ cred: credential({ accessToken: 'x', refreshToken: TOKEN, refreshTokenExpiresAt: 1e20 }) });
    expect(r.code).toBe(1);
    expect(r.out).toContain('claude-login: UNKNOWN');
    expect(r.out).not.toContain('Traceback');
  });
});

describe('claude-login-watch: restarts only what Kevin\'s sign-in should bring back', () => {
  it('a door dead since its last start is restarted once the sign-in is back; an older death is ignored', () => {
    writeFileSync(log('a'), started('2027-03-01 08:00:00', 'a') + signedOut + died);
    writeFileSync(log('b'), started('2027-02-20 08:00:00', 'b') + signedOut + started('2027-03-01 08:00:00', 'b'));
    const r = run({ cred: signedInUntil('2027-03-30T10:07:00Z') });
    expect(r.code).toBe(0);
    expect(restarts(r)).toEqual([`kickstart -k gui/${process.getuid()}/${DOOR_A}`]);
    expect(r.out).toContain('RESTART     agent-door-test-room (sign-in is back): done');
  });

  it('a door that dies again after its one restart is broken, not restarted for ever', () => {
    writeFileSync(log('a'), started('2027-03-01 08:00:00', 'a') + signedOut);
    run({ cred: signedInUntil('2027-03-30T10:07:00Z') });
    const again = run({ cred: signedInUntil('2027-03-30T10:07:00Z') });
    expect(restarts(again)).toEqual([]);
    expect(again.code).toBe(1);
    expect(raised(again)[0]).toContain('these doors are signed out: agent-door-test-room');
  });

  it('a new sign-in restarts every door once, so each carries it', () => {
    run({ cred: signedInUntil('2027-03-12T10:07:00Z') });
    const renewed = run({ cred: signedInUntil('2027-04-07T10:07:00Z') });
    expect(restarts(renewed).map((c) => c.split('/').pop()).sort()).toEqual([DOOR_B, DOOR_A, SERVER].sort());
    const next = run({ cred: signedInUntil('2027-04-07T10:07:00Z') });
    expect(restarts(next)).toEqual([]);
  });

  // Review, 22 Dec 2026: on 21 Nov two doors logged this 401 when one chat dropped after a
  // 35-minute reconnect, with the sign-in valid, and went straight back to Ready. Acting on
  // it would restart working doors, killing their other chats, then nag Kevin hourly.
  it('a 401 on one chat of a working door is shown, never acted on', () => {
    writeFileSync(log('a'), started('2027-03-01 08:00:00', 'a')
      + '[1A\u001b[J[08:53:07] Reconnected after 35m 39s\n' + died + '·✔︎· Ready · test · HEAD\n');
    run({ cred: signedInUntil('2027-03-30T10:07:00Z') });
    const r = run({ cred: signedInUntil('2027-03-30T10:07:00Z') });
    expect(r.code).toBe(0);
    expect(restarts(r)).toEqual([]);
    expect(r.out).toMatch(/DOORS\s+3 read, 0 signed out since their last start, 1 dropped/);
    expect(r.out).toContain('claude-login: HEALTHY');
  });

  it('a state file that cannot be written means no restart, so no hourly restart loop', () => {
    writeFileSync(log('a'), started('2027-03-01 08:00:00', 'a') + signedOut);
    writeFileSync(join(dir, 'blocker'), 'a file where a folder should be');
    const r = run({ cred: signedInUntil('2027-03-30T10:07:00Z'), state: join(dir, 'blocker', 'state.json') });
    expect(restarts(r)).toEqual([]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('the state file cannot be written');
  });

  it('a refresh that nudges the end date is the same sign-in: no second restart', () => {
    writeFileSync(log('a'), started('2027-03-01 08:00:00', 'a') + signedOut);
    run({ cred: signedInUntil('2027-03-30T10:07:00Z') });
    const r = run({ cred: signedInUntil('2027-03-30T10:07:00.001Z') });
    expect(restarts(r)).toEqual([]);
    expect(r.out).toContain('claude-login: BROKEN');
  });

  // Review round 2, 22 Dec 2026: an unloaded door file must not end up "down" an hour later.
  it('a door not loaded in launchd is left out of restarts and never reads as down', () => {
    writeFileSync(log('a'), started('2027-03-01 08:00:00', 'a') + signedOut);
    const first = run({ cred: signedInUntil('2027-03-30T10:07:00Z'), unloaded: DOOR_A });
    const next = run({ cred: signedInUntil('2027-03-30T10:07:00Z'), unloaded: DOOR_A });
    for (const r of [first, next]) {
      expect(restarts(r)).toEqual([]);
      expect(r.out).toContain('agent-door-test-room: not loaded in launchd, left alone');
      expect(r.out).toContain('claude-login: HEALTHY');
      expect(r.code).toBe(0);
    }
  });

  it('a small move in the end date is not a new sign-in', () => {
    run({ cred: signedInUntil('2027-03-30T10:07:00Z') });
    const moved = run({ cred: signedInUntil('2027-03-31T10:07:00Z') });
    expect(restarts(moved)).toEqual([]);
  });

  it('a dry run reports and changes nothing', () => {
    writeFileSync(log('a'), started('2027-03-01 08:00:00', 'a') + signedOut);
    const r = run({ cred: signedInUntil('2027-03-15T10:07:00Z'), args: ['--dry-run'] });
    expect(r.calls).toEqual([]);
    expect(existsSync(join(dir, 'state.json'))).toBe(false);
    expect(r.out).toContain('dry run, not restarted');
  });
});

// ─── The DESKTOP app's own sign-in (finding 20261227-agent-dispatch-1811/1819) ───
//
// WHY: the Claude desktop app's sign-in died at 09:05 on 26 Dec 2026. That sign-in
// is not the CLI's, and it is the one every scheduled task runs on. The app kept
// running, mac-guard said HEALTHY, this watch said HEALTHY, and daily-ops, the
// build slot and the afternoon build slot were skipped for four days until Kevin
// noticed himself. The app writes the refusal into its own log every time.
//
// The log lines below copy the real shape of 26 to 30 Dec 2026 (main1.log).
describe('claude-login-watch: the desktop app sign-in', () => {
  const appDir = () => join(dir, 'home', 'Library', 'Logs', 'Claude');
  const appLog = (name, text) => {
    mkdirSync(appDir(), { recursive: true });
    writeFileSync(join(appDir(), name), text);
  };
  const SKIP = '2027-03-09 07:00:25 [info] [CCDScheduledTasks] Skipping a dispatch: sign_in_required (active=0, limit=0)\n';
  const STALE = '2027-03-09 06:59:01 [error] [CCD] Failed to warm session local_fake: OAuthError (session_stale_relogin detail=GET /authorize reports this sign-in as too old)\n';
  const RAN = (when) => `${when} [info] [CCDScheduledTasks] Confirmed task run for: daily-ops\n`;
  const SPAWN = (when) => `${when} [info] [CCDScheduledTasks] Spawning new session for scheduled task daily-ops { cronExpression: '0 7 * * *' }\n`;
  const healthy = () => ({ cred: signedInUntil('2027-03-30T10:07:00Z') });
  const appCalls = (r) => r.calls.filter((c) => c.includes('claude-app-signin-down'));

  it('a skip newer than the last run is BROKEN, with its own reminder, even when the doors are fine', () => {
    appLog('main.log', RAN('2027-03-08 07:04:03') + SKIP);
    const r = run(healthy());
    expect(r.code).toBe(1);
    expect(r.out).toContain('claude-login: BROKEN');
    expect(r.out).toContain('every scheduled task is skipped');
    expect(appCalls(r)).toEqual([
      expect.stringMatching(/^raise claude-app-signin-down .*Open the Claude app on the Mac mini and sign in again/),
    ]);
    // The doors are genuinely fine, so their own reminders are cleared, not raised.
    expect(raised(r)).toEqual([expect.stringContaining('claude-app-signin-down')]);
  });

  it('a session_stale_relogin line counts the same as a skip', () => {
    appLog('main.log', RAN('2027-03-08 07:04:03') + STALE);
    const r = run(healthy());
    expect(r.code).toBe(1);
    expect(r.out).toContain('claude-login: BROKEN');
    expect(appCalls(r)).toEqual([expect.stringContaining('raise claude-app-signin-down')]);
  });

  it('a confirmed run after the skip clears it', () => {
    appLog('main.log', SKIP + RAN('2027-03-09 07:04:03'));
    const r = run(healthy());
    expect(r.code).toBe(0);
    expect(r.out).toContain('claude-login: HEALTHY');
    expect(appCalls(r)).toEqual(['clear claude-app-signin-down']);
  });

  // A spawn is only an attempt. On 26 Dec the app spawned nothing and skipped; the
  // line that proves a run is "Confirmed task run for".
  it('a spawn with no confirmed run does not clear a skip', () => {
    appLog('main.log', SKIP + SPAWN('2027-03-09 07:04:02'));
    const r = run(healthy());
    expect(r.code).toBe(1);
    expect(appCalls(r)).toEqual([expect.stringContaining('raise claude-app-signin-down')]);
  });

  // The app rotates main.log to main1.log. A run recorded in the older file still
  // counts, and a skip in the newer one still fires.
  it('reads across a log rotation, newest line wins', () => {
    appLog('main1.log', RAN('2027-03-08 07:04:03'));
    appLog('main.log', SKIP);
    expect(run(healthy()).code).toBe(1);
    appLog('main.log', SKIP + RAN('2027-03-09 08:00:00'));
    const back = run(healthy());
    expect(back.code).toBe(0);
    expect(appCalls(back)).toEqual(['clear claude-app-signin-down']);
  });

  // This watch also runs where the Claude app is not installed. No log is not a fault.
  it('no desktop app log raises and clears nothing', () => {
    const r = run(healthy());
    expect(r.code).toBe(0);
    expect(r.out).toContain('no desktop app log in');
    expect(appCalls(r)).toEqual([]);
  });

  it('a dry run reports the app sign-in and raises nothing', () => {
    appLog('main.log', RAN('2027-03-08 07:04:03') + SKIP);
    const r = run({ ...healthy(), args: ['--dry-run'] });
    expect(r.calls).toEqual([]);
    expect(r.out).toContain('claude-login: BROKEN');
  });
});
