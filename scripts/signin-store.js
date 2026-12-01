/**
 * signin-store.js — a spare copy of the robot's sign-ins, and the way back after a wipe.
 *
 * WHY (Kevin, 1 Dec 2026: "robot sign-ins are temperamental and never hold, as I have to keep on
 * re-logging in"). From 24 to 29 Nov 2026 a script opened the robot's profile in a browser that could
 * not read its cookies, and that browser deleted every one, up to four times a day. 22 of the 33
 * sign-ins Kevin did in those two weeks were for a site the robot already had. The script was fixed
 * (PR 1038), but a wipe by any other route would cost him the same sign-ins again, because nothing
 * kept a copy. This does.
 *
 * WHAT IT KEEPS: the profile's cookie file, copied as it stands (Chrome's own encrypted values, never
 * read or printed), into `<profile root>/.spare/<profile>/`, owner-only, the newest KEEP of them. The
 * copy holds no more than the live file beside it does, and sits behind the same folder permissions.
 *
 * WHAT COUNTS AS A WIPE (rewritten after review, 1 Dec 2026): MANY UNRELATED SITES EMPTY AT ONCE. A
 * site is "gone" when the spare held in-date values for it and the live file holds none of those names. A site signing the robot out empties one site. A site changing its values keeps them: the
 * count is of sites, never of rows. A profile that holds one site cannot show a wipe, so it is never
 * touched. The first version counted rows by their creation time and undid ordinary sign-outs.
 *
 * THE WAY BACK puts each gone site's values back as the spare held them, before Chrome opens the file.
 * A site with anything left is not touched, unless nothing anywhere is left from before the spare. Kevin's own window is followed by a
 * spare of whatever he left, so his newest sign-in is in it and a clear-out he made stays made. If he
 * has signed in since the spare (a window that timed out), only sites with nothing at all are filled.
 *
 * WHAT IT CANNOT DO: bring back values a newer Chrome can no longer read (the 24 Nov 2026 upgrade did
 * that once to every profile). Those are deleted again, the day's cap is reached and the run goes red.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const KEEP = 8;                                    // spares kept per profile
const EVERY_MS = 6 * 60 * 60 * 1000;               // at most one ordinary spare in this long
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;       // an older spare says nothing about today
const MIN_SITES = 5;                               // sites gone together, and
const SHARE = 0.5;                                 // this share of the spare's sites, before it is a wipe
const DAY_MAX = 12;                                // ways back per profile per day

const chromeTime = (ms) => (Math.round(ms) + 11644473600000) * 1000;      // microseconds since 1601
const q = (s) => String(s).replace(/'/g, "''");

// -init /dev/null: the owner's ~/.sqliterc must not change what a query prints.
function sql(db, text) {
  const r = spawnSync('sqlite3', ['-init', '/dev/null', '-cmd', '.timeout 5000', db, text], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error((r.stderr || String(r.error || 'sqlite3 failed')).trim().slice(0, 300));
  return (r.stdout || '').trim();
}
function cookieFile(dir) { return path.join(dir, 'Default', 'Cookies'); }
function spareDir(dir) { return path.join(path.dirname(dir), '.spare', path.basename(dir)); }

// Newest first. The time is in the name, so a copy or a touch never changes which is newest.
function spares(dir) {
  let names;
  try { names = fs.readdirSync(spareDir(dir)); } catch { return []; }
  return names.map(n => ({ n, m: /^Cookies-(\d{13})\.db$/.exec(n) })).filter(x => x.m)
    .map(x => ({ file: path.join(spareDir(dir), x.n), at: Number(x.m[1]) })).sort((a, b) => b.at - a.at);
}

function shape(db) { return sql(db, "SELECT value FROM meta WHERE key='version'; SELECT group_concat(name) FROM pragma_table_info('cookies');"); }

// The registrable domain of a cookie host: ".www.shop.co.uk" -> "shop.co.uk".
function domainOf(host) {
  const parts = String(host || '').toLowerCase().split('.').filter(Boolean);
  const two = parts.length >= 3 && parts[parts.length - 1].length === 2 &&
    ['co', 'gov', 'org', 'ac', 'net', 'ltd', 'plc', 'me', 'sch', 'nhs'].includes(parts[parts.length - 2]);
  return parts.slice(two ? -3 : -2).join('.');
}
// domain -> { rows, old }: its rows in the file, and how many were there before MS.
function sitesIn(db, where, ms = 0) {
  const out = new Map();
  const text = sql(db, `SELECT host_key || '|' || count(*) || '|' || sum(creation_utc <= ${chromeTime(ms)}) FROM cookies ${where} GROUP BY host_key;`);
  for (const line of text.split('\n').filter(Boolean)) {
    const [host, rows, old] = line.split('|');
    const d = domainOf(host), had = out.get(d) || { rows: 0, old: 0 };
    out.set(d, { rows: had.rows + Number(rows), old: had.old + Number(old) });
  }
  return out;
}
const inDate = (now) => `WHERE is_persistent = 1 AND expires_utc > ${chromeTime(now)}`;
// The sites of FILE's rows that OTHER holds too, by name: a value a site has changed still counts.
function keptIn(live, spareFile, now) {
  const text = sql(live, `ATTACH DATABASE '${q(spareFile)}' AS s; SELECT DISTINCT c.host_key FROM s.cookies c
    JOIN main.cookies m ON m.host_key = c.host_key AND m.name = c.name AND m.path = c.path
    WHERE c.is_persistent = 1 AND c.expires_utc > ${chromeTime(now)};`);
  return new Set(text.split('\n').filter(Boolean).map(domainOf));
}
// `gone`: the sites the spare holds of which the live file has nothing by name. It decides whether
// there WAS a wipe. `back`: gone, or holding only values from after the spare (a site that has been
// visited since the wipe has set new ones). It decides what a wipe PUTS BACK, and nothing else: a
// site that renews everything daily is in `back` any ordinary morning.
function compare(live, spare, now) {
  const had = [...sitesIn(spare.file, inDate(now)).keys()];
  const has = sitesIn(live, '', spare.at), kept = keptIn(live, spare.file, now);
  return { sites: had.length, gone: had.filter(d => !kept.has(d)), empty: new Set(had.filter(d => !has.has(d))),
           back: had.filter(d => !(has.get(d) && has.get(d).old > 0)) };
}
const isWipe = (c) => c.gone.length >= MIN_SITES && c.gone.length >= c.sites * SHARE;

// Copy the live file. `force` after Kevin's own window, whatever he left in it, an emptied file
// included: what he did by hand is never undone. Otherwise at most once in EVERY_MS, and never empty.
function snapshot(dir, { now = Date.now(), force = false } = {}) {
  const live = cookieFile(dir);
  if (!fs.existsSync(live)) return null;
  const have = spares(dir);
  if (!force && have.length && now - have[0].at < EVERY_MS) return null;
  const to = spareDir(dir);
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(to), 0o700); fs.chmodSync(to, 0o700);
  const file = path.join(to, `Cookies-${now}.db`);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, '', { mode: 0o600 });                 // owner-only before a byte is copied in
  try {
    sql(live, `.backup '${q(tmp)}'`);
    if (!force && !(Number(sql(tmp, 'SELECT count(*) FROM cookies;')) > 0)) { fs.unlinkSync(tmp); return null; }
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) { try { fs.unlinkSync(tmp); } catch { /* already gone */ } throw e; }
  for (const old of spares(dir).slice(KEEP)) { try { fs.unlinkSync(old.file); } catch { /* already gone */ } }
  return file;
}

// One profile's ways back today, so a wipe that will not stay mended cannot spin.
function countToday(dir, now, add) {
  const f = path.join(spareDir(dir), 'restores.json');
  const day = new Date(now).toISOString().slice(0, 10);
  let s = {};
  try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { s = {}; }
  const n = s.day === day ? Number(s.n) || 0 : 0;
  if (add) fs.writeFileSync(f, JSON.stringify({ day, n: n + 1 }), { mode: 0o600 });
  return n;
}

/**
 * Look at the profile before Chrome opens it. Returns
 *   { state: 'ok' | 'first' | 'none' }                              nothing to do
 *   { state: 'restored', restored, sites, gone, spareAt }           a wipe, mended from the spare
 *   { state: 'wiped', why, sites, gone, spareAt }                   a wipe that could not be mended
 * `signedInSince(ms)` says whether Kevin has signed in since that moment. `restore: false` only looks.
 */
function guard(dir, { now = Date.now(), signedInSince = () => false, restore = true } = {}) {
  const live = cookieFile(dir);
  const spare = spares(dir)[0];
  const fresh = spare && now - spare.at <= MAX_AGE_MS;
  if (!fs.existsSync(live) || fs.statSync(live).size === 0) {
    // The whole file gone, or empty of everything, where a spare shows there was one.
    if (!fresh || sitesIn(spare.file, inDate(now)).size < MIN_SITES) return { state: 'none' };
    const n = sitesIn(spare.file, inDate(now)).size;
    const seen = { sites: n, gone: n, spareAt: new Date(spare.at).toISOString() };
    if (!restore) return { state: 'wiped', why: 'looked only', ...seen };
    if (countToday(dir, now, false) >= DAY_MAX) return { state: 'wiped', why: `already mended ${DAY_MAX} times today`, ...seen };
    fs.mkdirSync(path.dirname(live), { recursive: true });
    fs.copyFileSync(spare.file, live);
    fs.chmodSync(live, 0o600);
    countToday(dir, now, true);
    return { state: 'restored', restored: n, ...seen };
  }
  if (!fresh) return { state: 'first' };
  const c = compare(live, spare, now);
  if (!isWipe(c)) return { state: 'ok', sites: c.sites, gone: c.gone.length };
  const seen = { sites: c.sites, gone: c.gone.length, spareAt: new Date(spare.at).toISOString() };
  if (!restore) return { state: 'wiped', why: 'looked only', ...seen };
  if (countToday(dir, now, false) >= DAY_MAX) return { state: 'wiped', why: `already mended ${DAY_MAX} times today`, ...seen };
  if (shape(live) !== shape(spare.file)) return { state: 'wiped', why: 'Chrome changed the shape of its cookie file since the spare was taken', ...seen };
  // Anything left from before the spare means the wipe was partial, and a site renewed since may be one
  // it never touched: only what is gone goes back. With nothing at all left, every site was emptied.
  const base = c.back.length < c.sites ? c.gone : c.back;
  const back = signedInSince(spare.at) ? base.filter(d => c.empty.has(d)) : base;
  // Each site's rows replaced whole, in one transaction, so no site is left half old and half new.
  // Not LIKE: an underscore in a name would match any letter of a neighbour's.
  const of = (d) => `(host_key = '${q(d)}' OR substr(host_key, -${d.length + 1}) = '.${q(d)}')`;
  sql(live, `ATTACH DATABASE '${q(spare.file)}' AS s; BEGIN IMMEDIATE; ${back.map(d =>
    `DELETE FROM main.cookies WHERE ${of(d)}; INSERT OR REPLACE INTO main.cookies SELECT * FROM s.cookies ${inDate(now)} AND ${of(d)};`).join(' ')} COMMIT;`);
  countToday(dir, now, true);
  return { state: 'restored', restored: back.length, ...seen };
}

module.exports = { guard, snapshot, spares, compare, isWipe, domainOf, spareDir, KEEP, EVERY_MS, MAX_AGE_MS, MIN_SITES, SHARE, DAY_MAX };
