// THE TASKS DRAWER'S APPROVE NEVER SAVES NOTHING IN SILENCE (finding 20261029-agent-dispatch-1129,
// approved build recV3WuRXXTPB0JE5; send-back 16 Dec 2026). The drawer carries its own copy of the
// verdict save (apvDecide). Invariants:
//   1. A task no longer on the page: a pop-up says nothing was saved, and nothing is written.
//   2. A write that never answers: the page gives up after its limit, says so, and the buttons come back.
//      It says "not confirmed", never "Could not save", because that write may have landed.
//   3. The limit covers the body (second review of PR 1121): a comment whose body never ends after the
//      write still lets the decision finish.
// Airtable is mocked, so this runs with no PAT. Names are invented (the repo is public).
const { test, expect } = require('@playwright/test');
const { stubExternalHosts, localTodayISO } = require('./helpers');

const PAGE = '/os/tasks/index.html';
const TASKS_TABLE = 'tblqB8b22hKBL4PF1';
const F = { name: 'fldgFjGBw6bTKJFCD', dueDate: 'fld7XP8w8kbxfETV4', status: 'fldx4qCw17UfrKpaN', agentOutput: 'fldzswp8fx6PqpLQ5' };
const ID = 'recPlainApprovalB';

async function mockAirtable(page, { holdPatch = false } = {}) {
  const patches = [];
  const held = [];
  await stubExternalHosts(page);
  await page.route('**/api.airtable.com/**', async (route) => {
    const url = route.request().url();
    const method = route.request().method();
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.includes('/comments')) return json(method === 'POST' ? { id: 'c1', text: '', createdTime: new Date().toISOString() } : { comments: [] });
    if (method === 'PATCH') {
      patches.push({ url, body: route.request().postData() });
      if (holdPatch) { held.push(route); return undefined; }   // never answered
      return json({ id: url.split('/').pop().split('?')[0], fields: {} });
    }
    if (url.includes(TASKS_TABLE)) {
      return json({ records: [{ id: ID, createdTime: new Date().toISOString(), fields: {
        [F.name]: 'Reply to the Example Road tenant', [F.status]: 'Approval', [F.dueDate]: localTodayISO(),
        [F.agentOutput]: 'Draft: thanks, we will confirm.',
      } }] });
    }
    return json({ records: [] });
  });
  await page.addInitScript(() => {
    localStorage.setItem('_dlr_pat', 'pat_test_mock_token_for_playwright');
    localStorage.setItem('_task_user', JSON.stringify({ key: 'kevin', name: 'Kevin Brittain', email: 'kevinbrittain@gmail.com' }));
  });
  return { patches, held };
}

async function waitForTask(page) {
  await page.waitForFunction((id) => typeof allTasks !== 'undefined' && allTasks.some((t) => t.id === id), ID, { timeout: 20000 });
}

test.describe('Tasks drawer: an Approve that saves nothing says so', () => {
  test('a task no longer on the page says nothing was saved, and writes nothing', async ({ page }) => {
    const { patches } = await mockAirtable(page);
    await page.goto(PAGE);
    await waitForTask(page);
    await page.evaluate(() => apvDecide('recNotOnThisPage', 'Approved as-is', false));   // eslint-disable-line no-undef
    await expect(page.locator('#toast')).toContainText('no longer on this page, so nothing was saved');
    expect(patches).toHaveLength(0);
  });

  test('a write that never answers gives up, says so, and gives the buttons back', async ({ page }) => {
    const { held } = await mockAirtable(page, { holdPatch: true });
    await page.goto(PAGE);
    await waitForTask(page);
    await page.evaluate(() => { TASKS_AT_TIMEOUT_MS = 500; });   // eslint-disable-line no-undef
    // A stand-in button, as the drawer draws them, so the release can be seen.
    await page.evaluate(() => { const b = document.createElement('button'); b.setAttribute('data-apv-btn', ''); b.id = 'apvTestBtn'; document.body.appendChild(b); });
    const done = page.evaluate((id) => apvDecide(id, 'Approved as-is', false), ID);   // eslint-disable-line no-undef
    await expect.poll(() => held.length, { timeout: 8000 }).toBeGreaterThan(0);
    await done;
    await expect(page.locator('#toast')).toContainText('did not answer');
    await expect(page.locator('#toast')).toContainText('not confirmed');
    await expect(page.locator('#toast')).not.toContainText('Could not save');
    await expect(page.locator('#apvTestBtn')).toBeEnabled();
  });

  test('a comment whose body never ends after the write still lets the decision finish', async ({ page }) => {
    const { patches } = await mockAirtable(page);
    await page.goto(PAGE);
    await waitForTask(page);
    await page.evaluate(() => {
      TASKS_AT_TIMEOUT_MS = 500;   // eslint-disable-line no-undef
      const real = window.fetch;
      window.__stalledBodies = 0;
      window.fetch = function (url, init) {
        if (!String(url).includes('/comments') || ((init && init.method) || 'GET') !== 'POST') return real.apply(this, arguments);
        window.__stalledBodies++;
        const signal = init && init.signal;
        const body = new ReadableStream({ start(c) {
          c.enqueue(new TextEncoder().encode('{"id":'));
          if (signal) signal.addEventListener('abort', () => c.error(new DOMException('The operation was aborted.', 'AbortError')));
        } });
        return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }));
      };
    });
    // Before the limit covered the body, postComment's r.json() waited for ever and the decision never ended.
    const r = await Promise.race([
      page.evaluate((id) => apvDecide(id, 'Approved as-is', false).then(() => 'done'), ID),   // eslint-disable-line no-undef
      new Promise((res) => setTimeout(() => res('still saving'), 8000)),
    ]);
    expect(r).toBe('done');
    expect(await page.evaluate(() => window.__stalledBodies)).toBeGreaterThan(0);
    expect(patches).toHaveLength(1);
  });
});
