-- One student, many programs: NIM, NIK, gender and the payment account move from student_profiles to the new students
-- table, one row per person, and each program the student entered stays a student_profiles row under it.
-- There is no production database yet, so this empties the student data instead of carrying it across, and the rule
-- that a migration keeps the previous release working doesn't apply (ARCHITECTURE.md, Database).
TRUNCATE "student_profiles", "cohort_memberships", "enrollments", "graduation_candidates", "graduation_results" CASCADE;--> statement-breakpoint
-- The student accounts go with them; an account that also holds an employee role (EMPLOYEE_ROLES) is someone who works here and stays
DELETE FROM "users" u WHERE EXISTS (SELECT 1 FROM "user_roles" r WHERE r."user_id" = u."id" AND r."role" = 'mahasiswa')
  AND NOT EXISTS (SELECT 1 FROM "user_roles" r WHERE r."user_id" = u."id" AND r."role" IN ('admin_sistem', 'staf_akademik', 'pimpinan', 'dosen'));--> statement-breakpoint
-- The legacy status column goes below; its mirror trigger and function (migration 0022) go first
DROP TRIGGER "student_profiles_mirror_status" ON "student_profiles";--> statement-breakpoint
DROP FUNCTION "student_profiles_mirror_status"();--> statement-breakpoint
-- NIM and NIK are plain unique constraints on students now, in place of the exclusion constraints of migrations 0023 and 0026
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_nim_one_person";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_nik_one_person";--> statement-breakpoint
CREATE TABLE "students" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"nim" text NOT NULL,
	"nik" text,
	"gender" "gender" NOT NULL,
	"total_fee" bigint,
	"paid_amount" bigint,
	"outstanding_balance" bigint GENERATED ALWAYS AS ("total_fee" - "paid_amount") STORED,
	"balance_updated_at" timestamp with time zone,
	"balance_updated_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "students_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "students_nim_unique" UNIQUE("nim"),
	CONSTRAINT "students_nik_unique" UNIQUE("nik"),
	CONSTRAINT "students_nim_normalized" CHECK ("students"."nim" = upper(btrim("students"."nim"))),
	CONSTRAINT "students_nim_format" CHECK ("students"."nim" ~ '^[A-Z0-9][A-Z0-9./-]{2,19}$'),
	CONSTRAINT "students_nik_format" CHECK ("students"."nik" ~ '^[0-9]{16}$'),
	CONSTRAINT "students_paid_min" CHECK ("students"."paid_amount" >= 0),
	CONSTRAINT "students_paid_within_total" CHECK ("students"."paid_amount" <= "students"."total_fee"),
	CONSTRAINT "students_paid_needs_total" CHECK (("students"."total_fee" is null) = ("students"."paid_amount" is null))
);
--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_nim_normalized";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_nim_format";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_nik_format";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_paid_min";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_paid_within_total";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_paid_needs_total";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_balance_updated_by_id_users_id_fk";
--> statement-breakpoint
DROP INDEX "student_profiles_one_current";--> statement-breakpoint
DROP INDEX "student_profiles_one_studying";--> statement-breakpoint
DROP INDEX "student_profiles_one_per_program";--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "student_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "students" ADD CONSTRAINT "students_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "students" ADD CONSTRAINT "students_balance_updated_by_id_users_id_fk" FOREIGN KEY ("balance_updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_student_id_students_id_fk" FOREIGN KEY ("student_id") REFERENCES "public"."students"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "student_profiles_one_studying" ON "student_profiles" USING btree ("student_id") WHERE "student_profiles"."study_status" in ('in_house', 'training', 'cuti');--> statement-breakpoint
CREATE UNIQUE INDEX "student_profiles_one_per_program" ON "student_profiles" USING btree ("student_id","jurusan_id","level");--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "user_id";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "nim";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "nik";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "gender";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "status";--> statement-breakpoint
-- The generated Sisa bayar first: it depends on the two columns after it
ALTER TABLE "student_profiles" DROP COLUMN "outstanding_balance";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "total_fee";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "paid_amount";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "balance_updated_at";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "balance_updated_by_id";--> statement-breakpoint
DROP TYPE "public"."student_status";