#!/usr/bin/env node
// padel-courts.mjs: reads which courts are free at St Ives (Matchi), PDL (Playtomic from 1 Dec 2026),
// the University of Cambridge Sports Centre (Gladstone Go) and Trumpington Padel (Playtomic, added 30
// Dec 2026: Kevin, "add the availability for Trumpington Padel Courts") on the Mac mini and hands the
// result to the padel Worker (workers/padel), every 15 minutes from 06:30 to 23:00 London.
//
// WHY (27 Oct 2026)
// -----------------
// Matchi answers every /book/schedule request from Cloudflare's edge with HTTP 429 (12 of 12 probes
// on 27 Oct 2026), and its CORS is closed, so neither the Worker nor the phones can read it. From
// this Mac the pages return 200 in one burst with 250 ms gaps. So this job reads 28 pages (2 venues
// x 14 days)
// here and POSTs the parsed days to https://padel.runpreneur.org.uk/api/courts.
// Pulse Padel is still read by the Worker itself. The University (added 29 Oct 2026, Kevin: "all
// the padel courts within 30 minutes of Willingham") is two calls a run: an anonymous session, then
// its portal's own availability feed for all 14 days, with the header X-Use-Sso: 1 that the portal
// adds itself (without it every call is 401). parseGladstone in the Worker's file reads it.
//
// WHAT IT DOES
// ------------
// run       fetches the 28 pages one after another (250 ms apart, 10 s timeout each, one more try
//           after 2 s for a page lost to a timeout, a 5xx or no connection, the same
//           headers the Worker used), parses them with the Worker's own parseMatchi (imported
//           from ../workers/padel/padel.js, so both sides read a page one way), POSTs them with
//           X-Robot-Key from ~/.config/od/padel_robot_key, prints one summary line and appends one
//           JSON line of counts (never a name) to ~/knowledge-os/logs/padel-courts/runs.jsonl.
// selftest  offline checks of the pure parts.
//
// QUIET HOURS: outside 06:30 to 23:00 London it prints "quiet hours" and does nothing. The hour is
// decided here, in Europe/London, because launchd fires on the Mac's clock; the clock is read again
// just before the POST, because the Mac can sleep mid-run.
//
// FAILS LOUDLY (exit 1, a line starting "FAILED:", which ~/tools/run-job.sh records):
//   - any day the parser could not read (an error that is not a network one: Matchi changed its
//     page, or a login wall), on ANY day, even when every other page read fine;
//   - a venue that errored on every day whose booking window must be open (St Ives and the
//     University today and tomorrow, PDL all 14 days), whatever the reason (a 404 on every PDL day
//     fails, and so does a University feed that refuses us); St Ives
//     answers "allows bookings no more than 7 days" beyond its window, read as closed: fine;
//   - a must-be-open day that came back closed (no court cells at all);
//   - the POST did not answer 200.
// A venue that misses a few days to a network error (a timeout, a 5xx) is not a failure on its
// own: those days read "couldn't check" on the page and the next run is 15 minutes later.
// A MAC THAT SLEPT MID-RUN is not measured here: process.hrtime on macOS counts sleep too
// (mach_continuous_time), so no clock can tell. The Worker refuses a read older than 10 minutes,
// so such a run fails ONCE with "FAILED: the read took too long for the Worker (did the Mac
// sleep?)" and the next run, 15 minutes later, is clean. The Mac mini does not sleep (kern.sleeptime
// 0 since it booted on 4 Oct 2026). A slow run with no sleep (28 pages timing out one after
// another) is judged like any other run: FAILED.
//
// Usage:
//   node scripts/padel-courts.mjs run
//   node scripts/padel-courts.mjs selftest

import { readFileSync, appendFileSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMatchi, parseGladstone, parsePlaytomic, parsePlaytomicCourts, playtomicClubUrl, playtomicAvailabilityUrl, onPlaytomic, venueConfig,
  matchiUrl, londonDates, londonParts, londonMidnightMs, addDays, MATCHI_HEADERS, UNI_HOST, UNI_ACTIVITY } from '../workers/padel/padel.js';

export const ENDPOINT = 'https://padel.runpreneur.org.uk/api/courts';
export const KEY_FILE = join(homedir(), '.config/od/padel_robot_key');
export const LOG_DIR = join(homedir(), 'knowledge-os/logs/padel-courts');
export const VENUES = [{ code: 'si', id: '2619', name: 'St Ives' }, { code: 'pdl', id: '3122', name: 'PDL' }, { code: 'cu', name: 'Cambridge Uni' },
  { code: 'tr', name: 'Trumpington', playtomic: true }];
const MATCHI = VENUES.filter((v) => v.id);
// Read a day at a time, from Matchi or Playtomic (onPlaytomic decides which, day by day): every venue
// but the University, whose feed gives all 14 days in one call.
const BY_DAY = VENUES.filter((v) => v.id || v.playtomic);
// Venues a Worker older than the reader may not know yet: it refuses the whole read naming one, so
// the reader sends the rest without it (review of PR #854; Trumpington from 30 Dec 2026).
const NEWER = { cu: 'the University', tr: 'Trumpington' };
export const GAP_MS = 250;
export const PAGE_TIMEOUT_MS = 10000;
export const POST_TIMEOUT_MS = 30000;
export const RETRY_MS = 2000;        // a page lost to a timeout, a 5xx or no connection is fetched once more after this
const QUIET_FROM = 23 * 60;          // 23:00 London
const QUIET_UNTIL = 6 * 60 + 30;     // 06:30 London

// True outside 06:30 to 23:00 London.
export function isQuiet(nowMs) {
  const p = londonParts(nowMs);
  const m = Number(p.hh) * 60 + Number(p.mm);
  return m < QUIET_UNTIL || m >= QUIET_FROM;
}

// The days whose booking window must be open: St Ives and the University (7 days ahead for
// non-members) today and tomorrow, PDL and Trumpington all 14 (Trumpington's Playtomic page showed
// slots 16 days ahead on 30 Dec 2026; a day with every court taken reads "no court free", never closed).
export function mustBeOpen(code, index) {
  return code === 'si' || code === 'cu' ? index < 2 : true;
}
// The reasons readDay gives for a page that never arrived. Every other error reason comes from
// parseMatchi: the page arrived and could not be read.
export const isNetworkReason = (reason) => /^HTTP \d{3}$/.test(reason || '') || reason === 'timed out' || reason === 'could not reach the site';
// Worth one more try: a timeout, a 5xx or no connection. Never a 4xx or a 429 (Matchi refusing
// us, which another request at once would only make worse).
export const isRetryable = (reason) => /^HTTP 5\d\d$/.test(reason || '') || reason === 'timed out' || reason === 'could not reach the site';
// A University day missing from an otherwise good reply (a closure day has no slots) reads
// "couldn't check" but does not fail the run on its own; a feed missing every open day still does.
const isSoftReason = (reason) => isNetworkReason(reason) || reason === 'day not in the reply';

// Fetch one page. Never throws: a failure is an error day with its reason.
export async function readDay(fetchImpl, id, date) {
  try {
    const res = await fetchImpl(matchiUrl(id, date), { headers: { ...MATCHI_HEADERS }, signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
    if (res.status !== 200) return { status: 'error', reason: `HTTP ${res.status}` };
    return parseMatchi(await res.text());
  } catch (e) {
    return { status: 'error', reason: e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timed out' : 'could not reach the site' };
  }
}

// The University: one anonymous session, then one read of all 14 days. Never throws: a failure is
// every day an error with its reason.
export const UNI_HEADERS = Object.freeze({ ...MATCHI_HEADERS, Accept: 'application/json, text/plain, */*', 'X-Use-Sso': '1' });
export const uniUrl = (dates) => `${UNI_HOST}/api/availability/V2/sessions?webBookableOnly=true&siteIds=CBU&activityIds=${UNI_ACTIVITY}`
  + `&dateFrom=${new Date(londonMidnightMs(dates[0])).toISOString()}&dateTo=${new Date(londonMidnightMs(addDays(dates[dates.length - 1], 1)) - 1).toISOString()}`;
export async function readUni(fetchImpl, dates, nowMs = Date.now()) {
  const fail = (reason) => Object.fromEntries(dates.map((d) => [d, { status: 'error', reason }]));
  try {
    const a = await fetchImpl(`${UNI_HOST}/api/samlauthentication/anonymous`, { headers: { ...UNI_HEADERS }, signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
    if (a.status !== 200) return fail(`HTTP ${a.status}`);
    const cookie = (typeof a.headers.getSetCookie === 'function' ? a.headers.getSetCookie() : []).map((c) => c.split(';')[0]).join('; ');
    const r = await fetchImpl(uniUrl(dates), { headers: { ...UNI_HEADERS, Cookie: cookie }, signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
    if (r.status !== 200) return fail(`HTTP ${r.status}`);
    const text = await r.text();                 // a drop here is a network fault (the outer catch)
    let json;
    try { json = JSON.parse(text); } catch { return fail('unexpected shape'); }
    return parseGladstone(json, dates, nowMs);
  } catch (e) {
    return fail(e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timed out' : 'could not reach the site');
  }
}

// Playtomic (PDL from 1 Dec 2026): the club page once a run for its courts, then one call a day.
// Never throws: a failure is a reason, as for Matchi. A 5xx or no connection is soft and retried; a
// 4xx means Playtomic refused us or moved, which fails the run at once, before December arrives.
// The defaults these read (venueConfig() with no settings) match wrangler.toml: a test holds them.
const failReason = (e) => (e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timed out' : 'could not reach the site');
const httpReason = (status) => (status >= 400 && status < 500 ? `Playtomic refused (HTTP ${status})` : `HTTP ${status}`);
// Playtomic's CloudFront refuses the availability call (HTTP 403 "Request blocked") unless it carries
// all three of the Sec-Fetch headers its own page's fetch sends; any one or two alone is still a 403
// (probed 26 Nov 2026, when every December day failed). The club page needs none of them.
export const PLAYTOMIC_DAY_HEADERS = Object.freeze({ ...MATCHI_HEADERS, Accept: 'application/json',
  'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' });
export async function readPlaytomicCourts(fetchImpl, slug) {
  try {
    const res = await fetchImpl(playtomicClubUrl(slug), { headers: { ...MATCHI_HEADERS }, signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
    if (res.status !== 200) return { error: httpReason(res.status) };
    const courts = parsePlaytomicCourts(await res.text());
    return courts ? { courts } : { error: 'the club page could not be read' };
  } catch (e) { return { error: failReason(e) }; }
}
export async function readPlaytomicDay(fetchImpl, tenantId, date, courts) {
  try {
    const res = await fetchImpl(playtomicAvailabilityUrl(tenantId, date), { headers: { ...PLAYTOMIC_DAY_HEADERS }, signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
    if (res.status !== 200) return { status: 'error', reason: httpReason(res.status) };
    let json;
    try { json = JSON.parse(await res.text()); } catch { return { status: 'error', reason: 'unexpected shape' }; }
    return parsePlaytomic(json, courts, date);
  } catch (e) { return { status: 'error', reason: failReason(e) }; }
}

// What the Worker stores: no court names, just counts and the shortest and longest booking.
export function toPayloadDay(day) {
  if (day.status !== 'ok') return day.status === 'closed' ? { status: 'closed' } : { status: 'error', reason: day.reason || 'unknown' };
  const starts = {};
  for (const [t, s] of Object.entries(day.starts)) starts[t] = { courts: s.courts, min: s.min, max: s.max };
  return { status: 'ok', starts };
}

// Read St Ives, PDL and Trumpington a day at a time (14 days each), one after another, then the
// University's feed.
export async function readAll({ fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), nowMs }) {
  const dates = londonDates(nowMs);
  const cfg = venueConfig();
  const raw = {};
  let first = true;
  const courtsBySlug = {};                     // a Playtomic club's courts, read once a run
  const courtsOf = async (slug) => {
    if (courtsBySlug[slug]) return courtsBySlug[slug];
    let c = await readPlaytomicCourts(fetchImpl, slug);
    if (c.error && isRetryable(c.error)) { await sleep(RETRY_MS); c = await readPlaytomicCourts(fetchImpl, slug); }
    return (courtsBySlug[slug] = c);
  };
  for (const v of BY_DAY) {
    raw[v.code] = {};
    for (const date of dates) {
      if (!first) await sleep(GAP_MS);
      first = false;
      const read = onPlaytomic(cfg, v.code, date)
        ? async () => {
          const c = await courtsOf(cfg[v.code].playtomicSlug);
          if (c.error) return { status: 'error', reason: c.error, courtsRead: true };
          // The club lists no courts until it is live there (10 Nov 2026): its days are "not open
          // yet" until the switch date, and an error from then on.
          if (!c.courts.length && dates[0] < cfg[v.code].playtomicFrom) return { status: 'closed', notLive: true };
          return readPlaytomicDay(fetchImpl, cfg[v.code].playtomicId, date, c.courts);
        }
        : () => readDay(fetchImpl, v.id, date);
      const playtomic = onPlaytomic(cfg, v.code, date);
      let day = await read();
      // A page lost to a timeout, a 5xx or no connection gets one more try before it counts. A
      // 4xx, a 429, or a page that arrived and could not be parsed does not.
      if (day.status === 'error' && isRetryable(day.reason) && !day.courtsRead) {   // the court list had its own retry
        await sleep(RETRY_MS);
        day = await read();
      }
      if (day.courtsRead) day = { status: 'error', reason: day.reason };
      raw[v.code][date] = playtomic ? { ...day, playtomic: true } : day;   // its own "every day errored" check
    }
  }
  // The University: the same one more try after 2 s when the whole read was lost to the network.
  await sleep(GAP_MS);
  let uni = await readUni(fetchImpl, dates, nowMs);
  if (Object.values(uni).every((d) => d.status === 'error' && isRetryable(d.reason))) {
    await sleep(RETRY_MS);
    uni = await readUni(fetchImpl, dates, nowMs);
  }
  raw.cu = uni;
  return { dates, raw };
}

export function buildPayload(raw, readAtMs) {
  const venues = {};
  for (const [code, days] of Object.entries(raw)) {
    venues[code] = {};
    for (const [date, day] of Object.entries(days)) venues[code][date] = toPayloadDay(day);
  }
  return { readAt: new Date(readAtMs).toISOString(), venues };
}

export function countStatuses(raw) {
  const out = {};
  for (const [code, days] of Object.entries(raw)) {
    out[code] = { ok: 0, closed: 0, error: 0 };
    for (const d of Object.values(days)) out[code][d.status in out[code] ? d.status : 'error']++;
  }
  return out;
}

// The read's own problems, before any POST. Each is a sentence for the FAILED line.
const reasonsOf = (days) => [...new Set(days.map((d) => d.reason))].slice(0, 3).join(', ');
export function readProblems(raw, dates) {
  const problems = [];
  const all = MATCHI.flatMap((v) => Object.values(raw[v.code] || {})).filter((d) => !d.playtomic);
  const everyPage = all.length > 0 && all.every((d) => d.status === 'error');
  if (everyPage) problems.push(`every Matchi page errored (${reasonsOf(all)})`);
  for (const v of VENUES) {
    const open = [];
    const openPlaytomic = [];                    // PDL from 1 Dec: a source of its own, checked on its own
    dates.forEach((date, i) => {
      const d = raw[v.code]?.[date];
      if (!d) return;
      if (d.status === 'error' && !isSoftReason(d.reason)) problems.push(`${v.name} ${date} could not be read (${d.reason})`);
      if (!mustBeOpen(v.code, i)) return;
      (d.playtomic ? openPlaytomic : open).push(d);
      if (d.status === 'closed' && !d.notLive) problems.push(`${v.name} ${date} has no court cells`);
    });
    // A good University reply with today and tomorrow missing is a closure (no slots those days),
    // not a broken feed: it reads "couldn't check" and the run is not failed for it.
    const closure = !v.id && open.every((d) => d.reason === 'day not in the reply') && Object.values(raw[v.code] || {}).some((d) => d.status !== 'error');
    if ((!everyPage || !v.id) && !closure && open.length && open.every((d) => d.status === 'error')) problems.push(`${v.name} errored on every day that should be open (${reasonsOf(open)})`);
    if (openPlaytomic.length && openPlaytomic.every((d) => d.status === 'error')) problems.push(`${v.name} on Playtomic errored on every day that should be open (${reasonsOf(openPlaytomic)})`);
    // A wrong or changed club id answers [] for every day, exactly like a full one (review, 30 Dec
    // 2026): a fortnight with no free court at all is reported, so a bad id cannot pass as a busy club.
    if (openPlaytomic.length >= 7 && openPlaytomic.every((d) => d.status === 'ok' && !Object.keys(d.starts || {}).length)) problems.push(`${v.name} on Playtomic showed no free court on any of ${openPlaytomic.length} days (a wrong club id answers the same way)`);
  }
  return problems;
}

export async function postCourts(fetchImpl, payload, robotKey) {
  try {
    const res = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Robot-Key': robotKey },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    return { status: res.status, body };
  } catch (e) {
    return { status: 0, body: { error: e && e.name === 'TimeoutError' ? 'timed out' : 'could not reach the Worker' } };
  }
}

function readKey() {
  try { return readFileSync(KEY_FILE, 'utf8').trim(); } catch { return ''; }
}
const hhmm = (iso) => { if (!iso) return 'never'; const p = londonParts(Date.parse(iso)); return `${p.hh}:${p.mm}`; };
const summaryOf = (counts) => VENUES.filter((v) => counts[v.code]).map((v) => {
  const c = counts[v.code];
  return `${v.name} ok ${c.ok}${c.closed ? `, closed ${c.closed}` : ''}${c.error ? `, error ${c.error}` : ''}`;
}).join('; ');

// One run. Everything outside is passed in, so the tests drive this exact code.
export async function run({
  fetchImpl = globalThis.fetch, now = Date.now, sleep, robotKey = readKey(), log = (line) => process.stdout.write(`${line}\n`),
  record = (entry) => { mkdirSync(LOG_DIR, { recursive: true }); appendFileSync(join(LOG_DIR, 'runs.jsonl'), `${JSON.stringify(entry)}\n`); },
} = {}) {
  const startMs = now();
  if (isQuiet(startMs)) { log('quiet hours'); return 0; }
  if (!robotKey) { log(`FAILED: no robot key at ${KEY_FILE}`); return 1; }
  const { dates, raw } = await readAll({ fetchImpl, sleep, nowMs: startMs });
  const counts = countStatuses(raw);
  const endMs = now();
  if (isQuiet(endMs)) { log('quiet hours'); return 0; }
  const seconds = Math.round((endMs - startMs) / 1000);
  // readAt is when the read STARTED: the oldest page in it.
  let post = await postCourts(fetchImpl, buildPayload(raw, startMs), robotKey);
  // A Worker older than a venue refuses the whole read naming it: send the rest without it, so a
  // reader that goes live before its Worker never costs the other venues an update (review of PR #854).
  const refused = [];
  let sent = raw;
  for (;;) {
    const m = post.status === 400 && /unknown venue: (\w+)/.exec(String(post.body?.error || ''));
    const code = m && m[1];
    if (!code || !NEWER[code] || !(code in sent)) break;
    refused.push(code);
    const { [code]: _dropped, ...rest } = sent;
    sent = rest;
    post = await postCourts(fetchImpl, buildPayload(sent, startMs), robotKey);
  }
  const problems = readProblems(raw, dates);
  if (refused.length && post.status === 200) problems.push(`the Worker does not know ${refused.map((c) => NEWER[c]).join(' or ')} yet (deploy workers/padel); the other venues were sent without it`);
  const tooOld = post.status === 400 && /within 10 minutes/.test(String(post.body?.error || ''));
  if (tooOld) problems.unshift('the read took too long for the Worker (did the Mac sleep?)');
  else if (post.status !== 200) problems.push(`the Worker answered ${post.status || 'nothing'} (${String(post.body?.error || 'no reason').slice(0, 120)})`);
  record({ ts: new Date(endMs).toISOString(), ok: !problems.length, posted: post.status === 200, http: post.status, seconds, counts, problems: problems.length });
  if (problems.length) { log(`FAILED: ${problems.join('; ')}. ${summaryOf(counts)}`); return 1; }
  log(`padel-courts: ${summaryOf(counts)}; posted 200 in ${seconds} s; Pulse read ${hhmm(post.body?.pulseFetchedAt)}`);
  return 0;
}

// ── selftest: the pure parts, offline ──
export function selftest(log = (line) => process.stdout.write(`${line}\n`)) {
  const checks = [];
  const check = (name, cond) => checks.push([name, !!cond]);
  check('06:29 BST is quiet', isQuiet(Date.parse('2026-07-01T05:29:00Z')));
  check('06:30 BST is not quiet', !isQuiet(Date.parse('2026-07-01T05:30:00Z')));
  check('22:59 BST is not quiet', !isQuiet(Date.parse('2026-07-01T21:59:00Z')));
  check('23:00 BST is quiet', isQuiet(Date.parse('2026-07-01T22:00:00Z')));
  check('06:30 GMT is not quiet', !isQuiet(Date.parse('2026-11-01T06:30:00Z')));
  check('23:00 GMT is quiet', isQuiet(Date.parse('2026-11-01T23:00:00Z')));
  check('St Ives day 3 may be closed', !mustBeOpen('si', 2) && mustBeOpen('si', 1) && mustBeOpen('pdl', 13));
  const page = '<div class="schedule"><table><tr><td class="slot free" data-slot-can-start="true" data-slot-min-duration="60" title="Available<br>Court 1<br>19:00 - 20:00"></td></tr></table></div>';
  const day = parseMatchi(page);
  check('a free cell parses', day.status === 'ok' && day.starts['19:00'].courts === 1);
  check('the payload drops court names', JSON.stringify(toPayloadDay(day)) === '{"status":"ok","starts":{"19:00":{"courts":1,"min":60,"max":60}}}');
  const dates = londonDates(Date.parse('2026-10-28T09:00:00Z'));
  const raw = { si: Object.fromEntries(dates.map((d) => [d, { status: 'error', reason: 'HTTP 429' }])), pdl: Object.fromEntries(dates.map((d) => [d, { status: 'error', reason: 'HTTP 429' }])) };
  check('all errors fail', readProblems(raw, dates).some((p) => p.startsWith('every Matchi page errored')));
  raw.si[dates[0]] = { status: 'closed' };
  check('St Ives today closed fails', readProblems(raw, dates).some((p) => p.includes(`St Ives ${dates[0]}`)));
  const bad = checks.filter(([, ok]) => !ok);
  for (const [name] of bad) log(`FAILED: selftest ${name}`);
  log(`selftest: ${checks.length - bad.length} of ${checks.length} checks passed`);
  return bad.length ? 1 : 0;
}

async function main(argv) {
  const cmd = argv[2];
  if (cmd === 'run') return run();
  if (cmd === 'selftest') return selftest();
  process.stdout.write('Usage: padel-courts.mjs run | selftest\n');
  return 64;
}

let invoked = false;
try { invoked = !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { invoked = false; }
if (invoked) {
  main(process.argv).then((code) => { process.exitCode = code; }, (e) => {
    process.stdout.write(`FAILED: ${String(e && e.stack || e).split('\n')[0]}\n`);
    process.exitCode = 1;
  });
}
