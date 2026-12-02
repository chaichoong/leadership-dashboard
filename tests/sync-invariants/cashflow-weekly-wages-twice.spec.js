// Cash flow: one weekly wage, counted once (finding 20261201-agent-dispatch-1517).
//
// The "Weekly costs" box is saved in the browser and starts at Wages £150 every Friday.
// When the same wage is recorded as a Weekly row in the Costs table (Expected Cost is the
// monthly equivalent, £650 = £150 a week), the forecast took £150 from the Costs row AND
// £150 from the box every week. These tests read the rendered forecast table:
//   1. box only, Costs row only, and both: the 31-day Out total is the same in all three.
//   2. both: the box line is shown as "Not counted" with the cost that covers it.
//   3. control: a box line with no Costs twin (Cleaner) still counts beside the Costs wage.
// Airtable is mocked (helpers.js), so this runs with no PAT.

const { test, expect } = require('@playwright/test');
const { FIELDS, makeFixtures, loadDashboardWithFixtures } = require('./helpers');

const COST_SUBCAT = 'fldRO90pSCj6ahVMC';     // Costs > Sub Category (linked), js/config.js F.costSubCategory
const COST_DUE_NEXT = 'fldQZBF4JzBsmWU87';   // js/config.js F.costDueDateNext
const OPEX_LABOUR = 'rec7EdEwWXk2cQ0PG';     // js/config.js REC.subOpexLabour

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
      ...extra,
    },
  };
}

async function seedBox(page, commitments) {
  await page.addInitScript((c) => {
    if (window !== window.top) return;
    localStorage.setItem('_wa_settings', JSON.stringify({ weeklyCostsRuling20261007: true, commitments: c }));
  }, commitments);
}

// Sum the Out column of the forecast table (the 4th cell of each day row).
async function totalOut(page) {
  await page.waitForFunction(() => document.querySelectorAll('#cashflowBody tr.cashflow-row').length > 0, null, { timeout: 20000 });
  return page.evaluate(() => {
    let t = 0;
    document.querySelectorAll('#cashflowBody tr.cashflow-row').forEach((tr) => {
      const txt = (tr.children[3]?.textContent || '').replace(/[^0-9.]/g, '');
      if (txt) t += Number(txt);
    });
    return Math.round(t * 100) / 100;
  });
}

async function skippedNotes(page) {
  return page.evaluate(() => [...document.querySelectorAll('#cfWaControls .wa-skipped-line')].map((e) => e.textContent.trim()));
}

const BOX_WAGES = { label: 'Wages', amount: 150, day: 5 };
const fixturesWith = (costs) => ({ costs: [...makeFixtures().costs, ...costs] });

test.describe('Cash flow: a weekly wage in Costs and in the box is counted once', () => {
  test('box only, Costs only and both give the same Out total', async ({ browser }) => {
    const run = async (box, costs) => {
      const page = await browser.newPage();
      await seedBox(page, box);
      await loadDashboardWithFixtures(page, fixturesWith(costs));
      const out = await totalOut(page);
      const notes = await skippedNotes(page);
      await page.close();
      return { out, notes };
    };
    const boxOnly = await run([BOX_WAGES], []);
    const costsOnly = await run([{ label: 'Spare', amount: 0, day: 1 }], [weeklyWageCost()]);
    const both = await run([BOX_WAGES], [weeklyWageCost()]);

    expect(boxOnly.out).toBeGreaterThan(0);
    expect(costsOnly.out).toBe(boxOnly.out);
    expect(both.out).toBe(boxOnly.out);

    expect(boxOnly.notes).toEqual([]);
    expect(costsOnly.notes).toEqual([]);
    expect(both.notes).toHaveLength(1);
    expect(both.notes[0]).toContain('Not counted: Wages');
    expect(both.notes[0]).toContain('Weekly wage (test)');
  });

  test('control: a box line with no Costs twin still counts', async ({ browser }) => {
    const run = async (box) => {
      const page = await browser.newPage();
      await seedBox(page, box);
      await loadDashboardWithFixtures(page, fixturesWith([weeklyWageCost()]));
      const out = await totalOut(page);
      await page.close();
      return out;
    };
    const wagesOnly = await run([BOX_WAGES]);
    const withCleaner = await run([BOX_WAGES, { label: 'Cleaner', amount: 40, day: 5 }]);
    // Fridays in the window carry the Cleaner £40 on top; the wages stay counted once.
    const fridays = await (async () => {
      const page = await browser.newPage();
      await seedBox(page, [BOX_WAGES]);
      await loadDashboardWithFixtures(page, fixturesWith([weeklyWageCost()]));
      await page.waitForFunction(() => document.querySelectorAll('#cashflowBody tr.cashflow-row').length > 0, null, { timeout: 20000 });
      const n = await page.evaluate(() => (window._waRows || []).filter((r) => r.date.getDay() === 5).length);
      await page.close();
      return n;
    })();
    expect(fridays).toBeGreaterThan(0);
    expect(Math.round((withCleaner - wagesOnly) * 100) / 100).toBe(40 * fridays);
  });
});
