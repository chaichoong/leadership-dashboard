// Invariant: the AI Brain page names a sensitive pointer by what it is.
//
// 15 Dec 2026. Kevin: "all of the Instinct summaries ... are being picked up as
// sensitive and legal matters ... It says the brain will not act on it or share
// it." The card read "filed and held privately in 2026-12-14.md. The brain will
// not act on it or share it." That file was the brain's own nightly review,
// flagged for one legal line; the bare date read as that day's Instinct
// summary, and "will not act on it" read as "not processed".
//
// So a daily review is named "your brain review for <day> <month>", any other
// note by its own name, and the card says the matter stays private and is never
// shared. It never says the brain will not act on it.

const { test, expect } = require('@playwright/test');

const FEED_TABLE = 'tblZ75JgE1wzDP0ps';

function sensitive(id, docName) {
  return { id, createdTime: new Date().toISOString(),
    fields: { Item: 'Sensitive item (kept private)', Date: '2031-03-14', Kind: 'sensitive',
      Value: 1, DocName: docName, Status: 'open', SortOrder: 1 } };
}

async function openBrain(page, records) {
  await page.addInitScript(() => {
    try { localStorage.setItem('_dlr_pat', 'patFIXTURE.test'); } catch (e) { /* storage blocked */ }
  });
  await page.route('**/api.airtable.com/v0/**', async (route) => {
    const body = route.request().url().includes(FEED_TABLE) ? { records } : { records: [] };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('/ai-brain.html');
  await expect(page.locator('#syncStatus')).not.toHaveText(/Loading|Syncing/);
}

test('BACK-TEST: a daily review pointer reads as the review, not a bare date', async ({ page }) => {
  await openBrain(page, [sensitive('recSens1', '2031-03-14.md')]);
  const card = page.locator('#sensitive .etxt');
  await expect(card).toHaveText('Your brain review for 14 Mar flags a sensitive matter. '
    + 'It stays in your private brain and is never shared.');
  await expect(card).not.toContainText('2031-03-14');
  await expect(card).not.toContainText('will not act');
});

test('a note pointer names the note, without its .md', async ({ page }) => {
  await openBrain(page, [sensitive('recSens2', '42 Example Road.md')]);
  await expect(page.locator('#sensitive .etxt')).toHaveText('Your note “42 Example Road” flags a sensitive matter. '
    + 'It stays in your private brain and is never shared.');
});

test('an impossible date is shown as a note name, never "undefined"', async ({ page }) => {
  await openBrain(page, [sensitive('recSens5', '2031-13-01.md'), sensitive('recSens6', '2031-12-00.md'),
    sensitive('recSens7', '2031-02-31.md')]);
  const cards = page.locator('#sensitive .etxt');
  await expect(cards.nth(0)).toHaveText(/^Your note “2031-13-01” flags/);
  await expect(cards.nth(1)).toHaveText(/^Your note “2031-12-00” flags/);
  await expect(cards.nth(2)).toHaveText(/^Your note “2031-02-31” flags/);
  await expect(page.locator('#sensitive')).not.toContainText('undefined');
});

test('a note name is escaped, never run as HTML', async ({ page }) => {
  await openBrain(page, [sensitive('recSens3', '<img src=x onerror=window.__pwned=1>.md')]);
  await expect(page.locator('#sensitive .etxt')).toContainText('<img src=x');
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
});

test('CONTROL: a resolved pointer shows no card', async ({ page }) => {
  const r = sensitive('recSens4', '2031-03-14.md');
  r.fields.Status = 'resolved';
  await openBrain(page, [r]);
  await expect(page.locator('#sensitive .esc')).toHaveCount(0);
});
