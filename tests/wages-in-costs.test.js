// WAGES THAT ARE NOW A COST ARE NEVER COUNTED TWICE (2 Dec 2026, finding 20261201-agent-dispatch-1517)
//
// The wages budget (WAGES_TARGET_GBP, £650 a month, inside RE_VARIABLE_BUDGET_GBP) stands in for wages
// that are not a row in Costs. Once the weekly wage is a Costs row, every figure that adds the budget on
// top of the costs counted it twice: the property cushion's income line and the income-floor card
// (js/re-kpis.js planCushion, js/dashboard.js), the Money tab's wages float (js/money.js) and its Slack
// port (scripts/slack-automation/money-daily-worker.js). One rule, ReKpis.labourInCosts +
// wagesBudgetLeft, takes the wages already in Costs off the budget, capped at the target, never below 0.
//
// Each figure is checked three ways: wages in the budget only (no Costs row), in Costs only, and both.
// Every id, name and amount is invented.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import vm from 'vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(ROOT, p), 'utf8');
const K = (() => { const sb = { window: {} }; vm.createContext(sb); vm.runInContext(read('js/re-kpis.js'), sb); return sb.window.ReKpis; })();

const RE = 'recBizPropertyTest';
const OTHER = 'recBizOtherTest';
const LAB = ['rec7EdEwWXk2cQ0PG', 'rec8ArDC6YbfOJydg'];   // REC.subOpexLabour, REC.subCOGSLabour (js/config.js)
const WAGES = 650;
const BUDGET = 4300;                                     // a variable budget holding the 650 of wages
const wageRow = (o = {}) => ({ id: 'recWage', name: 'Weekly wage (test)', expected: 650, active: true, frequency: 'Weekly',
  subCategoryIds: [LAB[0]], businessIds: [RE], ...o });
const rent = [{ rent: 9000, payStatus: 'In Payment', tenantActive: true }];
const fixed = [{ id: 'recIns', name: 'Insurance (test)', expected: 1000, active: true, frequency: 'Monthly', subCategoryIds: ['recOther'], businessIds: [RE] }];

describe('ReKpis.labourInCosts / wagesBudgetLeft / variableBudgetLeft', () => {
  it('counts active, above-zero, sub-monthly, labour-tagged costs, by record id', () => {
    const r = K.labourInCosts({ costs: [wageRow(), wageRow({ id: 'b', frequency: 'Fortnightly', expected: 100 })], labourIds: LAB });
    expect(r.monthly).toBe(750);
    expect(r.perWeek).toBe(173.08);
    expect(r.costs.map((c) => c.id)).toEqual(['recWage', 'b']);
  });

  it('controls: inactive, £0, Monthly, Quarterly, not labour, or another business are left out', () => {
    const costs = [wageRow({ active: false }), wageRow({ expected: 0 }), wageRow({ frequency: 'Monthly' }),
      wageRow({ frequency: 'Quarterly' }), wageRow({ subCategoryIds: ['recOther'] }), wageRow({ businessIds: [OTHER] })];
    expect(K.labourInCosts({ costs, labourIds: LAB, businessId: RE }).monthly).toBe(0);
    expect(K.labourInCosts({ costs: [wageRow()], labourIds: [] }).monthly).toBe(0);
  });

  it('the budget left is capped at the target and never below 0', () => {
    expect(K.wagesBudgetLeft(WAGES, 0)).toBe(650);
    expect(K.wagesBudgetLeft(WAGES, 200)).toBe(450);
    expect(K.wagesBudgetLeft(WAGES, 650)).toBe(0);
    expect(K.wagesBudgetLeft(WAGES, 2000)).toBe(0);
    expect(K.variableBudgetLeft(BUDGET, WAGES, 2000)).toBe(3650);     // only the wages part comes off
    expect(K.variableBudgetLeft(BUDGET, WAGES, 0)).toBe(4300);
  });
});

describe('the property cushion (plan): income is the same whether wages are budget, cost, or both', () => {
  const plan = (costs) => K.planCushion({ tenancies: rent, costs, businessId: RE, budget: BUDGET, labourIds: LAB, wagesTarget: WAGES });
  it('budget only, Costs only (property-tagged), both: income 3,700 each', () => {
    const budgetOnly = plan(fixed);
    const costsOnly = plan([...fixed, wageRow()]);
    expect(budgetOnly.income).toBe(3700);
    expect(costsOnly.income).toBe(3700);
    expect(costsOnly.budget).toBe(3650);
    expect(costsOnly.budgetSet).toBe(4300);
    // "both" is the same rows: the budget always exists, so Costs only and both are one case for the cushion
    expect(plan([...fixed, wageRow()]).income).toBe(budgetOnly.income);
  });

  it('a wage row tagged to ANOTHER business is not a property cost, so the budget keeps its wages', () => {
    const r = plan([...fixed, wageRow({ businessIds: [OTHER] })]);
    expect(r.propertyCosts).toBe(1000);
    expect(r.budget).toBe(4300);
    expect(r.income).toBe(3700);
  });

  it('controls: a non-labour weekly cost and a monthly labour cost change the budget by nothing', () => {
    expect(plan([...fixed, wageRow({ subCategoryIds: ['recOther'] })]).budget).toBe(4300);
    expect(plan([...fixed, wageRow({ frequency: 'Monthly' })]).budget).toBe(4300);
  });

  it('a caller that passes no labour ids gets the old result (Q4 compute code stored in Airtable)', () => {
    const r = K.planCushion({ tenancies: rent, costs: [...fixed, wageRow()], businessId: RE, budget: BUDGET });
    expect(r.budget).toBe(4300);
  });
});

// ── js/money.js: the wages float stays whole; the wage in Costs leaves the costs base ──
function moneyJs(costs, rent = 9000) {
  const F = { accGBP: 'a', tenPayStatus: 'p', tenRent: 'r', costExpected: 'e', costFrequency: 'f', costSubCategory: 's', costName: 'n' };
  const sb = {
    window: {}, document: { getElementById: () => null }, console, Math, Number, String, Array, Object, JSON, Set,
    F, REC: { santander: 'recSan', tntZempler: 'recZem', subOpexLabour: LAB[0], subCOGSLabour: LAB[1] },
    WAGES_TARGET_GBP: WAGES, getField: (r, f) => r?.fields?.[f], getPaymentStatusName: (v) => String(v || ''),
    isTenantStatusActive: () => true, isCostActive: (r) => r.fields.active !== false,
    allAccounts: [{ id: 'recSan', fields: { a: 20000 } }], allTenancies: [{ id: 't', fields: { p: 'In Payment', r: rent } }],
    allTransactions: [], allCosts: costs,
  };
  vm.createContext(sb);
  sb.ReKpis = K;
  vm.runInContext(read('js/money.js'), sb);
  return vm.runInContext('computeSafeToAct()', sb);
}
const mc = (o = {}) => ({ id: o.id || 'recWage', fields: { n: 'Weekly wage (test)', e: 650, f: 'Weekly', s: [LAB[0]], ...o } });
const mIns = { id: 'recIns', fields: { n: 'Insurance (test)', e: 1000, f: 'Monthly', s: ['recOther'] } };
// "rent covers costs": rent 9000 against 1000 (or 1650) of costs. "rent falls short": rent 500.
const RENTS = [['rent covers costs', 9000], ['rent falls short', 500]];

describe('the Money tab: the wage counts once, and the float keeps its full target', () => {
  for (const [label, rent] of RENTS) {
    it(`${label}: Safe to act is identical with the wage in the float only and with the wage row also in Costs`, () => {
      const floatOnly = moneyJs([mIns], rent);
      const both = moneyJs([mIns, mc()], rent);
      expect(floatOnly.wagesFloat).toBe(650);
      expect(both.wagesFloat).toBe(650);
      expect(both.monthlyCosts - floatOnly.monthlyCosts).toBe(650);   // the row is really there
      expect(both.costsBase).toBe(floatOnly.costsBase);
      expect(both.wagesOutOfCosts).toBe(650);
      expect(both.lagCushion).toBe(floatOnly.lagCushion);
      expect(both.uncoveredCosts).toBe(floatOnly.uncoveredCosts);
      expect(both.safeToActToday).toBe(floatOnly.safeToActToday);
    });
  }

  it('rent falls short: the uncovered figure is real (not a zero that hides the rule)', () => {
    expect(moneyJs([mIns], 500).uncoveredCosts).toBeGreaterThan(0);
  });

  it('labour above the target: only the target leaves the base, the rest stays a cost', () => {
    const big = moneyJs([mIns, mc({ e: 1000 })], 500);
    expect(big.wagesFloat).toBe(650);
    expect(big.wagesOutOfCosts).toBe(650);
    expect(big.costsBase).toBe(1000 + 350);
  });

  it('controls: a non-labour weekly cost and a monthly labour cost stay in the base in full', () => {
    for (const row of [mc({ s: ['recOther'] }), mc({ f: 'Monthly' })]) {
      const r = moneyJs([mIns, row], 500);
      expect(r.wagesFloat).toBe(650);
      expect(r.wagesOutOfCosts).toBe(0);
      expect(r.costsBase).toBe(1650);
    }
  });
});

// ── the Slack Worker's port ──
const WORKER = read('scripts/slack-automation/money-daily-worker.js');
function pick(name) {
  const m = WORKER.match(new RegExp(`\\n(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`))
    || WORKER.match(new RegExp(`\\nconst ${name} = \\{[\\s\\S]*?\\n\\};`))
    || WORKER.match(new RegExp(`\\nconst ${name} = [^\\n]*;`));
  if (!m) throw new Error(`${name} not found in money-daily-worker.js`);
  return m[0];
}
const NAMES = ['WAGES_TARGET_GBP', 'F', 'REC', 'getField', 'getNumVal', 'getPaymentStatusName', 'isTenancyEnded',
  'isTenantStatusActive', 'isCostActive', 'analysePaymentLag', 'LABOUR_SUB_MONTHLY', 'wagesInCostsMonthly', 'wagesFloatLeft', 'computeSafeToAct'];
// eslint-disable-next-line no-new-func
const W = new Function(`${NAMES.map(pick).join('\n')}\nreturn { ${NAMES.join(', ')} };`)();

function workerRun(costs, rent = 9000) {
  const f = W.F;
  return W.computeSafeToAct({
    accounts: [{ id: W.REC.santander, fields: { [f.accGBP]: 20000 } }, { id: W.REC.tntZempler, fields: { [f.accGBP]: 0 } }],
    tenancies: [{ id: 't', fields: { [f.tenPayStatus]: 'In Payment', [f.tenRent]: rent, [f.tenStatus]: 'Active' } }],
    costs, transactions: [],
  });
}
const wc = (o = {}) => ({ id: o.id || 'recWage', fields: { [W.F.costExpected]: 650, [W.F.costPayStatus]: 'In Payment',
  [W.F.costFrequency]: 'Weekly', [W.F.costSubCategory]: [LAB[0]], ...o } });
const wIns = () => ({ id: 'recIns', fields: { [W.F.costExpected]: 1000, [W.F.costPayStatus]: 'In Payment', [W.F.costFrequency]: 'Monthly' } });

describe('the Slack 09:00 brief (Worker port) holds the same rule', () => {
  it('the port reads the same labour ids as js/config.js', () => {
    const cfg = read('js/config.js');
    expect(cfg).toContain(`subOpexLabour:'${W.REC.subOpexLabour}'`);
    expect(cfg).toContain(`subCOGSLabour:'${W.REC.subCOGSLabour}'`);
  });

  for (const [label, rent] of RENTS) {
    it(`${label}: Safe to act is identical float-only and with the wage row in Costs; float stays 650`, () => {
      const a = workerRun([wIns()], rent);
      const b = workerRun([wIns(), wc()], rent);
      expect(a.wagesFloat).toBe(650);
      expect(b.wagesFloat).toBe(650);
      expect(b.monthlyCosts - a.monthlyCosts).toBe(650);
      expect(b.costsBase).toBe(a.costsBase);
      expect(b.lagCushion).toBe(a.lagCushion);
      expect(b.uncoveredCosts).toBe(a.uncoveredCosts);
      expect(b.safeToActToday).toBe(a.safeToActToday);
    });
  }

  it('the port and js/money.js give the same Safe to act on the same rows', () => {
    for (const [, rent] of RENTS) {
      expect(workerRun([wIns(), wc()], rent).safeToActToday).toBe(moneyJs([mIns, mc()], rent).safeToActToday);
    }
  });

  it('the port agrees with ReKpis on the same rows (drift check)', () => {
    const cases = [
      [wc()], [wc({ [W.F.costFrequency]: 'Fortnightly', [W.F.costExpected]: 300 })], [wc({ [W.F.costFrequency]: 'Monthly' })],
      [wc({ [W.F.costSubCategory]: ['recOther'] })], [wc({ [W.F.costExpected]: 2000 })], [wc({ [W.F.costSubCategory]: [{ id: LAB[1] }] })],
    ];
    for (const rows of cases) {
      const viaK = K.labourInCosts({ labourIds: LAB, costs: rows.map((r) => ({ active: true, expected: r.fields[W.F.costExpected],
        frequency: r.fields[W.F.costFrequency], subCategoryIds: (r.fields[W.F.costSubCategory] || []).map((x) => (x && x.id) || x) })) });
      expect(W.wagesInCostsMonthly(rows)).toBe(viaK.monthly);
      expect(W.wagesFloatLeft(WAGES, W.wagesInCostsMonthly(rows))).toBe(K.wagesBudgetLeft(WAGES, viaK.monthly));
    }
  });

  it('the Worker reads the two fields the rule needs from Costs', () => {
    expect(WORKER).toMatch(/'fields\[\]': \[F\.costExpected, F\.costInactive, F\.costPayStatus, F\.costFrequency, F\.costSubCategory\]/);
  });
});
