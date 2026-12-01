// The robot's sign-ins survive a wipe (Kevin, 1 Dec 2026: "robot sign-ins are temperamental and never
// hold"). From 24 to 29 Nov 2026 our own script emptied the robot's cookie file up to four times a day
// and nothing kept a copy. scripts/signin-store.js keeps one and puts it back. Every value is invented.
// The "what is not a wipe" half is the review of 1 Dec, which broke the first version there.
import { describe, it, expect, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, statSync, readdirSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const require = createRequire(import.meta.url);
const store = require('../scripts/signin-store.js');
const HOUR = 3600e3, DAY = 24 * HOUR;
const chrome = (ms) => (ms + 11644473600000) * 1000;
const T0 = Date.UTC(2026, 10, 23, 8);
let dir, live;
const sql = (text, db = live) => execFileSync('sqlite3', ['-init', '/dev/null', db, text], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const add = (host, name = 'sid', at = T0 - DAY, { days = 400, value = 'aa', scheme = 2 } = {}) => sql(
  `INSERT OR REPLACE INTO cookies VALUES (${chrome(at)}, '${host}', '', '${name}', '', X'${value}', '/', ${chrome(at + days * DAY)}, 1, 1, ${chrome(at)}, 1, 1, 1, 0, ${scheme}, 443, ${chrome(at)}, 1, 0);`);
const count = () => Number(sql('SELECT count(*) FROM cookies;'));
const value = (host) => sql(`SELECT group_concat(hex(encrypted_value)) FROM cookies WHERE host_key='${host}';`);
const wipe = () => sql('DELETE FROM cookies;');
const guard = (at, o = {}) => store.guard(dir, { now: at, ...o });

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'signin-store-')), 'default');
  mkdirSync(join(dir, 'Default'), { recursive: true });
  live = join(dir, 'Default', 'Cookies');
  sql(`CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR); INSERT INTO meta VALUES ('version','24');
    CREATE TABLE cookies(creation_utc INTEGER NOT NULL,host_key TEXT NOT NULL,top_frame_site_key TEXT NOT NULL,name TEXT NOT NULL,value TEXT NOT NULL,encrypted_value BLOB NOT NULL,path TEXT NOT NULL,expires_utc INTEGER NOT NULL,is_secure INTEGER NOT NULL,is_httponly INTEGER NOT NULL,last_access_utc INTEGER NOT NULL,has_expires INTEGER NOT NULL,is_persistent INTEGER NOT NULL,priority INTEGER NOT NULL,samesite INTEGER NOT NULL,source_scheme INTEGER NOT NULL,source_port INTEGER NOT NULL,last_update_utc INTEGER NOT NULL,source_type INTEGER NOT NULL,has_cross_site_ancestor INTEGER NOT NULL);
    CREATE UNIQUE INDEX cookies_unique_index ON cookies(host_key, top_frame_site_key, has_cross_site_ancestor, name, path, source_scheme, source_port);`);
  for (let i = 0; i < 20; i++) { add(`.site${i}.test`); add(`www.site${i}.test`, 'pref'); }
});

describe('the spare copy', () => {
  it('is owner-only, keeps the newest few, and is not taken twice inside the gap', () => {
    const f = store.snapshot(dir, { now: T0 });
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(statSync(store.spareDir(dir)).mode & 0o777).toBe(0o700);
    expect(store.snapshot(dir, { now: T0 + 1000 })).toBeNull();
    expect(store.snapshot(dir, { now: T0 + 2000, force: true })).toBeTruthy();
    for (let i = 1; i <= store.KEEP + 3; i++) store.snapshot(dir, { now: T0 + i * DAY });
    expect(readdirSync(store.spareDir(dir)).filter(n => n.endsWith('.db'))).toHaveLength(store.KEEP);
    expect(store.spares(dir)[0].at).toBe(T0 + (store.KEEP + 3) * DAY);
  });
  it('an emptied file never becomes an ordinary spare', () => {
    store.snapshot(dir, { now: T0 });
    wipe();
    expect(store.snapshot(dir, { now: T0 + DAY })).toBeNull();
    expect(store.spares(dir)).toHaveLength(1);
  });
});

describe('a wipe', () => {
  beforeEach(() => { store.snapshot(dir, { now: T0 }); });
  it('is mended: every in-date sign-in is back', () => {
    wipe();
    expect(guard(T0 + HOUR)).toMatchObject({ state: 'restored', restored: 20, sites: 20, gone: 20 });
    expect(count()).toBe(40);
    expect(guard(T0 + 2 * HOUR).state).toBe('ok');
  });
  it('is mended on the sites visited since too: the stranger\'s value they set gives way', () => {
    wipe();
    for (let i = 0; i < 9; i++) add(`.site${i}.test`, 'sid', T0 + 60e3, { value: 'bb' });
    expect(guard(T0 + HOUR).state).toBe('restored');
    expect(value('.site3.test')).toBe('AA');
  });
  it('leaves one value of each, never the old beside the new', () => {
    wipe();
    add('.site3.test', 'sid', T0 + 60e3, { value: 'bb', scheme: 1 });
    guard(T0 + HOUR);
    expect(value('.site3.test')).toBe('AA');
  });
  it('85 in 100 gone is a wipe too, and what is left is not touched', () => {
    sql("DELETE FROM cookies WHERE host_key NOT LIKE '%site1.test' AND host_key NOT LIKE '%site2.test' AND host_key NOT LIKE '%site3.test';");
    sql("UPDATE cookies SET encrypted_value = X'ee' WHERE host_key='.site1.test';");
    expect(guard(T0 + HOUR).state).toBe('restored');
    expect(count()).toBe(40);
    expect(value('.site1.test')).toBe('EE');
  });
  it('part of the file gone: a site the wipe never touched keeps the values it has renewed since', () => {
    for (let i = 0; i < 12; i++) sql(`DELETE FROM cookies WHERE host_key IN ('.site${i}.test', 'www.site${i}.test');`);
    sql(`UPDATE cookies SET creation_utc = ${chrome(T0 + 60e3)}, encrypted_value = X'bb' WHERE host_key LIKE '%site13.test';`);
    expect(guard(T0 + HOUR)).toMatchObject({ state: 'restored', restored: 12 });
    expect(value('.site13.test')).toBe('BB');
    expect(value('.site2.test')).toBe('AA');
  });
  it('a name with an underscore never reaches a neighbour', () => {
    add('.a_b.test'); add('x.axb.test');
    store.snapshot(dir, { now: T0 + 1, force: true });
    sql("DELETE FROM cookies WHERE host_key != 'x.axb.test'; UPDATE cookies SET encrypted_value = X'ee';");
    expect(guard(T0 + HOUR).state).toBe('restored');
    expect(value('x.axb.test')).toBe('EE');
  });
  it('a missing file is mended no more than the day allows either', () => {
    for (let i = 0; i < store.DAY_MAX; i++) { rmSync(live); expect(guard(T0 + 60e3 * (i + 1)).state).toBe('restored'); }
    rmSync(live);
    expect(guard(T0 + HOUR).state).toBe('wiped');
  });
  it('a spare a week old still mends it', () => {
    wipe();
    expect(guard(T0 + 7 * DAY).state).toBe('restored');
  });
  it('the whole file missing, or empty, is mended', () => {
    rmSync(live);
    expect(guard(T0 + HOUR).state).toBe('restored');
    expect(count()).toBe(40);
    writeFileSync(live, '');
    expect(guard(T0 + 2 * HOUR).state).toBe('restored');
    expect(count()).toBe(40);
    expect(statSync(live).mode & 0o777).toBe(0o600);
  });
  it('Kevin signed in since the spare: only sites with nothing at all are filled, shared logins included', () => {
    wipe();
    add('.site3.test', 'sid', T0 + 60e3, { value: 'cc' });
    guard(T0 + HOUR, { signedInSince: (ms) => ms === T0 });
    expect(value('.site3.test')).toBe('CC');
    expect(value('www.site3.test')).toBe('');
    expect(value('.site5.test')).toBe('AA');
  });
  it('does not bring back what has run out', () => {
    add('.old.test', 'sid', T0 - DAY, { days: 1.2 });
    store.snapshot(dir, { now: T0 + 1, force: true });
    wipe();
    guard(T0 + 10 * HOUR);
    expect(value('.old.test')).toBe('');
    expect(value('.site1.test')).toBe('AA');
  });
  it('is reported, not mended, when Chrome has changed the shape of the file', () => {
    sql("DELETE FROM cookies; UPDATE meta SET value='25' WHERE key='version';");
    expect(guard(T0 + HOUR)).toMatchObject({ state: 'wiped', sites: 20, gone: 20 });
    expect(count()).toBe(0);
  });
  it('stops after a day of mending, so a wipe that keeps coming cannot spin', () => {
    for (let i = 0; i < store.DAY_MAX; i++) { wipe(); expect(guard(T0 + 60e3 * (i + 1)).state).toBe('restored'); }
    wipe();
    expect(guard(T0 + HOUR)).toMatchObject({ state: 'wiped' });
    expect(guard(T0 + DAY)).toMatchObject({ state: 'restored' });
  });
  it('the edge: half the sites is a wipe, one fewer is not', () => {
    for (let i = 0; i < 9; i++) sql(`DELETE FROM cookies WHERE host_key LIKE '%site${i}.test' AND host_key NOT LIKE '%site1${i}.test';`);
    expect(store.compare(live, store.spares(dir)[0], T0 + HOUR).gone).toHaveLength(9);
    expect(guard(T0 + HOUR).state).toBe('ok');
    sql("DELETE FROM cookies WHERE host_key LIKE '%site9.test' AND host_key NOT LIKE '%site19.test';");
    expect(guard(T0 + HOUR).state).toBe('restored');
  });
});

describe('what is not a wipe', () => {
  it('a site signing the robot out is left signed out', () => {
    store.snapshot(dir, { now: T0 });
    sql("DELETE FROM cookies WHERE host_key LIKE '%site1.test' OR host_key LIKE '%site2.test';");
    expect(guard(T0 + HOUR).state).toBe('ok');
    expect(value('.site1.test')).toBe('');
  });
  it('every site changing every value: the new values stay', () => {
    store.snapshot(dir, { now: T0 });
    sql(`UPDATE cookies SET creation_utc = ${chrome(T0 + 60e3)}, encrypted_value = X'bb';`);
    expect(guard(T0 + HOUR)).toMatchObject({ state: 'ok', gone: 0 });
    expect(value('.site1.test')).toBe('BB');
  });
  it('a profile that holds one site, or four, is never touched, however often it empties', () => {
    for (const keep of [1, 4]) {
      wipe();
      for (let i = 0; i < keep; i++) for (let k = 0; k < 11; k++) add(`.only${i}.test`, `c${k}`);
      store.snapshot(dir, { now: T0 + keep * DAY, force: true });
      wipe();
      expect(guard(T0 + keep * DAY + HOUR).state).toBe('ok');
      rmSync(live); writeFileSync(live, '');
      expect(guard(T0 + keep * DAY + HOUR).state).toBe('none');
      rmSync(live);
      execFileSync('cp', [store.spares(dir)[0].file, live]);
    }
  });
  it('Kevin clearing everything by hand stays cleared: his window is followed by a spare of what he left', () => {
    store.snapshot(dir, { now: T0 });
    wipe();
    expect(store.snapshot(dir, { now: T0 + HOUR, force: true })).toBeTruthy();
    expect(guard(T0 + 2 * HOUR).state).toBe('ok');
    expect(count()).toBe(0);
  });
  it('no spare, or one a fortnight old', () => {
    expect(guard(T0).state).toBe('first');
    store.snapshot(dir, { now: T0 });
    wipe();
    expect(guard(T0 + 15 * DAY).state).toBe('first');
  });
  it('a profile that has never been opened', () => {
    const none = join(dir, 'nobody');
    expect(store.guard(none).state).toBe('none');
    expect(existsSync(store.spareDir(none))).toBe(false);
  });
  it('looking only changes nothing', () => {
    store.snapshot(dir, { now: T0 });
    wipe();
    expect(guard(T0 + 1000, { restore: false }).state).toBe('wiped');
    expect(count()).toBe(0);
  });
});

it('sites are counted by the domain they belong to', () => {
  expect(['.www.shop.co.uk', 'shop.co.uk', '.a.b.example.com', 'x.gov.uk'].map(store.domainOf))
    .toEqual(['shop.co.uk', 'shop.co.uk', 'example.com', 'x.gov.uk']);
});
