// A CHASE APPROVED WITH ITS FIRST EMAIL (Kevin, 1 Dec 2026, fix 2 piece 3). An email card may carry its chase
// ("CHASE AFTER: N days" above the `---`, the chase under "--- CHASE IF NO REPLY ---"); scripts/send-email.py
// `chase` sends it later with no second card. So the card must say so in code-written words, in its own box
// under the email, with the chase text escaped, and a block written the wrong way must show a red warning
// instead. Invented data.
const { test, expect } = require('@playwright/test');
const { TF, defaultFixtures, mockAgentsPage, loadAgentsPage } = require('./agents-page.helpers');

const FIRST = 'Hello Sam,\n\nCould you send the October statement for Flat 2?\n\nKind regards,\nKevin';
const CHASE = 'Hello Sam,\n\nJust checking you saw my note below <b>about the statement</b>.\n\nKind regards,\nKevin';

function withCard(output) {
  const fx = defaultFixtures();
  fx.approvals[1].fields[TF.taskType] = 'Correspondence';
  fx.approvals[1].fields[TF.agentOutput] = output;
  return fx;
}
const card = (after = 'CHASE AFTER: 7 days\n', marker = '--- CHASE IF NO REPLY ---') =>
  'TO: lettings@example-agent.test\nSUBJECT: October statement, Flat 2\n' + after + '---\n' + FIRST + '\n'
  + marker + '\n' + CHASE + '\n\n**Carrying this out will involve:** sending the email, and the follow-up after 7 days if nobody replies.';

async function open(page, fx) {
  await mockAgentsPage(page, fx);
  await loadAgentsPage(page);
  await page.click('#ptab-approvals');
  return page.locator('[data-apv-card="recApvA2"]');
}

test.describe('a chase approved with its first email shows in its own box', () => {
  test('the box says when it goes and that one approval covers both, then shows the chase, escaped', async ({ page }) => {
    const c = await open(page, withCard(card()));
    const box = c.locator('[data-apv-chase]');
    await expect(box).toHaveCount(1);
    await expect(box).toHaveAttribute('data-apv-chase', 'ok');
    await expect(box.locator('[data-apv-chase-head]')).toHaveText(
      'If nobody replies within 7 days of this email being sent, this follow-up is sent too, without another card. '
      + 'Approving this card approves both.');
    const text = box.locator('[data-apv-chase-text]');
    await expect(text).toContainText('Just checking you saw my note below <b>about the statement</b>.');
    await expect(text.locator('b')).toHaveCount(0);
    await expect(text).not.toContainText('Carrying this out');
    await expect(text).not.toContainText('Could you send the October statement');
    // The approve row is unchanged.
    await expect(c.locator('.apv-actions [data-apv-btn]', { hasText: /^Approve$/ })).toHaveCount(1);
  });

  test('a card with no chase shows no box', async ({ page }) => {
    const plain = 'TO: lettings@example-agent.test\nSUBJECT: October statement, Flat 2\n---\n' + FIRST;
    await open(page, withCard(plain));
    await expect(page.locator('[data-apv-chase]')).toHaveCount(0);
  });

  const malformed = {
    'the line without the marker': card('CHASE AFTER: 7 days\n', ''),
    'the marker without the line': card(''),
    'a near-miss marker': card('CHASE AFTER: 7 days\n', '--- chase if no reply ---'),
    'a stray near-miss marker on a plain card': card('', '--- chase if no reply ---'),
    'two days': card('CHASE AFTER: 2 days\n'),
    'a week in words': card('CHASE AFTER: a week\n'),
  };
  for (const [name, output] of Object.entries(malformed)) {
    test(`${name} shows a red warning, never the box`, async ({ page }) => {
      const c = await open(page, withCard(output));
      const box = c.locator('[data-apv-chase]');
      await expect(box).toHaveAttribute('data-apv-chase', 'malformed');
      await expect(box).toContainText('follow-up email written the wrong way');
      await expect(c.locator('[data-apv-chase-head]')).toHaveCount(0);
    });
  }
});
