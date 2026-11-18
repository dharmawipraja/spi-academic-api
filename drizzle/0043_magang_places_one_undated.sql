-- At most one undated place per magang: the unique (magang_id, started_on) lets NULLs repeat. Which place may be undated
-- (the first one of an imported magang) stays in src/db/invariants.ts, since only a trigger could hold it.
CREATE UNIQUE INDEX "magang_places_one_undated" ON "magang_places" USING btree ("magang_id") WHERE "magang_places"."started_on" is null;