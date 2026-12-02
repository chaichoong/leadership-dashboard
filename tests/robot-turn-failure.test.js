// A Your turn that never opened its window (finding 20261118-agent-dispatch-1352).
// 1. The Robot sign-in app showed "The robot's window could not open: <error>" and logged nothing, so the
//    cause of the 18 Nov failure could not be found. It now writes that text and the handover's exit code to
//    the robot browser log as a handover-failed line. Driven through osascript and the real command.
// 2. The same card sent Kevin to "Replace a key" for a key the private register did not list. A plan that
//    sends him there must now name a key the register lists, or the plan gate refuses it.
// Every task id and key name here is invented.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = mkdtempSync(join(tmpdir(), 'od-turn-failure-'));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));
const require_ = createRequire(import.meta.url);
const b = require_(join(ROOT, 'scripts', 'agent-browser.js'));

const rows = file => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);

describe('a Your turn window that could not open leaves a line in the robot browser log', () => {
  it('handover-failed writes the task, the exit code and the words Kevin saw', () => {
    const ledger = join(DIR, 'runs-cli.jsonl');
    execFileSync(process.execPath, [join(ROOT, 'scripts', 'agent-browser.js'), 'handover-failed', '--task', 'recTurnFail000001',
      '--code', '1', '--message', "The robot's window could not open: BROWSER REFUSED: task is not approved"],
      { cwd: ROOT, env: { ...process.env, AGENT_BROWSER_LEDGER: ledger }, encoding: 'utf8' });
    const got = rows(ledger);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ cmd: 'handover-failed', task: 'recTurnFail000001', exitCode: 1,
      message: "The robot's window could not open: BROWSER REFUSED: task is not approved" });
    expect(got[0].at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('refuses a task that is not a record id, and writes nothing', () => {
    const ledger = join(DIR, 'runs-bad.jsonl');
    expect(() => execFileSync(process.execPath, [join(ROOT, 'scripts', 'agent-browser.js'), 'handover-failed', '--task', 'rec1;rm', '--code', '1'],
      { cwd: ROOT, env: { ...process.env, AGENT_BROWSER_LEDGER: ledger }, stdio: 'pipe' })).toThrow();
    expect(rows(ledger)).toHaveLength(0);
  });

  it('the app builds the command with every part quoted, and runTurn runs it before its alert (osascript)', () => {
    const scpt = join(DIR, 'r.scpt');
    execFileSync('osacompile', ['-o', scpt, join(ROOT, 'scripts', 'robot-signin.applescript')]);
    const nasty = `it's "broken" $(touch ${join(DIR, 'pwned')}); \`id\``;
    const cmd = execFileSync('osascript', ['-e',
      `set s to (load script POSIX file "${scpt}")\nreturn s's turnFailureCommand("recTurnFail000002", 7, ${JSON.stringify(nasty)})`],
      { encoding: 'utf8' }).trim();
    const ledger = join(DIR, 'runs-app.jsonl');
    execFileSync('/bin/bash', ['-c', cmd], { cwd: ROOT, env: { ...process.env, AGENT_BROWSER_LEDGER: ledger } });
    expect(existsSync(join(DIR, 'pwned'))).toBe(false);
    expect(rows(ledger)).toEqual([expect.objectContaining({ cmd: 'handover-failed', task: 'recTurnFail000002', exitCode: 7,
      message: "The robot's window could not open: " + nasty })]);
    const src = readFileSync(join(ROOT, 'scripts', 'robot-signin.applescript'), 'utf8');
    const turn = src.slice(src.indexOf('on runTurn(taskId)'), src.indexOf('end runTurn'));
    const logged = turn.indexOf('sh(turnFailureCommand(taskId, errNum, errMsg))');
    expect(logged).toBeGreaterThan(-1);
    expect(logged).toBeLessThan(turn.indexOf(`display alert "Your turn" message "The robot's window could not open: "`));
  });
});

describe('a plan that sends Kevin to Replace a key names a key the register lists', () => {
  const names = join(DIR, 'names.py');
  writeFileSync(names, 'print("example_api_key\\tExample: an invented key")\nprint("other_key\\tOther: another")\n');
  const broken = join(DIR, 'broken.py');
  writeFileSync(broken, 'import sys\nsys.exit("register unreadable")\n');
  const plan = extra => Object.assign({ site: 'example.test', why: 'paste the new key into + Replace a key in the Robot sign-in app',
    steps: [{ do: 'goto', url: 'https://example.test/keys' }] }, extra);
  const refusal = (p, script) => {
    const was = process.env.KEY_REGISTER_SCRIPT;
    process.env.KEY_REGISTER_SCRIPT = script;
    try { b.assertHandoverPlan(p); return 'ok'; } catch (e) { return String(e.message); } finally {
      if (was === undefined) delete process.env.KEY_REGISTER_SCRIPT; else process.env.KEY_REGISTER_SCRIPT = was;
    }
  };
  it('refuses a plan that names no key, or a key the register does not list', () => {
    expect(refusal(plan({}), names)).toMatch(/does not name the key/);
    expect(refusal(plan({ key: 'ebay_secret_not_listed' }), names)).toMatch(/"ebay_secret_not_listed", which the key register does not list/);
    // Named only in a step Kevin does, not in "why": still checked.
    expect(refusal(plan({ why: 'show the key', steps: [{ do: 'kevin', say: 'Paste it into + Replace a key in the Robot sign-in app.', untilText: 'Done' }] }), names))
      .toMatch(/does not name the key/);
  });
  it('passes a plan naming a listed key, and leaves a plan with no key alone', () => {
    expect(refusal(plan({ key: 'example_api_key' }), names)).toBe('ok');
    expect(refusal({ why: 'press Pay', steps: [{ do: 'goto', url: 'https://example.test/' }] }, broken)).toBe('ok');
  });
  // The attack on PR 1069: the guard was tied to three bare words, so other wordings passed and a house key was refused.
  const kevinSays = say => ({ site: 'example.test', why: 'show the new key on screen', steps: [{ do: 'goto', url: 'https://example.test/keys' },
    { do: 'kevin', say, untilText: 'Done' }] });
  it.each([
    'When it shows, Replace the key in Robot sign-in.',
    'When it shows, use replace-a-key.',
    'When it shows, use Replace key in the Robot sign-in app.',
    'When it shows, Replace an API key in Robot sign-in.',
    'Paste the new key into the robot sign-in app.',
    "Paste the key into the robot's sign-in app box.",
  ])('fires on any wording that sends Kevin to the app with a key: %s', (words) => {
    expect(refusal(kevinSays(words), names)).toMatch(/does not name the key/);
    expect(refusal({ ...kevinSays(words), key: 'example_api_key' }, names)).toBe('ok');
  });
  it.each([
    'Ask the tenant to replace a key for the front door.',
    'Use the key safe and the keyboard.',
    'Sign in to the robot sign-in app, then press Pay.',
  ])('leaves a house key, a key safe or a sign-in alone: %s', (words) => {
    expect(refusal(kevinSays(words), names)).toBe('ok');
  });
  it('a top-level "key" used for something else is not refused for that alone', () => {
    expect(refusal({ ...kevinSays('Press Send.'), key: 'Tab' }, names)).toBe('ok');
  });
  it('an unreadable register is a refusal, never a pass', () => {
    expect(refusal(plan({ key: 'example_api_key' }), broken)).toMatch(/could not read the key register's names/);
  });
});
