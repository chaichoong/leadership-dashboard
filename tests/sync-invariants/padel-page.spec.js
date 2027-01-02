// THE PADEL PAGE SHOWS THE TRUTH (workers/padel/public/index.html, 27 Oct 2026).
//
// THE INVARIANT: after every reply, what the page shows = the server's truth in that reply + the
// changes not yet sent. A save sends CHANGES ("add these hours, remove those"), never the whole
// list. A failed save is never put back: the page reads the truth again, and the person sees
// what is really saved. Only the save that started alone may clear the back-off, and a late
// answer for a dropped save changes nothing.
//
// Every save goes with keepalive, so a save on its way survives the page being hidden or closed
// and is never sent twice. Hiding or closing the page sends the unsent changes at once.
//
// The cases:
//   1. Two ticks survive a reload (they reached the server).
//   2. A tap while a save is in flight is not lost: one save at a time.
//   3. Tap then untap before the save cancels out: nothing is sent.
//   4. Hiding the page sends the unsent changes at once, alongside a save in flight.
//   5. A save refused with 429 shows the truth (not ticked); a new tap waits out the 429's 10 s.
//   6. A save that fails after a hide-send never brings back the hour the hide-send removed.
//   7. A removed person's unsaved changes are dropped, never sent as the next person's.
//   8. A removed person's save answering 404 shows the name list.
//   9. Untick an hour while its save is out, and that save fails: server and page agree.
//  10. During a back-off, "Save now", the page shown again and switching person all wait.
//  11. A save applied on the server but answered 500, untapped inside the back-off: they agree.
//  12. Tick, untick before the save answers, close the tab: the server ends unticked, two bodies.
//  13. A removed person's slow 404 arriving after the next person started saving does not unlock
//      the next person's saves.
//  14. With the network down: tick, hide inside the debounce, show: unticked plus the toast; a
//      retap saves when the network is back.
//  15. Tap A, hide (A sent), show, tap B, hide and close: the server ends with A and B.
//  16. A save whose reply is older than a Check-now reply still ends with the truth shown.
//  17. A hide-send that fails with the page still open shows the truth and the toast.
//  18. A hide-send reply older than a newer write's reply still ends with the truth shown.
//  19. Every failed save that carried a change shows the toast, not only the first in a row.
//  20. Two overlapping saves (a hide-send during a save in flight): the truth is read again once
//      the last of them lands.
//  21. The day strip shows 14 days; a St Ives day beyond its booking window reads "not open yet".
//  22. No code (Kevin, 27 Oct 2026): the bare address opens straight to the name list with no
//      header sent, and an old #k= link still opens, with the code dropped from the address bar
//      and from this phone's memory.
//
// The page is the real file served by the suite's static server; /api/** is mocked by an
// in-memory store that applies the page's changes, and its state is built by the Worker's own
// computeState, so the page reads the shape the live Worker sends.

const { test, expect } = require('@playwright/test');
const { computeState, londonDates, assembleAvailability } = require('../../workers/padel/padel.js');

const PAGE = '/workers/padel/public/index.html';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// voteDelayMs: a number, or a function of the request number (0, 1, ...).
// voteStatuses: one per request in order; 'applied-500' applies the change and then answers 500.
// The phone key the mock Worker accepts (Kevin's phone, 30 Oct 2026): a request carrying it gets admin: true.
const ADMIN_KEY = 'test-admin-key-0123456789abcdef';
async function mockPadel(page, { voteDelayMs = 0, voteStatuses = [], siClosedFrom = null, siFree = null, readyAt = null, crowdAt = null, booked = [], earlier = [], setup = null, levels = { players: [], scores: [] }, matchdaySeq = [], boards = null } = {}) {
  const person = { id: 1, name: 'Test Ann', venues: ['si', 'pdl', 'pp'], savedAt: null };
  const other = { id: 2, name: 'Test Bob', venues: ['si', 'pdl', 'pp'], savedAt: null };
  // readyAt 'HH': two more people, and Bob, Cat and Dan already on tomorrow at that hour, so
  // Ann's tick makes four (the Worker's ALERT_AT) and the day turns ready.
  // crowdAt 'HH': six more people, and all eight (Ann too) on tomorrow at that hour: a second court's crowd.
  const PEOPLE = ['Test Cat', 'Test Dan', 'Test Eve', 'Test Fay', 'Test Gus', 'Test Hal'].map((name, i) => ({ id: i + 3, name, venues: ['si', 'pdl', 'pp'], savedAt: null }));
  const extras = crowdAt ? PEOPLE : readyAt ? PEOPLE.slice(0, 2) : [];
  const store = { boards: structuredClone(boards), boardsCalls: 0, matchday: {}, matchdaySeq: structuredClone(matchdaySeq), matchdayBodies: [], levels: structuredClone(levels), levelBodies: [], scoreBodies: [], feedbackBodies: [], votes: new Map(), booked: booked.map((b) => ({ ...b })), bookedBodies: [], adminBodies: [], realNames: new Map(), added: [], headers: [], bodies: [], times: [], stateTimes: [], replyTimes: [], answered: 0, inflight: 0, maxInflight: 0, inflightBy: {}, maxInflightBy: {} };
  if (readyAt) {
    const slot = `${londonDates(Date.now())[1]}|${readyAt}`;
    for (const pid of [2, 3, 4]) store.votes.set(`${pid}|${slot}`, { person_id: pid, slot });
  }
  if (crowdAt) {
    const slot = `${londonDates(Date.now())[1]}|${crowdAt}`;
    for (const pid of [1, 2, 3, 4, 5, 6, 7, 8]) store.votes.set(`${pid}|${slot}`, { person_id: pid, slot });
  }
  store.removePerson = () => { store.gone = true; };
  store.removedIds = new Set();                     // Kevin's phone's Remove (28 Nov 2026), as the Worker keeps it
  // The hours a person has ticked on the server (votes are keyed by person and hour).
  store.ticks = (pid = 1) => [...store.votes.values()].filter((v) => v.person_id === pid).map((v) => v.slot).sort();
  const state = () => {
    const now = Date.now();
    const at = new Date(now).toISOString();
    // siClosedFrom: St Ives open before that date number, "not open yet" from it. An open day has
    // no court free unless siFree gives its starts ({ 'HH:MM': { courts, min } }, the Worker's shape).
    const si = {};
    if (siClosedFrom !== null) londonDates(now).forEach((d, i) => { si[d] = i >= siClosedFrom ? { status: 'closed' } : { status: 'ok', starts: siFree || {} }; });
    const availability = assembleAvailability(
      { readAt: at, goodAt: { si: at, pdl: at }, venues: { si, pdl: {} } },
      { fetchedAt: at, goodAt: at, days: {} },
    );
    const named = (p) => (store.realNames.has(p.id) ? { ...p, realName: store.realNames.get(p.id) } : p);
    const everyone = (store.gone ? [other, ...extras] : [person, other, ...extras]).concat(store.added).map(named);
    const onList = everyone.filter((p) => !store.removedIds.has(p.id));
    const gone = everyone.filter((p) => store.removedIds.has(p.id)).map((p) => ({ id: p.id, name: p.realName || p.name }));
    return { ...computeState({ people: onList, votes: [...store.votes.values()], booked: store.booked, availability, dates: londonDates(now), nowMs: now }), gone, earlier, levels: store.levels, matchday: store.matchday };
  };
  const reply = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (store.offline) return route.abort('internetdisconnected');      // no signal at all
    // The league boards (28 Nov 2026): read once when the page opens and after a result. Answered before the
    // request log below, so the save-ordering tests count exactly what they did before.
    if (path === '/api/boards') {
      store.boardsCalls++;
      const today = londonDates(Date.now())[0];
      const empty = (month) => ({ month, climbers: [], kings: [], wins: [], partners: [], giants: [], turnedUp: [] });
      return reply(route, 200, store.boards || { ok: true, today, months: [empty(today.slice(0, 7)), empty('2000-01')] });
    }
    store.headers.push(req.headers());
    const admin = req.headers()['x-admin-key'] === ADMIN_KEY;
    // The robot's setup check rides only on Kevin's phone's replies, as the Worker sends it (27 Nov 2026).
    if (path === '/api/state') { store.stateTimes.push(Date.now()); return reply(route, 200, { ...state(), admin, ...(admin ? { setup } : {}) }); }
    if (path === '/api/refresh') return reply(route, 200, { ...state(), refreshed: false, admin });
    if (path === '/api/admin') {                                         // the Worker's admin route, as far as the page uses it
      if (!admin) return reply(route, 401, { error: "Only Kevin's phone can do that" });
      const body = req.postDataJSON();
      store.adminBodies.push(body);
      if (body.action === 'name') { if (body.real_name) store.realNames.set(body.id, body.real_name); else store.realNames.delete(body.id); }
      if (body.action === 'paid') Object.assign(store.booked.find((b) => b.slot === body.slot), { price_pence: Math.round(body.price * 100), players: JSON.stringify(body.players), paid_at: new Date().toISOString() });
      if (body.action === 'retry') { const e = earlier.find((x) => x.slot === body.slot); if (e) e.paid[body.step] = { state: null, at: null, note: null }; }
      if (body.action === 'remove') store.removedIds.add(body.id);
      if (body.action === 'restore') store.removedIds.delete(body.id);
      return reply(route, 200, { ...state(), admin: true, setup });
    }
    // Stage 2 (27 Nov 2026): the level, score and feedback saves, as far as the page uses them.
    if (path === '/api/level') {
      const body = req.postDataJSON();
      store.levelBodies.push(body);
      const row = store.levels.players.find((x) => x.id === body.person_id);
      if (row) row.level = Number(body.level); else store.levels.players.push({ id: body.person_id, level: Number(body.level), matches: 0, reliability: 0, last: null });
      return reply(route, 200, { ...state(), admin });
    }
    if (path === '/api/score') {
      const body = req.postDataJSON();
      store.scoreBodies.push(body);
      const game = !!body.points;                                       // a single game (8 Dec 2026): its points, no feedback
      store.levels.scores.unshift({ id: 900 + store.scoreBodies.length, on: body.played_on, a: body.team_a, b: body.team_b, sets: game ? [body.points] : body.sets, rated: body.rated, kind: body.kind || 'match', winner: 'a', finished: true, changes: {}, feedback: {}, enteredBy: body.entered_by, feedbackOpen: !game && body.rated && body.team_a.length === 2, voted: [] });   // singles: no feedback
      return reply(route, 200, { ...state(), admin });
    }
    if (path === '/api/matchday') {                                      // Stage 3: each POST shows the next state the test lined up
      store.matchdayBodies.push(req.postDataJSON());
      if (store.matchdaySeq.length) store.matchday = store.matchdaySeq.shift();
      return reply(route, 200, { ...state(), admin });
    }
    if (path === '/api/feedback') {
      const body = req.postDataJSON();
      store.feedbackBodies.push(body);
      const sc = store.levels.scores.find((x) => x.id === body.match_id);
      if (sc) sc.voted.push(body.from_id);
      return reply(route, 200, { ...state(), admin });
    }
    if (path === '/api/person') {                                        // adding a player by name
      const body = req.postDataJSON();
      const p = { id: 100 + store.added.length, name: body.name, venues: ['si', 'pdl', 'pp', 'cu', 'tr'], savedAt: null };
      store.added.push(p);
      return reply(route, 200, p);
    }
    if (path === '/api/booked') {                                        // the Worker's rule: a detail left out keeps its stored value
      const body = req.postDataJSON();
      store.bookedBodies.push(body);
      if (body.price !== undefined && !admin) return reply(route, 403, { error: "The price goes in on Kevin's phone" });   // refused before anything changes
      const was = store.booked.find((b) => b.slot === body.slot) || {};
      store.booked = store.booked.filter((b) => b.slot !== body.slot);
      const paid = body.price !== undefined ? { price_pence: Math.round(body.price * 100), players: JSON.stringify(body.players), paid_at: new Date().toISOString() } : {};
      if (body.booked === true) store.booked.push({ slot: body.slot, person_id: body.person_id, venue: body.venue, start: body.start ?? was.start ?? null, minutes: body.minutes ?? was.minutes ?? null, courts: body.courts ?? was.courts ?? 1, ...paid });
      return reply(route, 200, { ...state(), admin });
    }
    if (path === '/api/vote') {
      const body = req.postDataJSON();
      const i = store.bodies.length;
      store.bodies.push(body);
      store.times.push(Date.now());
      const status = voteStatuses[i];
      const pid = body.person_id;
      store.inflight++;
      store.inflightBy[pid] = (store.inflightBy[pid] || 0) + 1;
      store.maxInflight = Math.max(store.maxInflight, store.inflight);
      store.maxInflightBy[pid] = Math.max(store.maxInflightBy[pid] || 0, store.inflightBy[pid]);
      const delay = typeof voteDelayMs === 'function' ? voteDelayMs(i) : voteDelayMs;
      if (delay) await sleep(delay);
      store.inflight--;
      store.inflightBy[pid]--;
      store.answered++;
      store.replyTimes.push(Date.now());
      if (store.gone && pid === 1) return reply(route, 404, { error: 'No such person' });
      const apply = () => {
        for (const slot of body.add || []) store.votes.set(`${pid}|${slot}`, { person_id: pid, slot });
        for (const slot of body.remove || []) store.votes.delete(`${pid}|${slot}`);
      };
      if (status === 'applied-500') { apply(); return reply(route, 500, { error: 'boom after the write' }); }
      if (status && status !== 200) return reply(route, status, { error: status === 429 ? 'slow down' : 'boom' });
      apply();
      return reply(route, 200, { ...state(), admin });
    }
    return reply(route, 404, { error: 'Not found' });
  });
  return store;
}

async function openAsTestAnn(page) {
  await page.addInitScript(() => { localStorage.setItem('padel.person', '1'); });
  await page.goto(PAGE);
  const tomorrow = londonDates(Date.now())[1];
  await page.locator(`[data-day="${tomorrow}"]`).click();
  return tomorrow;
}
const tap = (page, slot) => page.locator(`[data-slot="${slot}"]`).click();
const pressed = (page, slot) => page.locator(`[data-slot="${slot}"]`).getAttribute('aria-pressed');
const hide = (page) => page.evaluate(() => {
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
});
const close = (page) => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
const show = (page) => page.evaluate(() => { delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); });
// Server and page agree on an hour: ticked on both, or on neither.
async function agree(page, store, slot) {
  expect(await pressed(page, slot)).toBe(String(store.ticks().includes(slot)));
}

test.describe('padel page: shown = server truth + unsent changes', () => {
  test('two ticks survive a reload', async ({ page }) => {
    const store = await mockPadel(page);
    const day = await openAsTestAnn(page);
    await tap(page, `${day}|19`);
    await tap(page, `${day}|20`);
    await expect.poll(() => store.ticks()).toEqual([`${day}|19`, `${day}|20`]);
    await page.reload();
    await page.locator(`[data-day="${day}"]`).click();
    expect(await pressed(page, `${day}|19`)).toBe('true');
    expect(await pressed(page, `${day}|20`)).toBe('true');
  });

  test('a tap while a save is in flight ends with both ticks on the server, one save at a time', async ({ page }) => {
    const store = await mockPadel(page, { voteDelayMs: 1500 });
    const day = await openAsTestAnn(page);
    await tap(page, `${day}|19`);
    await expect.poll(() => store.inflight, { timeout: 3000 }).toBe(1);   // the 19:00 save is out
    await tap(page, `${day}|20`);
    await expect.poll(() => store.ticks(), { timeout: 10000 }).toEqual([`${day}|19`, `${day}|20`]);
    expect(store.maxInflight).toBe(1);
    expect(store.bodies.map((b) => [b.add, b.remove])).toEqual([[[`${day}|19`], []], [[`${day}|20`], []]]);
    expect(await pressed(page, `${day}|19`)).toBe('true');
    expect(await pressed(page, `${day}|20`)).toBe('true');
  });

  test('tap then untap before the save cancels out: nothing is sent', async ({ page }) => {
    const store = await mockPadel(page);
    const day = await openAsTestAnn(page);
    await tap(page, `${day}|19`);
    await tap(page, `${day}|19`);
    await sleep(1500);
    expect(store.bodies).toEqual([]);
  });

  test('hiding the page sends the unsent changes at once, alongside a save in flight', async ({ page }) => {
    const store = await mockPadel(page, { voteDelayMs: 1500 });
    const day = await openAsTestAnn(page);
    await tap(page, `${day}|19`);
    await expect.poll(() => store.inflight, { timeout: 3000 }).toBe(1);   // the 19:00 save is out
    await tap(page, `${day}|20`);
    const before = store.bodies.length;
    await hide(page);
    // 20:00 goes straight away; 19:00 is not sent again (its own save survives with keepalive).
    await expect.poll(() => store.bodies.length, { timeout: 600 }).toBe(before + 1);
    expect(store.bodies[before]).toMatchObject({ add: [`${day}|20`], remove: [] });
    await expect.poll(() => store.ticks(), { timeout: 5000 }).toEqual([`${day}|19`, `${day}|20`]);
    expect(store.bodies).toHaveLength(2);

    // pagehide (the tab closing) sends too.
    await page.evaluate(() => { delete document.visibilityState; });
    await tap(page, `${day}|21`);
    const n = store.bodies.length;
    await close(page);
    await expect.poll(() => store.bodies.length, { timeout: 600 }).toBe(n + 1);
    expect(store.bodies[n].add).toEqual([`${day}|21`]);
  });

  test('a save refused with 429 shows the truth; a new tap waits out the 429\'s 10 s', async ({ page }) => {
    test.setTimeout(45000);
    const store = await mockPadel(page, { voteStatuses: [429] });
    const day = await openAsTestAnn(page);
    await tap(page, `${day}|19`);
    await expect.poll(() => store.bodies.length, { timeout: 3000 }).toBe(1);
    await expect.poll(() => pressed(page, `${day}|19`), { timeout: 3000 }).toBe('false');   // not saved: shown as not saved
    await tap(page, `${day}|19`);
    await expect.poll(() => store.ticks().includes(`${day}|19`), { timeout: 20000 }).toBe(true);
    expect(store.bodies).toHaveLength(2);
    expect(store.times[1] - store.times[0]).toBeGreaterThanOrEqual(9500);
  });

  test('a save that fails after a hide-send never brings back the hour the hide-send removed', async ({ page }) => {
    const store = await mockPadel(page, { voteDelayMs: 1500, voteStatuses: [500] });
    const day = await openAsTestAnn(page);
    await tap(page, `${day}|19`);
    await expect.poll(() => store.inflight, { timeout: 3000 }).toBe(1);   // the add is out
    await tap(page, `${day}|19`);                                          // untick while it is out
    await hide(page);                                                      // the remove goes now
    await expect.poll(() => store.bodies.length, { timeout: 600 }).toBe(2);
    expect(store.bodies[1]).toMatchObject({ add: [], remove: [`${day}|19`] });
    await sleep(8000);
    expect(store.ticks().includes(`${day}|19`)).toBe(false);
    expect(store.bodies.slice(2).some((b) => (b.add || []).includes(`${day}|19`))).toBe(false);
    await agree(page, store, `${day}|19`);
  });

  test('a person removed from the list loses their unsaved changes; they are never sent, not even as the next person', async ({ page }) => {
    const store = await mockPadel(page);
    const day = await openAsTestAnn(page);
    await tap(page, `${day}|19`);
    store.removePerson();
    await page.evaluate(() => document.getElementById('retry').click());   // the page reads the state again
    await expect(page.locator('#pick')).toBeVisible();
    await page.locator('[data-person="2"]').click();                      // someone else picks their name
    await page.locator(`[data-day="${day}"]`).click();
    expect(await pressed(page, `${day}|19`)).toBe('false');
    await tap(page, `${day}|20`);
    await expect.poll(() => store.bodies.length, { timeout: 3000 }).toBe(1);
    expect(store.bodies[0]).toEqual({ person_id: 2, add: [`${day}|20`], remove: [] });
    expect(store.ticks(2)).toEqual([`${day}|20`]);
    expect(store.ticks(1)).toEqual([]);
  });

  test('a removed person\'s failing save (404) shows the name list instead of "check your signal"', async ({ page }) => {
    const store = await mockPadel(page);
    const day = await openAsTestAnn(page);
    store.removePerson();
    await tap(page, `${day}|19`);
    await expect(page.locator('#pick')).toBeVisible({ timeout: 4000 });
    expect(await page.locator('#unsaved').isHidden()).toBe(true);
    expect(store.bodies).toHaveLength(1);
    expect(store.ticks(1)).toEqual([]);
  });

  test('untick an hour while its save is out, and that save fails: server and page agree', async ({ page }) => {
    const store = await mockPadel(page, { voteDelayMs: 1500, voteStatuses: [500] });
    const day = await openAsTestAnn(page);
    const A = `${day}|19`;
    await tap(page, A);
    await expect.poll(() => store.inflight, { timeout: 3000 }).toBe(1);
    await hide(page);                                                          // nothing unsent: nothing sent
    await show(page);
    await tap(page, A);                                                        // untick: an explicit remove, unsent
    expect(await pressed(page, A)).toBe('false');
    await sleep(10000);                                                        // the failure, the 5 s retry, its reply
    expect(store.ticks()).toEqual([]);
    await agree(page, store, A);
  });

  test('during a back-off, "Save now", the page shown again and switching person all wait', async ({ page }) => {
    test.setTimeout(45000);
    const store = await mockPadel(page, { voteStatuses: [429] });
    const day = await openAsTestAnn(page);
    await tap(page, `${day}|19`);
    await expect.poll(() => store.bodies.length, { timeout: 3000 }).toBe(1);   // refused with 429: 10 s back-off
    await expect.poll(() => pressed(page, `${day}|19`), { timeout: 3000 }).toBe('false');
    await tap(page, `${day}|19`);                                               // tapped again: unsent, waiting
    await page.evaluate(() => document.getElementById('save-now').click());    // "Save now"
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));   // the page shown again
    await page.locator('#switch').click();                                      // switching person
    await sleep(2000);
    expect(store.bodies).toHaveLength(1);                                       // none of them went early
    await expect(page.locator('#who-name')).toHaveText('Test Ann');            // the switch waited
    await expect.poll(() => store.ticks(), { timeout: 15000 }).toEqual([`${day}|19`]);
    expect(store.times[1] - store.times[0]).toBeGreaterThanOrEqual(9500);
  });

  test('finding 1: a save applied on the server but answered 500, untapped inside the back-off: server and page agree', async ({ page }) => {
    test.setTimeout(45000);
    const store = await mockPadel(page, { voteStatuses: ['applied-500'] });
    const day = await openAsTestAnn(page);
    const A = `${day}|19`;
    await tap(page, A);
    await expect.poll(() => store.bodies.length, { timeout: 3000 }).toBe(1);
    // The failure is not put back: the page reads the truth, and the server did apply it.
    await expect.poll(() => pressed(page, A), { timeout: 3000 }).toBe('true');
    await agree(page, store, A);
    await tap(page, A);                                                        // untick inside the 5 s back-off
    expect(await pressed(page, A)).toBe('false');
    await expect.poll(() => store.bodies.length, { timeout: 10000 }).toBe(2);
    expect(store.bodies[1]).toMatchObject({ add: [], remove: [A] });
    expect(store.times[1] - store.times[0]).toBeGreaterThanOrEqual(4500);
    await sleep(500);
    expect(store.ticks()).toEqual([]);
    await agree(page, store, A);
  });

  test('tick, untick before the save answers, close the tab: the server ends unticked, two bodies at most', async ({ page }) => {
    const store = await mockPadel(page, { voteDelayMs: 1500 });
    const day = await openAsTestAnn(page);
    const A = `${day}|19`;
    await tap(page, A);
    await expect.poll(() => store.inflight, { timeout: 3000 }).toBe(1);       // the add is out (keepalive)
    await tap(page, A);                                                        // untick before it answers
    await hide(page);
    await close(page);
    await expect.poll(() => store.inflight, { timeout: 5000 }).toBe(0);
    await sleep(500);
    expect(store.ticks()).toEqual([]);
    expect(store.bodies).toEqual([{ person_id: 1, add: [A], remove: [] }, { person_id: 1, add: [], remove: [A] }]);
  });

  test('finding 6: a removed person\'s slow 404 arriving after the next person started saving does not unlock their saves', async ({ page }) => {
    test.setTimeout(45000);
    // Test Ann's save (request 0) answers in 3 s, Test Bob's first save (request 1) in 6 s.
    const store = await mockPadel(page, { voteDelayMs: (i) => (i === 0 ? 3000 : i === 1 ? 6000 : 0) });
    const day = await openAsTestAnn(page);
    await tap(page, `${day}|19`);
    await expect.poll(() => store.inflight, { timeout: 3000 }).toBe(1);       // Test Ann's save is out (it will 404)
    store.removePerson();
    await page.evaluate(() => document.getElementById('retry').click());
    await expect(page.locator('#pick')).toBeVisible();
    await page.locator('[data-person="2"]').click();
    await page.locator(`[data-day="${day}"]`).click();
    await tap(page, `${day}|20`);
    await expect.poll(() => store.inflightBy[2] || 0, { timeout: 3000 }).toBe(1);   // Test Bob's save is out
    await expect.poll(() => store.answered, { timeout: 6000 }).toBe(1);       // Test Ann's 404 has landed
    expect(store.inflightBy[2]).toBe(1);                                       // inside Test Bob's save
    await tap(page, `${day}|21`);                                              // must wait behind Bob's save
    await expect.poll(() => store.ticks(2), { timeout: 15000 }).toEqual([`${day}|20`, `${day}|21`]);
    expect(store.maxInflightBy[2]).toBe(1);
    expect(store.ticks(1)).toEqual([]);
  });

  test('with the network down: tick, hide inside the debounce, show: unticked plus the toast; a retap saves when it is back', async ({ page }) => {
    test.setTimeout(45000);
    const store = await mockPadel(page);
    const day = await openAsTestAnn(page);
    const A = `${day}|19`;
    await page.evaluate(() => {
      window.__toasts = [];
      const t = document.getElementById('toast');
      new MutationObserver(() => { if (!t.hidden) window.__toasts.push(t.textContent); }).observe(t, { attributes: true, childList: true, subtree: true, characterData: true });
    });
    store.offline = true;
    await tap(page, A);
    await hide(page);                                                          // inside the 800 ms timer
    await show(page);
    await expect.poll(() => pressed(page, A), { timeout: 3000 }).toBe('false');   // the last known truth
    expect(await page.evaluate(() => window.__toasts)).toContain("Couldn't save. The page shows what is saved; tap again to change it.");
    expect(store.ticks()).toEqual([]);
    store.offline = false;
    await tap(page, A);
    await expect.poll(() => store.ticks(), { timeout: 10000 }).toEqual([A]);  // after the 5 s back-off
    expect(await pressed(page, A)).toBe('true');
  });

  test('tap A, hide (A sent), show, tap B, hide and close: the server ends with A and B', async ({ page }) => {
    const store = await mockPadel(page, { voteDelayMs: (i) => (i === 0 ? 5000 : 0) });
    const day = await openAsTestAnn(page);
    const A = `${day}|19`;
    const B = `${day}|20`;
    await tap(page, A);
    await hide(page);                                                          // A goes now, slow
    await expect.poll(() => store.bodies.length, { timeout: 600 }).toBe(1);
    await show(page);
    await tap(page, B);
    await hide(page);                                                          // B goes now, alongside A
    await close(page);
    await expect.poll(() => store.bodies.length, { timeout: 600 }).toBe(2);
    expect(store.bodies[1]).toMatchObject({ add: [B], remove: [] });
    await expect.poll(() => store.ticks(), { timeout: 8000 }).toEqual([A, B]);
    expect(store.bodies).toHaveLength(2);
  });

  test('a save whose reply is older than a Check-now reply still ends with the truth shown', async ({ page }) => {
    const store = await mockPadel(page, { voteDelayMs: 2000 });
    const day = await openAsTestAnn(page);
    const A = `${day}|19`;
    await tap(page, A);
    await expect.poll(() => store.inflight, { timeout: 3000 }).toBe(1);       // the save is out, slow
    await page.locator('#check-now').click();                                  // a newer reply, taken before the save landed
    await expect.poll(() => store.ticks(), { timeout: 5000 }).toEqual([A]);
    await expect.poll(() => pressed(page, A), { timeout: 3000 }).toBe('true'); // the truth, read again
  });

  test('a hide-send that fails with the page still open shows the truth and the toast', async ({ page }) => {
    const store = await mockPadel(page, { voteStatuses: [500] });
    const day = await openAsTestAnn(page);
    const A = `${day}|19`;
    await page.evaluate(() => {
      window.__toasts = [];
      const t = document.getElementById('toast');
      new MutationObserver(() => { if (!t.hidden) window.__toasts.push(t.textContent); }).observe(t, { attributes: true, childList: true, subtree: true, characterData: true });
    });
    await tap(page, A);
    await hide(page);                                                          // sent now, refused with 500
    await show(page);
    await expect.poll(() => pressed(page, A), { timeout: 3000 }).toBe('false');
    expect(await page.evaluate(() => window.__toasts)).toContain("Couldn't save. The page shows what is saved; tap again to change it.");
    expect(store.ticks()).toEqual([]);
    await agree(page, store, A);
  });

  test('a hide-send reply older than a newer write reply still ends with the truth shown', async ({ page }) => {
    const store = await mockPadel(page, { voteDelayMs: (i) => (i === 0 ? 3000 : 0) });
    const day = await openAsTestAnn(page);
    const A = `${day}|19`;
    await tap(page, A);
    await hide(page);                                                          // A goes now, slow
    await expect.poll(() => store.bodies.length, { timeout: 600 }).toBe(1);
    await show(page);
    await page.locator('#check-now').click();                                  // a newer write reply, taken before A landed
    await expect.poll(() => store.ticks(), { timeout: 6000 }).toEqual([A]);
    await expect.poll(() => pressed(page, A), { timeout: 3000 }).toBe('true'); // the older reply lost: the truth was read
  });

  test('every failed save that carried a change shows the toast, not only the first in a row', async ({ page }) => {
    test.setTimeout(45000);
    const store = await mockPadel(page, { voteStatuses: [429, 429] });
    const day = await openAsTestAnn(page);
    const A = `${day}|19`;
    const B = `${day}|20`;
    await page.evaluate(() => {
      window.__toasts = [];
      const t = document.getElementById('toast');
      new MutationObserver(() => { if (!t.hidden) window.__toasts.push(t.textContent); }).observe(t, { attributes: true, childList: true, subtree: true, characterData: true });
    });
    await tap(page, A);
    await expect.poll(() => store.bodies.length, { timeout: 3000 }).toBe(1);   // refused: 429
    await expect.poll(() => pressed(page, A), { timeout: 3000 }).toBe('false');
    await sleep(5500);
    await page.evaluate(() => { window.__toasts = []; });
    await tap(page, B);
    await hide(page);                                                          // the hide-send, refused again
    await expect.poll(() => store.bodies.length, { timeout: 600 }).toBe(2);
    await show(page);
    await expect.poll(() => pressed(page, B), { timeout: 3000 }).toBe('false');
    expect(await page.evaluate(() => window.__toasts)).toContain("Couldn't save. The page shows what is saved; tap again to change it.");
    expect(store.ticks()).toEqual([]);
  });

  test('two overlapping saves: the truth is read again once the last of them lands', async ({ page }) => {
    // The save of A answers after 1 s; the hide-send of B, sent while A is out, after 2 s.
    const store = await mockPadel(page, { voteDelayMs: (i) => (i === 0 ? 1000 : 2000) });
    const day = await openAsTestAnn(page);
    const A = `${day}|19`;
    const B = `${day}|20`;
    await tap(page, A);
    await expect.poll(() => store.inflight, { timeout: 3000 }).toBe(1);
    await tap(page, B);
    await hide(page);
    await expect.poll(() => store.bodies.length, { timeout: 600 }).toBe(2);
    await expect.poll(() => store.answered, { timeout: 5000 }).toBe(2);
    const lastLanded = Math.max(...store.replyTimes);
    await expect.poll(() => store.stateTimes.some((t) => t >= lastLanded), { timeout: 3000 }).toBe(true);
    await show(page);
    expect(store.ticks()).toEqual([A, B]);
    expect(await pressed(page, A)).toBe('true');
    expect(await pressed(page, B)).toBe('true');
  });

  test('the day strip shows 14 days, and a St Ives day beyond its booking window reads "not open yet"', async ({ page }) => {
    await mockPadel(page, { siClosedFrom: 7 });
    await openAsTestAnn(page);
    const dates = londonDates(Date.now());
    expect(await page.locator('[data-day]').count()).toBe(14);
    expect(await page.locator('[data-day]').evaluateAll((b) => b.map((x) => x.dataset.day))).toEqual(dates);
    await page.locator(`[data-day="${dates[9]}"]`).click();                   // day 10
    await expect(page.locator('#day-note')).toContainText('St Ives: not open yet for this day.');
    const siChip = page.locator(`[data-slot="${dates[9]}|19"]`).locator('xpath=..').locator('.chip').first();
    await expect(siChip).toHaveClass(/striped/);
    await expect(siChip.locator('.sr')).toHaveText('St Ives: not open yet.');
    await page.locator(`[data-day="${dates[1]}"]`).click();                   // day 2: open, no court free
    const busyChip = page.locator(`[data-slot="${dates[1]}|19"]`).locator('xpath=..').locator('.chip').first();
    await expect(busyChip.locator('.sr')).toHaveText('St Ives: no court free.');
    await expect(busyChip).toHaveClass(/busy/);                                // red with a cross (Kevin, 27 Oct 2026)
    await expect(busyChip.locator('[aria-hidden]')).toHaveText('St Ives ✗');
  });

  test('chips are named by place, green with a tick when a court is free; the day strip shows the most people on one hour', async ({ page }) => {
    await mockPadel(page, { siClosedFrom: 7, siFree: { '19:00': { courts: 1, min: 60 } } });
    const tomorrow = await openAsTestAnn(page);
    const chips = page.locator(`[data-slot="${tomorrow}|19"]`).locator('xpath=..').locator('.chip');
    await expect(chips.locator('[aria-hidden]')).toHaveText(['St Ives ✓', /^Cambridge /, /^Huntingdon /, /^Cambridge Uni /, /^Trumpington /]);   // five venues since 30 Dec 2026
    await expect(chips.first()).toHaveClass(/free/);
    await expect(chips.first().locator('.sr')).toHaveText('St Ives: a court free at 19:00 (60 min).');
    await expect(page.locator(`[data-day="${tomorrow}"] small`)).toHaveText('');
    await page.locator(`[data-slot="${tomorrow}|19"]`).click();
    await expect(page.locator(`[data-day="${tomorrow}"] small`)).toHaveText('1 in');
    await expect(page.locator(`[data-day="${tomorrow}"]`)).toHaveAttribute('aria-label', /up to 1 on one hour$/);
  });

  test('four people on an hour with a court free: the day reads "4 in ✓" in green and the Ready panel shows', async ({ page }) => {
    await mockPadel(page, { siClosedFrom: 7, siFree: { '19:00': { courts: 1, min: 60 } }, readyAt: '19' });
    const tomorrow = await openAsTestAnn(page);
    const day = page.locator(`[data-day="${tomorrow}"]`);
    await expect(day.locator('small')).toHaveText('3 in');
    await expect(day).not.toHaveClass(/has-ready/);
    await expect(page.locator('#ready')).toBeHidden();
    await page.locator(`[data-slot="${tomorrow}|19"]`).click();
    await expect(day.locator('small')).toHaveText('4 in ✓');
    await expect(day).toHaveClass(/has-ready/);
    await expect(day).toHaveAttribute('aria-label', /up to 4 on one hour, ready to book$/);
    await expect(page.locator('#ready')).toContainText('Ready to book');
    await expect(page.locator('#ready')).toContainText('St Ives');
  });

  test('a booked day: one Booked line with its details, no Ready entry, "Booked ✓" on the day; a half-hour start names itself on the chip (Kevin, 29 Oct 2026)', async ({ page }) => {
    const tomorrow = londonDates(Date.now())[1];
    await mockPadel(page, { siClosedFrom: 7, siFree: { '19:30': { courts: 2, min: 60, max: 90 } }, readyAt: '19', booked: [{ slot: `${tomorrow}|19`, person_id: 2, venue: 'si', start: '19:30', minutes: 90, courts: 1 }] });
    await openAsTestAnn(page);
    const day = page.locator(`[data-day="${tomorrow}"]`);
    await expect(day.locator('small')).toHaveText('Booked ✓');
    await expect(day).toHaveClass(/has-booked/);
    await page.locator(`[data-slot="${tomorrow}|19"]`).click();      // four in now, but the day is booked: never ready
    await expect(day.locator('small')).toHaveText('Booked ✓');
    await expect(page.locator('#ready')).toBeHidden();
    const row = page.locator('#row-19');
    await expect(row.locator('.booked-line')).toContainText('Booked by Test Bob: St Ives 19:30, 90 min');
    await expect(row.locator('.chip').first().locator('[aria-hidden]')).toHaveText('St Ives ✓2 19:30');
    await expect(row.locator('.chip').first().locator('.sr')).toHaveText('St Ives: 2 courts free at 19:30 (60 to 90 min).');
    await expect(row.locator('[data-mark]')).toHaveCount(0);
  });

  test('the Booked picker: "Booked?" on an hour sends where, from when and for how long; Undo brings the hour back', async ({ page }) => {
    const store = await mockPadel(page, { siClosedFrom: 7, siFree: { '19:00': { courts: 1, min: 60, max: 120 }, '19:30': { courts: 1, min: 60, max: 90 } } });
    const tomorrow = await openAsTestAnn(page);
    const row = page.locator('#row-19');
    await row.locator('[data-mark]').click();
    await expect(row.locator('[data-book-form] select[name="venue"]')).toHaveValue('si');
    await expect(row.locator('[data-book-form] select[name="start"]')).toHaveValue('19:00');
    await expect(row.locator('[data-book-form] select[name="minutes"]')).toHaveValue('60');
    await expect(row.locator('[data-book-form] select[name="minutes"] option[value="120"]')).toHaveText('120 min (free)');
    await row.locator('[data-book-form] select[name="start"]').selectOption('19:30');
    await expect(row.locator('[data-book-form] select[name="minutes"] option[value="120"]')).toHaveText('120 min');   // 90 at most from 19:30
    await row.locator('[data-book-form] select[name="minutes"]').selectOption('90');
    await row.locator('[data-book-form] button[type="submit"]').click();
    await expect(row.locator('.booked-line')).toContainText('Booked by Test Ann: St Ives 19:30, 90 min');
    expect(store.bookedBodies).toEqual([{ slot: `${tomorrow}|19`, person_id: 1, venue: 'si', start: '19:30', minutes: 90, courts: 1, booked: true }]);
    await expect(page.locator(`[data-day="${tomorrow}"] small`)).toHaveText('Booked ✓');
    await row.locator('[data-unbook]').click();
    await expect(row.locator('.booked-line')).toHaveCount(0);
    await expect(row.locator('[data-mark]')).toHaveCount(1);
    await expect(page.locator(`[data-day="${tomorrow}"] small`)).toHaveText('');
  });

  // Kevin, 28 Nov 2026: "How do I book two courts on the app?" Two courts booked at once are recorded in one Save.
  test('the Booked picker takes 1 or 2 courts: "2 (2 free)" when two are free, and Save sends courts: 2', async ({ page }) => {
    const store = await mockPadel(page, { siClosedFrom: 7, siFree: { '19:00': { courts: 2, min: 60, max: 120 } } });
    const tomorrow = await openAsTestAnn(page);
    const row = page.locator('#row-19');
    await row.locator('[data-mark]').click();
    const courts = row.locator('[data-book-form] select[name="courts"]');
    await expect(courts).toHaveValue('1');
    await expect(courts.locator('option[value="2"]')).toHaveText('2 (2 free)');
    await courts.selectOption('2');
    await row.locator('[data-book-form] select[name="minutes"]').selectOption('90');      // another field changed: the choice holds
    await expect(courts).toHaveValue('2');
    await row.locator('[data-book-form] button[type="submit"]').click();
    await expect(row.locator('.booked-line')).toContainText('Booked by Test Ann: St Ives 19:00, 90 min, 2 courts');
    expect(store.bookedBodies).toEqual([{ slot: `${tomorrow}|19`, person_id: 1, venue: 'si', start: '19:00', minutes: 90, courts: 2, booked: true }]);
  });

  test('the Ready line\'s Booked button opens the picker in view, filled from that line', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    await mockPadel(page, { siClosedFrom: 7, siFree: { '19:00': { courts: 1, min: 60, max: 90 } }, readyAt: '19' });
    const tomorrow = await openAsTestAnn(page);
    await page.locator(`[data-slot="${tomorrow}|19"]`).click();
    await expect(page.locator('#ready')).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator('#ready [data-book-slot]').click();
    const form = page.locator('#row-19 [data-book-form]');
    await expect(form).toBeInViewport();
    await expect(form.locator('select[name="venue"]')).toHaveValue('si');
    await expect(form.locator('select[name="start"]')).toHaveValue('19:00');
    await expect(form.locator('select[name="minutes"]')).toHaveValue('60');
  });

  test('eight in and another court free: "Booked 2nd court" keeps the first booker and records two courts', async ({ page }) => {
    const tomorrow = londonDates(Date.now())[1];
    // Marked a minute ago; every mock read is "now", so the read is after the mark and its free court is another one.
    const markedAt = new Date(Date.now() - 60000).toISOString();
    const store = await mockPadel(page, { siClosedFrom: 7, siFree: { '19:00': { courts: 1, min: 60, max: 120 } }, crowdAt: '19', booked: [{ slot: `${tomorrow}|19`, person_id: 2, venue: 'si', start: '19:00', minutes: 60, courts: 1, created_at: markedAt }] });
    await openAsTestAnn(page);
    const row = page.locator('#row-19');
    await expect(row.locator('.second')).toContainText('Second court? 8 can play, and another court is free at St Ives 19:00 for 60 min.');
    await row.locator('[data-book-second]').click();
    await expect(row.locator('.booked-line')).toContainText('Booked by Test Bob: St Ives 19:00, 60 min, 2 courts');
    await expect(row.locator('.second')).toHaveCount(0);
    expect(store.bookedBodies).toEqual([{ slot: `${tomorrow}|19`, person_id: 2, venue: 'si', courts: 2, booked: true }]);
  });

  test('an open picker closes when someone else books that hour first, and never overwrites them', async ({ page }) => {
    const store = await mockPadel(page, { siClosedFrom: 7, siFree: { '19:00': { courts: 1, min: 60 } } });
    const tomorrow = await openAsTestAnn(page);
    const row = page.locator('#row-19');
    await row.locator('[data-mark]').click();
    await expect(row.locator('[data-book-form]')).toBeVisible();
    store.booked.push({ slot: `${tomorrow}|19`, person_id: 2, venue: 'pdl', start: '19:30', minutes: 90, courts: 1 });
    await page.locator('#check-now').click();
    await expect(row.locator('.booked-line')).toContainText('Booked by Test Bob: Cambridge 19:30, 90 min');
    await expect(row.locator('[data-book-form]')).toHaveCount(0);
    expect(store.bookedBodies).toEqual([]);
  });

  test.describe("Kevin's phone: People and Booked and paid (Kevin, 30 Oct 2026)", () => {
    const bookedRow = (tomorrow, extra = {}) => ({ slot: `${tomorrow}|19`, person_id: 2, venue: 'si', start: '19:00', minutes: 60, courts: 1, ...extra });
    test('a phone without the key sees no People screen and no Booked and paid button', async ({ page }) => {
      const tomorrow = londonDates(Date.now())[1];
      await mockPadel(page, { siClosedFrom: 7, siFree: { '19:00': { courts: 1, min: 60 } }, booked: [bookedRow(tomorrow)] });
      await openAsTestAnn(page);
      await expect(page.locator('#row-19 .booked-line')).toBeVisible();
      await expect(page.locator('#people-card')).toBeHidden();
      await expect(page.locator('[data-paid-open]')).toHaveCount(0);
    });

    // 5 Nov 2026: Kevin booked from his Home Screen icon, an app with its own storage that the #admin=
    // link (opened in Safari) never reached, so the price box never showed. Whoever booked now gets
    // Paste key; the key comes off the clipboard and is kept only if the Worker says it is the key.
    test('the app without the key: whoever booked sees Paste key; a wrong key is refused; the key opens Booked and paid and stays', async ({ page }) => {
      const tomorrow = londonDates(Date.now())[1];
      const store = await mockPadel(page, { siClosedFrom: 7, siFree: { '19:00': { courts: 1, min: 60 } }, booked: [bookedRow(tomorrow, { person_id: 1 })] });
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await page.addInitScript(() => { localStorage.setItem('padel.person', '1'); });
      await page.goto(PAGE);
      await page.locator(`[data-day="${tomorrow}"]`).click();
      const row = page.locator('#row-19');
      await expect(row.locator('[data-paid-open]')).toHaveCount(0);
      await page.evaluate(() => navigator.clipboard.writeText('not-the-key-0123456789'));
      await row.locator('[data-paste-key]').click();
      await expect(page.locator('#toast')).toHaveText("That key didn't work.");
      expect(await page.evaluate(() => localStorage.getItem('padel.admin'))).toBeNull();
      await expect(row.locator('[data-paid-open]')).toHaveCount(0);
      await expect(page.locator('#people-card')).toBeHidden();
      await page.locator('#check-now').click();                         // the refused key is not sent again
      await expect.poll(() => store.headers.length).toBeGreaterThan(0);
      expect(store.headers.at(-1)['x-admin-key']).toBeUndefined();
      // The key as it is sent (a #admin= link) works as well as the bare key.
      await page.evaluate((k) => navigator.clipboard.writeText('https://padel.runpreneur.org.uk/#admin=' + k), ADMIN_KEY);
      await row.locator('[data-paste-key]').click();
      await expect(row.locator('[data-paid-form]')).toBeVisible();        // the price box opens by itself (8 Nov 2026)
      await expect(page.locator('#people-card')).toBeVisible();
      await expect(row.locator('[data-paste-key]')).toHaveCount(0);
      expect(await page.evaluate(() => localStorage.getItem('padel.admin'))).toBe(ADMIN_KEY);
      await page.reload();                                                // kept: the next visit is Kevin's phone too
      await page.locator(`[data-day="${tomorrow}"]`).click();
      await expect(page.locator('#row-19 [data-paid-form]')).toBeVisible();
      expect(store.headers.at(-1)['x-admin-key']).toBe(ADMIN_KEY);
    });

    test('Kevin\'s app without the key when someone else booked: Paste key at the foot of the page', async ({ page }) => {
      const tomorrow = londonDates(Date.now())[1];
      await mockPadel(page, { siClosedFrom: 7, siFree: { '19:00': { courts: 1, min: 60 } }, booked: [bookedRow(tomorrow)] });   // Test Bob booked it
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await page.addInitScript(() => { localStorage.setItem('padel.person', '1'); });
      await page.goto(PAGE);
      await page.locator(`[data-day="${tomorrow}"]`).click();
      await expect(page.locator('#row-19 [data-paste-key]')).toHaveCount(0);
      await expect(page.locator('#key-line')).toBeVisible();
      await page.evaluate((k) => navigator.clipboard.writeText(k), ADMIN_KEY);
      await page.locator('#key-line [data-paste-key]').click();
      await expect(page.locator('#people-card')).toBeVisible();
      await expect(page.locator('#row-19 [data-paid-form]')).toBeVisible();
      await expect(page.locator('#key-line')).toBeHidden();
    });

    test('someone who did not book that game sees no Paste key', async ({ page }) => {
      const tomorrow = londonDates(Date.now())[1];
      await mockPadel(page, { siClosedFrom: 7, siFree: { '19:00': { courts: 1, min: 60 } }, booked: [bookedRow(tomorrow, { person_id: 1 })] });
      await page.addInitScript(() => { localStorage.setItem('padel.person', '2'); });   // Test Bob; Test Ann booked it
      await page.goto(PAGE);
      await page.locator(`[data-day="${tomorrow}"]`).click();
      await expect(page.locator('#row-19 .booked-line')).toBeVisible();
      await expect(page.locator('#row-19 [data-paste-key]')).toHaveCount(0);   // only the footer's, which every keyless phone has
    });

    test('a #admin= link keeps the key on this phone, drops it from the address bar, and opens the People screen; a real name replaces the nickname and its initials', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      await page.addInitScript(() => { localStorage.setItem('padel.person', '1'); });
      await page.goto(PAGE + '#admin=' + ADMIN_KEY);
      await expect(page.locator('#people-card')).toBeVisible();
      expect(new URL(page.url()).hash).toBe('');
      expect(await page.evaluate(() => localStorage.getItem('padel.admin'))).toBe(ADMIN_KEY);
      expect(store.headers.some((h) => h['x-admin-key'] === ADMIN_KEY)).toBe(true);
      await page.locator('[data-real-name="2"]').fill('Test Robin');
      await page.locator('[data-rename="2"]').click();
      await expect(page.locator('[data-real-name="2"]')).toHaveValue('Test Robin');   // redrawn from the reply, which carries the real name
      expect(store.adminBodies).toEqual([{ action: 'name', id: 2, real_name: 'Test Robin' }]);
      await page.locator(`[data-day="${londonDates(Date.now())[1]}"]`).click();
      await expect(page.locator('#row-19 .initials')).toContainText('TR');
      // Adding a player by hand.
      await page.locator('#add-player').fill('Test Carl');
      await page.locator('#add-player-form button').click();
      await expect(page.locator('#people-rows')).toContainText('Test Carl');
    });

    // 27 Nov 2026 (Kevin: adding players must not "cock up every time"): under each person, the robot's
    // setup check says ready, what is missing, or not checked; adding a player needs the full name.
    test('the People screen shows each player ready, missing something, or not checked, and Add needs a full name', async ({ page }) => {
      const at = new Date(Date.now() - 5 * 60000).toISOString();
      const setup = { at, people: {
        1: { state: 'ready', notes: [] },
        2: { state: 'missing', notes: ['not in the Padel WhatsApp group under that name', '<b>not bold</b>'] },
      } };
      const store = await mockPadel(page, { siClosedFrom: 7, setup });
      await page.addInitScript((k) => { localStorage.setItem('padel.person', '1'); localStorage.setItem('padel.admin', k); }, ADMIN_KEY);
      await page.goto(PAGE);
      await expect(page.locator('#people-card')).toBeVisible();
      const when = new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
      await expect(page.locator('#setup-line')).toHaveText(`Last check: ${when}.`);
      const lines = page.locator('#people-rows tr.setup .setup-status');
      await expect(lines).toHaveCount(2);
      await expect(lines.nth(0)).toHaveText('✓ Ready for bookings');
      await expect(lines.nth(1)).toHaveText('Needs: not in the Padel WhatsApp group under that name; <b>not bold</b>');   // shown as text, never as markup
      await expect(lines.nth(1).locator('b')).toHaveCount(0);
      // One word is refused before anything is sent; the full name goes through and shows "Not checked yet".
      await page.locator('#add-player').fill('Carl');
      await page.locator('#add-player-form button').click();
      await expect(page.locator('#toast')).toContainText('first name and surname');
      expect(store.added).toEqual([]);
      await page.locator('#add-player').fill('Test Carl');
      await page.locator('#add-player-form button').click();
      await expect(page.locator('#people-rows')).toContainText('Test Carl');
      await expect(lines).toHaveCount(3);
      await expect(lines.nth(2)).toHaveText('Not checked yet');
    });

    test('before the robot\'s first check the People screen says so', async ({ page }) => {
      await mockPadel(page, { siClosedFrom: 7 });
      await page.addInitScript((k) => { localStorage.setItem('padel.person', '1'); localStorage.setItem('padel.admin', k); }, ADMIN_KEY);
      await page.goto(PAGE);
      await expect(page.locator('#setup-line')).toHaveText('The robot has not checked yet.');
      await expect(page.locator('#people-rows tr.setup .setup-status').first()).toHaveText('Not checked yet');
    });

    // 8 Nov 2026: a booking marked at 20:41 sat all night with no price because the price was a second
    // button. On Kevin's phone a booked hour with no price now opens its price box by itself.
    test('a booked hour with no price opens its price box by itself: players ticked, the price splits, and Save sends it', async ({ page }) => {
      const tomorrow = londonDates(Date.now())[1];
      const store = await mockPadel(page, { siClosedFrom: 7, siFree: { '19:00': { courts: 1, min: 60 } }, readyAt: '19', booked: [bookedRow(tomorrow)] });
      await page.addInitScript((k) => { localStorage.setItem('padel.person', '1'); localStorage.setItem('padel.admin', k); }, ADMIN_KEY);
      await page.goto(PAGE);
      await page.locator(`[data-day="${tomorrow}"]`).click();
      const row = page.locator('#row-19');
      const form = row.locator('[data-paid-form]');
      await expect(form).toBeVisible();                                   // no button to find first
      // Bob, Cat and Dan said they were in at 19:00 (Ann has not ticked); Bob booked it.
      await expect(form.locator('[data-paid-player][aria-pressed="true"]')).toHaveText(['Test Bob', 'Test Cat', 'Test Dan']);
      await form.locator('[data-paid-player="1"]').click();             // add Ann
      await form.locator('input[name="price"]').fill('36');
      await expect(form.locator('.note')).toContainText('4 playing, £9.00 each.');
      await form.locator('button[type="submit"]').click();
      await expect(row.locator('[data-paid-form]')).toHaveCount(0);       // the panel closes once it is saved
      await expect(row.locator('.paid-line')).toContainText('Paid £36.00, 4 playing (TB TC TD TA), £9.00 each.');
      await expect(row.locator('.paid-line')).toContainText('Splitwise: waiting');
      await expect(row.locator('.paid-line')).toContainText('Texts: waiting');
      expect(store.adminBodies).toEqual([{ action: 'paid', slot: `${tomorrow}|19`, price: 36, players: [2, 3, 4, 1] }]);
    });

    test('Kevin\'s phone books with the price: Booked? asks for it, ticks who said they can play, and one Save sends the lot', async ({ page }) => {
      const tomorrow = londonDates(Date.now())[1];
      const store = await mockPadel(page, { siClosedFrom: 7, siFree: { '19:00': { courts: 1, min: 60 } }, readyAt: '19' });
      await page.addInitScript((k) => { localStorage.setItem('padel.person', '1'); localStorage.setItem('padel.admin', k); }, ADMIN_KEY);
      await page.goto(PAGE);
      await page.locator(`[data-day="${tomorrow}"]`).click();
      const row = page.locator('#row-19');
      await row.locator('[data-mark]').click();
      const form = row.locator('[data-book-form]');
      // Bob, Cat and Dan said they can play at 19:00; Ann (this phone) is booking it.
      await expect(form.locator('[data-book-player][aria-pressed="true"]')).toHaveText(['Test Ann', 'Test Bob', 'Test Cat', 'Test Dan']);
      await form.locator('button[type="submit"]').click();                // no price yet: refused, nothing sent
      await expect(page.locator('#toast')).toHaveText('Enter what you paid, in pounds.');
      expect(store.bookedBodies).toEqual([]);
      await form.locator('input[name="price"]').fill('40');
      await expect(form.locator('.note')).toContainText('4 playing, £10.00 each.');
      await page.locator('#check-now').click();                           // a redraw keeps the typed price and the ticks
      await expect(form.locator('input[name="price"]')).toHaveValue('40');
      await form.locator('[data-book-player="4"]').click();               // Dan is not coming
      await expect(form.locator('.note')).toContainText('3 playing, £13.33 each.');
      await form.locator('button[type="submit"]').click();
      await expect(row.locator('.paid-line')).toContainText('Paid £40.00, 3 playing');
      await expect(row.locator('.paid-line')).toContainText('Splitwise: waiting');
      await expect(row.locator('[data-paid-form]')).toHaveCount(0);       // nothing left to fill in
      expect(store.bookedBodies).toEqual([{ slot: `${tomorrow}|19`, person_id: 1, venue: 'si', start: '19:00', minutes: 60, courts: 1, booked: true, price: 40, players: [2, 3, 1] }]);
      expect(store.adminBodies).toEqual([]);                              // one save, not two
    });

    test('two days each with a booking and no price: each day opens its own price box (review of the 8 Nov change)', async ({ page }) => {
      const [, d1, d2] = londonDates(Date.now());
      await mockPadel(page, { siClosedFrom: 7, booked: [bookedRow(d1), { ...bookedRow(d2), slot: `${d2}|18`, start: '18:00' }] });
      await page.addInitScript((k) => { localStorage.setItem('padel.person', '1'); localStorage.setItem('padel.admin', k); }, ADMIN_KEY);
      await page.goto(PAGE);
      await page.locator(`[data-day="${d1}"]`).click();
      await expect(page.locator('#row-19 [data-paid-form]')).toBeVisible();
      await page.locator(`[data-day="${d2}"]`).click();
      await expect(page.locator('#row-18 [data-paid-form]')).toBeVisible();
      await expect(page.locator('[data-paid-form]')).toHaveCount(1);
    });

    test('Cancel closes the price box for this visit; Add the price brings it back', async ({ page }) => {
      const tomorrow = londonDates(Date.now())[1];
      await mockPadel(page, { siClosedFrom: 7, siFree: { '19:00': { courts: 1, min: 60 } }, booked: [bookedRow(tomorrow)] });
      await page.addInitScript((k) => { localStorage.setItem('padel.person', '1'); localStorage.setItem('padel.admin', k); }, ADMIN_KEY);
      await page.goto(PAGE);
      await page.locator(`[data-day="${tomorrow}"]`).click();
      const row = page.locator('#row-19');
      await row.locator('[data-paid-cancel]').click();
      await expect(row.locator('[data-paid-form]')).toHaveCount(0);
      await page.locator('#check-now').click();                           // a redraw does not reopen it
      await expect(row.locator('.paid-line')).toContainText('Splitwise and the texts wait for the price.');
      await expect(row.locator('[data-paid-form]')).toHaveCount(0);
      await row.locator('[data-paid-open]').click();
      await expect(row.locator('[data-paid-form]')).toBeVisible();
    });

    test('names typed on the People screen survive a redraw; saving one keeps the others (review of PR #858)', async ({ page }) => {
      await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      await page.addInitScript((k) => { localStorage.setItem('padel.person', '1'); localStorage.setItem('padel.admin', k); }, ADMIN_KEY);
      await page.goto(PAGE);
      await page.locator('[data-real-name="3"]').fill('Test Cathy');
      await page.locator('[data-real-name="2"]').fill('Test Robin');
      await page.locator('[data-rename="2"]').click();
      await expect(page.locator('[data-real-name="2"]')).toHaveValue('Test Robin');
      await expect(page.locator('[data-real-name="3"]')).toHaveValue('Test Cathy');   // not saved, not lost
    });

    test('Kevin\'s phone lists last night\'s unfinished booking with Retry; once the robot has started there is no Undo (review of PR #858)', async ({ page }) => {
      const tomorrow = londonDates(Date.now())[1];
      const yesterday = new Date(Date.parse(`${londonDates(Date.now())[0]}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);
      const store = await mockPadel(page, {
        siClosedFrom: 7,
        booked: [bookedRow(tomorrow, { price_pence: 3600, players: '[1,2]', paid_at: new Date().toISOString(), splitwise_state: 'claimed' })],
        earlier: [{ slot: `${yesterday}|20`, day: 'Earlier day', venue: 'Cambridge', start: '20:00', minutes: 60, paid: { price: 3000, players: [1, 2], at: 'x', splitwise: { state: 'failed', at: 'x', note: 'Test Cat: not in the Splitwise group under that name. Fix it, then Retry' }, texts: { state: null, at: null, note: null } } }],
      });
      await page.addInitScript((k) => { localStorage.setItem('padel.person', '1'); localStorage.setItem('padel.admin', k); }, ADMIN_KEY);
      await page.goto(PAGE);
      const earlier = page.locator('#earlier');
      await expect(earlier).toContainText('Earlier day, Cambridge 20:00');
      await expect(earlier).toContainText("Splitwise: couldn't add (Test Cat: not in the Splitwise group under that name. Fix it, then Retry)");   // the reason, on Kevin's phone
      await earlier.locator('[data-retry]').click();
      expect(store.adminBodies).toEqual([{ action: 'retry', slot: `${yesterday}|20`, step: 'splitwise' }]);
      await page.locator(`[data-day="${tomorrow}"]`).click();
      await expect(page.locator('#row-19 .paid-line')).toContainText('Splitwise: adding now');
      await expect(page.locator('#row-19 [data-unbook]')).toHaveCount(0);
      await expect(page.locator('#row-19 [data-paid-open]')).toHaveCount(0);
    });

    test('Kevin\'s phone shows what the robot matched for a new player (6 Nov 2026)', async ({ page }) => {
      const tomorrow = londonDates(Date.now())[1];
      const booked = [bookedRow(tomorrow, { price_pence: 3600, players: '[1,2]', paid_at: new Date().toISOString(), splitwise_state: 'done', splitwise_note: 'entry 5000; new: Test Bee = Splitwise Test Bee, contact Test Bee' })];
      await mockPadel(page, { siClosedFrom: 7, booked });
      await page.addInitScript((k) => { localStorage.setItem('padel.person', '1'); localStorage.setItem('padel.admin', k); }, ADMIN_KEY);
      await page.goto(PAGE);
      await page.locator(`[data-day="${tomorrow}"]`).click();
      await expect(page.locator('#row-19 .paid-line')).toContainText('Splitwise: added (new: Test Bee = Splitwise Test Bee, contact Test Bee)');
      await expect(page.locator('#row-19 .paid-line')).not.toContainText('entry 5000');
    });

    // Kevin, 28 Nov 2026: "Can I have the option to remove people from the app please?"
    test('Remove asks first, takes the player off the lists, keeps their share of a paid booking, and Put back returns them', async ({ page }) => {
      const tomorrow = londonDates(Date.now())[1];
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19', booked: [bookedRow(tomorrow, { price_pence: 4000, players: '[1,2,3,4]', paid_at: new Date().toISOString(), splitwise_state: 'done' })] });
      await page.addInitScript((k) => { localStorage.setItem('padel.person', '1'); localStorage.setItem('padel.admin', k); }, ADMIN_KEY);
      await page.goto(PAGE);
      await expect(page.locator('#removed-line')).toBeHidden();
      page.once('dialog', (d) => d.dismiss());                                     // No: nothing is sent
      await page.locator('[data-remove="2"]').click();
      await expect(page.locator('[data-remove="2"]')).toBeVisible();
      expect(store.adminBodies).toEqual([]);
      page.once('dialog', (d) => { expect(d.message()).toContain('Remove Test Bob from the app?'); d.accept(); });
      await page.locator('[data-remove="2"]').click();
      await expect(page.locator('#toast')).toContainText('Test Bob removed.');
      expect(store.adminBodies).toEqual([{ action: 'remove', id: 2 }]);
      await expect(page.locator('[data-remove="2"]')).toHaveCount(0);              // off the People list
      await expect(page.locator('#removed-line')).toContainText('Removed: Test Bob');
      await page.locator(`[data-day="${tomorrow}"]`).click();
      await expect(page.locator('#row-19 .paid-line')).toContainText('Paid £40.00, 4 playing (TA TB TC TD), £10.00 each');   // still his share
      await expect(page.locator('#row-19 .booked-line')).toContainText('Test Bob');                                          // he booked it
      await page.locator('[data-restore="2"]').click();
      await expect(page.locator('#toast')).toContainText('Test Bob is back on the list.');
      expect(store.adminBodies).toEqual([{ action: 'remove', id: 2 }, { action: 'restore', id: 2 }]);
      await expect(page.locator('[data-remove="2"]')).toBeVisible();
      await expect(page.locator('#removed-line')).toBeHidden();
    });

    // Review of the Remove change: a removed player must never be stuck in a price box he cannot be taken out of.
    test('the price box after a Remove: a removed booker is not ticked on an unpaid hour; on a paid one he can be kept or taken off', async ({ page }) => {
      const [, tomorrow, dayAfter] = londonDates(Date.now());
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19', booked: [
        bookedRow(tomorrow),                                                                                    // Bob booked it, no price yet
        bookedRow(dayAfter, { person_id: 3, price_pence: 4000, players: '[1,2,3,4]', paid_at: new Date().toISOString() }),
      ] });
      store.removedIds.add(2);                                                                                 // Bob was removed
      await page.addInitScript((k) => { localStorage.setItem('padel.person', '1'); localStorage.setItem('padel.admin', k); }, ADMIN_KEY);
      await page.goto(PAGE);
      await page.locator(`[data-day="${tomorrow}"]`).click();
      const form = page.locator('#row-19 [data-paid-form]');
      await expect(form).toBeVisible();
      await expect(form.locator('[data-paid-player][aria-pressed="true"]')).toHaveText(['Test Cat', 'Test Dan']);
      await expect(form.locator('[data-paid-player="2"]')).toHaveCount(0);
      await expect(form.locator('.note')).toContainText('2 playing.');                                         // not counted out of sight either
      await form.locator('[data-paid-cancel]').click();
      await page.locator(`[data-day="${dayAfter}"]`).click();
      await page.locator('#row-19 [data-paid-open]').click();
      const paid = page.locator('#row-19 [data-paid-form]');
      await expect(paid.locator('[data-paid-player="2"]')).toHaveAttribute('aria-pressed', 'true');           // still on it, and shown
      await paid.locator('[data-paid-player="2"]').click();                                                     // taken off
      await expect(paid.locator('.note')).toContainText('3 playing, £13.33 each.');
      await paid.locator('button[type="submit"]').click();
      await expect(page.locator('#row-19 [data-paid-form]')).toHaveCount(0);
      expect(store.adminBodies).toEqual([{ action: 'paid', slot: `${dayAfter}|19`, price: 40, players: [1, 3, 4] }]);
    });

    test('a paid booking shows its status to everyone, with no Undo except on Kevin\'s phone', async ({ page }) => {
      const tomorrow = londonDates(Date.now())[1];
      await mockPadel(page, { siClosedFrom: 7, booked: [bookedRow(tomorrow, { price_pence: 3600, players: '[1,2]', paid_at: new Date().toISOString(), splitwise_state: 'done', texts_state: 'failed', texts_note: 'Messages refused' })] });
      await openAsTestAnn(page);
      const row = page.locator('#row-19');
      await expect(row.locator('.paid-line')).toContainText('Paid £36.00, 2 playing (TA TB), £18.00 each. Splitwise: added Texts: couldn\'t send');
      await expect(row.locator('.paid-line')).not.toContainText('Messages refused');   // the reason is for Kevin's phone only
      await expect(row.locator('[data-unbook]')).toHaveCount(0);
      await expect(row.locator('[data-retry]')).toHaveCount(0);
    });
  });

  test.describe('no code (Kevin, 27 Oct 2026)', () => {
    test('the bare address opens straight to the name list, with no code header and no gate', async ({ page }) => {
      const store = await mockPadel(page);
      await page.goto(PAGE);
      await expect(page.locator('#pick')).toBeVisible();
      await expect(page.locator('#gate')).toHaveCount(0);
      await expect(page.locator('#code-input')).toHaveCount(0);
      expect(store.headers.length).toBeGreaterThan(0);
      expect(store.headers.every((h) => !('x-group-key' in h))).toBe(true);
    });

    test('an old #k= link still opens, and the code is dropped from the address bar and from this phone', async ({ page }) => {
      await mockPadel(page);
      await page.addInitScript(() => { localStorage.setItem('padel.k', '0123456789abcdef0123'); });
      await page.goto(`${PAGE}#k=0123456789abcdef0123`);
      await expect(page.locator('#pick')).toBeVisible();
      expect(page.url()).not.toContain('#k=');
      expect(page.url().endsWith(PAGE)).toBe(true);
      expect(await page.evaluate(() => localStorage.getItem('padel.k'))).toBeNull();
    });
  });

  // Stage 2 (Kevin, 27 Nov 2026): levels on Playtomic's 0 to 7 scale, scores, feedback, a league table.
  test.describe('levels and scores (27 Nov 2026)', () => {
    const today = () => londonDates(Date.now())[0];
    const scored = (extra = {}) => ({ id: 7, on: today(), a: [1, 2], b: [3, 4], sets: [[6, 4], [6, 3]], rated: true, kind: 'match', winner: 'a', finished: true,
      changes: { 1: 0.177, 2: 0.186, 3: -0.177, 4: -0.177 }, feedback: {}, enteredBy: 1, feedbackOpen: true, voted: [], ...extra });

    // Score history (Kevin, 10 Dec 2026), shaped from the two real nights: 8-point games with a 4-4, and a
    // match the week before. Ids put in out of time order, so the games must come back in the order played.
    const night = [
      scored({ id: 2, on: '2026-12-08', kind: 'p8', at: '19:09', a: [5, 4], b: [6, 1], sets: [[3, 5]], winner: 'b', changes: { 1: 0.01, 4: -0.011, 5: -0.011, 6: 0.011 }, feedbackOpen: false }),
      scored({ id: 3, on: '2026-12-08', kind: 'p8', at: '19:19', a: [1, 7], b: [4, 6], sets: [[4, 4]], winner: null, changes: {}, feedbackOpen: false }),
      scored({ id: 4, on: '2026-12-08', kind: 'p8', at: '19:12', a: [1, 6], b: [4, 7], sets: [[6, 2]], winner: 'a', changes: { 1: 0.012, 6: 0.012, 4: -0.012, 7: -0.012 }, feedbackOpen: false }),
      scored({ id: 1, on: '2026-11-29', a: [1, 8], b: [6, 3], sets: [[6, 1], [6, 1]], changes: { 1: 0.26, 8: 0.26, 6: -0.26, 3: -0.26 }, feedbackOpen: false }),
    ];
    const isOpen = (loc) => loc.evaluate((d) => d.open);
    // The page reads the state again (as it does when a phone comes back to it); a marker night proves the redraw.
    const redrawWith = async (page, store, nights, count, marker) => {
      store.levels.scores.push(marker);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await expect(nights).toHaveCount(count);
    };

    test('score history: a night a line, the newest open, with its table and its games in the order played', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, crowdAt: '19', levels: { players: [], scores: night } });
      await openAsTestAnn(page);
      const nights = page.locator('#scores details.night');
      await expect(nights).toHaveCount(2);
      await expect(nights.nth(0).locator('summary')).toHaveText('Tue 8 Dec · 3 games · Top: Test Fay, 2 won, 0 lost, 1 no result');
      expect(await isOpen(nights.nth(0))).toBe(true);
      await expect(nights.nth(0).locator('tbody tr')).toHaveText([/Test Fay\s*2\s*0\s*\+0\.023/, /Test Ann\s*2\s*0\s*\+0\.022/, /Test Eve\s*0\s*1\s*−0\.011/, /Test Gus\s*0\s*1\s*−0\.012/, /Test Dan\s*0\s*2\s*−0\.023/]);
      await expect(nights.nth(0).locator('li')).toHaveText([/^19:09 Test Eve \+ Test Dan 8-point game 3-5 Test Fay \+ Test Ann/, /^19:12 /, /^19:19 Test Ann \+ Test Gus 8-point game 4-4 Test Dan \+ Test Fay[\s\S]*No winner: no level change\./]);
      await expect(nights.nth(1).locator('summary')).toHaveText('Sun 29 Nov · 1 match');
      expect(await isOpen(nights.nth(1))).toBe(false);
      await nights.nth(1).locator('summary').click();
      await expect(nights.nth(1).locator('li')).toContainText('Test Ann + Test Hal 6-1 6-1 Test Fay + Test Cat');
      // Opened by hand, closed by hand: both survive the page reading the state again.
      await nights.nth(0).locator('summary').click();
      await redrawWith(page, store, nights, 3, { ...night[3], id: 30, on: '2025-01-15' });
      expect(await isOpen(nights.nth(0))).toBe(false);
      expect(await isOpen(nights.nth(1))).toBe(true);
      expect(await isOpen(nights.nth(2))).toBe(false);
    });

    // Review of PR #1107: a night that first appears after the page opened (tonight's) opens, so its feedback shows.
    test('score history: tonight\'s night opens when its first score goes in, with its feedback form showing; closed by hand it stays closed', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, crowdAt: '19', levels: { players: [], scores: night } });
      await openAsTestAnn(page);
      const nights = page.locator('#scores details.night');
      await expect(nights).toHaveCount(2);
      await page.locator('[data-score-open]').click();
      await page.locator('[data-sf="a1"]').selectOption('2');
      await page.locator('[data-sf="b0"]').selectOption('3');
      await page.locator('[data-sf="b1"]').selectOption('4');
      await page.locator('[data-sf="s0a"]').fill('6');
      await page.locator('[data-sf="s0b"]').fill('4');
      await page.locator('[data-sf="s1a"]').fill('6');
      await page.locator('[data-sf="s1b"]').fill('3');
      await page.locator('#score-form button[type="submit"]').click();
      await expect(nights).toHaveCount(3);
      expect(await isOpen(nights.nth(0))).toBe(true);
      await expect(nights.nth(0).locator('[data-fb]').first()).toBeVisible();
      await nights.nth(0).locator('summary').click();
      await redrawWith(page, store, nights, 4, { ...night[3], id: 31, on: '2025-01-15' });
      expect(await isOpen(nights.nth(0))).toBe(false);
    });

    // Singles (Kevin, 20 Dec 2026): one player a side, sent as a match, shown as Singles, with no feedback form.
    test('a singles match: one player a side, sent as a match of two, shown as "Singles" with no feedback form', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, crowdAt: '19', levels: { players: [], scores: [] } });
      await openAsTestAnn(page);
      await page.locator('[data-score-open]').click();
      await page.locator('[data-sf="a1"]').selectOption('2');            // a doubles pick first: never sent once it is singles
      await page.locator('[data-sf="b1"]').selectOption('4');
      await page.locator('#score-kind').selectOption('singles');
      await expect(page.locator('#score-form .pair strong')).toHaveText(['Player 1', 'Player 2']);
      await expect(page.locator('[data-sf="a1"]')).toHaveCount(0);
      await expect(page.locator('[data-sf="b1"]')).toHaveCount(0);
      await expect(page.locator('#score-form .note')).toContainText('same rules as doubles');
      // The same player on both sides is refused on the phone, before anything is sent.
      await page.locator('[data-sf="b0"]').selectOption('1');
      await page.locator('[data-sf="s0a"]').fill('6');
      await page.locator('[data-sf="s0b"]').fill('2');
      await page.locator('#score-form button[type="submit"]').click();
      await expect(page.locator('#toast')).toHaveText('Pick two different players.');
      expect(store.scoreBodies).toHaveLength(0);
      await page.locator('[data-sf="b0"]').selectOption('3');
      await page.locator('[data-sf="s1a"]').fill('6');
      await page.locator('[data-sf="s1b"]').fill('3');
      await page.locator('#score-form button[type="submit"]').click();
      await expect.poll(() => store.scoreBodies.length).toBe(1);
      expect(store.scoreBodies[0]).toEqual({ key: expect.any(String), entered_by: 1, played_on: today(), team_a: [1], team_b: [3], sets: [[6, 2], [6, 3]], rated: true });
      const line = page.locator('#scores details.night').first().locator('li');
      await expect(line).toContainText('Test Ann Singles 6-2 6-3 Test Cat');
      await expect(page.locator('#scores [data-fb]')).toHaveCount(0);
      // Back to doubles: the second pickers return, the players already picked kept.
      await page.locator('[data-score-open]').click();
      await page.locator('#score-kind').selectOption('singles');
      await page.locator('#score-kind').selectOption('match');
      await expect(page.locator('#score-form .pair strong')).toHaveText(['Pair 1', 'Pair 2']);
      await expect(page.locator('[data-sf="a1"]')).toHaveCount(1);
      await expect(page.locator('[data-sf="a0"]')).toHaveValue('1');
    });

    // Kevin, 2 Jan 2027: "I can't seem to add the result for a singles match". The type now sits above the players,
    // two players on the doubles form are told where singles is, and a set played after a 2-0 no longer stops the save.
    test('singles is easy to find: the type comes before the players, and two players on the doubles form are pointed to it', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, crowdAt: '19', levels: { players: [], scores: [] } });
      await openAsTestAnn(page);
      await page.locator('[data-score-open]').click();
      expect(await page.locator('#score-form [data-sf]').evaluateAll((els) => els.slice(0, 3).map((e) => e.dataset.sf))).toEqual(['on', 'kind', 'a0']);
      await expect(page.locator('#score-kind option')).toHaveText(['A doubles match (sets)', 'A singles match (sets)', '8-point games', 'First to 3 games', '20-point Americano games']);
      await page.locator('[data-sf="b0"]').selectOption('3');
      await page.locator('[data-sf="s0a"]').fill('6');
      await page.locator('[data-sf="s0b"]').fill('2');
      const save = page.locator('#score-form button[type="submit"]');
      await save.click();
      await expect(page.locator('#toast')).toHaveText('Doubles needs four players. One against one? Change What to a singles match.');
      await page.locator('[data-sf="a1"]').selectOption('2');            // three of four: a doubles match with one missing
      await save.click();
      await expect(page.locator('#toast')).toHaveText('Pick two pairs: four different players.');
      expect(store.scoreBodies).toHaveLength(0);
      await page.locator('#score-kind').selectOption('singles');         // what was picked and typed is kept
      await save.click();
      await expect.poll(() => store.scoreBodies.length).toBe(1);
      expect(store.scoreBodies[0]).toMatchObject({ team_a: [1], team_b: [3], sets: [[6, 2]] });
    });

    test('a third set after a 2-0 win: asked, left out and saved; No keeps the form; a real third set is sent', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, crowdAt: '19', levels: { players: [], scores: [] } });
      const asked = [];
      let answer = false;
      page.on('dialog', (d) => { asked.push(d.message()); return answer ? d.accept() : d.dismiss(); });
      await openAsTestAnn(page);
      const fill = async (sets) => { for (const [i, [x, y]] of sets.entries()) { await page.locator(`[data-sf="s${i}a"]`).fill(String(x)); await page.locator(`[data-sf="s${i}b"]`).fill(String(y)); } };
      const save = page.locator('#score-form button[type="submit"]');
      await page.locator('[data-score-open]').click();
      await page.locator('#score-kind').selectOption('singles');
      await page.locator('[data-sf="b0"]').selectOption('3');
      await fill([[2, 6], [5, 7], [2, 1]]);                              // the second player won 2-0
      await save.click();
      await expect.poll(() => asked).toEqual(['The match was won 2-0, so the third set (2-1) is left out. Save 2-6 5-7?']);
      expect(store.scoreBodies).toHaveLength(0);
      await expect(page.locator('[data-sf="s2a"]')).toHaveValue('2');    // No: nothing sent, nothing lost
      answer = true;
      await save.click();
      await expect.poll(() => store.scoreBodies.length).toBe(1);
      expect(store.scoreBodies[0]).toMatchObject({ team_a: [1], team_b: [3], sets: [[2, 6], [5, 7]] });
      // One set each: the third set decides it, so it is sent and nothing is asked.
      await page.locator('[data-score-open]').click();
      await page.locator('#score-kind').selectOption('singles');
      await page.locator('[data-sf="b0"]').selectOption('4');
      await fill([[6, 3], [4, 6], [2, 1]]);
      await save.click();
      await expect.poll(() => store.scoreBodies.length).toBe(2);
      expect(store.scoreBodies[1].sets).toEqual([[6, 3], [4, 6], [2, 1]]);
      expect(asked).toHaveLength(2);
    });

    // Review of PR #1107: a page left open past midnight is offered the month that slid out of the last 30 days.
    test('score history: after midnight the month that left the 30 days is offered, even after an older one was loaded', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, crowdAt: '19', levels: { players: [], scores: night.slice(0, 3), older: '2025-10' } });
      await page.route(/\/api\/scores\?/, (route) => {
        const m = new URL(route.request().url()).searchParams.get('month');
        const scores = m === '2025-10' ? [{ ...night[3], id: 22, on: '2025-10-20' }] : [{ ...night[3], id: 23, on: '2025-11-10' }];
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, month: m, scores, older: m === '2025-10' ? null : '2025-10' }) });
      });
      await openAsTestAnn(page);
      const nights = page.locator('#scores details.night');
      await expect(page.locator('[data-older]')).toHaveText('Show October 2025');
      await page.locator('[data-older]').click();
      await expect(nights).toHaveCount(2);
      await expect(page.locator('[data-older]')).toHaveCount(0);
      store.levels.older = '2025-11';                                    // the next day: a November score left the 30 days
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await expect(page.locator('[data-older]')).toHaveText('Show November 2025');
      await page.locator('[data-older]').click();
      await expect(nights).toHaveCount(3);
      await expect(page.locator('[data-older]')).toHaveCount(0);
    });

    test('score history: Whose scores keeps one player\'s nights and games, with their record for the night', async ({ page }) => {
      await mockPadel(page, { siClosedFrom: 7, crowdAt: '19', levels: { players: [], scores: night } });
      await openAsTestAnn(page);
      const nights = page.locator('#scores details.night');
      await expect(nights).toHaveCount(2);
      await page.locator('#hist-who').selectOption('5');                 // Test Eve: one game, on 8 Dec
      await expect(nights).toHaveCount(1);
      await expect(nights.nth(0).locator('summary')).toHaveText('Tue 8 Dec · 1 game · Test Eve: 0 won, 1 lost −0.011');
      await expect(nights.nth(0).locator('li')).toHaveCount(1);
      await expect(nights.nth(0).locator('tbody tr')).toHaveCount(5);    // the night's table stays whole
      await expect(nights.nth(0).locator('tr.me')).toContainText('Test Eve');
      await page.locator('#hist-who').selectOption('0');
      await expect(nights).toHaveCount(2);
    });

    test('score history: Show <month> adds the next older month with scores, then the one before; a failed read says so; a delete takes it off', async ({ page }) => {
      const oldMatch = { ...night[3], id: 21, on: '2025-11-29' };
      // A loaded month's copy of a score inside the last 30 days never shows: that window comes only from the page's own list.
      const ghost = { ...night[0], id: 99, on: today(), a: [7, 8], b: [2, 3] };
      await mockPadel(page, { siClosedFrom: 7, crowdAt: '19', levels: { players: [], scores: night.slice(0, 3), older: '2025-11' } });
      const asked = [];
      await page.route(/\/api\/scores\?/, (route) => {
        const m = new URL(route.request().url()).searchParams.get('month');
        asked.push(m);
        if (m === '2025-11') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, month: m, scores: [ghost, oldMatch], older: '2025-09' }) });
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Scores are down' }) });
      });
      await page.addInitScript((k) => { localStorage.setItem('padel.admin', k); }, ADMIN_KEY);
      await openAsTestAnn(page);
      const nights = page.locator('#scores details.night');
      await expect(nights).toHaveCount(1);
      await expect(page.locator('[data-older]')).toHaveText('Show November 2025');
      await page.locator('[data-older]').click();
      await expect(nights).toHaveCount(2);
      await expect(nights.nth(1).locator('summary')).toHaveText('Sat 29 Nov · 1 match');
      await expect(page.locator('[data-older]')).toHaveText('Show September 2025');
      await expect(page.locator('[data-older]')).toBeFocused();         // the button keeps the focus through the load
      await page.locator('[data-older]').click();
      await expect(page.locator('#toast')).toContainText("Couldn't load the older scores: Scores are down");
      await expect(page.locator('[data-older]')).toHaveText('Show September 2025');
      expect(asked).toEqual(['2025-11', '2025-09']);
      await nights.nth(1).locator('summary').click();
      page.once('dialog', (d) => d.accept());
      await page.locator('[data-score-delete="21"]').click();
      await expect(nights).toHaveCount(1);
    });

    // Kevin, 28 Nov 2026: "start everyone at 2.5"; no picker, so nobody low-balls their own start.
    test('Your level shows the 2.5 start with its Playtomic band and no picker', async ({ page }) => {
      await mockPadel(page, { siClosedFrom: 7, levels: { players: [{ id: 1, level: 2.5, matches: 0, reliability: 0, last: null }], scores: [] } });
      await openAsTestAnn(page);
      await expect(page.locator('#level-body strong')).toHaveText('2.50');
      await expect(page.locator('#level-body')).toContainText('Intermediate: Most shots nearly there');
      await expect(page.locator('#level-body')).toContainText('Everyone starts at 2.5, the bottom of Playtomic\'s Intermediate band');
      await expect(page.locator('#level-body a')).toHaveAttribute('href', 'https://playerhelp.playtomic.com/hc/article_attachments/19831794916753');
      await expect(page.locator('#level-body select, #level-body input, #level-body button')).toHaveCount(0);
    });

    // 28 Nov 2026, seen on the live page: a long list made the page wider than the phone; the empty league
    // read "1."; form rows took the hour cards' border.
    test('on a phone the score form fits the screen, its Save button reads, and the empty league has no number', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      await openAsTestAnn(page);
      await page.locator('[data-score-open]').click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      const save = page.locator('#score-form button[type="submit"]');
      await expect(save).toHaveText('Save score');
      const box = await save.boundingBox();
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      await expect(page.locator('#league li.empty')).toHaveText('Nobody has picked a level yet.');
      expect(await page.locator('#score-form .sf-row').first().evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe('0px');
    });

    test('once scores have moved a level, the card shows it with the count and reliability', async ({ page }) => {
      await mockPadel(page, { siClosedFrom: 7, levels: { players: [{ id: 1, level: 3.18, matches: 2, reliability: 10, last: 0.18 }], scores: [] } });
      await openAsTestAnn(page);
      await expect(page.locator('#level-body strong')).toHaveText('3.18');
      await expect(page.locator('#level-body')).toContainText('Intermediate: Comfortable with most shots');
      await expect(page.locator('#level-body')).toContainText('2 so far, reliability 10%');
    });

    test('the league table lists levels highest first with the last change, and who has no level yet', async ({ page }) => {
      await mockPadel(page, { siClosedFrom: 7, readyAt: '19', levels: { players: [
        { id: 2, level: 2.69, matches: 1, reliability: 5, last: 0.186 }, { id: 1, level: 3.18, matches: 1, reliability: 5, last: 0.177 }, { id: 3, level: null, matches: 0, reliability: 0, last: null },
      ], scores: [] } });
      await openAsTestAnn(page);
      await expect(page.locator('#league li')).toHaveText([/^3\.18 Test Ann \+0\.18\s+1 score, reliability 5%$/, /^2\.69 Test Bob \+0\.19\s+1 score, reliability 5%$/]);
      await expect(page.locator('#no-level')).toHaveText('No level yet: Test Cat, Test Dan.');
    });

    test('Add a score: two pairs and the games go in one body, and what was typed survives a redraw', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      await openAsTestAnn(page);
      await page.locator('[data-score-open]').click();
      await page.locator('[data-sf="a1"]').selectOption('2');
      await page.locator('[data-sf="b0"]').selectOption('3');
      await page.locator('[data-sf="b1"]').selectOption('4');
      await page.locator('[data-sf="s0a"]').fill('6');
      await page.locator('[data-sf="s0b"]').fill('4');
      await Promise.all([                                                         // a redraw from a fresh reply, landed before typing on
        page.waitForResponse((r) => r.url().includes('/api/refresh')),
        page.locator('#check-now').click(),
      ]);
      await expect(page.locator('#check-now')).toBeEnabled();
      await expect(page.locator('[data-sf="s0a"]')).toHaveValue('6');
      await expect(page.locator('[data-sf="b1"]')).toHaveValue('4');
      await page.locator('[data-sf="s1a"]').fill('6');
      await page.locator('[data-sf="s1b"]').fill('3');
      await page.locator('#score-form button[type="submit"]').click();
      await expect(page.locator('#score-form')).toHaveCount(0);
      expect(store.scoreBodies).toHaveLength(1);
      expect(store.scoreBodies[0]).toEqual({ key: expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), entered_by: 1, played_on: today(), team_a: [1, 2], team_b: [3, 4], sets: [[6, 4], [6, 3]], rated: true });
      await expect(page.locator('#scores li').first()).toContainText('Test Ann + Test Bob 6-4 6-3 Test Cat + Test Dan');
      // Three players is refused on the page, before anything is sent.
      await page.locator('[data-score-open]').click();
      await page.locator('#score-form button[type="submit"]').click();
      await expect(page.locator('#toast')).toContainText('four different players');
      expect(store.scoreBodies).toHaveLength(1);
    });

    // Kevin, 8 Dec 2026: 8-point games (and first to 3) put in one game at a time from his scoring app.
    test('single games: the points and start time go in one body, the form stays open for the next game, and the same game asks first', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      await openAsTestAnn(page);
      await page.locator('[data-score-open]').click();
      await page.locator('[data-sf="kind"]').selectOption('p8');
      await expect(page.locator('[data-sf="s0a"]')).toHaveCount(0);              // points, not sets
      await page.locator('[data-sf="a1"]').selectOption('2');
      await page.locator('[data-sf="b0"]').selectOption('3');
      await page.locator('[data-sf="b1"]').selectOption('4');
      await page.locator('[data-sf="pa"]').fill('6');
      await page.locator('[data-sf="pb"]').fill('2');
      await page.locator('#score-form button[type="submit"]').click();
      await expect(page.locator('#toast')).toContainText('time the game started');   // never the phone's clock
      expect(store.scoreBodies).toEqual([]);
      await page.locator('[data-sf="at"]').fill('19:41');
      await page.locator('#score-form button[type="submit"]').click();
      await expect(page.locator('#scores li').first()).toContainText('Test Ann + Test Bob 8-point game 6-2 Test Cat + Test Dan');
      expect(store.scoreBodies[0]).toEqual({ key: expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), entered_by: 1, played_on: today(), kind: 'p8', team_a: [1, 2], team_b: [3, 4], points: [6, 2], at: '19:41', rated: true });
      // Open for the next game: same kind and players, points and time cleared, a new id.
      await expect(page.locator('#score-form')).toHaveCount(1);
      await expect(page.locator('[data-sf="kind"]')).toHaveValue('p8');
      await expect(page.locator('[data-sf="pa"]')).toHaveValue('');
      await expect(page.locator('[data-sf="at"]')).toHaveValue('');
      // The same game from the other pair at another time: asked first; No sends nothing.
      await page.locator('[data-sf="a0"]').selectOption('3');
      await page.locator('[data-sf="a1"]').selectOption('4');
      await page.locator('[data-sf="b0"]').selectOption('1');
      await page.locator('[data-sf="b1"]').selectOption('2');
      await page.locator('[data-sf="pa"]').fill('2');
      await page.locator('[data-sf="pb"]').fill('6');
      await page.locator('[data-sf="at"]').fill('19:43');
      let asked = '';
      page.once('dialog', (d) => { asked = d.message(); d.dismiss(); });
      await page.locator('#score-form button[type="submit"]').click();
      await expect.poll(() => asked).toContain('is already in that day');
      expect(store.scoreBodies).toHaveLength(1);
      // Different pairs with the same points is another game: no question, it goes in.
      await page.locator('[data-sf="a1"]').selectOption('1');
      await page.locator('[data-sf="b0"]').selectOption('4');
      await page.locator('[data-sf="b1"]').selectOption('2');
      page.once('dialog', (d) => { asked = 'ASKED AGAIN'; d.dismiss(); });
      await page.locator('#score-form button[type="submit"]').click();
      await expect.poll(() => store.scoreBodies.length).toBe(2);
      expect(asked).not.toBe('ASKED AGAIN');
      expect(store.scoreBodies[1]).toMatchObject({ kind: 'p8', team_a: [3, 1], team_b: [4, 2], points: [2, 6], at: '19:43' });
    });

    test('a set with one pair\'s games left blank is refused before anything is sent, and the form is gone for the next person on the phone', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      await openAsTestAnn(page);
      await page.locator('[data-score-open]').click();
      await page.locator('[data-sf="a1"]').selectOption('2');
      await page.locator('[data-sf="b0"]').selectOption('3');
      await page.locator('[data-sf="b1"]').selectOption('4');
      await page.locator('[data-sf="s0a"]').fill('6');
      await page.locator('#score-form button[type="submit"]').click();
      await expect(page.locator('#toast')).toContainText("Put in both pairs' games for set 1");
      expect(store.scoreBodies).toEqual([]);
      await page.locator('#switch').click();
      await page.locator('[data-person="2"]').click();
      await expect(page.locator('#score-form')).toHaveCount(0);
    });

    test('a second score for the same four on the same day asks first: No sends nothing, Yes sends it', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19', levels: { players: [], scores: [scored({ feedbackOpen: false })] } });
      await openAsTestAnn(page);
      const fill = async () => {
        await page.locator('[data-score-open]').click();
        await page.locator('[data-sf="a1"]').selectOption('4');
        await page.locator('[data-sf="b0"]').selectOption('2');
        await page.locator('[data-sf="b1"]').selectOption('3');
        await page.locator('[data-sf="s0a"]').fill('6');
        await page.locator('[data-sf="s0b"]').fill('2');
      };
      await fill();
      page.once('dialog', (d) => d.dismiss());
      await page.locator('#score-form button[type="submit"]').click();
      await expect(page.locator('#score-form')).toHaveCount(1);
      expect(store.scoreBodies).toEqual([]);
      page.once('dialog', (d) => d.accept());
      await page.locator('#score-form button[type="submit"]').click();
      await expect(page.locator('#score-form')).toHaveCount(0);
      expect(store.scoreBodies).toHaveLength(1);
    });

    test('a player in a fresh rated score sees the changes, marks the other three and sends feedback once', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19', levels: { players: [], scores: [scored()] } });
      await openAsTestAnn(page);
      const li = page.locator('#scores li').first();
      await expect(li).toContainText('TA +0.18, TB +0.19, TC −0.18, TD −0.18');
      await expect(li.locator('[data-fb]')).toHaveCount(3);
      await li.locator('[data-fb="7|3"]').selectOption('higher');
      await li.locator('[data-fb-send]').click();
      await expect(page.locator('#scores li').first()).toContainText('your feedback is in');
      expect(store.feedbackBodies).toEqual([{ match_id: 7, from_id: 1, votes: { 2: 'expected', 3: 'higher', 4: 'expected' } }]);
    });

    test('a friendly or unfinished score says so; someone who did not play sees no feedback', async ({ page }) => {
      await mockPadel(page, { siClosedFrom: 7, readyAt: '19', levels: { players: [], scores: [
        scored({ id: 8, rated: false, changes: {}, feedbackOpen: false }), scored({ id: 9, a: [2, 3], b: [4, 5], finished: false, sets: [[6, 4], [3, 2]] }),
      ] } });
      await openAsTestAnn(page);
      await expect(page.locator('#scores li').nth(0)).toContainText('Friendly: no level change.');
      await expect(page.locator('#scores li').nth(1)).toContainText('Unfinished: half the usual change.');
      await expect(page.locator('#scores [data-fb]')).toHaveCount(0);
    });

    test('Kevin\'s phone: Delete asks first, and a level can be set for anyone on the People screen', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19', levels: { players: [], scores: [scored({ feedbackOpen: false })] } });
      await page.addInitScript((k) => { localStorage.setItem('padel.person', '1'); localStorage.setItem('padel.admin', k); }, ADMIN_KEY);
      await page.goto(PAGE);
      page.once('dialog', (d) => d.accept());
      await page.locator('[data-score-delete="7"]').click();
      await expect.poll(() => store.adminBodies).toEqual([{ action: 'score-delete', id: 7 }]);
      await page.locator('[data-level-id="2"]').fill('2.5');
      await page.locator('[data-set-level="2"]').click();
      await expect.poll(() => store.adminBodies.at(-1)).toEqual({ action: 'level', id: 2, level: '2.5' });
    });
  });

  // Stage 3 (Kevin, 28 Nov 2026): match day on today's booked hour.
  test.describe('match day (28 Nov 2026)', () => {
    const today = () => londonDates(Date.now())[0];
    const SLOT = () => `${today()}|19`;
    // The page's clock at 10:00 today, so today's 19:00 booking shows whatever time the suite runs.
    const at10 = async (page) => { await page.clock.setFixedTime(new Date(`${today()}T10:00:00Z`)); };
    const booking = (players) => ({ slot: SLOT(), person_id: 1, venue: 'pdl', start: '19:00', minutes: 90, courts: 1, price_pence: 3000, players: JSON.stringify(players), paid_at: new Date().toISOString() });
    const kc = (extra = {}) => ({ no: 1, kind: 'kc', version: 0, players: [1, 2, 3, 4, 5], kings: [1, 2], challengers: [3, 4], queue: [5], streak: 0, points: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, games: 0, canUndo: false, mode: 'fair', ...extra });
    const openToday = async (page) => {
      await at10(page);
      await page.addInitScript(() => { localStorage.setItem('padel.person', '1'); });
      await page.goto(PAGE);
      await page.locator(`[data-day="${today()}"]`).click();
    };

    test('a player starts match day; five players get Kings and challengers with the kings, challengers, queue and points shown', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19', booked: [], matchdaySeq: [] });
      store.booked.push(booking([1, 2, 3, 4, 5]));
      store.added.push({ id: 5, name: 'Test Eve', venues: ['si', 'pdl', 'pp'], savedAt: null });
      store.matchdaySeq.push({ [SLOT()]: { note: '', groups: [kc()] } });
      await openToday(page);
      await page.locator(`[data-md-start="${SLOT()}"]`).first().click();
      await expect(page.locator('.md-court h4')).toHaveText('Court 1: Kings and challengers');
      expect(store.matchdayBodies).toEqual([{ person_id: 1, slot: SLOT(), action: 'start', mode: 'fair' }]);
      const court = page.locator('.md-court');
      await expect(court).toContainText('Kings: Test Ann + Test Bob');
      await expect(court).toContainText('Challengers: Test Cat + Test Dan');
      await expect(court).toContainText('Next: Test Eve');
      await expect(court).toContainText('none yet. 0 games played.');
    });

    test('Kings won, then who lost the last point: one game sent with the version seen; the tally and Undo follow', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      store.booked.push(booking([1, 2, 3, 4, 5]));
      store.added.push({ id: 5, name: 'Test Eve', venues: ['si', 'pdl', 'pp'], savedAt: null });
      store.matchday = { [SLOT()]: { note: '', groups: [kc({ version: 4 })] } };
      store.matchdaySeq.push({ [SLOT()]: { note: '', groups: [kc({ version: 5, challengers: [4, 5], queue: [3], streak: 1, points: { 1: 1, 2: 1, 3: 0, 4: 0, 5: 0 }, games: 1, canUndo: true })] } });
      store.matchdaySeq.push({ [SLOT()]: { note: '', groups: [kc({ version: 6 })] } });
      await openToday(page);
      await page.locator(`[data-md-win="${SLOT()}|1|kings"]`).click();
      await expect(page.locator('.md-court')).toContainText('Who lost the last point?');
      await expect(page.locator('[data-md-lost]')).toHaveText(['Test Cat', 'Test Dan']);   // the challengers lost
      await page.locator(`[data-md-lost="${SLOT()}|1|3"]`).click();
      await expect(page.locator('.md-court')).toContainText('Kings: Test Ann + Test Bob (1 in a row)');
      await expect(page.locator('.md-tally')).toContainText('Test Ann 1, Test Bob 1, Test Cat 0');
      expect(store.matchdayBodies).toEqual([{ person_id: 1, slot: SLOT(), action: 'kc-game', group: 1, version: 4, winner: 'kings', lost_by: 3 }]);
      await page.locator(`[data-md-undo="${SLOT()}|1"]`).click();
      await expect.poll(() => store.matchdayBodies.at(-1)).toEqual({ person_id: 1, slot: SLOT(), action: 'kc-undo', group: 1, version: 5 });
    });

    // Kevin, 28 Nov 2026: after the kings' third win in a row the next two in line are kings; with five players
    // the better king stays on as a challenger and the better challenger moves across.
    test('a third kings\' win with five players asks who played better, king then challenger, and sends both', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      store.booked.push(booking([1, 2, 3, 4, 5]));
      store.added.push({ id: 5, name: 'Test Eve', venues: ['si', 'pdl', 'pp'], savedAt: null });
      store.matchday = { [SLOT()]: { note: '', groups: [kc({ version: 8, streak: 2, games: 2, canUndo: true })] } };
      store.matchdaySeq.push({ [SLOT()]: { note: '', groups: [kc({ version: 9, kings: [5, 4], challengers: [3, 1], queue: [2], games: 3, canUndo: true })] } });
      await openToday(page);
      await page.locator(`[data-md-win="${SLOT()}|1|kings"]`).click();
      await expect(page.locator('.md-court')).toContainText('which king played better?');
      await expect(page.locator('[data-md-stay]')).toHaveText(['Test Ann', 'Test Bob']);
      await page.locator(`[data-md-stay="${SLOT()}|1|1"]`).click();
      await expect(page.locator('[data-md-cross]')).toHaveText(['Test Cat', 'Test Dan']);
      await page.locator(`[data-md-cross="${SLOT()}|1|4"]`).click();
      await expect.poll(() => store.matchdayBodies.at(-1)).toEqual({ person_id: 1, slot: SLOT(), action: 'kc-game', group: 1, version: 8, winner: 'kings', stay_king: 1, cross: 4 });
      await expect(page.locator('.md-court')).toContainText('Kings: Test Eve + Test Dan');
    });

    test('a third kings\' win with six players goes straight in: the two waiting become kings', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      store.booked.push(booking([1, 2, 3, 4, 5, 6]));
      store.added.push({ id: 5, name: 'Test Eve', venues: ['si', 'pdl', 'pp'], savedAt: null }, { id: 6, name: 'Test Fay', venues: ['si', 'pdl', 'pp'], savedAt: null });
      store.matchday = { [SLOT()]: { note: '', groups: [kc({ version: 3, players: [1, 2, 3, 4, 5, 6], queue: [5, 6], streak: 2, games: 2, canUndo: true, points: { 1: 2, 2: 2, 3: 0, 4: 0, 5: 0, 6: 0 } })] } };
      await openToday(page);
      await page.locator(`[data-md-win="${SLOT()}|1|kings"]`).click();
      await expect.poll(() => store.matchdayBodies.at(-1)).toEqual({ person_id: 1, slot: SLOT(), action: 'kc-game', group: 1, version: 3, winner: 'kings' });
    });

    test('a match court opens Add a score with its pairs filled in; Swap sends the two players', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      store.booked.push(booking([1, 2, 3, 4]));
      store.matchday = { [SLOT()]: { note: '', groups: [{ no: 1, kind: 'match', version: 0, players: [1, 2, 3, 4], a: [1, 4], b: [2, 3], mode: 'fair' }] } };
      await openToday(page);
      await expect(page.locator('.md-court')).toContainText('Test Ann + Test Dan v Test Bob + Test Cat');
      await page.locator(`[data-md-score="${SLOT()}|1"]`).click();
      await expect(page.locator('[data-sf="a0"]')).toHaveValue('1');
      await expect(page.locator('[data-sf="a1"]')).toHaveValue('4');
      await expect(page.locator('[data-sf="b0"]')).toHaveValue('2');
      await expect(page.locator('[data-sf="b1"]')).toHaveValue('3');
      await page.locator(`[data-md-swap-a="${SLOT()}"]`).selectOption('1');
      await page.locator(`[data-md-swap-b="${SLOT()}"]`).selectOption('2');
      await page.locator(`[data-md-swap="${SLOT()}"]`).click();
      await expect.poll(() => store.matchdayBodies.at(-1)).toEqual({ person_id: 1, slot: SLOT(), action: 'swap', a: 1, b: 2 });
    });

    // Kevin, 13 Dec 2026: a booked player could not make it, so someone not on the booking came in.
    test('Swap can bring in anyone else on the list for a player who cannot make it; the court and the score form then show them', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      store.booked.push(booking([1, 2, 3, 4]));
      store.matchday = { [SLOT()]: { note: '', groups: [{ no: 1, kind: 'match', version: 0, players: [1, 2, 3, 4], a: [1, 4], b: [2, 3], mode: 'fair' }] } };
      store.matchdaySeq = [{ [SLOT()]: { note: '', groups: [{ no: 1, kind: 'match', version: 1, players: [1, 2, 3, 5], a: [1, 5], b: [2, 3], mode: 'fair' }] } }];
      store.added.push({ id: 5, name: 'Test Eve', venues: ['si', 'pdl', 'pp'], savedAt: null }, { id: 6, name: 'Test Fay', venues: ['si', 'pdl', 'pp'], savedAt: null });
      await openToday(page);
      const withBox = page.locator(`[data-md-swap-b="${SLOT()}"]`);
      await expect(withBox.locator('optgroup[label="Playing"] option')).toHaveText(['Test Ann', 'Test Bob', 'Test Cat', 'Test Dan']);
      await expect(withBox.locator('optgroup[label="Coming in instead"] option')).toHaveText(['Test Eve', 'Test Fay']);
      await page.locator(`[data-md-swap-a="${SLOT()}"]`).selectOption('4');
      await withBox.selectOption('5');
      await page.locator(`[data-md-swap="${SLOT()}"]`).click();
      await expect.poll(() => store.matchdayBodies.at(-1)).toEqual({ person_id: 1, slot: SLOT(), action: 'swap', a: 4, b: 5 });
      await expect(page.locator('#toast')).toContainText('Test Eve is in for Test Dan.');
      await expect(page.locator('.md-court')).toContainText('Test Ann + Test Eve v Test Bob + Test Cat');
      await page.locator(`[data-md-score="${SLOT()}|1"]`).click();
      await expect(page.locator('[data-sf="a1"]')).toHaveValue('5');
    });

    test('someone who came in can run match day though they are not on the paid booking', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      store.booked.push(booking([1, 2, 3, 4]));
      store.matchday = { [SLOT()]: { note: '', groups: [{ no: 1, kind: 'match', version: 1, players: [1, 2, 3, 5], a: [1, 5], b: [2, 3], mode: 'fair' }] } };
      store.added.push({ id: 5, name: 'Test Eve', venues: ['si', 'pdl', 'pp'], savedAt: null });
      await at10(page);
      await page.addInitScript(() => { localStorage.setItem('padel.person', '5'); });
      await page.goto(PAGE);
      await page.locator(`[data-day="${today()}"]`).click();
      await expect(page.locator(`[data-md-score="${SLOT()}|1"]`)).toBeVisible();
      await expect(page.locator(`[data-md-swap="${SLOT()}"]`)).toBeVisible();
    });

    // Review of PR #1113: the Worker lets someone on the bench run match day, so the page shows them the tools too.
    test('someone who came in and then went to the bench still sees the match day tools', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      store.booked.push(booking([1, 2, 3, 4]));
      store.matchday = { [SLOT()]: { note: '', sitOut: [5], groups: [{ no: 1, kind: 'match', version: 1, players: [1, 2, 3, 4], a: [1, 4], b: [2, 3], mode: 'fair' }] } };
      store.added.push({ id: 5, name: 'Test Eve', venues: ['si', 'pdl', 'pp'], savedAt: null });
      await at10(page);
      await page.addInitScript(() => { localStorage.setItem('padel.person', '5'); });
      await page.goto(PAGE);
      await page.locator(`[data-day="${today()}"]`).click();
      await expect(page.locator(`[data-md-swap="${SLOT()}"]`)).toBeVisible();
    });

    // Kevin, 2 Jan 2027: a two-player booking only offered "Start match day", which answers "needs at least 4 players".
    test('two players on the booking: singles, with the score form filled in; three players still get match day', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      store.booked.push(booking([1, 3]));
      await openToday(page);
      const card = page.locator('.md');
      await expect(card).toContainText('Singles: Test Ann v Test Cat');
      await expect(page.locator('[data-md-start]')).toHaveCount(0);
      await page.locator(`[data-singles-score="${SLOT()}"]`).click();
      await expect(page.locator('#score-kind')).toHaveValue('singles');
      await expect(page.locator('#score-form')).toBeInViewport();
      await expect(page.locator('[data-sf="a0"]')).toHaveValue('1');
      await expect(page.locator('[data-sf="b0"]')).toHaveValue('3');
      await page.locator('[data-sf="s0a"]').fill('6');
      await page.locator(`[data-singles-score="${SLOT()}"]`).click();    // tapped again: what was typed stays
      await expect(page.locator('[data-sf="s0a"]')).toHaveValue('6');
      await page.locator('[data-sf="s0b"]').fill('3');
      await page.locator('#score-form button[type="submit"]').click();
      await expect.poll(() => store.scoreBodies.length).toBe(1);
      expect(store.scoreBodies[0]).toEqual({ key: expect.any(String), entered_by: 1, played_on: today(), team_a: [1], team_b: [3], sets: [[6, 3]], rated: true });
      expect(store.matchdayBodies).toEqual([]);
      await page.locator(`[data-singles-score="${SLOT()}"]`).click();    // once saved, a tap opens an empty form
      await expect(page.locator('[data-sf="s0a"]')).toHaveValue('');
      await page.locator('[data-sf="s0a"]').fill('4');
      await page.locator('#score-day').selectOption({ label: 'Yesterday' });   // as a form left open overnight reads
      await page.locator(`[data-singles-score="${SLOT()}"]`).click();
      await expect(page.locator('#score-day')).toHaveValue(today());    // this booking is today's: a fresh form, never the other day's
      await expect(page.locator('[data-sf="s0a"]')).toHaveValue('');
      store.removedIds.add(3);                                          // taken off the list: named, with no button that cannot save
      await page.reload();
      await page.locator(`[data-day="${today()}"]`).click();
      await expect(card).toContainText('Singles: Test Ann v Test Cat');
      await expect(page.locator('[data-singles-score]')).toHaveCount(0);
      store.removedIds.delete(3);
      store.booked[0].players = JSON.stringify([1, 3, 4]);
      await page.reload();
      await page.locator(`[data-day="${today()}"]`).click();
      await expect(page.locator(`[data-md-start="${SLOT()}"]`)).toBeVisible();
      await expect(page.locator('[data-singles-score]')).toHaveCount(0);
    });

    test('someone not on a two-player booking sees no score button on it', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      store.booked.push(booking([1, 3]));
      await at10(page);
      await page.addInitScript(() => { localStorage.setItem('padel.person', '2'); });
      await page.goto(PAGE);
      await page.locator(`[data-day="${today()}"]`).click();
      await expect(page.locator('#row-19')).toContainText('Booked by');
      await expect(page.locator('[data-singles-score]')).toHaveCount(0);
    });

    test('a booked hour stays on today\'s list after it has started, so match day is there all game', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      store.booked.push(booking([1, 2, 3, 4]));
      await page.clock.setFixedTime(new Date(`${today()}T20:40:00Z`));
      await page.addInitScript(() => { localStorage.setItem('padel.person', '1'); });
      await page.goto(PAGE);
      await page.locator(`[data-day="${today()}"]`).click();
      await expect(page.locator('#row-19')).toBeVisible();
      await expect(page.locator('#row-18')).toHaveCount(0);
      await expect(page.locator(`[data-md-start="${SLOT()}"]`)).toBeVisible();
      await expect(page.locator(`[data-unbook="${SLOT()}"]`)).toHaveCount(0);   // started: no Undo of the booking
      await page.locator(`[data-slot="${SLOT()}"]`).click();
      await expect(page.locator('#toast')).toContainText('That hour has started.');
    });

    test('a clash with another phone shows the latest court instead of sticking; who sits out is named', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      store.booked.push(booking([1, 2, 3, 4, 5]));
      store.added.push({ id: 5, name: 'Test Eve', venues: ['si', 'pdl', 'pp'], savedAt: null });
      store.matchday = { [SLOT()]: { note: 'Only 12 fit: 1 sit out', sitOut: [5], groups: [kc({ version: 4 })] } };
      await page.route('**/api/matchday', (route) => { store.matchday = { [SLOT()]: { note: '', sitOut: [], groups: [kc({ version: 9, games: 5, streak: 2 })] } }; return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Someone else just recorded a game: here is the latest' }) }); });
      await openToday(page);
      await expect(page.locator('.md')).toContainText('Sitting out: Test Eve');
      await page.locator(`[data-md-win="${SLOT()}|1|kings"]`).click();
      await page.locator(`[data-md-lost="${SLOT()}|1|3"]`).click();
      await expect(page.locator('#toast')).toContainText('Someone else just recorded a game');
      await expect(page.locator('.md-court')).toContainText('(2 in a row)');                   // the latest, read again
      await expect(page.locator('.md-tally')).toContainText('5 games played.');
      await expect(page.locator('[data-md-lost]')).toHaveCount(0);
    });

    // Kevin, 28 Nov 2026: no phones on court, so the points each player won as king go in at the end.
    test('no phone on court: the points go in at the end for everyone, numbers only; then Undo the points', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      store.booked.push(booking([1, 2, 3, 4, 5]));
      store.added.push({ id: 5, name: 'Test Eve', venues: ['si', 'pdl', 'pp'], savedAt: null });
      store.matchday = { [SLOT()]: { note: '', groups: [kc({ version: 2 })] } };
      store.matchdaySeq.push({ [SLOT()]: { note: '', groups: [kc({ version: 3, tallied: true, canUndo: true, points: { 1: 6, 2: 4, 3: 2, 4: 1, 5: 0 } })] } });
      store.matchdaySeq.push({ [SLOT()]: { note: '', groups: [kc({ version: 4 })] } });
      await openToday(page);
      await page.locator(`[data-md-tally-open="${SLOT()}|1"]`).click();
      const court = page.locator('.md-court');
      await expect(court).toContainText('Type the points each player won as king.');
      await expect(court.locator('[data-md-win]')).toHaveCount(0);                            // the tap buttons step aside
      await expect(court.locator('.md-points label')).toHaveText(['Test Ann', 'Test Bob', 'Test Cat', 'Test Dan', 'Test Eve']);
      for (const [id, n] of [[1, '6'], [2, '4'], [3, '2'], [4, '1']]) await page.locator(`[data-md-tally-pt="${SLOT()}|1|${id}"]`).fill(n);
      await page.locator(`[data-md-tally-save="${SLOT()}|1"]`).click();                         // Eve left blank: refused, nothing sent
      await expect(page.locator('#toast')).toHaveText('Type a number for everyone: 0 if they won nothing as king.');
      expect(store.matchdayBodies).toEqual([]);
      await page.locator('#check-now').click();                                                  // a redraw keeps what was typed
      await expect(page.locator(`[data-md-tally-pt="${SLOT()}|1|1"]`)).toHaveValue('6');
      await page.locator(`[data-md-tally-pt="${SLOT()}|1|5"]`).fill('0');
      await page.locator(`[data-md-tally-save="${SLOT()}|1"]`).click();
      await expect(page.locator('.md-tally')).toHaveText('Points typed in at the end: Test Ann 6, Test Bob 4, Test Cat 2, Test Dan 1, Test Eve 0.');
      expect(store.matchdayBodies).toEqual([{ person_id: 1, slot: SLOT(), action: 'kc-tally', group: 1, version: 2, points: { 1: 6, 2: 4, 3: 2, 4: 1, 5: 0 } }]);
      await expect(court.locator('[data-md-win]')).toHaveCount(0);
      await expect(court.locator('[data-md-tally-open]')).toHaveCount(0);
      await page.locator(`[data-md-undo="${SLOT()}|1"]`).click();
      await expect.poll(() => store.matchdayBodies.at(-1)).toEqual({ person_id: 1, slot: SLOT(), action: 'kc-undo', group: 1, version: 3 });
      await expect(page.locator('#toast')).toHaveText('Points taken back.');
      await expect(court.locator('[data-md-tally-open]')).toHaveCount(1);                       // back to a court with no game
    });

    test('typed points survive another phone\'s change to the court while the same players are on it, and go when the line-up changes', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      store.booked.push(booking([1, 2, 3, 4, 5]));
      store.added.push({ id: 5, name: 'Test Eve', venues: ['si', 'pdl', 'pp'], savedAt: null });
      store.matchday = { [SLOT()]: { note: '', groups: [kc({ version: 2 })] } };
      await openToday(page);
      await page.locator(`[data-md-tally-open="${SLOT()}|1"]`).click();
      await page.locator(`[data-md-tally-pt="${SLOT()}|1|1"]`).fill('6');
      // A swap within the court, as the Worker sends it: Ann and Cat change places in every list, players included.
      store.matchday = { [SLOT()]: { note: '', groups: [kc({ version: 3, players: [3, 2, 1, 4, 5], kings: [3, 2], challengers: [1, 4] })] } };
      await page.locator('#check-now').click();
      await expect(page.locator(`[data-md-tally-pt="${SLOT()}|1|1"]`)).toHaveValue('6');
      store.matchday = { [SLOT()]: { note: '', groups: [kc({ version: 0, players: [1, 2, 3, 4, 6], queue: [6], points: { 1: 0, 2: 0, 3: 0, 4: 0, 6: 0 } })] } };   // new teams: Eve swapped out
      await page.locator('#check-now').click();
      await expect(page.locator('[data-md-tally-pt]')).toHaveCount(0);
      await expect(page.locator(`[data-md-tally-open="${SLOT()}|1"]`)).toHaveCount(1);
    });

    test('a court with a game tapped offers no typing in at the end', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19' });
      store.booked.push(booking([1, 2, 3, 4, 5]));
      store.added.push({ id: 5, name: 'Test Eve', venues: ['si', 'pdl', 'pp'], savedAt: null });
      store.matchday = { [SLOT()]: { note: '', groups: [kc({ version: 5, games: 1, streak: 1, canUndo: true, points: { 1: 1, 2: 1, 3: 0, 4: 0, 5: 0 } })] } };
      await openToday(page);
      await expect(page.locator('[data-md-win]')).toHaveCount(2);
      await expect(page.locator('[data-md-tally-open]')).toHaveCount(0);
    });
  });
  // Kevin, 28 Nov 2026: league tables "to make it a bit more of a competitive social experience".
  test.describe('league boards (28 Nov 2026)', () => {
    const boards = {
      ok: true, today: '2026-11-28',
      months: [
        { month: '2026-11', climbers: [{ id: 2, gain: 0.3 }, { id: 1, gain: 0.15 }], kings: [{ id: 3, points: 7, sessions: 2 }], wins: [{ id: 2, won: 3, lost: 0 }, { id: 1, won: 2, lost: 1 }],
          partners: [{ ids: [1, 2], won: 2, played: 2 }], giants: [{ on: '2026-11-10', win: [1, 2], lose: [3, 4], sets: [[6, 2], [6, 3]], chance: 0.24 }], turnedUp: [{ id: 1, sessions: 2 }] },
        { month: '2026-10', climbers: [{ id: 4, gain: 0.42 }], kings: [], wins: [{ id: 3, won: 5, lost: 1 }], partners: [], giants: [], turnedUp: [] },
      ],
    };
    test('the League card shows this month\'s boards, last month\'s winners, and switches month; a 3-win streak gets its badge', async ({ page }) => {
      const levels = { players: [{ id: 1, level: 3.1, matches: 4, reliability: 20, last: 0.1, streak: 3 }, { id: 2, level: 3.4, matches: 4, reliability: 20, last: 0.2, streak: 2 }], scores: [] };
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19', boards, levels });   // readyAt brings Cat (3) and Dan (4)
      await openAsTestAnn(page);
      const card = page.locator('#boards-card');
      await expect(card.locator('#board-winners')).toHaveText('October 2026 winners: Climber: Test Dan (+0.42), Most wins: Test Cat (5).');
      await expect(card.locator('#boards')).toContainText('November 2026, so far.');
      await expect(card.locator('.boards h3')).toHaveText(['Climbers', 'Kings of the month', 'Match wins', 'Best partnership', 'Giant killer', 'Turned up most']);
      await expect(card.locator('.boards ol').nth(0).locator('li')).toHaveText(['Test Bob +0.30', 'Test Ann +0.15']);
      await expect(card.locator('.boards ol').nth(1).locator('li')).toHaveText(['Test Cat 7 points (2 sessions)']);
      await expect(card.locator('.boards ol').nth(2).locator('li')).toHaveText(['Test Bob 3 won, 0 lost', 'Test Ann 2 won, 1 lost']);
      await expect(card.locator('.boards ol').nth(3).locator('li')).toHaveText(['Test Ann + Test Bob 2 wins from 2']);
      await expect(card.locator('.boards ol').nth(4).locator('li')).toContainText('Test Ann + Test Bob beat Test Cat + Test Dan 6-2 6-3, a 24% chance');
      await expect(card.locator('.boards ol').nth(5).locator('li')).toHaveText(['Test Ann 2 sessions']);
      await card.locator('[data-board-month="1"]').click();
      await expect(card.locator('[data-board-month="1"]')).toHaveAttribute('aria-pressed', 'true');
      await expect(card.locator('#boards')).toContainText('October 2026.');
      await expect(card.locator('.boards ol').nth(1).locator('li')).toHaveText(['Nobody yet.']);
      await expect(card.locator('.boards ol').nth(0).locator('li')).toHaveText(['Test Dan +0.42']);
      // The Levels table: Ann has won 3 in a row, Bob 2 (no badge).
      await expect(page.locator('#league li', { hasText: 'Test Ann' }).locator('.badge')).toHaveText('3 in a row');
      await expect(page.locator('#league li', { hasText: 'Test Bob' }).locator('.badge')).toHaveCount(0);
      expect(store.boardsCalls).toBe(1);                                              // read once when the page opens
    });

    test('a saved score reads the boards again; a board that cannot be read says so in its card', async ({ page }) => {
      const store = await mockPadel(page, { siClosedFrom: 7, readyAt: '19', boards });
      await openAsTestAnn(page);
      await expect(page.locator('#boards')).toContainText('November 2026, so far.');
      await expect.poll(() => store.boardsCalls).toBe(1);
      await page.locator('[data-score-open]').click();
      await page.locator('[data-sf="a1"]').selectOption('2');
      await page.locator('[data-sf="b0"]').selectOption('3');
      await page.locator('[data-sf="b1"]').selectOption('4');
      await page.locator('[data-sf="s0a"]').fill('6');
      await page.locator('[data-sf="s0b"]').fill('2');
      await page.locator('[data-sf="s1a"]').fill('6');
      await page.locator('[data-sf="s1b"]').fill('3');
      await page.locator('#score-form button[type="submit"]').click();
      await expect.poll(() => store.scoreBodies.length).toBe(1);
      await expect.poll(() => store.boardsCalls).toBe(2);
      // A refresh that fails keeps the boards shown and says they are from earlier.
      await page.route('**/api/boards', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Boards are down' }) }));
      await page.locator('[data-score-open]').click();
      await page.locator('[data-sf="a1"]').selectOption('2');
      await page.locator('[data-sf="b0"]').selectOption('3');
      await page.locator('[data-sf="b1"]').selectOption('4');
      await page.locator('[data-sf="s0a"]').fill('6');
      await page.locator('[data-sf="s0b"]').fill('1');
      await page.locator('[data-sf="s1a"]').fill('6');
      await page.locator('[data-sf="s1b"]').fill('1');
      page.once('dialog', (d) => d.accept());                                        // the same four again today: the page asks first
      await page.locator('#score-form button[type="submit"]').click();
      await expect.poll(() => store.scoreBodies.length).toBe(2);
      await expect(page.locator('#boards')).toContainText("Couldn't refresh the boards: Boards are down These are from earlier.");
      await expect(page.locator('#boards')).toContainText('November 2026, so far.');
      await page.reload();
      await expect(page.locator('#boards')).toHaveText("Couldn't load the boards: Boards are down");
    });
  });
});

