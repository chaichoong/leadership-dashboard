// AN APPROVE TAP THAT SAVES NOTHING ALWAYS SAYS SO, WHERE HE TAPPED (finding 20261029-agent-dispatch-1129,
// approved build recV3WuRXXTPB0JE5). On 29 Oct 2026 Kevin tapped Approve on a long card and nothing was
// written. The page had seven ways to save nothing: two said nothing at all, the rest put their words
// at the top of the card, off the screen above the buttons he tapped, and a request that never
// answered held the card on "Saving..." for ever. Invariants:
//   1. A save that fails: a pop-up, the words beside the buttons (on screen), buttons back on; Try again saves once.
//   2. A read that never answers: the card is released after the page's limit, and a second tap saves.
//   3. A second decision while the first is still saving: "Still saving", and exactly one write.
//   4. A card no longer in the page's list: "has left your queue", no write, and the queue is re-read.
//   5. A card changed since it was drawn: the words on the card as well as the pop-up, no write.
//   6. The sign-in refused on the re-read: the card says so, and never stays on "Saving...".
//   7. Every other call inside the save lock has the limit too (send-back, 16 Dec 2026): a comment
//      that never answers after the write still lets the card reach Saved, and a queue re-read that
//      never answers releases the card.
//   8. The limit covers the body too (second review, 17 Dec 2026): a read whose body never ends
//      releases the card with "nothing was saved", and a write whose body never ends releases it
//      with "Not confirmed", never "Not saved", because that write may have landed.
// Airtable is mocked (agents-page.helpers); later page.route calls win, so each case shapes only the
// call it is about and passes the rest on. Names are invented (the repo is public).
const { test, expect } = require('@playwright/test');
const { mockAgentsPage, loadAgentsPage, defaultFixtures, TF, TABLES } = require('./agents-page.helpers');

const ID = 'recApvB1';
const singleRead = new RegExp(`/${TABLES.tasks}/${ID}(\\?|$)`);

// A card long enough that its buttons sit far below the strip at its top (the 29 Oct card was a tenancy card).
function longCardFixtures() {
  const fx = defaultFixtures();
  const card = fx.approvals.find((r) => r.id === ID);
  card.fields[TF.agentOutput] = Array.from({ length: 160 }, (_, i) => `Line ${i + 1} of the draft reply to the tenant.`).join('\n');
  return fx;
}

async function openCard(page) {
  await loadAgentsPage(page);
  await page.click('#ptab-approvals');
  const card = page.locator(`[data-apv-card="${ID}"]`);
  await expect(card).toBeVisible();
  return card;
}
const approveBtn = (card) => card.locator('button[data-apv-btn]', { hasText: /^Approve$/ });

// Headers arrive, the body never ends (second review of PR 1121). A route can only answer with a whole
// body, so the page's own fetch is wrapped: a matching call gets a 200 whose body stream stays open
// until the request's own signal aborts it, exactly as a real stalled body behaves.
async function stallBodies(page, method, urlPart) {
  await page.evaluate(([m, part]) => {
    const real = window.fetch;
    window.__stalledBodies = 0;
    window.fetch = function (url, init) {
      const u = String(url);
      if (((init && init.method) || 'GET') !== m || !u.includes(part) || u.includes('/comments')) return real.apply(this, arguments);
      window.__stalledBodies++;
      const signal = init && init.signal;
      const body = new ReadableStream({ start(c) {
        c.enqueue(new TextEncoder().encode('{"id":'));
        if (signal) signal.addEventListener('abort', () => c.error(new DOMException('The operation was aborted.', 'AbortError')));
      } });
      return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }));
    };
  }, [method, urlPart]);
}
const within8s = (p) => Promise.race([p, new Promise((res) => setTimeout(() => res('still saving'), 8000))]);

test.describe('Approvals: a tap that saves nothing is never silent', () => {
  test('a save that fails says so beside the buttons, and Try again saves once', async ({ page }) => {
    const patches = await mockAgentsPage(page, longCardFixtures());
    let failWrites = true;
    await page.route('**/api.airtable.com/**', (route) => {
      if (route.request().method() === 'PATCH' && failWrites && route.request().url().includes(ID)) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"SERVER_ERROR"}' });
      }
      return route.fallback();
    });
    const card = await openCard(page);
    const btn = approveBtn(card);
    await btn.scrollIntoViewIfNeeded();
    await btn.click();
    await expect(page.locator('#toast')).toContainText('Not saved');
    const near = card.locator('[data-apv-near]');
    await expect(near).toContainText('Not saved');
    await expect(near).toBeInViewport();
    // Beside the buttons he tapped, not only at the top of the card (the 29 Oct failure).
    expect(await near.evaluate((el) => !!el.nextElementSibling && el.nextElementSibling.classList.contains('apv-actions'))).toBe(true);
    await expect(btn).toBeEnabled();
    expect(patches.filter((p) => p.id === ID)).toHaveLength(0);
    failWrites = false;
    await near.locator('[data-apv-retry-near]').click();
    await expect(card.locator('[data-apv-state="saved"]')).toHaveCount(1, { timeout: 8000 });
    expect(patches.filter((p) => p.id === ID)).toHaveLength(1);
    await expect(card.locator('[data-apv-near]')).toHaveCount(0);
  });

  test('a read that never answers releases the card, and a second tap saves', async ({ page }) => {
    const patches = await mockAgentsPage(page);
    let hold = true;
    const held = [];
    await page.route(singleRead, (route) => {
      if (hold) { held.push(route); return undefined; }   // never answered
      return route.fallback();
    });
    const card = await openCard(page);
    await page.evaluate(() => { APV_AT_TIMEOUT_MS = 500; });   // eslint-disable-line no-undef
    await approveBtn(card).click();
    await expect(page.locator('#toast')).toContainText('did not answer');
    await expect(card.locator('[data-apv-near]')).toContainText('so nothing was saved');
    await expect(card).not.toHaveClass(/apv-saving/);
    await expect(approveBtn(card)).toBeEnabled();
    expect(held.length).toBeGreaterThan(0);
    expect(patches.filter((p) => p.id === ID)).toHaveLength(0);
    hold = false;
    await approveBtn(card).click();
    await expect(card.locator('[data-apv-state="saved"]')).toHaveCount(1, { timeout: 8000 });
    expect(patches.filter((p) => p.id === ID)).toHaveLength(1);
  });

  test('a second decision while the first is saving says "Still saving" and writes once', async ({ page }) => {
    const patches = await mockAgentsPage(page);
    await page.route('**/api.airtable.com/**', async (route) => {
      if (route.request().method() === 'PATCH' && route.request().url().includes(ID)) await new Promise((r) => setTimeout(r, 1500));
      return route.fallback();
    });
    const card = await openCard(page);
    // The card is greyed out (pointer-events off) while it saves, so the second answer comes the way
    // Try again, a carried note or the bulk bar sends one: straight to the decision.
    await page.evaluate((id) => { window.applyApprovalDecision(id, 'Approved as-is', false); }, ID);
    await expect(card.locator('[data-apv-near]')).toContainText('Saving');
    await page.evaluate((id) => window.applyApprovalDecision(id, 'Approved as-is', false), ID);
    await expect(page.locator('#toast')).toContainText('Still saving your last answer on this card');
    await expect(card.locator('[data-apv-state="saved"]')).toHaveCount(1, { timeout: 8000 });
    expect(patches.filter((p) => p.id === ID)).toHaveLength(1);
  });

  test('a card that has left the page\'s list says so, writes nothing and re-reads the queue', async ({ page }) => {
    const patches = await mockAgentsPage(page);
    const card = await openCard(page);
    const queueReads = [];
    page.on('request', (req) => {
      const u = decodeURIComponent(req.url());
      if (req.method() === 'GET' && u.includes(TABLES.tasks) && u.includes('filterByFormula')) queueReads.push(u);
    });
    await page.evaluate(() => { allApprovals = []; });   // eslint-disable-line no-undef
    await approveBtn(card).click();
    await expect(page.locator('#toast')).toContainText('has left your queue on this page, so nothing was saved');
    await expect.poll(() => queueReads.length).toBeGreaterThan(0);
    expect(patches.filter((p) => p.id === ID)).toHaveLength(0);
  });

  test('a card changed since it was drawn says so on the card as well as the pop-up', async ({ page }) => {
    const fx = defaultFixtures();
    const patches = await mockAgentsPage(page, fx);
    await page.route(singleRead, (route) => {
      const rec = JSON.parse(JSON.stringify(fx.approvals.find((r) => r.id === ID)));
      rec.fields[TF.lmt] = '2030-01-01T00:00:00.000Z';
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(rec) });
    });
    const card = await openCard(page);
    await approveBtn(card).click();
    await expect(page.locator('#toast')).toContainText('This task changed after it was shown here');
    const redrawn = page.locator(`[data-apv-card="${ID}"]`);
    await expect(redrawn.locator('[data-apv-near]')).toContainText('This task changed after it was shown here');
    await expect(redrawn.locator('[data-apv-retry-near]')).toHaveCount(0);   // never a one-tap decision on unread words
    expect(patches.filter((p) => p.id === ID)).toHaveLength(0);
  });

  test('a sign-in refused on the re-read says so on the card and never stays on Saving', async ({ page }) => {
    const patches = await mockAgentsPage(page);
    await page.route(singleRead, (route) => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"AUTHENTICATION_REQUIRED"}' }));
    const card = await openCard(page);
    await approveBtn(card).click();
    const near = card.locator('[data-apv-near]');
    await expect(near).toContainText("sign-in to Airtable has expired");
    await expect(near).not.toContainText('Saving');
    await expect(card.locator('[data-apv-state="failed"]')).toHaveCount(1);
    await expect(card).not.toHaveClass(/apv-saving/);
    await expect(page.locator('#toast')).toContainText('sign-in to Airtable has expired');
    expect(patches.filter((p) => p.id === ID)).toHaveLength(0);
  });

  // Send-back on PR 1126 (round 1): the Your step card's "Done, here is the proof" save returned 'auth'
  // with no pop-up and nothing on the card, only the sign-in bar at the top of the page.
  test('a sign-in refused on a Your step save says so on the card and in a pop-up, and keeps his words', async ({ page }) => {
    const STEP = 'recYourStepAuth01';
    const fx = defaultFixtures();
    const now = new Date().toISOString();
    fx.approvals.push({ id: STEP, createdTime: now, fields: {
      [TF.name]: 'INSURANCE: Example Lane cover', [TF.status]: 'Approval', [TF.priority]: 'High',
      [TF.approvalOutcome]: 'Approved as-is',
      [TF.agentOutput]: "YOUR STEP: 1. Sign page 3.\n\n----- The agent's work, as you approved it -----\n\nQuote ready.",
      [TF.lmt]: now, [TF.taskType]: 'Admin',
    } });
    const patches = await mockAgentsPage(page, fx);
    await page.route(new RegExp(`/${TABLES.tasks}/${STEP}(\\?|$)`), (route) => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"AUTHENTICATION_REQUIRED"}' }));
    await loadAgentsPage(page);
    await page.click('#ptab-approvals');
    const card = page.locator(`[data-apv-card="${STEP}"]`);
    await expect(card).toBeVisible();
    await card.locator(`#apvNote-${STEP}`).fill('Signed and posted, ref EX123');
    await card.locator('[data-apv-step-done]').click();
    await expect(page.locator('#toast')).toContainText('sign-in to Airtable has expired');
    await expect(card.locator('[data-apv-near]')).toContainText('sign-in to Airtable has expired');
    await expect(card.locator('[data-apv-step-done]')).toBeEnabled();
    await expect(card.locator(`#apvNote-${STEP}`)).toHaveValue('Signed and posted, ref EX123');
    expect(patches.filter((p) => p.id === STEP)).toHaveLength(0);
  });

  // Send-back on PR 1126 (round 2): a refused WRITE (atUpdate) showed Airtable's raw JSON as "Not saved."
  // with no sign-in bar, because only the reads turned a 401 or 403 into the sign-in.
  test('a sign-in refused on the write itself shows the sign-in bar and the plain words, never the raw reply', async ({ page }) => {
    const patches = await mockAgentsPage(page);
    await page.route(singleRead, (route) => (route.request().method() === 'PATCH'
      ? route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":{"type":"AUTHENTICATION_REQUIRED"}}' })
      : route.fallback()));
    const card = await openCard(page);
    await approveBtn(card).click();
    await expect(page.locator('#authBar')).toBeVisible();
    await expect(page.locator('#toast')).toContainText('sign-in to Airtable has expired');
    await expect(page.locator('#toast')).not.toContainText('AUTHENTICATION_REQUIRED');
    await expect(card.locator('[data-apv-near]')).toContainText('sign-in to Airtable has expired');
    await expect(card).not.toHaveClass(/apv-saving/);
    expect(patches.filter((p) => p.id === ID)).toHaveLength(0);
  });

  test('a comment that never answers after the write still lets the card reach Saved', async ({ page }) => {
    const patches = await mockAgentsPage(page);
    const held = [];
    await page.route('**/comments**', (route) => {
      if (route.request().method() === 'POST') { held.push(route); return undefined; }   // never answered
      return route.fallback();
    });
    const card = await openCard(page);
    await page.evaluate(() => { APV_AT_TIMEOUT_MS = 500; });   // eslint-disable-line no-undef
    const result = page.evaluate((id) => window.applyApprovalDecision(id, 'Approved as-is', false), ID);
    await expect.poll(() => held.length, { timeout: 8000 }).toBeGreaterThan(0);
    expect(await result).toBe('saved');
    expect(patches.filter((p) => p.id === ID)).toHaveLength(1);
    expect(await page.evaluate((id) => _apvSaving.has(id), ID)).toBe(false);   // eslint-disable-line no-undef
  });

  test('a queue re-read that never answers inside the save releases the card', async ({ page }) => {
    const fx = defaultFixtures();
    const patches = await mockAgentsPage(page, fx);
    const card = await openCard(page);
    // The card changed since it was drawn, so the save re-reads the queue; that read never answers.
    await page.route(singleRead, (route) => {
      const rec = JSON.parse(JSON.stringify(fx.approvals.find((r) => r.id === ID)));
      rec.fields[TF.lmt] = '2030-01-01T00:00:00.000Z';
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(rec) });
    });
    const held = [];
    await page.route('**/api.airtable.com/**', (route) => {
      const u = decodeURIComponent(route.request().url());
      if (route.request().method() === 'GET' && u.includes(TABLES.tasks) && u.includes('filterByFormula')) { held.push(route); return undefined; }
      return route.fallback();
    });
    await page.evaluate(() => { APV_AT_TIMEOUT_MS = 500; });   // eslint-disable-line no-undef
    // Before the limit covered the list read, this save never returned and the card's lock stayed on.
    const r = await Promise.race([
      page.evaluate((id) => window.applyApprovalDecision(id, 'Approved as-is', false), ID),
      new Promise((res) => setTimeout(() => res('still saving'), 8000)),
    ]);
    expect(r).toBe('elsewhere');
    expect(held.length).toBeGreaterThan(0);
    expect(await page.evaluate((id) => _apvSaving.has(id), ID)).toBe(false);   // eslint-disable-line no-undef
    await expect(page.locator('#toast')).toContainText('This task changed after it was shown here');
    expect(patches.filter((p) => p.id === ID)).toHaveLength(0);
  });
  test('a read whose body never ends releases the card and says nothing was saved', async ({ page }) => {
    await mockAgentsPage(page);
    const card = await openCard(page);
    await page.evaluate(() => { APV_AT_TIMEOUT_MS = 500; });   // eslint-disable-line no-undef
    await stallBodies(page, 'GET', `/${TABLES.tasks}/${ID}`);
    // Before the limit covered the body, res.json() on this read waited for ever with the lock on.
    const r = await within8s(page.evaluate((id) => window.applyApprovalDecision(id, 'Approved as-is', false), ID));
    expect(r).toBe('failed');
    expect(await page.evaluate(() => window.__stalledBodies)).toBeGreaterThan(0);
    expect(await page.evaluate((id) => _apvSaving.has(id), ID)).toBe(false);   // eslint-disable-line no-undef
    await expect(card.locator('[data-apv-near]')).toContainText('so nothing was saved');
    await expect(approveBtn(card)).toBeEnabled();
  });

  test('a write whose body never ends releases the card and says Not confirmed, never Not saved', async ({ page }) => {
    await mockAgentsPage(page);
    const card = await openCard(page);
    await page.evaluate(() => { APV_AT_TIMEOUT_MS = 500; });   // eslint-disable-line no-undef
    await stallBodies(page, 'PATCH', `/${TABLES.tasks}/${ID}`);
    const r = await within8s(page.evaluate((id) => window.applyApprovalDecision(id, 'Approved as-is', false), ID));
    expect(r).toBe('failed');
    expect(await page.evaluate(() => window.__stalledBodies)).toBeGreaterThan(0);
    expect(await page.evaluate((id) => _apvSaving.has(id), ID)).toBe(false);   // eslint-disable-line no-undef
    const near = card.locator('[data-apv-near]');
    await expect(near).toContainText('Not confirmed');
    await expect(near).toContainText('it may have saved');
    await expect(near).not.toContainText('Not saved');
    await expect(page.locator('#toast')).not.toContainText('Not saved');
    await expect(approveBtn(card)).toBeEnabled();
  });
});
