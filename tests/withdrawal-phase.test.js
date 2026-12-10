// THE WITHDRAWAL PHASE FOLLOWS KEVIN'S RULINGS (approved build recmWkW7gAbJVQuQu,
// finding 20261014-agent-dispatch-872, built 10 Dec 2026).
//
// The AI Agents page worked the Gradual Withdrawal phase out from the 7 Sep start
// date alone, so on 14 Oct it read "Every other day" while Kevin had ruled on 5 Oct
// to stay in Route away. From the first ruling on, the phase is the newest ruling
// on or before the day; the calendar never moves him on again. The daily estate
// drift check goes red when the newest brain Decisions file about the withdrawal
// has no dated line in WITHDRAWAL_RULINGS.
import { describe, it, expect, afterAll } from 'vitest';
import { createRequire } from 'module';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const A = require(resolve(ROOT, 'js/agent-accuracy.js'));
const { withdrawalPhase, WITHDRAWAL_RULINGS } = A;

describe('withdrawalPhase: the phase is Kevin\'s ruling, not the calendar', () => {
  it('14 Oct 2026 reads Route away on the 5 Oct ruling, not the calendar\'s Every other day', () => {
    const w = withdrawalPhase('2026-10-14', WITHDRAWAL_RULINGS);
    expect(w.week).toBe(6);
    expect(w.phase.name).toBe('Route away');
    expect(w.phase.cards).toBe(8);
    expect(w.source).toBe('ruling');
    expect(w.ruling.date).toBe('2026-10-05');
    expect(w.ruling.nextCheck).toBe('2026-10-15');
    expect(w.overdue).toBe(false);
    // Control: the calendar alone puts week 6 in Every other day, which is the bug.
    expect(withdrawalPhase('2026-10-14', []).phase.name).toBe('Every other day');
  });

  it('10 Dec 2026 reads Every other day on the 30 Nov step-back, not the calendar\'s Weekly review', () => {
    const w = withdrawalPhase('2026-12-10', WITHDRAWAL_RULINGS);
    expect(w.week).toBe(14);
    expect(w.phase.name).toBe('Every other day');
    expect(w.ruling.task).toBe('recPxnv1JDFH7hn3P');
    expect(w.ruling.nextCheck).toBe('2026-12-28');
    expect(withdrawalPhase('2026-12-10', []).phase.name).toBe('Weekly review');
  });

  it('past the next check with no newer ruling the ruled phase stands and the check is overdue', () => {
    const two = WITHDRAWAL_RULINGS.slice(0, 2);
    const w = withdrawalPhase('2026-10-16', two);
    expect(w.phase.name).toBe('Route away');
    expect(w.overdue).toBe(true);
    expect(w.ruling.nextCheck).toBe('2026-10-15');
    // On the check day itself it is not yet overdue.
    expect(withdrawalPhase('2026-10-15', two).overdue).toBe(false);
  });

  it('before the first ruling the calendar decides (10 Sep is Measure)', () => {
    const w = withdrawalPhase('2026-09-10', WITHDRAWAL_RULINGS);
    expect(w.week).toBe(1);
    expect(w.phase.name).toBe('Measure');
    expect(w.source).toBe('calendar');
    expect(w.noRuling).toBe(false);
  });

  it('a ruling dated in the future is ignored until its day', () => {
    const rulings = [...WITHDRAWAL_RULINGS.slice(0, 2),
      { date: '2026-10-20', phase: 'Weekly review', said: 'x', task: 'recX', nextCheck: '2026-11-01' }];
    expect(withdrawalPhase('2026-10-14', rulings).phase.name).toBe('Route away');
    expect(withdrawalPhase('2026-10-20', rulings).phase.name).toBe('Weekly review');
  });

  it('an empty or malformed list falls back to the calendar and says no ruling is recorded, never blank', () => {
    for (const bad of [[], null, undefined, 'nonsense', [{ date: 'yesterday', phase: 'Route away' }, { date: '2026-10-05', phase: 'Sprint' }, null]]) {
      const w = withdrawalPhase('2026-10-14', bad);
      expect(w.phase && w.phase.name).toBe('Every other day');
      expect(w.source).toBe('calendar');
      expect(w.noRuling).toBe(true);
      expect(w.ruling).toBe(null);
    }
  });

  it('a Date is read as the London calendar day (00:30 BST on 15 Oct is 15 Oct)', () => {
    const w = withdrawalPhase(new Date('2026-10-14T23:30:00Z'), WITHDRAWAL_RULINGS);
    expect(w.today).toBe('2026-10-15');
    expect(w.ruling.date).toBe('2026-10-15');
  });

  it('every ruling line is whole: a real day, a phase the plan knows, its task and next check', () => {
    const names = A.WITHDRAWAL_PHASES.map(p => p.name);
    for (const r of WITHDRAWAL_RULINGS) {
      expect(r.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(names).toContain(r.phase);
      expect(r.task).toMatch(/^rec[A-Za-z0-9]{14}$/);
      expect(r.nextCheck > r.date).toBe(true);
    }
  });

  it('the AI Agents page takes the phase from withdrawalPhase, not its own calendar', () => {
    const html = readFileSync(resolve(ROOT, 'os/agents/index.html'), 'utf8');
    expect(html).toMatch(/A\.withdrawalPhase\(new Date\(now\), A\.WITHDRAWAL_RULINGS\)/);
    expect(html).not.toMatch(/WITHDRAWAL_PHASES\.find/);
    expect(html).toMatch(/agent-accuracy\.js\?v=10/);
  });
});

describe('agent-estate-drift: a Gradual Withdrawal ruling with no line in WITHDRAWAL_RULINGS goes red', () => {
  const SCRIPT = resolve(ROOT, 'scripts/agent-estate-drift.py');
  const TMP = mkdtempSync(join(tmpdir(), 'withdrawal-drift-'));
  afterAll(() => rmSync(TMP, { recursive: true, force: true }));
  const code = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("d", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(m.withdrawal_ruling_behind(sys.argv[2], sys.argv[3])))
`;
  function check(decisions, repo) {
    const r = spawnSync('python3', ['-c', code, SCRIPT, decisions, repo], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout);
  }
  function box(files) {
    const d = mkdtempSync(join(TMP, 'b-'));
    mkdirSync(join(d, 'Decisions'));
    for (const f of files) writeFileSync(join(d, 'Decisions', f), '# ruling\n');
    return join(d, 'Decisions');
  }

  it('the real rulings list covers the newest ruling in a folder like the live one', () => {
    const dec = box(['2026-10-01 Gradual Withdrawal moved from Measure to Route away at checkpoint 1.md',
      '2026-10-05 Gradual Withdrawal stays in Route away to 15 October at checkpoint 2.md']);
    expect(check(dec, ROOT)).toEqual([0, '']);
  });

  it('a newer Gradual Withdrawal file with no dated line is red and names the file', () => {
    const dec = box(['2026-10-05 Gradual Withdrawal stays in Route away to 15 October at checkpoint 2.md',
      '2027-01-04 Gradual Withdrawal moves to Weekly review at checkpoint 5.md']);
    const [c, msg] = check(dec, ROOT);
    expect(c).toBe(1);
    expect(msg).toMatch(/2027-01-04 Gradual Withdrawal moves to Weekly review/);
  });

  it('an unreadable Decisions folder or a missing rulings list is NOT CHECKED, never a pass', () => {
    expect(check(join(TMP, 'no-such-folder'), ROOT)[0]).toBe(2);
    const dec = box(['2026-10-05 Gradual Withdrawal stays.md']);
    const repo = mkdtempSync(join(TMP, 'repo-'));
    mkdirSync(join(repo, 'js'));
    writeFileSync(join(repo, 'js', 'agent-accuracy.js'), '// no list here\n');
    const [c, msg] = check(dec, repo);
    expect(c).toBe(2);
    expect(msg).toMatch(/NOT CHECKED/);
  });

  it('the whole drift run exits 1 on it, so the 07:00 job goes red', () => {
    const e = join(TMP, 'estate');
    const agents = join(e, 'agents'), skills = join(e, 'skills'), tasks = join(e, 'tasks'), brain = join(e, 'brain'), repo = join(e, 'repo'), memory = join(e, 'memory');
    mkdirSync(agents, { recursive: true });
    for (const h of ['od-ceo', 'worker-writer', ...Array.from({ length: 15 }, (_, i) => `dept-${i}`)]) writeFileSync(join(agents, `${h}.md`), `# ${h}\nclean\n`);
    writeFileSync(join(agents, 'ESTATE.md'), '# Estate\n\nAs at: 2027-02-01\n');
    for (const s of ['ceo', 'huddle', 'agent-gate']) { mkdirSync(join(skills, s), { recursive: true }); writeFileSync(join(skills, s, 'SKILL.md'), '# s\nclean\n'); }
    for (const t of ['ceo-agent', 'ceo-huddle', 'ceo-memory-sweep', 'agent-dispatch', 'task-manager-board', 'daily-ops', 'monthly-rent-due-date']) { mkdirSync(join(tasks, t), { recursive: true }); writeFileSync(join(tasks, t, 'SKILL.md'), '# t\nclean\n'); }
    mkdirSync(join(brain, 'Knowledge'), { recursive: true });
    mkdirSync(join(brain, 'Decisions'), { recursive: true });
    for (const b of ['founder-profile.md', 'current-priorities.md', 'constraints-and-red-lines.md', 'Knowledge/escalation-policy.md', 'Knowledge/daily-triage-doctrine.md']) writeFileSync(join(brain, b), '# b\nclean\n');
    writeFileSync(join(brain, 'Decisions', '2027-01-04 Gradual Withdrawal moves to Weekly review at checkpoint 5.md'), '# ruling\n');
    mkdirSync(join(repo, 'scripts', 'slack-automation'), { recursive: true });
    writeFileSync(join(repo, 'scripts/slack-automation/money-daily-worker.js'), '// clean\n');
    mkdirSync(join(repo, 'js'));
    writeFileSync(join(repo, 'js', 'agent-accuracy.js'), readFileSync(resolve(ROOT, 'js/agent-accuracy.js'), 'utf8'));
    writeFileSync(join(e, 'CLAUDE.md'), '# global\nclean\n');
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, 'MEMORY.md'), '- clean\n');
    const r = spawnSync('python3', [SCRIPT, '--json', '--agents', agents, '--skills', skills, '--tasks', tasks,
      '--brain', brain, '--repo', repo, '--claude-md', join(e, 'CLAUDE.md'), '--memory', memory,
      '--now', '2027-01-05T12:00:00', '--brain-pages', 'off'], { encoding: 'utf8' });
    const json = JSON.parse(r.stdout);
    expect(json.withdrawal.code, r.stderr).toBe(1);
    expect(json.withdrawal.message).toMatch(/WITHDRAWAL BEHIND/);
    expect(r.status).toBe(1);
  });
});
