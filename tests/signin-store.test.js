// The robot's sign-ins survive a wipe (Kevin, 1 Dec 2026: "robot sign-ins are temperamental and never
// hold"). From 24 to 29 Nov 2026 our own script emptied the robot's cookie file up to four times a day
// and nothing kept a copy. scripts/signin-store.js keeps one and puts it back. Every value is invented.
import { describe, it, expect, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, statSync, readdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const require = createRequire(import.meta.url);
const store = require('../scripts/signin-store.js');
const DAY = 86400000;
const chrome = (ms) => (ms + 11644473600000) * 1000;
const T0 = Date.UTC(2026, 10, 23, 8);
let dir, live;
const sql = (text, db = live) => execFileSync('sqlite3', ['-init', '/dev/null', db, text], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const add = (host, name, at = T0 - DAY, { days = 400, value = 'aa', persistent = 1 } = {}) => sql(
  `INSERT OR REPLACE INTO cookies VALUES (${chrome(at)}, '${host}', '', '${name}', '', X'${value}', '/', ${chrome(at + days * DAY)}, 1, 1, ${chrome(at)}, 1, ${persistent}, 1, 0, 2, 443, ${chrome(at)}, 1, 0);`);
const count = () => Number(sql('SELECT count(*) FROM cookies;'));
const has = (host) => Number(sql(`SELECT count(*) FROM cookies WHERE host_key = '${host}';`));

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'signin-store-')), 'default');
  mkdirSync(join(dir, 'Default'), { recursive: true });
  live = join(dir, 'Default', 'Cookies');
  sql(`CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR); INSERT INTO meta VALUES ('version','24');
    CREATE TABLE cookies(creation_utc INTEGER NOT NULL,host_key TEXT NOT NULL,top_frame_site_key TEXT NOT NULL,name TEXT NOT NULL,value TEXT NOT NULL,encrypted_value BLOB NOT NULL,path TEXT NOT NULL,expires_utc INTEGER NOT NULL,is_secure INTEGER NOT NULL,is_httponly INTEGER NOT NULL,last_access_utc INTEGER NOT NULL,has_expires INTEGER NOT NULL,is_persistent INTEGER NOT NULL,priority INTEGER NOT NULL,samesite INTEGER NOT NULL,source_scheme INTEGER NOT NULL,source_port INTEGER NOT NULL,last_update_utc INTEGER NOT NULL,source_type INTEGER NOT NULL,has_cross_site_ancestor INTEGER NOT NULL);
    CREATE UNIQUE INDEX cookies_unique_index ON cookies(host_key, top_frame_site_key, has_cross_site_ancestor, name, path, source_scheme, source_port);`);
  for (let i = 0; i < 20; i++) add(`.site${i}.test`, 'sid');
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
  it('an emptied file never becomes the spare', () => {
    store.snapshot(dir, { now: T0 });
    sql('DELETE FROM cookies;');
    expect(store.snapshot(dir, { now: T0 + DAY })).toBeNull();
    expect(store.spares(dir)).toHaveLength(1);
  });
});

describe('a wipe', () => {
  it('is mended: every in-date sign-in is back', () => {
    store.snapshot(dir, { now: T0 });
    sql('DELETE FROM cookies;');
    expect(store.guard(dir, { now: T0 + 3600e3 })).toMatchObject({ state: 'restored', restored: 20, left: 0 });
    expect(count()).toBe(20);
    expect(store.guard(dir, { now: T0 + 3700e3 }).state).toBe('ok');
  });
  it('is seen even after the sites have set fresh cookies of their own, and theirs give way', () => {
    store.snapshot(dir, { now: T0 });
    sql('DELETE FROM cookies;');
    for (let i = 0; i < 12; i++) add(`.site${i}.test`, 'sid', T0 + 60e3, { value: 'bb' });
    expect(store.guard(dir, { now: T0 + 3600e3 }).state).toBe('restored');
    expect(sql("SELECT hex(encrypted_value) FROM cookies WHERE host_key='.site3.test';")).toBe('AA');
  });
  it('leaves a site Kevin signed in to since the spare exactly as he left it', () => {
    store.snapshot(dir, { now: T0 });
    sql('DELETE FROM cookies;');
    add('.site3.test', 'sid', T0 + 60e3, { value: 'cc' });
    add('www.site4.test', 'sid', T0 + 60e3, { value: 'dd' });
    store.guard(dir, { now: T0 + 3600e3, signedInSince: (ms) => (ms === T0 ? ['site3.test', 'site4.test'] : []) });
    expect(sql("SELECT hex(encrypted_value) FROM cookies WHERE host_key='.site3.test';")).toBe('CC');
    expect(has('.site4.test')).toBe(0);
    expect(has('.site5.test')).toBe(1);
  });
  it('does not bring back what has run out', () => {
    add('.old.test', 'sid', T0 - DAY, { days: 1.01 });
    store.snapshot(dir, { now: T0 });
    sql('DELETE FROM cookies;');
    store.guard(dir, { now: T0 + 3600e3 });
    expect(has('.old.test')).toBe(0);
    expect(has('.site1.test')).toBe(1);
  });
  it('is reported, not mended, when Chrome has changed the shape of the file', () => {
    store.snapshot(dir, { now: T0 });
    sql("DELETE FROM cookies; UPDATE meta SET value='25' WHERE key='version';");
    expect(store.guard(dir, { now: T0 + 3600e3 })).toMatchObject({ state: 'wiped', rows: 20, left: 0 });
    expect(count()).toBe(0);
  });
  it('stops after a day of mending, so a wipe that keeps coming cannot spin', () => {
    store.snapshot(dir, { now: T0 });
    for (let i = 0; i < store.DAY_MAX; i++) { sql('DELETE FROM cookies;'); expect(store.guard(dir, { now: T0 + 60e3 * (i + 1) }).state).toBe('restored'); }
    sql('DELETE FROM cookies;');
    expect(store.guard(dir, { now: T0 + 3600e3 })).toMatchObject({ state: 'wiped' });
    expect(store.guard(dir, { now: T0 + DAY })).toMatchObject({ state: 'restored' });
  });
});

describe('what is not a wipe', () => {
  it('a site signing the robot out is left signed out', () => {
    store.snapshot(dir, { now: T0 });
    sql("DELETE FROM cookies WHERE host_key IN ('.site1.test','.site2.test');");
    expect(store.guard(dir, { now: T0 + 3600e3 }).state).toBe('ok');
    expect(has('.site1.test')).toBe(0);
  });
  it('a profile with a handful of cookies, no spare, or a spare days old', () => {
    expect(store.guard(dir, { now: T0 }).state).toBe('first');
    store.snapshot(dir, { now: T0 });
    sql('DELETE FROM cookies;');
    expect(store.guard(dir, { now: T0 + 4 * DAY }).state).toBe('first');
    for (let i = 0; i < 5; i++) add(`.few${i}.test`, 'sid');
    store.snapshot(dir, { now: T0 + 5 * DAY });
    sql('DELETE FROM cookies;');
    expect(store.guard(dir, { now: T0 + 5 * DAY + 1000 }).state).toBe('ok');
  });
  it('a profile that has never been opened', () => {
    const none = join(dir, 'nobody');
    expect(store.guard(none).state).toBe('none');
    expect(existsSync(store.spareDir(none))).toBe(false);
  });
  it('looking only changes nothing', () => {
    store.snapshot(dir, { now: T0 });
    sql('DELETE FROM cookies;');
    expect(store.guard(dir, { now: T0 + 1000, restore: false }).state).toBe('wiped');
    expect(count()).toBe(0);
  });
});
