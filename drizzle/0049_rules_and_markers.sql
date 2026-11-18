-- Two markers and three checks. Empties nothing: existing rows are backfilled so the new checks and the new invariant hold.
-- student_profiles.from_import: the Excel import made the entry. Only such an entry may have a first status period with no
-- day, so every entry whose first period has none was made by the import.
-- wisuda_entries.tidak_ikut_auto: closing wrote the Tidak ikut reason itself ("belum bayar biaya wisuda" or "biaya kuliah
-- belum lunas"), not staff. Before this column, closing was the only thing that wrote those two texts on an outcome.
-- student_profiles_alumni_since_floor: an Alumni sejak before 2000 (a typo such as 0202) is refused by the table; the API
-- refused it already, so no row can break it.
-- The reason check: an entry ending Hadir or Tidak hadir carries no Tidak ikut reason (closing and Koreksi never leave one).
ALTER TABLE "student_profiles" ADD COLUMN "from_import" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "wisuda_entries" ADD COLUMN "tidak_ikut_auto" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "student_profiles" p SET "from_import" = true WHERE EXISTS (SELECT 1 FROM "status_periods" sp WHERE sp."student_profile_id" = p."id" AND sp."seq" = 1 AND sp."started_on" IS NULL);--> statement-breakpoint
UPDATE "wisuda_entries" SET "tidak_ikut_auto" = true WHERE "outcome" = 'tidak_ikut' AND "tidak_ikut_reason" IN ('belum bayar biaya wisuda', 'biaya kuliah belum lunas');--> statement-breakpoint
UPDATE "wisuda_entries" SET "tidak_ikut_reason" = NULL WHERE "outcome" IN ('hadir', 'tidak_hadir');--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_alumni_since_floor" CHECK ("student_profiles"."alumni_since" >= '2000-01-01');--> statement-breakpoint
ALTER TABLE "wisuda_entries" ADD CONSTRAINT "wisuda_entries_reason_only_tidak_ikut" CHECK ("wisuda_entries"."outcome" is null or "wisuda_entries"."outcome" = 'tidak_ikut' or "wisuda_entries"."tidak_ikut_reason" is null);--> statement-breakpoint
ALTER TABLE "wisuda_entries" ADD CONSTRAINT "wisuda_entries_auto_is_tidak_ikut" CHECK (not "wisuda_entries"."tidak_ikut_auto" or ("wisuda_entries"."outcome" is not distinct from 'tidak_ikut' and "wisuda_entries"."tidak_ikut_reason" is not null));