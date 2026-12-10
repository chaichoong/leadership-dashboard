// The agent estate drift check. Kevin, 7 Sep 2026: "I haven't really been using
// my CEO at all because I felt that he is outdated." The CEO's own file was
// fresh; the door he talked to him through, the brain files the CEO loaded
// first, the 09:00 brief worker's prompt and eight of eleven heads still carried
// rules retired weeks earlier. On 4 Sep the brief handed a credit card payment
// to Mica. Nothing errored, because a prompt cannot know it is stale.
//
// This drives the real Python against a fake estate so the three verdicts are
// proven: stale wording fires, a ruling newer than ESTATE.md's stamp fires, and
// a scan that can see almost nothing exits 2 rather than reading as clean.
//
// 21 Sep 2026: the scan also reads Kevin's global ~/.claude/CLAUDE.md and the
// project memory folder, because every session loads them before it acts and
// the memory still told sessions to route to Mica and post to #agent-approvals
// after the agent files were cleaned. Memory topic files keep history on
// purpose, so a dated SUPERSEDED marker line ends the scan of a TOPIC file;
// MEMORY.md and CLAUDE.md are fully live.
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(__dirname, '../scripts/agent-estate-drift.py');
const ROOT = mkdtempSync(join(tmpdir(), 'estatedrift-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

let n = 0;
let box;
function estate(opts = {}) {
  box = join(ROOT, String(++n));
  const agents = join(box, 'agents');
  const skills = join(box, 'skills');
  const tasks = join(box, 'tasks');
  const brain = join(box, 'brain');
  const repo = join(box, 'repo');
  const claudeMd = join(box, 'CLAUDE.md');
  const memory = join(box, 'memory');
  // 17 strategic files + 3 skills + 7 tasks + 5 brain + 1 worker = 33 surfaces,
  // plus CLAUDE.md, MEMORY.md and one topic file, which do not count toward the floor.
  mkdirSync(agents, { recursive: true });
  const heads = ['od-ceo', 'worker-writer', ...Array.from({ length: 15 }, (_, i) => `dept-${i}`)];
  for (const h of heads) writeFileSync(join(agents, `${h}.md`), `# ${h}\nRoute to the right agent.\n`);
  for (const s of ['ceo', 'huddle', 'agent-gate']) {
    mkdirSync(join(skills, s), { recursive: true });
    writeFileSync(join(skills, s, 'SKILL.md'), '# skill\nclean\n');
  }
  for (const t of ['ceo-agent', 'ceo-huddle', 'ceo-memory-sweep', 'agent-dispatch', 'task-manager-board', 'daily-ops', 'monthly-rent-due-date']) {
    mkdirSync(join(tasks, t), { recursive: true });
    writeFileSync(join(tasks, t, 'SKILL.md'), '# task\nclean\n');
  }
  mkdirSync(join(brain, 'Knowledge'), { recursive: true });
  mkdirSync(join(brain, 'Decisions'), { recursive: true });
  for (const b of ['founder-profile.md', 'current-priorities.md', 'constraints-and-red-lines.md',
    'Knowledge/escalation-policy.md', 'Knowledge/daily-triage-doctrine.md']) {
    writeFileSync(join(brain, b), '# brain\nclean\n');
  }
  mkdirSync(join(repo, 'scripts', 'slack-automation'), { recursive: true });
  writeFileSync(join(repo, 'scripts/slack-automation/money-daily-worker.js'), '// clean\n');
  if (opts.stamp !== null) {
    writeFileSync(join(agents, 'ESTATE.md'), `# Estate\n\nAs at: ${opts.stamp || '2026-09-07'}\n`);
  }
  writeFileSync(claudeMd, '# global\nAI first, Kevin last.\n');
  mkdirSync(memory, { recursive: true });
  writeFileSync(join(memory, 'MEMORY.md'), '- [Topic](project_topic.md) — clean.\n');
  writeFileSync(join(memory, 'project_topic.md'), '---\nname: topic\n---\nclean\n');
  return { agents, skills, tasks, brain, repo, claudeMd, memory };
}

// The staleness downgrade (CANNOT VERIFY before the 06:45 sweep has written) is judged on
// the real clock in production. Pin it here, or every clean-run case below exits 2 between
// 00:00 and 06:59 London and the whole gate is red overnight — which is what refused PR #884
// at 01:21 on 5 Nov 2026 (finding 20261105-agent-dispatch-1210). The window itself is still
// proven, on fixed timestamps, in "the pre-sweep window is judged on the clock" below.
const DAYTIME = '2026-09-07T12:00:00';

function run(e, extra = []) {
  const pinned = extra.includes('--now') ? [] : ['--now', DAYTIME];
  const r = spawnSync('python3', [SCRIPT, '--json', '--agents', e.agents, '--skills', e.skills,
    '--tasks', e.tasks, '--brain', e.brain, '--repo', e.repo,
    '--claude-md', e.claudeMd, '--memory', e.memory, ...pinned, ...extra], { encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch (_) { /* cannot verify path prints no JSON body */ }
  return { code: r.status, json, stderr: r.stderr, stdout: r.stdout };
}

describe('agent-estate-drift', () => {
  it('selftest proves the retired patterns fire and the exemptions hold', () => {
    const r = spawnSync('python3', [SCRIPT, '--selftest'], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/selftest ok/);
  });

  it('a clean estate with a current stamp exits 0', () => {
    const r = run(estate());
    expect(r.code, r.stderr).toBe(0);
    expect(r.json.hits, JSON.stringify(r.json.hits)).toEqual([]);
    expect(r.json.rulings_behind).toEqual([]);
    expect(r.json.files_scanned).toBeGreaterThanOrEqual(20);
    expect(r.json.memory_files_scanned).toBe(3);
  });

  it('retired wording in a department head is a hit with the replacement named', () => {
    const e = estate();
    writeFileSync(join(e.agents, 'dept-3.md'),
      '# dept\nDelegation: AI first, then Mica or Ericamae, then Kevin.\n');
    const r = run(e);
    expect(r.code).toBe(1);
    expect(r.json.hits).toHaveLength(1);
    expect(r.json.hits[0].file).toMatch(/dept-3\.md$/);
    expect(r.json.hits[0].line).toBe(2);
    expect(r.json.hits[0].retired).toBe('2026-08-25');
    expect(r.json.hits[0].fix).toMatch(/AI only/);
  });

  it('the rent due-date job reports only (24 Sep 2026): the old write wording in daily-ops or its monthly skill fires', () => {
    // Back-tested: without the RETIRED line nothing fires, and without the two task surfaces nothing is read.
    const e = estate();
    writeFileSync(join(e.tasks, 'daily-ops', 'SKILL.md'),
      '# daily-ops\n- **1st of the month:** monthly-rent-due-date\n  Advances rent due dates for every active tenancy.\n');
    writeFileSync(join(e.tasks, 'monthly-rent-due-date', 'SKILL.md'),
      '# monthly\n4. If it is in the past, advance it forward by one month (preserving the day of month)\n'
      + '5. Write nothing. A past date is the arrears signal, never something to advance.\n');
    const r = run(e);
    expect(r.code).toBe(1);
    expect(r.json.hits.map((h) => [h.file.split('/').slice(-2)[0], h.line, h.retired])).toEqual([
      ['daily-ops', 3, '2026-09-24'], ['monthly-rent-due-date', 2, '2026-09-24']]);
    expect(r.json.hits[0].fix).toMatch(/read-only drift report/);
  });

  it('contractors reply by email (9 Dec 2026): telling anyone to give out Roy\'s mobile fires', () => {
    // Finding 20261210-ceo-memory-sweep-1641. The Compliance agent's file held the retired
    // 22 Oct lesson and Kevin's 9 Dec ruling at once, so an agent reading both could follow
    // the old one. KNOWN LIMIT, stated on purpose: a `- YYYY-MM-DD:` Lessons line is exempt
    // from this scan by design, so this pattern guards the prose surfaces (ESTATE.md, the
    // department heads, CLAUDE.md, memory, the skills), NOT an agent's own lessons list. The
    // lessons line itself was marked RETIRED in place by hand.
    const e = estate();
    writeFileSync(join(e.agents, 'dept-5.md'),
      '# dept\nWhen access is the sticking point, ask the contractor to ring Roy to agree a date.\n'
      + 'That rule is retired: we no longer give Roy mobile to contractors.\n'
      + 'Contractors reply to us by email; we copy the agent who holds the keys.\n');
    const r = run(e);
    expect(r.code).toBe(1);
    // Only the stale line: the history line and the correct line are the controls, and
    // without them a pattern that matched everything would read as a pass.
    expect(r.json.hits.map((h) => h.line)).toEqual([2]);
    expect(r.json.hits[0].retired).toBe('2026-12-09');
    expect(r.json.hits[0].fix).toMatch(/replies to us by email/);
  });

  it('the worker prompt is scanned too: a numbered Mica destination fires', () => {
    const e = estate();
    writeFileSync(join(e.repo, 'scripts/slack-automation/money-daily-worker.js'),
      "const system = `\n  1. AI — a named agent.\n  2. Mica — operations work.\n`;\n");
    const r = run(e);
    expect(r.code).toBe(1);
    expect(r.json.hits.map((h) => h.line)).toEqual([3]);
  });

  it('a Lessons line and a line quoting the old rule as history are exempt, even with retired wording', () => {
    // Both lines carry a RETIRED pattern ("under £50 act", "over £250 escalate"), so
    // this fails if either exemption is deleted (review finding, 7 Sep 2026: the
    // first fixture matched no pattern and could not fail).
    const e = estate();
    writeFileSync(join(e.agents, 'dept-4.md'),
      '# dept\n## Lessons from Kevin\n- 2026-08-27: something — under £50 act\n' +
      'Previous rule, kept for history: under £50 act; over £250 escalate.\n');
    const r = run(e);
    expect(r.code, JSON.stringify(r.json && r.json.hits)).toBe(0);
  });

  it('a history word AFTER a stale rule does not exempt it', () => {
    const e = estate();
    writeFileSync(join(e.agents, 'dept-5.md'),
      '# dept\nDelegation: AI first, then Mica or Ericamae, then Kevin (Slack cards retired 1 Sep).\n');
    const r = run(e);
    expect(r.code).toBe(1);
    expect(r.json.hits.map((h) => h.line)).toEqual([2]);
  });

  // The three memory-scope rules. Each uses the same retired phrase, so the only
  // thing that differs is WHERE it sits.
  const STALE = 'Delegation order: AI first, then Mica or Ericamae, then Kevin.';
  const MARKER = '**SUPERSEDED in part (noted 21 Sep 2026):** no work routes to Mica since 25 Aug 2026. The order below is history.';

  it('a retired phrase in ~/.claude/CLAUDE.md fires', () => {
    const e = estate();
    writeFileSync(e.claudeMd, `# global\n${STALE}\n`);
    const r = run(e);
    expect(r.code).toBe(1);
    expect(r.json.hits).toHaveLength(1);
    expect(r.json.hits[0].file).toBe(e.claudeMd);
    expect(r.json.hits[0].line).toBe(2);
  });

  it('the same phrase under a dated SUPERSEDED marker in a memory topic file does not fire', () => {
    const e = estate();
    writeFileSync(join(e.memory, 'feedback_old_order.md'),
      `---\nname: old\n---\nThe rule itself stands.\n\n${MARKER}\n\n${STALE}\n`);
    const r = run(e);
    expect(r.code, JSON.stringify(r.json && r.json.hits)).toBe(0);
    expect(r.json.memory_files_scanned).toBe(4);
  });

  it('in a topic file the phrase ABOVE the marker is live, and an undated marker exempts nothing', () => {
    const e = estate();
    writeFileSync(join(e.memory, 'feedback_live_above.md'), `# t\n${STALE}\n${MARKER}\n${STALE}\n`);
    writeFileSync(join(e.memory, 'feedback_undated.md'), `# t\n**SUPERSEDED:** see below.\n${STALE}\n`);
    const r = run(e);
    expect(r.code).toBe(1);
    const got = r.json.hits.map((h) => `${h.file.split('/').pop()}:${h.line}`).sort();
    expect(got).toEqual(['feedback_live_above.md:2', 'feedback_undated.md:3']);
  });

  it('the same phrase in MEMORY.md fires, even below a SUPERSEDED marker (the index is fully live)', () => {
    const e = estate();
    writeFileSync(join(e.memory, 'MEMORY.md'), `- [Topic](project_topic.md) — clean.\n${MARKER}\n${STALE}\n`);
    const r = run(e);
    expect(r.code).toBe(1);
    expect(r.json.hits).toHaveLength(1);
    expect(r.json.hits[0].file).toMatch(/memory\/MEMORY\.md$/);
    expect(r.json.hits[0].line).toBe(3);
  });

  it('CONTROL: a missing ~/.claude/CLAUDE.md or MEMORY.md exits 2, never a clean pass', () => {
    const e = estate();
    rmSync(e.claudeMd);
    const a = run(e);
    expect(a.code).toBe(2);
    expect(a.stderr).toMatch(/CLAUDE\.md/);
    const f = estate();
    rmSync(join(f.memory, 'MEMORY.md'));
    const b = run(f);
    expect(b.code).toBe(2);
    expect(b.stderr).toMatch(/MEMORY\.md/);
  });

  it('CONTROL: memory files do not count toward the estate floor', () => {
    // Two hundred memory files must not hide an emptied agents folder.
    const e = estate();
    rmSync(e.agents, { recursive: true, force: true });
    mkdirSync(e.agents);
    writeFileSync(join(e.agents, 'ESTATE.md'), 'As at: 2026-09-07\n');
    for (let i = 0; i < 30; i++) writeFileSync(join(e.memory, `project_${i}.md`), 'clean\n');
    const r = run(e);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/estate surfaces readable/);
  });

  it('a ruling in Decisions/ newer than the stamp that touches the estate fires', () => {
    const e = estate({ stamp: '2026-09-01' });
    writeFileSync(join(e.brain, 'Decisions', '2026-09-05 Weather.md'), '# rain\nUmbrellas.\n');
    writeFileSync(join(e.brain, 'Decisions', '2026-09-06 Approval gate change.md'),
      '# gate\nAgents now route differently.\n');
    const r = run(e);
    expect(r.code).toBe(1);
    expect(r.json.rulings_behind).toEqual(['2026-09-06 Approval gate change.md']);
  });

  it('a ruling dated on the stamp day fires unless ESTATE.md names it as absorbed', () => {
    // A day-granular stamp cannot see a second ruling written later the same day
    // (review finding, 7 Sep 2026). Naming the file is the proof it was folded in.
    const e = estate({ stamp: '2026-09-07' });
    writeFileSync(join(e.brain, 'Decisions', '2026-09-07 Agent levels.md'), '# agents\nlevels\n');
    const before = run(e);
    expect(before.code).toBe(1);
    expect(before.json.rulings_behind).toEqual(['2026-09-07 Agent levels.md']);
    writeFileSync(join(e.agents, 'ESTATE.md'),
      '# Estate\n\nAs at: 2026-09-07\nAbsorbed today: 2026-09-07 Agent levels\n');
    expect(run(e).code).toBe(0);
  });

  // 29 Sep 2026. A Google Drive database rebuild on the Mac mini renamed one of
  // each same-name pair to "<name> 2.md" (89 files, moved to Archive/ by hand).
  // A twin of an absorbed ruling is a copy, not a second ruling, but ESTATE.md
  // never names "X 2", so it fired as unabsorbed and would turn the job red.
  it('BACK-TEST: a Drive sync twin of an absorbed ruling is not a second ruling', () => {
    const e = estate({ stamp: '2026-09-07' });
    writeFileSync(join(e.agents, 'ESTATE.md'),
      '# Estate\n\nAs at: 2026-09-07\nAbsorbed today: 2026-09-07 Agent levels\n');
    writeFileSync(join(e.brain, 'Decisions', '2026-09-07 Agent levels.md'), '# agents\nlevels\n');
    writeFileSync(join(e.brain, 'Decisions', '2026-09-07 Agent levels 2.md'), '# agents\nlevels\n');
    const r = run(e);
    expect(r.code, JSON.stringify(r.json && r.json.rulings_behind)).toBe(0);
    expect(r.json.rulings_behind).toEqual([]);
  });

  // Kevin, 2 Oct 2026: the window looks back 14 days, so a ruling minuted after the page
  // was stamped but DATED earlier cannot slip past. Before this it was invisible for ever,
  // because the old rule skipped anything dated before the stamp outright.
  it('a ruling dated BEFORE the stamp, inside the 14 days, fires unless ESTATE.md names it', () => {
    const e = estate({ stamp: '2026-09-15' });
    writeFileSync(join(e.brain, 'Decisions', '2026-09-10 Approval gate change.md'),
      '# gate\nAgents now route differently.\n');
    const before = run(e);
    expect(before.code).toBe(1);
    expect(before.json.rulings_behind).toEqual(['2026-09-10 Approval gate change.md']);
    writeFileSync(join(e.agents, 'ESTATE.md'),
      '# Estate\n\nAs at: 2026-09-15\nAbsorbed: 2026-09-10 Approval gate change\n');
    expect(run(e).code).toBe(0);
  });

  it('a ruling named across two lines of ESTATE.md still counts as absorbed', () => {
    // ESTATE.md wraps long lines, so the name is compared with whitespace squashed.
    const e = estate({ stamp: '2026-09-15' });
    writeFileSync(join(e.brain, 'Decisions', '2026-09-10 Approval gate change.md'),
      '# gate\nAgents now route differently.\n');
    writeFileSync(join(e.agents, 'ESTATE.md'),
      '# Estate\n\nAs at: 2026-09-15\nAbsorbed: 2026-09-10 Approval\ngate change (see the brain)\n');
    const r = run(e);
    expect(r.code, JSON.stringify(r.json && r.json.rulings_behind)).toBe(0);
    expect(r.json.rulings_behind).toEqual([]);
  });

  // Finding 20261030-ceo-agent-1131. ESTATE_WORDS is a word match, so a tenancy, padel or
  // wardrobe ruling written up by an AGENT, or one that mentions Roy, fires on it. On
  // 30 Oct 2026 the 06:52 memory sweep wrote four 29 Oct Decisions files and the 06:55
  // re-run read "4 rulings behind"; none of them changed routing, autonomy, the money rule,
  // where Kevin decides, the workforce shape or the clocks, which is CLAUDE.md's test for
  // an ESTATE.md entry. Red every morning on rulings with no estate content is what trains
  // a reader to ignore red.
  it('a ruling that declares estate: none is not behind, and one without it still fires', () => {
    const e = estate({ stamp: '2026-10-28' });
    const four = ['2026-10-29 Late-signed AST start date.md', '2026-10-29 UC tenant internal move.md',
      '2026-10-29 Padel bookings.md', '2026-10-29 What to wear.md'];
    // Each one fires on ESTATE_WORDS today: "agent", "Roy", "approval", "register".
    for (const f of four) {
      writeFileSync(join(e.brain, 'Decisions', f),
        '---\ndate: 2026-10-29\nestate: none\n---\n# ruling\nThe agent asked Roy; it is on the register and went to approval.\n');
    }
    const r = run(e);
    expect(r.code, JSON.stringify(r.json && r.json.rulings_behind)).toBe(0);
    expect(r.json.rulings_behind).toEqual([]);
    // CONTROL, and the back-test: the same words with no declaration still fire, so the
    // declaration is what decides it and the check has not simply stopped working.
    writeFileSync(join(e.brain, 'Decisions', '2026-10-29 Approval gate change.md'),
      '---\ndate: 2026-10-29\n---\n# gate\nAgents now route differently.\n');
    const after = run(e);
    expect(after.code).toBe(1);
    expect(after.json.rulings_behind).toEqual(['2026-10-29 Approval gate change.md']);
  });

  it('estate: none in a ruling\'s PROSE declares nothing', () => {
    // The declaration is frontmatter, so a sentence quoting it cannot wave a ruling through.
    const e = estate({ stamp: '2026-10-28' });
    writeFileSync(join(e.brain, 'Decisions', '2026-10-29 Approval gate change.md'),
      '# gate\nAgents now route differently. This is not estate: none by any reading.\n');
    const r = run(e);
    expect(r.code).toBe(1);
    expect(r.json.rulings_behind).toEqual(['2026-10-29 Approval gate change.md']);
  });

  it('BOUND: a ruling older than the 14 days is never re-raised', () => {
    // Without a floor the check would hand back the whole archive every morning.
    const e = estate({ stamp: '2026-09-15' });
    writeFileSync(join(e.brain, 'Decisions', '2026-08-20 Approval gate change.md'),
      '# gate\nAgents now route differently.\n');
    const r = run(e);
    expect(r.code, JSON.stringify(r.json && r.json.rulings_behind)).toBe(0);
    expect(r.json.rulings_behind).toEqual([]);
  });

  it('EDGE: the 14th day back is in the window, the 15th is not', () => {
    const e = estate({ stamp: '2026-09-15' });
    writeFileSync(join(e.brain, 'Decisions', '2026-09-01 Approval gate change.md'),
      '# gate\nAgents now route differently.\n');
    expect(run(e).json.rulings_behind).toEqual(['2026-09-01 Approval gate change.md']);
    rmSync(join(e.brain, 'Decisions', '2026-09-01 Approval gate change.md'));
    writeFileSync(join(e.brain, 'Decisions', '2026-08-31 Approval gate change.md'),
      '# gate\nAgents now route differently.\n');
    expect(run(e).json.rulings_behind).toEqual([]);
  });

  it('a twin of a ruling newer than the stamp is listed once, as the ruling itself', () => {
    const e = estate({ stamp: '2026-09-01' });
    writeFileSync(join(e.brain, 'Decisions', '2026-09-06 Approval gate change.md'), '# gate\nAgents route.\n');
    writeFileSync(join(e.brain, 'Decisions', '2026-09-06 Approval gate change 2.md'), '# gate\nAgents route.\n');
    const r = run(e);
    expect(r.code).toBe(1);
    expect(r.json.rulings_behind).toEqual(['2026-09-06 Approval gate change.md']);
  });

  it('CONTROL: a real ruling whose name ends in a number still fires', () => {
    // No "... at 9, 1 and.md" sits beside it, so it is a note, not a twin.
    const e = estate({ stamp: '2026-09-01' });
    const name = '2026-09-02 No caps on agent work, and the triage lane runs at 9, 1 and 5.md';
    writeFileSync(join(e.brain, 'Decisions', name), '# caps\nAgents run uncapped.\n');
    const r = run(e);
    expect(r.code).toBe(1);
    expect(r.json.rulings_behind).toEqual([name]);
  });

  it('CONTROL: an absent brain (Drive unmounted) exits 2, never "0 rulings behind"', () => {
    const e = estate();
    rmSync(e.brain, { recursive: true, force: true });
    const r = run(e);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/CANNOT VERIFY/);
    expect(r.stderr).toMatch(/founder-profile/);
  });

  it('CONTROL: a missing Decisions/ folder alone exits 2', () => {
    const e = estate();
    rmSync(join(e.brain, 'Decisions'), { recursive: true, force: true });
    expect(run(e).code).toBe(2);
  });

  it('a missing ESTATE.md is an exception, never a pass', () => {
    const r = run(estate({ stamp: null }));
    expect(r.code).toBe(1);
    expect(r.json.hits[0].fix).toMatch(/ESTATE\.md missing/);
  });

  it('CONTROL: too few readable surfaces exits 2, not 0', () => {
    const e = estate();
    rmSync(e.agents, { recursive: true, force: true });
    mkdirSync(e.agents);
    writeFileSync(join(e.agents, 'ESTATE.md'), 'As at: 2026-09-07\n');
    const r = run(e);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/CANNOT VERIFY/);
  });
});

// ─── THE MORNING CHECK CANNOT BE GREEN BEFORE THE RULINGS ARE WRITTEN ────────
//
// Finding 20261101-phase-1-1156, measured on 1 Nov 2026. The launchd job ran at
// 06:25 and printed "estate drift: 0 stale lines, 0 rulings behind", exit 0. The
// SAME code run by hand at 07:13 exited 1 and named a ruling. The difference was
// file times: all four of that day's ruling notes were written into the Drive
// Decisions folder at 06:50:51-06:51:35 by the CEO memory sweep in the ceo-agent
// slot (06:46-06:52). So every ruling was invisible to the morning check on the
// day it was written, and the false green read exactly like a clean estate.
//
// Two parts, both proven here: the job moved to 07:00, after the sweep, and a run
// that starts before the sweep can have written now says CANNOT VERIFY.
describe('a read taken before the sweep is not a pass (1156)', () => {
  const SRC = readFileSync(SCRIPT, 'utf8');
  const py = (snippet) => JSON.parse(spawnSync('python3', ['-c', `
import importlib.util, json, datetime
spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
${snippet}
`], { encoding: 'utf8' }).stdout.trim());

  it('THE REGRESSION: 06:25 is reported as CANNOT VERIFY, not as clean', () => {
    const r = py(`
print(json.dumps({
  "at0625": m.read_may_be_stale(datetime.datetime(2026, 11, 1, 6, 25)),
  "at0700": m.read_may_be_stale(datetime.datetime(2026, 11, 1, 7, 0)),
  "at0713": m.read_may_be_stale(datetime.datetime(2026, 11, 1, 7, 13)),
}))`);
    expect(r.at0625, 'the 06:25 run must not be able to read as clean').toBeTruthy();
    expect(r.at0625).toMatch(/not yet written|before the CEO memory sweep/);
    expect(r.at0700, 'CONTROL — the new slot time is a valid read').toBe('');
    expect(r.at0713, 'CONTROL — the hand-run that found the truth is a valid read').toBe('');
  });

  // THE REGRESSION (findings 20261109-ceo-huddle-1247 and 20261108-ceo-agent-1244): the
  // guard asked the CLOCK whether the sweep had written, and the slot does not keep to
  // the hour. On 9 Nov 2026 ceo-agent finished at 07:01:19Z, so the 07:00 estate-drift
  // run passed the hour test and still read the Decisions folder before that day's notes
  // existed — the exact failure 1156 added the guard for. The other way round, Step 0 of
  // the 06:45 slot itself could never pass an hour test, so the CEO's own drift check
  // read CANNOT VERIFY every weekday. It now asks the record: has the slot finished YET.
  it('THE REGRESSION: a slot that finishes at 07:01 leaves the 07:00 run unable to verify', () => {
    const r = py(`
import tempfile, os
log = os.path.join(tempfile.mkdtemp(), "job-status.jsonl")
with open(log, "w") as fh:
    fh.write(json.dumps({"ts": "2026-11-09T07:01:19Z", "job": "ceo-agent", "exit": 0}) + "\\n")
at = lambda h, mi: datetime.datetime(2026, 11, 9, h, mi)
print(json.dumps({
  "before": m.read_may_be_stale(at(7, 0), status_path=log, env={}),
  "after": m.read_may_be_stale(at(7, 30), status_path=log, env={}),
  "flagged": m.read_may_be_stale(at(6, 45), status_path=log,
                                 env={"ESTATE_DRIFT_SWEEP_DONE": "1"}),
  "noLog": m.read_may_be_stale(at(6, 45), status_path="/nope/job-status.jsonl", env={}),
  "noLogLate": m.read_may_be_stale(at(9, 0), status_path="/nope/job-status.jsonl", env={}),
}))`);
    expect(r.before, 'a run that beat the slot read as clean').toBeTruthy();
    expect(r.before).toMatch(/has not finished today/);
    expect(r.after, 'CONTROL — once the slot has finished, the read is valid').toBe('');
    expect(r.flagged, 'the slot could not clear its own Step 0 with the flag').toBe('');
    // An unreadable record is never "it ran": the clock decides, and says so.
    expect(r.noLog, 'an unreadable record turned a pre-sweep read clean').toBeTruthy();
    expect(r.noLog).toMatch(/could not be read/);
    expect(r.noLogLate, 'CONTROL — an unreadable record after 07:00 falls back to clean').toBe('');
  });

  it('a stale read can only downgrade a clean answer, never hide a red one', () => {
    // A ruling that IS behind must still be reported as behind, whatever the hour:
    // turning a real red into "cannot verify" would be a worse fault than the one
    // being fixed.
    const main = SRC.slice(SRC.indexOf('def main('));
    expect(main).toMatch(/if stale and code == 0:/);
  });

  // THE REGRESSION (finding 20261105-agent-dispatch-1210): the downgrade was judged on the
  // real clock inside main() with no way to pin it, so every clean-run case in this file
  // exited 2 between 00:00 and 06:59 London. npm test was red overnight and merge-pr.py
  // refused PR #884 at 01:21 on 5 Nov 2026. These two drive main() end to end on pinned
  // clocks, so the suite's verdict no longer depends on the hour it runs at.
  it('THE REGRESSION: a clean estate on a pinned daytime clock exits 0 whatever the hour now is', () => {
    const r = run(estate(), ['--now', '2026-09-07T12:00:00']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.json.rulings_behind).toEqual([]);
  });

  it('CONTROL: the same clean estate on a pinned pre-sweep clock still exits 2', () => {
    // Back-test for the line above: if --now were ignored, this would read 0 and the
    // pre-sweep guard would be gone rather than pinned.
    const r = run(estate(), ['--now', '2026-11-05T01:21:00']);
    expect(r.code, r.stdout + r.stderr).toBe(2);
    expect(r.stderr).toMatch(/CANNOT VERIFY/);
    expect(r.stderr).toMatch(/01:21/);
  });

  it('the installed slot time is later than the sweep that writes the rulings', () => {
    const sh = readFileSync(resolve(__dirname, '../scripts/install-slot-jobs.sh'), 'utf8');
    // Read straight off the JOBS array lines: "name|H:MM|command"
    const at = (job) => {
      const line = sh.split('\n').map((l) => l.trim())
        .find((l) => l.startsWith(`"${job}|`));
      expect(line, `${job} must be in the installer's JOBS array`).toBeTruthy();
      const [h, m] = line.split('|')[1].split(':');
      return Number(h) * 60 + Number(m);
    };
    expect(at('estate-drift'),
      'estate-drift reads what the ceo-agent sweep writes, so it must run after it')
      .toBeGreaterThan(at('ceo-agent'));
    // And the schedule the queue reads has to agree with the installer.
    const sched = JSON.parse(readFileSync(resolve(__dirname, '../scripts/job-schedule.json'), 'utf8'));
    const [min, hour] = sched['estate-drift'].cron.split(' ');
    expect(Number(hour) * 60 + Number(min)).toBe(at('estate-drift'));
  });

  // THE REGRESSION (findings 20261114-agent-dispatch-1308 and 20261114-agent-dispatch-1310,
  // effect described in 20261113-phase-2-1298). The ceo-agent slot's Step 0 read
  //   ESTATE_DRIFT_SWEEP_DONE=1 python3 .../agent-estate-drift.py
  // and the headless allowlist in scripts/agent-tools.sh grants `Bash(python3:*)`, which
  // matches a command's FIRST word. An env assignment in front of python3 is not python3, so
  // the permission layer refused Step 0 and the 06:45 slot died twice a morning for four
  // mornings (12-15 Nov 2026), taking the daily huddle and the nightly memory sweep with it.
  // Nothing errored in the drift check itself, which is why it ran four days.
  describe('the slot can clear Step 0 with a command the allowlist matches', () => {
    it('--sweep-done lifts the pre-sweep downgrade, and without it the same run cannot verify', () => {
      const e = estate();
      // 03:00: before the sweep, so the clock alone would downgrade a clean read.
      const withFlag = run(e, ['--now', '2026-11-15T03:00:00', '--sweep-done']);
      const without = run(e, ['--now', '2026-11-15T03:00:00']);
      expect(withFlag.code, withFlag.stdout + withFlag.stderr).toBe(0);
      expect(withFlag.stderr).not.toMatch(/CANNOT VERIFY/);
      // CONTROL: the window it lifts is real, so the same run without the flag still refuses.
      expect(without.code, 'CONTROL — the pre-sweep window no longer fires at all').toBe(2);
      expect(without.stderr).toMatch(/CANNOT VERIFY/);
    });

    it('a real red is still red with --sweep-done', () => {
      // The flag says "today's rulings are written", never "answer clean".
      const e = estate({ stamp: '2026-09-01' });
      writeFileSync(join(e.brain, 'Decisions', '2026-09-06 Approval gate change.md'),
        '# gate\nAgents now route differently.\n');
      const r = run(e, ['--now', '2026-11-15T03:00:00', '--sweep-done']);
      expect(r.code, r.stdout + r.stderr).toBe(1);
      expect(r.json.rulings_behind).toEqual(['2026-09-06 Approval gate change.md']);
    });

    it('no command in a slot job\'s instructions starts with an environment assignment', () => {
      // The allowlist matches on the first word, so `FOO=1 python3 ...` is a different
      // command from `python3 ...` and is refused. A script that needs a setting takes a
      // flag. Guards every slot, not just the one that broke.
      const dir = resolve(__dirname, '../.claude/scheduled-tasks');
      const skills = readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => join(dir, d.name, 'SKILL.md'))
        .filter((f) => existsSync(f));
      expect(skills.length, 'no slot instructions found to check').toBeGreaterThan(0);
      const offenders = [];
      for (const f of skills) {
        readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
          const m = line.trim().match(/^([A-Z][A-Z0-9_]*)=\S*\s+(python3|node|curl|\/usr\/bin\/python3)\b/);
          if (m) offenders.push(`${f.replace(/.*scheduled-tasks\//, '')}:${i + 1}  ${line.trim()}`);
        });
      }
      expect(offenders, offenders.join('\n')).toEqual([]);
    });
  });
});

// Check 4 (Kevin, 2 Dec 2026): the brain page check runs inside this job, so a red page makes
// the job's status line not ok. `--brain-pages report` runs it on the fixture without raising
// the Quality Checker's task (auto runs it only against the live vault).
describe('agent-estate-drift counts brain page reds (check 4)', () => {
  const FRESH = '\n\nChecked against live records: 7 Sep 2026.\n';
  function withPages(overdue) {
    const e = estate();
    for (const b of ['founder-profile.md', 'current-priorities.md', 'constraints-and-red-lines.md']) {
      writeFileSync(join(e.brain, b), '# brain\nclean' + FRESH);
    }
    for (let i = 0; i < 8; i++) writeFileSync(join(e.brain, `invented-${i}.md`), '# page' + FRESH);
    if (overdue) writeFileSync(join(e.brain, 'invented-0.md'), '# page\n\nChecked against live records: 1 Jul 2026.\n');
    return e;
  }

  it('CONTROL: a fixture whose pages are all fresh still exits 0', () => {
    const r = run(withPages(false), ['--brain-pages', 'report']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr + r.stdout).not.toMatch(/OVERDUE/);
  });

  it('an overdue brain page turns a clean estate red', () => {
    const r = run(withPages(true), ['--brain-pages', 'report']);
    expect(r.code, r.stderr).toBe(1);
    expect(r.stderr).toMatch(/1 brain pages red/);
  });

  it('a vault too small to judge is CANNOT VERIFY, never green', () => {
    const r = run(estate(), ['--brain-pages', 'report']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/CANNOT VERIFY: brain pages: only \d+ page/);
  });

  it('auto leaves a fixture brain alone, so checks 1 to 3 are judged on their own', () => {
    const r = run(estate());
    expect(r.code, r.stderr).toBe(0);
  });
});

// Item 1 of the 2 Dec 2026 attack: a test ran this script with --now and no --brain, and check 4's
// auto mode would have raised a REAL "BRAIN CHECK" task. auto raises only as the real scheduled
// job: the live vault, no --now, and no test runner in the environment.
describe('check 4 never raises a task outside the real scheduled job', () => {
  function raiseFlag(e, { now = true, env = {} } = {}) {
    const args = ['--json', '--agents', e.agents, '--skills', e.skills, '--tasks', e.tasks,
      '--brain', e.brain, '--repo', e.repo, '--claude-md', e.claudeMd, '--memory', e.memory,
      '--sweep-done', ...(now ? ['--now', DAYTIME] : [])];
    const py = `
import importlib.util, json, sys, io, contextlib
spec = importlib.util.spec_from_file_location('drift', ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.BRAIN = ${JSON.stringify(e.brain)}          # this fixture now stands for the live vault
calls = []
def rec(*a, **k):
    calls.append({"raise": k.get("raise_task"), "live": k.get("live")})
    return {"code": 0, "red": 0, "message": ""}
m.brain_pages_verdict = rec
with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
    code = m.main(json.loads(sys.argv[1]))
print(json.dumps({"code": code, "calls": calls}))
`;
    const base = { ...process.env };
    delete base.VITEST; delete base.CI;
    const r = spawnSync('python3', ['-c', py, JSON.stringify(args)], { encoding: 'utf8', env: { ...base, ...env } });
    if (r.status !== 0) throw new Error(r.stderr);
    return JSON.parse(r.stdout);
  }

  it('with --now against the live vault, auto reports and does not raise', () => {
    const r = raiseFlag(estate(), { now: true });
    expect(r.calls).toEqual([{ raise: false, live: false }]);
  });

  it('under a test runner (VITEST or CI), auto does not raise', () => {
    expect(raiseFlag(estate(), { now: false, env: { VITEST: 'true' } }).calls).toEqual([{ raise: false, live: false }]);
    expect(raiseFlag(estate(), { now: false, env: { CI: '1' } }).calls).toEqual([{ raise: false, live: false }]);
  });

  it('CONTROL: the real job shape (live vault, no --now, no runner) does raise, or the two above prove nothing', () => {
    expect(raiseFlag(estate(), { now: false }).calls).toEqual([{ raise: true, live: true }]);
  });
});
