-- 30 Dec 2026: Trumpington Padel (tr, Haslingfield, on Playtomic) joins the page (Kevin: "add the
-- availability for Trumpington Padel Courts"). A new person can do every venue until they untick
-- one. Someone already on the list gets tr when they can get to Cambridge (pdl), the same rule the
-- University got on 29 Oct (0004); someone who unticked Cambridge does not. Anyone can change it
-- under "Can't do". Applied once to the live database with
--   npx wrangler d1 execute padel --remote --file=workers/padel/sql-changes/0011-people-trumpington.sql -c workers/padel/wrangler.toml
-- Apply it AFTER the Worker deploy: an older Worker drops a venue code it does not know.
-- A phone tab opened before the deploy and never reloaded also drops tr if that person changes their
-- venues there; they tick Trumpington again once the page reloads.
UPDATE people SET venues = venues || ',tr'
WHERE (',' || venues || ',') LIKE '%,pdl,%' AND (',' || venues || ',') NOT LIKE '%,tr,%';
