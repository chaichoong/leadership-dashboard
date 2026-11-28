-- 28 Nov 2026 (Kevin: "start everyone at 2.5"): every player without a level gets the start level, so the
-- league table and fair teams have everyone on the same footing from the first game. New players get it
-- when they are added (makeRepo.addPerson). The active date stays empty: no 90-day drop until a score.
-- Applied once to the live database with
--   npx wrangler d1 execute padel --remote --file=workers/padel/sql-changes/0008-start-level.sql -c workers/padel/wrangler.toml
UPDATE people SET level = 2.5 WHERE level IS NULL;
