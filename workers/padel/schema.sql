-- Padel group page (workers/padel). D1 (SQLite), never KV: KV free-tier writes are 1,000 a day
-- account-wide and starve the other Workers (workers/property-manager/wrangler.toml).
--
-- This file builds a FRESH database only (a local `wrangler dev` copy, the tests' SQLite):
--   npx wrangler d1 execute padel --local --file=workers/padel/schema.sql -c workers/padel/wrangler.toml
-- It never changes a database that already exists (every statement is IF NOT EXISTS, so a table
-- that is there is skipped, columns and all). A change to the LIVE database goes through a
-- numbered file in sql-changes/, applied once by hand with `wrangler d1 execute padel --remote --file`
-- (not migrations/: that is wrangler's folder for `d1 migrations apply`, which would run them again),
-- and the same change made here so a fresh build matches. Applied so far: 0001-votes-at.sql, 0002-rate.sql,
-- 0003-booked-details.sql, 0004-people-university.sql, 0005-names-and-paid.sql, 0006-levels.sql, 0007-match-day.sql,
-- 0008-start-level.sql (data only: everyone without a level gets 2.5), 0009-win-chance.sql, 0010-removed.sql.
--
-- A slot is "YYYY-MM-DD|HH": the London date and the two-digit start hour (07 to 21).

-- One row per player. venues = the venue codes this person can get to (si, pdl, pp, cu, tr). votes_at = when
-- this person last saved their ticks (sql-changes/0001-votes-at.sql, 27 Oct 2026).
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  venues TEXT NOT NULL DEFAULT 'si,pdl,pp,cu,tr',
  created_at TEXT NOT NULL,
  votes_at TEXT,
  real_name TEXT,                     -- Kevin's People screen (sql-changes/0005, 30 Oct 2026)
  -- Levels (sql-changes/0006, 27 Nov 2026): Playtomic's 0 to 7 scale, moved by scores (Nettla's rules).
  level REAL,
  level_matches INTEGER NOT NULL DEFAULT 0,
  level_active_at TEXT,
  removed_at TEXT                     -- taken off the list by Kevin's phone (sql-changes/0010); NULL = on it
);

-- "I can play" ticks. A save adds and removes single hours (POST /api/vote { add, remove }).
CREATE TABLE IF NOT EXISTS votes (
  person_id INTEGER NOT NULL,
  slot TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (person_id, slot)
);

-- A slot somebody has booked a court for: no more alerts that day, and the page shows who, where,
-- from when ("19:30"), for how long (minutes) and on how many courts (sql-changes/0003, 29 Oct 2026).
CREATE TABLE IF NOT EXISTS booked (
  slot TEXT PRIMARY KEY,
  person_id INTEGER,
  venue TEXT,
  created_at TEXT NOT NULL,
  start TEXT,
  minutes INTEGER,
  courts INTEGER NOT NULL DEFAULT 1,
  -- Booked and paid (sql-changes/0005, 30 Oct 2026): the total, who is playing, and the robot's steps.
  price_pence INTEGER,
  players TEXT,
  paid_at TEXT,
  splitwise_state TEXT,
  splitwise_at TEXT,
  splitwise_note TEXT,
  texts_state TEXT,
  texts_at TEXT,
  texts_note TEXT
);

-- One row per slot that has had its Slack DM. The row is inserted BEFORE the DM goes, with
-- relay_reply {"claimed":true,...}, so two requests at once cannot both send and a claim is final.
-- The relay's reply, or a final marker for a non-200, a timeout or an error, overwrites it. A row is
-- never deleted once the relay has been called (a 502 can arrive after Slack posted). At most one
-- DM per slot, ever.
CREATE TABLE IF NOT EXISTS alerts (
  slot TEXT PRIMARY KEY,
  sent_at TEXT NOT NULL,
  names TEXT NOT NULL,
  venues TEXT NOT NULL,
  relay_reply TEXT
);

-- availability (the last venue read, JSON) and refresh_started_at (epoch ms of the last refresh
-- start, the 90-second guard).
CREATE TABLE IF NOT EXISTS cache (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Requests per client per minute (sql-changes/0002-rate.sql, 27 Oct 2026). key = "<client>|<minute
-- number>"; the Worker refuses the 61st request in a minute. Rows older than 10 minutes are
-- deleted on each Mac post (/api/courts).
CREATE TABLE IF NOT EXISTS rate (
  key TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

-- Scores and peer feedback (sql-changes/0006-levels.sql, 27 Nov 2026): see that file for each column.
CREATE TABLE IF NOT EXISTS matches (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  played_on TEXT NOT NULL,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  sets TEXT NOT NULL,
  rated INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL DEFAULT 'match',
  entered_by INTEGER NOT NULL,
  entered_at TEXT NOT NULL,
  changes TEXT NOT NULL DEFAULT '{}',
  feedback_changes TEXT NOT NULL DEFAULT '{}',
  deleted_at TEXT,
  fingerprint TEXT NOT NULL,
  session_id INTEGER,                 -- a Kings and challengers game's session (sql-changes/0007)
  win_chance REAL                     -- the winners' chance by the levels at the time (sql-changes/0009)
);
CREATE INDEX IF NOT EXISTS matches_played_on ON matches (played_on);
-- One score per match a day: the same pairs and games (either way round) cannot go in twice, even sent
-- by both pairs at the same moment. A deleted score frees its place.
CREATE UNIQUE INDEX IF NOT EXISTS matches_one_a_day ON matches (played_on, fingerprint) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS feedback (
  match_id INTEGER NOT NULL,
  from_id INTEGER NOT NULL,
  about_id INTEGER NOT NULL,
  vote TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (match_id, from_id, about_id)
);

-- Match day (sql-changes/0007-match-day.sql, 28 Nov 2026): one row per court group on a booked hour.
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slot TEXT NOT NULL,
  group_no INTEGER NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  token TEXT,
  UNIQUE (slot, group_no)
);

-- Who was on each paid booking (sql-changes/0009, 28 Nov 2026), for the Turned up most board. Written with
-- every paid save from the booking's own players; the nightly prune of old bookings never touches it.
CREATE TABLE IF NOT EXISTS attendance (
  slot TEXT NOT NULL,
  person_id INTEGER NOT NULL,
  PRIMARY KEY (slot, person_id)
);
