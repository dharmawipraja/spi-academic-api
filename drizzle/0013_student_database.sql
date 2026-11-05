DROP INDEX "student_profiles_one_aktif";--> statement-breakpoint
ALTER TYPE "student_status" RENAME TO "student_status_old";--> statement-breakpoint
CREATE TYPE "student_status" AS ENUM('in_house', 'training', 'on_board', 'landbase', 'alumni', 'cuti', 'keluar');--> statement-breakpoint
ALTER TABLE "student_profiles" ALTER COLUMN "status" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "student_profiles" ALTER COLUMN "status" TYPE "student_status"
  USING (CASE "status"::text WHEN 'aktif' THEN 'in_house' WHEN 'lulus' THEN 'alumni' ELSE "status"::text END)::"student_status";--> statement-breakpoint
ALTER TABLE "student_profiles" ALTER COLUMN "status" SET DEFAULT 'in_house';--> statement-breakpoint
DROP TYPE "student_status_old";--> statement-breakpoint
CREATE TYPE "public"."gender" AS ENUM('l', 'p');--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "gender" "gender";--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "intake_year" integer;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "intake_term" "term_kind";--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "outstanding_balance" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "balance_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "balance_updated_by_id" uuid;--> statement-breakpoint
-- Backfill: intake year from the open kelas, else the year the row was created; gender and gelombang were never recorded, so existing rows get 'l' and 'ganjil' for staff to correct
UPDATE "student_profiles" sp SET
  "intake_year" = coalesce(
    (SELECT c."intake_year" FROM "cohort_memberships" m JOIN "cohorts" c ON c."id" = m."cohort_id" WHERE m."student_profile_id" = sp."id" AND m."ended_at" IS NULL),
    extract(year FROM sp."created_at")::integer),
  "gender" = 'l',
  "intake_term" = 'ganjil';--> statement-breakpoint
ALTER TABLE "student_profiles" ALTER COLUMN "gender" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "student_profiles" ALTER COLUMN "intake_year" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "student_profiles" ALTER COLUMN "intake_term" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_balance_updated_by_id_users_id_fk" FOREIGN KEY ("balance_updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_intake_year_range" CHECK ("student_profiles"."intake_year" between 2000 and 2100);--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_balance_min" CHECK ("student_profiles"."outstanding_balance" >= 0);--> statement-breakpoint
CREATE UNIQUE INDEX "student_profiles_one_current" ON "student_profiles" USING btree ("user_id") WHERE "student_profiles"."status" in ('in_house', 'training', 'cuti');--> statement-breakpoint
UPDATE "jurusan" SET "code" = 'HK' WHERE "code" = 'HKF';
