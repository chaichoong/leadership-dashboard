#!/usr/bin/env node
// padel-paid.mjs: the padel page's "Booked and paid", carried out on the Mac mini (Kevin, 30 Oct 2026).
//
// WHAT IT DOES
// ------------
// When Kevin saves Booked and paid on his phone (the price and who is playing), the padel Worker
// lists that booking at /api/robot/paid. Since 8 Nov 2026 the venue's booking email does it too:
// scripts/padel-emails.py reads it, and emailStep (below) has the Worker mark the hour and, when the
// email carries the price (Pulse; not Matchi), pay it with the players the app has for that hour,
// held EMAIL_HOLD_MS so Kevin can Change them. Every 15 minutes, right after the court read, this job:
//   1. SPLITWISE: adds one expense in Kevin's "Padel" Splitwise group, paid by Kevin and split
//      equally among the players on the booking, named "Tue 3 Nov, Cambridge, 19:30, 90 min".
//      Splitwise notifies the players itself. Splitwise's API needs a Pro account, so the robot
//      adds it in its own signed-in browser (scripts/agent-browser.js, the robot's only browser
//      route): open the group, Add an expense, the description and total, untick everyone not on
//      the booking under "equally", Save. Kevin's Booked and paid is the approval agent-browser
//      checks (commit --padel-slot). Then it reads the entry back from Splitwise and checks the
//      total and who owes what before it counts as done.
//   2. TEXTS: once that entry is done, one text from Kevin's own number (Messages: iMessage, or
//      SMS when iMessage does not deliver) to each player except Kevin, with his or her own share.
//   3. AWARDS (Kevin, 28 Nov 2026): on the 8th to the 10th of a month, 10:00 to 20:00 London, one text
//      from Kevin's number to each player on the app's list except Kevin, naming last month's league
//      winners (the Worker writes the words). Not the 1st: a score can go in up to 6 days late and its
//      feedback a day after that, so a month is final on the 8th. Nothing at all when every board was
//      empty. Once per person per month, by the same ledger as the booking texts; a few per run, so the
//      job never holds the queue. A text not confirmed is decided on a later run as the booking texts'
//      are: delivered, or by SMS when Messages shows the iMessage failed.
//
// SAFETY, IN CODE
// ---------------
//   * Each step is claimed at the Worker before it starts, naming the version of the booking it
//     read; the Worker refuses a second claim, and refuses any change to the booking once the
//     Splitwise step is claimed. A step that fails stays failed until Kevin taps Retry.
//   * One entry per booking. Before adding one, the group is searched for an entry on the same
//     date (Kevin may have added it himself), leaving out the entries that belong to the day's other
//     bookings (30 Dec 2026: Kevin booked a morning and an evening court, and the evening one stopped
//     on the morning's entry). If there is one, no second entry is made, and it must agree with the
//     booking (total, who owes, paid by Kevin) or the step fails for Kevin to check. The texts quote
//     that entry's own shares.
//   * One text per person per booking: a ledger on this Mac (~/knowledge-os/logs/padel-paid/
//     texts.jsonl) gets a line BEFORE each send, and only a send Messages definitely refused may
//     go again. SMS follows an iMessage only when Messages shows the iMessage failed.
//   * Delivery is read from Messages' own record, written each run by scripts/padel-delivery.py
//     (bash may read chat.db from the scheduled run; this script, on node, may not: 5 Nov 2026).
//     A text not yet confirmed keeps the texts step open for one more run, which decides it once:
//     delivered, or (only when Messages' record shows THAT text failed) the same words by SMS.
//     Pending, missing or unreadable is "not confirmed", never a second text.
//   * Texts go between 07:30 and 21:30 London only, checked before every single text. The Splitwise
//     step starts in the same daytime window, because Splitwise notifies the players the moment the
//     entry is saved (5 Nov 2026: a booking marked paid at 00:40 would otherwise have pinged six phones
//     at 06:00).
//   * No text goes about a match that has started, checked before every single text (30 Nov 2026). The
//     texts step then reads failed, "not sent: the match had started", because the page shows a done
//     one as "sent". That is not a fault, so the run does not report it. The Splitwise step still runs.
//   * No phone number or key is ever printed or sent to the Worker. A note names a player only by
//     the name the app already shows, so Kevin knows who to fix (6 Nov 2026); the job log says counts.
//   * The players' phone numbers and Splitwise ids live in ~/Projects/kevin-hq/padel/players.json
//     (private, never in this repo). A player with no entry yet is linked by the robot (linkPlayer,
//     below), from the Splitwise group and the Padel WhatsApp group (scripts/padel-delivery.py lists
//     it each run), and the entry is saved there at his or her first paid booking. A saved Splitwise
//     id that has left the group (an accepted invite gives a new id) is matched again by the full
//     name, at the setup check or on a booking (27 Nov 2026).
//   * The setup check tells Kevin's People screen, per player, what a booking would still be missing
//     (setupRun, below), so a gap shows the day he adds someone, never as a failed booking.
//
// Usage:
//   node scripts/padel-paid.mjs run                     what launchd runs after each court read
//   node scripts/padel-paid.mjs dry-run --slot "2026-11-03|19" --price 36 --players 1,3,4,6
//        fills the Splitwise form for that booking WITHOUT saving (agent-browser prepare), prints the
//        screenshot path and the texts that would go. Claims nothing, sends nothing.

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, chmodSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { londonParts, londonDates, dayLabel, SIGNED_OUT_MARK, WAITING_MARK, monthBefore, splitwiseEntryId } from '../workers/padel/padel.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PAID_URL = 'https://padel.runpreneur.org.uk/api/robot/paid';
export const STATE_URL = 'https://padel.runpreneur.org.uk/api/state';
export const KEY_FILE = join(homedir(), '.config/od/padel_robot_key');
export const PLAYERS_FILE = join(homedir(), 'Projects/kevin-hq/padel/players.json');
export const LOG_DIR = join(homedir(), 'knowledge-os/logs/padel-paid');
export const SW = 'https://secure.splitwise.com';
export const STALE_CLAIM_MS = 30 * 60 * 1000;      // a claim this old means the robot stopped part-way
export const STALE_TEXTS_MS = 60 * 60 * 1000;      // an open texts step waits for its follow-up run: one missed run is fine
export const TEXT_FROM = '07:30';                   // texts go out between these London times only
export const TEXT_UNTIL = '21:30';
export const TEXT_LAST_START = '21:00';
export const DELIVERY_KEPT_MS = 48 * 3600 * 1000;   // how far back padel-delivery.py's record of texts goes
export const DELIVERY_WAIT_MS = 20000;              // how long an iMessage has to show it was delivered
export const BOOKING_URL = 'https://padel.runpreneur.org.uk/api/robot/booking';
export const EMAILS_FILE = join(LOG_DIR, 'emails.json');            // written each run by scripts/padel-emails.py
export const EMAILS_DONE_FILE = join(LOG_DIR, 'emails-done.json');  // each booking email carried out, once
export const EMAILS_FRESH_MS = 60 * 60 * 1000;      // an older list means padel-emails.py has stopped: use nothing
export const EMAIL_HOLD_MS = 30 * 60 * 1000;        // a booking paid from an email waits this long, so Kevin can Change the players
export const SETUP_URL = 'https://padel.runpreneur.org.uk/api/robot/setup';
export const AWARDS_URL = 'https://padel.runpreneur.org.uk/api/robot/awards';
export const AWARDS_FROM = '10:00';                 // the awards text goes out between these London times...
export const AWARDS_UNTIL = '20:00';
export const AWARDS_FIRST_DAY = 8;                  // ...on the 8th, when last month is final (scores 6 days late, feedback a day more)...
export const AWARDS_LAST_DAY = 10;                  // ...to the 10th (a Mac asleep on the 8th catches up), never later
export const AWARDS_PER_RUN = 6;                    // each text waits up to DELIVERY_WAIT_MS: a few a run keeps the job short
export const SETUP_FILE = join(LOG_DIR, 'setup.json');              // when the setup check last ran, and on which list
export const SETUP_EVERY_MS = 20 * 3600 * 1000;     // the setup check runs once a day...
export const SETUP_RETRY_MS = 60 * 60 * 1000;       // ...hourly while a list could not be read or a save failed, and at once when the list changes
export const SETUP_FRESH_MS = 48 * 3600 * 1000;     // ...and hourly while anyone is missing something, for 48 hours after the list changed
export const SETUP_SLACK_MS = 5 * 60 * 1000;        // a run starts tens of seconds later or earlier each time: "hourly" allows for it

// ── Pure parts ──
export const money = (pence) => (pence / 100).toFixed(2);
export const description = (b) => `${b.day}, ${b.venue.short}, ${b.start}, ${b.minutes} min`;
// Equal shares to the penny: Splitwise's own rule (the first players take the odd pennies).
export function equalShares(pricePence, n) {
  const base = Math.floor(pricePence / n);
  return Array.from({ length: n }, (_, i) => base + (i < pricePence - base * n ? 1 : 0));
}
// First names for the text; two players with one first name get an initial each ("Sam A", "Sam B").
export function firstNames(names) {
  const first = names.map((n) => String(n).trim().split(/\s+/)[0]);
  return names.map((n, i) => {
    const parts = String(n).trim().split(/\s+/);
    const clash = first.filter((f) => f === first[i]).length > 1;
    return clash && parts.length > 1 ? `${first[i]} ${parts[parts.length - 1][0]}` : first[i];
  });
}
export function textFor(b, names, sharePence) {
  return `Padel booked: ${b.day} at ${b.venue.short} (${b.venue.label}), ${b.start} for ${b.minutes} min. `
    + `Playing: ${firstNames(names).join(', ')}. Your share is £${money(sharePence)} and it's in Splitwise to settle up. Kev`;
}
// An entry already in the group for a booking's day. The date is the match, never the time (Kevin's own
// entries say it loosely, or not at all); a day with two bookings is told apart by which entry each one is
// already on (otherEntries, below): the robot's own description, or the day and month written any usual
// way ("Tues 3rd Nov @ 19:30 (90mins)", "Nov 3rd", "3rd of Nov", "3Nov", "3 November"), on an entry dated
// within 45 days of the game (last year's "3 Nov" is not this year's). checkEntry then decides
// whether that entry agrees with the booking.
// Each month as people spell it, and nothing longer: "mar" must not find "market", nor "may" "maybe".
const MONTHS = ['jan(uary)?', 'feb(ruary)?', 'mar(ch)?', 'apr(il)?', 'may', 'june?', 'july?', 'aug(ust)?', 'sep(t|tember)?', 'oct(ober)?', 'nov(ember)?', 'dec(ember)?'];
export function sameBooking(expense, b) {
  if (!expense || expense.deleted_at) return false;
  const when = Date.parse(expense.date || expense.created_at || '');
  if (Number.isFinite(when) && Math.abs(when - Date.parse(`${b.date}T12:00:00Z`)) > 45 * 86400000) return false;
  const d = String(expense.description || '');
  if (d === description(b)) return true;
  const day = Number(b.date.slice(8, 10));
  const mon = `(${MONTHS[Number(b.date.slice(5, 7)) - 1]})`;
  const th = '(st|nd|rd|th)?';
  return new RegExp(`\\b0?${day}${th}(\\s+of)?\\s*${mon}\\b|\\b${mon}\\.?\\s*0?${day}${th}\\b`, 'i').test(d);
}
// "(£4.94/person)" under the amount: the form has taken THIS amount for THESE players (a dropped
// keystroke, 3.60 for 34.60, shows a different share). Splitwise's rounding is not documented, so
// the share rounded down and rounded to the nearest penny both count.
export function perPersonShown(pricePence, players) {
  const shares = [...new Set([Math.floor(pricePence / players), Math.round(pricePence / players)])].map((p) => money(p).replace('.', '\\.'));
  return `text=/\\(£(${shares.join('|')})\\/person\\)/`;
}
// The Splitwise form, as agent-browser plan steps. Everyone in the group who is not playing is
// unticked under "equally", by the Splitwise id on his or her row; the players stay ticked.
export function buildPlan(b, groupId, memberIds, playerIds) {
  const desc = description(b);
  const out = memberIds.filter((id) => !playerIds.includes(id));
  return {
    host: 'secure.splitwise.com',
    steps: [
      { do: 'goto', url: `${SW}/#/groups/${groupId}` },
      { do: 'wait', for: 'text=Add an expense' },
      { do: 'click', selector: 'text=Add an expense' },
      { do: 'wait', for: 'input.description' },
      // Splitwise counts the amount only from keystrokes: a plain fill showed £34.60 but
      // "£0.00/person" (5 Nov 2026, 06:00: Save refused, nothing saved). So it settles, the amount
      // is typed key by key...
      { do: 'wait', ms: 1500 },
      { do: 'fill', selector: 'input.description', value: desc },
      { do: 'fill', selector: "input[placeholder='0.00']", value: money(b.pricePence), typed: true },
      { do: 'click', selector: 'text=equally' },
      { do: 'wait', for: '.split_method.equal .person' },
      ...out.map((id) => ({ do: 'click', selector: `.split_method.equal .person[data-id='${id}'] input.share` })),
      // ...and Save is pressed only once the form shows a real share per person.
      { do: 'wait', for: perPersonShown(b.pricePence, playerIds.length), ms: 15000 },
      { do: 'submit', selector: "button.submit:has-text('Save')" },
    ],
    confirm: { selector: `text="${desc}"`, timeoutMs: 20000 },
  };
}
// The day's OTHER bookings (Kevin, 30 Dec 2026): the finished ones the Worker names, each with the entry it
// is on, and those on the robot's own list, with theirs once one is recorded (mark keeps the note).
export const othersOnDay = (b, bookings = []) => [...(b.otherEntries || []),
  ...bookings.filter((o) => o.slot !== b.slot && o.date === b.date).map((o) => ({ id: o.splitwise.state === 'done' ? splitwiseEntryId(o.splitwise.note) : null,
    slot: o.slot, start: o.start, minutes: o.minutes, players: o.players.map((p) => p.id), booking: o }))];
const hourOf = (slot) => slot.slice(-2);
const robotHour = (e, b) => (new RegExp(`^${b.day}, .+, (\\d\\d):\\d\\d, \\d+ min$`).exec(String(e.description || '')) || [])[1] || null;
// The entries in the group for a booking: the robot's own and any Kevin added himself. More than one is a
// mess for Kevin to sort out, never a reason to add another. One the robot named for this booking's hour is
// always this booking's (a start moves only within its hour). One is another booking's when it is recorded on
// that one; or that one has none recorded, and either the robot named it for that one's hour or it agrees with
// that one in full (fits) and not with this one. A price or a time that merely differs is never the reason: that may be this booking's own entry
// from before Kevin changed it.
export const entriesFor = (expenses, b, others = [], fits = () => false) => (expenses || []).filter((e) => {
  if (!sameBooking(e, b)) return false;
  const hour = robotHour(e, b);
  if (hour === hourOf(b.slot)) return true;
  return !others.some((o) => (o.id && String(o.id) === String(e.id)) || (!o.id && hour && hour === hourOf(o.slot)) || (!o.id && o.booking && fits(o.booking, e) && !fits(b, e)));
});
// A booking already in Splitwise that overlaps this one and shares a player: nobody plays two games at once,
// so it is one game marked at two hours, and a second entry would charge them twice (review, 30 Dec 2026).
// In Splitwise means its recorded entry has not been deleted there (a court cancelled and booked again), or a
// live entry carries the robot's name for its hour (a save that was reported as failed).
const minuteOf = (t) => Number(String(t).slice(0, 2)) * 60 + Number(String(t).slice(3, 5));
export const sameGame = (b, others, expenses) => others.find((o) => ((o.id && !(expenses || []).some((e) => String(e.id) === String(o.id) && e.deleted_at))
    || (expenses || []).some((e) => sameBooking(e, b) && robotHour(e, b) === hourOf(o.slot)))
  && minuteOf(o.start) < minuteOf(b.start) + b.minutes && minuteOf(b.start) < minuteOf(o.start) + o.minutes
  && b.players.some((p) => o.players.includes(p.id))) || null;
// An entry checked against the booking: the total, exactly the players owing, and paid by Kevin.
export function checkEntry(e, b, kevinId, playerIds) {
  if (!e) return { ok: false, why: 'the entry is not in the group' };
  const cost = Math.round(Number(e.cost) * 100);
  if (cost !== b.pricePence) return { ok: false, why: `the entry says £${money(cost)}, not £${money(b.pricePence)}`, id: e.id };
  const owes = {};
  for (const u of e.users || []) { const o = Math.round(Number(u.owed_share) * 100); if (o > 0) owes[u.user_id ?? u.user?.id] = o; }
  const byNumber = (x, y) => x - y;
  const owing = Object.keys(owes).map(Number).sort(byNumber);
  if (JSON.stringify(owing) !== JSON.stringify([...playerIds].sort(byNumber))) return { ok: false, why: `${owing.length} people owe on the entry, not the ${playerIds.length} playing`, id: e.id };
  const payer = (e.users || []).find((u) => (u.user_id ?? u.user?.id) === kevinId);
  if (!payer || Math.round(Number(payer.paid_share) * 100) !== b.pricePence) return { ok: false, why: 'the entry is not paid by Kevin', id: e.id };
  return { ok: true, id: e.id, owes };
}
// The id each player owes under ON an entry: the saved one, or the one it replaced (splitwise_was)
// when the entry was made before the player's invite was accepted (review of PR #1022). With both or
// neither on the entry it is the saved id, and checkEntry fails safely for Kevin to look.
export function idsOnEntry(b, players, entry) {
  const onEntry = new Set(((entry && entry.users) || []).filter((u) => Math.round(Number(u.owed_share) * 100) > 0).map((u) => u.user_id ?? u.user?.id));
  const idOf = (row) => (row && row.splitwise_was != null && !onEntry.has(row.splitwise_id) && onEntry.has(row.splitwise_was) ? row.splitwise_was : row && row.splitwise_id);
  return { ids: b.players.map((p) => idOf(players.players[String(p.id)])), idOf };
}
const clock = (ms) => { const p = londonParts(ms); return `${p.hh}:${p.mm}`; };
export const textHours = (ms) => clock(ms) >= TEXT_FROM && clock(ms) < TEXT_UNTIL;
// A texts step starts by 21:00, so a normal run (a few players, under a minute each) ends well
// before 21:30; the 21:30 check before each text only bites if the Mac slept mid-run. The Splitwise
// step starts in the same window: its own notification reaches the players at once.
export const textStart = (ms) => textHours(ms) && clock(ms) < TEXT_LAST_START;
// The match has started, on the London clock: nobody is texted about it from then on (Kevin, 30 Nov
// 2026). A paid booking stays on the robot's list for a week, so one held up by a lapsed Splitwise
// sign-in would have texted "Padel booked" the morning after it was played. The Splitwise entry is
// still made: the money is owed whenever it is read. A start that cannot be read counts as the start
// of its day, so a text is never risked.
export const matchStarted = (b, ms) => {
  const start = /^([01]\d|2[0-3]):[0-5]\d$/.test(b.start || '') ? b.start : '00:00';
  return `${londonParts(ms).date} ${clock(ms)}` >= `${b.date} ${start}`;
};
export const TOO_LATE = 'not sent: the match had started';

// ── A new player's entry (Kevin, 6 Nov 2026) ──
// Kevin sets a new player up himself: the Padel WhatsApp group and his contacts, the app, and the
// Splitwise group. The first time that player is on a paid booking, the robot links the three: the
// name the app shows to one mobile in the WhatsApp group (by the name in Kevin's contacts, else the
// name the person gave WhatsApp) and to one member of the Splitwise group, and saves the entry. It
// links only when exactly one person fits and no other player's entry already has that person or
// number; anything else is a note naming the player and what to fix.
const words = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z'-]+/g, ' ').trim().split(' ').filter(Boolean);
export const fold = (s) => words(s).join(' ');
const digits10 = (n) => String(n || '').replace(/\D/g, '').slice(-10);
// "Lee" and "Leeroy", "Rich" and "Richie": one starts the other, three letters at least.
const firstFits = (a, b) => a === b || (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a)));
// The Splitwise member for these names, among members no other entry has. Most exact first: the full
// name; then the first name fits and the surname is the same, or Splitwise holds only its initial
// ("Sam F" for Sam Fox); then a member known by one name only ("Chris"), or the same first name and a
// surname one slip of the keyboard out ("Sam Foz"). A one-word name is
// used only when no name with a surname is known, so "Rich" never outranks "Richard Jones". Two at
// one level is never a guess.
const nameParts = (n) => { const w = words(n); return { full: w.join(' '), first: w[0] || '', last: w.length > 1 ? w[w.length - 1] : '' }; };
// One slip of the keyboard: a letter added, dropped or changed, or two letters swapped (Kevin, 19 Dec 2026:
// Splitwise held "Tim Pheadant" for Tim Pheasant, and his first booking stopped). Words of four letters or
// more only, so "Fox" never stands in for "Fix".
export function oneSlip(a, b) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.slice(i) === long.slice(i + 1);
}
const surnameFits = (s, n) => !!(s.last && n.last) && (s.last === n.last || (s.last.length === 1 && n.last.startsWith(s.last))) && firstFits(s.first, n.first);
// The same first name, and a surname one slip out. Only the surname: "Dean Jones" and "Sean Jones" are
// two people (review, 19 Dec 2026).
const slipFits = (s, n) => !!(s.last && n.last) && s.first === n.first && oneSlip(s.last, n.last);
// fullOnly: the full name and nothing looser, for a player whose saved id has left the group (review of
// PR #1022): a "Chris L" who joined later must never inherit a "Chris Long" who left.
// rivals: the names of every other player on the app's list. The slip level needs it, and is never used
// without it: Kevin adds a player to Splitwise only after their first game (19 Dec 2026), so at a new
// player's first booking the right member is often missing, and a member one slip out who fits another
// player on the list ("James Ball" for James Bell) is that other player, never this one.
export function matchSplitwise(names, members, taken = new Set(), { fullOnly = false, rivals = null } = {}) {
  const free = (members || []).filter((m) => m && m.id && !taken.has(m.id));
  let want = [...new Set(names.map(fold).filter(Boolean))].map(nameParts);
  if (want.some((n) => n.last)) want = want.filter((n) => n.last);
  if (fullOnly && !want.some((n) => n.last)) return { why: 'not in the Splitwise group under that name' };   // "Gil" alone is no full name
  // Any other player whose surname is the member's, one slip from it, or its initial: that member may be
  // theirs ("Tom Hill" for a member "Thomas Hill"), so it is never linked on a slip (review, 19 Dec 2026).
  // A player known by a first name only, or a surname initial, may own it too ("Tom" or "Tom H" for "Tom Hill").
  const rivalFits = (s) => rivals.map(nameParts).some((r) => s.full === r.full
    || (!r.last && firstFits(r.first, s.first))
    || (r.last.length === 1 && s.last.startsWith(r.last) && firstFits(r.first, s.first))
    || (r.last && (r.last === s.last || oneSlip(r.last, s.last) || (s.last.length === 1 && r.last.startsWith(s.last)))));
  // A member known by one name only, when another player on the list has that first name, is no surer.
  const oneNameFits = (s, n) => !s.last && s.first === n.first && !(rivals && rivals.map(nameParts).some((r) => firstFits(r.first, s.first)));
  const levels = [
    (s, n) => s.full === n.full,
    surnameFits,
    // A member known by one name only, or one slip out that no other player fits as well: one level, so
    // neither outranks the other and two at once is never a guess ("Chris" and "Chris Lang" for Chris Long).
    (s, n) => oneNameFits(s, n) || (rivals != null && slipFits(s, n) && !rivalFits(s)),
  ].slice(0, fullOnly ? 1 : undefined);
  for (const fits of levels) {
    const hit = free.filter((m) => want.some((n) => fits(nameParts(`${m.first_name || ''} ${m.last_name || ''}`), n)));
    if (hit.length === 1) return { id: hit[0].id, as: `${hit[0].first_name || ''} ${hit[0].last_name || ''}`.trim() };
    if (hit.length > 1) return { why: `${hit.length} people in the Splitwise group could be them` };
  }
  return { why: 'not in the Splitwise group under that name' };
}
// The mobile for these names among the Padel WhatsApp group's current members (scripts/padel-delivery.py
// writes them), by the name in Kevin's contacts, else the name the person gave WhatsApp; one number,
// nobody else's. The contact name returned is that number's own. Last (Kevin, 30 Dec 2026), a contact saved
// under a short first name ("Rich Jones" for Richard Jones), only when the person's own WhatsApp name begins
// with the full name ("Richard Jones Ltd"), so two sources say who it is, and only when no other player on the
// app's list (rivals; none given, no such match) could be them: the same surname, a WhatsApp name that begins
// with that player's name, or a first name (and initial) that fits. That contact name is never returned: it is
// looser than the full name, and the Splitwise match would use it (review, 30 Dec 2026).
export function matchPhone(names, members, taken = new Set(), { rivals = null } = {}) {
  const want = names.map(fold).filter(Boolean);
  const by = (pick) => (members || []).filter((m) => pick(m).some((x) => want.includes(fold(x))));
  let hit = by((m) => m.contact || []);
  if (!hit.length) hit = by((m) => [m.pushname]);
  let short = false;
  if (!hit.length && rivals) {
    const list = rivals.map(nameParts).filter((r) => r.full);
    const could = (r, n, push) => r.last === n.last || `${push} `.startsWith(`${r.full} `)
      || ((!r.last || (r.last.length === 1 && n.last.startsWith(r.last))) && firstFits(r.first, n.first));
    hit = (members || []).filter((m) => names.map(nameParts).some((n) => n.last && fold(m.pushname).startsWith(`${n.full} `)
      && (m.contact || []).some((c) => { const p = nameParts(c); return p.last === n.last && firstFits(p.first, n.first); })
      && !list.some((r) => could(r, n, fold(m.pushname)))));
    short = hit.length > 0;
  }
  const phones = [...new Set(hit.flatMap((m) => m.phones || []))].filter((ph) => !taken.has(digits10(ph)));
  if (phones.length === 1) {
    const own = hit.filter((m) => (m.phones || []).includes(phones[0]));
    const contact = short ? null : own.flatMap((m) => m.contact || [])[0] || null;
    // The note says where the number came from, never a contact name: /api/state is public.
    return { phone: phones[0], contact, as: own.some((m) => (m.contact || []).some((x) => want.includes(fold(x)))) ? 'mobile from your contacts' : 'mobile from their WhatsApp name' };
  }
  if (phones.length > 1) return { why: `${phones.length} mobiles in the Padel WhatsApp group fit that name` };
  if (!hit.length) return { why: 'not in the Padel WhatsApp group under that name' };
  // WhatsApp gives no number for a member Kevin has not saved as a contact: that is no clash with another
  // player, and saying so sent him looking for one (2 Jan 2027).
  return { why: hit.some((m) => (m.phones || []).length) ? 'their mobile is already on another player' : 'no mobile for them in your contacts' };
}
// What a player's entry is missing that the robot can find: the mobile (when the WhatsApp list is
// given) and the Splitwise member (when the group's members are given). Never touches Kevin's own
// entry, and changes nothing that is there, with one exception: a saved Splitwise id that is no longer
// in the group. Accepting a Splitwise invite gives the person a NEW id (Gareth, 20 Nov 2026: the old
// one failed his 22 Nov booking), so that player is matched again, by the full name only (someone
// who left must never pass to a newcomer with a similar name), and the old id is kept as
// splitwise_was. Only when the group read includes Kevin's own id: a broken read must never make
// every saved id look stale.
export function linkPlayer(p, players, { members = null, whatsapp = null, today = new Date().toISOString().slice(0, 10), roster = null } = {}) {
  const id = String(p.id);
  const row = players.players[id] || {};
  if (row.self) return { add: {}, problems: [] };
  const others = Object.entries(players.players).filter(([k]) => k !== id).map(([, r]) => r || {});
  const add = {};
  const problems = [];
  const rivals = roster ? roster.filter((r) => r && r.id !== p.id).map((r) => r.name).filter(Boolean) : null;
  let contact = row.contact || null;
  if (!(row.phones || []).length) {
    if (!whatsapp) problems.push('couldn\'t read the Padel WhatsApp group');
    else {
      const m = matchPhone([p.name], whatsapp, new Set(others.flatMap((r) => (r.phones || []).map(digits10))), { rivals });
      if (m.phone) { add.phones = [m.phone]; add.mobile_as = m.as; contact = contact || m.contact; } else problems.push(m.why);
    }
  }
  const selfSw = (Object.values(players.players).find((r) => r && r.self) || {}).splitwise_id;
  const inGroup = (sid) => (members || []).some((m) => m && m.id === sid);
  const stale = !!(row.splitwise_id && selfSw && inGroup(selfSw) && !inGroup(row.splitwise_id));
  if ((!row.splitwise_id && members) || stale) {
    const m = matchSplitwise([p.name, contact].filter(Boolean), members, new Set(others.map((r) => r.splitwise_id).filter(Boolean)), { fullOnly: stale, rivals });
    if (m.id) { add.splitwise_id = m.id; add.splitwise_as = m.as; if (stale) add.splitwise_was = row.splitwise_id; }
    else problems.push(stale ? `their Splitwise id is no longer in the group, and ${m.why.startsWith('not in') ? 'nobody in it has their full name' : m.why}` : m.why);
  }
  if (!Object.keys(add).length) return { add, problems };
  if (!players.players[id]) add.page_name = p.nick || p.name;
  if (!row.contact && contact) add.contact = contact;
  add.linked_at = today;                                              // robot-made: shown to Kevin for a week from the latest link (newNote)
  return { add, problems };
}
// "Sam Fox: not in the Splitwise group under that name" for each player, in one short note.
export const whoNote = (list) => list.map(({ name, why }) => `${name}: ${why}`).join('; ');
// The Worker keeps 200 characters of a note: past that, the names and one plain fix.
export const NOTE_MAX = 200;
export const fitNote = (note, list) => (note.length <= NOTE_MAX ? note
  : `Can't link ${list.map((x) => x.name).join(', ')}: check each is in the Splitwise group and the Padel WhatsApp group under the app's name, then Retry`.slice(0, NOTE_MAX));
// A player only adding them to the Splitwise group (or fixing their name there) would put right: never two
// people who fit, nor an entry the robot could not save, nor a player with no reason given (review, 19 Dec 2026).
export const fixedByAdding = (why) => /not in the Splitwise group|no longer in the group/.test(why) && !/could be them|could not be saved/.test(why);
// A booking held only because a player is not in the Splitwise group yet (Kevin, 19 Dec 2026: "I'll only add
// them to Splitwise when they've actually participated in a session"), so fixedByAdding. The note starts with WAITING_MARK,
// so the 200-character cut never loses it: the robot looks again every run and carries on by itself once
// every player links, and the Worker lets it (resume). Kevin's part is adding the player, never a Retry.
export const waitingNote = (list) => `${WAITING_MARK}. ${(() => {
  const long = `${whoNote(list)}. Add or fix them there and the robot carries on by itself`;
  return long.length <= NOTE_MAX - WAITING_MARK.length - 2 ? long
    : `Can't link ${list.map((x) => x.name).join(', ')}: add or fix each there and the robot carries on by itself`;
})()}`.slice(0, NOTE_MAX);
// Who on the booking cannot be put on a Splitwise entry, and why: never linked (with everything the robot
// could not find for that player, so one fix covers both), or linked but no longer in the group.
export const notInSplitwise = (b, players, memberIds, unlinked = []) => b.players
  .map((p) => ({ p, id: players.players[String(p.id)] && players.players[String(p.id)].splitwise_id }))
  .filter(({ id }) => !id || !memberIds.includes(id))
  .map(({ p, id }) => ({ name: p.name || `player ${p.id}`, why: id ? 'not in the Splitwise group' : (unlinked.find((u) => u.id === p.id) || {}).why || 'no entry' }));
// For a week after the robot made a player's entry, every note on that player's bookings says what
// it matched, so Kevin can see it is the right person: "; new: Sam Fox = Splitwise Sam Fox, contact
// Sam Fox". Read from the entry itself, so a link made in an earlier run is shown too.
export const NEW_FOR_MS = 7 * 86400000;
export function newNote(b, players, nowMs, room = NOTE_MAX) {
  const list = b.players.map((p) => ({ p, r: players.players[String(p.id)] || {} }))
    .filter(({ r }) => r.linked_at && nowMs - Date.parse(r.linked_at) <= NEW_FOR_MS)
    .map(({ p, r }) => `${p.name} = ${r.splitwise_as ? `Splitwise ${r.splitwise_as}` : r.splitwise_id ? 'Splitwise set by you' : 'no Splitwise yet'}, ${r.mobile_as || ((r.phones || []).length ? 'mobile set by you' : 'no mobile yet')}`);
  return list.length ? `; new: ${list.join('; ')}`.slice(0, Math.max(0, room)) : '';
}
const withNew = (note, b, players, nowMs) => `${note}${newNote(b, players, nowMs, NOTE_MAX - note.length)}`;
// The job log's line for what the robot saved: counts and kinds only, never a name or a number.
export const linkedLine = (add) => (add.splitwise_was != null
  ? 'padel-paid: updated a player\'s Splitwise id (their old one left the group)'
  : `padel-paid: linked a new player's ${Object.keys(add).filter((k) => k === 'phones' || k === 'splitwise_id').join(' and ') || 'entry'}`);

// ── The setup check (Kevin, 27 Nov 2026: "how do we add new players ... so that it doesn't cock up") ──
// Per player on the app's list, what a booking would still be missing: ready, missing (what to fix,
// in the words linkPlayer uses), or unchecked (a list the robot could not read). Kevin's own entry is
// always ready. A one-word name is flagged only while the robot definitely cannot link that player.
export const SETUP_NOTES_MAX = 4;
export function setupStatus(p, players, { members = null, whatsapp = null, membersWhy = 'the Splitwise group was not read', roster = null } = {}) {
  const row = players.players[String(p.id)] || {};
  if (row.self) return { state: 'ready', notes: [] };
  const missing = [];
  const unchecked = [];
  const info = [];
  const { problems } = linkPlayer(p, players, { members, whatsapp, roster });
  for (const why of problems) (why === 'couldn\'t read the Padel WhatsApp group' ? unchecked : missing).push(why);
  if (missing.length && words(p.name).length < 2) missing.unshift('only one name here: add their surname');
  if (!members) unchecked.push(`Splitwise not checked: ${membersWhy}`);
  else if (row.splitwise_id && (members.find((m) => m && m.id === row.splitwise_id) || {}).registration_status === 'invited') {
    info.push('invited to Splitwise, not joined yet');           // fine: when they join, the robot follows the new id
  }
  const state = missing.length ? 'missing' : unchecked.length ? 'unchecked' : 'ready';
  return { state, notes: [...missing, ...unchecked, ...info].slice(0, SETUP_NOTES_MAX).map((n) => n.slice(0, 120)) };
}
// Runs the check when the list or a name has changed since the last one, once a day, and hourly while
// a list could not be read, a save failed, or (for 48 hours after the list changed) anyone is missing
// something: Kevin may fix it in WhatsApp or Splitwise, which the list does not show. It reads the Splitwise group once and posts every player's status to
// the Worker for Kevin's People screen. It saves only to a player who already has an entry (a stale id,
// a missing piece): a new player's entry is still made at the first paid booking, the one Kevin vetted,
// so a name anyone types on the open page never takes a real player's Splitwise id (review of PR
// #1022). Returns problems for the job log: a Worker that does not answer, or an entry that cannot be
// saved (that player reads missing, and the next try is in an hour). A player missing something is
// Kevin's to see on the page, not a job failure.
export async function setupRun({ fetchImpl, headers, ab, players, whatsapp, save, now, log, file = SETUP_FILE }) {
  if (!players || !players.players || !players.splitwise_group) return [`setup check: no players file at ${PLAYERS_FILE}`];
  const r = await fetchImpl(SETUP_URL, { headers, signal: AbortSignal.timeout(20000) }).catch(() => null);
  if (!r || r.status !== 200) return [`setup check: the Worker answered ${r ? r.status : 'nothing'}`];
  // everyone: the whole list, removed players too, for the guard on a name one slip out. An older Worker
  // sends none, and then the setup check never links on a slip (review, 19 Dec 2026).
  const { people = [], everyone = null } = await r.json().catch(() => ({}));
  if (!people.length) return [];
  const sig = people.map((p) => `${p.id}:${p.name}`).join('|');
  let last = {};
  try { last = JSON.parse(readFileSync(file, 'utf8')) || {}; } catch (e) { if (e.code !== 'ENOENT') log(`padel-paid: setup check: ${file} unreadable (${e.code || e.name}), checking again`); }
  const started = now();                                            // the run's time is when it started, so "hourly" is hourly
  if (sig === last.sig && started - (Number(last.at) || 0) < (last.retry ? SETUP_RETRY_MS : SETUP_EVERY_MS) - SETUP_SLACK_MS) return [];
  const changedAt = sig === last.sig && Number(last.changedAt) ? Number(last.changedAt) : started;
  const reply = await swJson(`${SW}/api/v3.0/get_group/${players.splitwise_group.id}`, ab);
  let members = Array.isArray(reply?.group?.members) ? reply.group.members : null;
  let membersWhy = signedOutOfSplitwise(reply) ? 'the robot is signed out of Splitwise' : 'the Splitwise group could not be read';
  const selfSw = (Object.values(players.players).find((x) => x && x.self) || {}).splitwise_id;
  if (members && selfSw && !members.some((m) => m && m.id === selfSw)) { members = null; membersWhy = 'the Splitwise group read did not include you'; }
  const wa = whatsapp();
  const today = new Date(now()).toISOString().slice(0, 10);
  const problems = [];
  const out = {};
  const counts = { ready: 0, missing: 0, unchecked: 0 };
  // Every save first, then every status: a later player's save can never take a member an earlier
  // player was already shown as ready with.
  const unsaved = new Set();
  for (const p of people) {
    const { add } = players.players[String(p.id)] ? linkPlayer(p, players, { members, whatsapp: wa, today, roster: everyone }) : { add: {} };
    if (!Object.keys(add).length) continue;
    try {
      players.players[String(p.id)] = { ...save(p.id, add) };
      log(linkedLine(add));
    } catch (e) {
      problems.push(`setup check: could not save player ${p.id}'s entry (${e.code || e.name})`);
      unsaved.add(p.id);
    }
  }
  // A player with no entry yet is checked against a copy in which each one found before claims what
  // was found, so two new names can never both read ready on one Splitwise member or one mobile.
  const view = structuredClone(players);
  for (const p of people) {
    if (unsaved.has(p.id)) out[p.id] = { state: 'missing', notes: ['found, but the entry could not be saved'] };
    else {
      out[p.id] = setupStatus(p, view, { members, whatsapp: wa, membersWhy, roster: everyone });
      // Not found only because a new name earlier on the list fits the same member: say that, not
      // "not in the group", which would be wrong advice ("Rich Jones" before "Richard Jones").
      const notIn = out[p.id].notes.indexOf('not in the Splitwise group under that name');
      if (notIn >= 0 && !players.players[String(p.id)] && linkPlayer(p, players, { members, whatsapp: wa, roster: everyone }).add.splitwise_id) {
        out[p.id].notes[notIn] = 'another new name on the list fits the same Splitwise member: check both names';
      }
      if (!view.players[String(p.id)]) {
        const { add } = linkPlayer(p, view, { members, whatsapp: wa, today, roster: everyone });
        if (Object.keys(add).length) view.players[String(p.id)] = { ...add };
      }
    }
    counts[out[p.id].state] += 1;
  }
  const post = await fetchImpl(SETUP_URL, { method: 'POST', headers, body: JSON.stringify({ people: out }), signal: AbortSignal.timeout(20000) }).catch(() => null);
  if (!post || post.status !== 200) return [...problems, `setup check: the Worker answered ${post ? post.status : 'nothing'} to the results`];
  // Hourly while something could not be checked or saved, and while anyone is missing something in
  // the 48 hours after the list last changed (Kevin is setting someone up); daily after that, so a
  // guest who is never set up does not keep the robot's browser busy for ever.
  const retry = counts.unchecked > 0 || unsaved.size > 0 || (counts.missing > 0 && started - changedAt < SETUP_FRESH_MS);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify({ at: started, sig, changedAt, retry }), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  } catch (e) {
    problems.push(`setup check: could not record the run (${e.code || e.name})`);
  }
  log(`padel-paid: setup check: ${counts.ready} ready, ${counts.missing} missing something, ${counts.unchecked} not fully checked`);
  return problems;
}

// ── The outside world, behind small functions the tests replace ──
const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  execFile(cmd, args, { maxBuffer: 20 * 1024 * 1024, timeout: opts.timeout || 240000 }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
  });
});
const AB = join(HERE, 'agent-browser.js');
export async function browser(args) { return run(process.execPath, [AB, ...args]); }
// A JSON page read through the robot's signed-in Splitwise session (agent-browser read).
export async function swJson(url, ab = browser) {
  const r = await ab(['read', '--url', url, '--max-text', '400000']);
  if (r.code !== 0) return null;
  try {
    const text = JSON.parse(r.stdout).text || '';
    const m = text.match(/\{[\s\S]*\}/);
    return m ? JSON.parse(m[0]) : null;
  } catch { return null; }
}
const OSA_SEND = [
  'on run argv',
  '  set theNumber to item 1 of argv',
  '  set theText to item 2 of argv',
  '  set theService to item 3 of argv',
  '  tell application "Messages"',
  '    if theService is "SMS" then',
  '      set svc to first account whose service type = SMS',
  '    else',
  '      set svc to first account whose service type = iMessage',
  '    end if',
  '    send theText to participant theNumber of svc',
  '  end tell',
  'end run',
];
export async function sendMessage(number, text, service) {
  const args = OSA_SEND.flatMap((l) => ['-e', l]).concat([number, text, service]);
  return run('/usr/bin/osascript', args, { timeout: 60000 });
}
// What happened to THE text sent to that number at sinceMs: the first one Messages holds from then
// (a later text, to the same person for another booking, is never mistaken for it). From the record
// padel-delivery.py wrote this run (node is refused chat.db itself); a record written before the
// text went says nothing yet.
export const DELIVERY_FILE = join(LOG_DIR, 'delivery.json');
const DELIVERY_FRESH_MS = 20 * 60 * 1000;
export async function deliveryOf(number, sinceMs, { file = DELIVERY_FILE, now = Date.now } = {}) {
  let rec;
  try { rec = JSON.parse(readFileSync(file, 'utf8')); } catch { return { known: false, readable: false }; }
  if (!rec || !(now() - rec.at <= DELIVERY_FRESH_MS)) return { known: false, readable: false };
  const list = (rec.numbers || {})[String(number).replace(/\D/g, '').slice(-10)];
  if (!list) return { known: false, readable: false };              // not a number the record covers
  if (rec.at < sinceMs) return { known: false, readable: true, stale: true };
  const m = list.filter((x) => x.at >= sinceMs)[0];
  if (!m) return { known: false, readable: true };
  return { known: true, readable: true, error: m.error, delivered: m.delivered, sent: m.sent, service: m.service };
}
// One text per person. iMessage first; SMS only when Messages' own record shows the iMessage failed,
// or osascript failed and Messages holds no such message at all. Anything else that is not a clear
// "sent" is unsure (ok: null): never sent again, and counted as not confirmed.
export async function texted(number, text, { send = sendMessage, delivery = deliveryOf, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, tooLate = () => false } = {}) {
  const t0 = now() - 2000;
  const first = await send(number, text, 'iMessage');
  if (/-1743|not authori[sz]ed/i.test(first.stderr || '')) return { ok: false, why: 'Messages needs permission on the Mac (Privacy, Automation)' };
  let d = { known: false, readable: false };
  for (let waited = 0; waited < DELIVERY_WAIT_MS; waited += 4000) {
    await sleep(4000);
    d = await delivery(number, t0);
    if (d.stale) break;                                              // written before this text: the next run checks it
    if (d.known && d.error) break;                                   // iMessage refused: send it as a text
    if (d.known && (d.delivered || d.sent)) return { ok: true, via: 'iMessage' };
  }
  const refused = (d.known && d.error) || (first.code !== 0 && d.readable && !d.known && !d.stale);
  if (!refused) {
    return { ok: null, via: first.code !== 0 ? 'iMessage (Messages did not answer)' : d.stale ? 'iMessage (checked on the next run)' : d.readable ? 'iMessage (not yet delivered)' : 'iMessage (delivery not readable)' };
  }
  // The wait above is up to 20 seconds, and the match can start inside it: no SMS copy then.
  if (tooLate()) return { ok: false, late: true, why: TOO_LATE };
  const sms = await send(number, text, 'SMS');
  return sms.code === 0 ? { ok: true, via: 'SMS' } : { ok: false, why: 'Messages refused both iMessage and SMS' };
}

// ── The run ──
function readKey() { try { return readFileSync(KEY_FILE, 'utf8').trim(); } catch { return ''; } }
function readPlayers() { try { return JSON.parse(readFileSync(PLAYERS_FILE, 'utf8')); } catch { return null; } }
// The Padel WhatsApp group as padel-delivery.py last wrote it (names and mobiles), or null.
export const WHATSAPP_FILE = join(LOG_DIR, 'whatsapp.json');
// A list older than a day is not used: padel-delivery.py rewrites it every run, so an old one means
// that read is failing (the job says so), and a member who left since may still be on it.
export const WHATSAPP_FRESH_MS = 24 * 3600 * 1000;
export function readWhatsapp(file = WHATSAPP_FILE, now = Date.now) {
  try {
    const r = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(r.members) && r.members.length && now() - r.at <= WHATSAPP_FRESH_MS ? r.members : null;
  } catch { return null; }
}
// The venues' booking emails as scripts/padel-emails.py read them this run: an older list means that
// script has stopped, so nothing is used rather than an old view.
export function readEmails(file = EMAILS_FILE, now = Date.now) {
  try {
    const r = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(r.bookings) && now() - r.at <= EMAILS_FRESH_MS ? r.bookings : null;
  } catch { return null; }
}
// Each booking email the robot has carried out, by Gmail id, so an email is acted on once: an hour
// Kevin un-marks is never marked again from the same email. Written whole and private.
export function makeEmailLedger(file = EMAILS_DONE_FILE) {
  const read = () => {
    try { return JSON.parse(readFileSync(file, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return {}; throw e; }     // unreadable: stop, never act twice
  };
  return {
    read,
    add(id, row) {
      const cur = read();
      cur[id] = row;
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(cur), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
    },
  };
}
// One booking email: the Worker marks the hour booked (if nobody has) and, with a price and none yet,
// pays it with the players the app has for that hour. A 400 (the hour is outside the page's window, or
// a value it refuses) is recorded so it is not sent again, and fails the run once so it is seen. Any
// other answer (404 from a Worker without the route, no such person, a 5xx, no answer) is tried again
// next run. An hour already marked at another venue is recorded and reported: Kevin's court there is
// not on the page.
export async function emailStep(emails, { fetchImpl, headers, kevinId, ledger, now }) {
  const done = ledger.read();
  const today = londonDates(now())[0];
  const counts = { marked: 0, paid: 0, refused: 0 };
  const problems = [];
  const paidSlots = new Set();                                      // held this run even if the ledger write fails
  // A ledger line that cannot be written is reported, never fatal: the Worker's answer still counts.
  const record = (id, slot, row) => { try { ledger.add(id, row); } catch (err) { problems.push(`${slot}: the booking email could not be recorded (${err.code || err.name})`); } };
  for (const e of emails) {
    if (done[e.id] || !e.date || e.date < today) continue;
    const slot = `${e.date}|${e.start.slice(0, 2)}`;
    const body = { slot, venue: e.venue, start: e.start, minutes: e.minutes, person_id: kevinId, price_pence: e.price_pence ?? null };
    const r = await fetchImpl(BOOKING_URL, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) }).catch(() => null);
    if (!r) { problems.push(`${slot}: the Worker did not answer the booking email`); continue; }
    const j = await r.json().catch(() => ({}));
    if (r.status === 200) {
      if (j.paid) paidSlots.add(slot);
      record(e.id, slot, { slot, at: now(), booked: !!j.booked, paid: !!j.paid, ...(j.venue && j.venue !== e.venue ? { other_venue: j.venue } : {}) });
      if (j.booked) counts.marked += 1;
      if (j.paid) counts.paid += 1;
      if (j.venue && j.venue !== e.venue) problems.push(`${slot}: the booking email is for ${e.venue}, but that hour is marked at ${j.venue}`);
    } else if (r.status === 400) {
      const why = String(j.error || r.status).slice(0, 80);
      record(e.id, slot, { slot, at: now(), refused: why });
      counts.refused += 1;
      problems.push(`${slot}: the Worker refused the booking email (${why})`);
    } else {
      problems.push(`${slot}: the Worker answered ${r.status} to the booking email`);
    }
  }
  return { counts, problems, paidSlots };
}
// A booking the robot paid from an email waits EMAIL_HOLD_MS before Splitwise and the texts, so Kevin
// can Change the players the app ticked.
export const heldByEmail = (slot, done, nowMs) => Object.values(done).some((r) => r.slot === slot && r.paid && nowMs - r.at < EMAIL_HOLD_MS);
// Adds what the robot found to one player's entry in the private file: read fresh from disk, only
// fields that are missing, written whole (a temp file, then renamed) and private. The one overwrite is
// a stale Splitwise id (linkPlayer's splitwise_was), and only while the file still holds that same id:
// an id Kevin corrected in the meantime is never replaced.
export function saveLink(id, add, file = PLAYERS_FILE) {
  const cur = JSON.parse(readFileSync(file, 'utf8'));
  const row = cur.players[String(id)] || (cur.players[String(id)] = {});
  const replacing = add.splitwise_was != null && row.splitwise_id === add.splitwise_was;
  const missing = (k) => row[k] == null || (Array.isArray(row[k]) && !row[k].length) || (replacing && k === 'splitwise_id');
  const paired = { splitwise_as: 'splitwise_id', splitwise_was: 'splitwise_id', mobile_as: 'phones' };   // only alongside the value it describes
  const wrote = new Set(Object.keys(add).filter((k) => !paired[k] && k !== 'linked_at' && missing(k)));
  for (const [k, v] of Object.entries(add)) {
    if (k === 'linked_at' ? wrote.size : paired[k] ? wrote.has(paired[k]) : wrote.has(k)) row[k] = v;
  }
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(cur, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return row;
}
// The texts ledger. A line goes in BEFORE each send and another after it. A person's last line
// decides: sent (ok true) or unsure ("sending", ok null) is never sent again; only a send Messages
// refused (ok false) may go again.
export function makeLedger(file = join(LOG_DIR, 'texts.jsonl')) {
  const rows = () => {
    try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
    catch (e) { if (e.code === 'ENOENT') return []; throw e; }      // unreadable: stop, never guess
  };
  return {
    last: (slot, person) => rows().filter((r) => r.slot === slot && r.person === person).pop() || null,
    add: (row) => { mkdirSync(dirname(file), { recursive: true }); appendFileSync(file, `${JSON.stringify(row)}\n`); },
  };
}

// The monthly awards text (Kevin, 28 Nov 2026). Returns problems for the log, never names or numbers.
const londonDay = (ms) => Number(londonParts(ms).date.slice(8, 10));
export const awardsDue = (ms) => { const d = londonDay(ms); const c = clock(ms); return d >= AWARDS_FIRST_DAY && d <= AWARDS_LAST_DAY && c >= AWARDS_FROM && c < AWARDS_UNTIL; };
export async function awardsStep({ fetchImpl, headers, players, textOne, ledger, now, log, delivery = deliveryOf, sendSms = (number, text) => sendMessage(number, text, 'SMS') }) {
  const day = londonDay(now());
  if (day < AWARDS_FIRST_DAY || day > AWARDS_LAST_DAY + 1 || !textHours(now())) return [];   // a follow-up may fall on the day after
  const month = monthBefore(londonParts(now()).date.slice(0, 7));
  const slot = `awards-${month}`;
  if (!players || !players.players) return [`awards: no players file at ${PLAYERS_FILE}`];
  const problems = [];
  const line = (person, extra) => ledger.add({ at: new Date(now()).toISOString(), slot, person, ...extra });
  // First, each text an earlier run could not confirm, decided once as the booking texts' are.
  let bySms = 0;
  for (const [id, info] of Object.entries(players.players)) {
    const person = Number(id);
    const last = ledger.last(slot, person);
    if (!last || last.ok !== null || !last.text) continue;
    const number = ((info && info.phones) || [])[0];
    const d = number && last.sentAt ? await delivery(number, Date.parse(last.sentAt) - 2000) : { known: false, readable: false };
    if (d.known && d.delivered && !/did not answer/.test(last.via || '')) { line(person, { ok: true, via: 'iMessage (delivered)' }); continue; }
    if (!(d.known && d.error)) { line(person, { ok: true, via: 'iMessage (not confirmed)' }); continue; }
    line(person, { state: 'sending', via: 'SMS' });
    const r = await sendSms(number, last.text);
    line(person, { ok: r.code === 0, via: 'SMS (the iMessage failed; not confirmed)' });
    if (r.code === 0) bySms++; else problems.push(`awards for ${month}: Messages refused the SMS too`);
  }
  if (bySms) log(`padel-paid: awards for ${month}: ${bySms} sent again by SMS`);
  // Then the texts not sent yet, only inside the awards days and hours.
  if (!awardsDue(now())) return [...new Set(problems)];
  const r = await fetchImpl(AWARDS_URL, { headers, signal: AbortSignal.timeout(20000) }).catch(() => null);
  if (!r || r.status !== 200) return [...new Set([...problems, `awards: the Worker answered ${r ? r.status : 'nothing'}`])];
  const reply = await r.json();
  if (reply.month !== month) return [...new Set([...problems, `awards: the Worker named ${reply.month}, not ${month}`])];
  if (!reply.text) return [...new Set(problems)];                   // every board empty: nobody is texted
  const onList = new Set((reply.people || []).map(Number));
  let sent = 0;
  let tried = 0;
  for (const [id, info] of Object.entries(players.players)) {
    const person = Number(id);
    if (info.self || !onList.has(person)) continue;
    const number = (info.phones || [])[0];
    if (!number) continue;
    // Once a month per person: a refused text is reported, never tried again, so a number Messages cannot
    // reach is never sent a text (or a queued SMS) every 15 minutes for three days. The one exception is
    // Messages without permission on the Mac, which sends nothing at all: that person waits for a run
    // after the permission is back (retry on the line).
    const last = ledger.last(slot, person);
    if (last && !(last.ok === false && last.retry)) continue;
    if (tried >= AWARDS_PER_RUN || !awardsDue(now())) break;          // the rest go next run
    tried++;
    const sentAt = new Date(now()).toISOString();
    line(person, { state: 'sending' });
    const res = await textOne(number, reply.text);
    // An unsure line keeps the words and the moment it went, for the follow-up above on a later run.
    const noPermission = res.ok === false && /permission/i.test(res.why || '');
    line(person, { ok: res.ok, via: res.via || null, ...(res.ok === null ? { text: reply.text, sentAt } : {}), ...(noPermission ? { retry: true } : {}) });
    if (res.ok === false) {
      problems.push(`awards for ${month}: ${res.why || 'Messages did not send it'}`);
      if (noPermission) break;                                         // every other text would fail the same way
    } else sent++;
  }
  if (sent) log(`padel-paid: awards for ${month}: ${sent} sent`);
  return [...new Set(problems)];
}

export async function runOnce({ fetchImpl = globalThis.fetch, ab = browser, now = Date.now, log = (l) => process.stdout.write(`${l}\n`),
  key = readKey(), players = readPlayers(), textOne = texted, ledger = makeLedger(), logDir = LOG_DIR,
  delivery = deliveryOf, sendSms = (number, text) => sendMessage(number, text, 'SMS'), whatsapp = readWhatsapp, save = saveLink,
  emails = readEmails, emailLedger = makeEmailLedger(), setup = setupRun, awards = awardsStep } = {}) {
  if (!key) { log(`FAILED: padel-paid: no robot key at ${KEY_FILE}`); return 1; }
  const headers = { 'X-Robot-Key': key, 'Content-Type': 'application/json' };
  const problems = [];
  // The venues' booking emails first (8 Nov 2026): an hour booked by email is marked, and paid when the
  // email carries the price, before the paid list below is read.
  // A fault here (an unreadable ledger) is reported and the email work skipped: the bookings priced on
  // Kevin's phone below still go to Splitwise and the texts.
  let emailDone = {};
  let paidNow = new Set();
  try {
    const found = emails(EMAILS_FILE, now);
    if (found && found.length) {
      const kevinRow = players && players.players ? Object.entries(players.players).find(([, p]) => p.self) : null;
      if (!kevinRow) problems.push('booking emails: no row marked as Kevin in the players file');
      else {
        const r = await emailStep(found, { fetchImpl, headers, kevinId: Number(kevinRow[0]), ledger: emailLedger, now });
        paidNow = r.paidSlots;
        problems.push(...r.problems);
        if (r.counts.marked || r.counts.paid || r.counts.refused) log(`padel-paid: booking emails: ${r.counts.marked} marked booked, ${r.counts.paid} paid, ${r.counts.refused} refused`);
      }
    }
    emailDone = emailLedger.read();
  } catch (e) {
    problems.push(`booking emails skipped: ${e.code || e.name} reading ${EMAILS_DONE_FILE}`);
  }
  // The setup check next (27 Nov 2026), so a player it links today is ready for the bookings below.
  try {
    problems.push(...await setup({ fetchImpl, headers, ab, players, whatsapp, save, now, log }));
  } catch (e) {
    problems.push(`setup check stopped: ${e.code || e.name}`);
  }
  // The monthly awards text (28 Nov 2026), before the paid list: a run with no booking still sends it.
  try {
    problems.push(...await awards({ fetchImpl, headers, players, textOne, ledger, now, log, delivery, sendSms }));
  } catch (e) {
    problems.push(`awards stopped: ${e.code || e.name}`);
  }
  const get = await fetchImpl(PAID_URL, { headers, signal: AbortSignal.timeout(20000) }).catch(() => null);
  if (!get || get.status !== 200) { log(`FAILED: padel-paid: ${[...problems, `the Worker answered ${get ? get.status : 'nothing'}`].join('; ')}`); return 1; }
  // The app's whole list comes with the bookings (19 Dec 2026): a name one slip out links only when no
  // other player on it fits that Splitwise member as well. An older Worker sends none: no slip at all.
  const { bookings = [], people: roster = null } = await get.json();
  if (!bookings.length) {                                           // nothing paid and waiting: silent
    if (problems.length) { log(`FAILED: padel-paid: ${problems.join('; ')}`); return 1; }
    return 0;
  }
  if (!players || !players.players || !players.splitwise_group) { log(`FAILED: padel-paid: no players file at ${PLAYERS_FILE}`); return 1; }
  // A claim that does not win is normal (another run has it, or the booking changed). A done or
  // failed the Worker did not record is not: it is reported, and the claim goes stale for Kevin.
  const mark = async (b, step, state, note) => {
    const r = await fetchImpl(PAID_URL, { method: 'POST', headers, body: JSON.stringify({ slot: b.slot, step, state, note, paidAt: b.paidAt }), signal: AbortSignal.timeout(20000) }).catch(() => null);
    const ok = !!(r && r.status === 200 && (await r.json().catch(() => ({}))).changed);
    if (!ok && state !== 'claimed') problems.push(`${b.slot} ${step}: the Worker did not record ${state}`);
    // The entry this booking is now on, for another booking on the same day later in this run.
    if (step === 'splitwise' && state === 'done') b.splitwise = { state, at: new Date(now()).toISOString(), note };
    return ok;
  };
  // Each player on the booking with something missing: what the robot can find is saved, and what it
  // cannot is returned by name. A save that fails is a problem for the log, never a guess.
  const link = (b, members) => {
    const out = [];
    for (const p of b.players) {
      const { add, problems: why } = linkPlayer(p, players, { members, whatsapp: whatsapp(), today: new Date(now()).toISOString().slice(0, 10), roster });
      if (Object.keys(add).length) {
        try {
          players.players[String(p.id)] = { ...save(p.id, add) };
          log(linkedLine(add));
        } catch (e) {
          problems.push(`${b.slot}: could not save a new player's entry (${e.code || e.name})`);
          why.push('found, but the entry could not be saved');
        }
      }
      if (why.length) out.push({ id: p.id, name: p.name || `player ${p.id}`, why: why.join(', ') });
    }
    return out;
  };
  const kevin = Object.entries(players.players).find(([, p]) => p.self);
  const kevinSw = kevin ? kevin[1].splitwise_id : null;
  for (const b of bookings) {
    // A claim left behind by a run that stopped part-way: failed, so Kevin decides (check Splitwise, then Retry).
    let stale = false;
    for (const step of ['splitwise', 'texts']) {
      if (b[step].state === 'claimed' && now() - Date.parse(b[step].at) > (step === 'texts' ? STALE_TEXTS_MS : STALE_CLAIM_MS)) {
        await mark(b, step, 'failed', `the robot stopped part-way: check ${step === 'texts' ? 'Messages' : 'Splitwise'} before Retry`);
        problems.push(`${b.slot} ${step} was left part-way`);
        stale = true;
      }
    }
    if (stale) continue;
    // A Splitwise step held only because a player was not in the group yet (waitingNote): looked at again
    // every run, in the same hours as the step itself, and taken up by itself once every player links.
    // Nothing is written while it still waits: the note on the booking already says who.
    if (b.splitwise.state === 'failed' && String(b.splitwise.note || '').startsWith(WAITING_MARK)) {
      if (!textStart(now())) continue;
      const group = (await swJson(`${SW}/api/v3.0/get_group/${players.splitwise_group.id}`, ab))?.group;
      if (!group) { problems.push(`${b.slot} splitwise: could not read the Splitwise group to look for the missing player again`); continue; }
      const still = notInSplitwise(b, players, (group.members || []).map((m) => m.id), link(b, group.members || []));
      if (still.length && still.every((m) => fixedByAdding(m.why))) continue;
      // Everyone links now, or the reason changed to one adding them would not fix: the step runs again,
      // and either makes the entry or says what to fix, then Retry.
      if (!(await mark(b, 'splitwise', 'resume'))) continue;        // not recorded: mark has said so
      b.splitwise = { state: null, at: null, note: null };
    }
    // A step that failed only because the robot was signed out of Splitwise: taken up again by the robot
    // the first run Splitwise answers, in the same hours as the step itself.
    const parked = ['splitwise', 'texts'].find((s) => b[s].state === 'failed' && String(b[s].note || '').includes(SIGNED_OUT_MARK));
    if (parked) {
      if (!textStart(now())) continue;
      // Texts for a match that has started need no Splitwise: the step below settles them as not sent.
      const settle = parked === 'texts' && matchStarted(b, now());
      if (!settle && !(await swJson(`${SW}/api/v3.0/get_group/${players.splitwise_group.id}`, ab))?.group) {
        problems.push(`${b.slot} ${parked}: the robot is still signed out of Splitwise`);
        continue;
      }
      if (!(await mark(b, parked, 'resume'))) continue;             // not recorded: mark has said so
      b[parked] = { state: null, at: null, note: null };
    }
    if (b.splitwise.state === null) {
      if (!textStart(now())) continue;                              // Splitwise pings the players too: daytime only
      if (paidNow.has(b.slot) || heldByEmail(b.slot, emailDone, now())) continue;   // paid from an email: Kevin's half hour to Change the players
      const r = await splitwiseStep(b, { players, kevinSw, ab, mark, now, logDir, link, others: othersOnDay(b, bookings) });
      if (r) problems.push(`${b.slot} Splitwise: ${r}`);
    } else if (b.splitwise.state === 'done' && b.texts.state === null) {
      if (!textStart(now())) continue;                              // texts wait for the morning
      const r = await textsStep(b, { players, kevinSw, ab, mark, textOne, ledger, now, link, others: othersOnDay(b, bookings) });
      if (r) problems.push(`${b.slot} texts: ${r}`);
    } else if (b.splitwise.state === 'done' && b.texts.state === 'claimed') {
      if (!textHours(now())) continue;                              // an SMS copy waits for the morning too
      const r = await textsFollowUp(b, { players, mark, ledger, now, delivery, sendSms });
      if (r) problems.push(`${b.slot} texts: ${r}`);
    }
  }
  if (problems.length) { log(`FAILED: padel-paid: ${problems.join('; ')}`); return 1; }
  return 0;
}

// Splitwise's own answer once the robot's sign-in has lapsed, read 27 Nov 2026:
// {"error":"Invalid API Request: you are not logged in"}. That day a paid booking sat on "waiting" on
// Kevin's phone for seven hours while every run logged the failure where nobody looks. Only this answer
// fails the step, with what to do, on the booking itself; a browser that read nothing at all is a
// passing fault, left unclaimed and tried again next run. Once Splitwise answers again the robot takes
// the step up by itself (resume, below), so Kevin's sign-in is the whole of his part.
export const signedOutOfSplitwise = (reply) => /not logged in/i.test(JSON.stringify((reply && (reply.error || reply.errors)) || ''));
export const SIGNED_OUT_NOTE = `The robot is ${SIGNED_OUT_MARK}. Sign it in on the Mac (Robot sign-in, Splitwise) and it carries on by itself`;
async function signedOutStep(b, step, mark, note) {
  if (await mark(b, step, 'claimed')) await mark(b, step, 'failed', note);
  return 'the robot is signed out of Splitwise';
}

// Does an entry agree with a booking in full: the total, exactly its players owing, and paid by Kevin?
const agrees = (players, kevinSw) => (o, e) => checkEntry(e, o, kevinSw, idsOnEntry(o, players, e).ids).ok;

async function splitwiseStep(b, { players, kevinSw, ab, mark, now, logDir, link, others }) {
  const gid = players.splitwise_group.id;
  const reply = await swJson(`${SW}/api/v3.0/get_group/${gid}`, ab);
  const group = reply?.group;
  if (!group && signedOutOfSplitwise(reply)) return signedOutStep(b, 'splitwise', mark, SIGNED_OUT_NOTE);
  if (!group) return 'could not read the Splitwise group (is the robot still signed in?)';   // nothing claimed: tried again next run
  const members = (group.members || []).map((m) => m.id);
  const unlinked = link(b, group.members || []);                     // a new player's entry, found and saved
  const ids = b.players.map((p) => players.players[String(p.id)] && players.players[String(p.id)].splitwise_id);
  const missing = notInSplitwise(b, players, members, unlinked);
  if (missing.length || !kevinSw) {
    const note = !kevinSw ? 'your own entry has no Splitwise id'
      : missing.every((m) => fixedByAdding(m.why)) ? waitingNote(missing) : fitNote(`${whoNote(missing)}. Fix it, then Retry`, missing);
    if (await mark(b, 'splitwise', 'claimed')) await mark(b, 'splitwise', 'failed', note);
    return `${missing.length || 1} player(s) not linked to the Splitwise group`;
  }
  const recent = (await swJson(`${SW}/api/v3.0/get_expenses?group_id=${gid}&limit=40`, ab))?.expenses;
  if (!recent) return 'could not read the group\'s entries';
  if (!(await mark(b, 'splitwise', 'claimed'))) return null;          // someone else has it, or the booking changed
  const already = entriesFor(recent, b, others, agrees(players, kevinSw));
  if (already.length > 1) {
    await mark(b, 'splitwise', 'failed', `${already.length} entries for this day are already in Splitwise: check them before Retry`);
    return `${already.length} entries for this day already in Splitwise`;
  }
  if (already.length) {
    const c = checkEntry(already[0], b, kevinSw, idsOnEntry(b, players, already[0]).ids);
    if (c.ok) { await mark(b, 'splitwise', 'done', withNew(`already in Splitwise (entry ${c.id})`, b, players, now())); return null; }
    await mark(b, 'splitwise', 'failed', `an entry for this day is already in Splitwise, but ${c.why}: correct it, then Retry`);
    return `the entry already in Splitwise disagrees: ${c.why}`;
  }
  const twin = sameGame(b, others, recent);
  if (twin) {
    await mark(b, 'splitwise', 'failed', `overlaps your ${twin.start} booking, already in Splitwise, and shares a player. Same game? Tap Undo. Two games? Tap Change to fix the players, or add this entry in Splitwise yourself, then Retry`);
    return 'it overlaps a booking already in Splitwise and shares a player';
  }
  const plan = buildPlan(b, gid, members, ids);
  mkdirSync(logDir, { recursive: true });
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
  const planFile = join(logDir, `plan-${stamp}.json`);
  writeFileSync(planFile, JSON.stringify(plan, null, 1));
  const shot = join(logDir, `splitwise-${stamp}.png`);
  const r = await ab(['commit', '--plan', planFile, '--padel-slot', b.slot, '--padel-paid-at', b.paidAt, '--shot', shot]);
  if (r.code !== 0) {
    await mark(b, 'splitwise', 'failed', 'the robot could not save it: check Splitwise before Retry');
    return `the save did not go through (screenshot ${shot})`;
  }
  const after = (await swJson(`${SW}/api/v3.0/get_expenses?group_id=${gid}&limit=40`, ab))?.expenses;
  const saved = (after || []).filter((e) => !e.deleted_at && e.description === description(b)).sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at))[0];
  const check = checkEntry(saved, b, kevinSw, ids);
  if (!check.ok) {
    await mark(b, 'splitwise', 'failed', `saved, but ${check.why}: check Splitwise`);
    return check.why;
  }
  await mark(b, 'splitwise', 'done', withNew(`entry ${check.id}`, b, players, now()));
  return null;
}

// The texts of a match that has started: none goes, and whoever already has theirs is counted. One
// whose outcome is not known yet leaves the step open, and the follow-up (next run) decides it.
async function textsTooLate(b, { players, mark, ledger, now }) {
  if (!(await mark(b, 'texts', 'claimed'))) return null;
  // Each one kept back is written down first, so the follow-up knows why without trusting any clock.
  const last = b.players.filter((p) => !players.players[String(p.id)]?.self).map((p) => {
    const l = ledger.last(b.slot, p.id);
    if ((!l || l.ok === false) && l?.via !== TOO_LATE) ledger.add({ at: new Date(now()).toISOString(), slot: b.slot, person: p.id, ok: false, via: TOO_LATE });
    return l;
  });
  if (last.some((l) => l && l.ok !== true && l.ok !== false)) return null;
  const sent = last.filter((l) => l && l.ok === true).length;
  const unsure = last.filter((l) => l && l.ok === true && /not confirmed/.test(l.via || '')).length;
  const note = `${sent} of ${last.length} sent${unsure ? ` (${unsure} not confirmed)` : ''}${sent < last.length ? `; ${last.length - sent} ${TOO_LATE}` : ''}`;
  await mark(b, 'texts', sent === last.length ? 'done' : 'failed', withNew(note, b, players, now()));
  return null;
}

async function textsStep(b, { players, kevinSw, ab, mark, textOne, ledger, now, link, others }) {
  if (matchStarted(b, now())) return textsTooLate(b, { players, mark, ledger, now });
  // A player whose entry has no mobile yet: looked for in the Padel WhatsApp group first.
  const unlinked = link(b, null);
  // The texts quote the entry Splitwise holds, read before anything is claimed: the one the
  // Splitwise step named, else the one entry for that date.
  const gid = players.splitwise_group.id;
  const reply = await swJson(`${SW}/api/v3.0/get_expenses?group_id=${gid}&limit=40`, ab);
  const expenses = reply?.expenses;
  if (!expenses && signedOutOfSplitwise(reply)) return signedOutStep(b, 'texts', mark, `No texts sent: ${SIGNED_OUT_NOTE}`);
  if (!expenses) return 'could not read the group\'s entries';           // nothing claimed: tried again next run
  const named = splitwiseEntryId(b.splitwise.note);
  const live = expenses.filter((e) => !e.deleted_at);
  const mine = entriesFor(live, b, others, agrees(players, kevinSw));
  const entry = (named && live.find((e) => String(e.id) === named)) || (mine.length === 1 ? mine[0] : null);
  const { ids, idOf } = idsOnEntry(b, players, entry);
  if (!(await mark(b, 'texts', 'claimed'))) return null;
  const check = checkEntry(entry, b, kevinSw, ids);
  if (!check.ok) {
    await mark(b, 'texts', 'failed', `no texts sent: the Splitwise entry no longer matches (${check.why})`);
    return `the Splitwise entry no longer matches: ${check.why}`;
  }
  const names = b.players.map((p) => p.name);
  let sent = 0;
  let due = 0;
  let unsure = 0;
  let why = '';
  let late = false;
  let missed = 0;
  const noMobile = [];
  for (const p of b.players) {
    const info = players.players[String(p.id)];
    if (info && info.self) continue;
    due++;
    const last = ledger.last(b.slot, p.id);
    if (last && last.ok !== false) { sent++; if (last.ok !== true) unsure++; continue; }   // never twice to one person
    if (matchStarted(b, now())) {                                     // this and the hours: before every text
      ledger.add({ at: new Date(now()).toISOString(), slot: b.slot, person: p.id, ok: false, via: TOO_LATE });
      missed++;
      continue;
    }
    if (!textHours(now())) { late = true; continue; }
    const number = ((info && info.phones) || [])[0];
    if (!number) { noMobile.push({ name: p.name || `player ${p.id}`, why: (unlinked.find((x) => x.id === p.id) || {}).why || 'no entry' }); continue; }
    const text = textFor(b, names, check.owes[idOf(info)]);
    const sentAt = new Date(now()).toISOString();
    ledger.add({ at: sentAt, slot: b.slot, person: p.id, state: 'sending' });
    const r = await textOne(number, text, { tooLate: () => matchStarted(b, now()) });
    // ok: true, false or null (unsure). An unsure line keeps the words and the moment it went, for
    // the follow-up.
    ledger.add({ at: new Date(now()).toISOString(), slot: b.slot, person: p.id, ok: r.ok, via: r.late ? TOO_LATE : r.via || null, ...(r.ok === null ? { text, sentAt } : {}) });
    if (r.ok !== false) sent++; else if (r.late) missed++; else why = why || r.why || 'Messages did not send it';
    if (r.ok === null) unsure++;
  }
  if (unsure && sent + missed === due) return null;                  // stays claimed: the next run confirms them
  const counts = `${sent} of ${due} sent${unsure ? ` (${unsure} not confirmed)` : ''}${late ? '; the rest wait: Retry after 07:30' : ''}${why ? `: ${why}` : ''}${missed ? `; ${missed} ${TOO_LATE}` : ''}`;
  const full = `${counts}${why ? ';' : ':'} no mobile for ${whoNote(noMobile)}. Fix it, then Retry`;
  // Once the match has started there is nothing left to fix for a Retry, so none is asked of Kevin.
  const note = !noMobile.length ? counts : missed ? `${counts}; ${noMobile.length} with no mobile` : full.length <= NOTE_MAX ? full
    : `${counts}${why ? ';' : ':'} no mobile for ${noMobile.map((x) => x.name).join(', ')}: check your contacts and the Padel WhatsApp group, then Retry`.slice(0, NOTE_MAX);
  if (sent === due) { await mark(b, 'texts', 'done', withNew(note, b, players, now())); return null; }
  await mark(b, 'texts', 'failed', withNew(note, b, players, now()));
  if (missed && sent + missed === due) return null;                   // only the match starting kept them back: not a fault
  return noMobile.length ? `${counts}, ${noMobile.length} with no mobile` : counts;   // the log: counts, no names
}

// The run after the texts decides each one not yet confirmed, once, and writes the decision:
// delivered; or, only when Messages' record shows that very text failed, the same words by SMS;
// otherwise "not confirmed" (pending, missing or unreadable is never a reason for a second text).
async function textsFollowUp(b, { players, mark, ledger, now, delivery, sendSms }) {
  let sent = 0;
  let due = 0;
  let unsure = 0;
  let bySms = 0;
  let missed = 0;
  let why = '';
  for (const p of b.players) {
    const info = players.players[String(p.id)];
    if (info && info.self) continue;
    due++;
    const last = ledger.last(b.slot, p.id);
    // The start kept this one back only if the ledger says so: a run that died, or a refusal, before
    // the start is a fault and stays one.
    if (!last || last.ok === false) { if (last?.via === TOO_LATE) missed++; continue; }
    const line = (extra) => ledger.add({ at: new Date(now()).toISOString(), slot: b.slot, person: p.id, ...extra });
    if (last.ok === true) { sent++; if (/not confirmed/.test(last.via || '')) unsure++; if (/^SMS/.test(last.via || '')) bySms++; continue; }   // decided already
    const number = ((info && info.phones) || [])[0];
    // Messages' record is kept 48 hours: past that, a later text to the same person would pass for this one.
    const onRecord = last.sentAt && now() - Date.parse(last.sentAt) < DELIVERY_KEPT_MS;
    const d = number && onRecord ? await delivery(number, Date.parse(last.sentAt) - 2000) : { known: false, readable: false };
    // A send Messages never answered may not be in its record at all: a later text to the same person
    // (another booking) would then pass for it, so that one is never confirmed.
    if (d.known && d.delivered && !/did not answer/.test(last.via || '')) { line({ ok: true, via: 'iMessage (delivered)' }); sent++; continue; }
    // Known to have failed, and too late for its SMS copy: never counted as sent.
    if (d.known && d.error && matchStarted(b, now())) { line({ ok: false, via: TOO_LATE }); missed++; continue; }
    if (!(d.known && d.error) || !last.text || !textHours(now())) { line({ ok: true, via: 'iMessage (not confirmed)' }); sent++; unsure++; continue; }
    line({ state: 'sending', via: 'SMS' });
    const r = await sendSms(number, last.text);
    line({ ok: r.code === 0, via: 'SMS (the iMessage failed; not confirmed)' });   // Messages only queues it
    if (r.code === 0) { sent++; bySms++; unsure++; } else why = why || 'Messages refused the SMS too';
  }
  const note = `${sent} of ${due} sent${bySms ? `, ${bySms} by SMS` : ''}${unsure ? ` (${unsure} not confirmed)` : ''}${why ? `: ${why}` : ''}${missed ? `; ${missed} ${TOO_LATE}` : ''}`;
  if (sent === due) { await mark(b, 'texts', 'done', withNew(note, b, players, now())); return null; }
  await mark(b, 'texts', 'failed', withNew(note, b, players, now()));
  if (missed && sent + missed === due) return null;                   // only the match starting kept them back: not a fault
  return note;
}

// ── The dry run: the Splitwise form filled for a booking, never saved, and the texts shown ──
export async function dryRun({ slot, price, playerIds }, { fetchImpl = globalThis.fetch, ab = browser, log = (l) => process.stdout.write(`${l}\n`), players = readPlayers(), now = Date.now } = {}) {
  const state = await (await fetchImpl(STATE_URL)).json();
  const b0 = state.booked[slot];
  if (!b0 || !b0.start || !b0.minutes) { log(`dry-run: no booking with a start and length at ${slot}`); return 1; }
  const people = new Map(state.people.map((p) => [p.id, p]));
  const date = slot.split('|')[0];
  const b = { slot, date, day: dayLabel(date), venue: { code: b0.venue, short: state.venueInfo[b0.venue].short, label: state.venueInfo[b0.venue].label }, start: b0.start, minutes: b0.minutes,
    pricePence: Math.round(price * 100), players: playerIds.map((id) => ({ id, name: people.get(id)?.name || `person ${id}` })) };
  const gid = players.splitwise_group.id;
  const group = (await swJson(`${SW}/api/v3.0/get_group/${gid}`, ab))?.group;
  if (!group) { log('dry-run: could not read the Splitwise group'); return 1; }
  // A new player is linked in memory only: shown, never saved.
  for (const p of b.players) {
    const { add, problems } = linkPlayer(p, players, { members: group.members, whatsapp: readWhatsapp(), roster: state.people.map((x) => ({ id: x.id, name: x.realName || x.name })) });
    if (Object.keys(add).length) players.players[String(p.id)] = { ...(players.players[String(p.id)] || {}), ...add };
    if (add.splitwise_id || add.phones) log(`dry-run: would link ${p.name}: ${[add.splitwise_id && 'Splitwise member found', add.phones && 'mobile found'].filter(Boolean).join(', ')} (not saved)`);
    if (problems.length) log(`dry-run: ${whoNote([{ name: p.name, why: problems.join(', ') }])}`);
  }
  const ids = playerIds.map((id) => players.players[String(id)]?.splitwise_id);
  if (ids.some((id) => !id)) { log('dry-run: a player has no Splitwise member, so the form is not filled'); return 1; }
  const plan = buildPlan(b, gid, group.members.map((x) => x.id), ids);
  mkdirSync(LOG_DIR, { recursive: true });
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
  const planFile = join(LOG_DIR, `dry-run-${stamp}.json`);
  writeFileSync(planFile, JSON.stringify(plan, null, 1));
  const shot = join(LOG_DIR, `dry-run-${stamp}.png`);
  const r = await ab(['prepare', '--plan', planFile, '--shot', shot]);
  log(r.code === 0 ? `dry-run: Splitwise form filled, NOT saved: ${shot}` : `dry-run: the form could not be filled: ${(r.stderr || r.stdout).slice(-300)}`);
  const shares = equalShares(b.pricePence, b.players.length);
  b.players.forEach((p, i) => { if (!players.players[String(p.id)]?.self) log(`dry-run: text to ${p.name}: ${textFor(b, b.players.map((x) => x.name), shares[i])}`); });
  return r.code === 0 ? 0 : 1;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2);
  const opt = (n) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
  if (cmd === 'run') process.exit(await runOnce());
  else if (cmd === 'dry-run') process.exit(await dryRun({ slot: opt('slot'), price: Number(opt('price')), playerIds: String(opt('players') || '').split(',').map(Number).filter(Boolean) }));
  else { process.stdout.write('Usage: padel-paid.mjs run | dry-run --slot "YYYY-MM-DD|HH" --price 36 --players 1,3,4\n'); process.exit(2); }
}
