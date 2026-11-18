-- Mitra names become unique ignoring case and spacing. Empties the student data and the partners first, as 0041, 0042 and
-- The TRUNCATE empties exactly these tables, through the foreign keys that point at students: students, student_profiles, status_periods, cohort_memberships (kelas memberships), enrollments (kelas kuliah), magang, magang_places, wisuda_records and wisuda_entries (and partners; users and gelombang stay).
-- 0044 do: TRUNCATE "partners" CASCADE alone would follow status_periods_magang_fk and leave students with no status
-- period, so "students" is named too (that clears profiles, magang, places and status periods together). An existing
-- duplicate would also fail the index. There is no data to protect before the first deploy; the migrations are squashed
-- into one baseline later.
TRUNCATE "students", "partners" CASCADE;--> statement-breakpoint
CREATE UNIQUE INDEX "partners_name_unique" ON "partners" USING btree (lower(regexp_replace(btrim("name"), '\s+', ' ', 'g')));