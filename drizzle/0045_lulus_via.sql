-- Each wisuda record says which step made its entry Lulus: the laporan upload or Luluskan (ruling R15), so each Urungkan
-- undoes only its own step. Empties the student data first, as 0041, 0042 and 0044 do, so no record is left without it:
-- there is no data to protect before the first deploy, and no code for old data.
TRUNCATE "students" CASCADE;--> statement-breakpoint
CREATE TYPE "public"."lulus_via" AS ENUM('unggah', 'luluskan');--> statement-breakpoint
ALTER TABLE "graduation_candidates" ADD COLUMN "lulus_via" "lulus_via" NOT NULL;