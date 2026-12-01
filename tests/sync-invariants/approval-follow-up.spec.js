// A DECLARED FOLLOW-UP (1 Dec 2026). A second email to the same people on one task is sent only when
// the card carries "FOLLOW-UP TO: <time>" above the `---` (scripts/send-email.py second_send_problem),
// so Kevin approves it knowing the first one went. The card must say so first, in plain words and UK
// time, never leave him to spot a raw machine line inside the agent's full work. Invented data.
const { test, expect } = require('@playwright/test');
const { TF, defaultFixtures, mockAgentsPage, loadAgentsPage } = require('./agents-page.helpers');

function withFollowUp(line) {
  const fx = defaultFixtures();
  fx.approvals[1].fields[TF.taskType] = 'Correspondence';
  fx.approvals[1].fields[TF.plainSummary] =
    'TASK: The letting agent has not answered two questions about Flat 2.\nIF YOU APPROVE: The agent emails them a short chase.';
  fx.approvals[1].fields[TF.agentOutput] = `${line}\nTO: lettings@example-agent.test\nSUBJECT: Re: Flat 2, 9 Example Street\n---\n`
    + 'Hello Sam,\n\nWe are still waiting on the two answers about Flat 2. Could you reply this week?\n\nKind regards,\nKevin';
  return fx;
}

test.describe('a declared follow-up reads first on the card, in plain words', () => {
  test('the line becomes "an earlier email already went ... on 24 Nov at 00:16 (UK time)" above the task', async ({ page }) => {
    await mockAgentsPage(page, withFollowUp('FOLLOW-UP TO: 2026-11-24T00:16Z'));
    await loadAgentsPage(page);
    await page.click('#ptab-approvals');
    const card = page.locator('[data-apv-card="recApvA2"]');
    const line = card.locator('[data-apv-follow-up]');
    await expect(line).toHaveAttribute('data-apv-follow-up', 'ok');
    await expect(line).toHaveText('An earlier email on this job already went to these people on 24 Nov at 00:16 (UK time). '
      + 'This is a further email to them. Approve only if they should get a second one.');
    // First line of the plain block, which is the first thing on the card.
    const order = await card.locator('[data-apv-plain]').evaluate(el =>
      [...el.querySelectorAll('[data-apv-follow-up],[data-apv-plain-task],[data-apv-plain-approve]')].map(n => n.hasAttribute('data-apv-follow-up')));
    expect(order).toEqual([true, false, false]);
    expect(await card.evaluate(el => el.firstElementChild.hasAttribute('data-apv-plain'))).toBe(true);
  });

  test('a summer time reads in UK time, not UTC', async ({ page }) => {
    await mockAgentsPage(page, withFollowUp('FOLLOW-UP TO: 2026-07-03T23:30Z'));
    await loadAgentsPage(page);
    await page.click('#ptab-approvals');
    await expect(page.locator('[data-apv-card="recApvA2"] [data-apv-follow-up]')).toContainText('on 4 Jul at 00:30 (UK time)');
  });

  test('an unreadable time says it will not send', async ({ page }) => {
    await mockAgentsPage(page, withFollowUp('FOLLOW-UP TO: last Tuesday'));
    await loadAgentsPage(page);
    await page.click('#ptab-approvals');
    const line = page.locator('[data-apv-card="recApvA2"] [data-apv-follow-up]');
    await expect(line).toHaveAttribute('data-apv-follow-up', 'unreadable');
    await expect(line).toContainText('cannot be read, so it will not send');
  });

  test('a card with no line, or the words only inside the email, shows no follow-up', async ({ page }) => {
    const fx = withFollowUp('FROM: info@example-lets.test');
    fx.approvals[1].fields[TF.agentOutput] += '\nFOLLOW-UP TO: 2026-11-24T00:16Z';
    await mockAgentsPage(page, fx);
    await loadAgentsPage(page);
    await page.click('#ptab-approvals');
    await expect(page.locator('[data-apv-card] [data-apv-follow-up]')).toHaveCount(0);
  });
});
