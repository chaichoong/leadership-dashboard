-- 28 Nov 2026 (Kevin: "Can I have the option to remove people from the app please?"): a player Kevin's phone
-- takes off the list keeps their row, so old scores, levels, board places and Splitwise names still resolve.
-- removed_at = when they were taken off; NULL = on the list. Put back (or typing their name again) clears it.
-- Applied once to the live database with
--   npx wrangler d1 execute padel --remote --file=workers/padel/sql-changes/0010-removed.sql -c workers/padel/wrangler.toml
ALTER TABLE people ADD COLUMN removed_at TEXT;
