-- Mitra names become unique ignoring case and spacing. Empties the partners (and, through cascade, the magang places and
-- magang) first, as 0041 and 0042 empty the student data: an existing duplicate would fail the index, and there is no
-- data to protect before the first deploy.
TRUNCATE "partners" CASCADE;--> statement-breakpoint
CREATE UNIQUE INDEX "partners_name_unique" ON "partners" USING btree (lower(regexp_replace(btrim("name"), '\s+', ' ', 'g')));