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
 * WHAT COUNTS AS A WIPE: almost none of the spare's own rows are left. A row SURVIVES when the live
 * file still has it with the same creation time. In ordinary use most survive a day; a site signing
 * the robot out takes only its own rows. So one site's sign-out is never undone, and only a loss
 * across the whole file is.
 *
 * THE WAY BACK copies the spare's in-date rows into the live file, before Chrome opens it. A site
 * Kevin has signed in to since the spare was taken is left exactly as he left it.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const KEEP = 8;                                    // spares kept per profile
const EVERY_MS = 6 * 60 * 60 * 1000;               // at most one ordinary spare in this long
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;        // an older spare proves nothing about today
const MIN_ROWS = 8;                                // fewer in-date rows than this cannot show a wipe
const SURVIVE = 0.1;                               // under this share left = wiped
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

// { rows, left }: the spare's in-date rows, and how many the live file still has unchanged.
function survivors(live, spare, now) {
  const out = sql(live, `ATTACH DATABASE '${q(spare)}' AS s;
    SELECT count(*) FROM s.cookies WHERE is_persistent = 1 AND expires_utc > ${chromeTime(now)};
    SELECT count(*) FROM s.cookies c WHERE c.is_persistent = 1 AND c.expires_utc > ${chromeTime(now)} AND EXISTS (
      SELECT 1 FROM main.cookies m WHERE m.host_key = c.host_key AND m.name = c.name AND m.path = c.path
        AND m.top_frame_site_key = c.top_frame_site_key AND m.creation_utc = c.creation_utc);`);
  const [rows, left] = out.split('\n').map(Number);
  return { rows, left };
}

// Copy the live file. `force` after Kevin's own sign-in; otherwise at most once in EVERY_MS.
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
    if (!(Number(sql(tmp, 'SELECT count(*) FROM cookies;')) > 0)) { fs.unlinkSync(tmp); return null; }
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
 *   { state: 'ok' | 'first' | 'none' }                         nothing to do
 *   { state: 'restored', restored, rows, left, spareAt }       a wipe, mended from the spare
 *   { state: 'wiped', why, rows, left, spareAt }               a wipe that could not be mended
 * `signedInSince(ms)` answers with the domains Kevin has signed in to since that moment.
 * `restore: false` only looks.
 */
function guard(dir, { now = Date.now(), signedInSince = () => [], restore = true } = {}) {
  const live = cookieFile(dir);
  if (!fs.existsSync(live)) return { state: 'none' };
  const spare = spares(dir)[0];
  if (!spare || now - spare.at > MAX_AGE_MS) return { state: 'first' };
  const { rows, left } = survivors(live, spare.file, now);
  if (rows < MIN_ROWS || left >= rows * SURVIVE) return { state: 'ok', rows, left };
  const seen = { rows, left, spareAt: new Date(spare.at).toISOString() };
  if (!restore) return { state: 'wiped', why: 'looked only', ...seen };
  if (countToday(dir, now, false) >= DAY_MAX) return { state: 'wiped', why: `already mended ${DAY_MAX} times today`, ...seen };
  if (shape(live) !== shape(spare.file)) return { state: 'wiped', why: 'Chrome changed the shape of its cookie file since the spare was taken', ...seen };
  const his = signedInSince(spare.at).filter(d => /^[a-z0-9.-]+$/i.test(d));
  const skip = his.map(d => ` AND NOT (host_key = '${d}' OR host_key LIKE '%.${d}')`).join('');
  const restored = Number(sql(live, `ATTACH DATABASE '${q(spare.file)}' AS s; BEGIN IMMEDIATE;
    INSERT OR REPLACE INTO main.cookies SELECT * FROM s.cookies
      WHERE is_persistent = 1 AND expires_utc > ${chromeTime(now)}${skip};
    SELECT changes(); COMMIT;`));
  countToday(dir, now, true);
  return { state: 'restored', restored, ...seen };
}

module.exports = { guard, snapshot, spares, survivors, spareDir, KEEP, EVERY_MS, MAX_AGE_MS, MIN_ROWS, SURVIVE, DAY_MAX };
