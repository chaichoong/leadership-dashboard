// The padel group's Worker (workers/padel, Kevin approved the plan on 27 Oct 2026). These drive the
// REAL parsers and the REAL request handler. The venue pages are live copies saved on 27 Oct 2026
// (tests/fixtures/padel): Matchi St Ives (2619) and PDL (3122) for Wed 28 Oct, St Ives for Thu 5 Nov
// (beyond its 7-day window), and the Pulse Padel availability reply for 27 Oct to 2 Nov. Every
// person in here is invented. The alert rules run twice: on a Map-backed repo, and on the Worker's
// own makeRepo SQL over an in-memory SQLite database built from workers/padel/schema.sql.
//
// Second pass (27 Oct 2026): Matchi refuses Cloudflare, so St Ives and PDL now arrive from the Mac
// (POST /api/courts with the robot key) and the Worker reads Pulse only. Each review finding fixed
// in that pass has its own test below, named with the finding's number.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import worker from '../workers/padel/worker.js';
import {
  parseMatchi, parsePulse, hoursFromStarts, londonParts, londonDates, londonMidnightMs, computeState,
  decideAlerts, handleRequest, makeRepo, cleanName, cleanSlots, alertText, venueConfig, callerKey,
  readPulse, checkAlerts, assembleAvailability, VERSION, RELAY_PENDING, matchiFresh, parseGladstone, parsePlaytomic, bookUrl, SIGNED_OUT_MARK, WAITING_MARK,
  levelChanges, matchResult, decayedLevel, cleanLevel, cleanScore, kFactor, expectedWin, setDone, FEEDBACK_MS,
  formatPlan, bestPairs, splitGroups, kcStart, kcApply, capSession, pairChanges, partnerCounts, KC_SESSION_CAP,
  cleanTally, tallyChanges, recentWeight, KC_TALLY_STEP,
  pointsResult, pointsChanges, POINTS_PER_MATCH, KC_WEIGHT, isPointsGame,
  monthBoards, awardsText, monthBefore, monthLabel, computeLevels, scoreView, applySubs, MATCH_DAY_MAX,
} from '../workers/padel/padel.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (f) => readFileSync(resolve(ROOT, 'tests/fixtures/padel', f), 'utf8');
const ST_IVES = fixture('matchi-2619-2026-10-28.html');
const PDL = fixture('matchi-3122-2026-10-28.html');
const CLOSED = fixture('matchi-2619-2026-11-05.html');
const ST_IVES_TODAY = fixture('matchi-2619-2026-10-27.html');    // read live on 27 Oct 2026 at 13:10
const PDL_TODAY = fixture('matchi-3122-2026-10-27.html');
const PULSE = JSON.parse(fixture('pulse-search.json'));
const GLADSTONE = JSON.parse(fixture('gladstone-sessions-2026-11-03.json'));   // the University feed for 3 to 6 Nov, read 29 Oct 2026
const countClass = (html, cls) => (html.match(new RegExp(`class="slot ${cls}"`, 'g')) || []).length;

// 09:45 London on Tue 27 Oct 2026 (GMT since 25 Oct): the window is 27 Oct to 2 Nov.
const NOW = Date.parse('2026-10-27T09:45:00Z');
const ROBOT = 'robot0000111122223333444455556666';
const ADMIN = 'admin0000111122223333444455556666';
const RELAY_OK = JSON.stringify({ ok: true, sent: [{ email: 'kevin@runpreneur.org.uk', ok: true, ts: '1793000000.000100', error: null }], refused: [] });
const iso = (ms) => new Date(ms).toISOString();
const MIN = 60 * 1000;

describe('fixtures are the live pages they claim to be (controls)', () => {
  it('St Ives 28 Oct: 31 free, 8 booked, 6 cannot-start cells', () => {
    expect([countClass(ST_IVES, 'free'), countClass(ST_IVES, 'red'), countClass(ST_IVES, 'can-not-start')]).toEqual([31, 8, 6]);
  });
  it('PDL 28 Oct: 25 free (2 on the Singles Court), 46 booked, 12 cannot-start cells', () => {
    expect([countClass(PDL, 'free'), countClass(PDL, 'red'), countClass(PDL, 'can-not-start')]).toEqual([25, 46, 12]);
    expect((PDL.match(/Available<br>Singles Court<br>/g) || []).length).toBe(2);
  });
  it('St Ives 5 Nov has no slot cells at all, only the booking-window message', () => {
    expect((CLOSED.match(/class="slot/g) || []).length).toBe(0);
    expect(CLOSED).toMatch(/allows bookings no more than 7 days in the future/);
  });
});

const table = (cells) => `<div class="schedule"><table id="schedule-table"><tr>${cells}</tr></table></div>`;
describe('parseMatchi', () => {
  it('worked example 1: St Ives Court 1 at 07:00 is free, can start, 60 min', () => {
    const r = parseMatchi(ST_IVES);
    expect(r.status).toBe('ok');
    // The best court from 07:00 is open for three hours or more: the longest booking shown is the cap
    // (Court 1's own run ends at 09:30; the length is the best court's, the legend says so).
    expect(r.starts['07:00']).toEqual({ courts: 2, min: 60, max: 180, names: ['Court 1', 'Court 2'] });
    // 16:30 on Court 1: the 16:30 cell plus the 17:00 cannot-start cell, then booked: 60 minutes at most.
    expect(r.starts['16:30']).toEqual({ courts: 1, min: 60, max: 60, names: ['Court 1'] });
    // Every one of the 31 free cells can start and sits on a doubles court.
    expect(Object.values(r.starts).reduce((n, s) => n + s.courts, 0)).toBe(31);
    // 17:00 to 21:00 are booked or cannot start on both courts.
    expect(Object.keys(r.starts).filter((t) => t >= '17:00')).toEqual([]);
  });

  it('worked example 2: PDL 09:00 counts three doubles courts, never the Singles Court', () => {
    const r = parseMatchi(PDL);
    expect(r.status).toBe('ok');
    expect(r.starts['09:00']).toEqual({ courts: 3, min: 60, max: 180, names: ['Court 1', 'Court 2', 'Court 3'] });
    // Court 1's 09:00 start is the 90-minute one; the hour still reads free with min <= 90.
    expect(PDL).toMatch(/data-slot-min-duration="90"\s+data-slot-can-start="true"\s+title="Available<br>Court 1<br> 09:00 - 10:30"/);
    expect(hoursFromStarts(r.starts)['09']).toEqual({ free: true, min: 60, max: 180, courts: 3, starts: ['09:00', '09:30'], mins: [60, 60], maxs: [180, 180], courtsBy: [3, 3] });
    // Court 1 10:30 is booked ("slot red"): the 10:30 start is Court 3's alone, open until 13:00 (150 min).
    expect(r.starts['10:30']).toEqual({ courts: 1, min: 60, max: 150, names: ['Court 3'] });
    // The Singles Court's free 09:00 and 12:00 are ignored.
    expect(r.starts['12:00']).toEqual({ courts: 2, min: 60, max: 60, names: ['Court 2', 'Court 3'] });
    expect(Object.values(r.starts).some((s) => s.names.some((n) => /single/i.test(n)))).toBe(false);
    // 25 free cells minus 2 singles = 23 starts; the 12 cannot-start cells add none.
    expect(Object.values(r.starts).reduce((n, s) => n + s.courts, 0)).toBe(23);
  });

  it('worked example 3: St Ives 5 Nov is closed ("not open yet")', () => {
    expect(parseMatchi(CLOSED)).toEqual({ status: 'closed' });
  });

  it('reads a cell whatever the attribute order and with newlines in the title', () => {
    const html = table(`<td title="Available<br>
        Court 2<br>
        18:30 - 20:00" data-slot-can-start="true" data-slot-min-duration="90" class="slot free"></td>
      <td class="slot free" data-slot-can-start="false" data-slot-min-duration="60" title="Available<br>Court 1<br> 19:00 - 20:00"></td>`);
    expect(parseMatchi(html)).toEqual({ status: 'ok', starts: { '18:30': { courts: 1, min: 90, max: 90, names: ['Court 2'] } } });
  });

  it('F3: class="free slot" still parses as free (class order carries no meaning)', () => {
    const html = table('<td class="free slot" data-slot-can-start="true" data-slot-min-duration="60" title="Available<br>Court 1<br>19:00 - 20:00"></td>');
    expect(parseMatchi(html)).toEqual({ status: 'ok', starts: { '19:00': { courts: 1, min: 60, max: 60, names: ['Court 1'] } } });
  });

  it('the longest booking from a start is the open run on that court: free and cannot-start cells count, a booked cell ends it', () => {
    const cell = (cls, court, t, extra = '') => `<td class="slot ${cls}" ${extra} title="Available<br>${court}<br>${t} - 20:00"></td>`;
    const start = (court, t) => cell('free', court, t, 'data-slot-can-start="true" data-slot-min-duration="60"');
    // Court 1: 19:00 free, 19:30 free, 20:00 cannot start, 20:30 booked -> 90 minutes from 19:00.
    // Court 2: 19:00 free, 19:30 booked -> 60 minutes (the minimum booking, longer than the single open cell).
    const html = `<div class="schedule"><table><tr>${start('Court 1', '19:00')}${start('Court 1', '19:30')}<td class="slot can-not-start"></td><td class="slot red"></td></tr>`
      + `<tr>${start('Court 2', '19:00')}<td class="slot red"></td></tr></table></div>`;
    const r = parseMatchi(html);
    expect(r.starts['19:00']).toEqual({ courts: 2, min: 60, max: 90, names: ['Court 1', 'Court 2'] });
    expect(r.starts['19:30']).toEqual({ courts: 1, min: 60, max: 60, names: ['Court 1'] });
    // Eight open cells in a row: the cap, never more.
    const long = `<div class="schedule"><table><tr>${start('Court 1', '07:00')}${'<td class="slot free"></td>'.repeat(8)}</tr></table></div>`;
    expect(parseMatchi(long).starts['07:00'].max).toBe(180);
    // A row never leaks into the next: Court 2's open cells do not lengthen Court 1's run.
    const rows = `<div class="schedule"><table><tr>${start('Court 1', '19:00')}<td class="slot red"></td></tr><tr><td class="slot free"></td><td class="slot free"></td></tr></table></div>`;
    expect(parseMatchi(rows).starts['19:00'].max).toBe(60);
    // An upper-case <TR> still starts a row (no leak across courts).
    expect(parseMatchi(rows.replace('<tr><td class="slot free">', '<TR><td class="slot free">')).starts['19:00'].max).toBe(60);
    // A "<tr" inside an attribute, a comment or a script never splits a court's row.
    const split = (junk) => `<div class="schedule"><table><tr>${start('Court 1', '19:00')}${junk}<td class="slot free"></td><td class="slot free"></td><td class="slot red"></td></tr></table></div>`;
    expect(parseMatchi(split('<td class="slot can-not-start" title="x<tr>y"></td>')).starts['19:00'].max).toBe(120);
    expect(parseMatchi(split('<span title="<tr>"></span>')).starts['19:00'].max).toBe(90);
    expect(parseMatchi(split('<style>.a<tr{}</style>')).starts['19:00'].max).toBe(90);
    expect(parseMatchi(split('<constructor></constructor>')).starts['19:00'].max).toBe(90);   // a tag named like an object property
    expect(parseMatchi(split('<!-- <tr> -->')).starts['19:00'].max).toBe(90);
    expect(parseMatchi(split('<script>var s = "<tr>";</script>')).starts['19:00'].max).toBe(90);
  });

  it('F3 and item 3: a court cell of a kind the parser does not know is an error, never "no court free"', () => {
    const html = table('<td class="slot vacant" data-slot-can-start="true" data-slot-min-duration="60" title="Available<br>Court 1<br>19:00 - 20:00"></td><td class="slot taken"></td>');
    expect(parseMatchi(html)).toEqual({ status: 'error', reason: 'unknown court cell' });
    // An empty schedule table is an error too (it used to read as "closed").
    expect(parseMatchi(table(''))).toEqual({ status: 'error', reason: 'no court cells recognised' });
    // A renamed class on a live page: one "slot red" becomes "slot booked".
    expect(parseMatchi(ST_IVES_TODAY.replace('class="slot red"', 'class="slot booked"'))).toEqual({ status: 'error', reason: 'unknown court cell' });
  });

  it('item 3: today\'s live pages (27 Oct, past hours not-available) parse, the not-available cells ignored', () => {
    expect([countClass(ST_IVES_TODAY, 'free'), countClass(ST_IVES_TODAY, 'red'), countClass(ST_IVES_TODAY, 'can-not-start'), countClass(ST_IVES_TODAY, 'not-available')]).toEqual([13, 5, 3, 26]);
    expect([countClass(PDL_TODAY, 'free'), countClass(PDL_TODAY, 'red'), countClass(PDL_TODAY, 'can-not-start'), countClass(PDL_TODAY, 'not-available')]).toEqual([7, 29, 6, 39]);
    const si = parseMatchi(ST_IVES_TODAY);
    expect(si.status).toBe('ok');
    expect(Object.values(si.starts).reduce((n, x) => n + x.courts, 0)).toBe(13);
    expect(Object.keys(si.starts).sort()[0]).toBe('13:30');            // nothing before the time the page was read
    const pdl = parseMatchi(PDL_TODAY);
    expect(pdl.status).toBe('ok');
    expect(Object.values(pdl.starts).reduce((n, x) => n + x.courts, 0)).toBe(7);
  });

  it('F4: a free, bookable cell whose title cannot be read makes the day an error', () => {
    const html = table('<td class="slot red"></td><td class="slot free" data-slot-can-start="true" data-slot-min-duration="60" title="Ledig<br>Bana 1<br>19.00"></td>');
    expect(parseMatchi(html)).toEqual({ status: 'error', reason: 'a free court cell could not be read' });
  });

  it('F4: a free, bookable cell with no minimum booking makes the day an error', () => {
    const html = table('<td class="slot free" data-slot-can-start="true" title="Available<br>Court 1<br>19:00 - 20:00"></td>');
    expect(parseMatchi(html)).toEqual({ status: 'error', reason: 'a free court cell has no minimum booking' });
  });

  it('a schedule with only not-available cells is open with no courts (grey), not closed', () => {
    expect(parseMatchi(table('<td class="slot not-available" title="x"></td>'))).toEqual({ status: 'ok', starts: {} });
  });

  it('anything that is not a schedule page is an error, never closed', () => {
    expect(parseMatchi('<html><body>Please log in</body></html>')).toEqual({ status: 'error', reason: 'not a schedule page' });
    expect(parseMatchi('<div class="schedule"><p>Maintenance</p></div>')).toEqual({ status: 'error', reason: 'no court cells recognised' });
    expect(parseMatchi(undefined).status).toBe('error');
  });
});

describe('parseGladstone (the University feed, read live on 29 Oct 2026)', () => {
  const DATES = ['2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07'];
  it('matches the University calendar for Tue 3 Nov, hour by hour (read in the browser the same day)', () => {
    const r = parseGladstone(GLADSTONE, DATES, Date.parse('2026-10-29T12:00:00Z'));
    // The portal's calendar for 3 Nov offered "Book now" at: 07 (both courts), 08 (both), 09 (Court 2),
    // 11 (Court 2), 14 (Court 1), 15 (Court 1), 17 (Court 2), 21 (Court 1).
    expect(r['2026-11-03']).toEqual({ status: 'ok', starts: {
      '07:00': { courts: 2, min: 60, max: 180 }, '08:00': { courts: 2, min: 60, max: 120 }, '09:00': { courts: 1, min: 60, max: 60 },
      '11:00': { courts: 1, min: 60, max: 60 }, '14:00': { courts: 1, min: 60, max: 120 }, '15:00': { courts: 1, min: 60, max: 60 },
      '17:00': { courts: 1, min: 60, max: 60 }, '21:00': { courts: 1, min: 60, max: 60 },
    } });
    // 6 Nov is beyond a non-member's 7 days: every slot is before its window, so "not open yet".
    expect(r['2026-11-06']).toEqual({ status: 'closed' });
    // 7 Nov is not in the reply at all: an error, never "no court free".
    expect(r['2026-11-07']).toEqual({ status: 'error', reason: 'day not in the reply' });
  });
  it('a reply it does not recognise is an error on every day, never guessed slots', () => {
    expect(parseGladstone({}, ['2026-11-03'])).toEqual({ '2026-11-03': { status: 'error', reason: 'unexpected shape' } });
    expect(parseGladstone([{ id: 'SOMETHING_ELSE', locations: [] }], ['2026-11-03'])).toEqual({ '2026-11-03': { status: 'error', reason: 'no padel court hire in the reply' } });
    const broken = JSON.parse(JSON.stringify(GLADSTONE));
    delete broken[0].locations[0].slots;
    expect(parseGladstone(broken, ['2026-11-03'])['2026-11-03']).toEqual({ status: 'error', reason: 'unexpected shape' });
  });
  it('a court named singles never counts, and a taken slot ends the longest booking', () => {
    const slot = (start, status, inCentre = 1) => ({ startTime: start, endTime: start.replace(':00:00Z', ':59:59Z'), status, availability: { inCentre }, isBeforeTimetableSlotBookablePeriod: false });
    const reply = [{ id: 'USCAPADWO02', locations: [
      { locationNameToDisplay: 'Padel Tennis Court 1', slots: [slot('2026-11-03T19:00:00Z', 'Available'), slot('2026-11-03T20:00:00Z', 'Unavailable', 0)] },
      { locationNameToDisplay: 'Singles Court', slots: [slot('2026-11-03T19:00:00Z', 'Available'), slot('2026-11-03T20:00:00Z', 'Available')] },
    ] }];
    expect(parseGladstone(reply, ['2026-11-03'])['2026-11-03']).toEqual({ status: 'ok', starts: { '19:00': { courts: 1, min: 60, max: 60 } } });
  });
  it('the longest booking needs slots that follow on exactly; a start listed twice is one court; a slot past its online cut-off is not free (review of PR #854)', () => {
    const slot = (start, mins = 60, extra = {}) => ({ startTime: start, endTime: new Date(Date.parse(start) + mins * 60000 - 1000).toISOString(), status: 'Available', availability: { inCentre: 1 }, isBeforeTimetableSlotBookablePeriod: false, ...extra });
    const day = (slots, nowMs) => parseGladstone([{ id: 'USCAPADWO02', locations: [{ locationNameToDisplay: 'Padel Tennis Court 1', slots }] }], ['2026-11-03'], nowMs)['2026-11-03'];
    // Out of order, a gap at 20:00, and 19:00 listed twice: 18:00 runs 120 minutes, 21:00 stands alone, one court each.
    expect(day([slot('2026-11-03T21:00:00Z'), slot('2026-11-03T19:00:00Z'), slot('2026-11-03T18:00:00Z'), slot('2026-11-03T19:00:00Z')])).toEqual({ status: 'ok', starts: {
      '18:00': { courts: 1, min: 60, max: 120 }, '19:00': { courts: 1, min: 60, max: 60 }, '21:00': { courts: 1, min: 60, max: 60 },
    } });
    // Five hours in a row: the cap, 180.
    expect(day(['07', '08', '09', '10', '11'].map((h) => slot(`2026-11-03T${h}:00:00Z`)))['starts']['07:00'].max).toBe(180);
    // Half-hour slots at 19:00 and 20:00 with nothing at 19:30 do not follow on: 30 minutes each.
    expect(day([slot('2026-11-03T19:00:00Z', 30), slot('2026-11-03T20:00:00Z', 30)])['starts']['19:00']).toEqual({ courts: 1, min: 30, max: 30 });
    // A slot of more than 180 minutes (or one ending a day later) is an unreadable reply, never a 240-minute booking.
    expect(day([slot('2026-11-03T07:00:00Z', 240)])).toEqual({ status: 'error', reason: 'unexpected shape' });
    expect(day([slot('2026-11-03T07:00:00Z', 1500)])).toEqual({ status: 'error', reason: 'unexpected shape' });
    // Half-hour slots: three in a row is 90 minutes, not 180.
    expect(day([slot('2026-11-03T19:00:00Z', 30), slot('2026-11-03T19:30:00Z', 30), slot('2026-11-03T20:00:00Z', 30)])['starts']['19:00']).toEqual({ courts: 1, min: 30, max: 90 });
    // 18:40 London: the 19:00 slot closed for online booking at 18:30, the 20:00 slot has not.
    const cutOff = [slot('2026-11-03T19:00:00Z', 60, { bookableUntil: '2026-11-03T18:30:00Z' }), slot('2026-11-03T20:00:00Z', 60, { bookableUntil: '2026-11-03T19:30:00Z' })];
    expect(Object.keys(day(cutOff, Date.parse('2026-11-03T18:40:00Z')).starts)).toEqual(['20:00']);
    expect(Object.keys(day(cutOff, Date.parse('2026-11-03T18:00:00Z')).starts)).toEqual(['19:00', '20:00']);
  });
  it('London time: in summer a 06:00 UTC slot is the 07:00 London start', () => {
    const reply = [{ id: 'USCAPADWO02', locations: [{ locationNameToDisplay: 'Padel Tennis Court 1', slots: [{ startTime: '2026-07-01T06:00:00Z', endTime: '2026-07-01T06:59:59Z', status: 'Available', availability: { inCentre: 1 }, isBeforeTimetableSlotBookablePeriod: false }] }] }];
    expect(Object.keys(parseGladstone(reply, ['2026-07-01'])['2026-07-01'].starts)).toEqual(['07:00']);
  });
});

describe('parsePulse (the saved live reply)', () => {
  it('Wed 28 Oct starts match the widget read on 27 Oct 2026', () => {
    const r = parsePulse(PULSE.json, NOW);
    expect(r.status).toBe('ok');
    expect(Object.keys(r.byDate)).toEqual(londonDates(NOW, 7));          // the saved reply covers 7 days
    expect(Object.keys(r.byDate['2026-10-28']).sort()).toEqual([
      '07:00', '08:00', '08:30', '09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '12:00', '12:30', '13:00', '13:30', '15:30', '16:30', '17:00', '21:30',
    ]);
    // Each court lists the lengths it sells from that start: 60 to 120 at 07:00, 90 only at 21:30.
    expect(r.byDate['2026-10-28']['07:00']).toEqual({ courts: 3, min: 60, max: 120 });
    expect(r.byDate['2026-10-28']['21:30']).toEqual({ courts: 2, min: 90, max: 90 });
  });

  it('drops starts earlier than now, as the widget does', () => {
    const r = parsePulse(PULSE.json, Date.parse('2026-10-27T15:00:00Z'));
    expect(Object.keys(r.byDate['2026-10-27']).every((t) => t >= '15:00')).toBe(true);
  });

  it('a reply it does not recognise is an error, never guessed slots', () => {
    expect(parsePulse({}, NOW)).toEqual({ status: 'error', reason: 'unexpected shape' });
    expect(parsePulse({ availableSlots: { '2026-10-28T19:00:00.000Z': 3 } }, NOW)).toEqual({ status: 'error', reason: 'unexpected shape' });
    expect(parsePulse({ availableSlots: { 'not a date': [] } }, NOW)).toEqual({ status: 'error', reason: 'unexpected shape' });
  });

  it('a singles court never counts', () => {
    const r = parsePulse({ availableSlots: { '2026-10-28T19:00:00.000Z': [{ name: 'Singles Court', size: 'SingleRegular', durations: [{ minutes: 60 }] }] } }, NOW);
    expect(r).toEqual({ status: 'ok', byDate: {} });
  });
});

describe('readPulse: only an HTTP 400 tries the next body format (F5)', () => {
  const dates = londonDates(NOW);
  const stub = (answer) => {
    const calls = [];
    const f = vi.fn(async (url, init) => { calls.push(JSON.parse(init.body)); return answer(calls.length, JSON.parse(init.body)); });
    return { f, calls };
  };
  it('a 503 makes exactly one call and keeps the real reason', async () => {
    const { f } = stub(() => new Response('down', { status: 503 }));
    expect(await readPulse(f, 'club', dates, NOW, 'orpc')).toEqual({ status: 'error', reason: 'HTTP 503' });
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('a 429, a timeout and an unknown shape each stop at one call', async () => {
    let s = stub(() => new Response('slow', { status: 429 }));
    expect((await readPulse(s.f, 'club', dates, NOW)).reason).toBe('HTTP 429');
    expect(s.f).toHaveBeenCalledTimes(1);
    s = stub(() => { throw new DOMException('signal timed out', 'TimeoutError'); });
    expect((await readPulse(s.f, 'club', dates, NOW)).reason).toBe('timed out');
    expect(s.f).toHaveBeenCalledTimes(1);
    s = stub(() => new Response('{"json":{"availableSlots":7}}', { status: 200 }));
    expect((await readPulse(s.f, 'club', dates, NOW)).reason).toBe('unexpected shape');
    expect(s.f).toHaveBeenCalledTimes(1);
  });
  it('a 400 (body format refused) moves on, and the format that worked is reported', async () => {
    const { f, calls } = stub((n, body) => (body.json ? new Response(JSON.stringify(PULSE), { status: 200 }) : new Response('{"json":{"code":"BAD_REQUEST"}}', { status: 400 })));
    const r = await readPulse(f, 'club', dates, NOW, 'plain');
    expect(r.status).toBe('ok');
    expect(r.format).toBe('orpc');
    expect(calls.map((c) => (c.json ? 'orpc' : 'plain'))).toEqual(['plain', 'orpc']);
  });
});

describe('London time without Intl', () => {
  it('matches Intl Europe/London for every half hour of 2025 to 2027', () => {
    const dtf = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const bad = [];
    for (let ms = Date.UTC(2025, 0, 1); ms < Date.UTC(2028, 0, 1); ms += 30 * 60 * 1000) {
      const p = {};
      for (const x of dtf.formatToParts(new Date(ms))) p[x.type] = x.value;
      const a = londonParts(ms);
      if (a.date !== `${p.year}-${p.month}-${p.day}` || a.hh !== p.hour || a.mm !== p.minute) bad.push(new Date(ms).toISOString());
    }
    expect(bad).toEqual([]);
  });
  it('London midnight in summer is 23:00 UTC the day before', () => {
    expect(new Date(londonMidnightMs('2026-07-01')).toISOString()).toBe('2026-06-30T23:00:00.000Z');
    expect(new Date(londonMidnightMs('2026-10-27')).toISOString()).toBe('2026-10-27T00:00:00.000Z');
  });
  it('the 7 days start today in London, even at 23:30 UTC in summer', () => {
    expect(londonDates(Date.parse('2026-07-31T23:30:00Z'))[0]).toBe('2026-08-01');
    expect(londonDates(NOW, 7)).toEqual(['2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02']);
  });
  it('the window is 14 days: today and the 13 days after, across the clock change', () => {
    const d = londonDates(NOW);
    expect(d).toHaveLength(14);
    expect([d[0], d[6], d[7], d[13]]).toEqual(['2026-10-27', '2026-11-02', '2026-11-03', '2026-11-09']);
    expect(londonDates(Date.parse('2026-03-25T12:00:00Z'))[13]).toBe('2026-04-07');   // over the spring change
  });
});

describe('input checks', () => {
  it('names: trimmed, spaces collapsed, 2 to 30 characters, letters, spaces, hyphens, apostrophes', () => {
    expect(cleanName('  Ann   Marie ')).toEqual({ name: 'Ann Marie' });
    expect(cleanName("Siobhán O'Neil-Smith")).toEqual({ name: "Siobhán O'Neil-Smith" });
    expect(cleanName('A').error).toBeTruthy();
    expect(cleanName('x'.repeat(31)).error).toBeTruthy();
    expect(cleanName('<b>Bob</b>').error).toBeTruthy();
    expect(cleanName('Bob2').error).toBeTruthy();
  });
  it('F15/F16/S9: Latin letters only, at least two of them; a curly apostrophe is stored straight', () => {
    expect(cleanName('Zoë Ørsted')).toEqual({ name: 'Zoë Ørsted' });
    expect(cleanName('Test O’Neil')).toEqual({ name: "Test O'Neil" });
    expect(cleanName('Zoë')).toEqual({ name: 'Zoë' });                 // a decomposed ë is stored composed
    for (const bad of ['Аnn', '李雷', 'Ann😀', '--', "' -", 'A-', 'Ann×Bob', 'Ann_B', 'Ann.B']) {
      expect(cleanName(bad).error, bad).toBeTruthy();
    }
  });
  it('slots: only the next 14 days, hours 07 to 21', () => {
    const dates = londonDates(NOW);
    expect(cleanSlots(['2026-10-28|07', '2026-11-09|21', '2026-10-28|07'], dates)).toEqual({ slots: ['2026-10-28|07', '2026-11-09|21'] });
    for (const bad of ['2026-11-10|10', '2026-10-28|06', '2026-10-28|22', '2026-10-28 07', '2026-10-28|7']) {
      expect(cleanSlots([bad], dates).error, bad).toBeTruthy();
    }
    expect(cleanSlots('2026-10-28|07', dates).error).toBeTruthy();
  });
  it('F11: a past-dated slot is dropped, not a reason to refuse the list (a page open over midnight)', () => {
    const dates = londonDates(NOW);
    expect(cleanSlots(['2026-10-26|20', '2026-10-26|21', '2026-10-27|20'], dates)).toEqual({ slots: ['2026-10-27|20'] });
    expect(cleanSlots(['2026-10-26|23'], dates).error).toBeTruthy();            // still not an hour we offer
  });
  it('F17: callerKey copies property-manager: IPv4 inside IPv6 is counted as itself', () => {
    expect(callerKey('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(callerKey('::ffff:1.2.3.4')).not.toBe(callerKey('::ffff:5.6.7.8'));
    expect(callerKey('2001:db8:1:2:aaaa::1')).toBe(callerKey('2001:db8:1:2:bbbb::9'));
    expect(callerKey('2001:db8:1:3::1')).not.toBe(callerKey('2001:db8:1:2::1'));
    expect(callerKey('1.2.3.4')).toBe('1.2.3.4');
    expect(callerKey('')).toBe('unknown');
  });
});

// ── Repos: the brief's Map-backed one, and the Worker's real SQL on SQLite ──
function mapRepo() {
  const people = new Map();
  let nextId = 1;
  const votes = new Map();
  const booked = new Map();
  const alerts = new Map();
  const rate = new Map();
  const cache = new Map();
  const out = (p) => ({ id: p.id, name: p.name, venues: p.venues.split(',').filter(Boolean), savedAt: p.votes_at || null, ...(p.real_name ? { realName: p.real_name } : {}), ...(p.removed_at ? { removedAt: p.removed_at } : {}) });
  const onList = () => [...people.values()].filter((p) => !p.removed_at);
  return {
    rows: { alerts: () => [...alerts.values()], people: () => [...people.values()], votes: () => [...votes.values()], rate: () => [...rate.values()] },
    putAlert: (row) => alerts.set(row.slot, { names: '', venues: '', relay_reply: null, ...row }),
    repo: {
      async listPeople() { return onList().sort((a, b) => a.name.localeCompare(b.name)).map(out); },
      async listAllPeople() { return [...people.values()].sort((a, b) => a.name.localeCompare(b.name)).map(out); },
      async removePerson(id, now) { const p = people.get(id); if (!p || p.removed_at) return false; p.removed_at = now; return true; },
      async restorePerson(id) { const p = people.get(id); if (!p || !p.removed_at || onList().length >= 40) return false; p.removed_at = null; return true; },
      // Levels and scores are tested on the real SQL (makeRepo over SQLite) below; this copy only answers the reads.
      async listLevels() { return [...people.values()].map((p) => ({ id: p.id, level: null, level_matches: 0, level_active_at: null })); },
      async listMatches() { return []; },
      async listMatchesIn() { return []; },
      async lastScoreBefore() { return null; },
      async listFeedback() { return []; },
      async listSessions() { return []; },
      async listSessionsFrom() { return []; },
      async listAttendance() { return []; },
      async getPerson(id) { return people.has(id) && !people.get(id).removed_at ? out(people.get(id)) : null; },
      async countPeople() { return onList().length; },
      async addPerson(name, now) {
        let p = [...people.values()].find((x) => x.name.toLowerCase() === name.toLowerCase());
        if (!p) { p = { id: nextId++, name, venues: 'si,pdl,pp,cu,tr', created_at: now }; people.set(p.id, p); }
        return out(p);
      },
      async setVenues(id, venues) { const p = people.get(id); if (!p || p.removed_at) return false; p.venues = venues.join(','); return true; },
      async listVotes(from) { return [...votes.values()].filter((v) => v.slot >= from).map(({ person_id, slot }) => ({ person_id, slot })); },
      async applyVotes(pid, add, remove, now) {
        if (!add.length && !remove.length) return;
        for (const s of add) if (!votes.has(`${pid}|${s}`)) votes.set(`${pid}|${s}`, { person_id: pid, slot: s, created_at: now });
        for (const s of remove) votes.delete(`${pid}|${s}`);
        if (people.has(pid)) people.get(pid).votes_at = now;
      },
      async listBooked(from) { return [...booked.values()].filter((b) => b.slot >= from); },
      async getBooked(slot) { return booked.get(slot) || null; },
      async setRealName(id, realName) { const p = people.get(id); if (!p) return false; p.real_name = realName; return true; },
      async setPaid(slot, price, players, now) {
        const b = booked.get(slot);
        if (!b || !(b.splitwise_state == null || b.splitwise_state === 'failed') || b.texts_state != null) return false;
        Object.assign(b, { price_pence: price, players: JSON.stringify(players), paid_at: now, splitwise_state: null, splitwise_at: null, splitwise_note: null, texts_state: null, texts_at: null, texts_note: null });
        return true;
      },
      async clearPaid(slot) {
        const b = booked.get(slot);
        if (!b || !b.paid_at || !(b.splitwise_state == null || b.splitwise_state === 'failed') || b.texts_state != null) return false;
        Object.assign(b, { price_pence: null, players: null, paid_at: null, splitwise_state: null, splitwise_at: null, splitwise_note: null, texts_state: null, texts_at: null, texts_note: null });
        return true;
      },
      async markStep(slot, step, state, note, now, paidAt = null) {
        const b = booked.get(slot);
        if (!b || !b.paid_at || !['splitwise', 'texts'].includes(step) || !['claimed', 'done', 'failed', 'retry', 'resume'].includes(state)) return false;
        const cur = b[`${step}_state`] ?? null;
        const ok = state === 'claimed' ? cur === null && b.paid_at === paidAt && (step === 'splitwise' || b.splitwise_state === 'done')
          : state === 'retry' ? cur === 'failed'
          : state === 'resume' ? cur === 'failed' && (String(b[`${step}_note`] || '').toLowerCase().includes('signed out of splitwise')
            || String(b[`${step}_note`] || '').toLowerCase().startsWith('waiting for splitwise')) : cur === 'claimed';
        if (!ok) return false;
        const to = state === 'retry' || state === 'resume' ? null : state;
        Object.assign(b, { [`${step}_state`]: to, [`${step}_at`]: to ? now : null, [`${step}_note`]: to ? note : null });
        return true;
      },
      async listPaidPending(from) { return [...booked.values()].filter((b) => b.slot >= from && b.paid_at && !(b.splitwise_state === 'done' && b.texts_state === 'done')).sort((a, b) => a.slot.localeCompare(b.slot)); },
      // The same rules as makeRepo's SQL: a paid booking changes only by Kevin's phone, before the robot starts.
      async setBooked(slot, person_id, venue, now, d = {}, admin = false) {
        const was = booked.get(slot);
        if (was && was.paid_at && !(admin && (was.splitwise_state == null || was.splitwise_state === 'failed'))) return false;
        booked.set(slot, { ...(was || {}), slot, person_id, venue, created_at: now, start: d.start ?? was?.start ?? null, minutes: d.minutes ?? was?.minutes ?? null, courts: d.courts ?? was?.courts ?? 1, ...(was?.paid_at ? { paid_at: now } : {}) });
        return true;
      },
      // One transaction in makeRepo: here both rules are checked first, so a refusal writes nothing.
      async setBookedPaid(slot, person_id, venue, now, d, price, players) {
        const was = booked.get(slot);
        if (was && (!(was.splitwise_state == null || was.splitwise_state === 'failed') || was.texts_state != null)) return false;
        await this.setBooked(slot, person_id, venue, now, d, true);
        return this.setPaid(slot, price, players, now);
      },
      async markFromEmail(slot, person_id, venue, d, now) {
        if (booked.has(slot)) return false;
        booked.set(slot, { slot, person_id, venue, created_at: now, start: d.start, minutes: d.minutes, courts: 1 });
        return true;
      },
      async payFromEmail(slot, venue, price, players, now) {
        const b = booked.get(slot);
        if (!b || b.venue !== venue || b.paid_at || !b.start || !b.minutes || b.splitwise_state != null || b.texts_state != null) return false;
        Object.assign(b, { price_pence: price, players: JSON.stringify(players), paid_at: now });
        return true;
      },
      async setCourts(slot, courts) { const b = booked.get(slot); if (!b) return false; b.courts = courts; return true; },
      async clearBooked(slot, admin = false) {
        const b = booked.get(slot);
        if (!b || (b.paid_at && !(admin && (b.splitwise_state == null || b.splitwise_state === 'failed')))) return false;
        booked.delete(slot);
        return true;
      },
      async alertSlots(from) { return [...alerts.keys()].filter((s) => s >= from); },
      async claimAlert(slot, names, venues, now) {
        if (alerts.has(slot)) return false;
        alerts.set(slot, { slot, sent_at: now, names, venues, relay_reply: JSON.stringify({ claimed: true, at: now }) });
        return true;
      },
      async saveRelayReply(slot, reply) { if (alerts.has(slot)) alerts.get(slot).relay_reply = reply; },
      async countHit(key, now) { const r = rate.get(key) || { key, n: 0, created_at: now }; r.n++; rate.set(key, r); return r.n; },
      async pruneRate(before) { for (const [k, v] of [...rate]) if (v.created_at < before) rate.delete(k); },
      async getCache(k) { return cache.has(k) ? cache.get(k).value : null; },
      async setCache(k, value, now) { cache.set(k, { value, updated_at: now }); },
      async claimRefresh(nowMs, guardMs) {
        const c = cache.get('refresh_started_at');
        if (c && Number(c.value) > nowMs - guardMs) return false;
        cache.set('refresh_started_at', { value: String(nowMs) });
        return true;
      },
      async prune(today) {
        const weekAgo = new Date(Date.parse(`${today}T12:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
        for (const m of [votes, alerts]) for (const [k, v] of [...m]) if (v.slot < today) m.delete(k);
        const finished = (v) => v.splitwise_state === 'done' && v.texts_state === 'done';
        const waits = (v) => [...booked.values()].some((o) => o.slot !== v.slot && o.slot.slice(0, 10) === v.slot.slice(0, 10) && o.paid_at && !finished(o));
        const gone = [...booked].filter(([, v]) => v.slot < today && (!v.paid_at || v.slot < weekAgo || (finished(v) && !waits(v))));
        for (const [k] of gone) booked.delete(k);
      },
    },
  };
}

// A D1 look-alike over node:sqlite, so makeRepo's own SQL (upserts, json_each, ON CONFLICT ... WHERE)
// runs for real. createRequire keeps Vite away from the node:sqlite import.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const SCHEMA = readFileSync(resolve(ROOT, 'workers/padel/schema.sql'), 'utf8');
function sqlRepo() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    all: async () => ({ results: db.prepare(sql).all(...args).map((r) => ({ ...r })) }),
    first: async () => { const r = db.prepare(sql).get(...args); return r ? { ...r } : null; },
    runSync: () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  const d1 = {
    prepare: (sql) => stmt(sql),
    async batch(list) {
      db.exec('BEGIN');
      try { const out = list.map((s) => s.runSync()); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
  return {
    rows: {
      alerts: () => db.prepare('SELECT * FROM alerts').all().map((r) => ({ ...r })),
      people: () => db.prepare('SELECT * FROM people').all().map((r) => ({ ...r })),
      votes: () => db.prepare('SELECT * FROM votes').all().map((r) => ({ ...r })),
      rate: () => db.prepare('SELECT * FROM rate ORDER BY key').all().map((r) => ({ ...r })),
    },
    putAlert: (row) => db.prepare('INSERT INTO alerts (slot, sent_at, names, venues, relay_reply) VALUES (?, ?, ?, ?, ?)').run(row.slot, row.sent_at, row.names || '', row.venues || '', row.relay_reply ?? null),
    repo: makeRepo(d1),
    exec: (sql) => db.exec(sql),
  };
}

// The Worker must never fetch Matchi any more; Pulse answers with the saved reply.
function pulseFetch(calls, { pulse = 'ok' } = {}) {
  return vi.fn(async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ host: u.hostname, url: String(url), init });
    if (u.hostname === 'www.matchi.se') throw new Error('the Worker fetched Matchi');
    if (u.hostname.endsWith('cloudfunctions.net')) {
      if (pulse === 'down') return new Response('{"error":"boom"}', { status: 503 });
      if (pulse === 'odd') return new Response('{"json":{"availableSlots":{"2026-10-28T19:00:00.000Z":7}}}', { status: 200 });
      const body = JSON.parse(init.body);
      if (!body.json) return new Response('{"json":{"code":"BAD_REQUEST"}}', { status: 400 });
      return new Response(JSON.stringify(PULSE), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

function harness(make) {
  const h = make();
  const relayCalls = [];
  let relayReply = () => new Response(RELAY_OK, { status: 200 });
  const waits = [];
  const calls = [];
  const limited = { n: 0, max: Infinity, keys: [] };
  const sleeps = [];
  const env = {
    ROBOT_KEY: ROBOT,
    ADMIN_KEY: ADMIN,
    RELAY_KEY: 'relay-key-test',
    PAGE_URL: 'https://padel.kevinbrittain.workers.dev/',
    RELAY: { fetch: vi.fn(async (req) => { relayCalls.push({ url: req.url, key: req.headers.get('X-Relay-Key'), body: await req.json() }); return relayReply(); }) },
    WRITE_LIMIT: { limit: async ({ key }) => { limited.keys.push(key); limited.n++; return { success: limited.n <= limited.max }; } },
  };
  const ctx = { waitUntil: (p) => waits.push(p) };
  let now = NOW;
  let fetchImpl = pulseFetch(calls);
  const drain = async () => { while (waits.length) await Promise.all(waits.splice(0)); };
  const call = async (path, body, { robot, admin, method, raw, drain: doDrain = true, ip } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (robot) headers['X-Robot-Key'] = robot;
    if (admin) headers['X-Admin-Key'] = admin;
    if (ip) headers['CF-Connecting-IP'] = ip;
    const payload = raw !== undefined ? raw : (body ? JSON.stringify(body) : undefined);
    const req = new Request(`https://padel.kevinbrittain.workers.dev${path}`, { method: method || (payload !== undefined ? 'POST' : 'GET'), headers, body: payload });
    const res = await handleRequest(req, env, ctx, h.repo, { now: () => now, fetch: fetchImpl, sleep: async (ms) => { sleeps.push(ms); } });
    if (doDrain) await drain();
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, json, text, headers: res.headers };
  };
  return {
    ...h, env, ctx, waits, calls, relayCalls, call, drain, limited, sleeps,
    setNow: (ms) => { now = ms; },
    setRelay: (fn) => { relayReply = fn; },
    setFetch: (f) => { fetchImpl = f; },
    // The two cache rows the Worker reads: the Mac's Matchi read and the Worker's Pulse read.
    async seedAvailability(venues, matchiAt = NOW, pulseAt = matchiAt) {
      await h.repo.setCache('matchi', JSON.stringify({ readAt: iso(matchiAt), goodAt: { si: iso(matchiAt), pdl: iso(matchiAt) }, venues: { si: venues.si || {}, pdl: venues.pdl || {} } }), iso(matchiAt));
      await h.repo.setCache('pulse', JSON.stringify({ fetchedAt: iso(pulseAt), goodAt: iso(pulseAt), format: 'orpc', days: venues.pp || {} }), iso(pulseAt));
    },
    async addPeople(names) {
      const ids = [];
      for (const name of names) ids.push((await call('/api/person', { name })).json.id);
      return ids;
    },
  };
}

const SLOT = '2026-10-28|19';
// Wed 28 Oct 19:00: St Ives free at 19:00 and 19:30 (60 min), PDL free at 19:30 (90 min), Pulse closed.
const EVENING = {
  si: { '2026-10-28': { status: 'ok', starts: { '19:00': { courts: 1, min: 60 }, '19:30': { courts: 2, min: 60 } } } },
  pdl: { '2026-10-28': { status: 'ok', starts: { '19:30': { courts: 1, min: 90 } } } },
  pp: { '2026-10-28': { status: 'closed' } },
};
const NAMES = ['Test Ann', 'Test Bob', 'Test Cat', 'Test Dan', 'Test Eve'];
const strip = (day) => (day.status === 'ok' ? { status: 'ok', starts: Object.fromEntries(Object.entries(day.starts).map(([t, s]) => [t, { courts: s.courts, min: s.min }])) } : day);
// What the Mac posts: the saved pages for every date, St Ives closed on the last day.
function macBody(readAtMs = NOW) {
  const dates = londonDates(NOW);
  const si = {};
  const pdl = {};
  // St Ives opens 7 days ahead: from the 8th date its page says "not open yet" (closed). PDL opens all 14.
  dates.forEach((d, i) => { si[d] = i >= 7 ? { status: 'closed' } : strip(parseMatchi(ST_IVES)); pdl[d] = strip(parseMatchi(PDL)); });
  return { readAt: iso(readAtMs), venues: { si, pdl } };
}

describe.each([['Map repo', mapRepo], ['makeRepo SQL on SQLite', sqlRepo]])('alerts and routes (%s)', (_label, make) => {
  let t;
  beforeEach(async () => {
    t = harness(make);
    await t.seedAvailability(EVENING);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('no DM at 3, one DM at 4, none again at 5; the DM gives each venue its own count and names', async () => {
    const ids = await t.addPeople(NAMES);
    for (const id of ids.slice(0, 3)) await t.call('/api/vote', { person_id: id, add: [SLOT] });
    let s = (await t.call('/api/state')).json;
    expect(t.relayCalls).toHaveLength(0);
    expect(s.ready).toEqual([]);
    expect(s.nearly.map((n) => [n.slot, n.count])).toEqual([[SLOT, 3]]);

    // Test Eve cannot do St Ives and Test Dan only St Ives: PDL has 4 (Ann, Bob, Cat, Eve), St Ives 4
    // (Ann, Bob, Cat, Dan) once Dan ticks. Never "5 in": people are not added up across venues.
    await t.call('/api/person', { id: ids[4], venues: ['pdl', 'pp'] });
    await t.call('/api/person', { id: ids[3], venues: ['si'] });
    await t.call('/api/vote', { person_id: ids[4], add: [SLOT] });
    expect(t.relayCalls).toHaveLength(1);
    const dm = t.relayCalls[0];
    expect(dm.url).toBe('https://apple-inbound/slack-relay');
    expect(dm.key).toBe('relay-key-test');
    expect(dm.body.recipients).toEqual(['kevin@runpreneur.org.uk']);
    expect(dm.body.text).toBe('Padel: Wed 28 Oct 19:00. Cambridge: 4 in (Test Ann, Test Bob, Test Cat, Test Eve), starts 19:30 (90 min), '
      + 'book <https://www.matchi.se/book/schedule?facilityId=3122&date=2026-10-28&sport=5>. Courts checked 09:45. '
      + 'Whoever books taps Booked on the page https://padel.kevinbrittain.workers.dev/');
    const rows = t.rows.alerts();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].relay_reply).ok).toBe(true);

    s = (await t.call('/api/vote', { person_id: ids[3], add: [SLOT] })).json;
    expect(t.relayCalls).toHaveLength(1);
    expect(s.ready[0].venues.map((v) => [v.code, v.count, v.names])).toEqual([
      ['si', 4, ['Test Ann', 'Test Bob', 'Test Cat', 'Test Dan']], ['pdl', 4, ['Test Ann', 'Test Bob', 'Test Cat', 'Test Eve']],
    ]);
    expect(alertText(s.ready[0], venueConfig(), 'https://p/')).toBe('Padel: Wed 28 Oct 19:00. '
      + 'St Ives: 4 in (Test Ann, Test Bob, Test Cat, Test Dan), starts 19:00 (60 min), 19:30 (60 min, 2 courts), book <https://www.matchi.se/book/schedule?facilityId=2619&date=2026-10-28&sport=5>. '
      + 'Cambridge: 4 in (Test Ann, Test Bob, Test Cat, Test Eve), starts 19:30 (90 min), book <https://www.matchi.se/book/schedule?facilityId=3122&date=2026-10-28&sport=5>. '
      + 'Courts checked 09:45. Whoever books taps Booked on the page https://p/');
  });

  it('F1: St Ives data 2 days old plus 4 ticks sends nothing, and the page says "couldn\'t check"', async () => {
    await t.seedAvailability(EVENING, NOW - 2 * 24 * 60 * MIN, NOW);
    const ids = await t.addPeople(NAMES.slice(0, 4));
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: [SLOT] });
    const s = (await t.call('/api/state')).json;
    expect(t.relayCalls).toHaveLength(0);
    expect(t.rows.alerts()).toHaveLength(0);
    expect(s.ready).toEqual([]);
    expect(s.nearly).toEqual([]);
    expect(s.availability.fresh).toEqual({ si: false, pdl: false, pp: true, cu: false, tr: false });
    expect(s.availability.venues.si['2026-10-28']).toEqual({ status: 'error', reason: 'not checked recently', hours: {} });
    expect(s.availability.checkedAt.si).toBe(iso(NOW - 2 * 24 * 60 * MIN));
  });

  it('freshness edges: Matchi counts for 45 minutes, Pulse for 20', async () => {
    const ids = await t.addPeople(NAMES.slice(0, 4));
    await t.seedAvailability(EVENING, NOW - 44 * MIN, NOW - 19 * MIN);
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: ['2026-10-29|08'] });
    let s = (await t.call('/api/state')).json;
    expect(s.availability.fresh).toEqual({ si: true, pdl: true, pp: true, cu: true, tr: true });
    await t.seedAvailability(EVENING, NOW - 46 * MIN, NOW - 21 * MIN);
    s = (await t.call('/api/state', undefined, { drain: false })).json;
    expect(s.availability.fresh).toEqual({ si: false, pdl: false, pp: false, cu: false, tr: false });
    expect(s.ready).toEqual([]);
    expect(s.nearly).toEqual([]);
  });

  // The Mac sleeps from 23:00 to 06:30 London. Without this rule the page read "couldn't check"
  // on St Ives and Cambridge every night from 23:30 (Kevin, 27 Oct 2026: "Do it now").
  it('overnight: the evening\'s last Matchi read (22:30 London or later) counts until 06:45, never past nine hours', () => {
    const at = (s) => Date.parse(s);
    expect(matchiFresh('2026-10-27T14:00:00Z', at('2026-10-27T14:44:00Z'))).toBe(true);     // by day: 45 minutes
    expect(matchiFresh('2026-10-27T14:00:00Z', at('2026-10-27T14:46:00Z'))).toBe(false);
    expect(matchiFresh('2026-10-27T22:45:00Z', at('2026-10-27T23:40:00Z'))).toBe(true);     // the 22:45 read, late evening
    expect(matchiFresh('2026-10-27T22:45:00Z', at('2026-10-28T05:30:00Z'))).toBe(true);     // small hours
    expect(matchiFresh('2026-10-27T22:45:00Z', at('2026-10-28T06:44:00Z'))).toBe(true);     // until 06:45
    expect(matchiFresh('2026-10-27T22:45:00Z', at('2026-10-28T06:45:00Z'))).toBe(false);    // the morning run is due by now
    expect(matchiFresh('2026-10-27T22:15:00Z', at('2026-10-27T23:30:00Z'))).toBe(false);    // not one of the evening's last reads
    expect(matchiFresh('2026-10-27T22:30:00Z', at('2026-10-28T06:00:00Z'))).toBe(true);     // 22:30 is the first late slot
    expect(matchiFresh('2026-07-01T21:45:00Z', at('2026-07-02T01:00:00Z'))).toBe(true);     // BST: 22:45 read, 02:00 now
    expect(matchiFresh('2026-07-01T21:15:00Z', at('2026-07-02T01:00:00Z'))).toBe(false);    // BST: a 22:15 read does not
    expect(matchiFresh('2026-07-01T21:45:00Z', at('2026-07-02T05:50:00Z'))).toBe(false);    // BST: 06:50 London, past the morning run
    expect(matchiFresh('', at('2026-10-27T23:40:00Z'))).toBe(false);
    expect(matchiFresh('2026-10-27T22:45:00Z', at('2026-10-28T08:00:00Z'))).toBe(false);    // the Mac slept in: loud, not covered
    expect(matchiFresh('2026-10-25T22:45:00Z', at('2026-10-27T23:40:00Z'))).toBe(false);    // two nights old: the nine-hour cap alone stops it
  });

  it('after midnight the window\'s new last day, which the evening read never covered, reads "couldn\'t check", not "checking"', async () => {
    await t.seedAvailability(EVENING, Date.parse('2026-10-27T22:45:00Z'), Date.parse('2026-10-27T22:42:00Z'));
    t.setNow(Date.parse('2026-10-28T00:30:00Z'));
    const s = (await t.call('/api/state')).json;
    expect(s.days[0]).toBe('2026-10-28');
    expect(s.days[13]).toBe('2026-11-10');
    expect(s.availability.fresh).toEqual({ si: true, pdl: true, pp: false, cu: true, tr: true });
    expect(s.availability.venues.si['2026-10-28'].status).toBe('ok');
    expect(s.availability.venues.si['2026-11-10']).toEqual({ status: 'error', reason: 'not in the last read', hours: {} });
    expect(s.availability.venues.pdl['2026-11-10']).toEqual({ status: 'error', reason: 'not in the last read', hours: {} });
  });

  it('a state read at 23:40 shows St Ives and Cambridge from the 22:45 read, and a DM can still fire on them', async () => {
    const ids = await t.addPeople(NAMES.slice(0, 4));
    await t.seedAvailability(EVENING, Date.parse('2026-10-27T22:45:00Z'), Date.parse('2026-10-27T22:42:00Z'));
    t.setNow(Date.parse('2026-10-27T23:40:00Z'));
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: ['2026-10-28|19'] });
    const s = (await t.call('/api/state')).json;
    expect(s.availability.fresh).toEqual({ si: true, pdl: true, pp: false, cu: true, tr: true });
    expect(s.availability.venues.si['2026-10-28'].status).toBe('ok');
    expect(s.availability.venues.pp['2026-10-28']).toEqual({ status: 'error', reason: 'not checked recently', hours: {} });
    expect(s.ready.map((r) => r.slot)).toEqual(['2026-10-28|19']);
    expect(t.relayCalls).toHaveLength(1);
    expect(t.relayCalls[0].body.text).toMatch(/St Ives: 4 in .* Cambridge: 4 in .* Courts checked 22:45\./);
  });

  it('a DM sent at 02:00 on the evening\'s read says "Courts checked 22:45 yesterday", never a bare time', async () => {
    const ids = await t.addPeople(NAMES.slice(0, 4));
    await t.seedAvailability(EVENING, Date.parse('2026-10-27T22:45:00Z'), Date.parse('2026-10-27T22:42:00Z'));
    t.setNow(Date.parse('2026-10-28T02:00:00Z'));
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: ['2026-10-28|19'] });
    expect(t.relayCalls).toHaveLength(1);
    expect(t.relayCalls[0].body.text).toMatch(/Courts checked 22:45 yesterday\. Whoever books/);
  });

  it('item 1 (6th pass): a claim is final; the row carries a claimed marker from the start', async () => {
    expect(await t.repo.claimAlert('2026-10-28|08', 'a', 'si', iso(NOW))).toBe(true);
    expect(await t.repo.claimAlert('2026-10-28|08', 'a', 'si', iso(NOW + 3 * MIN))).toBe(false);
    expect(t.rows.alerts().map((r) => [r.slot, JSON.parse(r.relay_reply)])).toEqual([['2026-10-28|08', { claimed: true, at: iso(NOW) }]]);
  });

  it('item 1 (6th pass): a Worker killed right after the claim leaves the slot claimed: no DM 10 s or 3 min later', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const ids = await t.addPeople(NAMES.slice(0, 4));
    // The "kill": the relay call throws and no reply can be written, so only the claim is left.
    t.env.RELAY.fetch = vi.fn(async () => { throw new Error('the isolate went away'); });
    t.repo.saveRelayReply = vi.fn(async () => { throw new Error('the isolate went away'); });
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: [SLOT] });
    expect(t.env.RELAY.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(t.rows.alerts()[0].relay_reply)).toEqual({ claimed: true, at: iso(NOW) });
    t.env.RELAY.fetch = vi.fn(async () => new Response(RELAY_OK, { status: 200 }));
    for (const later of [NOW + 10 * 1000, NOW + 3 * MIN]) {
      t.setNow(later);
      await t.call('/api/vote', { person_id: ids[0], add: ['2026-10-29|08'] });
      await t.call('/api/state');
    }
    expect(t.env.RELAY.fetch).not.toHaveBeenCalled();
  });

  it('item 1 (6th pass): a relay that throws (not a timeout) writes its error marker, and the slot is final', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const ids = await t.addPeople(NAMES.slice(0, 4));
    t.env.RELAY.fetch = vi.fn(async () => { throw new TypeError('network connection lost'); });
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: [SLOT] });
    expect(JSON.parse(t.rows.alerts()[0].relay_reply)).toEqual({ error: 'network connection lost', at: iso(NOW) });
    await t.call('/api/state');
    expect(t.env.RELAY.fetch).toHaveBeenCalledTimes(1);
  });

  it('item 1 (6th pass): with 3 slots due and a relay that hangs 20 s, a check claims only the first; the next check the rest', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers();
    const ids = await t.addPeople(NAMES.slice(0, 4));
    const slots = ['2026-10-28|19', '2026-10-29|08', '2026-10-29|09'];
    await t.seedAvailability({ ...EVENING, si: { ...EVENING.si, '2026-10-29': { status: 'ok', starts: { '08:00': { courts: 1, min: 60 }, '09:00': { courts: 1, min: 60 } } } } });
    t.env.RELAY = undefined;                                   // build the votes with no DM going
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: slots });
    expect(t.rows.alerts()).toEqual([]);                       // relay not configured: nothing is claimed
    t.env.RELAY = { fetch: vi.fn(() => new Promise(() => {})) };
    const state = (await t.call('/api/state', undefined, { drain: false })).json;
    expect(state.ready.map((r) => r.slot)).toEqual(slots);
    const p = checkAlerts(state, t.env, t.repo, NOW, async () => {});
    await vi.advanceTimersByTimeAsync(20001);
    expect(await p).toEqual([]);
    expect(t.rows.alerts().map((r) => r.slot)).toEqual([slots[0]]);   // the 5 s budget was spent on the first
    t.env.RELAY = { fetch: vi.fn(async () => new Response(RELAY_OK, { status: 200 })) };
    expect(await checkAlerts(state, t.env, t.repo, NOW + 30 * 1000, async () => {})).toEqual(slots.slice(1));
    vi.useRealTimers();
    expect(t.rows.alerts().map((r) => r.slot).sort()).toEqual(slots);
  });

  it('F9: relay 200 then every reply write fails: one DM, the claimed row kept, pauses of 0.5, 1 and 2 s, no second DM', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    t.repo.saveRelayReply = vi.fn(async () => { throw new Error('D1 busy'); });
    const ids = await t.addPeople(NAMES);
    for (const id of ids.slice(0, 4)) await t.call('/api/vote', { person_id: id, add: [SLOT] });
    expect(t.relayCalls).toHaveLength(1);
    expect(t.rows.alerts()).toHaveLength(1);                // the claimed row stays: the DM went
    expect(t.repo.saveRelayReply).toHaveBeenCalledTimes(4);  // the write and 3 retries
    expect(t.sleeps).toEqual([500, 1000, 2000]);
    expect(err).toHaveBeenCalledWith('padel: DM sent, reply not saved', SLOT, 'attempt 4', expect.stringContaining('D1 busy'));
    await t.call('/api/vote', { person_id: ids[4], add: [SLOT] });
    await t.call('/api/state');
    expect(t.relayCalls).toHaveLength(1);
  });

  it('item 1: relay 200, the reply write fails twice then succeeds: one DM and the relay reply stored', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const real = t.repo.saveRelayReply.bind(t.repo);
    let n = 0;
    t.repo.saveRelayReply = vi.fn(async (slot, reply) => { n++; if (n <= 2) throw new Error('D1 busy'); return real(slot, reply); });
    const ids = await t.addPeople(NAMES.slice(0, 4));
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: [SLOT] });
    expect(t.relayCalls).toHaveLength(1);
    expect(t.repo.saveRelayReply.mock.calls.map((c) => c[1])).toEqual([RELAY_OK, RELAY_OK, RELAY_OK]);
    expect(t.sleeps).toEqual([500, 1000]);
    expect(t.rows.alerts().map((r) => [r.slot, r.relay_reply])).toEqual([[SLOT, RELAY_OK]]);
  });

  it('item 2: a relay 200 whose body stalls leaves the placeholder, so no re-claim 3 minutes later', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers();
    const ids = await t.addPeople(NAMES.slice(0, 4));
    t.env.RELAY.fetch = vi.fn(async () => new Response(new ReadableStream({ start() {} }), { status: 200 }));
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: [SLOT] }, { drain: false });
    const p = t.drain();
    await vi.advanceTimersByTimeAsync(8001);
    await p;
    expect(t.env.RELAY.fetch).toHaveBeenCalledTimes(1);
    expect(t.rows.alerts().map((r) => r.relay_reply)).toEqual([RELAY_PENDING]);
    t.setNow(NOW + 3 * MIN);
    vi.useRealTimers();
    await t.call('/api/vote', { person_id: ids[0], add: ['2026-10-29|08'] });
    await t.call('/api/state');
    expect(t.env.RELAY.fetch).toHaveBeenCalledTimes(1);
  });



  it('a save stamps the person with savedAt, the time of their last save', async () => {
    const [id] = await t.addPeople(['Test Ann']);
    expect((await t.call('/api/state')).json.people[0].savedAt).toBeNull();
    t.setNow(NOW + MIN);
    let s = (await t.call('/api/vote', { person_id: id, add: ['2026-10-28|07'] })).json;
    expect(s.people[0]).toMatchObject({ id, savedAt: iso(NOW + MIN) });
    // Item 4: an empty save changes nothing, so it does not move the stamp.
    t.setNow(NOW + 2 * MIN);
    s = (await t.call('/api/vote', { person_id: id, add: [], remove: [] })).json;
    expect(s.people[0]).toMatchObject({ id, savedAt: iso(NOW + MIN) });
    expect(s.votes).toEqual({ '2026-10-28|07': [id] });
  });

  it('B1: a 502 from the relay leaves the row final with its marker; a later check sends nothing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    t.setRelay(() => new Response('{"ok":false,"sent":[{"ok":false,"error":"channel_not_found"}]}', { status: 502 }));
    const ids = await t.addPeople(NAMES.slice(0, 4));
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: [SLOT] });
    expect(t.relayCalls).toHaveLength(1);
    const rows = t.rows.alerts();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].relay_reply)).toEqual({ relay: 502, body: '{"ok":false,"sent":[{"ok":false,"error":"channel_not_found"}]}', at: iso(NOW) });
    expect(err).toHaveBeenCalledWith('padel: alert DM refused, not retried', SLOT, expect.stringContaining('relay HTTP 502'));
    t.setRelay(() => new Response(RELAY_OK, { status: 200 }));
    t.setNow(NOW + 3 * MIN);
    await t.call('/api/vote', { person_id: ids[0], add: ['2026-10-29|08'] });
    await t.call('/api/state');
    expect(t.relayCalls).toHaveLength(1);                    // never sent twice
  });

  it('B3: a 503 whose body never finishes ends at 5 s with the final marker written', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers();
    const ids = await t.addPeople(NAMES.slice(0, 4));
    t.env.RELAY.fetch = vi.fn(async () => new Response(new ReadableStream({ start() {} }), { status: 503 }));
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: [SLOT] }, { drain: false });
    const p = t.drain();
    await vi.advanceTimersByTimeAsync(4900);
    expect(JSON.parse(t.rows.alerts()[0].relay_reply)).toEqual({ claimed: true, at: iso(NOW) });   // still reading at 4.9 s
    await vi.advanceTimersByTimeAsync(200);
    await p;
    vi.useRealTimers();
    expect(JSON.parse(t.rows.alerts()[0].relay_reply)).toEqual({ relay: 503, body: '(reply unreadable)', at: iso(NOW) });
    expect(t.env.RELAY.fetch).toHaveBeenCalledTimes(1);
  });

  it('B2: claims stop 5 s after the background work started: after a 24 s Pulse read nothing is claimed; a later check claims', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers();
    // Pulse is due, and free at 21:00 on 28 Oct: four people tick it while Pulse reads as stale.
    await t.seedAvailability({ si: {}, pdl: {} }, NOW, NOW - 20 * MIN);
    const ids = await t.addPeople(NAMES.slice(0, 4));
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: ['2026-10-28|21'] }, { drain: false });
    await t.drain();
    expect(t.relayCalls).toHaveLength(0);
    // The lazy refresh (GET /api/state) reads Pulse; this read takes 24 s.
    const slow = pulseFetch([]);
    t.setFetch(vi.fn(async (url, init) => { await new Promise((r) => setTimeout(r, 24 * 1000)); return slow(url, init); }));
    await t.call('/api/state', undefined, { drain: false });
    expect(t.waits).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(24 * 1000 + 10);
    await Promise.all(t.waits.splice(0));
    expect(t.relayCalls).toHaveLength(0);                    // Pulse is fresh now, but the window was spent
    expect(t.rows.alerts()).toEqual([]);
    // The next check (a vote, its own background work) claims the slot.
    await t.call('/api/vote', { person_id: ids[0], add: ['2026-10-29|20'] });
    vi.useRealTimers();
    expect(t.relayCalls).toHaveLength(1);
    expect(t.relayCalls[0].body.text).toContain('Padel: Wed 28 Oct 21:00. Huntingdon: 4 in');
  });

  it('F20 and item 2: the vote answers before the DM; a relay that hangs is cut off at 20 s and the row made final', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ids = await t.addPeople(NAMES.slice(0, 4));
    for (const id of ids.slice(0, 3)) await t.call('/api/vote', { person_id: id, add: [SLOT] });
    let release;
    t.env.RELAY.fetch = vi.fn(() => new Promise((r) => { release = r; }));
    const res = await t.call('/api/vote', { person_id: ids[3], add: [SLOT] }, { drain: false });
    expect(res.status).toBe(200);
    expect(res.json.ready.map((r) => r.slot)).toEqual([SLOT]);   // the state computed before the check
    expect(t.waits).toHaveLength(1);                              // the DM runs in waitUntil
    expect(t.env.RELAY.fetch).toHaveBeenCalledTimes(1);
    release(new Response(RELAY_OK, { status: 200 }));
    await t.drain();
    expect(t.rows.alerts()[0].relay_reply).toBe(RELAY_OK);

    // A relay that never answers: cut off at 20 s, and the row gets a final placeholder reply.
    vi.useFakeTimers();
    t.env.RELAY.fetch = vi.fn(() => new Promise(() => {}));
    const state = (await t.call('/api/state', undefined, { drain: false })).json;
    state.ready = [{ ...state.ready[0], slot: '2026-10-29|19' }];
    const p = checkAlerts(state, t.env, t.repo, NOW, async () => {});
    await vi.advanceTimersByTimeAsync(19000);
    expect(JSON.parse(t.rows.alerts().find((r) => r.slot === '2026-10-29|19').relay_reply)).toEqual({ claimed: true, at: iso(NOW) });   // still waiting at 19 s
    await vi.advanceTimersByTimeAsync(1001);
    expect(await p).toEqual([]);
    vi.useRealTimers();
    const row = t.rows.alerts().find((r) => r.slot === '2026-10-29|19');
    expect(JSON.parse(row.relay_reply)).toEqual({ timeout: true, at: iso(NOW) });
    expect(err).toHaveBeenCalledWith('padel: alert DM unanswered, not retried', '2026-10-29|19', expect.stringContaining('timed out'));
    // Never claimed again: a check 10 s later, and one 3 minutes later, send nothing.
    t.env.RELAY.fetch = vi.fn(async () => new Response(RELAY_OK, { status: 200 }));
    expect(await checkAlerts(state, t.env, t.repo, NOW + 10 * 1000, async () => {})).toEqual([]);
    expect(await checkAlerts(state, t.env, t.repo, NOW + 3 * MIN, async () => {})).toEqual([]);
    expect(t.env.RELAY.fetch).not.toHaveBeenCalled();
  });

  it('item 7: /api/refresh runs the alert check in the background: a relay that never answers does not hold the reply', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Pulse last read 20 minutes ago: not fresh, so the votes alone send nothing.
    await t.seedAvailability({ si: {}, pdl: {} }, NOW, NOW - 20 * MIN);
    const ids = await t.addPeople(NAMES.slice(0, 4));
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: ['2026-10-28|21'] }, { drain: false });
    await t.drain();
    expect(t.relayCalls).toHaveLength(0);
    vi.useFakeTimers();
    t.env.RELAY.fetch = vi.fn(() => new Promise(() => {}));
    const r = await t.call('/api/refresh', {}, { drain: false });
    expect(r.status).toBe(200);                              // answered while the relay still hangs
    expect(r.json.refreshed).toBe(true);
    expect(t.waits).toHaveLength(1);                         // the check was handed to waitUntil
    expect(t.env.RELAY.fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20001);
    await Promise.all(t.waits.splice(0));
    vi.useRealTimers();
    expect(JSON.parse(t.rows.alerts()[0].relay_reply).timeout).toBe(true);
  });

  it('no DM when the only free venue is one the 4th person cannot do', async () => {
    await t.seedAvailability({ si: EVENING.si, pdl: { '2026-10-28': { status: 'closed' } }, pp: { '2026-10-28': { status: 'error', reason: 'HTTP 500' } } });
    const ids = await t.addPeople(NAMES.slice(0, 4));
    expect((await t.call('/api/person', { id: ids[3], venues: ['pdl', 'pp'] })).json.venues).toEqual(['pdl', 'pp']);
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: [SLOT] });
    const s = (await t.call('/api/state')).json;
    expect(t.relayCalls).toHaveLength(0);
    expect(s.ready).toEqual([]);
    expect(s.nearly.map((n) => [n.slot, n.count, n.venues.map((v) => v.code)])).toEqual([[SLOT, 3, ['si']]]);
  });

  it('no DM for a booked slot', async () => {
    const ids = await t.addPeople(NAMES.slice(0, 4));
    expect((await t.call('/api/booked', { slot: SLOT, person_id: ids[0], venue: 'si', booked: true })).status).toBe(200);
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: [SLOT] });
    const s = (await t.call('/api/state')).json;
    expect(t.relayCalls).toHaveLength(0);
    expect(s.ready).toEqual([]);
    expect(s.booked[SLOT]).toEqual({ person_id: ids[0], venue: 'si', start: null, minutes: null, courts: 1 });
    // Undo the booking: the slot is ready again and the next save sends its one DM.
    await t.call('/api/booked', { slot: SLOT, booked: false });
    await t.call('/api/vote', { person_id: ids[0], add: [SLOT] });
    expect(t.relayCalls).toHaveLength(1);
  });

  it('one booking a day: a booking at 19:30 drops the other ready hours that day and their DMs (Kevin, 29 Oct 2026)', async () => {
    await t.seedAvailability({
      si: {
        '2026-10-28': { status: 'ok', starts: { '18:00': { courts: 2, min: 60, max: 120 }, '19:00': { courts: 1, min: 60 }, '20:30': { courts: 3, min: 60, max: 90 }, '21:00': { courts: 1, min: 60 } } },
        '2026-10-29': { status: 'ok', starts: { '18:00': { courts: 3, min: 60, max: 120 } } },
      },
      pdl: {}, pp: {},
    });
    const ids = await t.addPeople(NAMES.slice(0, 4));
    expect((await t.call('/api/booked', { slot: SLOT, person_id: ids[0], venue: 'si', booked: true, start: '19:30', minutes: 90 })).status).toBe(200);
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: ['2026-10-28|18', SLOT, '2026-10-28|20', '2026-10-29|18'] });
    for (const id of ids.slice(0, 3)) await t.call('/api/vote', { person_id: id, add: ['2026-10-28|21'] });   // three in: a "nearly" hour
    const s = (await t.call('/api/state')).json;
    expect(s.booked[SLOT]).toEqual({ person_id: ids[0], venue: 'si', start: '19:30', minutes: 90, courts: 1 });
    // The 28th has a booking: its three hours with four in are not ready and its 21:00 with three is not nearly; the 29th is ready.
    expect(s.ready.map((r) => r.slot)).toEqual(['2026-10-29|18']);
    expect(s.nearly).toEqual([]);
    expect(t.relayCalls).toHaveLength(1);
    expect(t.relayCalls[0].body.text).toContain('Padel: Thu 29 Oct 18:00. St Ives: 4 in (Test Ann, Test Bob, Test Cat, Test Dan), starts 18:00 (60 to 120 min, 3 courts), book <');
    // Undo the booking: the 28th's three hours are ready again and each gets its one DM.
    await t.call('/api/booked', { slot: SLOT, booked: false });
    await t.call('/api/vote', { person_id: ids[0], add: [SLOT] });
    const back = (await t.call('/api/state')).json;
    expect(back.ready.map((r) => r.slot)).toEqual(['2026-10-28|18', SLOT, '2026-10-28|20', '2026-10-29|18']);
    expect(back.nearly.map((r) => r.slot)).toEqual(['2026-10-28|21']);
    expect(t.relayCalls).toHaveLength(4);
  });

  it('two saves at once send one DM, and both saves persist', async () => {
    const ids = await t.addPeople(NAMES);
    for (const id of ids.slice(0, 3)) await t.call('/api/vote', { person_id: id, add: [SLOT] });
    const [a, b] = await Promise.all([
      t.call('/api/vote', { person_id: ids[3], add: [SLOT] }),
      t.call('/api/vote', { person_id: ids[4], add: [SLOT, '2026-10-29|08'] }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(t.relayCalls).toHaveLength(1);
    const s = (await t.call('/api/state')).json;
    expect(s.votes[SLOT].length).toBe(5);
    expect(s.votes['2026-10-29|08']).toEqual([ids[4]]);
  });

  it('item 1: a save is a change: add, remove, both at once, and an empty save', async () => {
    const [id] = await t.addPeople(['Test Ann']);
    let s = (await t.call('/api/vote', { person_id: id, add: ['2026-10-28|07', '2026-10-28|08'] })).json;
    expect(s.votes).toEqual({ '2026-10-28|07': [id], '2026-10-28|08': [id] });
    s = (await t.call('/api/vote', { person_id: id, remove: ['2026-10-28|07'] })).json;
    expect(s.votes).toEqual({ '2026-10-28|08': [id] });
    s = (await t.call('/api/vote', { person_id: id, add: ['2026-10-29|10'], remove: ['2026-10-28|08', '2026-10-30|11'] })).json;
    expect(s.votes).toEqual({ '2026-10-29|10': [id] });                 // removing an hour never ticked is a no-op
    s = (await t.call('/api/vote', { person_id: id, add: ['2026-10-29|10'] })).json;
    expect(s.votes).toEqual({ '2026-10-29|10': [id] });                 // adding twice is a no-op
    expect((await t.call('/api/vote', { person_id: id })).status).toBe(200);
  });

  it('item 1: two phones adding different hours merge instead of overwriting (review finding 10)', async () => {
    const [id] = await t.addPeople(['Test Ann']);
    await t.call('/api/vote', { person_id: id, add: ['2026-10-28|07'] });     // phone A
    await t.call('/api/vote', { person_id: id, add: ['2026-10-29|20'] });     // phone B, which never saw 07
    expect((await t.call('/api/state')).json.votes).toEqual({ '2026-10-28|07': [id], '2026-10-29|20': [id] });
  });

  it('item 1: past hours are dropped from add and remove; an hour in both lists, or the old slots list, is refused', async () => {
    const [id] = await t.addPeople(['Test Ann']);
    expect((await t.call('/api/vote', { person_id: id, add: ['2026-10-26|20', '2026-10-27|20'], remove: ['2026-10-26|21'] })).json.votes).toEqual({ '2026-10-27|20': [id] });
    const both = await t.call('/api/vote', { person_id: id, add: ['2026-10-28|07'], remove: ['2026-10-28|07'] });
    expect(both).toMatchObject({ status: 400, json: { error: 'An hour cannot be added and removed at once: 2026-10-28|07' } });
    expect((await t.call('/api/vote', { person_id: id, remove: ['2026-11-10|10'] })).status).toBe(400);
    expect((await t.call('/api/vote', { person_id: id, add: 'x' })).status).toBe(400);
    expect((await t.call('/api/vote', { person_id: id, slots: ['2026-10-28|07'] })).status).toBe(400);
    expect(t.rows.votes().map((v) => v.slot)).toEqual(['2026-10-27|20']);
  });

  it('no code (Kevin, 27 Oct 2026): the page routes answer with no header at all, /api/ping is gone, health says only ok and version', async () => {
    await t.addPeople(['Test Ann']);
    expect((await t.call('/api/state')).status).toBe(200);
    expect((await t.call('/api/refresh', {})).status).toBe(200);
    const made = await t.call('/api/person', { name: 'Test Bob' });
    expect(made.status).toBe(200);
    expect(made.json.name).toBe('Test Bob');
    expect((await t.call('/api/vote', { person_id: made.json.id, add: ['2026-10-28|19'], remove: [] })).status).toBe(200);
    expect((await t.call('/api/booked', { slot: '2026-10-28|19', person_id: made.json.id, venue: 'pdl', booked: true })).status).toBe(200);
    expect(t.rows.people().map((p) => p.name)).toEqual(['Test Ann', 'Test Bob']);
    expect((await t.call('/api/ping')).status).toBe(404);
    const health = await t.call('/api/health');
    expect(health.status).toBe(200);
    expect(health.json).toEqual({ ok: true, version: VERSION });
    expect(health.headers.get('X-Robots-Tag')).toContain('noindex');
  });

  it('S1: every /api request is rate limited per caller, GETs included', async () => {
    t.limited.max = 2;
    expect((await t.call('/api/health', undefined, { ip: '::ffff:1.2.3.4' })).status).toBe(200);
    expect((await t.call('/api/state', undefined, { ip: '::ffff:1.2.3.4' })).status).toBe(200);
    expect((await t.call('/api/state', undefined, { ip: '::ffff:1.2.3.4' })).status).toBe(429);
    expect((await t.call('/api/courts', undefined, { robot: ROBOT })).status).toBe(429);
    expect(t.limited.keys.slice(0, 3)).toEqual(['1.2.3.4', '1.2.3.4', '1.2.3.4']);
  });

  describe('the D1 rate limit: 60 requests a minute per client, every /api route', () => {
    const hitN = async (n, opts) => { const out = []; for (let i = 0; i < n; i++) out.push((await t.call('/api/health', undefined, { drain: false, ...opts })).status); return out; };
    it('60 requests in one minute pass, the 61st is 429, and a new minute passes again', async () => {
      expect(new Set(await hitN(60, { ip: '1.2.3.4' }))).toEqual(new Set([200]));
      const r61 = await t.call('/api/health', undefined, { ip: '1.2.3.4' });
      expect(r61).toMatchObject({ status: 429, json: { error: 'slow down' } });
      const stateToo = await t.call('/api/state', undefined, { ip: '1.2.3.4' });
      expect(stateToo.status).toBe(429);                     // every route, not only health
      t.setNow(NOW + 60 * 1000);
      expect((await t.call('/api/health', undefined, { ip: '1.2.3.4' })).status).toBe(200);
      expect(t.rows.rate().map((r) => [r.key, r.n])).toEqual([[`1.2.3.4|${Math.floor(NOW / 60000)}`, 62], [`1.2.3.4|${Math.floor(NOW / 60000) + 1}`, 1]]);
    });
    it('two different clients count apart; an IPv6 /64 counts as one client', async () => {
      await hitN(60, { ip: '1.2.3.4' });
      expect((await t.call('/api/health', undefined, { ip: '5.6.7.8' })).status).toBe(200);
      expect((await t.call('/api/health', undefined, { ip: '1.2.3.4' })).status).toBe(429);
      await hitN(60, { ip: '2001:db8:1:2::1' });
      expect((await t.call('/api/health', undefined, { ip: '2001:db8:1:2:ffff::9' })).status).toBe(429);
      expect((await t.call('/api/health', undefined, { ip: '2001:db8:1:3::1' })).status).toBe(200);
    });
    it('the Mac post deletes rate rows older than 10 minutes', async () => {
      await hitN(3, { ip: '1.2.3.4' });
      t.setNow(NOW + 11 * MIN);
      expect((await t.call('/api/courts', macBody(NOW + 11 * MIN), { robot: ROBOT })).status).toBe(200);
      expect(t.rows.rate().map((r) => r.key)).toEqual([`unknown|${Math.floor((NOW + 11 * MIN) / 60000)}`]);
    });
    it('a D1 failure in the count lets the request through (fail open) and logs it', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      t.repo.countHit = vi.fn(async () => { throw new Error('D1 overloaded'); });
      expect((await t.call('/api/health', undefined, {})).status).toBe(200);
      expect((await t.call('/api/state')).status).toBe(200);
      expect(err).toHaveBeenCalledWith('padel: rate count failed, request let through', expect.stringContaining('D1 overloaded'));
    });
  });

  it('no ROBOT_KEY means /api/courts is shut', async () => {
    delete t.env.ROBOT_KEY;
    expect((await t.call('/api/courts', undefined, { robot: ROBOT })).status).toBe(401);
    expect((await t.call('/api/courts', undefined, { robot: '' })).status).toBe(401);
  });

  it('slot validation refuses a slot outside the window or the hours', async () => {
    const [id] = await t.addPeople(['Test Ann']);
    for (const slot of ['2026-11-10|10', '2026-10-28|06', '2026-10-28|22', 'garbage']) {
      expect((await t.call('/api/vote', { person_id: id, add: [slot] })).status, slot).toBe(400);
    }
    expect((await t.call('/api/vote', { person_id: 999, add: [SLOT] })).status).toBe(404);
    expect((await t.call('/api/booked', { slot: '2026-11-12|10', person_id: id, venue: 'si', booked: true })).status).toBe(400);
    expect((await t.call('/api/booked', { slot: '2026-10-26|10', person_id: id, venue: 'si', booked: true })).status).toBe(400);
    expect((await t.call('/api/booked', { slot: SLOT, person_id: id, venue: 'xx', booked: true })).status).toBe(400);
    // Booking details: the start sits inside the hour, minutes in fives up to 180, courts 1 or 2.
    expect((await t.call('/api/booked', { slot: SLOT, person_id: id, venue: 'si', booked: true, start: '18:30' })).status).toBe(400);
    expect((await t.call('/api/booked', { slot: SLOT, person_id: id, venue: 'si', booked: true, start: '19:15' })).status).toBe(400);
    expect((await t.call('/api/booked', { slot: SLOT, person_id: id, venue: 'si', booked: true, minutes: 61 })).status).toBe(400);
    expect((await t.call('/api/booked', { slot: SLOT, person_id: id, venue: 'si', booked: true, minutes: 240 })).status).toBe(400);
    expect((await t.call('/api/booked', { slot: SLOT, person_id: id, venue: 'si', booked: true, courts: 3 })).status).toBe(400);
    expect((await t.call('/api/booked', { slot: SLOT, person_id: id, venue: 'si', booked: true, start: '19:30', minutes: 90 })).json.booked[SLOT]).toEqual({ person_id: id, venue: 'si', start: '19:30', minutes: 90, courts: 1 });
    // "Booked 2nd court" sends courts alone: the start and length stay.
    expect((await t.call('/api/booked', { slot: SLOT, person_id: id, venue: 'si', booked: true, courts: 2 })).json.booked[SLOT]).toEqual({ person_id: id, venue: 'si', start: '19:30', minutes: 90, courts: 2 });
    expect(t.rows.votes()).toEqual([]);
  });

  it('F11: a save from a page left open over midnight drops yesterday and keeps today', async () => {
    const [id] = await t.addPeople(['Test Ann']);
    const r = await t.call('/api/vote', { person_id: id, add: ['2026-10-26|20', '2026-10-27|20'] });
    expect(r.status).toBe(200);
    expect(r.json.votes).toEqual({ '2026-10-27|20': [id] });
  });

  it('names: created once, case and accents folded, and bad ones refused', async () => {
    const a = (await t.call('/api/person', { name: '  test   ann ' })).json;
    const b = (await t.call('/api/person', { name: 'TEST ANN' })).json;
    expect(a.id).toBe(b.id);
    expect(a).toEqual({ id: a.id, name: 'test ann', venues: ['si', 'pdl', 'pp', 'cu', 'tr'], savedAt: null });
    const z = (await t.call('/api/person', { name: 'Test Zoë' })).json;
    expect((await t.call('/api/person', { name: 'TEST ZOË' })).json.id).toBe(z.id);
    expect((await t.call('/api/person', { name: 'test zoe' })).json.id).toBe(z.id);
    expect((await t.call('/api/person', { name: 'Test O’Neil' })).json.name).toBe("Test O'Neil");
    expect((await t.call('/api/person', { name: "TEST O'NEIL" })).json.name).toBe("Test O'Neil");
    expect((await t.call('/api/person', { name: '<script>' })).status).toBe(400);
    expect((await t.call('/api/person', { name: 'Тest Ann' })).status).toBe(400);   // a Cyrillic T
    expect((await t.call('/api/person', { id: a.id, venues: ['si', 'nope'] })).status).toBe(400);
    expect(t.rows.people()).toHaveLength(3);
  });

  it('S8: the body limit counts bytes, not characters', async () => {
    const r = await t.call('/api/person', undefined, { raw: JSON.stringify({ name: '€'.repeat(6000) }) });   // 6,000 characters, 18,000 bytes
    expect(r.status).toBe(413);
  });

  it('the page is not this Worker\'s: any non-/api path is a 404 with noindex', async () => {
    const page = await t.call('/');
    expect(page.status).toBe(404);
    expect(page.headers.get('X-Robots-Tag')).toContain('noindex');
    expect((await t.call('/api/state')).headers.get('X-Robots-Tag')).toContain('noindex');
  });

  it('a stale Pulse read kicks ONE background read of Pulse only (never Matchi), then alerts', async () => {
    await t.seedAvailability({ si: EVENING.si, pdl: EVENING.pdl }, NOW, NOW - 20 * MIN);
    const ids = await t.addPeople(NAMES.slice(0, 4));
    for (const id of ids) await t.call('/api/vote', { person_id: id, add: ['2026-10-28|21'] }, { drain: false });
    await t.drain();
    expect(t.relayCalls).toHaveLength(0);                 // nothing free at 21:00 yet, Pulse is not fresh
    const first = (await t.call('/api/state', undefined, { drain: false })).json;
    expect(first.availability.stale).toBe(true);
    expect(t.waits).toHaveLength(1);
    await t.call('/api/state', undefined, { drain: false });   // stale or just refreshed, it never kicks a second read
    expect(t.waits).toHaveLength(1);                      // the 90-second guard holds the second kick
    await t.drain();

    expect(t.calls.filter((c) => c.host === 'www.matchi.se')).toHaveLength(0);
    const pulse = t.calls.filter((c) => c.host.endsWith('cloudfunctions.net'));
    expect(pulse).toHaveLength(1);                        // oRPC first: one call
    expect(JSON.parse(pulse[0].init.body)).toEqual({ json: { clubId: 'VEqVgpQmiJLiEC1Lm4z3', startDateTime: '2026-10-27T00:00:00.000Z', endDateTime: '2026-11-09T23:59:59.999Z' } });   // the Pulse search covers all 14 days
    expect(pulse[0].init.headers.Origin).toBe('https://pulsepadel.co.uk');

    const s = (await t.call('/api/state')).json;
    expect(s.availability.stale).toBe(false);
    expect(s.availability.venues.pp['2026-10-28'].hours['21'].free).toBe(true);
    expect(s.availability.venues.si['2026-10-28'].hours['19'].free).toBe(true);   // the Mac's days are kept
    expect(t.relayCalls).toHaveLength(1);                 // the read found the court and sent the DM
    expect(t.relayCalls[0].body.text).toContain('Padel: Wed 28 Oct 21:00. Huntingdon: 4 in');

    // Forced within 15 minutes: Pulse is not called again.
    t.setNow(NOW + 2 * MIN);
    expect((await t.call('/api/refresh', {})).json.refreshed).toBe(false);
    t.setNow(NOW + 16 * MIN);
    expect((await t.call('/api/refresh', {})).json.refreshed).toBe(true);
    expect(t.calls.filter((c) => c.host.endsWith('cloudfunctions.net'))).toHaveLength(2);
  });

  it('Pulse failing reads "couldn\'t check" for its dates and keeps its last good read time', async () => {
    t.setFetch(pulseFetch(t.calls, { pulse: 'down' }));
    t.setNow(NOW + 16 * MIN);
    expect((await t.call('/api/refresh', {})).json.refreshed).toBe(true);
    let s = (await t.call('/api/state')).json;
    for (const d of s.days) expect(s.availability.venues.pp[d]).toEqual({ status: 'error', reason: 'HTTP 503', hours: {} });
    expect(t.calls.filter((c) => c.host.endsWith('cloudfunctions.net'))).toHaveLength(1);   // F5: one call on a 503
    expect(s.availability.checkedAt.pp).toBe(iso(NOW));
    t.setFetch(pulseFetch([], { pulse: 'odd' }));
    t.setNow(NOW + 32 * MIN);
    await t.call('/api/refresh', {});
    s = (await t.call('/api/state')).json;
    expect(s.availability.venues.pp['2026-10-28']).toEqual({ status: 'error', reason: 'unexpected shape', hours: {} });
  });

  it('old votes, bookings and alerts are pruned on a Pulse read', async () => {
    const [id] = await t.addPeople(['Test Ann']);
    await t.call('/api/vote', { person_id: id, add: ['2026-10-27|20'] });
    t.setNow(Date.parse('2026-10-28T09:00:00Z'));
    await t.call('/api/refresh', {});
    expect(t.rows.votes()).toEqual([]);
  });

  describe("Kevin's phone, real names and Booked and paid (Kevin, 30 Oct 2026)", () => {
    const book = async (id, extra = {}) => t.call('/api/booked', { slot: SLOT, person_id: id, venue: 'pdl', booked: true, start: '19:30', minutes: 90, ...extra });
    it('only a request with the admin key may use /api/admin, and the state says which phone is which', async () => {
      const [a] = await t.addPeople(['Test Ann']);
      expect((await t.call('/api/admin', { action: 'name', id: a, real_name: 'Test Annabel' })).status).toBe(401);
      expect((await t.call('/api/admin', { action: 'name', id: a, real_name: 'Test Annabel' }, { admin: 'wrong-key' })).status).toBe(401);
      expect((await t.call('/api/state')).json.admin).toBe(false);
      expect((await t.call('/api/state', undefined, { admin: ADMIN })).json.admin).toBe(true);
      // Every reply that carries the state says so, a tick's included, so Kevin's buttons never vanish after a save.
      expect((await t.call('/api/vote', { person_id: a, add: [SLOT] }, { admin: ADMIN })).json.admin).toBe(true);
      expect((await t.call('/api/vote', { person_id: a, remove: [SLOT] })).json.admin).toBe(false);
      expect((await t.call('/api/refresh', {}, { admin: ADMIN })).json.admin).toBe(true);
      expect((await t.call('/api/admin', { action: 'name', id: a, real_name: 'Test Annabel' }, { admin: ADMIN })).status).toBe(200);
    });
    it('a real name replaces the chosen name everywhere, keeps it as nick, and either name finds the same person', async () => {
      const [a, b] = await t.addPeople(['Test Sparky', 'Test Bob']);
      const r = await t.call('/api/admin', { action: 'name', id: a, real_name: 'Test Simon' }, { admin: ADMIN });
      expect(r.json.people.find((p) => p.id === a)).toEqual({ id: a, name: 'Test Simon', nick: 'Test Sparky', venues: ['si', 'pdl', 'pp', 'cu', 'tr'], savedAt: null });
      expect(r.json.people.find((p) => p.id === b)).toEqual({ id: b, name: 'Test Bob', venues: ['si', 'pdl', 'pp', 'cu', 'tr'], savedAt: null });
      expect((await t.call('/api/person', { name: 'test simon' })).json.id).toBe(a);
      expect((await t.call('/api/person', { name: 'Test Sparky' })).json.id).toBe(a);
      expect((await t.call('/api/admin', { action: 'name', id: a, real_name: '12' }, { admin: ADMIN })).status).toBe(400);
      expect((await t.call('/api/admin', { action: 'name', id: 999, real_name: 'Test Zed' }, { admin: ADMIN })).status).toBe(404);
      // An empty real name gives the chosen name back.
      expect((await t.call('/api/admin', { action: 'name', id: a, real_name: '' }, { admin: ADMIN })).json.people.find((p) => p.id === a)).toEqual({ id: a, name: 'Test Sparky', venues: ['si', 'pdl', 'pp', 'cu', 'tr'], savedAt: null });
    });
    // Kevin, 28 Nov 2026: "Can I have the option to remove people from the app please?" Shaped from the live list
    // that day: one player on the next day's paid booking with ticks later in the week, one who never ticked.
    it('Remove takes a player off every list and their ticks stop counting; the paid booking and the robot keep their name', async () => {
      const [k, b, c, d, s] = await t.addPeople(['Test Kev', 'Test Ben', 'Test Cat', 'Test Dan', 'Test Stu']);
      const LATER = '2026-10-30|18';
      for (const id of [b, c, d]) await t.call('/api/vote', { person_id: id, add: [LATER] });
      await t.call('/api/booked', { slot: SLOT, person_id: k, venue: 'pdl', booked: true, start: '19:30', minutes: 90, price: 40, players: [k, b, c, d] }, { admin: ADMIN });
      expect((await t.call('/api/admin', { action: 'remove', id: b })).status).toBe(401);                 // not Kevin's phone
      const r = await t.call('/api/admin', { action: 'remove', id: b }, { admin: ADMIN });
      expect(r.status).toBe(200);
      expect(r.json.people.map((p) => p.id)).toEqual([c, d, k, s]);
      expect(r.json.gone).toEqual([{ id: b, name: 'Test Ben' }]);
      expect([...r.json.votes[LATER]].sort()).toEqual([c, d].sort());                                     // 3 in, now 2
      expect(r.json.booked[SLOT].paid.players).toEqual([k, b, c, d]);                                     // the split is still four ways
      const robot = (await t.call('/api/robot/paid', undefined, { robot: ROBOT })).json.bookings[0];
      expect(robot.players.map((p) => p.name)).toEqual(['Test Kev', 'Test Ben', 'Test Cat', 'Test Dan']); // Splitwise still finds him
      // The whole list goes with it, the removed player too: the robot's guard on a name one slip out (19 Dec 2026).
      const roster = (await t.call('/api/robot/paid', undefined, { robot: ROBOT })).json.people;
      expect(roster.map((p) => p.id).sort((x, y) => x - y)).toEqual([b, c, d, k, s].sort((x, y) => x - y));
      expect(roster.find((p) => p.id === b)).toEqual({ id: b, name: 'Test Ben' });
      // His phone can no longer tick or set venues, and no new booking can include him.
      expect((await t.call('/api/vote', { person_id: b, add: ['2026-10-31|18'] })).status).toBe(404);
      expect((await t.call('/api/person', { id: b, venues: ['si'] })).status).toBe(404);
      expect((await t.call('/api/booked', { slot: '2026-10-31|18', person_id: k, venue: 'pdl', booked: true, start: '18:00', minutes: 60, price: 30, players: [k, b] }, { admin: ADMIN })).status).toBe(400);
      // On the paid booking he was already on, Kevin can keep him or take him off, but once off he cannot be added back.
      expect((await t.call('/api/admin', { action: 'paid', slot: SLOT, price: 40, players: [k, b, c] }, { admin: ADMIN })).status).toBe(200);
      expect((await t.call('/api/booked', { slot: SLOT, person_id: k, venue: 'pdl', booked: true, start: '19:30', minutes: 90, price: 40, players: [k, c, d] }, { admin: ADMIN })).status).toBe(200);
      expect((await t.call('/api/admin', { action: 'paid', slot: SLOT, price: 40, players: [k, b, c, d] }, { admin: ADMIN })).status).toBe(400);
      // A player who never ticked is simply gone; removing twice, or someone unknown, is refused.
      expect((await t.call('/api/admin', { action: 'remove', id: s }, { admin: ADMIN })).json.gone.map((p) => p.id).sort()).toEqual([b, s].sort());
      expect((await t.call('/api/admin', { action: 'remove', id: s }, { admin: ADMIN })).status).toBe(404);
      expect((await t.call('/api/admin', { action: 'remove', id: 999 }, { admin: ADMIN })).status).toBe(404);
      // The awards text goes to players on the list only.
      expect((await t.call('/api/robot/awards', undefined, { robot: ROBOT })).json.people.sort()).toEqual([c, d, k].sort());
    });
    it('Put back, or typing their name, brings a removed player back with their ticks; a real name cannot take a removed name', async () => {
      const [a, b] = await t.addPeople(['Test Ann', 'Test Ben']);
      await t.call('/api/vote', { person_id: b, add: [SLOT] });
      await t.call('/api/admin', { action: 'remove', id: b }, { admin: ADMIN });
      expect((await t.call('/api/admin', { action: 'restore', id: a }, { admin: ADMIN })).status).toBe(404);   // Ann was never removed
      expect((await t.call('/api/admin', { action: 'restore', id: b })).status).toBe(401);
      const back = await t.call('/api/admin', { action: 'restore', id: b }, { admin: ADMIN });
      expect(back.json.people.map((p) => p.id)).toEqual([a, b]);
      expect(back.json.gone).toEqual([]);
      expect(back.json.votes[SLOT]).toEqual([b]);                                                         // his tick counts again
      // Typing the name puts them back too: the same person, nothing new created.
      await t.call('/api/admin', { action: 'remove', id: b }, { admin: ADMIN });
      expect((await t.call('/api/person', { name: 'test ben' })).json).toMatchObject({ id: b, name: 'Test Ben', back: true });
      expect((await t.call('/api/state')).json.people.map((p) => p.id)).toEqual([a, b]);
      expect((await t.call('/api/person', { name: 'Test Ben' })).json.back).toBeUndefined();              // now just on the list
      // Two people with one name would make the name find the wrong one, a removed player included.
      await t.call('/api/admin', { action: 'remove', id: b }, { admin: ADMIN });
      const clash = await t.call('/api/admin', { action: 'name', id: a, real_name: 'Test Ben' }, { admin: ADMIN });
      expect(clash.status).toBe(409);
      expect(clash.json.error).toMatch(/removed player/);
    });
    it('the 40-player cap counts players on the list: a removal frees a place, and a full list refuses Put back', async () => {
      const names = Array.from({ length: 40 }, (_, i) => `Test Player ${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`);
      const ids = [];
      for (let i = 0; i < names.length; i += 20) {                       // 20 a minute keeps under the rate limit
        t.setNow(NOW + (i / 20) * 2 * MIN);
        ids.push(...(await t.addPeople(names.slice(i, i + 20))));
      }
      t.setNow(NOW + 6 * MIN);
      expect(ids.every(Boolean)).toBe(true);
      expect((await t.call('/api/person', { name: 'Test Newcomer' })).status).toBe(409);
      await t.call('/api/admin', { action: 'remove', id: ids[0] }, { admin: ADMIN });
      const n = await t.call('/api/person', { name: 'Test Newcomer' });
      expect(n.status).toBe(200);
      const full = await t.call('/api/admin', { action: 'restore', id: ids[0] }, { admin: ADMIN });
      expect(full.status).toBe(409);
      expect(full.json.error).toMatch(/full/);
      expect((await t.call('/api/person', { name: names[0] })).status).toBe(409);                        // typing it is refused too
      await t.call('/api/admin', { action: 'remove', id: n.json.id }, { admin: ADMIN });
      expect((await t.call('/api/admin', { action: 'restore', id: ids[0] }, { admin: ADMIN })).status).toBe(200);
    });
    it('Booked and paid needs a booked hour with its details, a sane price and real players; it shows on the booking', async () => {
      const [a, b, c] = await t.addPeople(['Test Ann', 'Test Bob', 'Test Cat']);
      const paid = (body) => t.call('/api/admin', { action: 'paid', slot: SLOT, ...body }, { admin: ADMIN });
      expect((await paid({ price: 36, players: [a, b] })).status).toBe(409);            // not booked yet
      await book(a);
      for (const price of [0, -1, 1001, 'x', null]) expect((await paid({ price, players: [a, b] })).status).toBe(400);
      expect((await paid({ price: 36, players: [] })).status).toBe(400);
      expect((await paid({ price: 36, players: [a, a] })).status).toBe(400);
      expect((await paid({ price: 36, players: [a, 999] })).status).toBe(400);
      const r = await paid({ price: 36.5, players: [a, b, c] });
      expect(r.status).toBe(200);
      expect(r.json.admin).toBe(true);
      expect(r.json.booked[SLOT]).toMatchObject({ person_id: a, venue: 'pdl', start: '19:30', minutes: 90, courts: 1 });
      expect(r.json.booked[SLOT].paid).toEqual({ price: 3650, players: [a, b, c], at: iso(NOW), splitwise: { state: null, at: null, note: null }, texts: { state: null, at: null, note: null } });
      // A price change before the robot starts is fine; Undo by anyone but Kevin's phone is refused.
      expect((await paid({ price: 40, players: [a, b] })).json.booked[SLOT].paid.price).toBe(4000);
      expect((await t.call('/api/booked', { slot: SLOT, booked: false })).status).toBe(409);
      expect((await book(b)).status).toBe(409);
      expect((await t.call('/api/admin', { action: 'unpaid', slot: SLOT }, { admin: ADMIN })).json.booked[SLOT].paid).toBeUndefined();
      expect((await t.call('/api/booked', { slot: SLOT, booked: false })).status).toBe(200);   // unpaid again: anyone may undo
    });
    // Kevin, 8 Nov 2026: "There should be no need to have a separate paid element." A booking marked at
    // 20:41 the night before sat with no price and the robot never ran; one Save now carries both.
    it('Kevin\'s phone books with the price and players in one save; anyone else, or a bad price, writes nothing', async () => {
      const [a, b, c] = await t.addPeople(['Test Ann', 'Test Bob', 'Test Cat']);
      expect((await book(a, { price: 32, players: [a, b] })).status).toBe(403);                         // not Kevin's phone
      for (const bad of [{ price: 0, players: [a] }, { price: 32, players: [] }, { price: 32, players: [a, 999] }, { players: [a] }]) {
        expect((await t.call('/api/booked', { slot: SLOT, person_id: a, venue: 'pdl', booked: true, start: '19:30', minutes: 90, ...bad }, { admin: ADMIN })).status).toBe(400);
      }
      // A price needs the start and the length (the robot's entry and texts say them): refused, nothing written.
      expect((await t.call('/api/booked', { slot: SLOT, person_id: a, venue: 'pdl', booked: true, price: 32, players: [a] }, { admin: ADMIN })).status).toBe(400);
      expect((await t.call('/api/state')).json.booked[SLOT]).toBeUndefined();                            // a refused save left no half booking
      const r = await t.call('/api/booked', { slot: SLOT, person_id: a, venue: 'pdl', booked: true, start: '19:30', minutes: 90, price: 32.4, players: [a, b, c] }, { admin: ADMIN });
      expect(r.status).toBe(200);
      expect(r.json.booked[SLOT]).toMatchObject({ person_id: a, venue: 'pdl', start: '19:30', minutes: 90 });
      expect(r.json.booked[SLOT].paid).toEqual({ price: 3240, players: [a, b, c], at: iso(NOW), splitwise: { state: null, at: null, note: null }, texts: { state: null, at: null, note: null } });
      // The robot sees it at once, exactly as if Booked and paid had been pressed.
      expect((await t.call('/api/robot/paid', undefined, { robot: ROBOT })).json.bookings.map((x) => [x.slot, x.pricePence])).toEqual([[SLOT, 3240]]);
      // Saved again before the robot starts: the new price and players win.
      expect((await t.call('/api/booked', { slot: SLOT, person_id: a, venue: 'pdl', booked: true, start: '19:30', minutes: 90, price: 40, players: [a, b] }, { admin: ADMIN })).json.booked[SLOT].paid).toMatchObject({ price: 4000, players: [a, b] });
      // Once the robot has claimed Splitwise, a re-save is refused and nothing changes.
      await t.call('/api/robot/paid', { slot: SLOT, step: 'splitwise', state: 'claimed', paidAt: iso(NOW) }, { robot: ROBOT });
      expect((await t.call('/api/booked', { slot: SLOT, person_id: a, venue: 'pdl', booked: true, start: '19:30', minutes: 90, price: 50, players: [a] }, { admin: ADMIN })).status).toBe(409);
      expect((await t.call('/api/state')).json.booked[SLOT].paid).toMatchObject({ price: 4000, players: [a, b] });
    });
    // Kevin, 8 Nov 2026: "do it all from the booking confirmation email and the information on the app at
    // that time". The Mac reads the venue's email; this route marks the hour and, with a price, pays it.
    it('a booking email marks an unmarked hour and, with a price, pays it with the players the app has; it never overrides a phone', async () => {
      const [k, b, c, d] = await t.addPeople(['Test Kev', 'Test Bob', 'Test Cat', 'Test Dan']);
      await t.call('/api/person', { id: d, venues: ['si'] });                                  // Dan cannot get to Huntingdon
      for (const id of [b, c, d]) await t.call('/api/vote', { person_id: id, add: [SLOT] });
      const email = (body) => t.call('/api/robot/booking', { slot: SLOT, venue: 'pp', start: '19:30', minutes: 60, person_id: k, ...body }, { robot: ROBOT });
      expect((await t.call('/api/robot/booking', { slot: SLOT, venue: 'pp', start: '19:30', minutes: 60, person_id: k })).status).toBe(401);
      for (const bad of [{ venue: 'xx' }, { start: '18:30' }, { minutes: undefined }, { price_pence: 0 }, { price_pence: 12.5 }, { slot: '2026-10-20|19' }]) expect((await email(bad)).status).toBe(400);
      expect((await email({ person_id: 999 })).status).toBe(404);
      expect((await t.call('/api/state')).json.booked[SLOT]).toBeUndefined();                  // nothing written by a refusal
      const r = await email({ price_pence: 3460 });
      expect(r.json).toEqual({ ok: true, booked: true, paid: true, venue: 'pp', alreadyPaid: false });
      const s = (await t.call('/api/state')).json.booked[SLOT];
      expect(s).toMatchObject({ person_id: k, venue: 'pp', start: '19:30', minutes: 60 });
      expect(s.paid).toMatchObject({ price: 3460, players: [b, c, k] });                        // who said 19:00 and can get there, then Kevin
      expect((await t.call('/api/robot/paid', undefined, { robot: ROBOT })).json.bookings.map((x) => x.slot)).toEqual([SLOT]);
      expect((await email({ price_pence: 9999 })).json).toEqual({ ok: true, booked: false, paid: false, venue: 'pp', alreadyPaid: true });   // a price already there stays
      expect((await t.call('/api/state')).json.booked[SLOT].paid.price).toBe(3460);
    });
    it('a booking email for an hour already marked on a phone keeps that venue and times, and a Matchi email (no price) leaves the price to Kevin', async () => {
      const [k, b] = await t.addPeople(['Test Kev', 'Test Bob']);
      await book(b);                                                                          // Bob marked it: Cambridge 19:30, 90 min
      expect((await t.call('/api/robot/booking', { slot: SLOT, venue: 'pp', start: '19:00', minutes: 60, person_id: k }, { robot: ROBOT })).json).toEqual({ ok: true, booked: false, paid: false, venue: 'pdl', alreadyPaid: false });
      expect((await t.call('/api/state')).json.booked[SLOT]).toMatchObject({ person_id: b, venue: 'pdl', start: '19:30', minutes: 90 });
      expect((await t.call('/api/state')).json.booked[SLOT].paid).toBeUndefined();
      // ...and an email WITH a price for another venue never pays Bob's Cambridge booking.
      expect((await t.call('/api/robot/booking', { slot: SLOT, venue: 'pp', start: '19:30', minutes: 60, person_id: k, price_pence: 3460 }, { robot: ROBOT })).json).toMatchObject({ booked: false, paid: false, venue: 'pdl' });
      expect((await t.call('/api/state')).json.booked[SLOT].paid).toBeUndefined();
      // The same venue's email does pay it: Bob's hour, priced from Kevin's email.
      expect((await t.call('/api/robot/booking', { slot: SLOT, venue: 'pdl', start: '19:30', minutes: 90, person_id: k, price_pence: 3600 }, { robot: ROBOT })).json).toMatchObject({ booked: false, paid: true, venue: 'pdl' });
    });
    it('the robot claims each step once: done or failed only from claimed, nothing after a claim until Kevin retries a failure', async () => {
      const [a, b] = await t.addPeople(['Test Ann', 'Test Bob']);
      await t.call('/api/admin', { action: 'name', id: b, real_name: 'Test Robert' }, { admin: ADMIN });
      await book(a);
      await t.call('/api/admin', { action: 'paid', slot: SLOT, price: 36, players: [a, b] }, { admin: ADMIN });
      expect((await t.call('/api/robot/paid')).status).toBe(401);
      const list = (await t.call('/api/robot/paid', undefined, { robot: ROBOT })).json.bookings;
      expect(list).toEqual([{
        slot: SLOT, date: '2026-10-28', day: 'Wed 28 Oct', venue: { code: 'pdl', short: 'Cambridge', label: 'PDL Padel United Cambridge' }, start: '19:30', minutes: 90, pricePence: 3600, paidAt: iso(NOW),
        splitwise: { state: null, at: null, note: null }, texts: { state: null, at: null, note: null },
        players: [{ id: a, name: 'Test Ann', nick: 'Test Ann' }, { id: b, name: 'Test Robert', nick: 'Test Bob' }], otherEntries: [],
      }]);
      const step = (step, state, note, paidAt = iso(NOW)) => t.call('/api/robot/paid', { slot: SLOT, step, state, note, paidAt }, { robot: ROBOT });
      expect((await step('splitwise', 'done')).json.changed).toBe(false);               // never done without a claim
      expect((await step('texts', 'claimed')).json.changed).toBe(false);                // never texts before the Splitwise entry is done
      expect((await t.call('/api/robot/paid', { slot: SLOT, step: 'splitwise', state: 'claimed' }, { robot: ROBOT })).status).toBe(400);   // a claim names the version it read
      expect((await step('splitwise', 'claimed', null, '2026-01-01T00:00:00.000Z')).json.changed).toBe(false);   // ...and an old version never wins
      expect((await step('splitwise', 'claimed')).json.changed).toBe(true);
      expect((await step('splitwise', 'claimed')).json.changed).toBe(false);            // a second claim never wins
      expect((await t.call('/api/admin', { action: 'paid', slot: SLOT, price: 50, players: [a, b] }, { admin: ADMIN })).status).toBe(409);
      expect((await t.call('/api/admin', { action: 'retry', slot: SLOT, step: 'splitwise' }, { admin: ADMIN })).status).toBe(409);   // claimed is not failed
      expect((await step('splitwise', 'failed', 'Splitwise refused it')).json.changed).toBe(true);
      expect((await t.call('/api/state')).json.booked[SLOT].paid.splitwise).toMatchObject({ state: 'failed', note: 'Splitwise refused it' });
      expect((await t.call('/api/admin', { action: 'retry', slot: SLOT, step: 'splitwise' }, { admin: ADMIN })).status).toBe(200);
      expect((await step('splitwise', 'claimed')).json.changed).toBe(true);
      expect((await step('splitwise', 'done', 'expense 123')).json.changed).toBe(true);
      expect((await step('texts', 'claimed')).json.changed).toBe(true);
      expect((await step('texts', 'done', '1 of 1 sent')).json.changed).toBe(true);
      expect((await t.call('/api/robot/paid', undefined, { robot: ROBOT })).json.bookings).toEqual([]);
      expect((await t.call('/api/robot/paid', { slot: SLOT, step: 'nope', state: 'done' }, { robot: ROBOT })).status).toBe(400);
    });
    // 27 Nov 2026: the robot's Splitwise sign-in lapsed. Kevin's sign-in is all such a step waits on.
    it('the robot resumes only a step that failed because it was signed out of Splitwise', async () => {
      const [a, b] = await t.addPeople(['Test Ann', 'Test Bob']);
      await book(a);
      await t.call('/api/admin', { action: 'paid', slot: SLOT, price: 36, players: [a, b] }, { admin: ADMIN });
      const step = (step, state, note) => t.call('/api/robot/paid', { slot: SLOT, step, state, note, paidAt: iso(NOW) }, { robot: ROBOT });
      expect((await step('splitwise', 'resume')).json.changed).toBe(false);             // nothing to resume
      expect((await step('splitwise', 'claimed')).json.changed).toBe(true);
      expect((await step('splitwise', 'resume')).json.changed).toBe(false);             // claimed is not failed
      expect((await step('splitwise', 'failed', 'Test Bob: not in the Splitwise group. Fix it, then Retry')).json.changed).toBe(true);
      expect((await step('splitwise', 'resume')).json.changed).toBe(false);             // any other failure is Kevin's Retry
      expect((await t.call('/api/admin', { action: 'retry', slot: SLOT, step: 'splitwise' }, { admin: ADMIN })).status).toBe(200);
      expect((await step('splitwise', 'claimed')).json.changed).toBe(true);
      expect((await step('splitwise', 'failed', `The robot is ${SIGNED_OUT_MARK}. Sign it in on the Mac and it carries on by itself`)).json.changed).toBe(true);
      expect((await step('splitwise', 'resume')).json.changed).toBe(true);
      expect((await t.call('/api/state')).json.booked[SLOT].paid.splitwise).toMatchObject({ state: null, note: null });
      expect((await step('splitwise', 'resume')).json.changed).toBe(false);             // once
      expect((await t.call('/api/robot/paid', { slot: SLOT, step: 'splitwise', state: 'retry' }, { robot: ROBOT })).status).toBe(400);   // Retry stays Kevin's
    });

    // Kevin, 19 Dec 2026: a player is added to Splitwise only once they owe money, so a booking held for
    // one goes on by itself once they are added, with no Retry. Only the note's start counts.
    it('the robot also resumes a Splitwise entry held only for a player not in the Splitwise group yet', async () => {
      const [a, b] = await t.addPeople(['Test Ann', 'Test Bob']);
      await book(a);
      await t.call('/api/admin', { action: 'paid', slot: SLOT, price: 36, players: [a, b] }, { admin: ADMIN });
      const step = (step, state, note) => t.call('/api/robot/paid', { slot: SLOT, step, state, note, paidAt: iso(NOW) }, { robot: ROBOT });
      expect((await step('splitwise', 'claimed')).json.changed).toBe(true);
      expect((await step('splitwise', 'failed', `Test Bob: not in the Splitwise group. ${WAITING_MARK}`)).json.changed).toBe(true);
      expect((await step('splitwise', 'resume')).json.changed).toBe(false);             // the mark must start the note
      expect((await t.call('/api/admin', { action: 'retry', slot: SLOT, step: 'splitwise' }, { admin: ADMIN })).status).toBe(200);
      expect((await step('splitwise', 'claimed')).json.changed).toBe(true);
      expect((await step('splitwise', 'failed', `${WAITING_MARK}. Test Bob: not in the Splitwise group under that name`)).json.changed).toBe(true);
      expect((await step('splitwise', 'resume')).json.changed).toBe(true);
      expect((await t.call('/api/state')).json.booked[SLOT].paid.splitwise).toMatchObject({ state: null, note: null });
    });
    // 27 Nov 2026: the robot's setup check, shown only on Kevin's phone (the People screen).
    it('the robot reads the list and posts each player\'s setup; only Kevin\'s phone gets it back', async () => {
      const [a, b] = await t.addPeople(['Test Ann', 'Test Bob']);
      await t.call('/api/admin', { action: 'name', id: b, real_name: 'Test Robert' }, { admin: ADMIN });
      expect((await t.call('/api/robot/setup')).status).toBe(401);
      expect((await t.call('/api/robot/setup', undefined, { robot: ROBOT })).json.people)
        .toEqual([{ id: a, name: 'Test Ann', nick: 'Test Ann' }, { id: b, name: 'Test Robert', nick: 'Test Bob' }]);
      await t.call('/api/admin', { action: 'remove', id: a }, { admin: ADMIN });
      const after = (await t.call('/api/robot/setup', undefined, { robot: ROBOT })).json;
      expect(after.people.map((p) => p.id)).toEqual([b]);                                   // checked: the list as it is
      expect(after.everyone).toEqual([{ id: a, name: 'Test Ann' }, { id: b, name: 'Test Robert' }]);   // the guard: removed too
      await t.call('/api/admin', { action: 'restore', id: a }, { admin: ADMIN });
      expect((await t.call('/api/state', undefined, { admin: ADMIN })).json.setup).toBe(null);   // before the first check
      const post = (people) => t.call('/api/robot/setup', { people }, { robot: ROBOT });
      const long = 'x'.repeat(200);
      const r = await post({ [a]: { state: 'ready', notes: [] }, [b]: { state: 'missing', notes: ['not in the Padel WhatsApp group under that name', long, 'c', 'd', 'e', 7] }, 999: { state: 'ready', notes: [] } });
      expect(r.json).toEqual({ ok: true, saved: 2 });                                     // a person no longer on the list is dropped
      const setup = (await t.call('/api/state', undefined, { admin: ADMIN })).json.setup;
      expect(setup.at).toBe(iso(NOW));
      expect(setup.people[a]).toEqual({ state: 'ready', notes: [] });
      expect(setup.people[b].notes).toEqual(['not in the Padel WhatsApp group under that name', 'x'.repeat(120), 'c', 'd']);
      const pub = (await t.call('/api/state')).json;
      expect(pub).not.toHaveProperty('setup');                                            // never on anyone else's page
      expect(pub.admin).toBe(false);
      expect((await t.call('/api/admin', { action: 'name', id: a, real_name: 'Test Anna' }, { admin: ADMIN })).json.setup.people[a]).toEqual({ state: 'ready', notes: [] });
      expect((await post({ [a]: { state: 'fine' } })).status).toBe(400);
      expect((await post({ x: { state: 'ready' } })).status).toBe(400);
      expect((await post([])).status).toBe(400);
      expect((await t.call('/api/robot/setup', { people: {} }, { robot: 'wrong' })).status).toBe(401);
    });
    it('a paid booking the robot has not finished survives midnight; a finished or unpaid one is cleared as before', async () => {
      const [a] = await t.addPeople(['Test Ann']);
      await book(a);
      await t.call('/api/admin', { action: 'paid', slot: SLOT, price: 36, players: [a] }, { admin: ADMIN });
      await t.repo.prune('2026-10-29');
      expect(await t.repo.getBooked(SLOT)).toMatchObject({ slot: SLOT, price_pence: 3600 });
      // After midnight the page still lists it for Kevin's Retry, and a retry of last night's booking is accepted.
      t.setNow(Date.parse('2026-10-29T09:00:00Z'));
      expect((await t.call('/api/state')).json.earlier).toEqual([{ slot: SLOT, day: 'Wed 28 Oct', venue: 'Cambridge', start: '19:30', minutes: 90, paid: expect.objectContaining({ price: 3600 }) }]);
      expect(await t.repo.markStep(SLOT, 'splitwise', 'claimed', null, iso(NOW), iso(NOW))).toBe(true);
      expect(await t.repo.markStep(SLOT, 'splitwise', 'failed', 'no group', iso(NOW))).toBe(true);
      expect((await t.call('/api/admin', { action: 'retry', slot: SLOT, step: 'splitwise' }, { admin: ADMIN })).status).toBe(200);
      expect((await t.call('/api/admin', { action: 'retry', slot: '2026-10-20|19', step: 'splitwise' }, { admin: ADMIN })).status).toBe(400);   // older than a week
      expect(await t.repo.markStep(SLOT, 'splitwise', 'claimed', null, iso(NOW), iso(NOW))).toBe(true);
      expect(await t.repo.markStep(SLOT, 'splitwise', 'done', null, iso(NOW))).toBe(true);
      expect(await t.repo.markStep(SLOT, 'texts', 'claimed', null, iso(NOW), iso(NOW))).toBe(true);
      expect(await t.repo.markStep(SLOT, 'texts', 'done', null, iso(NOW))).toBe(true);
      await t.repo.prune('2026-10-29');
      expect(await t.repo.getBooked(SLOT)).toBeNull();
    });
    // Kevin, 30 Dec 2026: a second booking on one day stopped on the first one's Splitwise entry.
    it("two bookings on one day: the robot is told the other's entry, once that is finished too, and after midnight", async () => {
      const [a, b] = await t.addPeople(['Test Ann', 'Test Bob']);
      const AM = '2026-10-28|18';
      const NEXT = '2026-10-29|19';
      for (const slot of [AM, SLOT, NEXT]) {
        expect((await t.call('/api/booked', { slot, person_id: a, venue: 'pdl', booked: true, start: `${slot.slice(-2)}:00`, minutes: 60, price: 20, players: [a, b] }, { admin: ADMIN })).status).toBe(200);
      }
      const step = async (slot, s, state, note) => expect((await t.call('/api/robot/paid', { slot, step: s, state, note, paidAt: iso(NOW) }, { robot: ROBOT })).json.changed).toBe(true);
      const list = async () => (await t.call('/api/robot/paid', undefined, { robot: ROBOT })).json.bookings;
      const others = async () => Object.fromEntries((await list()).map((x) => [x.slot, x.otherEntries.map((o) => o.id)]));
      expect(await others()).toEqual({ [AM]: [], [SLOT]: [], [NEXT]: [] });
      await step(AM, 'splitwise', 'claimed');
      expect((await others())[SLOT]).toEqual([]);                                      // claimed is not an entry yet
      await step(AM, 'splitwise', 'done', 'already in Splitwise (entry 77); new: someone');
      expect(await others()).toEqual({ [AM]: [], [SLOT]: ['77'], [NEXT]: [] });        // never its own, never another day's
      expect((await list()).find((x) => x.slot === SLOT).otherEntries).toEqual([{ id: '77', slot: AM, start: '18:00', minutes: 60, players: [a, b] }]);
      await step(AM, 'texts', 'claimed');
      await step(AM, 'texts', 'done', '1 of 1 sent');
      expect(await others()).toEqual({ [SLOT]: ['77'], [NEXT]: [] });                  // finished: off the list, still named
      await t.repo.prune('2026-10-29');
      expect((await others())[SLOT]).toEqual(['77']);                                  // paid for late: tried again next morning
      await step(SLOT, 'splitwise', 'claimed');
      await step(SLOT, 'splitwise', 'done', 'entry 78');
      await step(SLOT, 'texts', 'claimed');
      await step(SLOT, 'texts', 'done', '1 of 1 sent');
      await t.repo.prune('2026-10-29');                                                // both finished: both go
      expect([await t.repo.getBooked(AM), await t.repo.getBooked(SLOT)]).toEqual([null, null]);
      expect(await t.repo.getBooked(NEXT)).not.toBeNull();
    });
    it('an unfinished paid booking is kept a week and no longer (review of PR #858)', async () => {
      const [a] = await t.addPeople(['Test Ann']);
      await book(a);
      await t.call('/api/admin', { action: 'paid', slot: SLOT, price: 36, players: [a] }, { admin: ADMIN });
      await t.repo.prune('2026-11-04');                       // 7 days on: still kept
      expect(await t.repo.getBooked(SLOT)).not.toBeNull();
      await t.repo.prune('2026-11-05');                       // 8 days on: gone
      expect(await t.repo.getBooked(SLOT)).toBeNull();
    });
    it('once the robot has started on Splitwise, nothing changes or removes the booking, Kevin\'s phone included (review of PR #858)', async () => {
      const [a, b] = await t.addPeople(['Test Ann', 'Test Bob']);
      await book(a);
      await t.call('/api/admin', { action: 'paid', slot: SLOT, price: 36, players: [a, b] }, { admin: ADMIN });
      // Before the robot starts, Kevin may Undo; anyone else may not, even straight through the repo.
      expect(await t.repo.clearBooked(SLOT, false)).toBe(false);
      expect((await book(a, { minutes: 60 })).status).toBe(409);
      const readAt = (await t.call('/api/robot/paid', undefined, { robot: ROBOT })).json.bookings[0].paidAt;   // the robot reads 90 minutes
      t.setNow(NOW + MIN);
      expect((await t.call('/api/booked', { slot: SLOT, person_id: a, venue: 'pdl', booked: true, minutes: 60 }, { admin: ADMIN })).status).toBe(200);
      // Kevin's re-mark made a new version: the robot's claim on what it read before cannot win.
      expect(await t.repo.markStep(SLOT, 'splitwise', 'claimed', null, iso(NOW), readAt)).toBe(false);
      const now = (await t.call('/api/robot/paid', undefined, { robot: ROBOT })).json.bookings[0];
      expect(now).toMatchObject({ minutes: 60, paidAt: iso(NOW + MIN) });
      expect(await t.repo.markStep(SLOT, 'splitwise', 'claimed', null, iso(NOW), now.paidAt)).toBe(true);
      for (const call of [
        () => t.call('/api/booked', { slot: SLOT, booked: false }, { admin: ADMIN }),
        () => t.call('/api/booked', { slot: SLOT, person_id: a, venue: 'pdl', booked: true, start: '19:00' }, { admin: ADMIN }),
        () => t.call('/api/admin', { action: 'paid', slot: SLOT, price: 48, players: [a, b] }, { admin: ADMIN }),
        () => t.call('/api/admin', { action: 'unpaid', slot: SLOT }, { admin: ADMIN }),
      ]) expect((await call()).status).toBe(409);
      // "Booked 2nd court" (the court count alone) is anyone's, and keeps the paid record.
      expect((await t.call('/api/booked', { slot: SLOT, person_id: b, venue: 'pdl', booked: true, courts: 2 })).status).toBe(200);
      expect(await t.repo.getBooked(SLOT)).toMatchObject({ courts: 2, price_pence: 3600, splitwise_state: 'claimed', minutes: 60 });
    });
    it('a real name nobody else has; people listed by the name shown; a price is a real amount of at least a penny (review of PR #858)', async () => {
      const [a, b, c] = await t.addPeople(['Test Zed', 'Test Sam', 'Test Amy']);
      expect((await t.call('/api/admin', { action: 'name', id: a, real_name: 'test sam' }, { admin: ADMIN })).status).toBe(409);
      expect((await t.call('/api/admin', { action: 'name', id: a, real_name: 'Test Abe' }, { admin: ADMIN })).json.people.map((p) => p.name)).toEqual(['Test Abe', 'Test Amy', 'Test Sam']);
      expect((await t.call('/api/admin', { action: 'name', id: b, real_name: 'Test Abe' }, { admin: ADMIN })).status).toBe(409);
      await book(a);
      for (const price of [true, '1e2', '', ' ', 0.001, '36.555', [36]]) expect((await t.call('/api/admin', { action: 'paid', slot: SLOT, price, players: [a, c] }, { admin: ADMIN })).status).toBe(400);
      expect((await t.call('/api/admin', { action: 'paid', slot: SLOT, price: '36.50', players: [a, c] }, { admin: ADMIN })).json.booked[SLOT].paid.price).toBe(3650);
    });
  });

  describe('POST /api/courts (the Mac\'s Matchi read)', () => {
    it('University days in the Mac\'s read: its hours show, count towards a DM, and Book opens its calendar on that day (Kevin, 29 Oct 2026)', async () => {
      const ids = await t.addPeople(NAMES.slice(0, 4));
      expect((await t.call('/api/state')).json.people.every((p) => p.venues.includes('cu'))).toBe(true);   // new people can do every venue
      const body = macBody(NOW);                              // the seed's read is at NOW: an older one is refused (409)
      body.venues.cu = parseGladstone(GLADSTONE, londonDates(NOW), NOW);
      // Leave St Ives and PDL with no free court at 07:00 on 3 Nov, so the University alone is ready.
      body.venues.si['2026-11-03'] = { status: 'ok', starts: {} };
      body.venues.pdl['2026-11-03'] = { status: 'ok', starts: {} };
      expect((await t.call('/api/courts', body, { robot: ROBOT })).status).toBe(200);
      for (const id of ids) await t.call('/api/vote', { person_id: id, add: ['2026-11-03|07'] });
      const s = (await t.call('/api/state')).json;
      expect(s.availability.fresh.cu).toBe(true);
      expect(s.availability.venues.cu['2026-11-03'].hours['07']).toMatchObject({ free: true, courts: 2, min: 60, max: 180 });
      expect(s.availability.venues.cu['2026-11-06']).toEqual({ status: 'closed', hours: {} });
      expect(s.availability.venues.cu['2026-10-28']).toEqual({ status: 'error', reason: 'day not in the reply', hours: {} });
      const r = s.ready.find((x) => x.slot === '2026-11-03|07');
      expect(r.venues.map((v) => v.code)).toEqual(['cu']);   // St Ives and PDL have no court then; Huntingdon's seed has no 3 Nov
      const cu = r.venues.find((v) => v.code === 'cu');
      expect(cu).toMatchObject({ count: 4, courts: 2, book: 'https://cambridgesport.gladstonego.cloud/book/calendar/USCAPADWO02?activityDate=2026-11-03T06:00:00.000Z' });
      expect(s.venueInfo.cu).toMatchObject({ label: 'University of Cambridge Sports Centre', short: 'Cambridge Uni' });
      expect(t.relayCalls.some((c) => /Cambridge Uni: 4 in \(Test Ann, Test Bob, Test Cat, Test Dan\), starts 07:00 \(60 to 180 min, 2 courts\), book <https:\/\/cambridgesport\.gladstonego\.cloud\/book\/calendar\/USCAPADWO02\?activityDate=2026-11-03T06:00:00\.000Z>/.test(c.body.text))).toBe(true);
      expect(bookUrl(venueConfig(), 'cu', '2026-07-01')).toBe('https://cambridgesport.gladstonego.cloud/book/calendar/USCAPADWO02?activityDate=2026-07-01T06:00:00.000Z');
    });

    it('Trumpington days in the Mac\'s read (Kevin, 30 Dec 2026): its hours show, count towards a DM for those who can get there, and Book opens its Playtomic page', async () => {
      const ids = await t.addPeople(NAMES.slice(0, 5));
      expect((await t.call('/api/state')).json.people.every((p) => p.venues.includes('tr'))).toBe(true);   // new people can do every venue
      // Test Eve cannot get to Trumpington: she is in at 19:00 on 3 Nov but never counted there.
      await t.call('/api/person', { id: ids[4], venues: ['si', 'pdl', 'pp', 'cu'] });
      const body = macBody(NOW);
      // Playtomic's reply for 3 Nov (GMT): both doubles courts free at 19:00, for 60 or 90 minutes.
      const courts = [{ id: 'c1', name: 'Padel 1', double: true }, { id: 'c2', name: 'Padel 2', double: true }];
      const reply = (date) => ['c1', 'c2'].map((id) => ({ resource_id: id, start_date: date, slots: [{ start_time: '19:00:00', duration: 60 }, { start_time: '19:00:00', duration: 90 }] }));
      body.venues.tr = Object.fromEntries(londonDates(NOW).map((d) => [d, parsePlaytomic(reply(d), courts, d)]));
      body.venues.si['2026-11-03'] = { status: 'ok', starts: {} };
      body.venues.pdl['2026-11-03'] = { status: 'ok', starts: {} };
      expect((await t.call('/api/courts', body, { robot: ROBOT })).status).toBe(200);
      for (const id of ids) await t.call('/api/vote', { person_id: id, add: ['2026-11-03|19'] });
      const s = (await t.call('/api/state')).json;
      expect(s.availability.fresh.tr).toBe(true);
      expect(s.availability.venues.tr['2026-11-03'].hours['19']).toMatchObject({ free: true, courts: 2, min: 60, max: 90 });
      const r = s.ready.find((x) => x.slot === '2026-11-03|19');
      const tr = r.venues.find((v) => v.code === 'tr');
      expect(tr).toMatchObject({ count: 4, courts: 2, book: 'https://playtomic.com/clubs/trumpington-padel' });
      expect(tr.names).toEqual(['Test Ann', 'Test Bob', 'Test Cat', 'Test Dan']);
      expect(s.venueInfo.tr).toMatchObject({ label: 'Trumpington Padel', short: 'Trumpington' });
      expect(s.venueInfo.tr.book['2026-11-03']).toBe('https://playtomic.com/clubs/trumpington-padel');
      expect(t.relayCalls.some((c) => /Trumpington: 4 in \(Test Ann, Test Bob, Test Cat, Test Dan\), starts 19:00 \(60 to 90 min, 2 courts\), book <https:\/\/playtomic\.com\/clubs\/trumpington-padel>/.test(c.body.text))).toBe(true);
      // A later read from an older reader (no Trumpington days): "couldn't check", never the last read passed off as fresh.
      expect((await t.call('/api/courts', macBody(NOW), { robot: ROBOT })).status).toBe(200);
      expect((await t.call('/api/state')).json.availability.venues.tr['2026-11-03']).toEqual({ status: 'error', reason: 'not in the last read', hours: {} });
      // A booking at Trumpington is a known venue.
      expect((await t.call('/api/booked', { slot: '2026-11-03|19', person_id: ids[0], venue: 'tr', booked: true, start: '19:00', minutes: 90 })).status).toBe(200);
    });

    it('a later read without University days (an older reader) leaves it "couldn\'t check", never the last read\'s days (review of PR #854)', async () => {
      const first = macBody(NOW);
      first.venues.cu = parseGladstone(GLADSTONE, londonDates(NOW), NOW);
      expect((await t.call('/api/courts', first, { robot: ROBOT })).status).toBe(200);
      expect((await t.call('/api/state')).json.availability.venues.cu['2026-11-03'].status).toBe('ok');
      expect((await t.call('/api/courts', macBody(NOW), { robot: ROBOT })).status).toBe(200);
      const s = (await t.call('/api/state')).json;
      expect(s.availability.venues.cu['2026-11-03']).toEqual({ status: 'error', reason: 'not in the last read', hours: {} });
      expect(s.availability.venues.si['2026-10-28'].status).toBe('ok');
    });

    it('needs the robot key: none, another key, or a wrong one is 401', async () => {
      for (const robot of ['', 'feedc0de1234567890abcdef', `${ROBOT}x`]) expect((await t.call('/api/courts', macBody(), { robot })).status, robot).toBe(401);
    });

    it('stores the saved pages, reads Pulse once (it is due), alerts, and answers with both read times', async () => {
      await t.seedAvailability({}, NOW - 60 * MIN);
      const ids = await t.addPeople(NAMES.slice(0, 4));
      for (const id of ids) await t.call('/api/vote', { person_id: id, add: ['2026-10-28|07'] }, { drain: false });
      await t.drain();
      t.relayCalls.length = 0;
      t.calls.length = 0;
      const body = macBody(NOW - 30 * 1000);
      expect([Object.keys(body.venues.si).length, Object.keys(body.venues.pdl).length]).toEqual([14, 14]);   // 14 dates per venue
      const r = await t.call('/api/courts', body, { robot: ROBOT, drain: false });
      expect(r.status).toBe(200);
      // The alert check runs in waitUntil: the reply only says it is under way.
      expect(r.json).toEqual({ ok: true, matchiFetchedAt: iso(NOW - 30 * 1000), pulseFetchedAt: iso(NOW), alerted: 'checking', ready: 1 });
      expect(t.waits).toHaveLength(1);                        // handed to waitUntil, not awaited by the reply
      await t.drain();
      expect(t.calls.filter((c) => c.host.endsWith('cloudfunctions.net'))).toHaveLength(1);
      expect(t.relayCalls).toHaveLength(1);
      expect(t.relayCalls[0].body.text).toMatch(/^Padel: Wed 28 Oct 07:00\. St Ives: 4 in .* Huntingdon: 4 in .* Courts checked: St Ives 09:44, Huntingdon 09:45\./);
      const s = (await t.call('/api/state')).json;
      // The saved body carries no max (strip), so the longest booking falls back to the shortest.
      expect(s.availability.venues.si['2026-10-28'].hours['07']).toEqual({ free: true, min: 60, max: 60, courts: 2, starts: ['07:00', '07:30'], mins: [60, 60], maxs: [60, 60], courtsBy: [2, 2] });
      // St Ives day 10 (5 Nov) is beyond its booking window: "not open yet", never counted.
      expect(s.availability.venues.si['2026-11-05']).toEqual({ status: 'closed', hours: {} });
      expect(s.availability.venues.pdl['2026-11-09'].status).toBe('ok');
      expect(s.availability.venues.pdl['2026-10-28'].hours['09'].free).toBe(true);
      expect(s.availability.checkedAt).toEqual({ si: iso(NOW - 30 * 1000), pdl: iso(NOW - 30 * 1000), pp: iso(NOW), cu: null, tr: null });
      // A read with no University days (an older reader) stores none under its readAt: "couldn't check", never stale days passed off as fresh.
      expect(s.availability.venues.cu['2026-10-28']).toEqual({ status: 'error', reason: 'not in the last read', hours: {} });

      const g = await t.call('/api/courts', undefined, { robot: ROBOT });
      expect(g.json).toEqual({
        ok: true, version: VERSION, matchiFetchedAt: iso(NOW - 30 * 1000), pulseFetchedAt: iso(NOW),
        venueStatus: { si: { ok: 7, closed: 7 }, pdl: { ok: 14 }, pp: { ok: 14 }, cu: { missing: 14 }, tr: { missing: 14 } },   // this body has no University or Trumpington days (an older reader)
      });
    });

    it('does not call Pulse when its last read is under 15 minutes old', async () => {
      t.setNow(NOW + 5 * MIN);
      expect((await t.call('/api/courts', macBody(NOW + 5 * MIN), { robot: ROBOT })).status).toBe(200);
      expect(t.calls).toHaveLength(0);
    });

    it('refuses a read older (or newer) than 10 minutes: the Mac may have slept mid-run', async () => {
      expect((await t.call('/api/courts', macBody(NOW - 11 * MIN), { robot: ROBOT })).json).toEqual({ error: 'readAt is not within 10 minutes of now' });
      expect((await t.call('/api/courts', macBody(NOW + 11 * MIN), { robot: ROBOT })).status).toBe(400);
      expect((await t.call('/api/courts', { ...macBody(), readAt: 'yesterday' }, { robot: ROBOT })).status).toBe(400);
    });

    it('refuses a read older than the one stored (409)', async () => {
      expect((await t.call('/api/courts', macBody(NOW), { robot: ROBOT })).status).toBe(200);
      expect((await t.call('/api/courts', macBody(NOW - MIN), { robot: ROBOT })).status).toBe(409);
    });

    it('validates strictly: venues, statuses, start times, whole numbers', async () => {
      const PDL_OK = { '2026-10-28': { status: 'closed' } };
      const day = (d) => ({ readAt: iso(NOW), venues: { si: { '2026-10-28': d }, pdl: PDL_OK } });
      const both = (v) => ({ readAt: iso(NOW), venues: { ...v, pdl: v.pdl || PDL_OK } });
      const bad = [
        both({ si: PDL_OK, pp: { '2026-10-28': { status: 'closed' } } }),
        both({ si: [] }),
        { readAt: iso(NOW), venues: [] },
        day({ status: 'open' }),
        day({ status: 'ok' }),
        day({ status: 'ok', starts: { '7:00': { courts: 1, min: 60 } } }),
        day({ status: 'ok', starts: { '24:00': { courts: 1, min: 60 } } }),
        day({ status: 'ok', starts: { '19:00': { courts: 0, min: 60 } } }),
        day({ status: 'ok', starts: { '19:00': { courts: 1, min: 1.5 } } }),
        day({ status: 'ok', starts: { '19:00': { courts: '1', min: 60 } } }),
        day('ok'),
        both({ si: { '2026-11-10': { status: 'closed' }, '2026-10-26': { status: 'closed' } } }),   // nothing inside the window
      ];
      for (const b of bad) expect((await t.call('/api/courts', b, { robot: ROBOT })).status, JSON.stringify(b)).toBe(400);
      // Item 3: both venues every time. A body without pdl would have kept PDL's old days under the
      // new readAt, reading as fresh.
      const noPdl = await t.call('/api/courts', { readAt: iso(NOW), venues: { si: { '2026-10-28': { status: 'closed' } } } }, { robot: ROBOT });
      expect(noPdl).toMatchObject({ status: 400, json: { error: 'venues.pdl is needed' } });
      expect((await t.call('/api/courts', { readAt: iso(NOW), venues: { pdl: { '2026-10-28': { status: 'closed' } } } }, { robot: ROBOT })).json).toEqual({ error: 'venues.si is needed' });
      // Item 5: each venue needs at least one date inside the 7 days; an empty or all-outside venue is refused.
      for (const pdl of [{}, { '2026-11-10': { status: 'closed' } }]) {
        const r = await t.call('/api/courts', { readAt: iso(NOW), venues: { si: { '2026-10-28': { status: 'closed' } }, pdl } }, { robot: ROBOT });
        expect(r, JSON.stringify(pdl)).toMatchObject({ status: 400, json: { error: 'pdl: no dates inside the next 14 days' } });
      }
      // Dates outside the window are ignored without refusing the rest; an error day keeps its reason.
      const ok = await t.call('/api/courts', { readAt: iso(NOW), venues: { si: { '2026-11-10': { status: 'nonsense' }, '2026-10-28': { status: 'error', reason: 'HTTP 500' } }, pdl: { '2026-10-28': { status: 'closed' } } } }, { robot: ROBOT });
      expect(ok.status).toBe(200);
      const s = (await t.call('/api/state')).json;
      expect(s.availability.venues.si['2026-10-28']).toEqual({ status: 'error', reason: 'HTTP 500', hours: {} });
      expect(s.availability.venues.pdl['2026-10-28']).toEqual({ status: 'closed', hours: {} });
      expect(s.availability.venues.pdl['2026-10-29']).toEqual({ status: 'error', reason: 'not in the last read', hours: {} });   // not posted: never the old day, and not "checking" either
    });

    it('takes a body up to 64 KB, refuses one over it', async () => {
      const filler = { readAt: iso(NOW), venues: { pdl: { '2026-10-28': { status: 'closed' } }, si: { '2026-10-28': { status: 'closed' }, '2030-01-01': { status: 'error', reason: 'x'.repeat(30000) } } } };
      expect((await t.call('/api/courts', filler, { robot: ROBOT })).status).toBe(200);
      filler.venues.si['2030-01-01'].reason = 'x'.repeat(70000);
      expect((await t.call('/api/courts', filler, { robot: ROBOT })).status).toBe(413);
    });
  });
});

describe('pure state rules', () => {
  const dates = londonDates(NOW);
  const people = [1, 2, 3, 4].map((id) => ({ id, name: `P${id}`, venues: ['si', 'pdl', 'pp'] }));
  const votes = people.map((p) => ({ person_id: p.id, slot: SLOT }));
  const fresh = (venues) => assembleAvailability(
    { readAt: iso(NOW), goodAt: { si: iso(NOW), pdl: iso(NOW) }, venues: { si: venues.si || {}, pdl: venues.pdl || {} } },
    { fetchedAt: iso(NOW), goodAt: iso(NOW), days: venues.pp || {} },
  );
  it('an hour needs a start of 90 minutes or less', () => {
    const s = computeState({ people, votes, booked: [], availability: fresh({ si: { '2026-10-28': { status: 'ok', starts: { '19:00': { courts: 1, min: 120 } } } } }), dates, nowMs: NOW });
    expect(s.availability.venues.si['2026-10-28'].hours).toEqual({});
    expect(s.ready).toEqual([]);
  });
  it('closed and error never count as free', () => {
    const s = computeState({ people, votes, booked: [], availability: fresh({ si: { '2026-10-28': { status: 'closed' } }, pdl: { '2026-10-28': { status: 'error', reason: 'HTTP 500' } } }), dates, nowMs: NOW });
    expect(s.ready).toEqual([]);
    expect(s.availability.venues.pp['2026-10-28']).toEqual({ status: 'error', reason: 'not in the last read', hours: {} });   // read, but no day for this date
  });
  it('a venue never read counts for nothing', () => {
    const s = computeState({ people, votes, booked: [], availability: null, dates, nowMs: NOW });
    expect(s.availability.fresh).toEqual({ si: false, pdl: false, pp: false, cu: false, tr: false });
    expect(s.ready).toEqual([]);
  });
  it('a booked hour offers a second court only with 8 in at that venue and another court free at the booked start (Kevin, 29 Oct 2026)', () => {
    const eight = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => ({ id, name: `P${id}`, venues: ['si', 'pdl', 'pp'] }));
    const v8 = eight.map((p) => ({ person_id: p.id, slot: SLOT }));
    const at = (starts) => fresh({ si: { '2026-10-28': { status: 'ok', starts } } });
    const before = iso(NOW + MIN);                            // marked after the read: the read still shows our court
    const after = iso(NOW - 10 * MIN);                        // marked before the read: the read no longer shows it
    const booking = (created_at, extra = {}) => [{ slot: SLOT, person_id: 1, venue: 'si', start: '19:00', minutes: 90, courts: 1, created_at, ...extra }];
    const second = (opts) => computeState({ people: eight, votes: v8, availability: at({ '19:00': { courts: 1, min: 60, max: 120 } }), dates, nowMs: NOW, ...opts }).booked[SLOT].second;
    const book = 'https://www.matchi.se/book/schedule?facilityId=2619&date=2026-10-28&sport=5';
    // Read after the mark with one court free at 19:00 for 120 min: it is another court, so it is offered (the review's St Ives case).
    expect(second({ booked: booking(after) })).toEqual({ count: 8, names: eight.map((p) => p.name), start: '19:00', book });
    // A read from before the mark may still show our own court: nothing is offered until the next read, whatever it shows.
    expect(second({ booked: booking(before) })).toBeUndefined();
    expect(second({ booked: booking(before), availability: at({ '19:00': { courts: 2, min: 60, max: 120 } }) })).toBeUndefined();
    expect(second({ booked: booking(undefined) })).toBeUndefined();
    // The booked start and length decide: a court free only at 19:30, or only for 60 minutes, offers nothing.
    expect(second({ booked: booking(after), availability: at({ '19:30': { courts: 2, min: 60, max: 120 } }) })).toBeUndefined();
    expect(second({ booked: booking(after), availability: at({ '19:00': { courts: 2, min: 60, max: 60 } }) })).toBeUndefined();
    // Seven in, or eight with one who cannot get to St Ives: none. Two courts already booked: none.
    expect(second({ booked: booking(after), votes: v8.slice(0, 7) })).toBeUndefined();
    expect(second({ booked: booking(after), people: [...eight.slice(0, 7), { id: 8, name: 'P8', venues: ['pdl'] }] })).toBeUndefined();
    expect(second({ booked: booking(after, { courts: 2 }) })).toBeUndefined();
    expect(computeState({ people: eight, votes: v8, booked: booking(after), availability: at({ '19:00': { courts: 1, min: 60, max: 120 } }), dates, nowMs: NOW }).ready).toEqual([]);
  });
  it('decideAlerts sends nothing for a ready hour on a booked day, whatever the state handed to it', () => {
    const state = { ready: [{ slot: '2026-10-28|18', date: '2026-10-28' }, { slot: '2026-10-29|18', date: '2026-10-29' }], booked: { '2026-10-28|20': { venue: 'si' } } };
    expect(decideAlerts(state, []).map((r) => r.slot)).toEqual(['2026-10-29|18']);
  });
  it('the DM names the lengths and court counts per start', () => {
    const s = computeState({ people, votes, booked: [], availability: fresh({ pdl: { '2026-10-28': { status: 'ok', starts: { '19:00': { courts: 3, min: 60, max: 120 }, '19:30': { courts: 1, min: 60, max: 60 } } } } }), dates, nowMs: NOW });
    expect(alertText(s.ready[0], venueConfig(), 'p')).toContain('Cambridge: 4 in (P1, P2, P3, P4), starts 19:00 (60 to 120 min, 3 courts), 19:30 (60 min), book <');
    expect(s.ready[0].venues[0]).toMatchObject({ courts: 3, max: 120, maxs: [120, 60], courtsBy: [3, 1] });
  });
  it('decideAlerts skips slots already alerted', () => {
    const s = computeState({ people, votes, booked: [], availability: fresh(EVENING), dates, nowMs: NOW });
    expect(decideAlerts(s, new Set()).map((r) => r.slot)).toEqual([SLOT]);
    expect(decideAlerts(s, new Set([SLOT]))).toEqual([]);
    expect(alertText(s.ready[0], venueConfig(), 'https://padel.kevinbrittain.workers.dev/').length).toBeLessThan(4000);
  });
  it('the DM groups venues checked at the same minute', () => {
    const v = (code, checkedAt) => ({ code, count: 4, names: ['A1', 'B1', 'C1', 'D1'], starts: ['19:00'], mins: [60], min: 60, book: 'u', checkedAt });
    const r = { label: 'Wed 28 Oct 19:00', venues: [v('si', '2026-10-28T18:45:10Z'), v('pdl', '2026-10-28T18:45:10Z'), v('pp', '2026-10-28T18:50:00Z')] };
    expect(alertText(r, venueConfig(), 'p')).toContain('Courts checked: St Ives and Cambridge 18:45, Huntingdon 18:50. Whoever');
  });
});

describe('the page and its headers (workers/padel/public)', () => {
  const page = readFileSync(resolve(ROOT, 'workers/padel/public/index.html'), 'utf8');
  const headers = readFileSync(resolve(ROOT, 'workers/padel/public/_headers'), 'utf8');
  it('S7: the CSP allows the one inline script by its sha256 hash, and the hash matches the page', () => {
    const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    expect(page).not.toMatch(/<script[^>]+src=/);
    const hash = createHash('sha256').update(scripts[0][1], 'utf8').digest('base64');
    const csp = headers.match(/Content-Security-Policy: (.*)/)[1];
    expect(csp).toContain(`script-src 'sha256-${hash}'`);
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).toContain("connect-src 'self'");
    // The live page is served with no charset in its content-type, so this meta line is what makes
    // the browser decode the script as UTF-8, the bytes the hash was taken from.
    expect(page).toMatch(/^<!doctype html>\s*<html[^>]*>\s*<head>\s*<meta charset="utf-8">/i);
  });
  it('S4: the page headers live in _headers, for every path', () => {
    expect(headers).toMatch(/^\/\*$/m);
    for (const h of ['X-Robots-Tag: noindex, nofollow', 'X-Content-Type-Options: nosniff', 'Referrer-Policy: no-referrer', 'X-Frame-Options: DENY', 'Cache-Control: no-cache']) {
      expect(headers).toContain(`  ${h}`);
    }
  });
  it('F25: light only, no dark theme (design-system rule 3), and no code box or code header anywhere', () => {
    expect(page).not.toMatch(/prefers-color-scheme/);
    expect(page).toContain('content="light"');
    expect(page).not.toMatch(/X-Group-Key|code-input|id="gate"|\/api\/ping/);
  });
});

describe('Worker entry point', () => {
  it('only exports a fetch handler (workerd refuses any other main-module export)', () => {
    expect(Object.keys(worker)).toEqual(['fetch']);
  });
});

// ── Stage 2 (Kevin, 27 Nov 2026): levels on Playtomic's 0 to 7 scale, moved by Nettla's published rules ──
// Every name here is invented. The routes run on the real SQL (makeRepo over SQLite); the maths is pure.
describe('levels: the maths (Nettla\'s rules, our numbers)', () => {
  const p = (id, level, recent) => ({ id, level, recent });
  it('the worked example Kevin approved: +0.19 new, +0.06 settled, -0.18 new on the losing side', () => {
    const r = levelChanges({ a: [p(1, 3.0, 20), p(2, 2.5, 0)], b: [p(3, 3.0, 0), p(4, 3.0, 20)], sets: [[6, 4], [6, 3]] });
    expect(r.winner).toBe('a');
    expect(r.finished).toBe(true);
    expect(r.changes).toEqual({ 1: 0.059, 2: 0.186, 3: -0.177, 4: -0.059 });
    expect(expectedWin(2.75, 3.0)).toBeCloseTo(0.4285, 4);
  });
  it('stopped at 6-4 3-2: the team ahead wins at half the change; no finished set, or level, changes nothing', () => {
    expect(levelChanges({ a: [p(1, 3.0, 20), p(2, 2.5, 0)], b: [p(3, 3.0, 0), p(4, 3.0, 20)], sets: [[6, 4], [3, 2]] }).changes[2]).toBe(0.086);
    expect(levelChanges({ a: [p(1, 3, 0), p(2, 3, 0)], b: [p(3, 3, 0), p(4, 3, 0)], sets: [[4, 3]] }).changes).toEqual({});
    expect(levelChanges({ a: [p(1, 3, 0), p(2, 3, 0)], b: [p(3, 3, 0), p(4, 3, 0)], sets: [[6, 4], [4, 6]] }).changes).toEqual({});   // 1-1, 10-10
    expect(matchResult([[6, 4], [4, 6], [3, 1]])).toMatchObject({ winner: 'a', finished: false, half: 0.5 });   // sets level, more games
  });
  it('a win always goes up and a loss down, even when the favourites only just win; an upset counts for more', () => {
    const fav = levelChanges({ a: [p(1, 5, 20), p(2, 5, 20)], b: [p(3, 2, 20), p(4, 2, 20)], sets: [[7, 6], [7, 6]] }).changes;
    expect(fav[1]).toBeGreaterThan(0);
    expect(fav[3]).toBeLessThan(0);
    const upset = levelChanges({ a: [p(1, 2, 20), p(2, 2, 20)], b: [p(3, 5, 20), p(4, 5, 20)], sets: [[7, 6], [7, 6]] }).changes;
    expect(upset[1]).toBeGreaterThan(fav[1] * 5);
  });
  it('a clear win counts for more than a close one; lower levels and newer players move faster; no one moves more than 0.4', () => {
    const at = (sets) => levelChanges({ a: [p(1, 3, 20), p(2, 3, 20)], b: [p(3, 3, 20), p(4, 3, 20)], sets }).changes[1];
    expect(at([[6, 0], [6, 0]])).toBeGreaterThan(at([[7, 6], [7, 6]]));
    expect(kFactor(1.5, 1)).toBeGreaterThan(kFactor(5, 1));
    expect(kFactor(3, 0)).toBeCloseTo(kFactor(3, 1) * 3, 10);
    const huge = levelChanges({ a: [p(1, 1, 0), p(2, 1, 0)], b: [p(3, 6, 0), p(4, 6, 0)], sets: [[6, 0], [6, 0]] }).changes;
    expect(huge[1]).toBe(0.4);
    const top = levelChanges({ a: [p(1, 6.9, 0), p(2, 2, 0)], b: [p(3, 6, 0), p(4, 6, 0)], sets: [[6, 0], [6, 0]] }).changes;
    expect(top[1]).toBe(0.1);                                       // never past 7
  });
  it('90 days without a rated score drops a level 0.10, and again every 90 days, never below 0', () => {
    expect(decayedLevel(3, '2026-09-01', '2026-11-27')).toBe(3);    // 87 days
    expect(decayedLevel(3, '2026-08-01', '2026-11-27')).toBe(2.9);  // 118 days
    expect(decayedLevel(3, '2026-03-01', '2026-11-27')).toBe(2.7);  // 271 days
    expect(decayedLevel(0.1, '2025-01-01', '2026-11-27')).toBe(0);
    expect(decayedLevel(null, '2025-01-01', '2026-11-27')).toBe(2.5);   // no level stored: the start level
  });
  it('a level is 0 to 7 with at most 2 decimals; a set is 6 with a 2-game lead, 7-5 or 7-6', () => {
    expect([cleanLevel('3.25'), cleanLevel(4), cleanLevel(0), cleanLevel(7), cleanLevel('7.5'), cleanLevel('3.333'), cleanLevel(-1), cleanLevel('x')]).toEqual([3.25, 4, 0, 7, null, null, null, null]);
    expect([setDone(6, 4), setDone(6, 5), setDone(7, 5), setDone(7, 6), setDone(7, 4), setDone(4, 6)]).toEqual([true, false, true, true, false, true]);
  });
});

describe('a score as a phone sends it (cleanScore)', () => {
  const people = [{ id: 1, name: 'Ann One' }, { id: 2, name: 'Bo Two' }, { id: 3, name: 'Cy Three' }, { id: 4, name: 'Di Four' }, { id: 5, name: 'Ed Five' }];
  const levels = new Map([[1, 3], [2, 2.5], [3, 3], [4, 3], [5, null]]);
  const dates = ['2026-11-27', '2026-11-28'];
  const ok = { key: 'k-0000000001', entered_by: 1, played_on: '2026-11-27', team_a: [1, 2], team_b: [3, 4], sets: [[6, 4], [6, 3]] };
  const err = (extra, admin = false) => cleanScore({ ...ok, ...extra }, people, levels, dates, admin).error;
  it('a good score comes back clean', () => {
    expect(cleanScore(ok, people, levels, dates)).toEqual({ key: 'k-0000000001', playedOn: '2026-11-27', a: [1, 2], b: [3, 4], sets: [[6, 4], [6, 3]], rated: true, enteredBy: 1 });
  });
  it('refused: no id, outside the 7 days, not four different players, someone not on the list or not playing', () => {
    expect(err({ key: 'x' })).toMatch(/no id/);
    expect(err({ played_on: '2026-11-20' })).toMatch(/today or the 6 days before/);
    expect(err({ played_on: '2026-11-21' })).toBeUndefined();
    expect(err({ played_on: '2026-11-28' })).toMatch(/today or the 6 days before/);
    for (const bad of ['2026-11-31', '2026-11-99', '2026-11-00', '2026-13-01']) expect([bad, err({ played_on: bad })]).toEqual([bad, expect.stringMatching(/today or the 6 days before/)]);   // not a real day
    expect(err({ team_b: [3, 1] })).toMatch(/four different players/);
    expect(err({ team_b: [3, 99] })).toMatch(/not on the list/);
    expect(err({ entered_by: 5 })).toMatch(/Only someone who played/);
    expect(err({ entered_by: 5 }, true)).toBeUndefined();          // Kevin's phone
  });
  it('refused: a set that is not a set, an unfinished set before the last, a third set after 2-0', () => {
    expect(err({ sets: [[7, 3]] })).toMatch(/not a set score/);
    expect(err({ sets: [[6, 2], [6, 1]] })).toBeUndefined();
    expect(err({ sets: [[4, 3], [6, 1]] })).toMatch(/Set 1 is not finished/);
    expect(err({ sets: [[6, 2], [6, 1], [3, 0]] })).toMatch(/leave the third set empty/);
    expect(err({ sets: [[6, 2], [3, 6], [5, 4]] })).toBeUndefined(); // stopped in the third
    expect(err({ sets: [[0, 0]] })).toMatch(/not a set score/);
    expect(err({ sets: [[8, 6]] })).toMatch(/0 to 7/);
    expect(err({ sets: [] })).toMatch(/1 to 3 sets/);
  });
  it('a rated score needs four levels and names who has none; a friendly one does not', () => {
    const r = cleanScore({ ...ok, team_b: [3, 5] }, people, levels, dates);
    expect(r).toEqual({ error: 'Ed Five has no level yet: pick one first, or tick Friendly', status: 409 });
    expect(cleanScore({ ...ok, team_b: [3, 5], rated: false }, people, levels, dates).rated).toBe(false);
  });
});

// ── Singles (Kevin, 20 Dec 2026: "I still think it's important to keep the levels changing every time we
// play"): a match in sets with one player a side, moved by the same rules, each on their own level. ──
describe('singles: one player a side', () => {
  const p = (id, level, recent) => ({ id, level, recent });
  it('a singles side is its player: the change is the one two pairs of equal players would get', () => {
    const one = levelChanges({ a: [p(1, 3.05, 4)], b: [p(2, 2.76, 1)], sets: [[6, 2], [6, 3]] });
    const pairs = levelChanges({ a: [p(1, 3.05, 4), p(3, 3.05, 4)], b: [p(2, 2.76, 1), p(4, 2.76, 1)], sets: [[6, 2], [6, 3]] }).changes;
    expect(one.winner).toBe('a');
    expect(one.changes).toEqual({ 1: pairs[1], 2: pairs[2] });
    expect(one.changes).toEqual({ 1: 0.133, 2: -0.153 });       // the worked example: 3.05 beat 2.76 6-2 6-3
  });
  it('the side\'s level is the average for any size, so doubles is unchanged', () => {
    const solo = pairChanges({ win: [p(1, 2, 20)], lose: [p(2, 4, 20)], margin: 1 });
    const pairs = pairChanges({ win: [p(1, 2, 20), p(3, 2, 20)], lose: [p(2, 4, 20), p(4, 4, 20)], margin: 1 });
    expect(solo).toEqual({ 1: pairs[1], 2: pairs[2] });
    expect(solo[1]).toBeGreaterThan(0);
    expect(levelChanges({ a: [p(1, 3.0, 20), p(2, 2.5, 0)], b: [p(3, 3.0, 0), p(4, 3.0, 20)], sets: [[6, 4], [6, 3]] }).changes).toEqual({ 1: 0.059, 2: 0.186, 3: -0.177, 4: -0.059 });
  });
  const people = [{ id: 1, name: 'Ann One' }, { id: 2, name: 'Bo Two' }, { id: 3, name: 'Cy Three' }, { id: 4, name: 'Di Four' }, { id: 5, name: 'Ed Five' }];
  const levels = new Map([[1, 3], [2, 2.5], [3, 3], [4, 3], [5, null]]);
  const dates = ['2026-11-27', '2026-11-28'];
  const ok = { key: 'k-0000000001', entered_by: 1, played_on: '2026-11-27', team_a: [1], team_b: [3], sets: [[6, 2], [6, 3]] };
  const clean = (extra, admin = false) => cleanScore({ ...ok, ...extra }, people, levels, dates, admin);
  it('a singles score comes back clean; two different players, the same size each side, matches only', () => {
    expect(clean({})).toEqual({ key: 'k-0000000001', playedOn: '2026-11-27', a: [1], b: [3], sets: [[6, 2], [6, 3]], rated: true, enteredBy: 1 });
    expect(clean({ kind: 'match' }).a).toEqual([1]);
    expect(clean({ team_b: [1] }).error).toBe('Pick two different players');
    expect(clean({ team_b: [3, 4] }).error).toBe('Pick two different players');           // one against two
    expect(clean({ team_a: [1, 2] }).error).toBe('Pick two pairs: four different players');
    expect(clean({ team_b: [] }).error).toBe('Pick two different players');
    expect(clean({ kind: 'p8', points: [5, 3], at: '19:30' }).error).toBe('Pick two pairs: four different players');   // the points games stay doubles
    expect(clean({ entered_by: 2 }).error).toMatch(/Only someone who played/);
    expect(clean({ entered_by: 0 }, true).error).toBeUndefined();                           // Kevin's phone
    expect(clean({ sets: [[6, 2], [6, 3], [6, 2]] }).error).toMatch(/leave the third set empty/);
    expect(clean({ team_b: [5] })).toEqual({ error: 'Ed Five has no level yet: pick one first, or tick Friendly', status: 409 });
  });
  it('match day never counts a singles side as a partnership', () => {
    const m = { id: 1, kind: 'match', playedOn: '2026-12-20', a: [1], b: [2], sets: [[6, 2], [6, 3]], rated: true, changes: {}, feedback: {} };
    expect([...partnerCounts([m], '2026-12-01').values()]).toEqual([]);
    expect([...partnerCounts([{ ...m, a: [1, 3], b: [2, 4] }], '2026-12-01').values()]).toEqual([1, 1]);   // the control: doubles counts
  });
  it('boards: a singles win is a match win, and never a partnership', () => {
    const m = { id: 1, kind: 'match', playedOn: '2026-12-20', a: [1], b: [2], sets: [[6, 2], [6, 3]], rated: true, changes: { 1: 0.1, 2: -0.1 }, feedback: {}, winChance: 0.4 };
    const b = monthBoards({ matches: [m], sessions: [], attendance: [], month: '2026-12', today: '2026-12-20' });
    expect(b.wins).toEqual([{ id: 1, won: 1, lost: 0 }]);
    expect(b.partners).toEqual([]);
    expect(b.giants).toEqual([{ on: '2026-12-20', win: [1], lose: [2], sets: [[6, 2], [6, 3]], chance: 0.4 }]);
  });
});

describe('levels and scores on the live database shape (makeRepo SQL on SQLite)', () => {
  let t;
  let ids;
  beforeEach(async () => {
    t = harness(sqlRepo);
    t.setNow(Date.parse('2026-11-27T18:00:00Z'));
    ids = await t.addPeople(['Ann One', 'Bo Two', 'Cy Three', 'Di Four', 'Ed Five']);
  });
  const lv = (state, id) => state.levels.players.find((x) => x.id === id);
  const setAll = async (levels) => { for (const [i, l] of levels.entries()) expect((await t.call('/api/admin', { action: 'level', id: ids[i], level: l }, { admin: ADMIN })).status).toBe(200); };
  let n = 0;
  const score = (extra = {}, opts = {}) => t.call('/api/score', { key: `key-test-${++n}-0000`, entered_by: ids[0], played_on: '2026-11-27', team_a: [ids[0], ids[1]], team_b: [ids[2], ids[3]], sets: [[6, 4], [6, 3]], ...extra }, opts);

  // Kevin, 28 Nov 2026: "start everyone at 2.5"; players no longer pick their own.
  it('everyone starts at 2.5, a player cannot set their own level, and Kevin\'s phone can set anyone\'s', async () => {
    const s0 = await t.call('/api/state');
    expect(lv(s0.json, ids[0])).toEqual({ id: ids[0], level: 2.5, matches: 0, reliability: 0, last: null, streak: 0 });
    const own = await t.call('/api/level', { person_id: ids[0], level: '3.5' });
    expect(own.status).toBe(403);
    expect(own.json.error).toBe('Everyone starts at 2.5: your level moves with your scores, and Kevin can change it');
    const late = (await t.addPeople(['Zed Late']))[0];
    expect(lv((await t.call('/api/state')).json, late).level).toBe(2.5);     // added later: 2.5 too
    const r = await t.call('/api/admin', { action: 'level', id: ids[0], level: '3.5' }, { admin: ADMIN });
    expect(lv(r.json, ids[0]).level).toBe(3.5);
    expect((await t.call('/api/admin', { action: 'level', id: ids[1], level: 2 }, { admin: ADMIN })).json.levels.players.find((x) => x.id === ids[1]).level).toBe(2);
    expect((await t.call('/api/admin', { action: 'level', id: ids[1], level: 2 })).status).toBe(401);
  });

  it('a rated score moves all four levels once, and a second tap of the same form is the same score', async () => {
    await setAll([3, 2.5, 3, 3]);
    const r = await score();
    expect(r.status).toBe(200);
    expect([ids[0], ids[1], ids[2], ids[3]].map((id) => lv(r.json, id).level)).toEqual([3.18, 2.69, 2.82, 2.82]);   // all four new: +0.177 for a 3.0, +0.186 for the 2.5
    expect(lv(r.json, ids[0])).toMatchObject({ matches: 1, reliability: 5, last: 0.177 });
    expect(r.json.levels.scores).toHaveLength(1);
    expect(r.json.levels.scores[0]).toMatchObject({ on: '2026-11-27', a: [ids[0], ids[1]], b: [ids[2], ids[3]], sets: [[6, 4], [6, 3]], rated: true, winner: 'a', finished: true, enteredBy: ids[0], feedbackOpen: true, voted: [] });
    const again = await t.call('/api/score', { key: `key-test-${n}-0000`, entered_by: ids[0], played_on: '2026-11-27', team_a: [ids[0], ids[1]], team_b: [ids[2], ids[3]], sets: [[6, 4], [6, 3]] });
    expect(again.status).toBe(200);
    expect(again.json.levels.scores).toHaveLength(1);
    expect(lv(again.json, ids[0]).level).toBe(3.18);
    // The same score with a new form id, from the other team, minutes later: already in.
    expect((await score({ entered_by: ids[2], team_a: [ids[2], ids[3]], team_b: [ids[0], ids[1]], sets: [[4, 6], [3, 6]] })).status).toBe(409);
    expect((await t.call('/api/level', { person_id: ids[0], level: 5 })).status).toBe(403);
  });

  it('refused: someone who did not play; a friendly score changes no level; nobody is ever without a level now', async () => {
    await setAll([3, 2.5, 3]);
    expect((await score({ entered_by: ids[4] })).status).toBe(400);
    const f = await score({ rated: false });
    expect(f.status).toBe(200);
    expect(f.json.levels.scores[0]).toMatchObject({ rated: false, changes: {}, feedbackOpen: false });
    expect(lv(f.json, ids[0])).toMatchObject({ level: 3, matches: 0 });
  });

  it('singles on the live shape: both levels move once, no feedback, the same match twice is refused, a delete undoes it', async () => {
    await setAll([3.05, 2.76]);
    const one = { team_a: [ids[0]], team_b: [ids[1]], sets: [[6, 2], [6, 3]] };
    const r = await score(one);
    expect(r.status).toBe(200);
    expect([lv(r.json, ids[0]).level, lv(r.json, ids[1]).level]).toEqual([3.2, 2.6]);     // +0.153 and -0.158: both new, so both move fastest
    expect(lv(r.json, ids[0])).toMatchObject({ matches: 1, last: 0.153 });
    expect(lv(r.json, ids[1])).toMatchObject({ matches: 1, last: -0.158 });
    expect(lv(r.json, ids[2])).toMatchObject({ matches: 0, last: null });                 // nobody else moved
    const sc = r.json.levels.scores[0];
    expect(sc).toMatchObject({ a: [ids[0]], b: [ids[1]], winner: 'a', finished: true, rated: true, feedbackOpen: false, changes: { [ids[0]]: 0.153, [ids[1]]: -0.158 } });
    const fb = await t.call('/api/feedback', { match_id: sc.id, from_id: ids[1], votes: { [ids[0]]: 'higher' } });
    expect(fb.status).toBe(400);
    expect(fb.json.error).toBe('Feedback is for doubles matches');
    expect((await score({ ...one, entered_by: ids[1], team_a: [ids[1]], team_b: [ids[0]], sets: [[2, 6], [3, 6]] })).status).toBe(409);   // the other player's copy
    const del = await t.call('/api/admin', { action: 'score-delete', id: sc.id }, { admin: ADMIN });
    expect(del.status).toBe(200);
    expect([lv(del.json, ids[0]), lv(del.json, ids[1])].map((x) => [x.level, x.matches])).toEqual([[3.05, 0], [2.76, 0]]);
  });

  it('peer feedback: 2 matching votes move a player 0.05 once; a changed vote moves it back; only the four, only for 24 hours', async () => {
    await setAll([3, 2.5, 3, 3]);
    const mid = (await score()).json.levels.scores[0].id;
    const vote = (from, votes) => t.call('/api/feedback', { match_id: mid, from_id: from, votes });
    let r = await vote(ids[2], { [ids[0]]: 'higher', [ids[1]]: 'expected', [ids[3]]: 'expected' });
    expect(lv(r.json, ids[0]).level).toBe(3.18);                    // one vote: nothing yet
    expect(r.json.levels.scores[0].voted).toEqual([ids[2]]);
    r = await vote(ids[3], { [ids[0]]: 'higher' });
    expect(lv(r.json, ids[0]).level).toBe(3.23);                    // two: +0.05
    expect(r.json.levels.scores[0].feedback).toEqual({ [ids[0]]: 0.05 });
    r = await vote(ids[1], { [ids[0]]: 'higher' });
    expect(lv(r.json, ids[0]).level).toBe(3.23);                    // three: still once
    r = await vote(ids[3], { [ids[0]]: 'expected' });
    r = await vote(ids[1], { [ids[0]]: 'expected' });
    expect(lv(r.json, ids[0]).level).toBe(3.18);                    // back to one higher: the 0.05 comes off
    expect((await vote(ids[4], { [ids[0]]: 'higher' })).status).toBe(400);
    expect((await vote(ids[1], { [ids[1]]: 'higher' })).status).toBe(400);   // not about yourself
    expect((await vote(ids[1], { [ids[0]]: 'great' })).status).toBe(400);
    expect((await vote(ids[1], { [String(ids[0])]: 'higher', ['0' + ids[0]]: 'higher' })).status).toBe(400);   // one player named twice
    t.setNow(Date.parse('2026-11-27T18:00:00Z') + FEEDBACK_MS + 1000);
    expect((await vote(ids[1], { [ids[0]]: 'higher' })).status).toBe(409);
  });

  it('Kevin\'s phone deletes a wrong score and every change it made comes off exactly, feedback included', async () => {
    await setAll([3, 2.5, 3, 3]);
    const mid = (await score()).json.levels.scores[0].id;
    await t.call('/api/feedback', { match_id: mid, from_id: ids[2], votes: { [ids[0]]: 'higher' } });
    await t.call('/api/feedback', { match_id: mid, from_id: ids[3], votes: { [ids[0]]: 'higher' } });
    expect((await t.call('/api/admin', { action: 'score-delete', id: mid })).status).toBe(401);
    const r = await t.call('/api/admin', { action: 'score-delete', id: mid }, { admin: ADMIN });
    expect(r.status).toBe(200);
    expect([ids[0], ids[1], ids[2], ids[3]].map((id) => lv(r.json, id))).toEqual([
      { id: ids[0], level: 3, matches: 0, reliability: 0, last: null, streak: 0 }, { id: ids[1], level: 2.5, matches: 0, reliability: 0, last: null, streak: 0 },
      { id: ids[2], level: 3, matches: 0, reliability: 0, last: null, streak: 0 }, { id: ids[3], level: 3, matches: 0, reliability: 0, last: null, streak: 0 },
    ]);
    expect(r.json.levels.scores).toEqual([]);
    expect((await t.call('/api/admin', { action: 'score-delete', id: mid }, { admin: ADMIN })).status).toBe(404);
    expect((await t.call('/api/level', { person_id: ids[0], level: 3.5 })).status).toBe(403);   // still Kevin's phone only
  });

  it('a player still stored with no level (before the one-off change) shows 2.5 and a score moves them from 2.5, never from 0', async () => {
    await setAll([3, 3, 3]);
    await t.repo.setLevel(ids[3], null, null);                         // as the live rows were before sql-changes/0008
    expect(lv((await t.call('/api/state')).json, ids[3]).level).toBe(2.5);
    const r = await score();
    const d = r.json.levels.scores[0].changes[ids[3]];
    expect(d).toBeLessThan(0);
    expect(lv(r.json, ids[3]).level).toBeCloseTo(2.5 + d, 2);
  });

  it('a level 100 days without a score shows 0.10 lower, and the next score starts from that', async () => {
    await setAll([3, 3, 3, 3]);
    await t.repo.setLevel(ids[0], 3, '2026-08-19');               // 100 days before 27 Nov
    const s = await t.call('/api/state');
    expect(lv(s.json, ids[0]).level).toBe(2.9);
    const r = await score();
    expect(lv(r.json, ids[0]).level).toBeCloseTo(2.9 + 0.2, 1);    // settled from 2.9, not 3
  });

  it('a score that changed no level takes no feedback: friendly, or no winner', async () => {
    await setAll([3, 2.5, 3, 3]);
    const noWin = (await score({ sets: [[4, 3]] })).json.levels.scores[0];
    expect(noWin).toMatchObject({ winner: null, feedbackOpen: false, changes: {} });
    expect((await t.call('/api/feedback', { match_id: noWin.id, from_id: ids[1], votes: { [ids[0]]: 'higher' } })).status).toBe(400);
  });

  it('votes stored by another request at the same moment are counted: the effect is worked out from every stored vote', async () => {
    await setAll([3, 2.5, 3, 3]);
    const mid = (await score()).json.levels.scores[0].id;
    await t.repo.putVotes(mid, ids[2], [[ids[0], 'higher']], iso(Date.parse('2026-11-27T18:00:00Z')));   // landed, but its own recompute lost
    const r = await t.call('/api/feedback', { match_id: mid, from_id: ids[3], votes: { [ids[0]]: 'higher' } });
    expect(lv(r.json, ids[0]).level).toBe(3.23);
    expect(r.json.levels.scores[0].feedback).toEqual({ [ids[0]]: 0.05 });
  });

  it('the same match sent by both pairs at the same moment is one score: the database refuses the second', async () => {
    await setAll([3, 2.5, 3, 3]);
    expect((await score()).status).toBe(200);
    const real = t.repo.listMatches.bind(t.repo);
    let blind = true;                                                  // the second request read the list before the first wrote
    t.repo.listMatches = async (...a) => { if (blind) { blind = false; return []; } return real(...a); };
    const second = await score({ entered_by: ids[2], team_a: [ids[3], ids[2]], team_b: [ids[1], ids[0]], sets: [[4, 6], [3, 6]] });
    expect(second.status).toBe(409);
    expect(second.json.error).toBe('That score is already in');
    const s2 = await t.call('/api/state');
    expect(s2.json.levels.scores).toHaveLength(1);
    expect(lv(s2.json, ids[0])).toMatchObject({ level: 3.18, matches: 1 });
  });

  it('a level moves by the change in the database, so a save that read an older level still counts in full', async () => {
    await setAll([3, 2.5, 3, 3]);
    await t.call('/api/admin', { action: 'level', id: ids[0], level: 3 }, { admin: ADMIN });
    await score();
    // Kevin's correction lands, then a second score that read the levels before it: both stand.
    await t.call('/api/admin', { action: 'level', id: ids[4], level: 3 }, { admin: ADMIN });
    const r = await score({ team_b: [ids[2], ids[4]], sets: [[6, 2], [6, 2]] });
    expect(r.status).toBe(200);
    expect(lv(r.json, ids[0]).matches).toBe(2);
    expect(lv(r.json, ids[0]).level).toBeGreaterThan(3.18);
  });

  it('the same pairs and games more than half an hour later the same day is a new match; within it, the same one', async () => {
    await setAll([3, 2.5, 3, 3]);
    await score({ sets: [[6, 4]] });
    t.setNow(Date.parse('2026-11-27T18:20:00Z'));
    expect((await score({ sets: [[6, 4]] })).status).toBe(409);
    t.setNow(Date.parse('2026-11-27T19:30:00Z'));
    const r = await score({ sets: [[6, 4]] });
    expect(r.status).toBe(200);
    expect(r.json.levels.scores).toHaveLength(2);
  });

  it('a delete landing in the middle of a feedback save, either way round, leaves the levels exactly as before the score', async () => {
    await setAll([3, 2.5, 3, 3]);
    const mid = (await score()).json.levels.scores[0].id;
    await t.call('/api/feedback', { match_id: mid, from_id: ids[2], votes: { [ids[0]]: 'higher' } });
    // 1. The feedback request has read the score; the delete lands before its swap.
    const swap = t.repo.swapFeedback.bind(t.repo);
    t.repo.swapFeedback = async (...a) => { t.repo.swapFeedback = swap; await t.call('/api/admin', { action: 'score-delete', id: mid }, { admin: ADMIN }); return swap(...a); };
    await t.call('/api/feedback', { match_id: mid, from_id: ids[3], votes: { [ids[0]]: 'higher' } });
    const s1 = await t.call('/api/state');
    expect(lv(s1.json, ids[0])).toMatchObject({ level: 3, matches: 0 });
    // 2. The delete has read the score; a feedback swap lands before its batch.
    const mid2 = (await score({ sets: [[6, 1], [6, 1]] })).json.levels.scores[0].id;
    await t.call('/api/feedback', { match_id: mid2, from_id: ids[2], votes: { [ids[0]]: 'higher' } });
    const del = t.repo.deleteScore.bind(t.repo);
    t.repo.deleteScore = async (...a) => { t.repo.deleteScore = del; await t.call('/api/feedback', { match_id: mid2, from_id: ids[3], votes: { [ids[0]]: 'higher' } }); return del(...a); };
    expect((await t.call('/api/admin', { action: 'score-delete', id: mid2 }, { admin: ADMIN })).status).toBe(200);
    const s2 = await t.call('/api/state');
    expect(lv(s2.json, ids[0])).toMatchObject({ level: 3, matches: 0 });
    expect(s2.json.levels.scores).toEqual([]);
  });

  it('feedback at the top of the scale records only what it could move, so a delete takes back no more than was given', async () => {
    await setAll([7, 2.5, 3, 3]);
    const mid = (await score()).json.levels.scores[0].id;
    expect(lv((await t.call('/api/state')).json, ids[0]).level).toBe(7);
    await t.call('/api/feedback', { match_id: mid, from_id: ids[2], votes: { [ids[0]]: 'higher' } });
    const r = await t.call('/api/feedback', { match_id: mid, from_id: ids[3], votes: { [ids[0]]: 'higher' } });
    expect(r.json.levels.scores[0].feedback[ids[0]]).toBeUndefined();
    const d = await t.call('/api/admin', { action: 'score-delete', id: mid }, { admin: ADMIN });
    expect(lv(d.json, ids[0]).level).toBe(7);
  });

  it('two scores at the same moment for a player with a 90-day drop due take the drop once', async () => {
    await setAll([3, 3, 3, 3, 3]);
    await t.repo.setLevel(ids[0], 3, '2026-08-19');                 // 100 days: shows 2.9
    const stale = await t.repo.listLevels();
    const realLevels = t.repo.listLevels.bind(t.repo);
    const one = await score();
    const c1 = one.json.levels.scores[0].changes[ids[0]];
    t.repo.listLevels = async () => { t.repo.listLevels = realLevels; return stale; };   // the second read the levels before the first wrote
    const two = await score({ team_b: [ids[2], ids[4]], sets: [[6, 2], [6, 2]] });
    expect(two.status).toBe(200);
    const c2 = two.json.levels.scores[0].changes[ids[0]];
    expect(lv(two.json, ids[0]).level).toBeCloseTo(2.9 + c1 + c2, 2);
    expect(Math.round((2.8 + c1 + c2) * 100) / 100).not.toBe(lv(two.json, ids[0]).level);   // not the drop taken twice
  });
});

// ── Stage 3 (Kevin, 28 Nov 2026): match day, fair teams, Kings and challengers ──
// A seeded random, so "at random" is the same in every run.
const seeded = (seed = 1) => () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
// Kevin, 8 Dec 2026: "the 8 point games works better than the first to 3 points but we can leave both
// options in ... adjust the formulas for both set ups". Every game counts by its points out of a match's
// 120. Every person here is invented.
describe('single games: 8-point and first to 3, rated by their points (pure)', () => {
  const p = (id, level, recent = 0) => ({ id, level, recent });
  const even = { a: [p(1, 2.5), p(2, 2.5)], b: [p(3, 2.5), p(4, 2.5)] };
  it('an 8-point game counts once all 8 points are played; 4-4 has no winner; first to 3 counts at 3', () => {
    expect(pointsResult('p8', [[6, 2]])).toMatchObject({ finished: true, winner: 'a' });
    expect(pointsResult('p8', [[0, 8]])).toMatchObject({ finished: true, winner: 'b' });
    expect(pointsResult('p8', [[4, 4]])).toMatchObject({ finished: true, winner: null });
    expect(pointsResult('p8', [[1, 3]])).toMatchObject({ finished: false, winner: null });      // stopped when the hour ran out
    expect(pointsResult('p3', [[3, 1]])).toMatchObject({ finished: true, winner: 'a' });
    expect(pointsResult('p3', [[2, 1]])).toMatchObject({ finished: false, winner: null });
    expect(isPointsGame('p8') && isPointsGame('p3') && !isPointsGame('match') && !isPointsGame('kc') && !isPointsGame('toString')).toBe(true);
  });
  it('the worked example: an even 6-2 moves each new 2.5 player 0.014 (0.4275 x 0.5 x margin 1 x 8/120)', () => {
    expect(POINTS_PER_MATCH).toBe(120);
    expect(pointsChanges({ ...even, kind: 'p8', sets: [[6, 2]] }).changes).toEqual({ 1: 0.014, 2: 0.014, 3: -0.014, 4: -0.014 });
    expect(pointsChanges({ ...even, kind: 'p8', sets: [[8, 0]] }).changes[1]).toBe(0.021);      // margin 1.5
    expect(pointsChanges({ ...even, kind: 'p8', sets: [[5, 3]] }).changes[1]).toBe(0.011);      // margin 0.75
    expect(pointsChanges({ ...even, kind: 'p8', sets: [[4, 4]] }).changes).toEqual({});
    expect(pointsChanges({ ...even, kind: 'p8', sets: [[1, 3]] }).changes).toEqual({});
    expect(pointsChanges({ ...even, kind: 'p3', sets: [[3, 1]] }).changes[1]).toBe(0.007);      // 4 points: 4/120
  });
  it('a first-to-3 game tapped on match day weighs its about 4 points, the same rule as a typed one', () => {
    expect(KC_WEIGHT).toBe(4 / 120);
    expect(recentWeight({ kind: 'p8', a: [1, 2], b: [3, 4], sets: [[6, 2]] })).toBe(8 / 120);
    expect(recentWeight({ kind: 'p3', a: [1, 2], b: [3, 4], sets: [[3, 2]] })).toBe(5 / 120);
  });
  it('a game as a phone sends it: its points, its start time, and only real scores', () => {
    const people = [1, 2, 3, 4].map((id) => ({ id, name: `P${id}` }));
    const levels = new Map([[1, 2.5], [2, 2.5], [3, 2.5], [4, 2.5]]);
    const ok = { key: 'k-0000000001', entered_by: 1, played_on: '2026-12-08', team_a: [1, 2], team_b: [3, 4], kind: 'p8', points: [6, 2], at: '19:41' };
    const clean = (extra) => cleanScore({ ...ok, ...extra }, people, levels, ['2026-12-08']);
    expect(clean({})).toEqual({ key: 'k-0000000001', playedOn: '2026-12-08', a: [1, 2], b: [3, 4], sets: [[6, 2]], rated: true, enteredBy: 1, kind: 'p8', at: '19:41' });
    expect(clean({ points: [6, 3] }).error).toMatch(/8 points in all/);
    expect(clean({ points: [9, 0] }).error).toMatch(/0 to 8/);
    expect(clean({ points: [0, 0] }).error).toMatch(/points each pair/);
    expect(clean({ points: [6] }).error).toMatch(/0 to 8/);
    expect(clean({ kind: 'p3', points: [3, 3] }).error).toMatch(/Only one pair/);
    expect(clean({ kind: 'p3', points: [4, 1] }).error).toMatch(/0 to 3/);
    expect(clean({ at: '7.41pm' }).error).toMatch(/A time like 19:30/);
    expect(clean({ at: '24:00' }).error).toMatch(/A time like 19:30/);
    expect(clean({ kind: 'darts' }).error).toMatch(/Pick a match/);
    expect(clean({ kind: undefined, sets: [[6, 4], [6, 3]] })).not.toHaveProperty('kind');      // a match as before
    expect(clean({ at: 'R3' }).error).toMatch(/A time like 19:30/);                            // a round is for Americano only
  });
});

// Kevin, 16 Dec 2026: an Americano of 8 players on 2 courts, 7 rounds of 20-point games (15 Dec), entered by
// round, not start time. The same points rule as every single game: 20 points weigh 20/120 of a match.
// The worked example is the night's first game with its four real levels and reliabilities (names left out).
describe('20-point Americano games (pure)', () => {
  const p = (id, level, recent = 0) => ({ id, level, recent });
  it('a game counts once all 20 points are played; 10-10 has no winner; it weighs a sixth of a match', () => {
    expect(isPointsGame('a20')).toBe(true);
    expect(pointsResult('a20', [[14, 6]])).toMatchObject({ finished: true, winner: 'a' });
    expect(pointsResult('a20', [[5, 15]])).toMatchObject({ finished: true, winner: 'b' });
    expect(pointsResult('a20', [[10, 10]])).toMatchObject({ finished: true, winner: null });
    expect(pointsResult('a20', [[9, 8]])).toMatchObject({ finished: false, winner: null });
    expect(recentWeight({ kind: 'a20', a: [1, 2], b: [3, 4], sets: [[14, 6]] })).toBe(20 / 120);
    expect(pointsResult('p8', [[6, 2]])).toMatchObject({ finished: true, winner: 'a' });        // 8-point games unchanged
  });
  it('the worked example: 14-6, levels 3.01 + 2.09 beat 2.42 + 2.50, moves +0.026 +0.029 -0.029 -0.030', () => {
    const a = [p(1, 3.01, 2.9), p(6, 2.09, 2.9)], b = [p(7, 2.42, 1.9), p(2, 2.5, 0)];
    expect(pointsChanges({ a, b, kind: 'a20', sets: [[14, 6]] }).changes).toEqual({ 1: 0.026, 6: 0.029, 7: -0.029, 2: -0.03 });
    expect(pointsChanges({ a, b, kind: 'a20', sets: [[10, 10]] }).changes).toEqual({});
  });
  it('a game as a phone sends it: 20 points in all and a round from 1 to 15', () => {
    const people = [1, 2, 3, 4].map((id) => ({ id, name: `P${id}` }));
    const levels = new Map([[1, 2.5], [2, 2.5], [3, 2.5], [4, 2.5]]);
    const ok = { key: 'k-0000000001', entered_by: 1, played_on: '2026-12-15', team_a: [1, 2], team_b: [3, 4], kind: 'a20', points: [14, 6], at: 'R1' };
    const clean = (extra) => cleanScore({ ...ok, ...extra }, people, levels, ['2026-12-16', '2026-12-15']);
    expect(clean({})).toEqual({ key: 'k-0000000001', playedOn: '2026-12-15', a: [1, 2], b: [3, 4], sets: [[14, 6]], rated: true, enteredBy: 1, kind: 'a20', at: 'R1' });
    expect(clean({ at: 'R15' }).at).toBe('R15');
    expect(clean({ points: [14, 7] }).error).toBe('A 20-point Americano game has 20 points in all');
    expect(clean({ points: [21, 0] }).error).toMatch(/0 to 20/);
    expect(clean({ at: 'R0' }).error).toMatch(/Which round/);
    expect(clean({ at: 'R16' }).error).toMatch(/Which round/);
    expect(clean({ at: '19:30' }).error).toMatch(/Which round/);
    expect(clean({ at: '' }).error).toMatch(/Which round/);
  });
});

describe('single games on the live database shape (makeRepo SQL on SQLite)', () => {
  let t;
  let ids;
  beforeEach(async () => {
    t = harness(sqlRepo);
    t.setNow(Date.parse('2026-12-08T20:30:00Z'));
    ids = await t.addPeople(['Ann One', 'Bo Two', 'Cy Three', 'Di Four', 'Ed Five']);
  });
  const lv = (state, id) => state.levels.players.find((x) => x.id === id);
  const setAll = async (levels) => { for (const [i, l] of levels.entries()) expect((await t.call('/api/admin', { action: 'level', id: ids[i], level: l }, { admin: ADMIN })).status).toBe(200); };
  let n = 0;
  const game = (extra = {}, opts = {}) => t.call('/api/score', { key: `key-game-${++n}-0000`, entered_by: ids[0], played_on: '2026-12-08', kind: 'p8', team_a: [ids[0], ids[1]], team_b: [ids[2], ids[3]], points: [6, 2], at: '19:41', ...extra }, opts);

  it('the same pairs and points at another time is another game; at the same time it is the same game', async () => {
    const one = await game();
    expect(one.status).toBe(200);
    expect(lv(one.json, ids[0])).toMatchObject({ level: 2.51, matches: 1, last: 0.014 });
    const two = await game({ at: '19:56' });
    expect(two.status).toBe(200);
    expect(lv(two.json, ids[0])).toMatchObject({ matches: 1, last: 0.028 });                   // the night counts once, its changes add up
    expect(two.json.levels.scores).toHaveLength(2);
    expect(two.json.levels.scores[0]).toMatchObject({ kind: 'p8', sets: [[6, 2]], winner: 'a', finished: true, feedbackOpen: false });
    expect((await game({ at: '19:56', entered_by: ids[2], team_a: [ids[2], ids[3]], team_b: [ids[0], ids[1]], points: [2, 6] })).status).toBe(409);
    expect((await game({ at: '20:00', points: [1, 3] })).status).toBe(200);                    // unfinished: in, moves nobody
    const s = await t.call('/api/state');
    expect(lv(s.json, ids[0]).last).toBe(0.028);
    expect(s.json.levels.scores[0]).toMatchObject({ sets: [[1, 3]], winner: null, changes: {} });
  });

  // Review, 8 Dec 2026: a game's identity is its start time, not when it was typed in.
  it('the same game sent again from the other pair 40 minutes later is still refused', async () => {
    expect((await game()).status).toBe(200);
    t.setNow(Date.parse('2026-12-08T21:10:00Z'));
    const again = await game({ entered_by: ids[2], team_a: [ids[2], ids[3]], team_b: [ids[0], ids[1]], points: [2, 6] });
    expect(again.status).toBe(409);
    expect(again.json.error).toBe('That game is already in');
    expect(lv((await t.call('/api/state')).json, ids[0]).last).toBe(0.014);
  });

  // Review, 8 Dec 2026: two games saved at the same moment must not both read the night before the other.
  it('a game whose night changed after it was read does not go in, and moves no level', async () => {
    expect((await game()).status).toBe(200);
    const stale = '0:0';                                                                        // read before the first game
    await t.repo.addGame({ key: 'key-game-race-0000', playedOn: '2026-12-08', a: [ids[0], ids[1]], b: [ids[2], ids[3]], sets: [[8, 0]], rated: true, kind: 'p8', enteredBy: ids[0], changes: { [ids[0]]: 0.3 }, fingerprint: 'race' },
      [{ id: ids[0], delta: 0.3, matches: 1, activeAt: '2026-12-08' }], '2026-12-08T20:30:00.000Z', stale);
    expect(await t.repo.getMatchByKey('key-game-race-0000')).toBeNull();
    const s = (await t.call('/api/state')).json;
    expect(lv(s, ids[0])).toMatchObject({ level: 2.51, matches: 1 });
  });

  // Review, 8 Dec 2026: Save tapped twice on a weak signal sends the same key twice at once.
  it('the same form sent twice at once goes in once and moves each level once', async () => {
    const seen = await t.repo.nightState('2026-12-08');
    const m = { key: 'key-game-twice-0000', playedOn: '2026-12-08', a: [ids[0], ids[1]], b: [ids[2], ids[3]], sets: [[6, 2]], rated: true, kind: 'p8', enteredBy: ids[0], changes: { [ids[0]]: 0.014 }, fingerprint: 'twice@p8@19:41' };
    const u = [{ id: ids[0], delta: 0.014, matches: 1, activeAt: '2026-12-08' }];
    await t.repo.addGame(m, u, '2026-12-08T20:30:00.000Z', seen);
    await expect(t.repo.addGame(m, u, '2026-12-08T20:30:01.000Z', seen)).rejects.toThrow();   // the unique key: nothing of it lands
    expect(lv((await t.call('/api/state')).json, ids[0])).toMatchObject({ level: 2.51, matches: 1 });
  });

  it('a delete of a game waits for the night to be as it read it', async () => {
    const one = await game();
    const id = one.json.levels.scores[0].id;
    const m = await t.repo.getMatch(id);
    await t.repo.deleteScore(id, 'tok-stale', m.feedbackRaw, [{ id: ids[0], delta: -0.014, matches: -1 }], { playedOn: '2026-12-08', state: '0:0' });
    expect((await t.repo.getMatch(id)).deletedAt).toBeNull();
    expect(lv((await t.call('/api/state')).json, ids[0])).toMatchObject({ level: 2.51, matches: 1 });
  });

  it('a night of games still adds up as one change when a match is played in between', async () => {
    expect((await game()).status).toBe(200);
    expect((await t.call('/api/score', { key: 'key-game-match-0000', entered_by: ids[0], played_on: '2026-12-08', team_a: [ids[0], ids[4]], team_b: [ids[2], ids[3]], sets: [[6, 4], [6, 3]] })).status).toBe(200);
    const after = await game({ at: '20:10', points: [5, 3] });
    expect(lv(after.json, ids[0]).last).toBe(Math.round((0.014 + after.json.levels.scores[0].changes[ids[0]]) * 1000) / 1000);
  });

  it('a night of games moves nobody more than 0.4', async () => {
    await setAll([1, 1, 6, 6]);
    let r;
    for (let i = 0; i < 12; i += 1) r = await game({ points: [8, 0], at: `19:${String(10 + i * 3).padStart(2, '0')}` });
    expect(r.status).toBe(200);
    expect(lv(r.json, ids[0]).level).toBe(1.4);                                              // 12 x about 0.05, capped at 0.4
    expect(lv(r.json, ids[2]).level).toBeGreaterThanOrEqual(5.6);                            // a level 6 moves less per game
    expect(lv(r.json, ids[2]).level).toBeLessThan(6);
  });

  it('no feedback on a single game; Kevin\'s phone deletes one and only its change comes back', async () => {
    const one = await game();
    const two = await game({ at: '19:56' });
    const [later, first] = two.json.levels.scores;
    expect((await t.call('/api/feedback', { match_id: first.id, from_id: ids[0], votes: { [ids[1]]: 'higher', [ids[2]]: 'expected', [ids[3]]: 'expected' } })).status).toBe(400);
    const d1 = await t.call('/api/admin', { action: 'score-delete', id: later.id }, { admin: ADMIN });
    expect(d1.status).toBe(200);
    expect(lv(d1.json, ids[0])).toMatchObject({ level: lv(one.json, ids[0]).level, matches: 1 });   // the other game still counts the night
    const d2 = await t.call('/api/admin', { action: 'score-delete', id: first.id }, { admin: ADMIN });
    expect(lv(d2.json, ids[0])).toMatchObject({ level: 2.5, matches: 0 });
  });

  it('single games stay off the match boards, and count for climbers', async () => {
    await game();
    const boards = monthBoards({ matches: await t.repo.listMatches('2026-12-01'), sessions: [], attendance: [], month: '2026-12', today: '2026-12-08' });
    expect(boards.wins).toEqual([]);
    expect(boards.partners).toEqual([]);
    expect(boards.climbers.map((c) => c.id).sort()).toEqual([ids[0], ids[1]].sort());
  });
});

// The 15 Dec 2026 Americano's real schedule and points (7 rounds, 2 courts, every player once a round, a new
// partner each round), played here by 8 invented new players at 2.5.
describe('an Americano night on the live database shape (makeRepo SQL on SQLite)', () => {
  let t;
  let ids;
  beforeEach(async () => {
    t = harness(sqlRepo);
    t.setNow(Date.parse('2026-12-16T00:10:00Z'));
    ids = await t.addPeople(['Ann One', 'Bo Two', 'Cy Three', 'Di Four', 'Ed Five', 'Flo Six', 'Gus Seven', 'Hal Eight']);
  });
  const NIGHT = [
    [1, [0, 2], [3, 1], 14, 6], [1, [4, 5], [6, 7], 5, 15], [2, [7, 0], [6, 2], 11, 9], [2, [3, 5], [1, 4], 13, 7],
    [3, [1, 2], [4, 6], 14, 6], [3, [5, 7], [3, 0], 7, 13], [4, [6, 1], [3, 7], 6, 14], [4, [5, 0], [2, 4], 12, 8],
    [5, [2, 5], [7, 1], 9, 11], [5, [4, 0], [3, 6], 9, 11], [6, [0, 1], [4, 7], 6, 14], [6, [5, 6], [3, 2], 7, 13],
    [7, [0, 6], [1, 5], 13, 7], [7, [4, 3], [7, 2], 9, 11],
  ];
  const game = ([round, a, b, x, y], i, extra = {}) => t.call('/api/score', { key: `key-amer-${i}-0000`, entered_by: ids[a[0]], played_on: '2026-12-15', kind: 'a20',
    team_a: a.map((j) => ids[j]), team_b: b.map((j) => ids[j]), points: [x, y], at: `R${round}`, ...extra });

  it('all 14 games go in by round, show as Round 1 to 7, and the night moves each level once', async () => {
    const lv = (state, j) => state.levels.players.find((x) => x.id === ids[j]);
    const first = await game(NIGHT[0], 0);
    expect(first.status).toBe(200);
    expect(lv(first.json, 0)).toMatchObject({ last: 0.032, matches: 1 });                          // 0.4275 x 0.5 x 0.9 x 20/120
    for (const [i, g] of NIGHT.entries()) if (i) expect((await game(g, i)).status).toBe(200);
    const s = (await t.call('/api/state')).json;
    const night = s.levels.scores.filter((x) => x.on === '2026-12-15');
    expect(night).toHaveLength(14);
    expect(night.every((x) => x.kind === 'a20' && x.finished && x.winner)).toBe(true);
    expect([...new Set(night.map((x) => x.at))].sort()).toEqual(['Round 1', 'Round 2', 'Round 3', 'Round 4', 'Round 5', 'Round 6', 'Round 7']);
    expect(ids.map((_, j) => lv(s, j).last)).toEqual([0.078, -0.097, 0.045, 0.082, -0.128, -0.087, -0.027, 0.133]);
    expect(ids.map((_, j) => lv(s, j).level)).toEqual([2.58, 2.4, 2.55, 2.58, 2.37, 2.41, 2.47, 2.63]);
    expect(ids.every((_, j) => lv(s, j).matches === 1)).toBe(true);
  });

  it('the same game again, from the other pair or later, is refused; another round with the same pairs is not', async () => {
    expect((await game(NIGHT[0], 0)).status).toBe(200);
    t.setNow(Date.parse('2026-12-16T01:10:00Z'));
    const [round, a, b, x, y] = NIGHT[0];
    const again = await game([round, b, a, y, x], 'again');
    expect(again.status).toBe(409);
    expect(again.json.error).toBe('That game is already in');
    expect((await game([2, a, b, x, y], 'r2')).status).toBe(200);
  });

  // Review, 16 Dec 2026: everyone plays once a round, so the other pair's copy with a points typo, or a
  // game left on the last round, is refused rather than counted twice.
  it('a second game in one round for any of the four is refused', async () => {
    expect((await game(NIGHT[0], 0)).status).toBe(200);
    const [round, a, b] = NIGHT[0];
    const typo = await game([round, b, a, 7, 13], 'typo');
    expect(typo.status).toBe(409);
    expect(typo.json.error).toBe('Someone in this game already has a game in round 1: check the round');
    const other = NIGHT[1];
    const clash = await game([1, [other[1][0], a[0]], other[2], 10, 10], 'clash');           // one of the four was in round 1 already
    expect(clash.status).toBe(409);
    expect((await game(NIGHT[1], 1)).status).toBe(200);                                       // the other court's round 1 game
  });

  // Review, 16 Dec 2026: an Americano game is one of the night's games for the write guard and for a delete.
  it('a game changes the night the write guard reads, and a delete takes its changes back', async () => {
    const before = await t.repo.nightState('2026-12-15');
    const one = await game(NIGHT[0], 0);
    expect(await t.repo.nightState('2026-12-15')).not.toBe(before);
    const id = one.json.levels.scores[0].id;
    const lv = (state, j) => state.levels.players.find((x) => x.id === ids[j]);
    expect(lv(one.json, 0)).toMatchObject({ matches: 1, last: 0.032 });
    expect((await t.call('/api/admin', { action: 'score-delete', id }, { admin: ADMIN })).status).toBe(200);
    const s = (await t.call('/api/state')).json;
    expect(lv(s, 0)).toMatchObject({ level: 2.5, matches: 0 });
    expect(s.levels.scores.filter((x) => x.on === '2026-12-15')).toHaveLength(0);
  });
});

describe('match day: formats, fair teams and Kings and challengers (pure)', () => {
  it('the format for every count from 4 to 12, on one court or two, as Kevin set and approved', () => {
    const kinds = (n, c) => formatPlan(n, c).groups.map((g) => g.kind + g.size).join('+');
    expect(formatPlan(3, 1)).toEqual({ groups: [], note: 'Match day needs at least 4 players' });
    expect([4, 5, 6, 7].map((n) => kinds(n, 1))).toEqual(['match4', 'kc5', 'kc6', 'kc7']);
    expect([4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => kinds(n, 2))).toEqual(['match4', 'kc5', 'kc6', 'kc7', 'match4+match4', 'match4+kc5', 'kc5+kc5', 'kc5+kc6', 'kc6+kc6']);
    expect(formatPlan(13, 2)).toEqual({ groups: [{ kind: 'kc', size: 6 }, { kind: 'kc', size: 6 }], note: 'Only 12 fit: 1 sit out' });
    expect(formatPlan(8, 1).note).toBe('A long queue on one court: a second court would help');
    expect(formatPlan(4, 2).note).toBe('One court is enough for 4');
  });
  it('fair pairs: the strongest with the weakest when everyone has a level; otherwise the partners who have played together least', () => {
    const lv = new Map([[1, 5], [2, 4], [3, 3], [4, 2]]);
    expect(bestPairs([1, 2, 3, 4], (id) => lv.get(id), new Map(), 'fair', seeded(3))).toEqual({ a: [1, 4], b: [2, 3] });
    const partners = new Map([['1-2', 3], ['3-4', 3], ['1-3', 2], ['2-4', 2]]);
    expect(bestPairs([1, 2, 3, 4], () => null, partners, 'fair', seeded(3))).toEqual({ a: [1, 4], b: [2, 3] });   // 1-4 and 2-3 have never partnered
    const seen = new Set();
    for (let s = 0; s < 60; s += 1) { const r = bestPairs([1, 2, 3, 4], (id) => lv.get(id), new Map(), 'shuffle'); seen.add(r.a.join(',')); }
    expect(seen.size).toBe(3);                                                // Shuffle: any of the three ways
  });
  it('fair groups: two courts end up with close average levels; players with no level are spread', () => {
    const lv = new Map([[1, 6], [2, 5.5], [3, 5], [4, 4], [5, 3.5], [6, 3], [7, 2.5], [8, 2], [9, null], [10, null]]);
    const [g1, g2] = splitGroups([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [5, 5], (id) => lv.get(id) ?? null, 'fair', seeded(5));
    const avg = (g) => { const k = g.filter((id) => lv.get(id) != null); return k.reduce((x, id) => x + lv.get(id), 0) / k.length; };
    expect(g1.length + g2.length).toBe(10);
    expect(Math.abs(avg(g1) - avg(g2))).toBeLessThan(0.3);                    // snake draft: 3.875 v 4.0
    expect([g1.includes(9) || g1.includes(10), g2.includes(9) || g2.includes(10)]).toEqual([true, true]);
  });
  // Kevin's rules, game by game, with five players: A B kings, C D challengers, E waiting.
  it('Kings and challengers, Kevin\'s rules game by game: points to kings only, the loser of the last point off, challengers step up, 3 in a row and both kings off', () => {
    const [A, B, C, D, E] = [1, 2, 3, 4, 5];
    let st = { players: [A, B, C, D, E], kings: [A, B], challengers: [C, D], queue: [E], streak: 0, points: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, games: 0, history: [] };
    // 1. Kings win; C lost the last point: C off, E on with D. A and B get a point.
    let r = kcApply(st, 'kings', C);
    expect([r.state.kings, r.state.challengers, r.state.queue, r.state.streak, r.state.points]).toEqual([[A, B], [D, E], [C], 1, { 1: 1, 2: 1, 3: 0, 4: 0, 5: 0 }]);
    expect([r.winners, r.losers]).toEqual([[A, B], [D, E].map(() => null).length ? [C, D] : []]);
    // 2. Challengers win; king A lost the last point: A off, B goes over with the new challenger C, D and E are kings. No points.
    r = kcApply(r.state, 'challengers', A);
    expect([r.state.kings, r.state.challengers, r.state.queue, r.state.streak, r.state.points]).toEqual([[D, E], [B, C], [A], 0, { 1: 1, 2: 1, 3: 0, 4: 0, 5: 0 }]);
    // 3, 4, 5. D and E win three in a row: a point each time, then both come off, the challengers step up, the next two come on.
    r = kcApply(r.state, 'kings', B);                                         // B off, A on with C
    expect([r.state.kings, r.state.challengers, r.state.queue, r.state.streak]).toEqual([[D, E], [C, A], [B], 1]);
    r = kcApply(r.state, 'kings', C);                                         // C off, B on with A
    expect([r.state.challengers, r.state.queue, r.state.streak]).toEqual([[A, B], [C], 2]);
    // Third in a row with five players (Kevin, 28 Nov): D and E come off, but only C is in line. The king who
    // played better (D) stays on and goes over to the challengers; the challenger who played better (B) moves
    // across to be king beside C, who comes on. E waits.
    expect(kcApply(r.state, 'kings', A).error).toBe('Which king played better, and which challenger played better?');
    r = kcApply(r.state, 'kings', null, { stayKing: D, cross: B });
    expect(r.state.points).toEqual({ 1: 1, 2: 1, 3: 0, 4: 3, 5: 3 });
    expect([r.state.kings, r.state.challengers, r.state.queue, r.state.streak]).toEqual([[C, B], [A, D], [E], 0]);
    expect(r.state.games).toBe(5);
    expect(r.state.history).toHaveLength(5);
    // Everyone is somewhere, once.
    expect([...r.state.kings, ...r.state.challengers, ...r.state.queue].sort()).toEqual([A, B, C, D, E]);
    expect(kcApply(r.state, 'kings', B).error).toBe('Pick the player who lost the last point');   // B is a king, not a loser
    expect(kcApply(r.state, 'draw', A).error).toBe('Who won: the kings or the challengers?');
  });
  it('six players: three in a row takes both kings off and the two waiting come on as the kings; the losers stay challengers', () => {
    let st = { players: [1, 2, 3, 4, 5, 6], kings: [1, 2], challengers: [3, 4], queue: [5, 6], streak: 2, points: {}, games: 0, history: [] };
    const r = kcApply(st, 'kings');                                          // nobody comes off for the last point: the kings all go
    expect([r.state.kings, r.state.challengers, r.state.queue]).toEqual([[5, 6], [3, 4], [1, 2]]);
    expect([r.state.points[1], r.state.points[2]]).toEqual([1, 1]);
  });
  it('a game counts a quarter of a match on who won, and one session moves a level no more than 0.4', () => {
    const p = (id, level) => ({ id, level, recent: 20 });
    const full = pairChanges({ win: [p(1, 3), p(2, 3)], lose: [p(3, 3), p(4, 3)], margin: 1 });
    const kc = pairChanges({ win: [p(1, 3), p(2, 3)], lose: [p(3, 3), p(4, 3)], margin: 1, weight: 0.25 });
    expect(kc[1]).toBeCloseTo(full[1] / 4, 2);
    expect(kc[3]).toBeLessThan(0);
    expect(capSession({ 1: 0.05, 2: -0.05 }, new Map([[1, 0.38], [2, -0.39]]))).toEqual({ 1: 0.02, 2: -0.01 });
    expect(capSession({ 1: -0.05 }, new Map([[1, 0.4]]))).toEqual({ 1: -0.05 });   // back down is always allowed
    expect(KC_SESSION_CAP).toBe(0.4);
  });
  it('partners are counted from both pairs of every score and game in the window', () => {
    const n = partnerCounts([{ playedOn: '2026-11-20', a: [1, 2], b: [3, 4] }, { playedOn: '2026-11-21', a: [2, 1], b: [4, 5] }, { playedOn: '2026-01-01', a: [1, 2], b: [3, 4] }], '2026-09-01');
    expect([n.get('1-2'), n.get('3-4'), n.get('4-5')]).toEqual([2, 1, 1]);
  });
});

describe('Kings and challengers points typed in at the end (Kevin, 28 Nov 2026: no phones on court)', () => {
  // 8 Dec 2026: a tapped game counts its about 4 points (KC_WEIGHT), so a typed point is about one
  // tapped game's change: 0.007, scaled from 0.05 with the weight.
  it('a level moves 0.007 per point above or below the group average; the five add up to about nothing', () => {
    const ch = tallyChanges({ 1: 5, 2: 3, 3: 2, 4: 1, 5: 0 }, () => 3);       // average 2.2: 2.8 x 0.007 = 0.0196
    expect(ch).toEqual({ 1: 0.02, 2: 0.006, 3: -0.001, 4: -0.008, 5: -0.015 });
    expect(Math.abs(Object.values(ch).reduce((t, d) => t + d, 0))).toBeLessThan(0.005);   // rounding only
    expect(KC_TALLY_STEP).toBe(0.007);
  });
  it('no one moves more than 0.4 in a session, and never past 7 or below 0', () => {
    expect(tallyChanges({ 1: 99, 2: 0, 3: 0, 4: 0, 5: 0 }, () => 3)).toEqual({ 1: 0.4, 2: -0.139, 3: -0.139, 4: -0.139, 5: -0.139 });   // 79.2 x 0.007 = 0.554: capped
    expect(tallyChanges({ 1: 99, 2: 0 }, (id) => (id === 1 ? 6.9 : 0.1))).toEqual({ 1: 0.1, 2: -0.1 });
    expect(tallyChanges({ 1: 3, 2: 3, 3: 3 }, () => 2.5)).toEqual({ 1: 0, 2: 0, 3: 0 });
  });
  it('points for exactly the players on the court, whole numbers 0 to 99, at least one point', () => {
    expect(cleanTally([1, 2, 3], { 1: 2, 2: '1', 3: 0 })).toEqual({ points: { 1: 2, 2: 1, 3: 0 } });
    expect(cleanTally([1, 2, 3], { 1: 2, 2: 1 }).error).toMatch(/everyone on this court/);
    expect(cleanTally([1, 2, 3], { 1: 2, 2: 1, 3: 0, 4: 1 }).error).toMatch(/everyone on this court/);
    expect(cleanTally([1, 2], { 1: 1.5, 2: 0 }).error).toMatch(/whole numbers/);
    expect(cleanTally([1, 2], { 1: -1, 2: 0 }).error).toMatch(/whole numbers/);
    expect(cleanTally([1, 2], { 1: 100, 2: 0 }).error).toMatch(/whole numbers/);
    expect(cleanTally([1, 2], { 1: 'x', 2: 0 }).error).toMatch(/whole numbers/);
    expect(cleanTally([1, 2], { 1: 0, 2: 0 }).error).toMatch(/Nobody has a point/);
    expect(cleanTally([1, 2], null).error).toMatch(/points/);
    expect(cleanTally([1, 2], [1, 0]).error).toMatch(/points/);
  });
  it('a typed-in session counts as one score towards reliability; a tapped game its about 4 points of 120', () => {
    expect(recentWeight({ kind: 'kc', a: [1, 2, 3, 4, 5], b: [] })).toBe(1);
    expect(recentWeight({ kind: 'kc', a: [1, 2], b: [3, 4] })).toBe(4 / 120);
    expect(recentWeight({ kind: 'match', a: [1, 2], b: [3, 4] })).toBe(1);
  });
});

describe('match day on the live database shape (makeRepo SQL on SQLite)', () => {
  let t;
  let ids;
  const TODAY_SLOT = '2026-11-27|19';
  beforeEach(async () => {
    t = harness(sqlRepo);
    t.setNow(Date.parse('2026-11-27T17:00:00Z'));
    ids = await t.addPeople(['Ann One', 'Bo Two', 'Cy Three', 'Di Four', 'Ed Five', 'Fi Six']);
  });
  const book = async (players, courts = 1) => {
    expect((await t.call('/api/booked', { slot: TODAY_SLOT, person_id: players[0], venue: 'pdl', booked: true, start: '19:00', minutes: 90, courts })).status).toBe(200);
    expect((await t.call('/api/admin', { action: 'paid', slot: TODAY_SLOT, price: 30, players }, { admin: ADMIN })).status).toBe(200);
  };
  const md = (body, opts) => t.call('/api/matchday', { slot: TODAY_SLOT, person_id: ids[0], ...body }, opts);
  const levelsAll = async (vals) => { for (const [i, v] of vals.entries()) await t.call('/api/admin', { action: 'level', id: ids[i], level: v }, { admin: ADMIN }); };
  const lvl = (state, id) => state.levels.players.find((x) => x.id === id).level;
  // A kings' win as the phone sends it: on a third in a row with five players, who played better too.
  const kingsWin = (g, prefer) => (g.streak === 2 && g.queue.length === 1 ? { winner: 'kings', stay_king: g.kings.includes(prefer) ? prefer : g.kings[0], cross: g.challengers[0] }
    : g.streak === 2 ? { winner: 'kings' } : { winner: 'kings', lost_by: g.challengers[0] });

  it('4 players: one match with fair pairs; Shuffle and swap re-pick; someone not playing cannot run it', async () => {
    await levelsAll([5, 4, 3, 2]);
    await book(ids.slice(0, 4));
    const r = await md({ action: 'start' });
    expect(r.status).toBe(200);
    const g = r.json.matchday[TODAY_SLOT].groups;
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ no: 1, kind: 'match' });
    expect([g[0].a, g[0].b].map((x) => [...x].sort()).sort()).toEqual([[ids[0], ids[3]], [ids[1], ids[2]]].map((x) => [...x].sort()).sort());   // 5+2 v 4+3
    expect((await md({ action: 'start', person_id: ids[4] })).status).toBe(400);
    const sw = await md({ action: 'swap', a: ids[0], b: ids[1] });
    const g2 = sw.json.matchday[TODAY_SLOT].groups[0];
    expect([...g2.a, ...g2.b].sort()).toEqual(ids.slice(0, 4).sort());
    expect(g2.a.includes(ids[1]) ? g2.a : g2.b).toContain(ids[3]);          // Bo took Ann's place beside Di
    expect((await md({ action: 'start', mode: 'shuffle' })).status).toBe(200);
  });

  // Kevin, 13 Dec 2026: a booked player could not make it and someone not on the booking came in.
  it('swap brings in anyone on the list for a player who cannot make it; they stay in when the teams are picked again', async () => {
    await levelsAll([5, 4, 3, 2, 3]);
    await book(ids.slice(0, 4));
    expect((await md({ action: 'start' })).status).toBe(200);
    expect((await md({ action: 'start', person_id: ids[4] })).status).toBe(400);           // not playing yet
    let g = (await md({ action: 'swap', a: ids[3], b: ids[4] })).json.matchday[TODAY_SLOT].groups[0];
    expect([...g.players].sort()).toEqual([ids[0], ids[1], ids[2], ids[4]].sort());
    expect(g.a.includes(ids[0]) ? g.a : g.b).toContain(ids[4]);                            // Ed took Di's place beside Ann
    // Fair teams again keeps Ed, and Ed can now run match day himself.
    g = (await md({ action: 'start', person_id: ids[4] })).json.matchday[TODAY_SLOT].groups[0];
    expect([...g.players].sort()).toEqual([ids[0], ids[1], ids[2], ids[4]].sort());
    // Di makes it after all: swapped back, and back after Shuffle too.
    expect((await md({ action: 'swap', a: ids[4], b: ids[3] })).status).toBe(200);
    g = (await md({ action: 'start', mode: 'shuffle' })).json.matchday[TODAY_SLOT].groups[0];
    expect([...g.players].sort()).toEqual(ids.slice(0, 4).sort());
    // A removed player, or nobody, never comes in.
    expect((await t.call('/api/admin', { action: 'remove', id: ids[5] }, { admin: ADMIN })).status).toBe(200);
    expect((await md({ action: 'swap', a: ids[0], b: ids[5] })).status).toBe(404);
    expect((await md({ action: 'swap', a: ids[0], b: 9999 })).status).toBe(404);
    expect((await md({ action: 'swap', a: ids[5], b: ids[0] })).status).toBe(400);         // a must be on a court
    expect([...(await t.call('/api/state')).json.matchday[TODAY_SLOT].groups[0].players].sort()).toEqual(ids.slice(0, 4).sort());
  });

  it('swap with someone sitting out puts them on court and the other on the bench; Fair teams keeps the bench right', async () => {
    const more = await t.addPeople(['Gu Seven', 'Hy Eight', 'Io Nine', 'Jo Ten', 'Ka Eleven', 'Lu Twelve', 'Mo Thirteen']);
    await t.call('/api/booked', { slot: TODAY_SLOT, person_id: ids[0], venue: 'pdl', booked: true, start: '19:00', minutes: 90, courts: 2 });
    await t.call('/api/admin', { action: 'paid', slot: TODAY_SLOT, price: 60, players: [...ids, ...more] }, { admin: ADMIN });
    expect((await md({ action: 'start' })).json.matchday[TODAY_SLOT].sitOut).toEqual([more[6]]);
    const day = (await md({ action: 'swap', a: ids[1], b: more[6] })).json.matchday[TODAY_SLOT];
    expect(day.sitOut).toEqual([ids[1]]);
    const on = day.groups.flatMap((x) => x.players);
    expect(on).toContain(more[6]);
    expect(on).not.toContain(ids[1]);
    expect(on).toHaveLength(12);
    const again = (await md({ action: 'start' })).json.matchday[TODAY_SLOT];
    expect(again.sitOut).toEqual([ids[1]]);
    expect(again.groups.flatMap((x) => x.players)).toContain(more[6]);
  });

  it('applySubs: a swap-in replaces, a bench swap trades places, a swap back undoes it, later paid-list changes keep who came in', () => {
    // Whoever came onto a court by a swap goes first; everyone else keeps their booked order.
    expect(applySubs([1, 2, 3, 4], [[4, 9, 'in']])).toEqual([9, 1, 2, 3]);
    expect(applySubs([1, 2, 3, 4], [[4, 9, 'in'], [9, 4, 'in']])).toEqual([4, 1, 2, 3]);              // swapped back
    expect(applySubs([1, 2, 3, 4, 5], [[2, 5, 'bench']])).toEqual([5, 1, 3, 4, 2]);
    expect(applySubs([1, 2, 3, 4], [[2, 5, 'bench']])).toEqual([1, 2, 3, 4]);                          // the bench player left the booking
    expect(applySubs([1, 2, 3, 4, 9], [[4, 9, 'in']])).toEqual([9, 1, 2, 3]);                          // 9 added to the paid list since: 4 still out
    expect(applySubs([1, 2, 3, 4], [[7, 9, 'in']])).toEqual([9, 1, 2, 3, 4]);                          // 7 taken off it since: 9 still plays
    expect(applySubs([1, 2, 3, 4, 5, 6, 7, 8], [[5, 9, 'in'], [4, 5, 'in']])).toEqual([5, 9, 1, 2, 3, 6, 7, 8]);   // in the order made
    // More than 12 booked: whoever came in is inside the first 12, and the booked order decides who sits out.
    const firstTwelve = (list) => list.slice(0, MATCH_DAY_MAX).sort((x, y) => x - y);
    const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    expect(firstTwelve(applySubs([...range(1, 13), 14], [[1, 14, 'in']]))).toEqual(range(2, 14).filter((id) => id !== 13));   // 14 booked since: 13 still out
    expect(firstTwelve(applySubs(range(2, 13), [[1, 99, 'in']]))).toEqual([...range(2, 12), 99]);                          // 1 taken off since: 13 still out
    expect(firstTwelve(applySubs(range(3, 14), [[1, 99, 'in'], [2, 98, 'in']]))).toEqual([...range(3, 12), 98, 99]);         // two came in, both replaced players since gone
    expect(firstTwelve(applySubs([...range(2, 13), 99], [[1, 99, 'in']]))).toEqual([...range(2, 12), 99]);                  // paid list rewritten with 99 last
  });

  // Review of PR #1113: swaps on two courts, two phones at once, and the paid list changing after a swap.
  it('swaps on two courts are kept in the order made; two phones bringing the same player in at once: one is told', async () => {
    const more = await t.addPeople(['Gu Seven', 'Hy Eight', 'Io Nine', 'Jo Ten']);
    const eight = [...ids, more[0], more[1]];
    await t.call('/api/booked', { slot: TODAY_SLOT, person_id: ids[0], venue: 'pdl', booked: true, start: '19:00', minutes: 90, courts: 2 });
    await t.call('/api/admin', { action: 'paid', slot: TODAY_SLOT, price: 60, players: eight }, { admin: ADMIN });
    let gs = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups;
    expect(gs.map((g) => g.kind)).toEqual(['match', 'match']);
    const [x, y] = [gs[1].players[0], gs[0].players[0]];                       // one on court 2, then one on court 1
    expect((await md({ action: 'swap', a: x, b: more[2] })).status).toBe(200);
    expect((await md({ action: 'swap', a: y, b: x })).status).toBe(200);      // x comes back, in y's place
    gs = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups;
    expect(gs.flatMap((g) => g.players).sort()).toEqual([...eight.filter((id) => id !== y), more[2]].sort());
    // Two phones: each brings Jo in on a different court; the second's write meets the first's on court 1.
    const [p, q] = [gs[0].players[0], gs[1].players[0]];
    const set = t.repo.setSessions.bind(t.repo);
    t.repo.setSessions = async (list, now) => { t.repo.setSessions = set; expect((await md({ action: 'swap', a: q, b: more[3] })).status).toBe(200); return set(list, now); };
    expect((await md({ action: 'swap', a: p, b: more[3] })).status).toBe(409);
    const on = (await t.call('/api/state')).json.matchday[TODAY_SLOT].groups.flatMap((g) => g.players);
    expect(on.filter((id) => id === more[3])).toHaveLength(1);
  });

  it('a paid list changed after a swap-in keeps who came in and who could not make it', async () => {
    await levelsAll([3, 3, 3, 3, 3, 3]);
    await book(ids.slice(0, 4));
    await md({ action: 'start' });
    expect((await md({ action: 'swap', a: ids[3], b: ids[4] })).status).toBe(200);
    // Ed is added to the paid list later, Di still on it: Di stays out.
    t.exec(`UPDATE booked SET players = '${JSON.stringify(ids.slice(0, 5))}' WHERE slot = '${TODAY_SLOT}'`);
    let g = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups[0];
    expect([...g.players].sort()).toEqual([ids[0], ids[1], ids[2], ids[4]].sort());
    // Di is taken off it instead and Fi booked: Ed still plays.
    t.exec(`UPDATE booked SET players = '${JSON.stringify([ids[0], ids[1], ids[2], ids[5]])}' WHERE slot = '${TODAY_SLOT}'`);
    g = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups[0];
    expect([...g.players].sort()).toEqual([ids[0], ids[1], ids[2], ids[4], ids[5]].sort());
    expect((await md({ action: 'start', person_id: ids[4] })).status).toBe(200);           // and can run it
  });

  it('5 players: Kings and challengers runs Kevin\'s rules, keeps the points tally, and each game moves levels a quarter', async () => {
    await levelsAll([3, 3, 3, 3, 3]);
    await book(ids.slice(0, 5));
    let r = await md({ action: 'start' });
    let g = r.json.matchday[TODAY_SLOT].groups[0];
    expect(g).toMatchObject({ kind: 'kc', streak: 0, games: 0, canUndo: false });
    expect(g.queue).toHaveLength(1);
    const kings = g.kings;
    const loser = g.challengers[0];
    r = await md({ action: 'kc-game', group: 1, version: g.version, winner: 'kings', lost_by: loser });
    expect(r.status).toBe(200);
    g = r.json.matchday[TODAY_SLOT].groups[0];
    expect(g).toMatchObject({ games: 1, streak: 1, canUndo: true, kings });
    expect(g.points[kings[0]]).toBe(1);
    expect(g.queue).toEqual([loser]);
    expect(lvl(r.json, kings[0])).toBeGreaterThan(3);
    expect(lvl(r.json, loser)).toBeLessThan(3);
    expect(r.json.levels.scores).toEqual([]);                                // games live on the match day card, not the scores list
    // The same game tapped on a second phone (the old version): refused, recorded once.
    expect((await md({ action: 'kc-game', group: 1, version: g.version - 1, winner: 'kings', lost_by: g.challengers[0] })).status).toBe(409);
    // Undo puts the court and the levels back exactly.
    r = await md({ action: 'kc-undo', group: 1, version: g.version });
    g = r.json.matchday[TODAY_SLOT].groups[0];
    expect(g).toMatchObject({ games: 0, streak: 0, canUndo: false, kings });
    expect(g.points[kings[0]]).toBe(0);
    for (const id of ids.slice(0, 5)) expect(lvl(r.json, id)).toBe(3);
    // Once a game is in, the teams stay as they are.
    r = await md({ action: 'kc-game', group: 1, version: g.version, winner: 'challengers', lost_by: g.kings[0] });
    expect((await md({ action: 'start', mode: 'shuffle' })).status).toBe(409);
    expect((await md({ action: 'kc-game', group: 1, version: r.json.matchday[TODAY_SLOT].groups[0].version, winner: 'kings', lost_by: r.json.matchday[TODAY_SLOT].groups[0].kings[0] })).status).toBe(400);   // a king did not lose
  });

  // 8 Dec 2026: a tapped game counts 4/120 of a match, so 40 straight wins add up to about a match.
  // The 0.4 cap itself is proved by the typed-in points and the 8-point games below.
  it('a long session adds up: 40 straight wins move a player about as far as a won match, never past 0.4', async () => {
    await levelsAll([3, 3, 3, 3, 3]);
    await book(ids.slice(0, 5));
    let g = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups[0];
    const star = g.kings[0];
    let r;
    for (let i = 0; i < 40; i += 1) {
      // Whichever side the star is on wins; the other side's first player lost the last point.
      const starChallenger = g.challengers.includes(star);
      r = await md({ action: 'kc-game', group: 1, version: g.version, ...(starChallenger ? { winner: 'challengers', lost_by: g.kings[0] } : kingsWin(g, star)) });
      expect(r.status).toBe(200);
      g = r.json.matchday[TODAY_SLOT].groups[0];
    }
    expect(lvl(r.json, star)).toBeLessThanOrEqual(3.4);
    expect(lvl(r.json, star)).toBeGreaterThan(3.2);
  });

  it('two courts, 10 players: two Kings and challengers groups of 5; not today is refused', async () => {
    const more = await t.addPeople(['Gu Seven', 'Hy Eight', 'Io Nine', 'Jo Ten']);
    await book([...ids, ...more], 2);
    const r = await md({ action: 'start' });
    expect(r.json.matchday[TODAY_SLOT].groups.map((g) => g.kind + g.players.length)).toEqual(['kc5', 'kc5']);
    expect((await t.call('/api/matchday', { slot: '2026-11-28|19', person_id: ids[0], action: 'start' })).status).toBe(400);
  });

  it('a re-planned court after Undo and Shuffle takes games again (session ids are never reused)', async () => {
    await levelsAll([3, 3, 3, 3, 3]);
    await book(ids.slice(0, 5));
    let g = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups[0];
    g = (await md({ action: 'kc-game', group: 1, version: g.version, winner: 'kings', lost_by: g.challengers[0] })).json.matchday[TODAY_SLOT].groups[0];
    g = (await md({ action: 'kc-undo', group: 1, version: g.version })).json.matchday[TODAY_SLOT].groups[0];
    g = (await md({ action: 'start', mode: 'shuffle' })).json.matchday[TODAY_SLOT].groups[0];
    const r = await md({ action: 'kc-game', group: 1, version: g.version, winner: 'kings', lost_by: g.challengers[0] });
    expect(r.status).toBe(200);
    expect(r.json.matchday[TODAY_SLOT].groups[0].games).toBe(1);
  });

  it('an Undo landing while a game is being saved: the game is refused and leaves nothing behind', async () => {
    await levelsAll([3, 3, 3, 3, 3]);
    await book(ids.slice(0, 5));
    let g = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups[0];
    g = (await md({ action: 'kc-game', group: 1, version: g.version, winner: 'kings', lost_by: g.challengers[0] })).json.matchday[TODAY_SLOT].groups[0];
    const add = t.repo.addKcGame.bind(t.repo);
    t.repo.addKcGame = async (...a) => { t.repo.addKcGame = add; await md({ action: 'kc-undo', group: 1, version: g.version }); return add(...a); };
    const r = await md({ action: 'kc-game', group: 1, version: g.version, winner: 'kings', lost_by: g.challengers[0] });
    expect(r.status).toBe(409);
    const s1 = await t.call('/api/state');
    expect(s1.json.matchday[TODAY_SLOT].groups[0].games).toBe(0);
    for (const id of ids.slice(0, 5)) expect(lvl(s1.json, id)).toBe(3);
  });

  it('a swap across two courts changes both or neither', async () => {
    const more = await t.addPeople(['Gu Seven', 'Hy Eight', 'Io Nine', 'Jo Ten']);
    await book([...ids, ...more], 2);
    const gs = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups;
    const [x, y] = [gs[0].players[0], gs[1].players[0]];
    const set = t.repo.setSessions.bind(t.repo);
    t.repo.setSessions = async (list, now) => { t.repo.setSessions = set; await md({ action: 'swap', a: gs[1].players[1], b: gs[1].players[2] }); return set(list, now); };
    expect((await md({ action: 'swap', a: x, b: y })).status).toBe(409);
    const after = (await t.call('/api/state')).json.matchday[TODAY_SLOT].groups;
    const all = after.flatMap((g) => g.players);
    expect(all.length).toBe(new Set(all).size);                               // nobody on both courts
    expect(after[0].players).toContain(x);
  });

  it('every game is rated now: a player left at the 2.5 start moves too; who sits out over 12 is named', async () => {
    await levelsAll([3, 3, 3, 3]);                                            // Ed left at the 2.5 start
    await book(ids.slice(0, 5));
    let g = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups[0];
    // Play until Ed is on court and a game finishes with him in it.
    for (let i = 0; i < 6; i += 1) {
      const r = await md({ action: 'kc-game', group: 1, version: g.version, ...kingsWin(g) });
      g = r.json.matchday[TODAY_SLOT].groups[0];
    }
    const s1 = await t.call('/api/state');
    const ed = s1.json.levels.players.find((x) => x.id === ids[4]);
    expect(ed.level).not.toBe(2.5);                                           // he played, so he moved
    expect(ed.reliability).toBeGreaterThan(0);
    const more = await t.addPeople(['Gu Seven', 'Hy Eight', 'Io Nine', 'Jo Ten', 'Ka Eleven', 'Lu Twelve', 'Mo Thirteen']);
    await t.call('/api/booked', { slot: '2026-11-27|20', person_id: ids[0], venue: 'pdl', booked: true, start: '20:00', minutes: 90, courts: 2 });
    await t.call('/api/admin', { action: 'paid', slot: '2026-11-27|20', price: 60, players: [...ids, ...more] }, { admin: ADMIN });
    const r13 = await t.call('/api/matchday', { slot: '2026-11-27|20', person_id: ids[0], action: 'start' });
    expect(r13.json.matchday['2026-11-27|20']).toMatchObject({ note: 'Only 12 fit: 1 sit out', sitOut: [more[6]] });
  });

  it('two phones send different results for the same game: the second is told, never "Game in"', async () => {
    await levelsAll([3, 3, 3, 3, 3]);
    await book(ids.slice(0, 5));
    const g = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups[0];
    // Both phones read version 0; the second one's read is served stale so it reaches the database.
    const add = t.repo.addKcGame.bind(t.repo);
    t.repo.addKcGame = async (...a) => {
      t.repo.addKcGame = add;
      await add(a[0], a[1], 'otherphone1', { ...a[3] }, { ...a[4], a: a[4].b, b: a[4].a }, [], a[6]);   // the other phone's game lands first, under the same key
      return add(...a);
    };
    const r = await md({ action: 'kc-game', group: 1, version: g.version, winner: 'kings', lost_by: g.challengers[0] });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe('Someone else just recorded that game: here is the latest');
  });

  it('a session counts once in each player\'s tally of scores, and Kevin cannot delete a game outside Undo', async () => {
    await levelsAll([3, 3, 3, 3]);                                            // Ed left at the 2.5 start
    await book(ids.slice(0, 5));
    let g = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups[0];
    let r;
    for (let i = 0; i < 12; i += 1) {
      r = await md({ action: 'kc-game', group: 1, version: g.version, ...kingsWin(g) });
      g = r.json.matchday[TODAY_SLOT].groups[0];
    }
    const s1 = r.json.levels.players;
    for (const id of ids.slice(0, 5)) expect(s1.find((x) => x.id === id).matches).toBe(1);   // 12 games, one session each
    const anyGame = (await t.repo.listMatches('2026-11-01')).find((m) => m.kind === 'kc' && Object.keys(m.changes).length);
    expect((await t.call('/api/admin', { action: 'score-delete', id: anyGame.id }, { admin: ADMIN })).status).toBe(400);
  });
  // Kevin, 28 Nov 2026: "we need to think of a different way of logging scores so that people don't have
  // to have their phones on court". Points typed in at the end of the session.
  it('points typed in at the end move each level by the group average rule; teams lock; Undo takes them back exactly', async () => {
    await levelsAll([3, 3, 3, 3, 3]);
    await book(ids.slice(0, 5));
    let g = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups[0];
    const pts = Object.fromEntries(g.players.map((id, i) => [id, [5, 3, 2, 1, 0][i]]));
    let r = await md({ action: 'kc-tally', group: 1, version: g.version, points: pts });
    expect(r.status).toBe(200);
    g = r.json.matchday[TODAY_SLOT].groups[0];
    expect(g).toMatchObject({ tallied: true, games: 0, canUndo: true, points: pts });
    expect(g.players.map((id) => lvl(r.json, id))).toEqual([3.02, 3.01, 3, 2.99, 2.99]);   // 3 + (points - 2.2) x 0.007
    expect(r.json.levels.scores).toEqual([]);                                // not in the match scores list
    for (const id of g.players) {
      const p = r.json.levels.players.find((x) => x.id === id);
      expect(p).toMatchObject({ matches: 1, reliability: 5 });              // one session = one score of 20
    }
    // Once the points are in: no tapped game, no second tally, no new teams.
    expect((await md({ action: 'kc-game', group: 1, version: g.version, winner: 'kings', lost_by: g.challengers[0] })).status).toBe(409);
    expect((await md({ action: 'kc-tally', group: 1, version: g.version, points: pts })).status).toBe(409);
    expect((await md({ action: 'start', mode: 'shuffle' })).status).toBe(409);
    expect((await md({ action: 'swap', a: g.players[0], b: g.players[1] })).status).toBe(409);
    // Undo: levels, scores count and the court as they were; games can be tapped again.
    r = await md({ action: 'kc-undo', group: 1, version: g.version });
    g = r.json.matchday[TODAY_SLOT].groups[0];
    expect(g).toMatchObject({ tallied: false, games: 0, canUndo: false });
    for (const id of g.players) {
      expect(lvl(r.json, id)).toBe(3);
      expect(r.json.levels.players.find((x) => x.id === id).matches).toBe(0);
    }
    expect((await md({ action: 'kc-game', group: 1, version: g.version, winner: 'kings', lost_by: g.challengers[0] })).status).toBe(200);
  });

  it('a court with a tapped game takes no typed points; bad points and an old version are refused and change nothing', async () => {
    await levelsAll([3, 3, 3, 3, 3]);
    await book(ids.slice(0, 5));
    let g = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups[0];
    const all = (n) => Object.fromEntries(g.players.map((id) => [id, n]));
    expect((await md({ action: 'kc-tally', group: 1, version: g.version, points: { [g.players[0]]: 3 } })).status).toBe(400);
    expect((await md({ action: 'kc-tally', group: 1, version: g.version, points: { ...all(1), [g.players[0]]: 'lots' } })).status).toBe(400);
    expect((await md({ action: 'kc-tally', group: 1, version: g.version, points: all(0) })).status).toBe(400);
    expect((await md({ action: 'kc-tally', group: 1, version: g.version + 1, points: all(1) })).status).toBe(409);
    g = (await md({ action: 'kc-game', group: 1, version: g.version, winner: 'kings', lost_by: g.challengers[0] })).json.matchday[TODAY_SLOT].groups[0];
    const before = (await t.call('/api/state')).json.levels.players;
    const r = await md({ action: 'kc-tally', group: 1, version: g.version, points: { ...all(0), [g.players[0]]: 4 } });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe('Games are tapped in on this court, so its points are already counted');
    expect((await t.call('/api/state')).json.levels.players).toEqual(before);
  });

  it('new teams sent while the points are going in: the database refuses them, and the points stand', async () => {
    await levelsAll([3, 3, 3, 3, 3]);
    await book(ids.slice(0, 5));
    const g = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups[0];
    const pts = Object.fromEntries(g.players.map((id, i) => [id, i]));
    // "Shuffle" reads the court before the points land, so only the SQL guard in replaceSessions can stop it.
    const replace = t.repo.replaceSessions.bind(t.repo);
    t.repo.replaceSessions = async (...a) => { t.repo.replaceSessions = replace; expect((await md({ action: 'kc-tally', group: 1, version: g.version, points: pts })).status).toBe(200); return replace(...a); };
    expect((await md({ action: 'start', mode: 'shuffle' })).status).toBe(409);
    const s1 = (await t.call('/api/state')).json;
    expect(s1.matchday[TODAY_SLOT].groups[0]).toMatchObject({ tallied: true, players: g.players });
    expect(g.players.map((id) => lvl(s1, id))).toEqual([2.99, 2.99, 3, 3.01, 3.01]);
  });

  it('two phones typing the points for the same court: one lands, the other is told', async () => {
    await levelsAll([3, 3, 3, 3, 3]);
    await book(ids.slice(0, 5));
    const g = (await md({ action: 'start' })).json.matchday[TODAY_SLOT].groups[0];
    const pts = Object.fromEntries(g.players.map((id, i) => [id, i]));
    const add = t.repo.addKcGame.bind(t.repo);
    t.repo.addKcGame = async (...a) => { t.repo.addKcGame = add; await md({ action: 'kc-tally', group: 1, version: g.version, points: pts }); return add(...a); };
    const r = await md({ action: 'kc-tally', group: 1, version: g.version, points: pts });
    expect(r.status).toBe(409);
    const s1 = (await t.call('/api/state')).json;
    expect(s1.matchday[TODAY_SLOT].groups[0].tallied).toBe(true);
    expect(g.players.map((id) => lvl(s1, id))).toEqual([2.99, 2.99, 3, 3.01, 3.01]);   // moved once, not twice
  });
});

// Kevin, 28 Nov 2026: "league tables... to make it a bit more of a competitive social experience".
describe('league boards (pure)', () => {
  const match = (id, playedOn, a, b, sets, extra = {}) => ({ id, playedOn, a, b, sets, rated: true, kind: 'match', changes: {}, feedback: {}, winChance: null, ...extra });
  const matches = [
    match(1, '2026-11-10', [1, 2], [3, 4], [[6, 2], [6, 3]], { changes: { 1: 0.2, 2: 0.2, 3: -0.2, 4: -0.2 }, feedback: { 1: 0.05 }, winChance: 0.24 }),
    match(2, '2026-11-12', [1, 3], [2, 4], [[6, 4], [3, 6], [2, 6]], { changes: { 2: 0.1, 4: 0.1, 1: -0.1, 3: -0.1 }, winChance: 0.5 }),
    match(3, '2026-10-30', [1, 2], [3, 4], [[6, 0], [6, 0]], { changes: { 1: 0.3, 2: 0.3, 3: -0.3, 4: -0.3 }, winChance: 0.1 }),   // last month
    match(4, '2026-11-15', [1, 2], [3, 4], [[6, 0], [6, 0]], { rated: false, winChance: 0.6 }),                                  // a friendly
    match(5, '2026-11-20', [5, 6], [7, 8], [], { kind: 'kc', sessionId: 9, changes: { 5: 0.05, 6: 0.05, 7: -0.05, 8: -0.05 } }),  // a tapped game
    match(6, '2026-11-29', [1, 2], [3, 4], [[6, 0], [6, 0]], { changes: { 1: 1, 2: 1, 3: -1, 4: -1 }, winChance: 0.05 }),     // after today
    match(7, '2026-11-16', [1, 2], [3, 4], [[4, 2]], { changes: {} }),                                                         // no finished set: no winner
  ];
  const sessions = [
    { kind: 'kc', slot: '2026-11-20|19', state: { players: [5, 6, 7, 8, 9], games: 6, points: { 5: 3, 6: 3, 7: 1, 8: 0, 9: 0 } } },
    { kind: 'kc', slot: '2026-11-22|19', state: { players: [5, 7, 8, 9, 10], games: 0, tallied: true, points: { 5: 2, 7: 4, 8: 0, 9: 1, 10: 0 } } },
    { kind: 'kc', slot: '2026-11-25|19', state: { players: [5, 6, 7, 8, 9], games: 0, points: { 5: 9 } } },                     // never played
    { kind: 'kc', slot: '2026-10-31|19', state: { players: [5, 6, 7, 8, 9], games: 4, points: { 6: 9 } } },                     // last month
    { kind: 'match', slot: '2026-11-21|19', state: { players: [1, 2, 3, 4] } },
  ];
  const attendance = [
    ...[1, 2, 3, 4].map((person_id) => ({ slot: '2026-11-10|19', person_id })),
    ...[1, 5, 6].map((person_id) => ({ slot: '2026-11-20|19', person_id })),
    { slot: '2026-11-29|10', person_id: 1 },                                                                                   // after today
    { slot: '2026-10-29|19', person_id: 2 },                                                                                   // last month
  ];
  const b = monthBoards({ matches, sessions, attendance, month: '2026-11', today: '2026-11-28' });

  it('climbers: level gained from this month\'s results, feedback included; nobody who went down; ties by who joined first', () => {
    expect(b.climbers).toEqual([{ id: 2, gain: 0.3 }, { id: 1, gain: 0.15 }, { id: 5, gain: 0.05 }, { id: 6, gain: 0.05 }]);
  });
  it('kings of the month: points from tapped and typed-in courts that were played; fewer courts wins a tie', () => {
    expect(b.kings).toEqual([{ id: 5, points: 5, sessions: 2 }, { id: 7, points: 5, sessions: 2 }, { id: 6, points: 3, sessions: 1 }, { id: 9, points: 1, sessions: 2 }]);
  });
  it('match wins and best partnership count every match with a winner, friendlies included', () => {
    expect(b.wins).toEqual([{ id: 2, won: 3, lost: 0 }, { id: 1, won: 2, lost: 1 }, { id: 4, won: 1, lost: 2 }]);
    expect(b.partners).toEqual([{ ids: [1, 2], won: 2, played: 2 }, { ids: [2, 4], won: 1, played: 1 }]);
  });
  it('giant killers: wins below an even chance, the least likely first; a score from before odds were kept never shows', () => {
    expect(b.giants).toEqual([{ on: '2026-11-10', win: [1, 2], lose: [3, 4], sets: [[6, 2], [6, 3]], chance: 0.24 }]);
    expect(monthBoards({ matches: [match(8, '2026-11-10', [1, 2], [3, 4], [[6, 2], [6, 3]])], sessions: [], attendance: [], month: '2026-11', today: '2026-11-28' }).giants).toEqual([]);
  });
  it('turned up most: paid bookings up to today; top five', () => {
    expect(b.turnedUp).toEqual([{ id: 1, sessions: 2 }, { id: 2, sessions: 1 }, { id: 3, sessions: 1 }, { id: 4, sessions: 1 }, { id: 5, sessions: 1 }]);
  });
  it('last month is its own month; an empty month has empty boards', () => {
    const oct = monthBoards({ matches, sessions, attendance, month: '2026-10', today: '2026-11-28' });
    expect(oct.climbers).toEqual([{ id: 1, gain: 0.3 }, { id: 2, gain: 0.3 }]);
    expect(oct.kings).toEqual([{ id: 6, points: 9, sessions: 1 }]);
    expect(oct.giants.map((g) => g.chance)).toEqual([0.1]);
    expect(oct.turnedUp).toEqual([{ id: 2, sessions: 1 }]);
    expect(monthBoards({ matches: [], sessions: [], attendance: [], month: '2026-12', today: '2026-12-01' })).toEqual({ month: '2026-12', climbers: [], kings: [], wins: [], partners: [], giants: [], turnedUp: [] });
    expect(monthBefore('2026-01')).toBe('2025-12');
    expect(monthBefore('2026-12')).toBe('2026-11');
    expect(monthLabel('2026-11')).toBe('November 2026');
  });
  it('the awards text names who leads each board, everyone on a tie at the top, and is empty for an empty month', () => {
    const names = { 1: 'Ann', 2: 'Bob', 3: 'Cat', 4: 'Dan', 5: 'Eve', 6: 'Fay', 7: 'Gus', 9: 'Ivy' };
    expect(awardsText(b, (id) => names[id]).split('\n')).toEqual([
      'Padel awards, November 2026',
      'Climber of the month: Bob (+0.30)',
      'King of the month: Eve and Gus (5 points)',
      'Most match wins: Bob (3 wins)',
      'Best partnership: Ann and Bob (2 wins together)',
      'Giant killer: Ann and Bob won with a 24% chance',
      'Turned up most: Ann (2 sessions)',
      'All the boards: https://padel.runpreneur.org.uk',
    ]);
    expect(awardsText(monthBoards({ matches: [], sessions: [], attendance: [], month: '2026-12', today: '2026-12-01' }), String)).toBe('');
  });
  it('a winning streak: match wins in a row up to today, newest first, ended by the latest loss', () => {
    const levels = [1, 2, 3, 4].map((id) => ({ id, level: 3, level_active_at: '2026-11-01', level_matches: 0 }));
    const ms = [
      match(1, '2026-11-01', [1, 3], [2, 4], [[6, 0], [6, 0]]),        // 1 and 3 win
      match(2, '2026-11-05', [1, 2], [3, 4], [[0, 6], [0, 6]]),        // 3 and 4 win: 1 and 2 lose
      match(3, '2026-11-08', [1, 2], [3, 4], [[6, 0], [6, 0]]),        // 1 and 2 win
      match(4, '2026-11-09', [1, 4], [2, 3], [[6, 1], [6, 1]]),        // 1 and 4 win
      match(5, '2026-11-10', [1, 3], [2, 4], [[6, 1], [6, 1]], { kind: 'kc' }),   // a Kings and challengers row is not a match
    ];
    const out = computeLevels({ levels, matches: ms, today: '2026-11-28', nowMs: Date.parse('2026-11-28T12:00:00Z') });
    expect(Object.fromEntries(out.players.map((p) => [p.id, p.streak]))).toEqual({ 1: 2, 2: 0, 3: 0, 4: 1 });
  });
});

describe('league boards on the live database shape (makeRepo SQL on SQLite)', () => {
  let t;
  let ids;
  beforeEach(async () => {
    t = harness(sqlRepo);
    t.setNow(Date.parse('2026-11-27T18:00:00Z'));
    ids = await t.addPeople(['Ann One', 'Bo Two', 'Cy Three', 'Di Four', 'Ed Five']);
  });
  const setAll = async (levels) => { for (const [i, l] of levels.entries()) expect((await t.call('/api/admin', { action: 'level', id: ids[i], level: l }, { admin: ADMIN })).status).toBe(200); };

  it('a score keeps the winners\' chance; an underdog win is a giant killer, and the boards read this month and last', async () => {
    await setAll([2, 2, 3, 3]);
    const r = await t.call('/api/score', { key: 'key-test-board-1-0000', entered_by: ids[0], played_on: '2026-11-27', team_a: [ids[0], ids[1]], team_b: [ids[2], ids[3]], sets: [[6, 4], [6, 3]] });
    expect(r.status).toBe(200);
    const stored = (await t.repo.listMatches('2026-11-01'))[0];
    expect(stored.winChance).toBe(0.24);                                          // a 1.0 gap: the weaker pair had 24%
    const boards = await t.call('/api/boards');
    expect(boards.status).toBe(200);
    expect(boards.json.today).toBe('2026-11-27');
    const [nov, oct] = boards.json.months;
    expect(nov.month).toBe('2026-11');
    expect(oct.month).toBe('2026-10');
    expect(nov.giants).toEqual([{ on: '2026-11-27', win: [ids[0], ids[1]], lose: [ids[2], ids[3]], sets: [[6, 4], [6, 3]], chance: 0.24 }]);
    expect(nov.wins.map((w) => [w.id, w.won, w.lost])).toEqual([[ids[0], 1, 0], [ids[1], 1, 0], [ids[2], 0, 1], [ids[3], 0, 1]].filter((w) => w[1] > 0));
    expect(nov.climbers.map((c) => c.id).sort()).toEqual([ids[0], ids[1]].sort());
    expect(oct).toMatchObject({ climbers: [], kings: [], wins: [], partners: [], giants: [], turnedUp: [] });
    // The streak shows in the Levels table.
    const st = (await t.call('/api/state')).json;
    expect(st.levels.players.find((p) => p.id === ids[0]).streak).toBe(1);
    expect(st.levels.players.find((p) => p.id === ids[2]).streak).toBe(0);
  });

  it('turned up most survives the prune of old bookings; a change of players, a price taken off and an Undo all follow', async () => {
    const SLOT1 = '2026-11-27|19';
    const turned = async () => (await t.call('/api/boards')).json.months[0].turnedUp;
    expect((await t.call('/api/booked', { slot: SLOT1, person_id: ids[0], venue: 'pdl', booked: true, start: '19:00', minutes: 60 })).status).toBe(200);
    expect(await turned()).toEqual([]);                                             // booked, not paid: nobody counted yet
    expect((await t.call('/api/admin', { action: 'paid', slot: SLOT1, price: 40, players: [ids[0], ids[1], ids[2], ids[3]] }, { admin: ADMIN })).status).toBe(200);
    expect((await turned()).map((r) => r.id)).toEqual([ids[0], ids[1], ids[2], ids[3]]);
    expect((await t.call('/api/admin', { action: 'paid', slot: SLOT1, price: 30, players: [ids[0], ids[1], ids[4]] }, { admin: ADMIN })).status).toBe(200);
    expect((await turned()).map((r) => r.id)).toEqual([ids[0], ids[1], ids[4]]);   // Change: Cy and Di out, Ed in
    // The booking itself goes in the prune a week on; who played stays.
    await t.repo.prune('2026-12-30');
    expect(await t.repo.getBooked(SLOT1)).toBeNull();
    t.setNow(Date.parse('2026-11-28T10:00:00Z'));
    expect((await turned()).map((r) => r.id)).toEqual([ids[0], ids[1], ids[4]]);
    // A second booking, paid then Undone (removed): it never counts.
    const SLOT2 = '2026-11-28|09';
    await t.call('/api/booked', { slot: SLOT2, person_id: ids[0], venue: 'pdl', booked: true, start: '09:00', minutes: 60 });
    await t.call('/api/admin', { action: 'paid', slot: SLOT2, price: 20, players: [ids[0], ids[1]] }, { admin: ADMIN });
    expect((await turned()).find((r) => r.id === ids[0]).sessions).toBe(2);
    expect((await t.call('/api/booked', { slot: SLOT2, booked: false }, { admin: ADMIN })).status).toBe(200);
    expect((await turned()).find((r) => r.id === ids[0]).sessions).toBe(1);
  });

  it('the robot\'s awards text: last month\'s winners, its key only; empty when last month had nothing', async () => {
    await setAll([3, 3, 3, 3]);
    expect((await t.call('/api/score', { key: 'key-test-board-2-0000', entered_by: ids[0], played_on: '2026-11-27', team_a: [ids[0], ids[1]], team_b: [ids[2], ids[3]], sets: [[6, 4], [6, 3]] })).status).toBe(200);
    expect((await t.call('/api/robot/awards')).status).toBe(401);
    const nov = await t.call('/api/robot/awards', null, { robot: ROBOT });
    expect(nov.json).toMatchObject({ ok: true, month: '2026-10', text: '' });      // still November: last month (October) had nothing
    expect(nov.json.people.sort()).toEqual([...ids].sort());
    t.setNow(Date.parse('2026-12-01T10:00:00Z'));                               // the 1st: November's winners
    const dec = await t.call('/api/robot/awards', null, { robot: ROBOT });
    expect(dec.json.month).toBe('2026-11');
    expect(dec.json.text.split('\n')[0]).toBe('Padel awards, November 2026');
    expect(dec.json.text).toContain('Most match wins: Ann One and Bo Two (1 win)');
    expect(dec.json.text).toContain('Best partnership: Ann One and Bo Two (1 win together)');
  });
});


// Score history (Kevin, 8 Dec 2026: "Is there a way for the historical games to be able to be seen so players
// can look back over the historical scores?"; built 10 Dec 2026). Shaped from the two real nights, a match
// on 29 Nov and 8-point games on 8 Dec with a 4-4 and an unfinished game; every name here is invented.
describe('scoreView (pure)', () => {
  const m = { id: 3, playedOn: '2026-12-08', a: [1, 2], b: [3, 4], sets: [[5, 3]], rated: true, kind: 'p8', enteredBy: 1, enteredAt: '2026-12-08T20:00:00Z', changes: { 1: 0.01 }, feedback: {}, fingerprint: '1,2|3,4|5-3@p8@19:09' };
  it('a single game carries the time it started; a match, or a game with no time on record, carries none', () => {
    expect(scoreView(m, [], 0)).toMatchObject({ id: 3, on: '2026-12-08', at: '19:09', winner: 'a', finished: true, feedbackOpen: false });
    expect(scoreView({ ...m, kind: 'p3', sets: [[3, 1]], fingerprint: '1,2|3,4|3-1@p3@20:41' }, [], 0).at).toBe('20:41');
    expect(scoreView({ ...m, kind: 'match', sets: [[6, 1], [6, 1]], fingerprint: '1,2|3,4|6-1 6-1#99' }, [], 0)).toMatchObject({ at: null, winner: 'a' });
    expect(scoreView({ ...m, fingerprint: null }, [], 0).at).toBeNull();
    expect(scoreView({ ...m, kind: 'a20', sets: [[14, 6]], fingerprint: '1,2|3,4|14-6@a20@R3' }, [], 0).at).toBe('Round 3');
    expect(scoreView({ ...m, kind: 'a20', sets: [[14, 6]], fingerprint: '1,2|3,4|14-6@a20@R12' }, [], 0).at).toBe('Round 12');
  });
  it('feedback is open only on a rated match with a winner, inside a day of it going in', () => {
    const match = { ...m, kind: 'match', sets: [[6, 1], [6, 1]] };
    const at = Date.parse(match.enteredAt);
    expect(scoreView(match, [7], at + 1000)).toMatchObject({ feedbackOpen: true, voted: [7] });
    expect(scoreView(match, [], at + FEEDBACK_MS + 1).feedbackOpen).toBe(false);
    expect(scoreView({ ...match, rated: false }, [], at + 1000).feedbackOpen).toBe(false);
    expect(scoreView(m, [], at + 1000).feedbackOpen).toBe(false);                 // a single game never asks
  });
});

describe('score history: older months on request (makeRepo SQL on SQLite)', () => {
  let t;
  let ids;
  let n = 0;
  const match = (on, extra = {}) => t.call('/api/score', { key: `key-hist-${++n}-0000`, entered_by: ids[0], played_on: on, team_a: [ids[0], ids[1]], team_b: [ids[2], ids[3]], sets: [[6, 1], [6, 1]], rated: true, ...extra });
  const game = (at, points, extra = {}) => t.call('/api/score', { key: `key-hist-${++n}-0000`, entered_by: ids[0], played_on: '2026-12-08', kind: 'p8', team_a: [ids[0], ids[1]], team_b: [ids[2], ids[3]], points, at, ...extra });
  const month = (m) => t.call(`/api/scores?month=${m}`);
  beforeEach(async () => {
    t = harness(sqlRepo);
    t.setNow(Date.parse('2026-10-20T19:00:00Z'));
    ids = await t.addPeople(['Ann One', 'Bo Two', 'Cy Three', 'Di Four', 'Ed Five']);
    expect((await match('2026-10-20')).status).toBe(200);
    t.setNow(Date.parse('2026-11-29T18:00:00Z'));
    expect((await match('2026-11-29', { team_b: [ids[2], ids[4]] })).status).toBe(200);
    t.setNow(Date.parse('2026-12-08T20:30:00Z'));
    expect((await game('19:09', [5, 3])).status).toBe(200);
    expect((await game('19:19', [4, 4], { team_b: [ids[2], ids[4]] })).status).toBe(200);
    expect((await game('20:00', [3, 1], { team_b: [ids[3], ids[4]] })).status).toBe(200);
    t.setNow(Date.parse('2026-12-10T08:00:00Z'));
  });

  it('the page carries the last 30 days with start times, and the month the history loads first', async () => {
    const lv = (await t.call('/api/state')).json.levels;
    expect(lv.scores.map((x) => x.on)).toEqual(['2026-12-08', '2026-12-08', '2026-12-08', '2026-11-29']);
    expect(lv.scores.map((x) => x.at)).toEqual(['20:00', '19:19', '19:09', null]);
    expect(lv.older).toBe('2026-10');                                    // 20 Oct is before the 30 days
  });

  it('a month is read on its own, newest first, feedback closed, and names the next older month with scores', async () => {
    const dec = await month('2026-12');                                  // December's end is 1 Jan of the next year
    expect(dec.status).toBe(200);
    expect(dec.json).toMatchObject({ ok: true, month: '2026-12', older: '2026-11' });
    expect(dec.json.scores.map((x) => x.at)).toEqual(['20:00', '19:19', '19:09']);
    expect(dec.json.scores[0]).toMatchObject({ sets: [[3, 1]], winner: null, finished: false, changes: {} });
    expect(dec.json.scores[1]).toMatchObject({ sets: [[4, 4]], winner: null, finished: true, changes: {} });
    expect(dec.json.scores[2]).toMatchObject({ kind: 'p8', sets: [[5, 3]], winner: 'a', finished: true, feedbackOpen: false, voted: [] });
    const nov = await month('2026-11');
    expect(nov.json.scores).toHaveLength(1);
    expect(nov.json.scores[0]).toMatchObject({ on: '2026-11-29', kind: 'match', sets: [[6, 1], [6, 1]], at: null, winner: 'a', feedbackOpen: false });
    expect(nov.json.older).toBe('2026-10');
    const oct = await month('2026-10');
    expect(oct.json.scores.map((x) => x.on)).toEqual(['2026-10-20']);
    expect(oct.json.older).toBeNull();
    expect((await month('2026-09')).json).toMatchObject({ ok: true, scores: [], older: null });
  });

  it('a fresh match has its feedback in the 30-day list, never in a month read', async () => {
    expect((await match('2026-12-10', { team_b: [ids[3], ids[4]] })).status).toBe(200);
    expect((await t.call('/api/state')).json.levels.scores[0]).toMatchObject({ on: '2026-12-10', feedbackOpen: true });
    expect((await month('2026-12')).json.scores[0]).toMatchObject({ on: '2026-12-10', feedbackOpen: false });
  });

  it('a deleted score and a tapped Kings and challengers game are in no month and lead the history nowhere', async () => {
    const oct = (await month('2026-10')).json.scores[0];
    expect((await t.call('/api/admin', { action: 'score-delete', id: oct.id }, { admin: ADMIN })).status).toBe(200);
    expect((await month('2026-10')).json.scores).toEqual([]);
    expect((await t.call('/api/state')).json.levels.older).toBeNull();
    expect((await month('2026-11')).json.older).toBeNull();
    t.exec("INSERT INTO matches (key, played_on, team_a, team_b, sets, kind, entered_by, entered_at, fingerprint) VALUES ('key-kc-tap-0000', '2026-09-15', '[1,2]', '[3,4]', '[[1,0]]', 'kc', 1, '2026-09-15T19:00:00Z', 'kc-tap-1')");
    expect((await month('2026-11')).json.older).toBeNull();
    expect((await month('2026-09')).json.scores).toEqual([]);
  });

  // Review of PR #1107: the 30-day edge and the turn of the year, each score in exactly one place.
  it('a score on the 30th day back is in the page\'s list, the day before is the history\'s; December ends on 31 Dec', async () => {
    t.setNow(Date.parse('2026-12-03T20:00:00Z'));
    expect((await match('2026-12-02', { team_b: [ids[3], ids[4]] })).status).toBe(200);
    expect((await match('2026-12-03', { team_a: [ids[0], ids[2]], team_b: [ids[3], ids[4]] })).status).toBe(200);
    t.setNow(Date.parse('2027-01-02T12:00:00Z'));
    expect((await match('2026-12-31', { entered_by: ids[1], team_a: [ids[1], ids[2]], team_b: [ids[3], ids[4]] })).status).toBe(200);
    expect((await match('2027-01-01', { team_a: [ids[0], ids[3]], team_b: [ids[2], ids[4]] })).status).toBe(200);
    const lv = (await t.call('/api/state')).json.levels;               // 30 days back from 2 Jan is 3 Dec
    expect(lv.scores.map((x) => x.on)).toEqual(['2027-01-01', '2026-12-31', '2026-12-08', '2026-12-08', '2026-12-08', '2026-12-03']);
    expect(lv.older).toBe('2026-12');                                    // 2 Dec, the day before
    const jan = (await month('2027-01')).json;
    expect(jan.scores.map((x) => x.on)).toEqual(['2027-01-01']);
    expect(jan.older).toBe('2026-12');
    expect((await month('2026-12')).json.scores.map((x) => x.on)).toEqual(['2026-12-31', '2026-12-08', '2026-12-08', '2026-12-08', '2026-12-03', '2026-12-02']);
  });

  it('a month that is not written like 2026-11 is refused', async () => {
    for (const m of ['2026-13', '2026-00', '26-11', '2026-1', '', '2026-11-01', '2026-11%27']) {
      const r = await t.call(`/api/scores?month=${m}`);
      expect(r.status, m).toBe(400);
      expect(r.json.error).toBe('Pick a month like 2026-11');
    }
  });
});
