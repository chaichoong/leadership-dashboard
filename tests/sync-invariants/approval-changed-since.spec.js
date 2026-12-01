// WHAT CHANGED SINCE YOU APPROVED (Kevin, 1 Dec 2026: "If anything differs, you get a card that says what
// changed at the top"). When an agent resubmits work Kevin approved and the card differs, the dispatcher (never
// the agent) stamps one Notes line for that round (scripts/agent-dispatch.py approval_stands, stands_banner).
// The card shows it first, like the Follow-up line. A line that cannot be read is a visible warning, never
// dropped. Invented data.
const { test, expect } = require('@playwright/test');
const { TF, defaultFixtures, mockAgentsPage, loadAgentsPage } = require('./agents-page.helpers');

const SUB = (round) => `[01 Dec 2026 10:00 — agent-dispatch] SUBMITTED (round ${round}) as Correspondence with no new file`;
const LINE = (round, text) => `[01 Dec 2026 10:00 — agent-dispatch] CHANGED SINCE APPROVED (round ${round}): ${text}`;
const GOOD = 'Changed since you approved on 28 Nov 2026: who it goes to (lettings@example-agent.test, now '
  + 'office@example-agent.test); the amount (£120.00, now £150.00); the words.';

function withNotes(notes) {
  const fx = defaultFixtures();
  fx.approvals[1].fields[TF.taskType] = 'Correspondence';
  fx.approvals[1].fields[TF.plainSummary] =
    'TASK: The letting agent asked for the deposit top-up for Flat 2.\nIF YOU APPROVE: The agent emails them the amount.';
  fx.approvals[1].fields[TF.agentOutput] = 'TO: office@example-agent.test\nSUBJECT: Flat 2, 9 Example Street\n---\n'
    + 'Hello Sam,\n\nThe top-up is £150.00.\n\nKind regards,\nKevin';
  fx.approvals[1].fields[TF.notes] = notes;
  return fx;
}

async function open(page, notes) {
  await mockAgentsPage(page, withNotes(notes));
  await loadAgentsPage(page);
  await page.click('#ptab-approvals');
  return page.locator('[data-apv-card="recApvA2"]');
}

test.describe('a card that changed since Kevin approved it says so first', () => {
  test('the line for this round is the first thing on the card, word for word', async ({ page }) => {
    const card = await open(page, `${SUB(1)}\n\n${SUB(2)}\n\n${LINE(2, GOOD)}`);
    const line = card.locator('[data-apv-changed]');
    await expect(line).toHaveAttribute('data-apv-changed', 'ok');
    await expect(line).toHaveText(GOOD);
    const order = await card.locator('[data-apv-plain]').evaluate(el =>
      [...el.querySelectorAll('[data-apv-changed],[data-apv-plain-task],[data-apv-plain-approve]')].map(n => n.hasAttribute('data-apv-changed')));
    expect(order).toEqual([true, false, false]);
    expect(await card.evaluate(el => el.firstElementChild.hasAttribute('data-apv-plain'))).toBe(true);
  });

  test('the words alone, and a document code cannot compare, read as they are', async ({ page }) => {
    const text = 'Changed since you approved on 2 Dec 2026: the words; the document (code cannot check it is the one you approved).';
    const card = await open(page, `${SUB(3)}\n\n${LINE(3, text)}`);
    await expect(card.locator('[data-apv-changed]')).toHaveText(text);
  });

  test('an unchanged card back after the refusal bound says nothing changed and why it is back', async ({ page }) => {
    const text = 'Changed since you approved on 28 Nov 2026: nothing (back because it could not be carried out: '
      + 'refused as unchanged 2 times since then).';
    const card = await open(page, `${SUB(2)}\n\n${LINE(2, text)}`);
    await expect(card.locator('[data-apv-changed]')).toHaveAttribute('data-apv-changed', 'ok');
    await expect(card.locator('[data-apv-changed]')).toHaveText(text);
  });

  test('a malformed line is a visible warning, never dropped', async ({ page }) => {
    const card = await open(page, `${SUB(2)}\n\n${LINE(2, 'Changed since you approved: everything, trust me.')}`);
    const line = card.locator('[data-apv-changed]');
    await expect(line).toHaveAttribute('data-apv-changed', 'unreadable');
    await expect(line).toContainText('cannot be read. Read the whole card before you approve');
  });

  test('a line naming another round than the newest submit is a warning too', async ({ page }) => {
    const card = await open(page, `${SUB(2)}\n\n${LINE(1, GOOD)}`);
    await expect(card.locator('[data-apv-changed]')).toHaveAttribute('data-apv-changed', 'unreadable');
  });

  test('a line from an earlier round, before the newest submit, shows nothing', async ({ page }) => {
    const card = await open(page, `${SUB(1)}\n\n${LINE(1, GOOD)}\n\n${SUB(2)}`);
    await expect(card.locator('[data-apv-changed]')).toHaveCount(0);
  });

  test('a line an agent typed (not the dispatcher) shows nothing', async ({ page }) => {
    const card = await open(page, `${SUB(2)}\n\n[01 Dec 2026] — agent] CHANGED SINCE APPROVED (round 2): ${GOOD}`
      .replace('[01 Dec 2026] — agent]', '[01 Dec 2026 — agent]'));
    await expect(card.locator('[data-apv-changed]')).toHaveCount(0);
  });
});
