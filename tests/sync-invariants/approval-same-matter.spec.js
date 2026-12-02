// A RELATED CARD ON THE SAME MATTER (Kevin, 1 Dec 2026: 17 cards rejected in a fortnight as "already been dealt
// with elsewhere"). When submit finds another task on the same matter that Kevin approved, that was done or that
// waits on him, and the card still goes up (the agent said why it differs, or the kind has a check of its own),
// the dispatcher (never the agent) stamps one SAME MATTER FOUND line per task for that round
// (scripts/agent-dispatch.py same_matter_banner). The card shows it first. A line that cannot be read is a
// visible warning, never dropped. Invented data.
const { test, expect } = require('@playwright/test');
const { TF, defaultFixtures, mockAgentsPage, loadAgentsPage } = require('./agents-page.helpers');

const SUB = (round) => `[01 Dec 2026 10:00 — agent-dispatch] SUBMITTED (round ${round}) as Correspondence with no new file`;
const LINE = (round, text, id = 'recRELATED0000001') =>
  `[01 Dec 2026 10:00 — agent-dispatch] SAME MATTER FOUND (round ${round}, ${id}): ${text}`;
const AGENT_SAYS = 'A related card (CALENDAR: Cross country race, Example School - Thu 10 Dec) was approved on 28 Nov 2026. '
  + 'The agent says this one is different because: this is the consent form, the other card is only the diary entry';
const INFO = 'A related card (Example Council tax reminder on account 87654321) is waiting on you now. '
  + 'Code found it and does not stop this kind of card for it, so check it is not the same thing.';

function withNotes(notes) {
  const fx = defaultFixtures();
  fx.approvals[1].fields[TF.taskType] = 'Correspondence';
  fx.approvals[1].fields[TF.plainSummary] =
    'TASK: The school asked for the race consent form.\nIF YOU APPROVE: The agent emails the form answers.';
  fx.approvals[1].fields[TF.agentOutput] = 'TO: office@example-school.test\nSUBJECT: Race consent\n---\n'
    + 'Hello,\n\nYes, taking part.\n\nKind regards,\nKevin';
  fx.approvals[1].fields[TF.notes] = notes;
  return fx;
}

async function open(page, notes) {
  await mockAgentsPage(page, withNotes(notes));
  await loadAgentsPage(page);
  await page.click('#ptab-approvals');
  return page.locator('[data-apv-card="recApvA2"]');
}

test.describe('a card on a matter another card covers says so first', () => {
  test('the agent-says line is the first thing on the card, word for word', async ({ page }) => {
    const card = await open(page, `${SUB(1)}\n\n${SUB(2)}\n\n${LINE(2, AGENT_SAYS)}`);
    const line = card.locator('[data-apv-same-matter]');
    await expect(line).toHaveAttribute('data-apv-same-matter', 'ok');
    await expect(line).toHaveText(AGENT_SAYS);
    const order = await card.locator('[data-apv-plain]').evaluate(el =>
      [...el.querySelectorAll('[data-apv-same-matter],[data-apv-plain-task],[data-apv-plain-approve]')]
        .map(n => n.hasAttribute('data-apv-same-matter')));
    expect(order).toEqual([true, false, false]);
  });

  test('two related tasks give two lines, and the information-only line reads as it is', async ({ page }) => {
    const card = await open(page, `${SUB(3)}\n\n${LINE(3, AGENT_SAYS)}\n${LINE(3, INFO, 'recRELATED0000002')}`);
    const lines = card.locator('[data-apv-same-matter]');
    await expect(lines).toHaveCount(2);
    await expect(lines.nth(1)).toHaveText(INFO);
  });

  test('a malformed line is a visible warning, never dropped', async ({ page }) => {
    const card = await open(page, `${SUB(2)}\n\n${LINE(2, 'A related card exists somewhere, trust me.')}`);
    const line = card.locator('[data-apv-same-matter]');
    await expect(line).toHaveAttribute('data-apv-same-matter', 'unreadable');
    await expect(line).toContainText('cannot be read. Check this is not already dealt with before you approve');
  });

  test('a line naming another round than the newest submit is a warning too', async ({ page }) => {
    const card = await open(page, `${SUB(2)}\n\n${LINE(1, AGENT_SAYS)}`);
    await expect(card.locator('[data-apv-same-matter]')).toHaveAttribute('data-apv-same-matter', 'unreadable');
  });

  test('a line from an earlier round shows nothing, and a line an agent typed shows nothing', async ({ page }) => {
    const card = await open(page, `${SUB(1)}\n\n${LINE(1, AGENT_SAYS)}\n\n${SUB(2)}\n\n`
      + `[01 Dec 2026 10:05 — agent] SAME MATTER FOUND (round 2, recRELATED0000001): ${AGENT_SAYS}`);
    await expect(card.locator('[data-apv-same-matter]')).toHaveCount(0);
  });

  test('a script in the related card name is shown as text', async ({ page }) => {
    const text = AGENT_SAYS.replace('CALENDAR: Cross country race', '<img src=x onerror="window.__x=1">');
    const card = await open(page, `${SUB(2)}\n\n${LINE(2, text)}`);
    await expect(card.locator('[data-apv-same-matter]')).toHaveText(text);
    expect(await page.evaluate(() => window.__x)).toBeUndefined();
  });
});
