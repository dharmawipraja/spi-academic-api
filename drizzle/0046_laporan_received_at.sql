-- A laporan keeps the moment it came in (laporan_received_at), beside its WITA day, so Urungkan unggah laporan can tell
-- whether a later status step came after it (ruling R15: no business rule reads the audit log). Empties the student data
-- first, as 0041, 0042, 0044 and 0045 do, so no laporan is left without it: there is no data to protect before the first
-- deploy, and no code for old data.
-- The TRUNCATE empties exactly these tables, through the foreign keys that point at students: students, student_profiles, cohort_memberships (kelas memberships), enrollments (kelas kuliah), magang, magang_places, status_periods, graduation_candidates and graduation_results.
TRUNCATE "students" CASCADE;--> statement-breakpoint
ALTER TABLE "magang" DROP CONSTRAINT "magang_laporan_whole";--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "laporan_received_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_laporan_whole" CHECK (("magang"."laporan_drive_id" is null) = ("magang"."laporan_name" is null) and ("magang"."laporan_drive_id" is null) = ("magang"."laporan_received_on" is null)
    and ("magang"."laporan_drive_id" is null) = ("magang"."laporan_received_at" is null));