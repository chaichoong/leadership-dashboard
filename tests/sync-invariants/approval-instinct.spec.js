// INSTINCT DOES THIS (Kevin, 7 Dec 2026). Instinct is Kevin's WhatsApp assistant. On an ordinary
// approval card one button hands the job to it: the card leaves his queue as a two-day knock-back
// marked WITH INSTINCT, his note as Instinct's instruction. Instinct finds its own list every 30
// minutes, does the job and closes the task. Not closed when the date comes: the card is back in his
// queue, saying so. No button on tier 1 (his private matter stays with him), on a sign-in card or on
// a Your step card. Airtable is mocked; names are invented.
const { test, expect } = require('@playwright/test');
const { TF, AGENT_A, defaultFixtures, mockAgentsPage, loadAgentsPage } = require('./agents-page.helpers');

const APPROVAL_OUTCOME = 'fldrHBSr6qoUfaKuZ';
const APPROVED_AT = 'fldr4Mvf2RzKvhZhi';
const STATUS = 'fldx4qCw17UfrKpaN';
// The regex in the formula Instinct runs to find its list (its standing message and the brain note
// carry the formula word for word): the newest line of Feedback History is the hand-over.
const INSTINCT_LIST_LINE = /Knocked back to [0-9-]+: WITH INSTINCT[^\n]*$/;

// The page counts from the later of the local and UTC dates (apvDatePlus), so this does too.
function isoPlus(days) {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const utc = new Date(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (utc > d) d.setTime(utc.getTime());
  d.setDate(d.getDate() + days);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function card(id, name, output, extra = {}) {
  const now = new Date().toISOString();
  return { id, createdTime: now, fields: Object.assign({
    [TF.name]: name, [TF.status]: 'Approval', [TF.agentOutput]: output, [TF.priority]: 'Normal',
    [TF.sentForApprovalBy]: [AGENT_A], [TF.teamMember]: [AGENT_A], [TF.lmt]: now, [TF.taskType]: 'Admin',
  }, extra) };
}

async function openQueue(page, fixtures) {
  const patches = await mockAgentsPage(page, fixtures);
  const comments = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/comments')) comments.push(JSON.parse(req.postData() || '{}').text || '');
  });
  await loadAgentsPage(page);
  await page.click('#ptab-approvals');
  await expect(page.locator('#view-approvals')).toBeVisible();
  return { patches, comments };
}

test('the button is on an ordinary card, and not on tier 1, a sign-in card or a Your step card', async ({ page }) => {
  const fx = defaultFixtures();
  fx.approvals.push(
    card('recInstSignIn', 'File the confirmation statement for Example Lettings Ltd',
      'Verified from the register.\nSIGN-IN NEEDED: Companies House WebFiling (https://ewf.companieshouse.gov.uk/seclogin?tc=1)'),
    card('recInstStep', 'INSURANCE: Example Lane cover',
      "YOUR STEP: Pay the first month on the insurer's site.\n\n----- The agent's work, as you approved it -----\n\nQuote attached.",
      { [APPROVAL_OUTCOME]: 'Approved as-is' }),
  );
  await openQueue(page, fx);
  await expect(page.locator('[data-apv-card="recApvA2"] [data-apv-instinct]')).toHaveCount(1);
  await expect(page.locator('[data-apv-card="recApvA2"] [data-apv-instinct]')).toBeVisible();
  await expect(page.locator('[data-apv-card="recApvA2"] [data-apv-instinct]')).toHaveText('Instinct does this');
  await expect(page.locator('[data-apv-card="recApvA1"]')).toHaveCount(1);
  await expect(page.locator('[data-apv-card="recApvA1"] [data-apv-instinct]')).toHaveCount(0);   // tier 1
  await expect(page.locator('[data-apv-card="recInstSignIn"]')).toHaveCount(1);
  await expect(page.locator('[data-apv-card="recInstSignIn"] [data-apv-instinct]')).toHaveCount(0);
  await expect(page.locator('[data-apv-card="recInstStep"] [data-apv-step-done]')).toHaveCount(1);
  await expect(page.locator('[data-apv-card="recInstStep"] [data-apv-instinct]')).toHaveCount(0);
});

test('one click hands it to Instinct: a two-day knock-back marked WITH INSTINCT, his note its instruction, nothing decided', async ({ page }) => {
  const fx = defaultFixtures();
  fx.approvals.find((a) => a.id === 'recApvA2').fields[TF.feedbackHistory] = '[2026-11-30 09:00] Roy is dealing with the tenant.';
  const { patches, comments } = await openQueue(page, fx);
  const c = page.locator('[data-apv-card="recApvA2"]');
  await c.locator('#apvNote-recApvA2').fill('Book the  earliest\nslot on Thursday.');
  await c.locator('[data-apv-instinct]').click();
  await expect.poll(() => patches.filter((p) => p.id === 'recApvA2').length).toBe(1);
  const patch = patches.find((p) => p.id === 'recApvA2');
  // The knock-back's date and its line, and nothing else: no verdict, no status. A verdict would score
  // the agent for work nobody judged, and an approval would have the agent carry it out as well.
  expect(Object.keys(patch.fields).sort()).toEqual([TF.deferredUntil, TF.feedbackHistory].sort());
  expect(patch.fields[TF.deferredUntil]).toBe(isoPlus(2));
  expect(patch.fields[APPROVAL_OUTCOME]).toBeUndefined();
  expect(patch.fields[APPROVED_AT]).toBeUndefined();
  expect(patch.fields[STATUS]).toBeUndefined();
  const history = String(patch.fields[TF.feedbackHistory]);
  expect(history).toContain('Roy is dealing with the tenant.');   // appended, never overwritten
  expect(history).toMatch(new RegExp(`\\] Knocked back to ${isoPlus(2)}: WITH INSTINCT: Book the earliest slot on Thursday\\.$`));
  expect(history).toMatch(INSTINCT_LIST_LINE);   // so it is on Instinct's list
  // The comment reads as a snooze to the first-time figure (first_time_approval.py), not a verdict.
  await expect.poll(() => comments.length).toBe(1);
  expect(comments[0]).toMatch(/^Knocked back by Kevin until /);
  expect(comments[0]).toContain('WITH INSTINCT');
  // Saved where his eye is, and on the knocked-back list as With Instinct.
  await expect(c.locator('[data-apv-state="saved"]')).toContainText('With Instinct');
  await expect(page.locator('.apv-later summary')).toContainText('1 knocked back');
  await page.locator('.apv-later summary').click();
  await expect(page.locator('.apv-later [data-apv-later-instinct]')).toContainText('With Instinct: Book the earliest slot on Thursday.');
});

test('with an empty note box the hand-over still lands on Instinct\'s list', async ({ page }) => {
  const { patches } = await openQueue(page, defaultFixtures());
  await page.locator('[data-apv-card="recApvB1"] [data-apv-instinct]').click();
  await expect.poll(() => patches.some((p) => p.id === 'recApvB1')).toBe(true);
  const history = String(patches.find((p) => p.id === 'recApvB1').fields[TF.feedbackHistory]);
  expect(history).toMatch(new RegExp(`\\] Knocked back to ${isoPlus(2)}: WITH INSTINCT$`));
  expect(history).toMatch(INSTINCT_LIST_LINE);
});

test('Undo takes the hand-over back: the date is cleared and the card is back', async ({ page }) => {
  const { patches } = await openQueue(page, defaultFixtures());
  const c = page.locator('[data-apv-card="recApvA2"]');
  await c.locator('[data-apv-instinct]').click();
  await expect.poll(() => patches.filter((p) => p.id === 'recApvA2').length).toBe(1);
  await c.locator('[data-apv-undo]').click();
  await expect.poll(() => patches.filter((p) => p.id === 'recApvA2').length).toBe(2);
  const undo = patches.filter((p) => p.id === 'recApvA2')[1];
  expect(Object.keys(undo.fields)).toEqual([TF.deferredUntil]);
  expect(undo.fields[TF.deferredUntil]).toBeNull();
  await expect(page.locator('[data-apv-card="recApvA2"] [data-apv-instinct]')).toBeVisible();
  await expect(page.locator('[data-apv-card="recApvA2"] [data-apv-instinct-back]')).toHaveCount(0);
});

test('a card back from Instinct says so; one brought back early, one decided since and an ordinary knock-back say nothing', async ({ page }) => {
  const fx = defaultFixtures();
  const set = (id, history) => { fx.approvals.find((a) => a.id === id).fields[TF.feedbackHistory] = history; };
  // Its date has come and nothing has been written since: Instinct did not close it.
  set('recApvA2', `[2026-12-01 09:00] Roy is dealing with the tenant.\n\n[2026-12-05 10:00] Knocked back to ${isoPlus(0)}: WITH INSTINCT: book it`);
  // Brought back (or undone) before its date: never Instinct's to finish.
  set('recApvB1', `[2026-12-05 10:00] Knocked back to ${isoPlus(2)}: WITH INSTINCT`);
  fx.approvals.push(
    // Handed over, then decided: a later line, so the hand-over is history.
    card('recInstDecided', 'Order the smoke alarm for Example Road', 'Draft: order one alarm.', {
      [TF.feedbackHistory]: `[2026-12-01 10:00] Knocked back to 2026-12-03: WITH INSTINCT\n\n[2026-12-04 09:00] Changes requested: use the other supplier.`,
    }),
    // An ordinary knock-back that came back: not Instinct's.
    card('recInstPlain', 'Chase the example council', 'Draft: chase.', {
      [TF.feedbackHistory]: `[2026-12-01 10:00] Knocked back to ${isoPlus(0)}: waiting on the council`,
    }),
  );
  await openQueue(page, fx);
  const back = page.locator('[data-apv-card="recApvA2"] [data-apv-instinct-back]');
  await expect(back).toHaveCount(1);
  await expect(back).toContainText('Back from Instinct');
  await expect(back).toContainText('Instinct has not closed it');
  // It sits with the task at the top, above the agent's work.
  const above = await page.locator('[data-apv-card="recApvA2"]').evaluate((c) =>
    c.querySelector('[data-apv-instinct-back]').getBoundingClientRect().bottom <= c.querySelector('[data-apv-work]').getBoundingClientRect().top);
  expect(above).toBe(true);
  for (const id of ['recApvB1', 'recInstDecided', 'recInstPlain']) {
    await expect(page.locator(`[data-apv-card="${id}"]`)).toHaveCount(1);
    await expect(page.locator(`[data-apv-card="${id}"] [data-apv-instinct-back]`)).toHaveCount(0);
  }
});

test('the knocked-back list names a hand-over "With Instinct", and an ordinary one by what he waits on', async ({ page }) => {
  const fx = defaultFixtures();
  const now = new Date().toISOString();
  fx.deferred = [
    { id: 'recInstDef', createdTime: now, fields: {
      [TF.name]: 'Renew the example parking permit', [TF.status]: 'Approval', [TF.agentOutput]: 'Draft: renew online.',
      [TF.sentForApprovalBy]: [AGENT_A], [TF.teamMember]: [AGENT_A], [TF.deferredUntil]: isoPlus(2), [TF.lmt]: now,
      [TF.feedbackHistory]: `[2026-12-07 10:00] Knocked back to ${isoPlus(2)}: WITH INSTINCT`,
    } },
    { id: 'recPlainDef', createdTime: now, fields: {
      [TF.name]: 'File the example statement', [TF.status]: 'Approval', [TF.agentOutput]: 'Draft: file it.',
      [TF.sentForApprovalBy]: [AGENT_A], [TF.teamMember]: [AGENT_A], [TF.deferredUntil]: isoPlus(5), [TF.lmt]: now,
      [TF.feedbackHistory]: `[2026-12-07 10:00] Knocked back to ${isoPlus(5)}: waiting on the code`,
    } },
  ];
  await openQueue(page, fx);
  await page.locator('.apv-later summary').click();
  const rows = page.locator('.apv-later-row');
  await expect(rows.filter({ hasText: 'parking permit' }).locator('[data-apv-later-instinct]')).toHaveText('With Instinct');
  await expect(rows.filter({ hasText: 'parking permit' })).not.toContainText('Waiting on');
  await expect(rows.filter({ hasText: 'example statement' })).toContainText('Waiting on: waiting on the code');
  await expect(rows.filter({ hasText: 'example statement' }).locator('[data-apv-later-instinct]')).toHaveCount(0);
});
