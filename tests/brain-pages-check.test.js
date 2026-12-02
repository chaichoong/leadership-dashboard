// The brain page check (Kevin, 2 Dec 2026). An audit found every main brain page over 30 days
// old with nobody updating it, about half the checkable facts stale, and agent files naming a
// page that did not exist. Each page now carries "Checked against live records: D Mon YYYY."
// as its last matching line; scripts/brain-pages-check.py flags a page over 30 days unchecked and
// raises ONE Quality Checker task through the duplicate gate.
//
// These drive the real Python through `python3 -c` against an invented vault in a temp folder.
// No real vault, no real agent files, no Airtable: the gate is replaced in the tests that raise.
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(__dirname, '../scripts/brain-pages-check.py');
const DRIFT = resolve(__dirname, '../scripts/agent-estate-drift.py');
const ROOT = mkdtempSync(join(tmpdir(), 'brainpages-'));
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

const TODAY = '2026-12-02';
const FRESH = 'Checked against live records: 2 Dec 2026.';

let n = 0;
// An invented estate: ten top-level pages with a fresh line, a Knowledge/ page an agent names,
// five agent files, one skill, one task. `pages` overrides or adds page text by relative path.
function vault({ pages = {}, agentText = {}, topCount = 10 } = {}) {
  const box = join(ROOT, String(++n));
  const brain = join(box, 'brain');
  const agents = join(box, 'agents');
  const skills = join(box, 'skills');
  const tasks = join(box, 'tasks');
  for (const d of [brain, join(brain, 'Knowledge'), join(brain, 'People'), join(brain, 'Decisions'), agents,
    join(skills, 'demo'), join(tasks, 'demo-task')]) mkdirSync(d, { recursive: true });
  for (let i = 0; i < topCount; i++) writeFileSync(join(brain, `page-${i}.md`), `# Page ${i}\nA fact.\n\n${FRESH}\n`);
  writeFileSync(join(brain, 'Knowledge/demo-method.md'), `# Method\n\n${FRESH}\n`);
  writeFileSync(join(brain, 'Decisions/2026-11-01 A ruling.md'), '# A ruling, dated by nature\n');
  for (let i = 0; i < 5; i++) writeFileSync(join(agents, `agent-${i}.md`), `# agent ${i}\nRead Knowledge/demo-method.md first.\n`);
  writeFileSync(join(agents, 'agent-0.bak.md'), '# backup\nRead Knowledge/only-in-a-backup.md.\n');
  writeFileSync(join(agents, 'agent-1-rename.md'), '# old name\nRead Knowledge/only-in-a-rename.md.\n');
  writeFileSync(join(skills, 'demo', 'SKILL.md'), '# skill\nSee Decisions/2026-11-01 A ruling.md and Knowledge/frameworks-library.md.\n');
  writeFileSync(join(tasks, 'demo-task', 'SKILL.md'), '# task\nWrite Daily/YYYY-MM-DD.md.\n');
  for (const [rel, text] of Object.entries(agentText)) writeFileSync(join(agents, rel), text);
  for (const [rel, text] of Object.entries(pages)) {
    mkdirSync(join(brain, rel, '..'), { recursive: true });
    writeFileSync(join(brain, rel), text);
  }
  return { brain, agents, skills, tasks };
}

function cli(v, extra = []) {
  const r = spawnSync('python3', [SCRIPT, '--json', '--today', TODAY, '--brain', v.brain,
    '--agents', v.agents, '--skills', v.skills, '--tasks', v.tasks, ...extra], { encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch (_) { /* reported via stdout below */ }
  return { code: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

const verdictOf = (r, page) => (r.json.pages.find((p) => p.page === page) || {}).verdict;

// raise_task with the gate replaced. `dry` is what the gate's --dry-run answers.
function raise(v, dry) {
  const py = `
import importlib.util, json, datetime as dt
spec = importlib.util.spec_from_file_location('bpc', ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
today = dt.date.fromisoformat(${JSON.stringify(TODAY)})
code, res = m.run(${JSON.stringify(v.brain)}, ${JSON.stringify(v.agents)}, ${JSON.stringify(v.skills)}, ${JSON.stringify(v.tasks)}, today)
calls = []
def gate(fields, flags):
    calls.append({"flags": flags, "fields": fields})
    if "--dry-run" in flags:
        return True, json.loads(${JSON.stringify(JSON.stringify(dry))})
    return True, {"action": "created", "taskId": "recNEW"}
out = m.raise_task(res, today, gate=gate)
print(json.dumps({"out": out, "calls": calls, "TF": m.TF}))
`;
  const r = spawnSync('python3', ['-c', py], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

describe('brain-pages-check verdicts', () => {
  it('CONTROL: an estate where every page is fresh exits 0 and every page is OK', () => {
    const r = cli(vault());
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.json.pages).toHaveLength(11);
    expect(new Set(r.json.pages.map((p) => p.verdict))).toEqual(new Set(['OK']));
  });

  it('a page checked 31 days ago is OVERDUE and the run is red', () => {
    const r = cli(vault({ pages: { 'page-3.md': '# p\n\nChecked against live records: 1 Nov 2026.\n' } }));
    expect(verdictOf(r, 'page-3.md')).toBe('OVERDUE');
    expect(r.code).toBe(1);
  });

  it('a page checked 25 days ago is DUE SOON, which is not red', () => {
    const r = cli(vault({ pages: { 'page-3.md': '# p\n\nChecked against live records: 7 Nov 2026.\n' } }));
    expect(verdictOf(r, 'page-3.md')).toBe('DUE SOON');
    expect(r.code).toBe(0);
  });

  it('a page with no line, or a date that does not parse, is NO CHECK LINE, never OK', () => {
    const r = cli(vault({ pages: {
      'page-1.md': '# p\nNo line here.\n',
      'page-2.md': '# p\n\nChecked against live records: 2 December 2026.\n',
      'page-4.md': '# p\n\nChecked against live records: 31 Nov 2026.\n',
    } }));
    expect(verdictOf(r, 'page-1.md')).toBe('NO CHECK LINE');
    expect(verdictOf(r, 'page-2.md')).toBe('NO CHECK LINE');
    expect(verdictOf(r, 'page-4.md')).toBe('NO CHECK LINE');
    expect(r.code).toBe(1);
  });

  it('the LAST matching line decides: an old line after a fresh one is OVERDUE', () => {
    const r = cli(vault({ pages: { 'page-5.md': `# p\n${FRESH}\n\nChecked against live records: 1 Oct 2026.\n` } }));
    expect(verdictOf(r, 'page-5.md')).toBe('OVERDUE');
  });

  it('a page an agent file names but the vault lacks is MISSING, with the naming file and line', () => {
    const r = cli(vault({ agentText: {
      'agent-2.md': '# agent 2\nline two\nRead Knowledge/invented-gone.md now.\n',
      'agent-3.md': '# agent 3\nThe last word is People/Invented Person.md.\n',
    } }));
    // A full stop ending the sentence still ends the path.
    expect(verdictOf(r, 'People/Invented Person.md')).toBe('MISSING');
    const row = r.json.pages.find((p) => p.page === 'Knowledge/invented-gone.md');
    expect(row.verdict).toBe('MISSING');
    expect(row.namedBy.join(' ')).toMatch(/agent-2\.md:3$/);
    expect(r.code).toBe(1);
  });

  it('backups, Decisions/, frameworks-library and placeholder paths are not required pages', () => {
    const r = cli(vault());
    const pages = r.json.pages.map((p) => p.page);
    expect(pages).not.toContain('Knowledge/only-in-a-backup.md');
    expect(pages).not.toContain('Knowledge/only-in-a-rename.md');
    expect(pages.some((p) => p.startsWith('Decisions/'))).toBe(false);
    expect(pages).not.toContain('Knowledge/frameworks-library.md');
    expect(pages.some((p) => p.startsWith('Daily/'))).toBe(false);
  });

  it('a snapshot page is exempt from age', () => {
    const r = cli(vault({ pages: { 'page-6.md': '# p\n\nSnapshot, not kept current. Marked 2 Jan 2026.\n' } }));
    expect(verdictOf(r, 'page-6.md')).toBe('SNAPSHOT');
    expect(r.code).toBe(0);
  });

  it('an unreadable vault fails loudly, never "0 pages, all fine"', () => {
    const v = vault();
    const r = cli({ ...v, brain: join(ROOT, 'no-such-vault') });
    expect(r.code).toBe(2);
    expect(r.json.reason).toMatch(/brain vault could not be read/);
  });

  it('a vault with fewer than 10 pages is a failure, not a pass', () => {
    const r = cli(vault({ topCount: 8 }));
    expect(r.code).toBe(2);
    expect(r.json.reason).toMatch(/only 9 page/);
  });
});

describe('brain-pages-check --raise-task', () => {
  it('builds ONE payload for the Quality Checker when pages are due, named and described as ruled', () => {
    const v = vault({ pages: {
      'page-1.md': '# p\n\nChecked against live records: 1 Nov 2026.\n',
      'page-2.md': '# p\n\nChecked against live records: 7 Nov 2026.\n',
    } });
    const r = raise(v, { action: 'create' });
    expect(r.calls.map((c) => c.flags)).toEqual([['--dry-run'], []]);
    const f = r.calls[1].fields;
    expect(f[r.TF.name]).toBe('BRAIN CHECK: 2 pages to re-check against live records by 2 Dec 2026');
    const desc = f[r.TF.desc];
    expect(desc).toMatch(/page-1\.md \(OVERDUE/);
    expect(desc).toMatch(/page-2\.md \(DUE SOON/);
    expect(desc).toMatch(/~\/\.claude\/CLAUDE\.md.*ESTATE\.md.*memory folder.*Decisions.*Airtable \(read only\)/s);
    expect(desc).toMatch(/Never guess/);
    expect(desc).toMatch(/private legal matter/);
    expect(desc).toMatch(/_system\/brain-check-log\.md/);
    expect(desc).toMatch(/Finish with complete and no card/);
    expect(r.out.action).toBe('created');
  });

  it('the due date is the day the first DUE SOON page falls over 30 days', () => {
    const v = vault({ pages: { 'page-2.md': '# p\n\nChecked against live records: 7 Nov 2026.\n' } });
    const r = raise(v, { action: 'create' });
    expect(r.calls[1].fields[r.TF.name]).toMatch(/by 7 Dec 2026$/);
  });

  it('does not create a second task while the gate says an open one exists', () => {
    const v = vault({ pages: { 'page-1.md': '# p\n\nChecked against live records: 1 Nov 2026.\n' } });
    const r = raise(v, { action: 'updated', taskId: 'recOPEN', matchedName: 'BRAIN CHECK: 3 pages' });
    expect(r.calls.map((c) => c.flags)).toEqual([['--dry-run']]);
    expect(r.out.action).toBe('open task exists');
    expect(r.out.taskId).toBe('recOPEN');
  });

  it('raises nothing when no page is due', () => {
    const r = raise(vault(), { action: 'create' });
    expect(r.calls).toEqual([]);
    expect(r.out.action).toBe('none');
  });
});

describe('the daily estate check counts brain page reds', () => {
  // The estate-drift fixture is built for checks 1 to 3, so this calls the wiring function the
  // job's main() calls, with an invented vault, and proves a red here is a red there.
  function verdict(v) {
    const py = `
import importlib.util, json, datetime as dt
spec = importlib.util.spec_from_file_location('drift', ${JSON.stringify(DRIFT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(m.brain_pages_verdict(${JSON.stringify(v.brain)}, ${JSON.stringify(v.agents)}, ${JSON.stringify(v.skills)}, [${JSON.stringify(v.tasks)}], raise_task=False, today=dt.date.fromisoformat(${JSON.stringify(TODAY)}))))
`;
    const r = spawnSync('python3', ['-c', py], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return JSON.parse(r.stdout);
  }

  it('an overdue page makes the estate check red and names the page', () => {
    const r = verdict(vault({ pages: { 'page-1.md': '# p\n\nChecked against live records: 1 Oct 2026.\n' } }));
    expect(r.code).toBe(1);
    expect(r.red).toBe(1);
    expect(r.message).toMatch(/OVERDUE\s+page-1\.md/);
  });

  it('CONTROL: a fresh vault keeps the estate check green', () => {
    const r = verdict(vault());
    expect(r.code).toBe(0);
    expect(r.red).toBe(0);
  });

  it('an unreadable vault is CANNOT VERIFY (2), never green', () => {
    const v = vault();
    const r = verdict({ ...v, brain: join(ROOT, 'gone') });
    expect(r.code).toBe(2);
  });
});
