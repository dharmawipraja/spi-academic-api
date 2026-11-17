-- Drops freely: there is no data to protect (spec §15), and a later task squashes every migration into one baseline.
-- Postgres cannot drop an enum value, so the role type is recreated; a staf_keuangan row would fail the cast, so it goes first.
DELETE FROM "user_roles" WHERE "role"::text = 'staf_keuangan';--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_ojt_place_trimmed";--> statement-breakpoint
ALTER TABLE "students" DROP CONSTRAINT "students_balance_updated_by_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "user_roles" ALTER COLUMN "role" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."role";--> statement-breakpoint
CREATE TYPE "public"."role" AS ENUM('admin_sistem', 'staf_akademik', 'pimpinan', 'dosen', 'mahasiswa', 'calon_mahasiswa');--> statement-breakpoint
ALTER TABLE "user_roles" ALTER COLUMN "role" SET DATA TYPE "public"."role" USING "role"::"public"."role";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "intake_term";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "ojt_place";--> statement-breakpoint
ALTER TABLE "students" DROP COLUMN "balance_updated_by_id";