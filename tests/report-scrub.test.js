// Personal data must never reach monitoring/ in this PUBLIC repo.
//
// Regression origin: 12 Aug 2026, finding 20260812-daily-ops-115.
// monitoring/task-sweep-2026-08-11.md is tracked and pushed and carried a
// tenant's mobile number twice, because an INBOUND SMS task is titled with the
// sender's number. The 31 Jul 2026 leak fix stopped the sweep JSON (via
// monitoring/.gitignore, guarded by tests/never-commit-paths.test.js) but that
// guard is about WHICH files travel, not what is inside the ones that are meant
// to. The next morning the same number reappeared and was masked BY HAND, which
// is not a control: it lasts as long as somebody is watching a 07:00 job.
//
// Two things are guarded here:
//   1. the scrubber masks what it claims to, and leaves ordinary report text
//      alone (a scrubber that mangles numbers is one somebody switches off);
//   2. no TRACKED text file under monitoring/ contains personal data TODAY.
//      (2) is the one that would have caught the leak, and it keeps catching it
//      if a report is ever committed round the collector.
//
// Back-tested: restoring the raw number in monitoring/task-sweep-2026-08-11.md
// makes the second block fail, and deleting _PHONE_CANDIDATE makes the first.

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '..');
const SCRUB = resolve(ROOT, 'scripts/report_scrub.py');
const COLLECT = resolve(ROOT, 'scripts/collect-routine-reports.py');

// Drive the REAL Python patterns. Re-implementing them in JS would guard a copy
// and let the shipped regex rot (recon-vendor-key.test.js learned this the hard
// way). Python and JS regex dialects differ on exactly the lookbehinds used here.
// `roster` is passed explicitly so a test never depends on the machine's real
// name roster (which lives outside the repo and is empty on a clean clone).
// [] means "no names configured", which is what the pattern tests want.
function scrub(samples, roster = []) {
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('rs', ${JSON.stringify(SCRUB)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
roster = json.loads(sys.argv[2])
out = {'selftest': m.selftest(), 'scrubbed': {}}
for s in json.loads(sys.argv[1]):
    text, hits = m.scrub(s, names=roster)
    out['scrubbed'][s] = {'text': text, 'hits': [k for k, _ in hits]}
print(json.dumps(out))
`;
  return JSON.parse(
    execFileSync(
      'python3',
      ['-c', script, JSON.stringify(samples), JSON.stringify(roster)],
      { encoding: 'utf8' }
    )
  );
}

describe('report_scrub masks personal data', () => {
  it('passes its own selftest (the control on the control)', () => {
    // A pattern that stopped matching reports "nothing found" for ever, which
    // reads exactly like a clean day. collect-routine-reports.py refuses to
    // copy anything when this fails.
    expect(scrub([]).selftest).toEqual([]);
  });

  it('masks the number that actually leaked', () => {
    const s = '| SMS reply from +447700900747 | Business | Real Estate |';
    const r = scrub([s]).scrubbed[s];
    expect(r.text).not.toContain('7700900747');
    expect(r.text).toContain('+4477XXXXX747');
    expect(r.hits).toContain('phone');
    // The surrounding table cell must survive intact — the first draft ate the
    // trailing space and ran the mask into the next word.
    expect(r.text).toBe('| SMS reply from +4477XXXXX747 | Business | Real Estate |');
  });

  it('masking is idempotent, so a second pass cannot corrupt a masked report', () => {
    const s = 'from +4477XXXXX747 today';
    expect(scrub([s]).scrubbed[s].text).toBe(s);
  });

  it('masks third-party email addresses and UK postcodes', () => {
    const email = 'Chase accounts@some-letting-agent.co.uk for the statement';
    const post = 'Tenant at CB23 6DL reported damp';
    const r = scrub([email, post]).scrubbed;
    expect(r[email].text).not.toContain('some-letting-agent');
    expect(r[post].text).not.toContain('6DL');
    expect(r[post].text).toContain('CB23 XXX');
  });

  it("leaves Kevin's own already-public addresses alone", () => {
    const s = 'Sent from kevinbrittain@gmail.com and kevin@operationsdirector.co.uk';
    expect(scrub([s]).scrubbed[s].text).toBe(s);
  });

  // 21 Sep 2026: the tracked reports carried a family member's NI number, a
  // UTR, council tax account and summons numbers, a court claim number and a
  // mortgage account. None has a phone, email or postcode shape. All values
  // below are fictional. Back-tested: dropping `nino` from RULES fails the
  // spaced NI case, dropping `account_ref` fails every reference case.
  it('masks NI numbers, spaced or not', () => {
    const a = 'HMRC Self Assessment, Mrs A Example, ref AB123456C, overdue';
    const b = 'NI number AB 12 34 56 C on the form';
    const r = scrub([a, b]).scrubbed;
    expect(r[a].text).not.toContain('123456');
    expect(r[b].text).toBe('NI number XXXXXXXXX on the form');
    expect(r[b].hits).toContain('nino');
  });

  it('masks an account reference after a keyword, keeping its last three characters', () => {
    const cases = {
      'Council Tax summons - account 900000291 - Summons 100078':
        'Council Tax summons - account XXXXXX291 - Summons XXX078',
      's.9A check, case ABC-1000425, UTR 1000000560': 's.9A check, case XXX-XXXX425, UTR XXXXXXX560',
      'Court order, claim X00AB745, costs due': 'Court order, claim XXXXX745, costs due',
      'LCS ref 40000151, client ref A40000345.': 'LCS ref XXXXX151, client ref XXXXXX345.',
      'Council Tax Property Reference : 300000820': 'Council Tax Property Reference : XXXXXX820',
      'SA penalty (ref 70000 30733), same year': 'SA penalty (ref XXXXX XX733), same year',
      'arrangement on mortgage 70000083, 22 Example St': 'arrangement on mortgage XXXXX083, 22 Example St',
    };
    const r = scrub(Object.keys(cases)).scrubbed;
    for (const [s, want] of Object.entries(cases)) {
      expect(r[s].text, s).toBe(want);
      expect(r[s].hits, s).toContain('account_ref');
    }
    // A second pass must not change a masked report.
    const masked = Object.values(cases);
    const again = scrub(masked).scrubbed;
    for (const s of masked) expect(again[s].text).toBe(s);
  });

  it('leaves ids, dates, years, short numbers and prose after a keyword alone', () => {
    const samples = [
      'Reference: recSvXxaEz57i7YQK, case recQxOwx7swgS1Vd4',
      'account 2026-08-12 review, policy 2026, MANDATE NO 0207',
      'Example Estates Ltd, company 10000161; reference-map.json rolled',
      'the reference is Example Estates Ltd, ref `0efc866b`',
      'Invoice INV-0549 and finding 20260821-task-hygiene-sweep-286',
      'loan of 2000 over 60 months, 100 cases, account for 12 days',
    ];
    const r = scrub(samples).scrubbed;
    for (const s of samples) expect(r[s].text, `mangled: ${s}`).toBe(s);
  });

  it('does not touch dates, money, counts or Airtable ids', () => {
    const samples = [
      '8,690 transactions on 2026-08-12 totalling 1742.60',
      'Base appnqjDpqDniH3IRl table tblqB8b22hKBL4PF1 record recSvXxaEz57i7YQK',
      '| invocations | 00\n2026-08-05 | 1 |',
      'Version 1.6 vs 1.0, 100 rows of 259, HTTP 200 OK',
    ];
    const r = scrub(samples).scrubbed;
    for (const s of samples) expect(r[s].text, `mangled: ${s}`).toBe(s);
  });
});

// ─── THE NAME RULE ───────────────────────────────────────────────────
//
// Regression origin: 24 Aug 2026, finding 20260821-task-hygiene-sweep-286.
// Phone numbers, emails and postcodes have a SHAPE, so a regex finds them in
// text nobody has read. A person's name does not. Four tracked task-sweep
// reports named an individual tenant against a rent-arrears task, and one named
// a family member against a 2023/24 tax liability and the debt collector
// chasing it — in a PUBLIC repo. The working tree was redacted BY HAND on
// 21 Aug, which is the same non-control the phone masking already replaced.
//
// Names are masked from a roster kept OUTSIDE the repo. A checked-in list of
// the people we must not name would leak exactly the names it protects, so
// every test below uses a fixture roster.
//
// Back-tested: deleting the name pattern from scrub() makes the first two fail,
// and removing the roster_problems() call from the collector makes the last one
// report "WOULD COLLECT" instead of refusing.
describe('report_scrub masks rostered names', () => {
  const ROSTER = ['Jane Tenantington', 'Aa Bb Cc'];

  it('masks a rostered name, whatever the case or spacing', () => {
    const a = 'Chase Jane Tenantington for August rent';
    const b = 'chase JANE  TENANTINGTON for august rent';
    const r = scrub([a, b], ROSTER).scrubbed;
    expect(r[a].text).toBe('Chase [name redacted] for August rent');
    expect(r[a].hits).toContain('name');
    expect(r[b].text).not.toContain('TENANTINGTON');
  });

  it('leaves a lone first name and a longer word that merely contains one', () => {
    // A scrubber that mangles ordinary report text is one somebody turns off.
    const samples = ['Jane closed 4 tasks', 'Tenantingtonshire Council sent a bill'];
    const r = scrub(samples, ROSTER).scrubbed;
    for (const s of samples) expect(r[s].text, `mangled: ${s}`).toBe(s);
  });

  it('masks nothing when no roster is configured (which is why the collector refuses)', () => {
    const s = 'Chase Jane Tenantington for August rent';
    expect(scrub([s], []).scrubbed[s].text).toBe(s);
  });

  it('the collector refuses to copy anything when the roster is empty', () => {
    // The control. "No names configured" and "no names present" produce
    // identical output, and only one of them is safe in a public repo.
    let code = 0;
    let output = '';
    try {
      output = execFileSync(
        'python3',
        [resolve(ROOT, 'scripts/collect-routine-reports.py'), '--check'],
        { cwd: ROOT, encoding: 'utf8', env: { ...process.env, OD_REDACT_NAMES: '/dev/null' } }
      );
    } catch (err) {
      code = err.status;
      output = `${err.stdout || ''}${err.stderr || ''}`;
    }
    expect(code, 'an empty roster must stop the collection').toBe(1);
    expect(output).toMatch(/roster is missing or empty/);
    expect(output).not.toMatch(/WOULD COLLECT/);
  });
});

describe('no tracked monitoring report contains personal data', () => {
  const files = execFileSync('git', ['ls-files', 'monitoring/'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((f) => /\.(md|txt)$/.test(f));

  it('has files to check (a zero-file list would pass for ever)', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it('contains no raw UK phone number', () => {
    // Deliberately narrower than the scrubber: this asserts on what is already
    // committed, so a false positive here blocks a push. Digits only, no spaces.
    const re = /(\+44\d{9,10}|\b07\d{9})\b/g;
    const offenders = [];
    for (const f of files) {
      const hits = readFileSync(resolve(ROOT, f), 'utf8').match(re);
      if (hits) offenders.push(`${f}: ${hits.length} hit(s)`);
    }
    expect(offenders, 'a raw phone number is in the public repo').toEqual([]);
  });

  it('holds nothing the scrubber would still mask (phone, email, postcode, NI, reference)', () => {
    // Drives the real scrubber over every tracked text report, JSON included.
    // A report committed round the collector, or one collected before a rule
    // existed, shows up here. On 21 Sep 2026 this found an NI number, a UTR and
    // 30-odd council tax, court and mortgage references in the tracked reports.
    const all = execFileSync('git', ['ls-files', 'monitoring/'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n')
      .filter((f) => /\.(md|txt|json)$/.test(f));
    expect(all.length).toBeGreaterThan(50);
    const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('rs', ${JSON.stringify(SCRUB)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
out = []
for path in json.loads(sys.argv[1]):
    with open(path, encoding='utf-8') as fh:
        _, hits = m.scrub(fh.read(), names=[])
    kinds = sorted({kind for kind, _ in hits})
    if kinds:
        out.append('%s: %s' % (path, ', '.join(kinds)))
print(json.dumps(out))
`;
    const offenders = JSON.parse(
      execFileSync('python3', ['-c', script, JSON.stringify(all)], { cwd: ROOT, encoding: 'utf8' })
    );
    expect(offenders, 'personal data the scrubber masks is in the public repo').toEqual([]);
  }, 90_000); // ~3 s alone; generous so a busy machine cannot time it out

  it('contains no name from the local roster (skipped where no roster exists)', () => {
    // This is the check that would have caught finding 286. It can only run
    // where the roster does — a clean clone and CI have no roster and no way to
    // get one, and that is the point: the list of people to protect must not be
    // in the repo. It DOES run on the machine that publishes, which is the one
    // that matters, and the pre-push gate runs there.
    const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('rs', ${JSON.stringify(SCRUB)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
roster = m.load_roster()
out = {'roster': len(roster), 'offenders': []}
if roster:
    for path in json.loads(sys.argv[1]):
        with open(path, encoding='utf-8') as fh:
            text = fh.read()
        _, hits = m.scrub(text, names=roster)
        n = sum(1 for kind, _ in hits if kind == 'name')
        if n:
            out['offenders'].append('%s: %d name(s)' % (path, n))
print(json.dumps(out))
`;
    const res = JSON.parse(
      execFileSync('python3', ['-c', script, JSON.stringify(files)], {
        cwd: ROOT,
        encoding: 'utf8',
      })
    );
    if (!res.roster) return; // no roster on this machine — nothing to assert
    expect(res.offenders, 'a rostered name is in the public repo').toEqual([]);
  });

  it('names none of Kevin\'s legal or financial matters (the collector\'s hold words)', () => {
    // 24 Sep 2026. Masking removes identifiers, never facts: 19 tracked reports
    // from 31 Jul to 6 Sep still named HMRC, a restraint order, charging orders,
    // summonses and mortgages in plain words. The collector has HELD such reports
    // since 21 Sep, but these were committed before the hold existed. Drives the
    // collector's own private_matter_hits, so the words live in one place. The
    // control proves the matcher still fires: a dead regex would pass for ever.
    // Back-tested: `git add -f` of a report naming HMRC turns this red.
    const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('c', ${JSON.stringify(COLLECT)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
out = {'control': m.private_matter_hits('monitoring/x-2026-01-01.md', 'An HMRC letter came.'), 'offenders': []}
for path in json.loads(sys.argv[1]):
    with open(path, encoding='utf-8') as fh:
        n = m.private_matter_hits(path, fh.read())
    if n:
        out['offenders'].append('%s: %d line(s)' % (path, n))
print(json.dumps(out))
`;
    const res = JSON.parse(
      execFileSync('python3', ['-c', script, JSON.stringify(files)], { cwd: ROOT, encoding: 'utf8' })
    );
    expect(res.control, 'the private-matter matcher no longer fires on a known line').toBe(1);
    expect(res.offenders, 'a legal or financial matter is named in the public repo').toEqual([]);
  });
});
