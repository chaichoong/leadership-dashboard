-- 28 Nov 2026 (Kevin: league boards, "make it a bit more of a competitive social experience"): each match
-- score keeps the winners' chance by the levels at the time, for the giant killers board. Scores entered
-- before this have none and never show there.
-- Applied once to the live database, BEFORE the Worker that reads it is deployed, with
--   npx wrangler d1 execute padel --remote --file=workers/padel/sql-changes/0009-win-chance.sql -c workers/padel/wrangler.toml
ALTER TABLE matches ADD COLUMN win_chance REAL;
-- Who was on each paid booking, kept apart from the booked table (which prune empties after a week), for the
-- Turned up most board; filled from the paid bookings still held. Older ones were pruned and cannot count.
CREATE TABLE IF NOT EXISTS attendance (
  slot TEXT NOT NULL,
  person_id INTEGER NOT NULL,
  PRIMARY KEY (slot, person_id)
);
INSERT OR IGNORE INTO attendance (slot, person_id)
  SELECT b.slot, j.value FROM booked b, json_each(b.players) j WHERE b.paid_at IS NOT NULL AND b.players IS NOT NULL;
