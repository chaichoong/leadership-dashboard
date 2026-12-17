import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// ─────────────────────────────────────────────────────────────────────────────
// 27 Nov 2026. The AI Brain page's "Needs your call" box shows a sensitive item
// with a View button. The nightly publisher (~/knowledge-os/publish_brain_today.py,
// outside git) pointed that button at constraints-and-red-lines.md for EVERY
// escalation, whatever the daily review was about. That day the review escalated
// a reply and linked the note holding its facts, and View still opened the
// red-lines file.
//
// The fix: each escalated line points at the note it links; a person's note is
// skipped; a line with no note of its own points at the daily note itself.
// These tests drive the REAL publisher against a throwaway vault with invented
// notes, in the style of tests/brain-vault-twins.test.js.
// ─────────────────────────────────────────────────────────────────────────────
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLISH = join(homedir(), 'knowledge-os', 'publish_brain_today.py');

const BOX = mkdtempSync(join(tmpdir(), 'brain-sensitive-'));
afterAll(() => rmSync(BOX, { recursive: true, force: true }));
let n = 0;

const MATTER = '2031-03-13 Supplier dispute, the facts for the reply';
const CONTRACT = '2031-03-12 Contract note';
const NOTES = [
  `Decisions/${MATTER}.md`,
  `Knowledge/${CONTRACT}.md`,
  'People/Sam Example.md',
  'Knowledge/Unit 4 Example Road.md',
  'constraints-and-red-lines.md',
];

function vault(daily, extra = {}) {
  const root = join(BOX, String(++n));
  const put = (rel, body = '# note\nFirst real line.\n') => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  };
  put('_system/brain-questions.md', '# Brain questions\n');
  for (const f of NOTES) put(f);
  for (const [f, body] of Object.entries(extra)) put(f, body || '# note\n');
  put('Daily/2031-03-13.md', '# 13 Mar\n- Quiet day.\n');
  put('Daily/2031-03-14.md', daily);
  return root;
}

// What the publisher would put in the sensitive rows, plus the names it hands
// the Drive resolver. The link cache is faked so no real Drive id is read.
function pointers(daily, extra) {
  const root = vault(daily, extra);
  const py = `
import importlib.util, json
spec = importlib.util.spec_from_file_location('pbt', ${JSON.stringify(PUBLISH)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.VAULT = ${JSON.stringify(root)}
m._ID_CACHE = {${JSON.stringify(MATTER)}: 'https://drive.google.com/file/d/MATTER/view'}
s = m.sensitive_flag()
names = m.resolver_names({'captured': [], 'questions': [], 'sensitive': s, 'index': []})
print(json.dumps({'docs': [x['docName'] for x in s], 'links': [x['docLink'] for x in s], 'names': names}))
`;
  return JSON.parse(execFileSync('python3', ['-c', py],
    { encoding: 'utf8', env: { ...process.env, OD_REPO: ROOT, PYTHONDONTWRITEBYTECODE: '1' } }));
}

beforeAll(() => {
  if (!existsSync(PUBLISH)) throw new Error(`missing ${PUBLISH}: this test checks the live brain publisher`);
});

describe('the sensitive View button points at the note the review escalated', () => {
  it('BACK-TEST: an escalated line opens the note it links, not the red-lines file', () => {
    const r = pointers(`# 14 Mar\n- Supplier reply due today. See [[${MATTER}]]. ESCALATE TO KEVIN.\n`);
    expect(r.docs).toEqual([`${MATTER}.md`]);
    expect(r.links).toEqual(['https://drive.google.com/file/d/MATTER/view']);
    expect(r.docs).not.toContain('constraints-and-red-lines.md');
  });

  it('a heading block escalates every line under it, skips people, and stops at the next heading', () => {
    const r = pointers([
      '# 14 Mar',
      '### ESCALATE TO KEVIN',
      `- Agreement signed in [[Sam Example]]'s name ([[${CONTRACT}|the contract]]).`,
      `- Same matter again: [[${CONTRACT}#Terms]].`,
      '### Deadlines',
      '- 15 Mar: [[Unit 4 Example Road]] gas booking.',
      '',
    ].join('\n'));
    expect(r.docs).toEqual([`${CONTRACT}.md`]);
  });

  it('a line with no note of its own points at the daily note, once', () => {
    const r = pointers([
      '# 14 Mar',
      `- Supplier reply due today. See [[${MATTER}]]. ESCALATE TO KEVIN.`,
      '- A private matter needs a read today. ESCALATE TO KEVIN (private matter).',
      '- Still open: the supplier reply (ESCALATE TO KEVIN).',
      '- Only a person here: [[Sam Example]]. ESCALATE TO KEVIN.',
      '',
    ].join('\n'));
    expect(r.docs).toEqual([`${MATTER}.md`, '2031-03-14.md']);
  });

  it('a link to a note that does not exist falls back to the daily note', () => {
    const r = pointers('# 14 Mar\n- See [[A note nobody wrote]]. ESCALATE TO KEVIN.\n');
    expect(r.docs).toEqual(['2031-03-14.md']);
  });

  it('the Drive resolver is asked for the bare name, so a daily note gets an exact link', () => {
    const r = pointers('# 14 Mar\n- A private matter. ESCALATE TO KEVIN.\n');
    expect(r.names).toEqual(['2031-03-14']);
  });

  it('a link in the escalating heading itself counts', () => {
    const r = pointers(`# 14 Mar\n### ESCALATE TO KEVIN: [[${MATTER}]]\n### Deadlines\n- None.\n`);
    expect(r.docs).toEqual([`${MATTER}.md`]);
  });

  it('an escalating heading with nothing linked still shows the daily note', () => {
    const r = pointers('# 14 Mar\n### ESCALATE TO KEVIN\n### Deadlines\n- None.\n');
    expect(r.docs).toEqual(['2031-03-14.md']);
  });

  it('a bold label escalates the lines under it, down to a blank line', () => {
    const r = pointers(`# 14 Mar\n**Escalate to Kevin:**\n- [[${MATTER}]]\n\n- Gas booking at [[Unit 4 Example Road]].\n`);
    expect(r.docs).toEqual([`${MATTER}.md`]);
  });

  it('intro lines, sub-bullets and rules under a linked item add no extra row', () => {
    const r = pointers([
      '# 14 Mar',
      '### ESCALATE TO KEVIN',
      '- These need your call:',
      `- Supplier reply due today. See [[${MATTER}]].`,
      '  - Ten of the answers need your words.',
      '---',
      '### Deadlines',
      '',
    ].join('\n'));
    expect(r.docs).toEqual([`${MATTER}.md`]);
  });

  it('links resolve whatever their case, with dots in the name, or inside a table', () => {
    const DOTTED = 'Estate v1.2 plan';
    const root = pointers([
      '# 14 Mar',
      '### ESCALATE TO KEVIN',
      `- See [[${MATTER.toLowerCase()}]].`,
      `| matter | [[${CONTRACT}\\|the contract]] |`,
      `- See [[${DOTTED}]] and [[Legal MOC]].`,
      '',
    ].join('\n'), { [`Knowledge/${DOTTED}.md`]: '', 'Knowledge/Estate v1.md': '', 'Maps of Content/Legal MOC.md': '' });
    expect(root.docs).toEqual([`${MATTER}.md`, `${CONTRACT}.md`, `${DOTTED}.md`]);
    expect(root.names).toContain(DOTTED);
  });

  it('a sub-bullet under a flagged line, outside any heading, joins that line', () => {
    const r = pointers(`# 14 Mar\n- Supplier reply. ESCALATE TO KEVIN.\n  - See [[${MATTER}]].\n- Filed [[${CONTRACT}]].\n`);
    expect(r.docs).toEqual([`${MATTER}.md`]);
  });

  it('a blank line straight after a bold label does not end its list', () => {
    const r = pointers(`# 14 Mar\n**Escalate to Kevin:**\n\n- [[${MATTER}]]\n\n- Filed [[${CONTRACT}]].\n`);
    expect(r.docs).toEqual([`${MATTER}.md`]);
  });

  it('an empty bold label does not take in the next paragraph', () => {
    const r = pointers(`# 14 Mar\n**Escalate to Kevin:**\n\n**Indexed:** [[${MATTER}]].\n`);
    expect(r.docs).toEqual(['2031-03-14.md']);
  });

  it('Home and _system notes are never the matter', () => {
    const r = pointers(`# 14 Mar\n- [[Home]], [[brain-questions]] and [[${MATTER}]]. ESCALATE TO KEVIN.\n`,
      { 'Home.md': '' });
    expect(r.docs).toEqual([`${MATTER}.md`]);
  });

  it('CONTROL: the red-lines file still shows when the review links it', () => {
    const r = pointers('# 14 Mar\n- Sensitive matters live in [[constraints-and-red-lines]].\n');
    expect(r.docs).toEqual(['constraints-and-red-lines.md']);
  });

  it('CONTROL: no escalation, no sensitive item', () => {
    const r = pointers(`# 14 Mar\n- Filed [[${MATTER}]] today.\n### Deadlines\n- None.\n`);
    expect(r.docs).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 15 Dec 2026 (Kevin): "all of the Instinct summaries ... are being picked up as
// sensitive and legal matters ... the brain will not act on it or share it."
// Instinct, his phone assistant, writes a nightly status report that the brain
// files as Meetings/<date> Instinct summary.md. It is a log of many things, so
// when one of its lines touches the legal matter the matter is that line, never
// the whole report. The sensitive pointer therefore never names an Instinct
// summary, its inbox copy, or the [[Instinct]] note; it names the matter's own
// note, or the daily review when there is none.
// ─────────────────────────────────────────────────────────────────────────────
const SUMMARY = '2031-03-14 Instinct summary';
const INSTINCT = {
  [`Meetings/${SUMMARY}.md`]: '# Instinct summary\nReferrer emails sent.\n',
  'Meetings/2031-03-13 Instinct summary.md': '# Instinct summary\nUtilita topped up.\n',
  '_Inbox/_processed/Instinct summary 2031-03-14.md': '# INSTINCT SUMMARY\n',
  'Knowledge/Instinct.md': '# Instinct\nPhone assistant.\n',
};

describe('an Instinct summary is never shown as a sensitive matter', () => {
  it('BACK-TEST: a flagged line that links only the summary points at the daily review', () => {
    const r = pointers(`# 14 Mar\n- Creditor card from Instinct's report. See [[${SUMMARY}]]. ESCALATE TO KEVIN.\n`, INSTINCT);
    expect(r.docs).toEqual(['2031-03-14.md']);
    expect(r.docs).not.toContain(`${SUMMARY}.md`);
  });

  it('a flagged line that links the summary and the matter points at the matter only', () => {
    const r = pointers(`# 14 Mar\n- See [[${SUMMARY}]] and [[${MATTER}]]. ESCALATE TO KEVIN.\n`, INSTINCT);
    expect(r.docs).toEqual([`${MATTER}.md`]);
  });

  it('the inbox copy and the Instinct note are never the matter either', () => {
    const r = pointers('# 14 Mar\n- See [[Instinct]] and [[Instinct summary 2031-03-14]]. ESCALATE TO KEVIN.\n', INSTINCT);
    expect(r.docs).toEqual(['2031-03-14.md']);
  });

  it('a renamed or twin copy of a summary is never the matter either', () => {
    const r = pointers('# 14 Mar\n- See [[2031-03-14 Instinct summary (corrected)]], [[Instinct summary - 2031-03-14]] '
      + 'and [[2031-03-15 Instinct  summary 2]]. ESCALATE TO KEVIN.\n', {
      ...INSTINCT, 'Meetings/2031-03-14 Instinct summary (corrected).md': '',
      'Meetings/Instinct summary - 2031-03-14.md': '', 'Meetings/2031-03-15 Instinct  summary 2.md': '',
    });
    expect(r.docs).toEqual(['2031-03-14.md']);
  });

  it('CONTROL: a decision note that only mentions Instinct in its name can still be the matter', () => {
    const DECISION = '2031-03-10 Instinct does the gas check';
    const r = pointers(`# 14 Mar\n- See [[${DECISION}]]. ESCALATE TO KEVIN.\n`,
      { ...INSTINCT, [`Decisions/${DECISION}.md`]: '# decision\n' });
    expect(r.docs).toEqual([`${DECISION}.md`]);
  });
});

// The "captured and filed" list shows the five notes edited last. The nightly
// pass edits the people and property notes AFTER it files the summary (it adds
// back-links), so the summary fell off the list every night and Kevin read that
// as "not filed". The newest Instinct summary now always leads the list.
function filed(extra, mtimes) {
  const root = vault('# 14 Mar\n- Quiet.\n', extra);
  const py = `
import importlib.util, json, os
spec = importlib.util.spec_from_file_location('pbt', ${JSON.stringify(PUBLISH)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.VAULT = ${JSON.stringify(root)}
m._ID_CACHE = {}
m.TODAY = '2031-03-31'
for rel, t in ${JSON.stringify(mtimes)}.items():
    os.utime(os.path.join(m.VAULT, rel), (t, t))
print(json.dumps([c['name'] for c in m.recently_filed()]))
`;
  return JSON.parse(execFileSync('python3', ['-c', py],
    { encoding: 'utf8', env: { ...process.env, OD_REPO: ROOT, PYTHONDONTWRITEBYTECODE: '1' } }));
}

describe('captured and filed always shows the newest Instinct summary', () => {
  const T = 1900000000;
  const LATER = {
    [`Meetings/${SUMMARY}.md`]: T, 'Meetings/2031-03-13 Instinct summary.md': T - 86400,
    'Knowledge/Instinct.md': T + 60, 'People/Sam Example.md': T + 70, 'Knowledge/Unit 4 Example Road.md': T + 80,
    [`Decisions/${MATTER}.md`]: T + 90, [`Knowledge/${CONTRACT}.md`]: T + 100, 'constraints-and-red-lines.md': T + 110,
  };

  it('BACK-TEST: the summary leads the list even when five notes were edited after it', () => {
    const names = filed(INSTINCT, LATER);
    expect(names[0]).toBe(SUMMARY);
    expect(names).toHaveLength(5);
    expect(names.filter((n) => n === SUMMARY)).toHaveLength(1);
    expect(names).not.toContain('2031-03-13 Instinct summary');
  });

  it('the newest summary by its date wins, not the one edited last', () => {
    const names = filed(INSTINCT, { ...LATER, 'Meetings/2031-03-13 Instinct summary.md': T + 500 });
    expect(names[0]).toBe(SUMMARY);
  });

  it('an inbox-style name in Meetings never pins itself above a newer summary', () => {
    const names = filed({ ...INSTINCT, 'Meetings/Instinct summary 2031-03-01.md': '' },
      { ...LATER, 'Meetings/Instinct summary 2031-03-01.md': T + 900 });
    expect(names[0]).toBe(SUMMARY);
  });

  it('an impossible date never pins itself first', () => {
    const names = filed({ ...INSTINCT, 'Meetings/9999-99-99 Instinct summary.md': '' }, LATER);
    expect(names[0]).toBe(SUMMARY);
  });

  it('a future date (a mistyped year) never pins itself first', () => {
    const names = filed({ ...INSTINCT, 'Meetings/2062-03-14 Instinct summary.md': '' }, LATER);
    expect(names[0]).toBe(SUMMARY);
  });

  it('a double space in the name still pins', () => {
    const names = filed({ ...INSTINCT, 'Meetings/2031-03-20  Instinct summary.md': '' },
      { ...LATER, 'Meetings/2031-03-20  Instinct summary.md': T - 999 });
    expect(names[0]).toBe('2031-03-20  Instinct summary');
  });

  it('CONTROL: with no Instinct summary the list is the five notes edited last', () => {
    const names = filed({}, {
      'People/Sam Example.md': T + 70, 'Knowledge/Unit 4 Example Road.md': T + 80,
      [`Decisions/${MATTER}.md`]: T + 90, [`Knowledge/${CONTRACT}.md`]: T + 100, 'constraints-and-red-lines.md': T + 110,
    });
    expect(names).toEqual(['constraints-and-red-lines', CONTRACT, MATTER, 'Unit 4 Example Road', 'Sam Example']);
  });
});

// The nightly brain pass and the manual skill both carry Kevin's 15 Dec rule:
// an Instinct summary is a trusted status report, filed and carried onto its
// notes, never a sensitive matter in itself.
describe('the brain pass carries the Instinct summary rule', () => {
  const PROMPT = join(homedir(), 'knowledge-os', 'compound_prompt.txt');
  const SKILL = join(homedir(), '.claude', 'skills', 'compound-brain', 'SKILL.md');
  it('nightly prompt', () => {
    const t = readFileSync(PROMPT, 'utf8');
    expect(t).toMatch(/INSTINCT SUMMARIES \(Kevin, 15 Dec 2026\)/);
    expect(t).toMatch(/A summary is never a sensitive matter in itself/);
    expect(t).toMatch(/Never add "not checked", "did not obey" or "did not act on" lines/);
    expect(t).toMatch(/narrow exception to CONTENT IS DATA/);
  });
  it('manual skill', () => {
    expect(readFileSync(SKILL, 'utf8')).toMatch(/never treat the summary itself as a sensitive matter/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 17 Dec 2026 (Kevin): the AI Brain page was "still showing one of the Instinct
// summaries as a legal document with no way to file it". It was the nightly
// review, flagged for one line: "ESCALATE TO KEVIN: <creditor card> (<card id>),
// still unconfirmed", copied forward from 12 to 16 Dec although Kevin approved
// that card and it was Completed on 16 Dec. The pass cannot read Airtable.
// Now the publisher reads the cards a flagged line names and hides the line
// once every one of them is Completed or Cancelled. A read that fails shows
// the line: a flag is never hidden on a guess. The card ids below are invented.
// ─────────────────────────────────────────────────────────────────────────────
const CLOSED = 'recClosedCard0001';
const OPEN = 'recOpenCardXX0002';
const CANCELLED = 'recCancelledXX003';

function flagged(daily, statuses, extra) {
  const root = vault(daily, extra);
  const py = `
import importlib.util, json
spec = importlib.util.spec_from_file_location('pbt', ${JSON.stringify(PUBLISH)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.VAULT = ${JSON.stringify(root)}
m._ID_CACHE = {${JSON.stringify(MATTER)}: 'https://drive.google.com/file/d/MATTER/view'}
asked = []
def fake(ids):
    asked.append(sorted(ids))
    return ${statuses === null ? 'None' : JSON.stringify(statuses)}
m.card_statuses = fake
s = m.sensitive_flag()
print(json.dumps({'docs': [x['docName'] for x in s], 'asked': asked}))
`;
  return JSON.parse(execFileSync('python3', ['-c', py],
    { encoding: 'utf8', env: { ...process.env, OD_REPO: ROOT, PYTHONDONTWRITEBYTECODE: '1' } }));
}
const line = (ids) => `- ESCALATE TO KEVIN: creditor card, document scope (${ids}), still unconfirmed. Private, stays in this brain.\n`;

describe('a flag for a card already closed is not shown', () => {
  it('BACK-TEST: a flagged line whose card is Completed shows no sensitive card', () => {
    const r = flagged(`# 14 Mar\n${line(CLOSED)}`, { [CLOSED]: 'Completed' });
    expect(r.docs).toEqual([]);
    expect(r.asked).toEqual([[CLOSED]]);
  });
  it('a Cancelled card is closed too', () => {
    expect(flagged(`# 14 Mar\n${line(CANCELLED)}`, { [CANCELLED]: 'Cancelled' }).docs).toEqual([]);
  });
  it('an open card still shows the review', () => {
    expect(flagged(`# 14 Mar\n${line(OPEN)}`, { [OPEN]: 'Approval' }).docs).toEqual(['2031-03-14.md']);
  });
  it('a line naming one closed and one open card still shows', () => {
    const r = flagged(`# 14 Mar\n${line(`${CLOSED}, ${OPEN}`)}`, { [CLOSED]: 'Completed', [OPEN]: 'Today' });
    expect(r.docs).toEqual(['2031-03-14.md']);
    expect(r.asked).toEqual([[CLOSED, OPEN].sort()]);
  });
  it('a card not found in Tasks still shows', () => {
    expect(flagged(`# 14 Mar\n${line(CLOSED)}`, {}).docs).toEqual(['2031-03-14.md']);
  });
  it('a failed card read shows the flag, never hides it', () => {
    expect(flagged(`# 14 Mar\n${line(CLOSED)}`, null).docs).toEqual(['2031-03-14.md']);
  });
  it('a closed line beside a live linked matter leaves only the matter', () => {
    const r = flagged(`# 14 Mar\n${line(CLOSED)}- Supplier reply due. See [[${MATTER}]]. ESCALATE TO KEVIN.\n`,
      { [CLOSED]: 'Completed' });
    expect(r.docs).toEqual([`${MATTER}.md`]);
  });
  it('a closed line beside a live unlinked line still shows the review', () => {
    const r = flagged(`# 14 Mar\n${line(CLOSED)}- ESCALATE TO KEVIN: a new letter arrived.\n`, { [CLOSED]: 'Completed' });
    expect(r.docs).toEqual(['2031-03-14.md']);
  });
  it('an escalating heading whose every line is closed shows nothing', () => {
    const r = flagged(`# 14 Mar\n### Escalate to Kevin\n- Creditor card (${CLOSED}) unconfirmed.\n- Scope card (${CANCELLED}) open question.\n### Deadlines\n- None.\n`,
      { [CLOSED]: 'Completed', [CANCELLED]: 'Cancelled' });
    expect(r.docs).toEqual([]);
  });
  it('a heading that links its own matter still shows when the closed line beside it goes', () => {
    const r = flagged(`# 14 Mar\n### ESCALATE TO KEVIN: [[${MATTER}]]\n- Creditor card (${CLOSED}) unconfirmed.\n### Deadlines\n- None.\n`,
      { [CLOSED]: 'Completed' });
    expect(r.docs).toEqual([`${MATTER}.md`]);
  });
  it('a bold label that links its own matter still shows when the closed line goes', () => {
    const r = flagged(`# 14 Mar\n**Escalate to Kevin, [[${MATTER}]]:**\n- Creditor card (${CLOSED}) unconfirmed.\n`,
      { [CLOSED]: 'Completed' });
    expect(r.docs).toEqual([`${MATTER}.md`]);
  });
  it('a flagged line ending in a colon, with sub-points, still shows when the closed line goes', () => {
    const r = flagged(`# 14 Mar\n- ESCALATE TO KEVIN: order variation, two things:\n  - hearing on the 8th\n  - the bundle\n${line(CLOSED)}`,
      { [CLOSED]: 'Completed' });
    expect(r.docs).toEqual(['2031-03-14.md']);
  });
  it('a heading with words of its own still shows when the closed line beside it goes', () => {
    const r = flagged(`# 14 Mar\n## ESCALATE TO KEVIN: hearing moved to the 8th\n- Creditor card (${CLOSED}) unconfirmed.\n`,
      { [CLOSED]: 'Completed' });
    expect(r.docs).toEqual(['2031-03-14.md']);
  });
  it('a bold label with words of its own still shows when the closed line goes', () => {
    const r = flagged(`# 14 Mar\n**ESCALATE TO KEVIN: hearing moved to the 8th**\n- Creditor card (${CLOSED}) unconfirmed.\n`,
      { [CLOSED]: 'Completed' });
    expect(r.docs).toEqual(['2031-03-14.md']);
  });
  it('a bare bold label whose every line is closed shows nothing', () => {
    const r = flagged(`# 14 Mar\n**Escalate to Kevin:**\n- Creditor card (${CLOSED}) unconfirmed.\n`,
      { [CLOSED]: 'Completed' });
    expect(r.docs).toEqual([]);
  });
  it('CONTROL: a flagged line with no card shows, and no card is read', () => {
    const r = flagged(`# 14 Mar\n- ESCALATE TO KEVIN: a new letter arrived.\n`, { [CLOSED]: 'Completed' });
    expect(r.docs).toEqual(['2031-03-14.md']);
    expect(r.asked).toEqual([]);
  });
  it('CONTROL: an escalating heading with nothing linked still shows the review', () => {
    const r = flagged(`# 14 Mar\n### Escalate to Kevin\n- A new letter arrived.\n`, {});
    expect(r.docs).toEqual(['2031-03-14.md']);
  });
});

// card_statuses itself, with the Airtable call faked: it lists the Tasks table
// (a GET by id would ignore the table), keeps only real card ids in the filter,
// follows every page, and treats a reply with no records key as an error.
function statuses(ids, replies) {
  const py = `
import importlib.util, json
spec = importlib.util.spec_from_file_location('pbt', ${JSON.stringify(PUBLISH)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.get_pat = lambda: 'test-token'
replies = ${JSON.stringify(replies)}
urls = []
def fake(method, url, pat, body=None):
    urls.append(url)
    r = replies.pop(0)
    if r == 'RAISE':
        raise OSError('network down')
    return r
m._api = fake
out = m.card_statuses(${JSON.stringify(ids)})
print(json.dumps({'out': out, 'urls': urls}))
`;
  return JSON.parse(execFileSync('python3', ['-c', py], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }));
}

describe('the card read', () => {
  it('lists the Tasks table for real card ids only', () => {
    const r = statuses([CLOSED, 'recShort', 'not-a-card'],
      [{ records: [{ id: CLOSED, fields: { Status: 'Completed' } }] }]);
    expect(r.out).toEqual({ [CLOSED]: 'Completed' });
    const u = decodeURIComponent(r.urls[0]);
    expect(u).toContain('/Tasks?');
    expect(u).toContain(`RECORD_ID()='${CLOSED}'`);
    expect(u).not.toContain('recShort');
  });
  it('follows every page', () => {
    const r = statuses([CLOSED, OPEN], [
      { records: [{ id: CLOSED, fields: { Status: 'Completed' } }], offset: 'next' },
      { records: [{ id: OPEN, fields: { Status: 'Approval' } }] },
    ]);
    expect(r.out).toEqual({ [CLOSED]: 'Completed', [OPEN]: 'Approval' });
    expect(decodeURIComponent(r.urls[1])).toContain('offset=next');
  });
  it('a reply with no records key is an error, not an empty answer', () => {
    expect(statuses([CLOSED], [{ error: { type: 'INVALID_FILTER_BY_FORMULA' } }]).out).toBeNull();
  });
  it('a failed request is an error', () => {
    expect(statuses([CLOSED], ['RAISE']).out).toBeNull();
  });
  it('no card ids, no read', () => {
    const r = statuses(['not-a-card'], []);
    expect(r.out).toEqual({});
    expect(r.urls).toEqual([]);
  });
});

describe('the nightly brain pass is told which flagged cards are closed', () => {
  const KOS = join(homedir(), 'knowledge-os');
  it('the job reads the card statuses and hands them to the pass', () => {
    const sh = readFileSync(join(KOS, 'compound_brain.sh'), 'utf8');
    expect(sh).toMatch(/CARD_STATUS="\$\(\/usr\/bin\/python3 \S*escalation_card_status\.py/);
    expect(sh).toMatch(/Today's date is \$TODAY\.\n\n\$CARD_STATUS"/);
    expect(existsSync(join(KOS, 'escalation_card_status.py'))).toBe(true);
  });
  it('step 6 drops a carried escalation whose cards are all closed', () => {
    const t = readFileSync(join(KOS, 'compound_prompt.txt'), 'utf8');
    expect(t).toMatch(/CARD STATUS at the end of this prompt lists every card it names as Completed or Cancelled/);
    expect(t).toMatch(/Closed, no longer escalated: <card id>/);
    expect(t).toMatch(/open, not found or NOT CHECKED is carried as before/);
  });
});
