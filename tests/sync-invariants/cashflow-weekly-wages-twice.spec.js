// Cash flow and dashboard: one weekly wage, counted once (finding 20261201-agent-dispatch-1517).
//
// The "Weekly costs" box is saved in the browser and starts at Wages £150 every Friday, and the
// wages budget (£650 a month) sits inside the variable budget. When the same wage is a Weekly row in
// Costs (Expected Cost £650 = £150 a week, linked to Opex Labour, tagged to the property business),
// the page took it from the Costs row AND from the box or the budget. Three runs of the real page:
//   A. wages in the box and budget only    B. in Costs only    C. in both
// and every figure the fix touches is read off the rendered page:
//   - forecast Out total and the held-back budget: equal in A, B and C
//   - Costs only and both: equal on every figure
//   - the smoothed figures (Total Out high, the worst-case and what-if lines) put the budget's £650
//     evenly over the window, while Costs puts £150 on each Friday. So B differs from A by exactly that
//     timing gap, Fridays x 150 - 650 x days / 31, and never by another whole wage (the double count).
//   - the income-floor card: the gap between the cushion and the floor it needs is the same in A, B, C.
// Airtable is mocked (helpers.js), so this runs with no PAT.

const { test, expect } = require('@playwright/test');
const { FIELDS, makeFixtures, loadDashboardWithFixtures } = require('./helpers');

const COST_SUBCAT = 'fldRO90pSCj6ahVMC';     // js/config.js F.costSubCategory
const COST_DUE_NEXT = 'fldQZBF4JzBsmWU87';   // js/config.js F.costDueDateNext
const COST_BUSINESS = 'fldrPjvdFPCKWqeyd';   // js/config.js F.costBusiness
const OPEX_LABOUR = 'rec7EdEwWXk2cQ0PG';     // js/config.js REC.subOpexLabour
const PROPERTY_BIZ = 'recoGcXRXCniyJsTz';    // js/config.js RE_Q4.businessId

function nextFridayISO() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  while (d.getDay() !== 5) d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function weeklyWageCost(extra = {}) {
  return {
    id: 'recWeeklyWageTest',
    fields: {
      [FIELDS.costName]: 'Weekly wage (test)',
      [FIELDS.costExpected]: 650,
      [FIELDS.costFrequency]: 'Weekly',
      [FIELDS.costPayStatus]: 'In Payment',
      [FIELDS.costDueDay]: 1,
      [COST_SUBCAT]: [OPEX_LABOUR],
      [COST_DUE_NEXT]: nextFridayISO(),
      [COST_BUSINESS]: [PROPERTY_BIZ],
      ...extra,
    },
  };
}

// Maintenance 1,700 + utilities 200 + compliance 250 + non-payment allowance 750 (js/config.js). Compliance
// dropped from 1,000 to 250 on 1 Jan 2027, Kevin's dated budget of 2 Oct 2026.
const HELD_BACK = 2900;
const BOX_WAGES = { label: 'Wages', amount: 150, day: 5 };
const NO_WAGES = { label: 'Spare', amount: 0, day: 1 };
const fixturesWith = (costs) => ({ costs: [...makeFixtures().costs, ...costs] });

async function render(browser, box, costs) {
  const page = await browser.newPage();
  await page.addInitScript((c) => {
    if (window !== window.top) return;
    localStorage.setItem('_wa_settings', JSON.stringify({ weeklyCostsRuling20261007: true, commitments: c }));
  }, box);
  await loadDashboardWithFixtures(page, fixturesWith(costs));
  await page.waitForFunction(() => document.querySelectorAll('#cashflowBody tr.cashflow-row').length > 0, null, { timeout: 20000 });
  // The test Chart is a no-op (helpers.js), so record the config the forecast hands it and redraw once.
  await page.evaluate(() => {
    window.__cfChart = null;
    window.Chart = class { constructor(_ctx, cfg) { window.__cfChart = cfg; } destroy() {} update() {} resize() {} };
    waRecalc();
  });
  const r = await page.evaluate(() => {
    const num = (t) => Number(String(t || '').replace(/[^0-9.\-]/g, '')) || 0;
    let out = 0;
    document.querySelectorAll('#cashflowBody tr.cashflow-row').forEach((tr) => { out += Math.abs(num(tr.children[3]?.textContent)); });
    const card = (label, host) => [...document.querySelectorAll(`${host} .kpi-card`)].find((c) => (c.querySelector('.kpi-card-label')?.textContent || '').includes(label));
    const range = (card('Total Out (Range)', '#cashflowKPIs')?.querySelector('.kpi-card-value')?.textContent || '').split('–');
    const sets = (window.__cfChart && window.__cfChart.data && window.__cfChart.data.datasets) || [];
    const last = (re) => { const d = sets.find((s) => re.test(s.label || '')); return d ? d.data[d.data.length - 1] : null; };
    const floorCard = card('income floor (plan)', '#operationalCards');
    const [low, need] = (floorCard?.querySelector('.kpi-card-value')?.textContent || '').split('/').map(num);
    const rows = window._waRows || [];
    return {
      out: Math.round(out * 100) / 100,
      outHigh: num(range[1]),
      heldBack: num((document.getElementById('waHeldBackNote')?.textContent || '').match(/Holds back (£[0-9,.]+)/)?.[1]),
      worst: last(/worst/i),
      whatIf: last(/what-?if/i),
      floorGap: need - low,
      days: rows.length,
      fridays: rows.filter((x) => x.date.getDay() === 5).length,
      covered: [...document.querySelectorAll('#cfWaControls .wa-wages-covered')].map((e) => e.textContent.trim()),
      warnings: [...document.querySelectorAll('#cfWaControls .wa-wages-warning')].map((e) => e.textContent.trim()),
    };
  });
  await page.close();
  return r;
}

test.describe('Cash flow and dashboard: a weekly wage in Costs and in the box or budget is counted once', () => {
  test('box/budget only, Costs only and both: every figure the fix touches', async ({ browser }) => {
    const A = await render(browser, [BOX_WAGES], []);
    const B = await render(browser, [NO_WAGES], [weeklyWageCost()]);
    const C = await render(browser, [BOX_WAGES], [weeklyWageCost()]);

    expect(A.fridays).toBeGreaterThan(0);
    expect(A.out).toBe(A.fridays * 150);                   // the box's Fridays
    expect(B.out).toBe(A.out);
    expect(C.out).toBe(A.out);
    expect(A.heldBack).toBe(HELD_BACK);
    expect(B.heldBack).toBe(HELD_BACK);
    expect(C.heldBack).toBe(HELD_BACK);

    // Costs only and both are the same page on every figure.
    for (const k of ['out', 'outHigh', 'heldBack', 'worst', 'whatIf', 'floorGap']) expect(C[k], k).toBe(B[k]);

    // The smoothed figures: B differs from A only by the timing gap, never by another wage.
    const gap = A.fridays * 150 - 650 * A.days / 31;
    expect(Math.abs((B.outHigh - A.outHigh) - gap)).toBeLessThan(1.01);     // the card shows whole pounds
    expect(A.worst).not.toBeNull();
    expect(Math.abs((A.worst - B.worst) - gap)).toBeLessThan(0.01);
    expect(A.whatIf).not.toBeNull();
    expect(Math.abs((A.whatIf - B.whatIf) - gap)).toBeLessThan(0.01);

    // The income-floor card: the cushion drops by the wage and the floor it needs drops by the same.
    expect(A.floorGap).toBeGreaterThan(0);                  // control: the card was read at all
    expect(B.floorGap).toBe(A.floorGap);

    // The note under the box says the numbers in the "both" case only.
    expect(A.covered).toEqual([]);
    expect(B.covered).toEqual([]);
    expect(C.covered).toHaveLength(1);
    expect(C.covered[0]).toContain('Wages: box £150.00, Costs pays £150.00 a week (Weekly wage (test)), £0.00 still counted.');
    expect([...A.warnings, ...B.warnings, ...C.warnings]).toEqual([]);
  });

  test('box 300 with a Costs wage of 150: 150 still counted, and the note says so', async ({ browser }) => {
    const R = await render(browser, [{ label: 'Wages', amount: 300, day: 5 }], [weeklyWageCost()]);
    expect(R.out).toBe(R.fridays * 300);
    expect(R.covered[0]).toContain('box £300.00, Costs pays £150.00 a week (Weekly wage (test)), £150.00 still counted.');
  });

  test('controls: a non-labour weekly cost and a monthly labour cost take nothing off the box', async ({ browser }) => {
    const nonLabour = await render(browser, [BOX_WAGES], [weeklyWageCost({ [COST_SUBCAT]: ['recSomethingElse'], [FIELDS.costName]: 'Skip hire (test)' })]);
    expect(nonLabour.out).toBe(nonLabour.fridays * 300);
    expect(nonLabour.covered).toEqual([]);
    expect(nonLabour.heldBack).toBe(HELD_BACK);
    const monthly = await render(browser, [BOX_WAGES], [weeklyWageCost({ [FIELDS.costFrequency]: 'Monthly', [FIELDS.costName]: 'Monthly labour (test)' })]);
    expect(monthly.covered).toEqual([]);
    expect(monthly.heldBack).toBe(HELD_BACK);
    expect(monthly.warnings).toHaveLength(1);                 // loud: may be the same money
    expect(monthly.warnings[0]).toContain('Monthly labour (test)');
  });

  test('a weekly cost named like a wage with no labour category: warned under the box, both counted', async ({ browser }) => {
    const R = await render(browser, [BOX_WAGES], [weeklyWageCost({ [COST_SUBCAT]: ['recSomethingElse'], [FIELDS.costName]: 'Site retainer (test)' })]);
    expect(R.out).toBe(R.fridays * 300);
    expect(R.warnings).toHaveLength(1);
    expect(R.warnings[0]).toMatch(/may be the same money\. Both are counted/);
  });
});
