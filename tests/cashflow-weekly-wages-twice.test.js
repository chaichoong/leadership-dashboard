import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import vm from 'vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(ROOT, p), 'utf8');

// ── Cash flow: a weekly wage counted twice (finding 20261201-agent-dispatch-1517) ──
//
// The forecast's "Weekly costs" box lives in the browser and starts at Wages £150 every Friday.
// Once the same wage is a Weekly row in Costs, the forecast took £150 from the Costs row AND £150
// from the box. The rule now: what Costs pays a week in wages (active, Daily/Weekly/Fortnightly/
// 4-Weekly, linked to a labour sub-category: ReKpis.labourInCosts) comes off the box's wages lines
// in order, and whatever is left still counts. Pairs that look like the same money but do not match
// the rule are warned about, never skipped.
//
// Loaded against the REAL js/re-kpis.js and js/cashflow.js in one vm.

const LABOUR = ['recLabourOpexTest', 'recLabourCogsTest'];
const FLD = { costName: 'fldName', costFrequency: 'fldFreq', costExpected: 'fldExp', costSubCategory: 'fldSub' };

function load() {
  const sb = {
    window: {}, document: { getElementById: () => null, querySelectorAll: () => [] },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    console, Math, Date, Number, String, Object, Array, Set, JSON, isNaN, isFinite, parseFloat, parseInt,
    WAGES_TARGET_GBP: 650, F: FLD, getField: (r, f) => r?.fields?.[f],
  };
  vm.createContext(sb);
  vm.runInContext(read('js/re-kpis.js'), sb);
  sb.ReKpis = sb.window.ReKpis;
  vm.runInContext(read('js/cashflow.js'), sb);
  vm.runInContext(`Object.assign(globalThis, {
    waApplyWagesInCosts, waWagesWarnings, waCostRows, costPerOccurrence, waDefaultCommitments,
  })`, sb);
  return sb;
}
const s = load();
const K = s.ReKpis;

// A Costs record as Airtable returns it. Expected Cost is the MONTHLY equivalent (£650 = £150 a week).
let n = 0;
const cost = (o = {}) => ({ id: o.id || `recCost${++n}`, fields: {
  [FLD.costName]: o.name || 'Weekly wage (test)',
  [FLD.costFrequency]: o.f || 'Weekly',
  [FLD.costExpected]: o.e ?? 650,
  [FLD.costSubCategory]: o.s || [LABOUR[0]],
} });
const BOX = { label: 'Wages', amount: 150, day: 5 };
const OCC = { weekly: 1, fortnightly: 0.5, '4-weekly': 0.25, daily: 7, monthly: 12 / 52 };

// What one week takes out in the forecast: every active cost at its real per-week rate, plus the box
// lines the rule still counts.
function week(box, records) {
  const rows = s.waCostRows(records);
  const fromCosts = rows.reduce((t, c) => t + s.costPerOccurrence(c.expected, c.frequency) * (OCC[c.frequency.trim().toLowerCase()] ?? 0), 0);
  const labour = K.labourInCosts({ costs: rows, labourIds: LABOUR });
  const split = s.waApplyWagesInCosts(box, labour, LABOUR);
  const fromBox = split.counted.reduce((t, c) => t + (c.amount || 0), 0);
  return { total: Math.round((fromCosts + fromBox) * 100) / 100, split, warnings: s.waWagesWarnings(box, rows, LABOUR) };
}

describe('the weekly costs box: Costs pays part or all of the wages, the rest still counts', () => {
  it('box only 150, Costs only 150, both 150', () => {
    expect(week([BOX], []).total).toBe(150);
    expect(week([], [cost()]).total).toBe(150);
    expect(week([BOX], [cost()]).total).toBe(150);
  });

  it('the default box (nothing saved) is covered the same way', () => {
    expect(JSON.parse(JSON.stringify(s.waDefaultCommitments()))).toEqual([BOX]);
    expect(week(s.waDefaultCommitments(), [cost()]).total).toBe(150);
  });

  it('box 300 + Costs 150 = 300 (150 still counted), and the note numbers say so', () => {
    const r = week([{ ...BOX, amount: 300 }], [cost({ name: 'Site wage (test)' })]);
    expect(r.total).toBe(300);
    expect(r.split).toMatchObject({ boxWages: 300, covered: 150, stillCounted: 150, perWeek: 150 });
    expect(r.split.costs.map((c) => c.name)).toEqual(['Site wage (test)']);
  });

  it('two box lines of 150 + one Costs 150 = 300: the first line is covered, the second counts', () => {
    const r = week([BOX, { label: 'Wages', amount: 150, day: 1 }], [cost()]);
    expect(r.total).toBe(300);
    expect(r.split.counted).toEqual([{ label: 'Wages', amount: 150, day: 1 }]);
  });

  it('a labour-tagged weekly cost of 40 covers 40 of the box 150: 110 still counted, total 150', () => {
    const r = week([BOX], [cost({ name: 'Cleaner (test)', e: 173.33 })]);
    expect(r.total).toBe(150);
    expect(r.split.counted[0].amount).toBe(110);
  });

  it('Fortnightly, 4-Weekly and Daily labour costs cover their per-week equivalent', () => {
    for (const f of ['Fortnightly', '4-Weekly']) expect(week([BOX], [cost({ f })]).total).toBe(150);
    // Daily: the forecast pays 650 x 12/365 a day, 149.59 a week, so the one wage reads 149.59, never 299.59.
    expect(week([BOX], [cost({ f: 'Daily' })]).total).toBeCloseTo(149.59, 2);
  });

  it('a row stored the old way (150 as Expected Cost on a Weekly) still adds up to 150 a week', () => {
    // 150 a month is 34.62 a week from Costs; the box keeps 115.38 of its line.
    expect(week([BOX], [cost({ e: 150 })]).total).toBe(150);
  });

  it('a labour line tagged with a labour category is a wages line whatever its label', () => {
    expect(week([{ label: 'Site pay', amount: 150, day: 5, subCategoryId: LABOUR[1] }], [cost()]).total).toBe(150);
  });

  it('"wages" and "Wages " are the wages line', () => {
    for (const label of ['wages', 'Wages ']) expect(week([{ ...BOX, label }], [cost()]).total).toBe(150);
  });

  it('linked records as objects ({id}) and a frequency with a trailing space are read too', () => {
    // (The forecast's own projection does not trim a frequency; Airtable's single select never carries the
    // space, so only the box side is asserted here.)
    expect(week([BOX], [{ id: 'recObj', fields: { [FLD.costName]: 'x', [FLD.costFrequency]: 'weekly ', [FLD.costExpected]: 650, [FLD.costSubCategory]: [{ id: LABOUR[0] }] } }]).split.covered).toBe(150);
  });
});

describe('controls: what changes nothing', () => {
  it('a box line with no wages meaning counts in full beside the Costs wage', () => {
    expect(week([BOX, { label: 'Cleaner', amount: 40, day: 2 }], [cost()]).total).toBe(190);
  });

  it('a weekly cost that is NOT labour leaves the box counted', () => {
    const r = week([BOX], [cost({ s: ['recSomethingElse'], name: 'Skip hire (test)' })]);
    expect(r.total).toBe(300);
    expect(r.split.covered).toBe(0);
    expect(r.warnings).toEqual([]);                   // its name does not look like wages, so no warning either
  });

  it('a MONTHLY labour cost does not come off the weekly box', () => {
    const r = week([BOX], [cost({ f: 'Monthly' })]);
    expect(r.split.covered).toBe(0);
    expect(r.split.counted).toEqual([BOX]);
  });

  it('a weekly labour cost at £0 covers nothing', () => {
    expect(week([BOX], [cost({ e: 0 })]).split.covered).toBe(0);
  });

  it('no labour ids: nothing is covered', () => {
    const rows = s.waCostRows([cost()]);
    expect(s.waApplyWagesInCosts([BOX], K.labourInCosts({ costs: rows, labourIds: [] }), []).covered).toBe(0);
  });
});

describe('loud when it looks like the same money but does not match the rule', () => {
  it('a weekly cost named like wages but with no labour category: warned, both counted', () => {
    for (const name of ['Weekly wage (test)', 'Site retainer (test)', 'Staff salary (test)', 'Weekly pay (test)']) {
      const r = week([BOX], [cost({ name, s: ['recSomethingElse'] })]);
      expect(r.total).toBe(300);
      expect(r.warnings).toHaveLength(1);
      expect(r.warnings[0]).toMatch(/may be the same money\. Both are counted/);
      expect(r.warnings[0]).toContain(name);
    }
  });

  it('a monthly labour cost beside a box wages line: warned', () => {
    const r = week([BOX], [cost({ f: 'Monthly', name: 'Monthly labour (test)' })]);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/monthly labour cost "Monthly labour \(test\)"/);
  });

  it('a box line with "wage" in it that is not the wages line, beside a weekly labour cost: warned', () => {
    for (const label of ['Wage', 'Staff wages']) {
      const r = week([{ ...BOX, label }], [cost()]);
      expect(r.total).toBe(300);
      expect(r.warnings[0]).toContain(`"${label}"`);
    }
  });

  it('control: covered lines and a box with no wages lines raise no warning', () => {
    expect(week([BOX], [cost()]).warnings).toEqual([]);
    expect(week([{ label: 'Cleaner', amount: 40, day: 2 }], [cost({ s: ['recX'], name: 'Weekly pay (test)' })]).warnings).toEqual([]);
  });

  it('known gap: a box line named after a person is not recognised (no warning, both counted)', () => {
    const r = week([{ label: 'Site lead', amount: 150, day: 5 }], [cost()]);
    expect(r.total).toBe(300);
    expect(r.warnings).toEqual([]);
  });
});
