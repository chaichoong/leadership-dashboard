// INSTINCT DOES THIS (Kevin, 7 Dec 2026; every card since 8 Dec 2026). Instinct is Kevin's WhatsApp
// assistant. On any approval card one button hands the job to it: the card leaves his queue as a
// two-day knock-back marked WITH INSTINCT, his note as Instinct's instruction, and Instinct Note
// cleared. Instinct finds its own list every 30 minutes and does the job. If it cannot, it writes
// "BLOCKED: <why>" in Instinct Note and moves the date to today, so the card is back at once with its
// reason. Not closed when the date comes: the card is back, saying so. Airtable is mocked; names are
// invented.
const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { TF, AGENT_A, defaultFixtures, mockAgentsPage, loadAgentsPage } = require('./agents-page.helpers');

const APPROVAL_OUTCOME = 'fldrHBSr6qoUfaKuZ';
const APPROVED_AT = 'fldr4Mvf2RzKvhZhi';
const STATUS = 'fldx4qCw17UfrKpaN';
const INSTINCT_NOTE = 'fldgVzejJt2mLrdrh';
const HINT = 'Your note in the box goes to Instinct as its instruction, saved on the task.';
const ANSWER = 'Answer Instinct here, then press Instinct does this.';

// An empty box asks first (14 Dec 2026): the first press writes nothing, the second hands it over.
// A second press inside APV_INSTINCT_DBL_MS (700 ms) is the tail of a double-click, so a real second
// press comes after it, as his does once he has read the line.
const SECOND_PRESS_MS = 800;
async function handOverEmpty(c) {
  await c.locator('[data-apv-instinct]').click();
  await expect(c.locator('[data-apv-instinct-hint][data-apv-instinct-ask]')).toBeVisible();
  await c.page().waitForTimeout(SECOND_PRESS_MS);
  await c.locator('[data-apv-instinct]').click();
}
// The regex in the formula Instinct runs to find its list (its standing message and the brain note
// carry the formula word for word): the newest line of Feedback History is the hand-over. JavaScript's
// $ without the m flag is the end of the text, as RE2's is, so this reads a history as Airtable does.
const INSTINCT_LIST_LINE = /Knocked back to [0-9-]+: WITH INSTINCT(: [^\n]*)?\s*$/;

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

test('the button is on every card: ordinary, tier 1, a sign-in card and a Your step card', async ({ page }) => {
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
  // Tier 1, a sign-in card and a Your step card (Kevin, 8 Dec 2026: "Put it on all cards").
  await expect(page.locator('[data-apv-card="recApvA1"] .apv-tier1')).toHaveCount(1);
  await expect(page.locator('[data-apv-card="recApvA1"] [data-apv-instinct]')).toHaveCount(1);
  await expect(page.locator('[data-apv-card="recInstSignIn"] [data-apv-signin-actions]')).toHaveCount(1);
  await expect(page.locator('[data-apv-card="recInstSignIn"] [data-apv-instinct]')).toHaveCount(1);
  await expect(page.locator('[data-apv-card="recInstStep"] [data-apv-step-done]')).toHaveCount(1);
  await expect(page.locator('[data-apv-card="recInstStep"] [data-apv-instinct]')).toHaveCount(1);
  // A line he can see on a phone, not a tooltip, says the box is Instinct's instruction (14 Dec 2026).
  for (const id of ['recApvA2', 'recApvA1', 'recInstSignIn', 'recInstStep']) {
    const hint = page.locator(`[data-apv-card="${id}"] [data-apv-instinct-hint]`);
    await expect(hint).toBeVisible();
    await expect(hint).toHaveText(HINT);
  }
});

test('a tier 1 card and a Your step card hand over the same way', async ({ page }) => {
  const fx = defaultFixtures();
  fx.approvals.push(card('recInstStep', 'INSURANCE: Example Lane cover',
    "YOUR STEP: Cancel the old cover on the insurer's site.\n\n----- The agent's work, as you approved it -----\n\nQuote attached.",
    { [APPROVAL_OUTCOME]: 'Approved as-is', [INSTINCT_NOTE]: 'BLOCKED: an older hand-over' }));
  const { patches } = await openQueue(page, fx);
  await page.locator('#apvNote-recApvA1').fill('Send the drafted letter.');
  await page.locator('[data-apv-card="recApvA1"] [data-apv-instinct]').click();
  await page.locator('#apvNote-recInstStep').fill('Cancel it, keep the reference.');
  await page.locator('[data-apv-card="recInstStep"] [data-apv-instinct]').click();
  for (const [id, note] of [['recApvA1', 'Send the drafted letter.'], ['recInstStep', 'Cancel it, keep the reference.']]) {
    await expect.poll(() => patches.some((p) => p.id === id)).toBe(true);
    const f = patches.find((p) => p.id === id).fields;
    expect(Object.keys(f).sort()).toEqual([TF.deferredUntil, TF.feedbackHistory, INSTINCT_NOTE].sort());
    expect(f[TF.deferredUntil]).toBe(isoPlus(2));
    expect(f[INSTINCT_NOTE]).toBeNull();
    expect(String(f[TF.feedbackHistory])).toMatch(new RegExp(`\\] Knocked back to ${isoPlus(2)}: WITH INSTINCT: ${note.replace(/\./g, '\\.')}$`));
    expect(String(f[TF.feedbackHistory])).toMatch(INSTINCT_LIST_LINE);
    expect(f[APPROVAL_OUTCOME]).toBeUndefined();
    expect(f[STATUS]).toBeUndefined();
  }
});

test('the line Instinct writes when it does a Your step is the proof box\'s own line', async ({ page }) => {
  // Instinct's standing message tells it to add this line to Approval Feedback, keeping what is there.
  // The sweep (KEVIN_DONE_RE in scripts/agent-dispatch.py) and this page read it the same way.
  await openQueue(page, defaultFixtures());
  const line = 'KEVIN STEP DONE [2026-12-08T10:15:00Z]: Instinct: cancelled online, reference EX-1234.';
  const said = await page.evaluate((l) => apvStepDoneSaid('Approved as-is.\n' + l), line);
  expect(said).toEqual({ cant: false, at: '2026-12-08T10:15:00Z', evidence: 'Instinct: cancelled online, reference EX-1234.' });
  // The sweep's own pattern, read from the dispatcher, so a change to it fails here before Instinct's lines stop counting.
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'agent-dispatch.py'), 'utf8');
  const py = /^KEVIN_DONE_RE = re\.compile\(r"(.+)", re\.M\)$/m.exec(src);
  expect(py).not.toBeNull();
  const m = new RegExp(py[1], 'm').exec('Approved as-is.\n' + line);
  expect(m && [m[1], m[2]]).toEqual(['2026-12-08T10:15:00Z', 'Instinct: cancelled online, reference EX-1234.']);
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
  // Instinct Note is emptied, so what Instinct writes there later is about this hand-over.
  expect(Object.keys(patch.fields).sort()).toEqual([TF.deferredUntil, TF.feedbackHistory, INSTINCT_NOTE].sort());
  expect(patch.fields[INSTINCT_NOTE]).toBeNull();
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
  await expect(c.locator('[data-apv-state="saved"]')).toContainText('With Instinct, with your note: "Book the earliest slot on Thursday."');
  await expect(page.locator('.apv-later summary')).toContainText('1 knocked back');
  await page.locator('.apv-later summary').click();
  await expect(page.locator('.apv-later [data-apv-later-instinct]')).toContainText('With Instinct: Book the earliest slot on Thursday.');
});

test('with an empty note box the first press asks, writes nothing, and the second hands it over', async ({ page }) => {
  const { patches, comments } = await openQueue(page, defaultFixtures());
  const c = page.locator('[data-apv-card="recApvB1"]');
  await c.locator('[data-apv-instinct]').click();
  const hint = c.locator('[data-apv-instinct-hint]');
  await expect(hint).toHaveAttribute('data-apv-instinct-ask', '');
  await expect(hint).toHaveText(/^Type what Instinct should do in the box, then press Instinct does this again\. Or press it again to send the card with no note\.$/);
  const box = c.locator('#apvNote-recApvB1');
  await expect(box).toHaveClass(/apv-note-ask/);
  await expect(box).toHaveAttribute('placeholder', 'What should Instinct do?');
  await expect(box).toBeFocused();
  await page.waitForTimeout(SECOND_PRESS_MS);
  expect(patches.filter((p) => p.id === 'recApvB1')).toHaveLength(0);   // nothing written
  expect(comments).toHaveLength(0);
  await c.locator('[data-apv-instinct]').click();
  await expect.poll(() => patches.some((p) => p.id === 'recApvB1')).toBe(true);
  await expect(c.locator('[data-apv-state="saved"]')).toContainText('With Instinct, with no note.');
  const history = String(patches.find((p) => p.id === 'recApvB1').fields[TF.feedbackHistory]);
  expect(history).toMatch(new RegExp(`\\] Knocked back to ${isoPlus(2)}: WITH INSTINCT$`));
  expect(history).toMatch(INSTINCT_LIST_LINE);
});

test('Undo takes the hand-over back: the date is cleared and the card is back', async ({ page }) => {
  const { patches } = await openQueue(page, defaultFixtures());
  const c = page.locator('[data-apv-card="recApvA2"]');
  await handOverEmpty(c);
  await expect.poll(() => patches.filter((p) => p.id === 'recApvA2').length).toBe(1);
  await c.locator('[data-apv-undo]').click();
  await expect.poll(() => patches.filter((p) => p.id === 'recApvA2').length).toBe(2);
  const undo = patches.filter((p) => p.id === 'recApvA2')[1];
  // The date goes, and Instinct Note gets back what it held before the hand-over cleared it (nothing here).
  expect(Object.keys(undo.fields).sort()).toEqual([TF.deferredUntil, INSTINCT_NOTE].sort());
  expect(undo.fields[TF.deferredUntil]).toBeNull();
  expect(undo.fields[INSTINCT_NOTE]).toBeNull();
  await expect(page.locator('[data-apv-card="recApvA2"] [data-apv-instinct]')).toBeVisible();
  await expect(page.locator('[data-apv-card="recApvA2"] [data-apv-instinct-back]')).toHaveCount(0);
});

test('Undo puts back only what Instinct said on this round', async ({ page }) => {
  const fx = defaultFixtures();
  fx.approvals.push(
    // Showing: Instinct sent it back blocked. Handed over again and undone, its reason comes back.
    card('recUndoShown', 'Pay the example council fee', 'Draft: pay the fee.', {
      [TF.feedbackHistory]: `[2026-12-07 10:00] Knocked back to ${isoPlus(2)}: WITH INSTINCT`, [TF.deferredUntil]: isoPlus(0),
      [INSTINCT_NOTE]: 'BLOCKED: it needs a payment.',
    }),
    // Not showing: the note is from an earlier round. Undone, it stays cleared.
    card('recUndoOld', 'Chase the example supplier', 'Draft: chase again.', {
      [TF.notes]: '[5 Dec 2026 09:00 — agent-dispatch] SUBMITTED (round 1)\n\n[7 Dec 2026 11:30 — agent-dispatch] SUBMITTED (round 2)',
      [TF.feedbackHistory]: `[2026-12-05 10:00] Knocked back to 2026-12-07: WITH INSTINCT`,
      [INSTINCT_NOTE]: 'BLOCKED: old',
    }),
  );
  const { patches } = await openQueue(page, fx);
  await expect(page.locator('[data-apv-card="recUndoShown"] [data-apv-instinct-back]')).toHaveCount(1);
  await expect(page.locator('[data-apv-card="recUndoOld"] [data-apv-instinct-back]')).toHaveCount(0);
  for (const [id, back] of [['recUndoShown', 'BLOCKED: it needs a payment.'], ['recUndoOld', null]]) {
    const c = page.locator(`[data-apv-card="${id}"]`);
    await handOverEmpty(c);
    await expect.poll(() => patches.filter((p) => p.id === id).length).toBe(1);
    expect(patches.find((p) => p.id === id).fields[INSTINCT_NOTE]).toBeNull();
    await c.locator('[data-apv-undo]').click();
    await expect.poll(() => patches.filter((p) => p.id === id).length).toBe(2);
    expect(patches.filter((p) => p.id === id)[1].fields[INSTINCT_NOTE]).toBe(back);
  }
});

test('a card back from Instinct says so; one undone, one brought back early, one decided since and an ordinary knock-back say nothing', async ({ page }) => {
  const fx = defaultFixtures();
  const set = (id, history, until) => {
    const f = fx.approvals.find((a) => a.id === id).fields;
    f[TF.feedbackHistory] = history;
    if (until) f[TF.deferredUntil] = until;
  };
  // Its date has come, the card's own date is still that day and nothing has been written since:
  // Instinct did not close it.
  set('recApvA2', `[2026-12-01 09:00] Roy is dealing with the tenant.\n\n[2026-12-05 10:00] Knocked back to ${isoPlus(0)}: WITH INSTINCT: book it`, isoPlus(0));
  // Undone, and left in the queue until the line's date came (review of PR 1096, finding 1): the Undo
  // blanked Deferred Until, so it was never Instinct's.
  set('recApvB1', `[2026-12-05 10:00] Knocked back to ${isoPlus(0)}: WITH INSTINCT`);
  fx.approvals.push(
    // Brought back early: Bring back now moved its date to the day he pressed it.
    card('recInstEarly', 'Renew the example licence', 'Draft: renew.', {
      [TF.feedbackHistory]: `[2026-12-05 10:00] Knocked back to ${isoPlus(0)}: WITH INSTINCT`, [TF.deferredUntil]: isoPlus(-1),
    }),
    // Handed over, then decided: a later line, so the hand-over is history, and so is what Instinct said.
    card('recInstDecided', 'Order the smoke alarm for Example Road', 'Draft: order one alarm.', {
      [TF.feedbackHistory]: `[2026-12-01 10:00] Knocked back to 2026-12-03: WITH INSTINCT\n\n[2026-12-04 09:00] Changes requested: use the other supplier.`,
      [INSTINCT_NOTE]: 'BLOCKED: the supplier site was down',
    }),
    // Instinct could not do it: it wrote why and moved the date to today, so the card is back at once.
    card('recInstBlocked', 'Pay the example council fee', 'Draft: pay the fee.', {
      [TF.feedbackHistory]: `[2026-12-07 10:00] Knocked back to ${isoPlus(2)}: WITH INSTINCT`, [TF.deferredUntil]: isoPlus(0),
      [INSTINCT_NOTE]: 'BLOCKED: it needs a payment, and I never make payments.',
    }),
    // Instinct wrote, but left the date alone: back when the date came, with its words.
    card('recInstSaid', 'Book the example inspection', 'Draft: book it.', {
      [TF.feedbackHistory]: `[2026-12-05 10:00] Knocked back to ${isoPlus(0)}: WITH INSTINCT`, [TF.deferredUntil]: isoPlus(0),
      [INSTINCT_NOTE]: 'Asked the tenant for a time on Tuesday, no answer yet.',
    }),
    // A Your step card Instinct could not do: the line is on the step card too. Its wall opened
    // before the hand-over, so this is the round that was handed over.
    card('recInstStepBack', 'INSURANCE: Example Close cover',
      "YOUR STEP: Sign in to the insurer and cancel.\n\n----- The agent's work, as you approved it -----\n\nQuote attached.", {
        [APPROVAL_OUTCOME]: 'Approved as-is', [APPROVED_AT]: '2026-12-04T09:00:00.000Z', [TF.deferredUntil]: isoPlus(0),
        [TF.notes]: '[6 Dec 2026 09:00 — agent-dispatch] BLOCKER OPEN (KEVIN): cancel the old cover',
        [TF.feedbackHistory]: `[2026-12-07 10:00] Knocked back to ${isoPlus(2)}: WITH INSTINCT: cancel it`,
        [INSTINCT_NOTE]: 'BLOCKED: the insurer sends a code to your phone.',
      }),
    // Later rounds (review of PR 1097, finding 1): the hand-over is still the newest Feedback History line,
    // because an empty-box approval, Instinct's done line and the sweep write none, but the card arrived
    // after it. What Instinct said then, and the hand-over's date, are about an earlier round.
    card('recInstNewRound', 'Chase the example supplier', 'Draft: chase again.', {
      [TF.notes]: '[5 Dec 2026 09:00 — agent-dispatch] SUBMITTED (round 1)\n\n[7 Dec 2026 11:30 — agent-dispatch] SUBMITTED (round 2)',
      [TF.feedbackHistory]: `[2026-12-05 10:00] Knocked back to ${isoPlus(0)}: WITH INSTINCT`, [TF.deferredUntil]: isoPlus(0),
      [INSTINCT_NOTE]: 'BLOCKED: the supplier site was down',
    }),
    card('recInstStepNewRound', 'INSURANCE: Example Way cover',
      "YOUR STEP: Pay the first month.\n\n----- The agent's work, as you approved it -----\n\nQuote attached.", {
        [APPROVAL_OUTCOME]: 'Approved as-is', [APPROVED_AT]: '2026-12-04T09:00:00.000Z',
        [TF.notes]: '[4 Dec 2026 09:30 — agent-dispatch] BLOCKER OPEN (KEVIN): cancel\n\n[7 Dec 2026 08:00 — agent-dispatch] BLOCKER OPEN (KEVIN): pay the first month',
        [TF.feedbackHistory]: `[2026-12-05 10:00] Knocked back to 2026-12-07: WITH INSTINCT: cancel it`,
        [INSTINCT_NOTE]: 'DONE: cancelled online.',
      }),
    // Instinct's words are text, never markup, and a bare BLOCKED still says something.
    card('recInstMarkup', 'Renew the example domain', 'Draft: renew.', {
      [TF.feedbackHistory]: `[2026-12-07 10:00] Knocked back to ${isoPlus(2)}: WITH INSTINCT`, [TF.deferredUntil]: isoPlus(0),
      [INSTINCT_NOTE]: 'BLOCKED: the page said <b>denied</b> & stopped',
    }),
    card('recInstBare', 'Renew the example licence plate', 'Draft: renew.', {
      [TF.feedbackHistory]: `[2026-12-07 10:00] Knocked back to ${isoPlus(2)}: WITH INSTINCT`, [TF.deferredUntil]: isoPlus(0),
      [INSTINCT_NOTE]: 'BLOCKED',
    }),
    // An ordinary knock-back that came back: not Instinct's.
    card('recInstPlain', 'Chase the example council', 'Draft: chase.', {
      [TF.feedbackHistory]: `[2026-12-01 10:00] Knocked back to ${isoPlus(0)}: waiting on the council`,
    }),
  );
  await openQueue(page, fx);
  const back = page.locator('[data-apv-card="recApvA2"] [data-apv-instinct-back]');
  await expect(back).toHaveCount(1);
  await expect(back).toHaveAttribute('data-apv-instinct-back', 'date');
  await expect(back).toContainText('Back from Instinct');
  await expect(back).toContainText('Instinct has not closed it');
  const blocked = page.locator('[data-apv-card="recInstBlocked"] [data-apv-instinct-back]');
  await expect(blocked).toHaveAttribute('data-apv-instinct-back', 'said');
  await expect(blocked).toHaveText('Back from Instinct: it could not do this. Instinct says: it needs a payment, and I never make payments.');
  const said = page.locator('[data-apv-card="recInstSaid"] [data-apv-instinct-back]');
  await expect(said).toContainText('Instinct says: Asked the tenant for a time on Tuesday, no answer yet.');
  await expect(said).not.toContainText('could not do this');
  const step = page.locator('[data-apv-card="recInstStepBack"][data-apv-your-step] [data-apv-instinct-back]');
  await expect(step).toHaveText('Back from Instinct: it could not do this. Instinct says: the insurer sends a code to your phone.');
  const markup = page.locator('[data-apv-card="recInstMarkup"] [data-apv-instinct-back]');
  await expect(markup).toHaveText('Back from Instinct: it could not do this. Instinct says: the page said <b>denied</b> & stopped');
  await expect(markup.locator('b')).toHaveCount(0);
  await expect(page.locator('[data-apv-card="recInstBare"] [data-apv-instinct-back]'))
    .toHaveText('Back from Instinct: it could not do this. Instinct says: no reason given');
  for (const id of ['recInstNewRound', 'recInstStepNewRound']) {
    await expect(page.locator(`[data-apv-card="${id}"]`)).toHaveCount(1);
    await expect(page.locator(`[data-apv-card="${id}"] [data-apv-instinct-back]`)).toHaveCount(0);
  }
  // It sits with the task at the top, above the agent's work.
  const above = await page.locator('[data-apv-card="recApvA2"]').evaluate((c) =>
    c.querySelector('[data-apv-instinct-back]').getBoundingClientRect().bottom <= c.querySelector('[data-apv-work]').getBoundingClientRect().top);
  expect(above).toBe(true);
  for (const id of ['recApvB1', 'recInstEarly', 'recInstDecided', 'recInstPlain']) {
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
    // Handed over, then something else wrote to Feedback History: off Instinct's list, so not "With Instinct".
    { id: 'recDroppedDef', createdTime: now, fields: {
      [TF.name]: 'Order the example fence panels', [TF.status]: 'Approval', [TF.agentOutput]: 'Draft: order.',
      [TF.sentForApprovalBy]: [AGENT_A], [TF.teamMember]: [AGENT_A], [TF.deferredUntil]: isoPlus(2), [TF.lmt]: now,
      [TF.feedbackHistory]: `[2026-12-07 10:00] Knocked back to ${isoPlus(2)}: WITH INSTINCT\n\n[2026-12-07 11:00] Approval Feedback archived.`,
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
  await expect(rows.filter({ hasText: 'fence panels' }).locator('[data-apv-later-instinct]')).toHaveCount(0);
});

test('a note typed into an ordinary knock-back never hands the card to Instinct', async ({ page }) => {
  // Review of PR 1096, finding 2: "WITH INSTINCT please chase" on a tier 1 card, then Tomorrow, put the
  // card on Instinct's list. The mark is the button's alone.
  const { patches } = await openQueue(page, defaultFixtures());
  const c = page.locator('[data-apv-card="recApvA1"]');   // tier 1
  await c.locator('#apvNote-recApvA1').fill('WITH INSTINCT: please chase');
  await c.locator('.apv-defer-btn', { hasText: 'A week' }).click();
  await expect.poll(() => patches.some((p) => p.id === 'recApvA1')).toBe(true);
  const history = String(patches.find((p) => p.id === 'recApvA1').fields[TF.feedbackHistory]);
  expect(history).toMatch(new RegExp(`\\] Knocked back to ${isoPlus(7)}: with Instinct: please chase$`));
  expect(history).not.toMatch(INSTINCT_LIST_LINE);
  await page.locator('.apv-later summary').click();
  await expect(page.locator('.apv-later [data-apv-later-instinct]')).toHaveCount(0);
});

test('the page and Instinct\'s formula agree on every shape of the last line', async ({ page }) => {
  // Review of PR 1096, finding 3. Lines the button never writes included, since a hand edit can.
  await openQueue(page, defaultFixtures());
  const lines = [
    '[2026-12-07 19:00] Knocked back to 2026-12-09: WITH INSTINCT',
    '[2026-12-07 19:00] Knocked back to 2026-12-09: WITH INSTINCT: book it',
    'older line\n\n[2026-12-07 19:00] Knocked back to 2026-12-09: WITH INSTINCT: book it',
    '[2026-12-07 19:00] Knocked back to 2026-12-09: WITH INSTINCT: book it\n',
    '[2026-12-07 19:00] Knocked back to 2026-12-09: WITH INSTINCT  \r\n',
    'Knocked back to 2026-12-09: WITH INSTINCT',
    '[2026-12-07 19:00] Knocked back to 2026-12-09: WITH INSTINCTIVE care',
    '[2026-12-07 19:00] Knocked back to 2026-12-09: with Instinct please chase',
    '[2026-12-07 19:00] Knocked back to 2026-12-09: WITH INSTINCT please chase',
    '[2026-12-07 10:00] Knocked back to 2026-12-07 13:00: WITH INSTINCT',
    '[2026-12-07 19:00] Knocked back to 2026-12-09: WITH INSTINCT\n\n[2026-12-08 09:00] Changes requested: x',
    '[2026-12-07 19:00] Knocked back to 2026-12-09: waiting on the council',
    '',
  ];
  const pageSays = await page.evaluate((ls) => ls.map((l) => !!apvInstinctLine(l)), lines);
  const formulaSays = lines.map((l) => INSTINCT_LIST_LINE.test(l));
  expect(pageSays).toEqual(formulaSays);
  expect(formulaSays).toEqual([true, true, true, true, true, true, false, false, false, false, false, false, false]);
});

test('a note typed after the ask goes with the hand-over, word for word and escaped on the strip', async ({ page }) => {
  const { patches } = await openQueue(page, defaultFixtures());
  const c = page.locator('[data-apv-card="recApvB1"]');
  await c.locator('[data-apv-instinct]').click();
  await expect(c.locator('[data-apv-instinct-hint][data-apv-instinct-ask]')).toBeVisible();
  expect(patches.filter((p) => p.id === 'recApvB1')).toHaveLength(0);
  await c.locator('#apvNote-recApvB1').fill('Monthly, to <b>Major</b> only.');
  await c.locator('[data-apv-instinct]').click();
  await expect.poll(() => patches.filter((p) => p.id === 'recApvB1').length).toBe(1);
  const history = String(patches.find((p) => p.id === 'recApvB1').fields[TF.feedbackHistory]);
  expect(history).toMatch(new RegExp(`\\] Knocked back to ${isoPlus(2)}: WITH INSTINCT: Monthly, to <b>Major</b> only\\.$`));
  expect(history).toMatch(INSTINCT_LIST_LINE);
  const strip = c.locator('[data-apv-state="saved"]');
  await expect(strip).toContainText('With Instinct, with your note: "Monthly, to <b>Major</b> only."');
  await expect(strip.locator('b')).toHaveCount(0);
});

test('a note already in the box hands over on the first press, with no ask', async ({ page }) => {
  const { patches } = await openQueue(page, defaultFixtures());
  const c = page.locator('[data-apv-card="recApvB1"]');
  await c.locator('#apvNote-recApvB1').fill('Reply yes.');
  await c.locator('[data-apv-instinct]').click();
  await expect.poll(() => patches.filter((p) => p.id === 'recApvB1').length).toBe(1);
  expect(String(patches.find((p) => p.id === 'recApvB1').fields[TF.feedbackHistory])).toMatch(/: WITH INSTINCT: Reply yes\.$/);
});

test('a card Instinct sent back with words asks for his answer in the box; any other card keeps its own words', async ({ page }) => {
  const fx = defaultFixtures();
  fx.approvals.push(
    card('recAskBlocked', 'Send the example room update', 'Draft: the update.', {
      [TF.feedbackHistory]: `[2026-12-14 17:41] Knocked back to ${isoPlus(2)}: WITH INSTINCT`, [TF.deferredUntil]: isoPlus(0),
      [INSTINCT_NOTE]: 'BLOCKED: monthly or every two months?',
    }),
    card('recAskStep', 'ACCOUNTS: Example Ltd code',
      "YOUR STEP: Order the code.\n\n----- The agent's work, as you approved it -----\n\nStaged.", {
        [APPROVAL_OUTCOME]: 'Approved as-is', [APPROVED_AT]: '2026-12-04T09:00:00.000Z', [TF.deferredUntil]: isoPlus(0),
        [TF.notes]: '[6 Dec 2026 09:00 — agent-dispatch] BLOCKER OPEN (KEVIN): order the code',
        [TF.feedbackHistory]: `[2026-12-10 11:23] Knocked back to ${isoPlus(2)}: WITH INSTINCT`,
        [INSTINCT_NOTE]: 'BLOCKED: post the code to the registered office?',
      }),
    card('recAskSignIn', 'File the example confirmation statement',
      'Verified.\nSIGN-IN NEEDED: Companies House WebFiling (https://ewf.companieshouse.gov.uk/seclogin?tc=1)', {
        [TF.feedbackHistory]: `[2026-12-14 09:00] Knocked back to ${isoPlus(2)}: WITH INSTINCT`, [TF.deferredUntil]: isoPlus(0),
        [INSTINCT_NOTE]: 'BLOCKED: which account?',
      }),
    // Came back by date with nothing written: no question to answer, so the box keeps its words.
    card('recAskBare', 'Chase the example supplier', 'Draft: chase.', {
      [TF.feedbackHistory]: `[2026-12-12 10:00] Knocked back to ${isoPlus(0)}: WITH INSTINCT`, [TF.deferredUntil]: isoPlus(0),
    }),
  );
  await openQueue(page, fx);
  await expect(page.locator('[data-apv-card="recAskBlocked"] [data-apv-instinct-back]')).toHaveCount(1);
  await expect(page.locator('#apvNote-recAskBlocked')).toHaveAttribute('placeholder', ANSWER);
  await expect(page.locator('#apvNote-recAskStep')).toHaveAttribute('placeholder', ANSWER + ' Or say what proves it is done.');
  await expect(page.locator('[data-apv-card="recAskSignIn"] [data-apv-signin-actions]')).toHaveCount(1);
  await expect(page.locator('#apvNote-recAskSignIn')).toHaveAttribute('placeholder', ANSWER);
  await expect(page.locator('[data-apv-card="recAskBare"] [data-apv-instinct-back]')).toHaveCount(1);
  await expect(page.locator('#apvNote-recAskBare')).toHaveAttribute('placeholder', 'Feedback or an edit for the agent');
  await expect(page.locator('#apvNote-recApvA2')).toHaveAttribute('placeholder', 'Feedback or an edit for the agent');
});

test('a double-click on an empty box is one press: it asks, and nothing is handed over', async ({ page }) => {
  const { patches } = await openQueue(page, defaultFixtures());
  const c = page.locator('[data-apv-card="recApvB1"]');
  await c.locator('[data-apv-instinct]').dblclick();
  await expect(c.locator('[data-apv-instinct-hint][data-apv-instinct-ask]')).toBeVisible();
  await page.waitForTimeout(SECOND_PRESS_MS);
  expect(patches.filter((p) => p.id === 'recApvB1')).toHaveLength(0);
  // A real second press after that still hands it over.
  await c.locator('[data-apv-instinct]').click();
  await expect.poll(() => patches.filter((p) => p.id === 'recApvB1').length).toBe(1);
  expect(String(patches.find((p) => p.id === 'recApvB1').fields[TF.feedbackHistory])).toMatch(/: WITH INSTINCT$/);
});

test('on a phone a long link in the note wraps on the saved strip, so Undo stays on the card', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const { patches } = await openQueue(page, defaultFixtures());
  const c = page.locator('[data-apv-card="recApvB1"]');
  await c.locator('#apvNote-recApvB1').fill('https://www.loom.com/share/0123456789abcdef0123456789abcdef0123456789');
  await c.locator('[data-apv-instinct]').click();
  await expect.poll(() => patches.filter((p) => p.id === 'recApvB1').length).toBe(1);
  const undo = c.locator('[data-apv-undo]');
  await expect(undo).toBeVisible();
  const [u, k] = await Promise.all([undo.boundingBox(), c.boundingBox()]);
  expect(u.x + u.width).toBeLessThanOrEqual(k.x + k.width + 1);
});
