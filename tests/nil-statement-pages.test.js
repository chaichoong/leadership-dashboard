// A letting agent's nil statement reaches the Cash Flow Voids page and the rent statement (approved build
// rec0UMFVeEMxOAcXx, follow-up to finding 20261118-agent-dispatch-1354). Kevin, 19 Nov 2026: a month the letting
// agent's statement shows as a nil payout is not owed. The rent check already obeyed it; the page and the statement
// still counted the month as owed.
//
// Every function is extracted from the shipped js/arrears.js and run, never re-implemented. The reader is also
// checked against the Python reader the rent check uses (nil_statement_dates in scripts/agent_email_format.py), on
// the same comments, so the two cannot drift. Every id, name, date and amount here is invented: this repo is public.
//
// Back-test: run against origin/main's js/arrears.js (NIL_BACKTEST_AR=<path>) and every nil case fails there.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const AR = readFileSync(process.env.NIL_BACKTEST_AR || resolve(ROOT, 'js/arrears.js'), 'utf8');
const DASH = readFileSync(process.env.NIL_BACKTEST_DASH || resolve(ROOT, 'js/dashboard.js'), 'utf8');
const CFV = readFileSync(process.env.NIL_BACKTEST_CFV || resolve(ROOT, 'js/cfv.js'), 'utf8');

function extract(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start === -1) return '';            // an older arrears.js lacks it: the case fails on its result, not on load
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`could not parse ${name}`);
}
const constLine = (name) => (AR.match(new RegExp(`const ${name} = [^;]+;`)) || [''])[0];

const realTz = process.env.TZ;
beforeAll(() => { process.env.TZ = 'Europe/London'; });
afterAll(() => { if (realTz === undefined) delete process.env.TZ; else process.env.TZ = realTz; });

const F = { tenRent: 'rent', tenStartDate: 'start', tenDueDay: 'due', tenSetOffFrom: 'from', tenSetOffUntil: 'until',
  txDate: 'date', txReconciled: 'rec', txDescription: 'desc' };
const getField = (o, k) => (o.fields ? o.fields[k] : o[k]);
const getNumVal = (o, k, d) => { const v = Number(getField(o, k)); return Number.isFinite(v) && v > 0 ? v : d; };

function load(win, tenantTypeOf = null) {
  const names = ['F', 'getField', 'getNumVal', 'allTransactions', 'txLinkedToTenancy', 'txDisplayAmount',
    'S8_THRESHOLD_DAYS', 'rentSetOffWindow', 'window', 'getTenantTypeForTenancy', 'buildTenantLookup'];
  const body = [
    constLine('NIL_STATEMENT_SENTENCE'), constLine('NIL_WITHDRAWN_SENTENCE'), constLine('DATA_START'),
    ...['rsDayNo', 'rsIsoDayNo', 'rsLocalIso', 'rsSetOffAfterPayments', 'getTenancyStartDate', 'nilStatementDates',
      'rsNilDates', 'rsNilDueIso', 'rsNilCredits', 'nilCoversCurrentCycle', 'isCurrentlyInArrears', 'computeRentStatement'].map((n) => extract(AR, n)),
    `return { nilStatementDates: typeof nilStatementDates === 'function' ? nilStatementDates : () => new Set(),
      nilCoversCurrentCycle: typeof nilCoversCurrentCycle === 'function' ? nilCoversCurrentCycle : () => false,
      isCurrentlyInArrears, computeRentStatement };`,
  ].join('\n');
  // eslint-disable-next-line no-new-func
  return new Function(...names, body)(F, getField, getNumVal, [], () => false, (tx) => tx.amount, 62, () => null, win,
    tenantTypeOf || (() => null), () => new Map());
}

const SENT = "the letting agent's statement shows no payout for the rent due that day";
const WSENT = 'the nil statement recorded for that rent is withdrawn';
const nil = (day, at) => ({ text: `14 Nov 2026 09:30: NIL STATEMENT ${day}: ${SENT}. Evidence: statement ref EX-1.`, createdTime: at });
const withdrawn = (day, at) => ({ text: `15 Nov 2026 10:00: NIL STATEMENT WITHDRAWN ${day}: ${WSENT}.`, createdTime: at });

const TEN = { id: 'recTenA', fields: { rent: 620, start: '2026-01-10', due: '10' } };
const tx = (date, amount) => ({ id: `tx${date}`, fields: { date, rec: true, desc: 'Rent' }, amount });
const day = (s) => new Date(s + 'T00:00:00');

describe('nilStatementDates: the page reads the comment exactly as the rent check does', () => {
  const { nilStatementDates } = load({});
  it('reads a comment in the door shape', () => {
    expect([...nilStatementDates([nil('2026-11-10', '2026-11-14T09:30:00.000Z')])]).toEqual(['2026-11-10']);
  });
  it('ignores a plain comment that only quotes the marker', () => {
    expect(nilStatementDates([{ text: `Note: NIL STATEMENT 2026-11-10: ${SENT}`, createdTime: '2026-11-14T09:30:00.000Z' }]).size).toBe(0);
  });
  it('a later withdrawal takes the date out, and a later nil puts it back', () => {
    const a = nil('2026-11-10', '2026-11-14T09:30:00.000Z');
    const w = withdrawn('2026-11-10', '2026-11-15T10:00:00.000Z');
    expect(nilStatementDates([w, a]).size).toBe(0);
    expect([...nilStatementDates([a, w, nil('2026-11-10', '2026-11-16T08:00:00.000Z')])]).toEqual(['2026-11-10']);
  });
  it('agrees with the Python reader on the same comments', () => {
    const comments = [
      nil('2026-11-10', '2026-11-14T09:30:00.000Z'), nil('2026-10-10', '2026-10-14T09:30:00.000Z'),
      withdrawn('2026-10-10', '2026-10-20T09:30:00.000Z'), nil('2026-09-10', '2026-09-12T09:30:00.000Z'),
      { text: `see NIL STATEMENT 2026-08-10: ${SENT}`, createdTime: '2026-08-12T09:30:00.000Z' },
      nil('2026-02-30', '2026-03-01T09:30:00.000Z'),
    ];
    const py = execFileSync('python3', ['-c', [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(resolve(ROOT, 'scripts'))})`,
      'from agent_email_format import nil_statement_dates',
      'print(json.dumps(sorted(d.isoformat() for d in nil_statement_dates(json.loads(sys.stdin.read())))))',
    ].join('\n')], { input: JSON.stringify(comments), encoding: 'utf8' });
    const pyDates = JSON.parse(py.trim().split('\n').pop());
    expect(pyDates).toEqual(['2026-09-10', '2026-11-10']);   // control: the Python side read something
    expect([...nilStatementDates(comments)].sort()).toEqual(pyDates);
  });
});

describe('isCurrentlyInArrears: a nil month is covered as a payment would cover it', () => {
  const today = day('2026-11-13');
  const paidOct = new Map([['recTenA', [tx('2026-10-10', 620)]]]);
  it('flagged without the nil date (control), cleared with it', () => {
    const plain = load({ nilStatementsByTenancy: new Map() });
    expect(plain.isCurrentlyInArrears(TEN, 'Agent-Managed', today, paidOct)).toBe(true);
    const withNil = load({ nilStatementsByTenancy: new Map([['recTenA', new Set(['2026-11-10'])]]) });
    expect(withNil.isCurrentlyInArrears(TEN, 'Agent-Managed', today, paidOct)).toBe(false);
  });
  it('a nil date for another month does not clear it', () => {
    const other = load({ nilStatementsByTenancy: new Map([['recTenA', new Set(['2026-09-10'])]]) });
    expect(other.isCurrentlyInArrears(TEN, 'Agent-Managed', today, paidOct)).toBe(true);
  });
  it('a tenancy whose comments could not be read is counted as before', () => {
    const unchecked = load({ nilStatementsByTenancy: new Map(), nilStatementsUnchecked: new Set(['recTenA']) });
    expect(unchecked.isCurrentlyInArrears(TEN, 'Agent-Managed', today, paidOct)).toBe(true);
  });
  it('a tenancy that is not agent-managed ignores the map', () => {
    const m = load({ nilStatementsByTenancy: new Map([['recTenA', new Set(['2026-11-10'])]]) });
    expect(m.isCurrentlyInArrears(TEN, 'Working', today, paidOct)).toBe(true);
  });
});

// Review of PR #1136, round 3: the nil-statement tool stores a due day the month lacks as the month's last day, so a
// due-day-31 tenancy's November nil month is 2026-11-30. The page built its date unclamped (1 December) and never
// matched it, so the tenancy stayed a CFV.
describe('a due day the month lacks matches the nil date as the tool stores it', () => {
  const TEN31 = { id: 'recTenA', fields: { rent: 620, start: '2026-01-31', due: '31' } };
  const paidOct = new Map([['recTenA', [tx('2026-10-31', 620)]]]);
  const nov30 = { nilStatementsByTenancy: new Map([['recTenA', new Set(['2026-11-30'])]]) };
  it('isCurrentlyInArrears: flagged without the nil date (control), cleared by 2026-11-30', () => {
    const today = day('2026-12-02');      // before December's due day: November's cycle is judged
    expect(load({ nilStatementsByTenancy: new Map() }).isCurrentlyInArrears(TEN31, 'Agent-Managed', today, paidOct)).toBe(true);
    expect(load(nov30).isCurrentlyInArrears(TEN31, 'Agent-Managed', today, paidOct)).toBe(false);
  });
  it('nilCoversCurrentCycle names 2026-11-30 for November, and February clamps to the 28th', () => {
    expect(load(nov30).nilCoversCurrentCycle(TEN31, 'Agent-Managed', day('2026-12-02'))).toBe(true);
    const feb = { nilStatementsByTenancy: new Map([['recTenA', new Set(['2027-02-28'])]]) };
    expect(load(feb).nilCoversCurrentCycle(TEN31, 'Agent-Managed', day('2027-03-05'))).toBe(true);
    expect(load(feb).nilCoversCurrentCycle(TEN31, 'Agent-Managed', day('2027-04-05'))).toBe(false);
  });
  it('the cycle a January judgement looks back to is December of the year before', () => {
    const dec = { nilStatementsByTenancy: new Map([['recTenA', new Set(['2026-12-31'])]]) };
    expect(load(dec).nilCoversCurrentCycle(TEN31, 'Agent-Managed', day('2027-01-05'))).toBe(true);
  });
});

describe('computeRentStatement: the nil month comes off the balance', () => {
  const today = day('2026-12-15');
  const pays = new Map([['recTenA', [tx('2026-10-10', 620)]]]);
  const base = load({ nilStatementsByTenancy: new Map() }).computeRentStatement(TEN, 'Agent-Managed', today, pays);
  it('credits the rent period from the due date to the day before the next due date', () => {
    const s = load({ nilStatementsByTenancy: new Map([['recTenA', new Set(['2026-11-10'])]]) })
      .computeRentStatement(TEN, 'Agent-Managed', today, pays);
    // 10 Nov to 9 Dec is 30 days at 620/31 a day.
    expect(s.nilCredits).toEqual([expect.objectContaining({ days: 30 })]);
    expect(base.balance - s.balance).toBeCloseTo((620 / 31) * 30, 6);
  });
  it('a nil date before the tenancy start or in the future changes nothing', () => {
    const s = load({ nilStatementsByTenancy: new Map([['recTenA', new Set(['2025-12-10', '2027-01-10'])]]) })
      .computeRentStatement(TEN, 'Agent-Managed', today, pays);
    expect(s.balance).toBeCloseTo(base.balance, 6);
  });
  it('the period is clipped at today', () => {
    const s = load({ nilStatementsByTenancy: new Map([['recTenA', new Set(['2026-12-10'])]]) })
      .computeRentStatement(TEN, 'Agent-Managed', today, pays);
    expect(s.nilCredits).toEqual([expect.objectContaining({ days: 5 })]);   // 10 to 14 Dec
  });
  it('a tenancy that is not agent-managed ignores the map', () => {
    const m = load({ nilStatementsByTenancy: new Map([['recTenA', new Set(['2026-11-10'])]]) });
    const plain = load({ nilStatementsByTenancy: new Map() });
    expect(m.computeRentStatement(TEN, 'Working', today, pays).balance)
      .toBeCloseTo(plain.computeRentStatement(TEN, 'Working', today, pays).balance, 6);
  });
});

// Review of PR #1136: a nil month made a CFV tenancy look paid, so the CFV page's auto-return wrote In Payment and a
// false "reconciled transaction detected" comment from a page load. And the Leadership Dashboard passes no tenant type,
// so its potential count ignored the nil month and disagreed with the CFV tab.
describe('a nil month is never a payment: the CFV tab skips it before the auto-return', () => {
  const today = day('2026-11-13');
  const map = { nilStatementsByTenancy: new Map([['recTenA', new Set(['2026-11-10'])]]) };
  it('nilCoversCurrentCycle names the cycle isCurrentlyInArrears judges', () => {
    const m = load(map);
    expect(m.nilCoversCurrentCycle(TEN, 'Agent-Managed', today)).toBe(true);
    expect(m.nilCoversCurrentCycle(TEN, 'Agent-Managed', day('2026-11-11'))).toBe(false);   // before the tolerance: October's cycle
    expect(m.nilCoversCurrentCycle(TEN, 'Working', today)).toBe(false);
    expect(load({ nilStatementsByTenancy: new Map() }).nilCoversCurrentCycle(TEN, 'Agent-Managed', today)).toBe(false);
  });
  it('detectCFVs Path A returns on the nil month BEFORE the auto-return queue', () => {
    const body = extract(CFV, 'detectCFVs');
    const nilAt = body.indexOf('nilCoversCurrentCycle(');
    const queueAt = body.indexOf('autoReturnQueue.push(');
    expect(nilAt, 'no nil-month check in detectCFVs').toBeGreaterThan(-1);
    expect(nilAt).toBeLessThan(queueAt);
    expect(body.slice(nilAt, body.indexOf('\n', body.indexOf(')) return;', nilAt)))).toContain('return');
  });
  it('a caller with no tenant type (the dashboard count) has it looked up', () => {
    const paidOct = new Map([['recTenA', [tx('2026-10-10', 620)]]]);
    const m = load(map, () => 'Agent-Managed');
    expect(m.isCurrentlyInArrears(TEN, null, today, paidOct)).toBe(false);
    const w = load(map, () => 'Working');
    expect(w.isCurrentlyInArrears(TEN, null, today, paidOct)).toBe(true);
  });
});

// Review of PR #1136, round 2: the Leadership Dashboard's potential-CFV count was drawn before anything started the
// nil read and was never drawn again, so on a load with no cache it went on counting the nil month.
describe('the Leadership Dashboard count waits for the nil months', () => {
  it('renderDashboard starts the nil read and draws itself again when it first finishes', () => {
    const body = extract(DASH, 'renderDashboard');
    const loadAt = body.indexOf('loadNilStatements()');
    expect(loadAt, 'renderDashboard never starts the nil read').toBeGreaterThan(-1);
    expect(loadAt).toBeLessThan(body.indexOf('isCurrentlyInArrears('));
    expect(body.slice(loadAt, loadAt + 300)).toMatch(/if \(first[^)]*\) renderDashboard\(/);
  });
});
