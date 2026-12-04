// THE WAITING ROOM HAS A THRESHOLD (finding 20261110-queue-fixer-1264).
//
// The overflow count reached the morning report every day and nothing told Kevin whether the pile
// was being worked: 427 standing still and 427 climbing by 40 a week read exactly the same. So
// `findings.py overflow count --json` now carries the GROWTH over 7 days and whose refusals most
// of them are, scripts/estate-status.py turns its row red past Kevin's 25 a week (17 Nov 2026,
// WAITING_ROOM_GROWTH), and the 09:00 brief carries ONE line, only on red.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FINDINGS = join(ROOT, 'scripts', 'findings.py');
const WORKER = readFileSync(resolve(ROOT, 'scripts/slack-automation/money-daily-worker.js'), 'utf8');

// ── The count: driven through the real script over a scratch log ──────────────────────────────
function countWith(oldN, newN, { breakLog = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'od-overflow-'));
  const log = join(dir, 'overflow.jsonl');
  const queue = join(dir, 'queue.jsonl');
  const lines = [];
  for (let i = 0; i < oldN; i++) lines.push(JSON.stringify({ ts: '2026-10-01T09:00:00Z', routine: 'agent-dispatch', severity: 'medium', title: `old ${i}` }));
  for (let i = 0; i < newN; i++) lines.push(JSON.stringify({ ts: '2026-12-02T09:00:00Z', routine: 'queue-fixer', severity: 'medium', title: `new ${i}` }));
  writeFileSync(log, `${lines.join('\n')}\n`);
  writeFileSync(queue, '');
  const out = execFileSync('python3', [FINDINGS, 'overflow', 'count', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, FINDINGS_OVERFLOW_FILE: breakLog ? dir : log, FINDINGS_FILE: queue },
  });
  return JSON.parse(out);
}

describe('findings.py overflow count carries the growth, not only the count', () => {
  it('counts the refusals nobody sorted, and how many of them are new this week', () => {
    const r = countWith(10, 26);
    expect(r.refused).toBe(36);
    expect(r.refused7dAgo).toBe(10);
    expect(r.growth7d).toBe(26);
  });

  it('names the routine most of the unsorted refusals came from, with its share', () => {
    const r = countWith(10, 26);
    expect(r.topRoutine.routine).toBe('queue-fixer');
    expect(r.topRoutine.lines).toBe(26);
    expect(r.topRoutine.share).toBeCloseTo(26 / 36, 2);
  });

  it('a log that cannot be read gives null, never a zero: an unread pile is not a cleared one', () => {
    const r = countWith(10, 26, { breakLog: true });
    expect(r.refused).toBeNull();
    expect(r.growth7d).toBeNull();
    expect(r.refused7dAgo).toBeNull();
    expect(r.error).not.toBe('');
  });
});

// ── The brief's one line: only on red ─────────────────────────────────────────────────────────
function pick(n) {
  const m = WORKER.match(new RegExp(`\\n(?:async )?function ${n}\\([\\s\\S]*?\\n\\}`))
    || WORKER.match(new RegExp(`\\nconst ${n} = [^\\n]*;`));
  if (!m) throw new Error(`${n} not found in money-daily-worker.js`);
  return m[0];
}
const HELPERS = ['slackEsc', 'WAITING_ROOM_KEY', 'ROBOT_NAMES', 'waitingRoomText'];
let waitingRoomText;
let WAITING_ROOM_KEY;
beforeAll(() => {
  // A helper the worker does not carry must fail each test BY NAME, never skip the file: a
  // back-test can only name a test it can see.
  try {
    // eslint-disable-next-line no-new-func
    const W = new Function(`${HELPERS.map(pick).join('\n')}\nreturn { ${HELPERS.join(', ')} };`)();
    waitingRoomText = W.waitingRoomText;
    WAITING_ROOM_KEY = W.WAITING_ROOM_KEY;
  } catch (e) {
    const why = String((e && e.message) || e);
    waitingRoomText = () => { throw new Error(why); };
    WAITING_ROOM_KEY = `unreadable: ${why}`;
  }
});

const row = payload => ({ fields: { Key: 'findings-waiting-room', Payload: JSON.stringify(payload) } });
const GREEN = { refused: 427, growth7d: 25, oldest: '2026-08-26', threshold: 25, topRoutine: { routine: 'agent-dispatch', lines: 369, share: 0.752 } };

describe("the 09:00 brief carries the waiting room only when it is growing", () => {
  it('reads the same key estate-status.py writes', () => {
    expect(WAITING_ROOM_KEY).toBe('findings-waiting-room');
  });

  it('green says nothing at all: a backlog the fixer keeps up with is the fixer\'s own job', () => {
    expect(waitingRoomText(row(GREEN), '2026-12-04')).toBe('');
    expect(waitingRoomText(row({ ...GREEN, growth7d: 0 }), '2026-12-04')).toBe('');
    expect(waitingRoomText(row({ ...GREEN, growth7d: -12 }), '2026-12-04')).toBe('');
  });

  it('one line past the threshold, with the figure, the growth and whose refusals they are', () => {
    const text = waitingRoomText(row({ ...GREEN, growth7d: 31 }), '2026-12-04');
    expect(text).toContain('427 refused fixes, up 31 this week');
    expect(text).toContain("the robot dispatcher's (75%)");
  });

  it('a routine with no plain robot name is named as it is, never dropped', () => {
    const text = waitingRoomText(row({ ...GREEN, growth7d: 40, topRoutine: { routine: 'phase-2', lines: 8, share: 0.5 } }), '2026-12-04');
    expect(text).toContain("phase-2's (50%)");
  });

  it('NOT CHECKED is said in words: silence would read as a cleared waiting room', () => {
    expect(waitingRoomText(row({ notChecked: true, error: 'no such file' }), '2026-12-04'))
      .toMatch(/NOT CHECKED/);
  });

  it('a missing, damaged or unreadable row says nothing here: the other rows already say so', () => {
    expect(waitingRoomText(undefined, '2026-12-04')).toBe('');
    expect(waitingRoomText(null, '2026-12-04')).toBe('');
    expect(waitingRoomText({ fields: { Payload: '{oops' } }, '2026-12-04')).toBe('');
    expect(waitingRoomText(row({ refused: 427 }), '2026-12-04')).toBe('');
  });
});
