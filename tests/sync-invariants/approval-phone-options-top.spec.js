// ON A PHONE THE OPTIONS COME FIRST (Kevin, 7 Dec 2026). On a phone the rows of options do not pin
// (they would cover half the screen), so they sat at the very foot of each card, under the agent's
// whole report, and on a long card he could not get down to them: "I don't have that ability to do
// so on the phone." On a phone they now sit once, straight under the task (after "In detail, the
// agent will", or after the step on a Your step card), with the chips, the work, the documents and
// the story so far after them. The desktop keeps them pinned at the foot of the screen. Nothing is
// drawn twice: one Approve, one note box per card. Airtable is mocked; names are invented.
const { test, expect } = require('@playwright/test');
const { TF, AGENT_A, defaultFixtures, mockAgentsPage, loadAgentsPage } = require('./agents-page.helpers');

const LONG = 'recApvA2';
const STEP = 'recYourStepPhone1';
const DIVIDER = "----- The agent's work, as you approved it -----";

function withLongCards() {
  const fx = defaultFixtures();
  const r = fx.approvals.find(a => a.id === LONG);
  r.fields[TF.agentOutput] = Array.from({ length: 80 }, (_, i) => `Line ${i + 1} of the agent's report.`).join('\n')
    + '\n\nLAST LINE OF THE WORK';
  r.fields[TF.description] = 'Draft the lowest possible payment plan for the lender.';
  const now = new Date().toISOString();
  fx.approvals.push({ id: STEP, createdTime: now, fields: {
    [TF.name]: 'INSURANCE: Example Lane cover', [TF.status]: 'Approval', [TF.priority]: 'High',
    [TF.approvalOutcome]: 'Approved as-is',
    [TF.agentOutput]: `YOUR STEP: Pay the first month on the insurer's site.\n\n${DIVIDER}\n\n`
      + Array.from({ length: 60 }, (_, i) => `Quote line ${i + 1}.`).join('\n'),
    [TF.sentForApprovalBy]: [AGENT_A], [TF.teamMember]: [AGENT_A], [TF.lmt]: now, [TF.taskType]: 'Admin',
  } });
  return fx;
}

async function openQueue(page) {
  await mockAgentsPage(page, withLongCards());
  await loadAgentsPage(page);
  await page.click('#ptab-approvals');
  await expect(page.locator('#view-approvals')).toBeVisible();
}

// Where each part of a card sits on the page, top to bottom.
function layout(card, parts) {
  return card.evaluate((c, sel) => Object.fromEntries(Object.entries(sel).map(([k, s]) => {
    const el = s === ':scope' ? c : c.querySelector(s);
    if (!el) return [k, null];
    const r = el.getBoundingClientRect();
    return [k, { top: r.top + window.pageYOffset, bottom: r.bottom + window.pageYOffset }];
  })), parts);
}

test.describe('on a phone', () => {
  test.use({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
             hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('an ordinary card has its options straight under "In detail, the agent will", above the chips and the work, drawn once', async ({ page }) => {
    await openQueue(page);
    const card = page.locator(`[data-apv-card="${LONG}"]`);
    await expect(card.locator('[data-apv-work]')).toContainText('LAST LINE OF THE WORK');
    const g = await layout(card, { ask: '.apv-ask', decide: '[data-apv-decide]', meta: '.apv-meta', work: '[data-apv-work]', card: ':scope' });
    expect(g.decide.top).toBeGreaterThanOrEqual(g.ask.bottom - 1);
    expect(g.decide.bottom).toBeLessThanOrEqual(g.meta.top + 1);
    expect(g.decide.bottom).toBeLessThanOrEqual(g.work.top);
    // Every option, once: one Approve, one note box, the reasons and the dates, all above the work.
    await expect(card.locator('.apv-actions button', { hasText: /^Approve$/ })).toHaveCount(1);
    await expect(card.locator('textarea.apv-note')).toHaveCount(1);
    const rows = await layout(card, { reasons: '.apv-reasons', dates: '.apv-defer', work: '[data-apv-work]' });
    expect(rows.reasons.bottom).toBeLessThanOrEqual(rows.work.top);
    expect(rows.dates.bottom).toBeLessThanOrEqual(rows.work.top);
    // With the card's top at the top of the screen, Approve is on the first screen: no scrolling to reach it.
    const approve = await layout(card, { approve: '.apv-actions .btn-success' });
    expect(approve.approve.bottom - g.card.top).toBeLessThan(844);
    // The task is the line above the rows, so the "Deciding:" line is not shown here.
    await expect(card.locator('[data-apv-decide-for]')).toBeHidden();
  });

  test('Approve at the top of the card saves, with the note typed beside it', async ({ page }) => {
    await openQueue(page);
    const card = page.locator(`[data-apv-card="${LONG}"]`);
    await card.locator(`#apvNote-${LONG}`).fill('Use the lower figure.');
    await card.locator('.apv-actions button', { hasText: /^Approve$/ }).click();
    await expect(card.locator('[data-apv-state="saved"]')).toHaveCount(1, { timeout: 8000 });
  });

  test('a Your step card has its proof box and buttons straight under the step, above the work', async ({ page }) => {
    await openQueue(page);
    const card = page.locator(`[data-apv-card="${STEP}"]`);
    await expect(card.locator('[data-apv-step-done]')).toHaveCount(1);
    const g = await layout(card, { step: '[data-apv-step]', decide: '[data-apv-decide]', meta: '.apv-meta', work: '[data-apv-work]' });
    expect(g.decide.top).toBeGreaterThanOrEqual(g.step.bottom - 1);
    expect(g.decide.bottom).toBeLessThanOrEqual(g.meta.top + 1);
    expect(g.decide.bottom).toBeLessThanOrEqual(g.work.top);
  });
});

test.describe('on a desktop', () => {
  test('the options stay at the foot of the card, pinned while it is read', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await openQueue(page);
    const card = page.locator(`[data-apv-card="${LONG}"]`);
    await expect(card.locator('[data-apv-work]')).toContainText('LAST LINE OF THE WORK');
    // Scrolled to the card's top, the rows sit pinned at the foot of the screen, below the work's start.
    await card.evaluate(c => window.scrollTo(0, c.getBoundingClientRect().top + window.pageYOffset));
    await page.waitForTimeout(100);
    const g = await card.evaluate(c => ({
      position: getComputedStyle(c.querySelector('[data-apv-decide]')).position,
      decideBottom: c.querySelector('[data-apv-decide]').getBoundingClientRect().bottom,
      workTop: c.querySelector('[data-apv-work]').getBoundingClientRect().top,
      metaBottom: c.querySelector('.apv-meta').getBoundingClientRect().bottom,
      decideTop: c.querySelector('[data-apv-decide]').getBoundingClientRect().top,
      vh: innerHeight,
    }));
    expect(g.position).toBe('sticky');
    expect(g.decideTop).toBeGreaterThan(g.workTop);
    expect(g.decideBottom).toBeLessThanOrEqual(g.vh + 1);
    await expect(card.locator('[data-apv-decide-for]')).toBeVisible();
  });
});
