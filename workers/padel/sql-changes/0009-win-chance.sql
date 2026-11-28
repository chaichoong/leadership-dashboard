-- 28 Nov 2026 (Kevin: league boards, "make it a bit more of a competitive social experience"): each match
-- score keeps the winners' chance by the levels at the time, for the giant killers board. Scores entered
-- before this have none and never show there.
-- Applied once to the live database, BEFORE the Worker that reads it is deployed, with
--   npx wrangler d1 execute padel --remote --file=workers/padel/sql-changes/0009-win-chance.sql -c workers/padel/wrangler.toml
ALTER TABLE matches ADD COLUMN win_chance REAL;
