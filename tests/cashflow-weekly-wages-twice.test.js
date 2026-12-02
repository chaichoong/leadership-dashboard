import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import vm from 'vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(ROOT, p), 'utf8');

// ── Cash flow: a weekly wage counted twice (finding 20261201-agent-dispatch-1517) ──
//
// The forecast's "Weekly costs" box lives in the browser and starts at Wages £150 every
// Friday. Once the same wage is recorded as a Weekly row in the Costs table, the forecast
// took £150 out from the Costs row AND £150 from the box: £300 a week for one £150 wage.
// The fix: a box wages line is not counted while a live Weekly cost linked to a labour
// sub-category pays the wages. Everything else in the box still counts.
//
// Loaded against the REAL js/cashflow.js in a vm, as tests/costs-variance.test.js does.

const LABOUR = ['recLabourOpexTest', 'recLabourCogsTest'];
const FLD = { costName: 'fldName', costFrequency: 'fldFreq', costExpected: 'fldExp', costSubCategory: 'fldSub' };

function loadCashflow() {
  const sandbox = {
    window: {}, document: { getElementById: () => null, querySelectorAll: () => [] },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    console, Math, Date, Number, String, Object, Array, Set, JSON, isNaN, isFinite, parseFloat, parseInt,
    WAGES_TARGET_GBP: 650, F: FLD, getField: (r, f) => r?.fields?.[f],
  };
  vm.createContext(sandbox);
  vm.runInContext(read('js/cashflow.js'), sandbox);
  vm.runInContext(`Object.assign(globalThis, {
    waSplitCommitments, waCostDescriptors, costPerOccurrence, waDefaultCommitments,
  })`, sandbox);
  return sandbox;
}

const s = loadCashflow();

// A Costs record as Airtable returns it. Expected Cost is the MONTHLY equivalent
// (£650 a month = £150 a week), the convention every cost in the table follows.
const costRec = (id, over = {}) => ({
  id,
  fields: {
    [FLD.costName]: 'Weekly wage (test)',
    [FLD.costFrequency]: 'Weekly',
    [FLD.costExpected]: 650,
    [FLD.costSubCategory]: [LABOUR[0]],
    ...over,
  },
});
const BOX_WAGES = { label: 'Wages', amount: 150, day: 5 };

// What one week takes out: each weekly cost once (its real per-occurrence charge, from the
// forecast's own costPerOccurrence), plus every box line the forecast counts.
function weekOut(box, costRecords) {
  const descs = s.waCostDescriptors(costRecords);
  const fromCosts = descs
    .filter((c) => c.frequency.toLowerCase() === 'weekly')
    .reduce((t, c) => t + s.costPerOccurrence(c.expectedMonthly, 'Weekly'), 0);
  const { counted } = s.waSplitCommitments(box, descs, LABOUR);
  return Math.round((fromCosts + counted.reduce((t, c) => t + (c.amount || 0), 0)) * 100) / 100;
}

describe('cash flow: one £150 weekly wage is counted once', () => {
  it('box line only: £150', () => {
    expect(weekOut([BOX_WAGES], [])).toBe(150);
  });

  it('Costs row only (box cleared to an unrelated zero line): £150', () => {
    expect(weekOut([{ label: 'Spare', amount: 0, day: 1 }], [costRec('recW1')])).toBe(150);
  });

  it('both: £150, not £300, and the skipped line is reported with the cost that covers it', () => {
    expect(weekOut([BOX_WAGES], [costRec('recW1')])).toBe(150);
    const split = s.waSplitCommitments([BOX_WAGES], s.waCostDescriptors([costRec('recW1')]), LABOUR);
    expect(split.skipped).toHaveLength(1);
    expect(split.skipped[0].line.label).toBe('Wages');
    expect(split.skipped[0].coveredBy.id).toBe('recW1');
    expect(split.wagesInCosts).toBe(true);
  });

  it('the default box (nothing saved) is the line that gets skipped', () => {
    expect(JSON.parse(JSON.stringify(s.waDefaultCommitments()))).toEqual([BOX_WAGES]);
    expect(weekOut(s.waDefaultCommitments(), [costRec('recW1')])).toBe(150);
  });

  it('a box line tagged with a labour sub-category is a wages line whatever its label', () => {
    const tagged = { label: 'Site pay', amount: 150, day: 5, subCategoryId: LABOUR[1] };
    expect(weekOut([tagged], [costRec('recW1')])).toBe(150);
  });

  it('linked records as objects ({id}) are read too', () => {
    expect(weekOut([BOX_WAGES], [costRec('recW1', { [FLD.costSubCategory]: [{ id: LABOUR[0] }] })])).toBe(150);
  });
});

describe('controls: what must NOT be skipped', () => {
  it('a box line with no Costs twin still counts (Cleaner £40 beside the Costs wage)', () => {
    expect(weekOut([BOX_WAGES, { label: 'Cleaner', amount: 40, day: 2 }], [costRec('recW1')])).toBe(190);
  });

  it('a weekly cost that is NOT labour leaves the box wages counted', () => {
    const notLabour = costRec('recW2', { [FLD.costSubCategory]: ['recSomethingElse'], [FLD.costName]: 'Weekly skip hire (test)' });
    expect(weekOut([BOX_WAGES], [notLabour])).toBe(300);
    expect(s.waSplitCommitments([BOX_WAGES], s.waCostDescriptors([notLabour]), LABOUR).skipped).toHaveLength(0);
  });

  it('a MONTHLY labour cost does not stand in for the weekly box wages', () => {
    const monthly = costRec('recM1', { [FLD.costFrequency]: 'Monthly' });
    const split = s.waSplitCommitments([BOX_WAGES], s.waCostDescriptors([monthly]), LABOUR);
    expect(split.counted).toHaveLength(1);
    expect(split.wagesInCosts).toBe(false);
  });

  it('a weekly labour cost at £0 does not skip anything', () => {
    const zero = costRec('recZ1', { [FLD.costExpected]: 0 });
    expect(s.waSplitCommitments([BOX_WAGES], s.waCostDescriptors([zero]), LABOUR).counted).toHaveLength(1);
  });

  it('a label that only contains "wages" (not exactly) is not treated as the wages line', () => {
    const other = { label: 'Wages advance repay', amount: 25, day: 3 };
    expect(s.waSplitCommitments([other], s.waCostDescriptors([costRec('recW1')]), LABOUR).counted).toHaveLength(1);
  });

  it('no labour ids configured: nothing is skipped', () => {
    expect(s.waSplitCommitments([BOX_WAGES], s.waCostDescriptors([costRec('recW1')]), []).counted).toHaveLength(1);
  });
});
