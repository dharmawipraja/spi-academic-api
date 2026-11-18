-- Each wisuda record says which step made its entry Lulus: the laporan upload or Luluskan (ruling R15), so each Urungkan
-- undoes only its own step. Empties the student data first, as 0041, 0042 and 0044 do, so no record is left without it:
-- there is no data to protect before the first deploy, and no code for old data.
-- The TRUNCATE empties exactly these tables, through the foreign keys that point at students: students, student_profiles, cohort_memberships (kelas memberships), enrollments (kelas kuliah), magang, magang_places, status_periods, graduation_candidates and graduation_results.
TRUNCATE "students" CASCADE;--> statement-breakpoint
CREATE TYPE "public"."lulus_via" AS ENUM('unggah', 'luluskan');--> statement-breakpoint
ALTER TABLE "graduation_candidates" ADD COLUMN "lulus_via" "lulus_via" NOT NULL;